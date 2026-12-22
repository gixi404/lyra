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
                crate::local_identity::register_restored_note_id(
                    ws_dir,
                    &primary.rel_path,
                    &primary.copy_note_id,
                )?;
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
                crate::local_identity::relink_or_open_note(ws_dir, &conflict.original_rel_path)?;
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

fn copy_dir_non_dot_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    copy_dir_backup_entries(src, dst, true)
}

fn copy_dir_backup_entries(src: &Path, dst: &Path, is_root: bool) -> Result<(), String> {
    if !src.exists() {
        return Ok(());
    }
    fs::create_dir_all(dst).map_err(|e| format!("Error creando respaldo preventivo '{}': {e}", dst.display()))?;
    for entry in fs::read_dir(src).map_err(|e| format!("Error leyendo '{}': {e}", src.display()))? {
        let entry = entry.map_err(|e| e.to_string())?;
        let fname = entry.file_name().to_string_lossy().to_string();
        let is_prefs_backup = is_root && fname == super::types::LYRA_PREFERENCES_BACKUP_FILE;
        if fname.starts_with('.') && !is_prefs_backup {
            continue;
        }
        let s = entry.path();
        let d = dst.join(&fname);
        let meta = fs::symlink_metadata(&s).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            if is_prefs_backup {
                continue;
            }
            copy_dir_backup_entries(&s, &d, false)?;
        } else if meta.is_file() {
            fs::copy(&s, &d).map_err(|e| format!("Error copiando '{}' al respaldo preventivo: {e}", s.display()))?;
        }
    }
    Ok(())
}

fn clear_dir_non_dot_entries(dir: &Path) -> Result<(), String> {
    if !dir.exists() {
        return Ok(());
    }
    for entry in fs::read_dir(dir).map_err(|e| format!("Error leyendo '{}': {e}", dir.display()))? {
        let entry = entry.map_err(|e| e.to_string())?;
        let fname = entry.file_name().to_string_lossy().to_string();
        let is_prefs_backup = fname == super::types::LYRA_PREFERENCES_BACKUP_FILE;
        if fname.starts_with('.') && !is_prefs_backup {
            continue;
        }
        let p = entry.path();
        if p.is_dir() {
            if is_prefs_backup {
                continue;
            }
            fs::remove_dir_all(&p).map_err(|e| format!("Error limpiando '{}': {e}", p.display()))?;
        } else {
            fs::remove_file(&p).map_err(|e| format!("Error limpiando '{}': {e}", p.display()))?;
        }
    }
    Ok(())
}

#[derive(Debug, Default)]
pub struct InitialMergeReport {
    pub downloaded: Vec<String>,
    pub remote_preferences_json: Option<String>,
}

/// Nombre de la copia de conflicto de Drive: `nombre (Drive).ext`, `nombre (Drive) (2).ext`, ...
fn drive_conflict_candidate(rel_path: &str, counter: Option<usize>) -> String {
    let p = Path::new(rel_path);
    let parent = p
        .parent()
        .and_then(|d| d.to_str())
        .filter(|s| !s.is_empty());
    let stem = p
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("nota");
    let ext = p.extension().and_then(|e| e.to_str());
    let base = match (ext, counter) {
        (Some(e), None) => format!("{stem} (Drive).{e}"),
        (Some(e), Some(n)) => format!("{stem} (Drive) ({n}).{e}"),
        (None, None) => format!("{stem} (Drive)"),
        (None, Some(n)) => format!("{stem} (Drive) ({n})"),
    };
    match parent {
        Some(dir) => format!("{dir}/{base}"),
        None => base,
    }
}

/// `true` si ya existe una copia de conflicto `(Drive)` de `rel_path` con exactamente ese SHA-256.
/// Evita crear duplicados `(Drive) (2)`, `(Drive) (3)`... si la importación se reintenta tras una interrupción.
fn drive_conflict_copy_with_sha_exists(ws_dir: &Path, rel_path: &str, sha256: &str) -> bool {
    let mut counter: Option<usize> = None;
    loop {
        let candidate = ws_dir.join(drive_conflict_candidate(rel_path, counter));
        if !candidate.exists() {
            return false;
        }
        if super::scanner::stream_file_hashes(&candidate)
            .map(|(sha, ..)| sha == sha256)
            .unwrap_or(false)
        {
            return true;
        }
        counter = Some(counter.map_or(2, |n| n + 1));
    }
}

pub fn unique_drive_conflict_rel_path(ws_dir: &Path, rel_path: &str) -> String {
    let build_candidate = |counter: Option<usize>| drive_conflict_candidate(rel_path, counter);

    let first = build_candidate(None);
    if !ws_dir.join(&first).exists() {
        return first;
    }
    let mut counter = 2usize;
    loop {
        let candidate = build_candidate(Some(counter));
        if !ws_dir.join(&candidate).exists() {
            return candidate;
        }
        counter += 1;
    }
}

/// Importa carpetas (incluidas vacías) y notas desde Drive sin sobrescribir archivos locales:
/// - Si no existe en local: descarga y registra la nota.
/// - Si existe con igual SHA-256: no hace nada.
/// - Si existe con distinto SHA-256: conserva el local intacto y guarda la copia de Drive como `nombre (Drive).ext`.
/// - No sobrescribe `.lyra_preferences.json` local; si existe en Drive, devuelve su contenido para comparación/decisión.
pub async fn import_remote_merge_non_destructive(
    client: &DriveClient,
    token: &str,
    ws_dir: &Path,
    manifest: &mut BackupManifestV3,
    remote_scan: &RemoteWorkspaceScan,
    cancel: &CycleCancellation,
) -> Result<InitialMergeReport, String> {
    let local_scan = super::scanner::scan_local_complete(ws_dir)?;
    let mut report = InitialMergeReport::default();

    let mut folders: Vec<_> = remote_scan.folders_by_id.values().collect();
    folders.sort_by_key(|f| (f.rel_path.matches('/').count(), f.rel_path.clone()));
    for f in folders {
        if !super::sync::is_safe_relative_path(&format!("{}/_probe.md", f.rel_path)) {
            continue;
        }
        let target_dir = ws_dir.join(&f.rel_path);
        let remote_parent_drive_id = f
            .meta
            .parents
            .as_ref()
            .and_then(|p| p.first())
            .cloned()
            .unwrap_or_else(|| manifest.drive_root_folder_id.clone());
        if !target_dir.exists() {
            fs::create_dir_all(&target_dir)
                .map_err(|e| format!("No se pudo importar carpeta '{}': {e}", f.rel_path))?;
            let marker_path = target_dir.join(".lyra_folder_id.json");
            let marker_bytes = serde_json::json!({ "version": 1, "id": f.lyra_id }).to_string();
            write_file_atomic_durable(&marker_path, marker_bytes.as_bytes())?;
            manifest.folders.entry(f.lyra_id.clone()).or_insert_with(|| FolderManifestEntry {
                lyra_id: f.lyra_id.clone(),
                drive_id: f.meta.id.clone(),
                parent_drive_id: remote_parent_drive_id,
                rel_path: f.rel_path.clone(),
            });
        } else if target_dir.is_dir() {
            let local_fid = local_scan
                .folders
                .get(&f.rel_path)
                .and_then(|lf| lf.folder_id.clone());
            let local_claimed_remotely = local_fid
                .as_ref()
                .is_some_and(|id| id != &f.lyra_id && (manifest.folders.contains_key(id) || remote_scan.folders_by_id.contains_key(id)));
            if !local_claimed_remotely {
                if local_fid.as_deref() != Some(f.lyra_id.as_str()) {
                    let marker_path = target_dir.join(".lyra_folder_id.json");
                    let marker_bytes = serde_json::json!({ "version": 1, "id": f.lyra_id }).to_string();
                    write_file_atomic_durable(&marker_path, marker_bytes.as_bytes())?;
                }
                manifest.folders.entry(f.lyra_id.clone()).or_insert_with(|| FolderManifestEntry {
                    lyra_id: f.lyra_id.clone(),
                    drive_id: f.meta.id.clone(),
                    parent_drive_id: remote_parent_drive_id,
                    rel_path: f.rel_path.clone(),
                });
            }
        }
    }

    for (lyra_id, entries) in &remote_scan.notes_by_id {
        let Some(entry) = entries.first() else {
            continue;
        };
        let bytes = run_cancellable(cancel, client.download_file(token, &entry.meta.id)).await?;
        let remote_md5 = compute_md5(&bytes);
        if let Some(ref expected) = entry.meta.md5_checksum {
            if &remote_md5 != expected {
                return Err(format!("Integridad MD5 fallida al importar '{}'", entry.rel_path));
            }
        }
        let remote_sha = compute_sha256(&bytes);

        if entry.rel_path == super::types::LYRA_PREFERENCES_BACKUP_FILE {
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
                    synced_local_size: bytes.len() as u64,
                    synced_local_mtime: now_ms(),
                    synced_remote_mtime: entry.meta.modified_time.clone().unwrap_or_default(),
                    sync_state: SyncItemState::Synced,
                },
            );
            if let Ok(text) = String::from_utf8(bytes) {
                report.remote_preferences_json = Some(text);
            }
            continue;
        }

        let target_path = ensure_safe_parent_hierarchy(ws_dir, &entry.rel_path)?;
        if !target_path.exists() {
            write_file_atomic_durable(&target_path, &bytes)?;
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
                    synced_local_size: bytes.len() as u64,
                    synced_local_mtime: now_ms(),
                    synced_remote_mtime: entry.meta.modified_time.clone().unwrap_or_default(),
                    sync_state: SyncItemState::Synced,
                },
            );
            report.downloaded.push(entry.rel_path.clone());
        } else {
            let (local_sha, local_size, local_mtime, local_note_id) =
                if let Some(local_note) = local_scan.notes.get(&entry.rel_path) {
                    (
                        local_note.sha256.clone(),
                        local_note.size,
                        local_note.mtime_ms,
                        local_note.note_id.clone(),
                    )
                } else {
                    let (sha, _, size, mtime) = super::scanner::stream_file_hashes(&target_path)?;
                    let nid = crate::local_identity::registered_note_id(ws_dir, &entry.rel_path)
                        .ok()
                        .flatten();
                    (sha, size, mtime, nid)
                };
            if local_sha == remote_sha {
                let local_claimed_remotely = local_note_id
                    .as_ref()
                    .is_some_and(|id| id != lyra_id && (manifest.files.contains_key(id) || remote_scan.notes_by_id.contains_key(id)));
                if !local_claimed_remotely {
                    if let Some(ref old_id) = local_note_id {
                        if old_id != lyra_id {
                            let _ = crate::local_identity::retire_deleted_note_if_id(ws_dir, &entry.rel_path, old_id);
                        }
                    }
                    if local_note_id.as_deref() != Some(lyra_id.as_str()) {
                        crate::local_identity::register_restored_note_id(ws_dir, &entry.rel_path, lyra_id)?;
                    }
                    manifest.files.entry(lyra_id.clone()).or_insert_with(|| FileManifestEntry {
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
                        synced_local_size: local_size,
                        synced_local_mtime: local_mtime,
                        synced_remote_mtime: entry.meta.modified_time.clone().unwrap_or_default(),
                        sync_state: SyncItemState::Synced,
                    });
                }
            } else if !drive_conflict_copy_with_sha_exists(ws_dir, &entry.rel_path, &remote_sha) {
                let conflict_rel = unique_drive_conflict_rel_path(ws_dir, &entry.rel_path);
                let conflict_path = ensure_safe_parent_hierarchy(ws_dir, &conflict_rel)?;
                write_file_atomic_durable(&conflict_path, &bytes)?;
                report.downloaded.push(conflict_rel);
            }
        }
    }

    Ok(report)
}

/// Restaura atómicamente una copia completa de Google Drive con respaldo preventivo local
/// y rollback completo si cualquier descarga, verificación MD5 o escritura falla a mitad.
pub async fn restore_snapshot_atomic_with_rollback(
    client: &DriveClient,
    token: &str,
    ws_dir: &Path,
    manifest: &mut BackupManifestV3,
    remote_scan: &RemoteWorkspaceScan,
    cancel: &CycleCancellation,
) -> Result<Vec<String>, String> {
    let staging_dir = ws_dir.join(".lyra_restore_staging");
    if staging_dir.exists() {
        let _ = fs::remove_dir_all(&staging_dir);
    }
    fs::create_dir_all(&staging_dir)
        .map_err(|e| format!("No se pudo preparar staging de restauración: {e}"))?;

    // 1. Descargar y verificar todas las notas en staging antes de tocar ws_dir
    let mut staged_notes: Vec<(String, super::scanner::VerifiedRemoteEntry, Vec<u8>, String, String)> = Vec::new();
    for (lyra_id, entries) in &remote_scan.notes_by_id {
        let Some(entry) = entries.first() else {
            continue;
        };
        let download_res = run_cancellable(cancel, client.download_file(token, &entry.meta.id)).await;
        let bytes = match download_res {
            Ok(b) => b,
            Err(e) => {
                let _ = fs::remove_dir_all(&staging_dir);
                return Err(e);
            }
        };
        let remote_md5 = compute_md5(&bytes);
        if let Some(ref expected) = entry.meta.md5_checksum {
            if &remote_md5 != expected {
                let _ = fs::remove_dir_all(&staging_dir);
                return Err(format!("Integridad MD5 fallida al restaurar '{}'", entry.rel_path));
            }
        }
        let remote_sha = compute_sha256(&bytes);
        staged_notes.push((lyra_id.clone(), entry.clone(), bytes, remote_sha, remote_md5));
    }

    // 2. Respaldo preventivo local antes de aplicar cambios en ws_dir
    let preventive_dir = ws_dir.join(format!(".lyra_preventive_backup_{}", now_ms()));
    if let Err(e) = copy_dir_non_dot_recursive(ws_dir, &preventive_dir) {
        let _ = fs::remove_dir_all(&staging_dir);
        let _ = fs::remove_dir_all(&preventive_dir);
        return Err(e);
    }

    let apply_res: Result<Vec<String>, String> = (|| {
        clear_dir_non_dot_entries(ws_dir)?;
        manifest.files.clear();
        manifest.folders.clear();

        let mut folders: Vec<_> = remote_scan.folders_by_id.values().collect();
        folders.sort_by_key(|f| (f.rel_path.matches('/').count(), f.rel_path.clone()));
        for f in folders {
            let target_dir = ws_dir.join(&f.rel_path);
            fs::create_dir_all(&target_dir)
                .map_err(|e| format!("No se pudo restaurar carpeta '{}': {e}", f.rel_path))?;
            let marker_path = target_dir.join(".lyra_folder_id.json");
            let marker_bytes = serde_json::json!({ "version": 1, "id": f.lyra_id }).to_string();
            write_file_atomic_durable(&marker_path, marker_bytes.as_bytes())?;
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

        let mut restored = Vec::new();
        for (lyra_id, entry, bytes, remote_sha, remote_md5) in staged_notes {
            let target_path = ensure_safe_parent_hierarchy(ws_dir, &entry.rel_path)?;
            write_file_atomic_durable(&target_path, &bytes)?;
            if entry.rel_path != super::types::LYRA_PREFERENCES_BACKUP_FILE {
                if let Ok(Some(old_id)) = crate::local_identity::registered_note_id(ws_dir, &entry.rel_path) {
                    if old_id != lyra_id {
                        let _ = crate::local_identity::retire_deleted_note_if_id(ws_dir, &entry.rel_path, &old_id);
                    }
                }
                crate::local_identity::register_restored_note_id(ws_dir, &entry.rel_path, &lyra_id)?;
            }
            manifest.files.insert(
                lyra_id.clone(),
                FileManifestEntry {
                    lyra_id,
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
                    synced_local_size: bytes.len() as u64,
                    synced_local_mtime: now_ms(),
                    synced_remote_mtime: entry.meta.modified_time.clone().unwrap_or_default(),
                    sync_state: SyncItemState::Synced,
                },
            );
            restored.push(entry.rel_path);
        }

        manifest.last_known_snapshot_id = super::backup::compute_remote_snapshot_id(remote_scan);
        manifest.last_status = BackupHealthStatus::Healthy;
        manifest.last_error = None;
        save_manifest_v3(ws_dir, manifest)?;
        Ok(restored)
    })();

    let _ = fs::remove_dir_all(&staging_dir);
    if apply_res.is_err() {
        let _ = clear_dir_non_dot_entries(ws_dir);
        let _ = copy_dir_non_dot_recursive(&preventive_dir, ws_dir);
    }
    apply_res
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

    #[test]
    fn test_scanner_includes_lyra_preferences_backup_with_sha256_and_id() {
        let dir = TempDir::new().unwrap();
        let prefs_bytes = br#"{"schemaVersion":1,"preferences":{"theme":"dark"}}"#;
        fs::write(dir.path().join(super::super::types::LYRA_PREFERENCES_BACKUP_FILE), prefs_bytes).unwrap();
        fs::write(dir.path().join(".preferences.json"), br#"{"theme":"light"}"#).unwrap();
        fs::write(dir.path().join("nota.md"), b"hola").unwrap();

        let scan = super::super::scanner::scan_local_complete(dir.path()).unwrap();
        let prefs_entry = scan
            .notes
            .get(super::super::types::LYRA_PREFERENCES_BACKUP_FILE)
            .expect(".lyra_preferences.json debe incluirse en el snapshot");
        assert_eq!(
            prefs_entry.note_id.as_deref(),
            Some(super::super::types::LYRA_PREFERENCES_BACKUP_LYRA_ID)
        );
        assert_eq!(prefs_entry.sha256, compute_sha256(prefs_bytes));
        assert!(!scan.notes.contains_key(".preferences.json"));
    }

    #[tokio::test]
    async fn test_restore_snapshot_includes_preferences_and_rolls_back_on_error() {
        use super::super::scanner::{RemoteWorkspaceScan, VerifiedRemoteEntry};
        use super::super::types::{DriveFileMetadata, ProtocolCompatibility};

        let dir = TempDir::new().unwrap();
        let local_prefs = br#"{"schemaVersion":1,"preferences":{"theme":"light"}}"#;
        fs::write(dir.path().join(super::super::types::LYRA_PREFERENCES_BACKUP_FILE), local_prefs).unwrap();
        fs::write(dir.path().join("local.md"), b"local content").unwrap();

        let remote_prefs = br#"{"schemaVersion":1,"preferences":{"theme":"dark","font":"font-inter"}}"#;
        let remote_prefs_md5 = compute_md5(remote_prefs);
        let remote_note = b"restored note";
        let remote_note_md5 = compute_md5(remote_note);

        let build_scan = |include_prefs: bool, note_md5: &str| {
            let mut scan = RemoteWorkspaceScan::default();
            if include_prefs {
                scan.notes_by_id.insert(
                    super::super::types::LYRA_PREFERENCES_BACKUP_LYRA_ID.to_string(),
                    vec![VerifiedRemoteEntry {
                        meta: DriveFileMetadata {
                            id: "d_prefs".to_string(),
                            name: super::super::types::LYRA_PREFERENCES_BACKUP_FILE.to_string(),
                            mime_type: Some("application/json".to_string()),
                            parents: Some(vec!["root_1".to_string()]),
                            created_time: None,
                            modified_time: Some("2026-01-01T00:00:00Z".to_string()),
                            md5_checksum: Some(remote_prefs_md5.clone()),
                            head_revision_id: None,
                            trashed: Some(false),
                            app_properties: None,
                        },
                        rel_path: super::super::types::LYRA_PREFERENCES_BACKUP_FILE.to_string(),
                        lyra_id: super::super::types::LYRA_PREFERENCES_BACKUP_LYRA_ID.to_string(),
                        compat: ProtocolCompatibility::Compatible,
                    }],
                );
            }
            scan.notes_by_id.insert(
                "00000000000000000000000000000001".to_string(),
                vec![VerifiedRemoteEntry {
                    meta: DriveFileMetadata {
                        id: "d_note_1".to_string(),
                        name: "restored.md".to_string(),
                        mime_type: Some("text/markdown".to_string()),
                        parents: Some(vec!["root_1".to_string()]),
                        created_time: None,
                        modified_time: Some("2026-01-01T00:00:00Z".to_string()),
                        md5_checksum: Some(note_md5.to_string()),
                        head_revision_id: None,
                        trashed: Some(false),
                        app_properties: None,
                    },
                    rel_path: "restored.md".to_string(),
                    lyra_id: "00000000000000000000000000000001".to_string(),
                    compat: ProtocolCompatibility::Compatible,
                }],
            );
            scan
        };

        // 1. Rollback si falla la verificación MD5 de una nota durante la restauración
        let (base_url_fail, handle_fail) = spawn_seq_server({
            let rp = remote_prefs.to_vec();
            let rn = remote_note.to_vec();
            move |server| {
                for _ in 0..2 {
                    if let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_secs(15)) {
                        let url = req.url().to_string();
                        if url.contains("d_prefs") {
                            let _ = req.respond(tiny_http::Response::from_data(rp.clone()));
                        } else {
                            let _ = req.respond(tiny_http::Response::from_data(rn.clone()));
                        }
                    }
                }
            }
        });
        let client_fail = DriveClient::new_with_base_url(base_url_fail).unwrap();
        let mut manifest = BackupManifestV3::new(
            "desktop".to_string(),
            "sub1".to_string(),
            "a@b.com".to_string(),
        );
        manifest.drive_root_folder_id = "root_1".to_string();
        let (cancel, _guard) = CycleCancellation::register_new();
        let bad_scan = build_scan(true, "deadbeef000000000000000000000000");
        let err = restore_snapshot_atomic_with_rollback(&client_fail, "tok", dir.path(), &mut manifest, &bad_scan, &cancel)
            .await
            .unwrap_err();
        assert!(err.contains("Integridad MD5 fallida"));
        assert_eq!(
            fs::read(dir.path().join(super::super::types::LYRA_PREFERENCES_BACKUP_FILE)).unwrap(),
            local_prefs
        );
        assert!(dir.path().join("local.md").exists());
        let _ = handle_fail.join();

        // 1b. Rollback si falla a mitad de la aplicación en disco (después de limpiar ws_dir)
        let (base_url_mid, handle_mid) = spawn_seq_server({
            let rp = remote_prefs.to_vec();
            let rn = remote_note.to_vec();
            move |server| {
                for _ in 0..2 {
                    if let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_secs(15)) {
                        let url = req.url().to_string();
                        if url.contains("d_prefs") {
                            let _ = req.respond(tiny_http::Response::from_data(rp.clone()));
                        } else {
                            let _ = req.respond(tiny_http::Response::from_data(rn.clone()));
                        }
                    }
                }
            }
        });
        let client_mid = DriveClient::new_with_base_url(base_url_mid).unwrap();
        let mut mid_scan = build_scan(true, &remote_note_md5);
        if let Some(entries) = mid_scan.notes_by_id.get_mut("00000000000000000000000000000001") {
            entries[0].rel_path = "../unsafe_escape.md".to_string();
        }
        let mid_err = restore_snapshot_atomic_with_rollback(&client_mid, "tok", dir.path(), &mut manifest, &mid_scan, &cancel)
            .await
            .unwrap_err();
        assert!(mid_err.contains("inválido") || mid_err.contains("seguro"));
        assert_eq!(
            fs::read(dir.path().join(super::super::types::LYRA_PREFERENCES_BACKUP_FILE)).unwrap(),
            local_prefs
        );
        assert!(dir.path().join("local.md").exists());
        let _ = handle_mid.join();

        // 2. Restauración exitosa incluyendo .lyra_preferences.json
        let (base_url_ok, handle_ok) = spawn_seq_server({
            let rp = remote_prefs.to_vec();
            let rn = remote_note.to_vec();
            move |server| {
                for _ in 0..2 {
                    if let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_secs(15)) {
                        let url = req.url().to_string();
                        if url.contains("d_prefs") {
                            let _ = req.respond(tiny_http::Response::from_data(rp.clone()));
                        } else {
                            let _ = req.respond(tiny_http::Response::from_data(rn.clone()));
                        }
                    }
                }
            }
        });
        let client_ok = DriveClient::new_with_base_url(base_url_ok).unwrap();
        let ok_scan = build_scan(true, &remote_note_md5);
        let restored = restore_snapshot_atomic_with_rollback(&client_ok, "tok", dir.path(), &mut manifest, &ok_scan, &cancel)
            .await
            .unwrap();
        assert!(restored.contains(&super::super::types::LYRA_PREFERENCES_BACKUP_FILE.to_string()));
        assert_eq!(
            fs::read(dir.path().join(super::super::types::LYRA_PREFERENCES_BACKUP_FILE)).unwrap(),
            remote_prefs
        );
        assert_eq!(fs::read(dir.path().join("restored.md")).unwrap(), remote_note);
        let _ = handle_ok.join();

        // 3. Retrocompatibilidad: snapshot antiguo sin .lyra_preferences.json restaura sin fallar
        let (base_url_legacy, handle_legacy) = spawn_seq_server({
            let rn = remote_note.to_vec();
            move |server| {
                if let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_secs(5)) {
                    let _ = req.respond(tiny_http::Response::from_data(rn.clone()));
                }
            }
        });
        let client_legacy = DriveClient::new_with_base_url(base_url_legacy).unwrap();
        let legacy_scan = build_scan(false, &remote_note_md5);
        let legacy_restored =
            restore_snapshot_atomic_with_rollback(&client_legacy, "tok", dir.path(), &mut manifest, &legacy_scan, &cancel)
                .await
                .unwrap();
        assert_eq!(legacy_restored, vec!["restored.md".to_string()]);
        assert!(!dir.path().join(super::super::types::LYRA_PREFERENCES_BACKUP_FILE).exists());
        let _ = handle_legacy.join();
    }

    #[tokio::test]
    async fn test_initial_merge_import_preserves_local_and_creates_drive_suffix_on_diff_sha() {
        use super::super::scanner::{RemoteWorkspaceScan, VerifiedRemoteEntry};
        use super::super::types::{DriveFileMetadata, ProtocolCompatibility};

        let dir = TempDir::new().unwrap();
        // Archivo local con distinto contenido (debe conservarse intacto y crear "ideas (Drive).md")
        fs::write(dir.path().join("ideas.md"), b"contenido local").unwrap();
        // Archivo local con igual contenido (no debe duplicarse)
        fs::write(dir.path().join("igual.md"), b"mismo contenido").unwrap();
        // Preferencias locales previas (no deben sobrescribirse automáticamente)
        let local_prefs = br#"{"schemaVersion":1,"preferences":{"theme":"light"}}"#;
        fs::write(dir.path().join(super::super::types::LYRA_PREFERENCES_BACKUP_FILE), local_prefs).unwrap();

        let remote_ideas = b"contenido en drive";
        let remote_same = b"mismo contenido";
        let remote_only = b"solo en drive";
        let remote_prefs = br#"{"schemaVersion":1,"preferences":{"theme":"dark"}}"#;

        let mut scan = RemoteWorkspaceScan::default();
        scan.folders_by_id.insert(
            "folder_empty".to_string(),
            VerifiedRemoteEntry {
                meta: DriveFileMetadata {
                    id: "d_folder_empty".to_string(),
                    name: "CarpetaVacia".to_string(),
                    mime_type: Some("application/vnd.google-apps.folder".to_string()),
                    parents: Some(vec!["root_1".to_string()]),
                    created_time: None,
                    modified_time: None,
                    md5_checksum: None,
                    head_revision_id: None,
                    trashed: Some(false),
                    app_properties: None,
                },
                rel_path: "CarpetaVacia".to_string(),
                lyra_id: "00000000000000000000000000000010".to_string(),
                compat: ProtocolCompatibility::Compatible,
            },
        );
        let add_note = |scan: &mut RemoteWorkspaceScan, did: &str, lid: &str, rel: &str, bytes: &[u8]| {
            scan.notes_by_id.insert(
                lid.to_string(),
                vec![VerifiedRemoteEntry {
                    meta: DriveFileMetadata {
                        id: did.to_string(),
                        name: Path::new(rel).file_name().unwrap().to_string_lossy().to_string(),
                        mime_type: Some("text/plain".to_string()),
                        parents: Some(vec!["root_1".to_string()]),
                        created_time: None,
                        modified_time: None,
                        md5_checksum: Some(compute_md5(bytes)),
                        head_revision_id: None,
                        trashed: Some(false),
                        app_properties: None,
                    },
                    rel_path: rel.to_string(),
                    lyra_id: lid.to_string(),
                    compat: ProtocolCompatibility::Compatible,
                }],
            );
        };
        add_note(&mut scan, "d_ideas", "00000000000000000000000000000001", "ideas.md", remote_ideas);
        add_note(&mut scan, "d_same", "00000000000000000000000000000002", "igual.md", remote_same);
        add_note(&mut scan, "d_only", "00000000000000000000000000000003", "nueva.md", remote_only);
        add_note(
            &mut scan,
            "d_prefs",
            super::super::types::LYRA_PREFERENCES_BACKUP_LYRA_ID,
            super::super::types::LYRA_PREFERENCES_BACKUP_FILE,
            remote_prefs,
        );

        let (base_url, handle) = spawn_seq_server({
            let r_ideas = remote_ideas.to_vec();
            let r_same = remote_same.to_vec();
            let r_only = remote_only.to_vec();
            let r_prefs = remote_prefs.to_vec();
            move |server| {
                for _ in 0..4 {
                    if let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_secs(5)) {
                        let url = req.url().to_string();
                        let data = if url.contains("d_ideas") {
                            r_ideas.clone()
                        } else if url.contains("d_same") {
                            r_same.clone()
                        } else if url.contains("d_only") {
                            r_only.clone()
                        } else {
                            r_prefs.clone()
                        };
                        let _ = req.respond(tiny_http::Response::from_data(data));
                    }
                }
            }
        });
        let client = DriveClient::new_with_base_url(base_url).unwrap();
        let mut manifest = BackupManifestV3::new("desktop".to_string(), "sub1".to_string(), "a@b.com".to_string());
        manifest.drive_root_folder_id = "root_1".to_string();
        let (cancel, _guard) = CycleCancellation::register_new();

        let report = import_remote_merge_non_destructive(&client, "tok", dir.path(), &mut manifest, &scan, &cancel)
            .await
            .unwrap();

        assert!(dir.path().join("CarpetaVacia").is_dir());
        assert_eq!(fs::read(dir.path().join("ideas.md")).unwrap(), b"contenido local");
        assert_eq!(fs::read(dir.path().join("ideas (Drive).md")).unwrap(), remote_ideas);
        assert!(!dir.path().join("igual (Drive).md").exists());
        assert_eq!(fs::read(dir.path().join("nueva.md")).unwrap(), remote_only);
        assert_eq!(
            fs::read(dir.path().join(super::super::types::LYRA_PREFERENCES_BACKUP_FILE)).unwrap(),
            local_prefs
        );
        assert_eq!(
            report.remote_preferences_json.as_deref(),
            Some(std::str::from_utf8(remote_prefs).unwrap())
        );
        assert!(report.downloaded.contains(&"ideas (Drive).md".to_string()));
        assert!(report.downloaded.contains(&"nueva.md".to_string()));
        assert!(!report.downloaded.contains(&"igual.md".to_string()));
        let _ = handle.join();
    }

    #[test]
    fn test_unique_drive_conflict_rel_path_and_deterministic_prefs_comparison() {
        let dir = TempDir::new().unwrap();
        assert_eq!(unique_drive_conflict_rel_path(dir.path(), "ideas.md"), "ideas (Drive).md");
        fs::write(dir.path().join("ideas (Drive).md"), b"x").unwrap();
        assert_eq!(unique_drive_conflict_rel_path(dir.path(), "ideas.md"), "ideas (Drive) (2).md");

        fs::create_dir_all(dir.path().join("sub")).unwrap();
        assert_eq!(unique_drive_conflict_rel_path(dir.path(), "sub/nota.txt"), "sub/nota (Drive).txt");

        let canonical_prefs = |raw: &str| -> std::collections::BTreeMap<String, serde_json::Value> {
            let v: serde_json::Value = serde_json::from_str(raw).unwrap();
            let obj = v.get("preferences").and_then(|p| p.as_object()).unwrap();
            obj.iter()
                .filter(|(k, _)| k.as_str() != "updatedAt" && k.as_str() != "schemaVersion")
                .map(|(k, val)| (k.clone(), val.clone()))
                .collect()
        };

        let a = r#"{"schemaVersion":1,"updatedAt":100,"preferences":{"theme":"dark","font":"font-inter"}}"#;
        let b = r#"{"schemaVersion":1,"updatedAt":999,"preferences":{"font":"font-inter","theme":"dark"}}"#;
        let c = r#"{"schemaVersion":1,"updatedAt":999,"preferences":{"font":"font-duo","theme":"dark"}}"#;
        assert_eq!(canonical_prefs(a), canonical_prefs(b));
        assert_ne!(canonical_prefs(a), canonical_prefs(c));
    }

    #[tokio::test]
    async fn test_initial_merge_import_restores_nested_hierarchy_with_empty_folders_and_is_idempotent() {
        use super::super::scanner::{RemoteWorkspaceScan, VerifiedRemoteEntry};
        use super::super::types::{DriveFileMetadata, ProtocolCompatibility};

        let dir = TempDir::new().unwrap();
        // Local: A/ ya existe con un archivo distinto al remoto (debe conservarse y generar "(Drive)").
        fs::create_dir_all(dir.path().join("A")).unwrap();
        fs::write(dir.path().join("A/x.md"), b"x local").unwrap();

        let remote_x = b"x en drive";
        let remote_deep = b"nota profunda";

        let folder = |drive_id: &str, lyra_id: &str, rel: &str| VerifiedRemoteEntry {
            meta: DriveFileMetadata {
                id: drive_id.to_string(),
                name: Path::new(rel).file_name().unwrap().to_string_lossy().to_string(),
                mime_type: Some("application/vnd.google-apps.folder".to_string()),
                parents: Some(vec!["root_1".to_string()]),
                created_time: None,
                modified_time: None,
                md5_checksum: None,
                head_revision_id: None,
                trashed: Some(false),
                app_properties: None,
            },
            rel_path: rel.to_string(),
            lyra_id: lyra_id.to_string(),
            compat: ProtocolCompatibility::Compatible,
        };
        let note = |drive_id: &str, lyra_id: &str, rel: &str, bytes: &[u8]| {
            (
                lyra_id.to_string(),
                vec![VerifiedRemoteEntry {
                    meta: DriveFileMetadata {
                        id: drive_id.to_string(),
                        name: Path::new(rel).file_name().unwrap().to_string_lossy().to_string(),
                        mime_type: Some("text/plain".to_string()),
                        parents: Some(vec!["root_1".to_string()]),
                        created_time: None,
                        modified_time: None,
                        md5_checksum: Some(compute_md5(bytes)),
                        head_revision_id: None,
                        trashed: Some(false),
                        app_properties: None,
                    },
                    rel_path: rel.to_string(),
                    lyra_id: lyra_id.to_string(),
                    compat: ProtocolCompatibility::Compatible,
                }],
            )
        };

        let mut scan = RemoteWorkspaceScan::default();
        // Se insertan fuera de orden a propósito: la importación debe ordenar por profundidad.
        scan.folders_by_id.insert("f_c".into(), folder("d_c", "00000000000000000000000000000023", "A/B/C"));
        scan.folders_by_id.insert("f_b".into(), folder("d_b", "00000000000000000000000000000022", "A/B"));
        scan.folders_by_id.insert("f_a".into(), folder("d_a", "00000000000000000000000000000021", "A"));
        scan.folders_by_id.insert("f_empty".into(), folder("d_e", "00000000000000000000000000000024", "Vacia/Sub"));
        let (id_x, entries_x) = note("d_x", "00000000000000000000000000000031", "A/x.md", remote_x);
        let (id_deep, entries_deep) = note("d_deep", "00000000000000000000000000000032", "A/B/deep.md", remote_deep);
        scan.notes_by_id.insert(id_x, entries_x);
        scan.notes_by_id.insert(id_deep, entries_deep);

        let (base_url, handle) = spawn_seq_server({
            let rx = remote_x.to_vec();
            let rd = remote_deep.to_vec();
            move |server| {
                // Dos pasadas de importación x 2 notas.
                for _ in 0..4 {
                    if let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_secs(5)) {
                        let data = if req.url().contains("d_x") { rx.clone() } else { rd.clone() };
                        let _ = req.respond(tiny_http::Response::from_data(data));
                    }
                }
            }
        });
        let client = DriveClient::new_with_base_url(base_url).unwrap();
        let mut manifest = BackupManifestV3::new("desktop".to_string(), "sub1".to_string(), "a@b.com".to_string());
        manifest.drive_root_folder_id = "root_1".to_string();
        let (cancel, _guard) = CycleCancellation::register_new();

        import_remote_merge_non_destructive(&client, "tok", dir.path(), &mut manifest, &scan, &cancel)
            .await
            .unwrap();

        // Jerarquía completa, incluidas carpetas vacías y profundas.
        assert!(dir.path().join("A/B/C").is_dir());
        assert!(dir.path().join("Vacia/Sub").is_dir());
        assert_eq!(fs::read(dir.path().join("A/B/deep.md")).unwrap(), remote_deep);
        // Nunca se sobrescribe el archivo local: la copia de Drive usa el sufijo exacto " (Drive)".
        assert_eq!(fs::read(dir.path().join("A/x.md")).unwrap(), b"x local");
        assert_eq!(fs::read(dir.path().join("A/x (Drive).md")).unwrap(), remote_x);

        // Segunda pasada (reintento tras interrupción): sin duplicados "(Drive) (2)" ni cambios.
        import_remote_merge_non_destructive(&client, "tok", dir.path(), &mut manifest, &scan, &cancel)
            .await
            .unwrap();
        assert!(!dir.path().join("A/x (Drive) (2).md").exists(), "la reimportación no debe generar bucles de copias");
        assert_eq!(fs::read(dir.path().join("A/x.md")).unwrap(), b"x local");
        assert_eq!(fs::read(dir.path().join("A/B/deep.md")).unwrap(), remote_deep);
        let _ = handle.join();
    }

    #[test]
    fn test_drive_conflict_copy_detection_is_per_content() {
        let dir = TempDir::new().unwrap();
        let sha = compute_sha256(b"drive v1");
        assert!(!drive_conflict_copy_with_sha_exists(dir.path(), "n.md", &sha));
        fs::write(dir.path().join("n (Drive).md"), b"otra cosa").unwrap();
        assert!(!drive_conflict_copy_with_sha_exists(dir.path(), "n.md", &sha));
        fs::write(dir.path().join("n (Drive) (2).md"), b"drive v1").unwrap();
        assert!(drive_conflict_copy_with_sha_exists(dir.path(), "n.md", &sha));
    }
}
