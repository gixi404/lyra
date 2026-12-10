#![allow(dead_code)]

use super::backup::{build_app_properties, drive_replace_remote_file};
use super::client::DriveClient;
use super::journal::{
    clear_ops_journal_if_empty, load_ops_journal, save_manifest_v3, save_ops_journal,
    JournalAction, JournalOp, LocalApplyPhase, LocalTombstoneApplyOp, LocalTombstoneCommitRecord,
    OpsJournal, PublishTombstoneOp, ReplacePhase, ReplaceRemoteFileOp, TombstonePublishPhase,
};
use super::scanner::{
    find_local_identity_consistent, stream_file_hashes, ConsistentIdentityLookup,
    RemoteWorkspaceScan,
};
use super::sync::{
    ensure_safe_parent_hierarchy, get_file_lock_coordinator, read_file_snapshot,
    write_unique_conflict_file,
};
use super::tombstones::{save_tombstones_cache, RemoteTombstoneEvent, TombstonesCache, TOMBSTONE_EVENT_SCHEMA_VERSION};
use super::types::{
    BackupHealthStatus, BackupManifestV3, ConflictCopySnapshot, ConflictKind, ConflictRecord,
    ConflictResolutionAction, CreateOrConflict, DeletionKind, DualVersionResolution,
    FileManifestEntry, FolderManifestEntry, RemoteDeletedResolution, RemoteItemStatus,
    ResourceKind, SyncItemState, APP_PROP_EVENT_ID, APP_PROP_OP_ID, APP_PROP_TARGET_DRIVE_ID,
};
use crate::workspace::{write_file_atomic_durable, CycleCancellation, WorkspaceState};
use chrono::Utc;
use md5::{Digest, Md5};
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

fn new_hex_id() -> String {
    format!("{:032x}", rand::random::<u128>())
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn compute_md5(bytes: &[u8]) -> String {
    let mut hasher = Md5::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

fn compute_sha256(bytes: &[u8]) -> String {
    crate::local_identity::content_sha256(bytes)
}

async fn run_cancellable<T, F>(cancel: &CycleCancellation, fut: F) -> Result<T, String>
where
    F: std::future::Future<Output = Result<T, String>>,
{
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err("BACKUP_CYCLE_CANCELLED".to_string()),
        res = fut => res,
    }
}

/// Publica tombstones individuales inmutables en `lyra/.lyra_tombstones/` (con IDs preasignados
/// obligatorios) **antes** de enviar los `drive_id` a la papelera de Google Drive.
pub async fn publish_pending_deletions(
    client: &DriveClient,
    token: &str,
    ws_dir: &Path,
    account_key: &str,
    manifest: &mut BackupManifestV3,
    tombstones_cache: &mut TombstonesCache,
    cancel: &CycleCancellation,
) -> Result<Vec<String>, String> {
    if manifest.pending_deletions.is_empty() {
        return Ok(Vec::new());
    }

    // 1. Asegurar carpeta .lyra_tombstones/ en Drive
    let tomb_dir_id = if let Some(ref existing) = manifest.tombstones_dir_drive_id {
        match run_cancellable(cancel, client.get_item_status_granular(token, existing)).await? {
            RemoteItemStatus::Active(_) => existing.clone(),
            RemoteItemStatus::Trashed(_) => {
                let _ = run_cancellable(cancel, client.untrash_item_returning_meta(token, existing)).await?;
                existing.clone()
            }
            RemoteItemStatus::NotFound | RemoteItemStatus::AccessLost { .. } => {
                return Err("TOMBSTONES_DIR_UNAVAILABLE".to_string());
            }
            other => return Err(format!("No se pudo verificar .lyra_tombstones: {other:?}")),
        }
    } else {
        let ids = run_cancellable(cancel, client.generate_ids(token, 1)).await?;
        let alloc = ids[0].clone();
        let dir_lyra_id = new_hex_id();
        let props = build_app_properties(account_key, ResourceKind::TombstonesDir, &dir_lyra_id, &[]);
        let created = match run_cancellable(
            cancel,
            client.create_folder_with_id(
                token,
                &alloc,
                Some(&manifest.drive_root_folder_id),
                ".lyra_tombstones",
                props,
            ),
        )
        .await?
        {
            CreateOrConflict::Created(m) => m,
            CreateOrConflict::ConflictAlreadyExists => {
                match run_cancellable(cancel, client.get_item_status_granular(token, &alloc)).await? {
                    RemoteItemStatus::Active(m) => m,
                    other => return Err(format!("409 creando .lyra_tombstones: {other:?}")),
                }
            }
        };
        manifest.tombstones_dir_drive_id = Some(created.id.clone());
        save_manifest_v3(ws_dir, manifest)?;
        created.id
    };

    let mut journal = load_ops_journal(ws_dir)?;
    let pending_list: Vec<_> = manifest.pending_deletions.values().cloned().collect();
    let mut trashed_paths = Vec::new();

    // 2. Preasignar IDs para todos los tombstones en lotes <= 1000 y persistir en WAL
    let mut idx = 0;
    while idx < pending_list.len() {
        let end = (idx + super::client::MAX_GENERATE_IDS_BATCH).min(pending_list.len());
        let batch_len = end - idx;
        let preallocated = run_cancellable(cancel, client.generate_ids(token, batch_len)).await?;

        for (offset, pd) in pending_list[idx..end].iter().enumerate() {
            let op_id = format!("pubtomb_{}", pd.event_id);
            let pub_op = PublishTombstoneOp {
                event_id: pd.event_id.clone(),
                lyra_id: pd.lyra_id.clone(),
                target_drive_id: pd.drive_id.clone(),
                kind: pd.kind,
                parent_folder_tombstone_id: pd.parent_folder_tombstone_id.clone(),
                preallocated_tombstone_drive_id: preallocated[offset].clone(),
                phase: TombstonePublishPhase::Prepared,
            };
            journal.pending_ops.push(JournalOp {
                op_id,
                lyra_id: pd.lyra_id.clone(),
                action: JournalAction::PublishTombstone(pub_op),
                started_at: now_ms(),
            });
        }
        save_ops_journal(ws_dir, &journal)?;

        for pd in &pending_list[idx..end] {
            let op_id = format!("pubtomb_{}", pd.event_id);
            let Some(pos) = journal.pending_ops.iter().position(|o| o.op_id == op_id) else {
                continue;
            };
            let JournalAction::PublishTombstone(mut pub_op) = journal.pending_ops[pos].action.clone() else {
                continue;
            };
            pub_op.phase = TombstonePublishPhase::Publishing;
            journal.pending_ops[pos].action = JournalAction::PublishTombstone(pub_op.clone());
            save_ops_journal(ws_dir, &journal)?;

            let ev = RemoteTombstoneEvent {
                schema_version: TOMBSTONE_EVENT_SCHEMA_VERSION,
                event_id: pd.event_id.clone(),
                lyra_id: pd.lyra_id.clone(),
                drive_id: pd.drive_id.clone(),
                kind: pd.kind,
                deleted_at: pd.deleted_at,
                deleted_by_device_id: manifest.device_id.clone(),
                last_synced_sha256: pd.last_synced_sha256.clone(),
                last_synced_md5: pd.last_synced_md5.clone(),
                rel_path_hint: pd.rel_path.clone(),
                parent_folder_tombstone_id: pd.parent_folder_tombstone_id.clone(),
            };
            let bytes = serde_json::to_vec_pretty(&ev).map_err(|e| e.to_string())?;
            let fname = format!("tomb_{}_{}.json", pd.lyra_id, pd.event_id);
            let props = build_app_properties(
                account_key,
                ResourceKind::Tombstone,
                &pd.lyra_id,
                &[
                    (APP_PROP_EVENT_ID, &pd.event_id),
                    (APP_PROP_TARGET_DRIVE_ID, &pd.drive_id),
                ],
            );

            let t_meta = match run_cancellable(
                cancel,
                client.upload_file_with_id(
                    token,
                    &pub_op.preallocated_tombstone_drive_id,
                    &tomb_dir_id,
                    &fname,
                    &bytes,
                    &Utc::now().to_rfc3339(),
                    props,
                ),
            )
            .await?
            {
                CreateOrConflict::Created(m) => m,
                CreateOrConflict::ConflictAlreadyExists => {
                    match run_cancellable(
                        cancel,
                        client.get_item_status_granular(token, &pub_op.preallocated_tombstone_drive_id),
                    )
                    .await?
                    {
                        RemoteItemStatus::Active(m) => m,
                        other => return Err(format!("409 tombstone sin lectura: {other:?}")),
                    }
                }
            };

            tombstones_cache.insert_remote_event(&t_meta.id, ev);
            save_tombstones_cache(ws_dir, tombstones_cache)?;
            journal.pending_ops.retain(|o| o.op_id != op_id);
            clear_ops_journal_if_empty(ws_dir, &journal)?;

            // Solo tras confirmar tombstone publicado -> enviar recurso a papelera en Drive
            match run_cancellable(cancel, client.get_item_status_granular(token, &pd.drive_id)).await? {
                RemoteItemStatus::Active(_) => {
                    let _ = run_cancellable(
                        cancel,
                        client.trash_item_returning_meta(token, &pd.drive_id),
                    )
                    .await?;
                }
                RemoteItemStatus::Trashed(_) | RemoteItemStatus::NotFound => {}
                other => return Err(format!("No se pudo enviar '{}' a papelera: {other:?}", pd.rel_path)),
            }

            match pd.kind {
                DeletionKind::File => {
                    manifest.files.remove(&pd.lyra_id);
                }
                DeletionKind::Folder => {
                    manifest.folders.remove(&pd.lyra_id);
                }
            }
            manifest.pending_deletions.remove(&pd.lyra_id);
            save_manifest_v3(ws_dir, manifest)?;
            trashed_paths.push(pd.rel_path.clone());
        }

        idx = end;
    }

    Ok(trashed_paths)
}

/// Commit recuperable multi-archivo para un tombstone local confirmado en disco.
pub fn commit_local_tombstone_effect(
    ws_dir: &Path,
    manifest: &mut BackupManifestV3,
    cache: &mut TombstonesCache,
    journal: &mut OpsJournal,
    op_id: &str,
    commit: &LocalTombstoneCommitRecord,
) -> Result<(), String> {
    // Paso 1: aplicar cambio atómico e idempotente en manifiesto
    match commit.kind {
        DeletionKind::File => {
            manifest.files.remove(&commit.lyra_id);
        }
        DeletionKind::Folder => {
            manifest.folders.remove(&commit.lyra_id);
        }
    }
    save_manifest_v3(ws_dir, manifest)?;

    // Paso 2: aplicar cambio atómico e idempotente en caché + upsert de notificación persistente
    cache.applied_event_ids.insert(commit.event_id.clone());
    cache.upsert_tombstone_notification(
        &commit.event_id,
        &commit.rel_path_hint,
        commit.created_at,
    );
    save_tombstones_cache(ws_dir, cache)?;

    // Paso 3: retirar del WAL únicamente tras confirmar ambos archivos en disco
    journal.pending_ops.retain(|o| o.op_id != op_id);
    clear_ops_journal_if_empty(ws_dir, journal)
}

/// Recupera y ejecuta cualquier `LocalTombstoneApplyOp` pendiente bajo vista consistente
/// (`L1(read) -> L2 -> L2.5(write) -> L3`) y doble comprobación de `workspace_epoch`.
pub async fn recover_local_tombstone_apply_ops(
    ws_dir: &Path,
    manifest: &mut BackupManifestV3,
    cache: &mut TombstonesCache,
    gate: &tokio::sync::RwLock<WorkspaceState>,
    tree_gate: &tokio::sync::RwLock<()>,
) -> Result<(), String> {
    let mut journal = load_ops_journal(ws_dir)?;
    let ops = journal.pending_ops.clone();

    for op in ops {
        let JournalAction::LocalTombstoneApply(mut apply_op) = op.action.clone() else {
            continue;
        };

        match apply_op.phase.clone() {
            LocalApplyPhase::FilesystemEffectConfirmed { commit } => {
                commit_local_tombstone_effect(
                    ws_dir,
                    manifest,
                    cache,
                    &mut journal,
                    &op.op_id,
                    &commit,
                )?;
            }
            LocalApplyPhase::Pending => {
                let lookup = match find_local_identity_consistent(
                    &apply_op.lyra_id,
                    apply_op.kind,
                    gate,
                    tree_gate,
                )
                .await
                {
                    Ok(res) => res,
                    Err(e) if e == "WORKSPACE_EPOCH_CHANGED_DURING_SCAN" => {
                        // Vista inconsistente por transición: descartar y repetir sobre estado vigente
                        find_local_identity_consistent(
                            &apply_op.lyra_id,
                            apply_op.kind,
                            gate,
                            tree_gate,
                        )
                        .await?
                    }
                    Err(e) => {
                        manifest.last_status = BackupHealthStatus::NeedsAttention;
                        manifest.last_error = Some(e.clone());
                        save_manifest_v3(ws_dir, manifest)?;
                        return Err(e);
                    }
                };

                match lookup {
                    ConsistentIdentityLookup::Found { rel_path, sha256 } => {
                        if apply_op.kind == DeletionKind::File {
                            let current_sha = sha256.unwrap_or_default();
                            if current_sha != apply_op.expected_local_sha256 {
                                // Editado offline antes de aplicar eliminación -> EditedAfterRemoteDelete
                                manifest.unresolved_conflicts.insert(
                                    apply_op.lyra_id.clone(),
                                    ConflictRecord {
                                        conflict_id: new_hex_id(),
                                        lyra_id: apply_op.lyra_id.clone(),
                                        kind: ConflictKind::EditedAfterRemoteDelete,
                                        drive_id: Some(apply_op.target_drive_id.clone()),
                                        original_rel_path: rel_path.clone(),
                                        base_sha256: Some(apply_op.expected_local_sha256.clone()),
                                        base_md5: None,
                                        local_sha256_at_detection: current_sha,
                                        primary_copy: None,
                                        additional_snapshots: Vec::new(),
                                        latest_remote_md5: None,
                                        latest_remote_sha256: None,
                                        latest_remote_revision_id: None,
                                        latest_remote_mtime: None,
                                        detected_at: now_ms(),
                                    },
                                );
                                if let Some(entry) = manifest.files.get_mut(&apply_op.lyra_id) {
                                    entry.rel_path = rel_path;
                                    entry.sync_state = SyncItemState::Conflicted {
                                        conflict_id: manifest.unresolved_conflicts[&apply_op.lyra_id]
                                            .conflict_id
                                            .clone(),
                                    };
                                }
                                manifest.last_status = BackupHealthStatus::HasConflicts;
                                save_manifest_v3(ws_dir, manifest)?;
                                journal.pending_ops.retain(|o| o.op_id != op.op_id);
                                clear_ops_journal_if_empty(ws_dir, &journal)?;
                                continue;
                            }
                        }

                        let full_path = ws_dir.join(&rel_path);
                        if apply_op.kind == DeletionKind::Folder && full_path.is_dir() {
                            let has_live_children = fs::read_dir(&full_path)
                                .map(|rd| {
                                    rd.filter_map(Result::ok).any(|e| {
                                        !e.file_name().to_string_lossy().starts_with('.')
                                    })
                                })
                                .unwrap_or(true);
                            if has_live_children {
                                manifest.folders.remove(&apply_op.lyra_id);
                                cache.applied_event_ids.insert(apply_op.event_id.clone());
                                save_manifest_v3(ws_dir, manifest)?;
                                save_tombstones_cache(ws_dir, cache)?;
                                journal.pending_ops.retain(|o| o.op_id != op.op_id);
                                clear_ops_journal_if_empty(ws_dir, &journal)?;
                                continue;
                            }
                        }
                        let lock_coord = get_file_lock_coordinator();
                        let trash_res = lock_coord.with_file_lock(&rel_path, || {
                            if full_path.exists() {
                                trash::delete(&full_path).map_err(|e| e.to_string())
                            } else {
                                Ok(())
                            }
                        });
                        if let Err(e) = trash_res {
                            manifest.tombstoned_orphans.insert(apply_op.lyra_id.clone());
                            manifest.last_status = BackupHealthStatus::NeedsAttention;
                            manifest.last_error = Some(format!("No se pudo mover '{rel_path}' a papelera: {e}"));
                            save_manifest_v3(ws_dir, manifest)?;
                            journal.pending_ops.retain(|o| o.op_id != op.op_id);
                            clear_ops_journal_if_empty(ws_dir, &journal)?;
                            continue;
                        }

                        apply_op.rel_path = rel_path.clone();
                        let commit = LocalTombstoneCommitRecord {
                            event_id: apply_op.event_id.clone(),
                            lyra_id: apply_op.lyra_id.clone(),
                            kind: apply_op.kind,
                            rel_path_hint: rel_path,
                            notification_id: TombstonesCache::notification_id_for_event(&apply_op.event_id),
                            created_at: now_ms(),
                        };
                        apply_op.phase = LocalApplyPhase::FilesystemEffectConfirmed {
                            commit: commit.clone(),
                        };
                        if let Some(pos) = journal.pending_ops.iter().position(|o| o.op_id == op.op_id) {
                            journal.pending_ops[pos].action = JournalAction::LocalTombstoneApply(apply_op);
                        }
                        save_ops_journal(ws_dir, &journal)?;
                        commit_local_tombstone_effect(
                            ws_dir,
                            manifest,
                            cache,
                            &mut journal,
                            &op.op_id,
                            &commit,
                        )?;
                    }
                    ConsistentIdentityLookup::ConfirmedAbsent => {
                        let commit = LocalTombstoneCommitRecord {
                            event_id: apply_op.event_id.clone(),
                            lyra_id: apply_op.lyra_id.clone(),
                            kind: apply_op.kind,
                            rel_path_hint: apply_op.rel_path.clone(),
                            notification_id: TombstonesCache::notification_id_for_event(&apply_op.event_id),
                            created_at: now_ms(),
                        };
                        apply_op.phase = LocalApplyPhase::FilesystemEffectConfirmed {
                            commit: commit.clone(),
                        };
                        if let Some(pos) = journal.pending_ops.iter().position(|o| o.op_id == op.op_id) {
                            journal.pending_ops[pos].action = JournalAction::LocalTombstoneApply(apply_op);
                        }
                        save_ops_journal(ws_dir, &journal)?;
                        commit_local_tombstone_effect(
                            ws_dir,
                            manifest,
                            cache,
                            &mut journal,
                            &op.op_id,
                            &commit,
                        )?;
                    }
                }
            }
            LocalApplyPhase::Completed => {
                journal.pending_ops.retain(|o| o.op_id != op.op_id);
                clear_ops_journal_if_empty(ws_dir, &journal)?;
            }
        }
    }

    Ok(())
}

/// Descarga eventos tombstone nuevos desde `lyra/.lyra_tombstones/`, los encola en WAL
/// local si aplican al manifiesto local y ejecuta `recover_local_tombstone_apply_ops`.
#[allow(clippy::too_many_arguments)]
pub async fn process_remote_tombstones(
    client: &DriveClient,
    token: &str,
    ws_dir: &Path,
    manifest: &mut BackupManifestV3,
    cache: &mut TombstonesCache,
    remote_scan: &RemoteWorkspaceScan,
    gate: &tokio::sync::RwLock<WorkspaceState>,
    tree_gate: &tokio::sync::RwLock<()>,
    cancel: &CycleCancellation,
) -> Result<(), String> {
    if let Some(ref existing_dir_id) = manifest.tombstones_dir_drive_id {
        if remote_scan.tombstones_dir_id.is_none() {
            match run_cancellable(cancel, client.get_item_status_granular(token, existing_dir_id)).await? {
                RemoteItemStatus::Trashed(_) => {
                    let _ = run_cancellable(
                        cancel,
                        client.untrash_item_returning_meta(token, existing_dir_id),
                    )
                    .await?;
                }
                RemoteItemStatus::NotFound | RemoteItemStatus::AccessLost { .. } => {
                    return Err("TOMBSTONES_DIR_MISSING_OR_ACCESS_LOST".to_string());
                }
                other => return Err(format!("Error verificando .lyra_tombstones: {other:?}")),
            }
        }
    }

    for tf in &remote_scan.tombstone_files {
        if cache.downloaded_drive_ids.contains_key(&tf.id) {
            continue;
        }
        let bytes = run_cancellable(cancel, client.download_file(token, &tf.id)).await?;
        let ev: RemoteTombstoneEvent = serde_json::from_slice(&bytes)
            .map_err(|e| format!("Tombstone remoto '{}' corrupto: {e}", tf.name))?;
        cache.insert_remote_event(&tf.id, ev);
        save_tombstones_cache(ws_dir, cache)?;
    }

    let mut journal = load_ops_journal(ws_dir)?;
    let mut events: Vec<_> = cache.events_by_id.values().cloned().collect();
    // Aplicar primero tombstones de archivos (preserva detección EditedAfterRemoteDelete)
    // y luego carpetas de mayor a menor profundidad.
    events.sort_by(|a, b| {
        let rank_a = if a.kind == DeletionKind::File { 0 } else { 1 };
        let rank_b = if b.kind == DeletionKind::File { 0 } else { 1 };
        rank_a.cmp(&rank_b).then_with(|| {
            let depth_a = manifest
                .folders
                .get(&a.lyra_id)
                .map(|f| f.rel_path.matches('/').count())
                .unwrap_or(0);
            let depth_b = manifest
                .folders
                .get(&b.lyra_id)
                .map(|f| f.rel_path.matches('/').count())
                .unwrap_or(0);
            depth_b.cmp(&depth_a)
        })
    });
    for ev in events {
        if cache.applied_event_ids.contains(&ev.event_id) {
            continue;
        }
        let matches_manifest = match ev.kind {
            DeletionKind::File => manifest
                .files
                .get(&ev.lyra_id)
                .is_some_and(|f| f.drive_id == ev.drive_id),
            DeletionKind::Folder => manifest
                .folders
                .get(&ev.lyra_id)
                .is_some_and(|f| f.drive_id == ev.drive_id),
        };
        if !matches_manifest {
            continue;
        }

        let op_id = format!("apply_tomb_{}", ev.event_id);
        if journal.pending_ops.iter().any(|o| o.op_id == op_id) {
            continue;
        }

        let (rel_path, expected_sha) = match ev.kind {
            DeletionKind::File => {
                let f = &manifest.files[&ev.lyra_id];
                (f.rel_path.clone(), f.synced_sha256.clone())
            }
            DeletionKind::Folder => {
                let f = &manifest.folders[&ev.lyra_id];
                (f.rel_path.clone(), String::new())
            }
        };

        journal.pending_ops.push(JournalOp {
            op_id,
            lyra_id: ev.lyra_id,
            action: JournalAction::LocalTombstoneApply(LocalTombstoneApplyOp {
                event_id: ev.event_id,
                lyra_id: ev.rel_path_hint.clone(), // overwritten below? Wait: keep ev.lyra_id!
                target_drive_id: ev.drive_id,
                kind: ev.kind,
                rel_path,
                expected_local_sha256: expected_sha,
                phase: LocalApplyPhase::Pending,
            }),
            started_at: now_ms(),
        });
        // Fix lyra_id inside LocalTombstoneApplyOp cleanly
        if let Some(last) = journal.pending_ops.last_mut() {
            let id = last.lyra_id.clone();
            if let JournalAction::LocalTombstoneApply(ref mut a) = last.action {
                a.lyra_id = id;
            }
        }
        save_ops_journal(ws_dir, &journal)?;
    }

    recover_local_tombstone_apply_ops(ws_dir, manifest, cache, gate, tree_gate).await
}

/// Restaura carpetas y notas desde Drive hacia local sin sobrescribir jamás
/// archivos locales divergentes (abre `PathCollision` en ese caso).
pub async fn restore_missing_from_remote(
    client: &DriveClient,
    token: &str,
    ws_dir: &Path,
    manifest: &mut BackupManifestV3,
    cache: &TombstonesCache,
    remote_scan: &RemoteWorkspaceScan,
    cancel: &CycleCancellation,
) -> Result<Vec<String>, String> {
    let mut restored = Vec::new();
    let tombstoned_pairs: BTreeSet<(String, String)> = cache
        .events_by_id
        .values()
        .map(|ev| (ev.lyra_id.clone(), ev.drive_id.clone()))
        .collect();

    // 1. Carpetas en orden topológico
    let mut folders: Vec<_> = remote_scan.folders_by_id.values().collect();
    folders.sort_by_key(|f| (f.rel_path.matches('/').count(), f.rel_path.clone()));

    for f in folders {
        if tombstoned_pairs.contains(&(f.lyra_id.clone(), f.meta.id.clone()))
            || manifest.pending_deletions.contains_key(&f.lyra_id)
        {
            continue;
        }
        let target_dir = ws_dir.join(&f.rel_path);
        if !target_dir.exists() {
            fs::create_dir_all(&target_dir)
                .map_err(|e| format!("No se pudo restaurar carpeta '{}': {e}", f.rel_path))?;
        }
        let marker_path = target_dir.join(".lyra_folder_id.json");
        if !marker_path.exists() {
            let marker_bytes = serde_json::json!({ "version": 1, "id": f.lyra_id }).to_string();
            write_file_atomic_durable(&marker_path, marker_bytes.as_bytes())?;
        }
        manifest.folders.insert(
            f.lyra_id.clone(),
            FolderManifestEntry {
                lyra_id: f.lyra_id.clone(),
                drive_id: f.meta.id.clone(),
                parent_drive_id: f
                    .meta
                    .parents
                    .as_ref()
                    .and_then(|p| p.first())
                    .cloned()
                    .unwrap_or_else(|| manifest.drive_root_folder_id.clone()),
                rel_path: f.rel_path.clone(),
            },
        );
    }

    // 2. Notas ausentes en local
    for (lyra_id, entries) in &remote_scan.notes_by_id {
        if entries.len() != 1 {
            continue;
        }
        let entry = &entries[0];
        if tombstoned_pairs.contains(&(lyra_id.clone(), entry.meta.id.clone()))
            || manifest.pending_deletions.contains_key(lyra_id)
            || manifest.files.contains_key(lyra_id)
        {
            continue;
        }

        let target_path = ensure_safe_parent_hierarchy(ws_dir, &entry.rel_path)?;
        let remote_bytes = run_cancellable(cancel, client.download_file(token, &entry.meta.id)).await?;
        let remote_md5 = compute_md5(&remote_bytes);
        if let Some(ref expected) = entry.meta.md5_checksum {
            if &remote_md5 != expected {
                return Err(format!(
                    "Integridad MD5 fallida al restaurar '{}'",
                    entry.rel_path
                ));
            }
        }
        let remote_sha = compute_sha256(&remote_bytes);

        if target_path.exists() {
            let (local_sha, local_md5, local_size, local_mtime) = stream_file_hashes(&target_path)?;
            if local_md5 == remote_md5 {
                manifest.files.insert(
                    lyra_id.clone(),
                    FileManifestEntry {
                        lyra_id: lyra_id.clone(),
                        drive_id: entry.meta.id.clone(),
                        parent_drive_id: entry
                            .meta
                            .parents
                            .as_ref()
                            .and_then(|p| p.first())
                            .cloned()
                            .unwrap_or_default(),
                        rel_path: entry.rel_path.clone(),
                        synced_sha256: local_sha,
                        synced_md5: local_md5,
                        synced_local_size: local_size,
                        synced_local_mtime: local_mtime,
                        synced_remote_mtime: entry.meta.modified_time.clone().unwrap_or_default(),
                        sync_state: SyncItemState::Synced,
                    },
                );
                continue;
            }
            // Colisión de ruta sin base común -> jamás sobrescribir local
            let copy_rel =
                write_unique_conflict_file(ws_dir, &entry.rel_path, &remote_bytes, Utc::now())
                    .map_err(|e| e.to_string())?;
            let (copy_id, _) = crate::local_identity::open_note(ws_dir, &copy_rel)?;
            manifest.conflict_copy_ids.insert(copy_id.clone());
            let conflict_id = new_hex_id();
            manifest.unresolved_conflicts.insert(
                lyra_id.clone(),
                ConflictRecord {
                    conflict_id: conflict_id.clone(),
                    lyra_id: lyra_id.clone(),
                    kind: ConflictKind::PathCollision,
                    drive_id: Some(entry.meta.id.clone()),
                    original_rel_path: entry.rel_path.clone(),
                    base_sha256: None,
                    base_md5: None,
                    local_sha256_at_detection: local_sha,
                    primary_copy: Some(ConflictCopySnapshot {
                        copy_note_id: copy_id,
                        rel_path: copy_rel,
                        initial_sha256: remote_sha.clone(),
                        initial_md5: remote_md5.clone(),
                        source_remote_md5: remote_md5,
                        source_remote_revision_id: entry.meta.head_revision_id.clone(),
                        created_at: now_ms(),
                    }),
                    additional_snapshots: Vec::new(),
                    latest_remote_md5: entry.meta.md5_checksum.clone(),
                    latest_remote_sha256: Some(remote_sha),
                    latest_remote_revision_id: entry.meta.head_revision_id.clone(),
                    latest_remote_mtime: entry.meta.modified_time.clone(),
                    detected_at: now_ms(),
                },
            );
            manifest.last_status = BackupHealthStatus::HasConflicts;
            continue;
        }

        write_file_atomic_durable(&target_path, &remote_bytes)?;
        crate::local_identity::register_restored_note_id(ws_dir, &entry.rel_path, lyra_id)?;
        manifest.files.insert(
            lyra_id.clone(),
            FileManifestEntry {
                lyra_id: lyra_id.clone(),
                drive_id: entry.meta.id.clone(),
                parent_drive_id: entry
                    .meta
                    .parents
                    .as_ref()
                    .and_then(|p| p.first())
                    .cloned()
                    .unwrap_or_default(),
                rel_path: entry.rel_path.clone(),
                synced_sha256: remote_sha,
                synced_md5: remote_md5,
                synced_local_size: remote_bytes.len() as u64,
                synced_local_mtime: now_ms(),
                synced_remote_mtime: entry.meta.modified_time.clone().unwrap_or_default(),
                sync_state: SyncItemState::Synced,
            },
        );
        restored.push(entry.rel_path.clone());
    }

    save_manifest_v3(ws_dir, manifest)?;
    Ok(restored)
}

/// Actualiza conflictos abiertos en ciclos posteriores sin generar copias duplicadas
/// si Drive no cambió, ni sobrescribir ediciones del usuario en la copia primaria.
pub async fn refresh_open_conflicts(
    client: &DriveClient,
    token: &str,
    ws_dir: &Path,
    manifest: &mut BackupManifestV3,
    remote_scan: &RemoteWorkspaceScan,
    cancel: &CycleCancellation,
) -> Result<(), String> {
    let keys: Vec<String> = manifest.unresolved_conflicts.keys().cloned().collect();
    for lyra_id in keys {
        let Some(mut conflict) = manifest.unresolved_conflicts.get(&lyra_id).cloned() else {
            continue;
        };
        if conflict.kind == ConflictKind::EditedAfterRemoteDelete {
            continue;
        }
        let Some(entries) = remote_scan.notes_by_id.get(&lyra_id) else {
            continue;
        };
        if entries.len() != 1 {
            continue;
        }
        let remote_meta = &entries[0].meta;
        if remote_meta.md5_checksum == conflict.latest_remote_md5 {
            continue;
        }

        let remote_bytes = run_cancellable(cancel, client.download_file(token, &remote_meta.id)).await?;
        let new_md5 = compute_md5(&remote_bytes);
        let new_sha = compute_sha256(&remote_bytes);
        let now = now_ms();

        let primary_untouched = if let Some(ref primary) = conflict.primary_copy {
            let p = ws_dir.join(&primary.rel_path);
            if p.exists() {
                stream_file_hashes(&p)
                    .map(|(sha, _, _, _)| sha == primary.initial_sha256)
                    .unwrap_or(false)
            } else {
                false
            }
        } else {
            false
        };

        if primary_untouched {
            if let Some(ref mut primary) = conflict.primary_copy {
                write_file_atomic_durable(&ws_dir.join(&primary.rel_path), &remote_bytes)?;
                primary.initial_sha256 = new_sha.clone();
                primary.initial_md5 = new_md5.clone();
                primary.source_remote_md5 = new_md5.clone();
                primary.source_remote_revision_id = remote_meta.head_revision_id.clone();
            }
        } else {
            let copy_rel = write_unique_conflict_file(
                ws_dir,
                &conflict.original_rel_path,
                &remote_bytes,
                Utc::now(),
            )
            .map_err(|e| e.to_string())?;
            let (copy_id, _) = crate::local_identity::open_note(ws_dir, &copy_rel)?;
            manifest.conflict_copy_ids.insert(copy_id.clone());
            conflict.additional_snapshots.push(ConflictCopySnapshot {
                copy_note_id: copy_id,
                rel_path: copy_rel,
                initial_sha256: new_sha.clone(),
                initial_md5: new_md5.clone(),
                source_remote_md5: new_md5.clone(),
                source_remote_revision_id: remote_meta.head_revision_id.clone(),
                created_at: now,
            });
        }

        conflict.latest_remote_md5 = Some(new_md5);
        conflict.latest_remote_sha256 = Some(new_sha);
        conflict.latest_remote_revision_id = remote_meta.head_revision_id.clone();
        conflict.latest_remote_mtime = remote_meta.modified_time.clone();
        manifest.unresolved_conflicts.insert(lyra_id, conflict);
        save_manifest_v3(ws_dir, manifest)?;
    }
    Ok(())
}

/// Resolución explícita, tipada y aislada de un conflicto.
/// - Exige `ConflictResolutionAction` compatible con `ConflictKind`.
/// - Exige `expected_local_sha256` verificando snapshot bajo `FileLockCoordinator`.
#[allow(clippy::too_many_arguments)]
pub async fn resolve_conflict_core(
    client: &DriveClient,
    token: &str,
    ws_dir: &Path,
    account_key: &str,
    manifest: &mut BackupManifestV3,
    conflict_id: &str,
    resolution: ConflictResolutionAction,
    expected_local_sha256: &str,
    cancel: &CycleCancellation,
) -> Result<(), String> {
    let Some(lyra_id) = manifest
        .unresolved_conflicts
        .iter()
        .find(|(_, c)| c.conflict_id == conflict_id)
        .map(|(k, _)| k.clone())
    else {
        return Err(format!("Conflicto '{conflict_id}' no encontrado"));
    };

    let conflict = manifest.unresolved_conflicts[&lyra_id].clone();

    // Validación estricta de variantes permitidas por tipo de conflicto
    match (&conflict.kind, &resolution) {
        (ConflictKind::EditedAfterRemoteDelete, ConflictResolutionAction::DualVersion(_))
        | (
            ConflictKind::ContentDiverged | ConflictKind::PathCollision,
            ConflictResolutionAction::RemoteDeleted(_),
        ) => {
            return Err("INVALID_RESOLUTION_FOR_CONFLICT_KIND".to_string());
        }
        _ => {}
    }

    // Capturar snapshot inmutable bajo FileLockCoordinator verificando expected_local_sha256
    let orig_path = ws_dir.join(&conflict.original_rel_path);
    let (snapshot_bytes, snapshot_sha, snapshot_md5) = {
        let lock_coord = get_file_lock_coordinator();
        lock_coord.with_file_lock(&conflict.original_rel_path, || {
            let (bytes, _, _, _) = read_file_snapshot(&orig_path, 0)
                .map_err(|e| format!("No se pudo leer '{}': {e}", conflict.original_rel_path))?;
            let sha = compute_sha256(&bytes);
            if sha != expected_local_sha256 {
                return Err("LOCAL_NOTE_CHANGED_DURING_RESOLUTION".to_string());
            }
            let md5 = compute_md5(&bytes);
            Ok::<_, String>((bytes, sha, md5))
        })?
    };

    let mut journal = load_ops_journal(ws_dir)?;
    let wal_op_id = format!("resconf_{conflict_id}");
    journal.pending_ops.push(JournalOp {
        op_id: wal_op_id.clone(),
        lyra_id: lyra_id.clone(),
        action: JournalAction::ResolveConflict {
            conflict_id: conflict_id.to_string(),
            resolution: resolution.clone(),
            snapshot_sha256: snapshot_sha.clone(),
            expected_remote_revision_id: conflict.latest_remote_revision_id.clone(),
            target_drive_id: conflict.drive_id.clone(),
            new_lyra_id: None,
        },
        started_at: now_ms(),
    });
    save_ops_journal(ws_dir, &journal)?;

    match resolution {
        ConflictResolutionAction::DualVersion(DualVersionResolution::KeepLocal) => {
            let Some(ref target_did) = conflict.drive_id else {
                return Err("Falta drive_id para KeepLocal".to_string());
            };
            let parent_did = manifest
                .files
                .get(&lyra_id)
                .map(|f| f.parent_drive_id.clone())
                .unwrap_or_else(|| manifest.drive_root_folder_id.clone());
            let alloc = run_cancellable(cancel, client.generate_ids(token, 1)).await?;
            let rep_id = new_hex_id();
            let rep = ReplaceRemoteFileOp {
                op_id: rep_id.clone(),
                lyra_id: lyra_id.clone(),
                old_drive_id: target_did.clone(),
                parent_drive_id: parent_did,
                rel_path: conflict.original_rel_path.clone(),
                expected_base_md5: conflict.latest_remote_md5.clone().unwrap_or_default(),
                expected_revision_id: conflict.latest_remote_revision_id.clone(),
                new_sha256: snapshot_sha,
                new_md5: snapshot_md5,
                phase: ReplacePhase::Prepared {
                    allocated_drive_id: alloc[0].clone(),
                },
            };
            let race = drive_replace_remote_file(
                client,
                token,
                ws_dir,
                account_key,
                manifest,
                &mut journal,
                &rep_id,
                rep,
                Some(&snapshot_bytes),
                cancel,
            )
            .await?;
            if race.is_some() {
                return Err("REMOTE_CHANGED_DURING_RESOLUTION".to_string());
            }

            if let Some(ref primary) = conflict.primary_copy {
                let p = ws_dir.join(&primary.rel_path);
                if p.exists() {
                    let _ = trash::delete(&p);
                }
                manifest.conflict_copy_ids.remove(&primary.copy_note_id);
            }
            for extra in &conflict.additional_snapshots {
                let p = ws_dir.join(&extra.rel_path);
                if p.exists() {
                    let _ = trash::delete(&p);
                }
                manifest.conflict_copy_ids.remove(&extra.copy_note_id);
            }
        }
        ConflictResolutionAction::DualVersion(DualVersionResolution::KeepRemote) => {
            let Some(ref primary) = conflict.primary_copy else {
                return Err("No existe copia remota para KeepRemote".to_string());
            };
            let copy_path = ws_dir.join(&primary.rel_path);
            let copy_bytes = fs::read(&copy_path)
                .map_err(|e| format!("No se pudo leer copia de conflicto: {e}"))?;
            let copy_sha = compute_sha256(&copy_bytes);
            let copy_md5 = compute_md5(&copy_bytes);

            let lock_coord = get_file_lock_coordinator();
            lock_coord.with_file_lock(&conflict.original_rel_path, || {
                if orig_path.exists() {
                    trash::delete(&orig_path).map_err(|e| e.to_string())?;
                }
                write_file_atomic_durable(&orig_path, &copy_bytes)?;
                let _ = trash::delete(&copy_path);
                Ok::<_, String>(())
            })?;
            manifest.conflict_copy_ids.remove(&primary.copy_note_id);
            for extra in &conflict.additional_snapshots {
                let p = ws_dir.join(&extra.rel_path);
                if p.exists() {
                    let _ = trash::delete(&p);
                }
                manifest.conflict_copy_ids.remove(&extra.copy_note_id);
            }
            if let Some(entry) = manifest.files.get_mut(&lyra_id) {
                entry.synced_sha256 = copy_sha;
                entry.synced_md5 = copy_md5;
                entry.sync_state = SyncItemState::Synced;
            }
        }
        ConflictResolutionAction::DualVersion(DualVersionResolution::KeepBoth) => {
            // Subir copia primaria como nota independiente con nuevo note_id y nuevo drive_id
            if let Some(ref primary) = conflict.primary_copy {
                manifest.conflict_copy_ids.remove(&primary.copy_note_id);
                let copy_path = ws_dir.join(&primary.rel_path);
                let copy_bytes = fs::read(&copy_path)
                    .map_err(|e| format!("No se pudo leer copia para KeepBoth: {e}"))?;
                let alloc = run_cancellable(cancel, client.generate_ids(token, 1)).await?;
                let file_name = Path::new(&primary.rel_path)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(&primary.rel_path);
                let parent_did = manifest
                    .files
                    .get(&lyra_id)
                    .map(|f| f.parent_drive_id.clone())
                    .unwrap_or_else(|| manifest.drive_root_folder_id.clone());
                let props = build_app_properties(
                    account_key,
                    ResourceKind::Note,
                    &primary.copy_note_id,
                    &[(APP_PROP_OP_ID, &wal_op_id)],
                );
                let meta = match run_cancellable(
                    cancel,
                    client.upload_file_with_id(
                        token,
                        &alloc[0],
                        &parent_did,
                        file_name,
                        &copy_bytes,
                        &Utc::now().to_rfc3339(),
                        props,
                    ),
                )
                .await?
                {
                    CreateOrConflict::Created(m) => m,
                    CreateOrConflict::ConflictAlreadyExists => {
                        match run_cancellable(cancel, client.get_item_status_granular(token, &alloc[0])).await? {
                            RemoteItemStatus::Active(m) => m,
                            other => return Err(format!("409 en KeepBoth: {other:?}")),
                        }
                    }
                };
                manifest.files.insert(
                    primary.copy_note_id.clone(),
                    FileManifestEntry {
                        lyra_id: primary.copy_note_id.clone(),
                        drive_id: meta.id,
                        parent_drive_id: parent_did,
                        rel_path: primary.rel_path.clone(),
                        synced_sha256: compute_sha256(&copy_bytes),
                        synced_md5: compute_md5(&copy_bytes),
                        synced_local_size: copy_bytes.len() as u64,
                        synced_local_mtime: now_ms(),
                        synced_remote_mtime: meta.modified_time.unwrap_or_default(),
                        sync_state: SyncItemState::Synced,
                    },
                );
            }
            // Y reemplazar original con snapshot local si tenía drive_id
            if let Some(ref target_did) = conflict.drive_id {
                let parent_did = manifest
                    .files
                    .get(&lyra_id)
                    .map(|f| f.parent_drive_id.clone())
                    .unwrap_or_else(|| manifest.drive_root_folder_id.clone());
                let alloc = run_cancellable(cancel, client.generate_ids(token, 1)).await?;
                let rep_id = new_hex_id();
                let rep = ReplaceRemoteFileOp {
                    op_id: rep_id.clone(),
                    lyra_id: lyra_id.clone(),
                    old_drive_id: target_did.clone(),
                    parent_drive_id: parent_did,
                    rel_path: conflict.original_rel_path.clone(),
                    expected_base_md5: conflict.latest_remote_md5.clone().unwrap_or_default(),
                    expected_revision_id: conflict.latest_remote_revision_id.clone(),
                    new_sha256: snapshot_sha,
                    new_md5: snapshot_md5,
                    phase: ReplacePhase::Prepared {
                        allocated_drive_id: alloc[0].clone(),
                    },
                };
                let _ = drive_replace_remote_file(
                    client,
                    token,
                    ws_dir,
                    account_key,
                    manifest,
                    &mut journal,
                    &rep_id,
                    rep,
                    Some(&snapshot_bytes),
                    cancel,
                )
                .await?;
            }
        }
        ConflictResolutionAction::RemoteDeleted(RemoteDeletedResolution::KeepLocalAsNewNote) => {
            // Identidad 100% nueva (nuevo note_id/lyra_id + nuevo drive_id) para que el tombstone antiguo jamás bloquee la nota
            let _ = crate::local_identity::retire_deleted_note_if_id(
                ws_dir,
                &conflict.original_rel_path,
                &lyra_id,
            );
            let (new_note_id, _) =
                crate::local_identity::open_note(ws_dir, &conflict.original_rel_path)?;
            let alloc = run_cancellable(cancel, client.generate_ids(token, 1)).await?;
            let parent_did = manifest
                .files
                .get(&lyra_id)
                .map(|f| f.parent_drive_id.clone())
                .unwrap_or_else(|| manifest.drive_root_folder_id.clone());
            let file_name = Path::new(&conflict.original_rel_path)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&conflict.original_rel_path);
            let props = build_app_properties(
                account_key,
                ResourceKind::Note,
                &new_note_id,
                &[(APP_PROP_OP_ID, &wal_op_id)],
            );
            let meta = match run_cancellable(
                cancel,
                client.upload_file_with_id(
                    token,
                    &alloc[0],
                    &parent_did,
                    file_name,
                    &snapshot_bytes,
                    &Utc::now().to_rfc3339(),
                    props,
                ),
            )
            .await?
            {
                CreateOrConflict::Created(m) => m,
                CreateOrConflict::ConflictAlreadyExists => {
                    match run_cancellable(cancel, client.get_item_status_granular(token, &alloc[0])).await? {
                        RemoteItemStatus::Active(m) => m,
                        other => return Err(format!("409 en KeepLocalAsNewNote: {other:?}")),
                    }
                }
            };
            manifest.files.remove(&lyra_id);
            manifest.files.insert(
                new_note_id.clone(),
                FileManifestEntry {
                    lyra_id: new_note_id,
                    drive_id: meta.id,
                    parent_drive_id: parent_did,
                    rel_path: conflict.original_rel_path.clone(),
                    synced_sha256: snapshot_sha,
                    synced_md5: snapshot_md5,
                    synced_local_size: snapshot_bytes.len() as u64,
                    synced_local_mtime: now_ms(),
                    synced_remote_mtime: meta.modified_time.unwrap_or_default(),
                    sync_state: SyncItemState::Synced,
                },
            );
        }
        ConflictResolutionAction::RemoteDeleted(RemoteDeletedResolution::DiscardLocalToTrash) => {
            let lock_coord = get_file_lock_coordinator();
            lock_coord.with_file_lock(&conflict.original_rel_path, || {
                if orig_path.exists() {
                    trash::delete(&orig_path).map_err(|e| e.to_string())
                } else {
                    Ok(())
                }
            })?;
            manifest.files.remove(&lyra_id);
        }
    }

    manifest.unresolved_conflicts.remove(&lyra_id);
    manifest.last_status = if manifest.unresolved_conflicts.is_empty() {
        BackupHealthStatus::Healthy
    } else {
        BackupHealthStatus::HasConflicts
    };
    save_manifest_v3(ws_dir, manifest)?;
    journal.pending_ops.retain(|o| o.op_id != wal_op_id);
    clear_ops_journal_if_empty(ws_dir, &journal)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn spawn_seq_server<F>(handler: F) -> (String, std::thread::JoinHandle<()>)
    where
        F: FnOnce(tiny_http::Server) + Send + 'static,
    {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let url = format!("http://127.0.0.1:{port}");
        let h = std::thread::spawn(move || handler(server));
        (url, h)
    }

    #[tokio::test]
    async fn test_commit_recoverable_multi_file_crash_between_manifest_and_cache() {
        let dir = TempDir::new().unwrap();
        let mut manifest = BackupManifestV3::new("dev".into(), "sub".into(), "a@b.com".into());
        manifest.files.insert(
            "n1".into(),
            FileManifestEntry {
                lyra_id: "n1".into(),
                drive_id: "d1".into(),
                parent_drive_id: "root".into(),
                rel_path: "nota.md".into(),
                synced_sha256: "sha".into(),
                synced_md5: "md5".into(),
                synced_local_size: 3,
                synced_local_mtime: 1,
                synced_remote_mtime: "t".into(),
                sync_state: SyncItemState::Synced,
            },
        );
        save_manifest_v3(dir.path(), &manifest).unwrap();

        let commit = LocalTombstoneCommitRecord {
            event_id: "ev_crash".into(),
            lyra_id: "n1".into(),
            kind: DeletionKind::File,
            rel_path_hint: "nota.md".into(),
            notification_id: "tombstone:ev_crash".into(),
            created_at: 500,
        };
        let mut journal = OpsJournal::default();
        journal.pending_ops.push(JournalOp {
            op_id: "apply_1".into(),
            lyra_id: "n1".into(),
            action: JournalAction::LocalTombstoneApply(LocalTombstoneApplyOp {
                event_id: "ev_crash".into(),
                lyra_id: "n1".into(),
                target_drive_id: "d1".into(),
                kind: DeletionKind::File,
                rel_path: "nota.md".into(),
                expected_local_sha256: "sha".into(),
                phase: LocalApplyPhase::FilesystemEffectConfirmed { commit },
            }),
            started_at: 500,
        });
        save_ops_journal(dir.path(), &journal).unwrap();

        // Simular que el manifiesto ya se había actualizado pero caché+WAL quedaron pendientes
        manifest.files.remove("n1");
        save_manifest_v3(dir.path(), &manifest).unwrap();

        let gate = tokio::sync::RwLock::new(WorkspaceState {
            workspace_id: "local".into(),
            workspace_dir: dir.path().to_path_buf(),
            workspace_rel: "workspaces/local".into(),
            account_sub: None,
            epoch: 1,
        });
        let tree_gate = tokio::sync::RwLock::new(());
        let mut cache = TombstonesCache::default();

        recover_local_tombstone_apply_ops(dir.path(), &mut manifest, &mut cache, &gate, &tree_gate)
            .await
            .unwrap();

        assert!(!manifest.files.contains_key("n1"));
        assert!(cache.applied_event_ids.contains("ev_crash"));
        assert!(cache.notifications.contains_key("tombstone:ev_crash"));
        assert!(load_ops_journal(dir.path()).unwrap().pending_ops.is_empty());
    }

    #[tokio::test]
    async fn test_edited_after_remote_delete_rejects_keep_remote_and_creates_new_identity() {
        let dir = TempDir::new().unwrap();
        std::fs::write(dir.path().join("editada.md"), b"nueva version local").unwrap();
        let (old_id, _) = crate::local_identity::open_note(dir.path(), "editada.md").unwrap();
        let sha_local = compute_sha256(b"nueva version local");

        let mut manifest = BackupManifestV3::new("dev".into(), "sub".into(), "a@b.com".into());
        manifest.drive_root_folder_id = "root_d".into();
        manifest.unresolved_conflicts.insert(
            old_id.clone(),
            ConflictRecord {
                conflict_id: "conf_1".into(),
                lyra_id: old_id.clone(),
                kind: ConflictKind::EditedAfterRemoteDelete,
                drive_id: Some("d_old".into()),
                original_rel_path: "editada.md".into(),
                base_sha256: Some("sha0".into()),
                base_md5: None,
                local_sha256_at_detection: sha_local.clone(),
                primary_copy: None,
                additional_snapshots: Vec::new(),
                latest_remote_md5: None,
                latest_remote_sha256: None,
                latest_remote_revision_id: None,
                latest_remote_mtime: None,
                detected_at: 100,
            },
        );

        let client_dummy = DriveClient::new_with_base_url("http://127.0.0.1:9999".into()).unwrap();
        let (cancel, _guard) = CycleCancellation::register_new();

        // 1. KeepRemote debe ser rechazado en EditedAfterRemoteDelete
        let bad = resolve_conflict_core(
            &client_dummy,
            "tok",
            dir.path(),
            "acct",
            &mut manifest,
            "conf_1",
            ConflictResolutionAction::DualVersion(DualVersionResolution::KeepRemote),
            &sha_local,
            &cancel,
        )
        .await;
        assert_eq!(bad.unwrap_err(), "INVALID_RESOLUTION_FOR_CONFLICT_KIND");

        // 2. KeepLocalAsNewNote genera un nuevo note_id/lyra_id + nuevo drive_id
        let (base_url, handle) = spawn_seq_server(|server| {
            // generateIds
            if let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_secs(5)) {
                let _ = req.respond(tiny_http::Response::from_string(r#"{"ids":["d_new_id"]}"#));
            }
            // upload_file_with_id
            if let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_secs(5)) {
                let body = r#"{"id":"d_new_id","name":"editada.md","trashed":false}"#;
                let _ = req.respond(tiny_http::Response::from_string(body));
            }
        });
        let client = DriveClient::new_with_base_url(base_url).unwrap();
        resolve_conflict_core(
            &client,
            "tok",
            dir.path(),
            "acct",
            &mut manifest,
            "conf_1",
            ConflictResolutionAction::RemoteDeleted(RemoteDeletedResolution::KeepLocalAsNewNote),
            &sha_local,
            &cancel,
        )
        .await
        .unwrap();

        assert!(manifest.unresolved_conflicts.is_empty());
        assert!(!manifest.files.contains_key(&old_id));
        let new_entry = manifest.files.values().next().unwrap();
        assert_ne!(new_entry.lyra_id, old_id);
        assert_eq!(new_entry.drive_id, "d_new_id");
        let _ = handle.join();
    }
}
