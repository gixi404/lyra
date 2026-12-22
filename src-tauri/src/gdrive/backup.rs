#![allow(dead_code)]

use super::client::{
    check_protocol_compatibility, verify_remote_ownership, DriveClient, MAX_GENERATE_IDS_BATCH,
};
use super::journal::{
    clear_ops_journal_if_empty, load_ops_journal, save_manifest_v3,
    save_ops_journal, JournalAction, JournalOp, OpsJournal, PublishTombstoneOp, ReplacePhase,
    ReplaceRemoteFileOp, TombstonePublishPhase,
};
use super::scanner::{LocalWorkspaceScan, RemoteWorkspaceScan};
use super::sync::{get_file_lock_coordinator, read_file_snapshot, write_unique_conflict_file};
use super::tombstones::{save_tombstones_cache, TombstonesCache};
use super::types::{
    BackupHealthStatus, BackupManifestV3, ConflictCopySnapshot, ConflictKind, ConflictRecord,
    CreateOrConflict, DeletionKind, DriveFileMetadata, FileManifestEntry, FolderManifestEntry,
    ProtocolCompatibility, RemoteItemStatus, ResourceKind, SuspendedReason, SyncItemState,
    APP_PROP_ACCT, APP_PROP_EVENT_ID, APP_PROP_EXPECTED_BASE_MD5, APP_PROP_ID, APP_PROP_KIND,
    APP_PROP_MIN_R, APP_PROP_MIN_W, APP_PROP_OP_ID, APP_PROP_OWNER, APP_PROP_OWNER_VALUE,
    APP_PROP_PROTO, APP_PROP_SUPERSEDES_DRIVE_ID, APP_PROP_TARGET_DRIVE_ID,
    CURRENT_PROTOCOL_VERSION,
};
use crate::workspace::CycleCancellation;
use chrono::Utc;
use md5::{Digest, Md5};
use sha2::Sha256;
use std::collections::HashMap;
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SnapshotGuardDecision {
    ProceedSilentBackup,
}

/// Calcula un identificador determinista del snapshot remoto actual sobre el
/// árbol de carpetas y blobs verificados (`tree:<sha256>`), idéntico al calculado
/// tras `run_backup_pass` para `manifest.last_known_snapshot_id`.
pub fn compute_remote_snapshot_id(remote_scan: &RemoteWorkspaceScan) -> Option<String> {
    if remote_scan.notes_by_id.is_empty() && remote_scan.folders_by_id.is_empty() {
        return None;
    }
    let mut hasher = Sha256::new();
    for (lyra_id, entries) in &remote_scan.notes_by_id {
        hasher.update(lyra_id.as_bytes());
        if let Some(e) = entries.first() {
            hasher.update(e.meta.id.as_bytes());
            if let Some(ref md5) = e.meta.md5_checksum {
                hasher.update(md5.as_bytes());
            }
        }
    }
    for (fid, f) in &remote_scan.folders_by_id {
        hasher.update(fid.as_bytes());
        hasher.update(f.meta.id.as_bytes());
    }
    Some(format!("tree:{:x}", hasher.finalize()))
}

/// Política de respaldo en segundo plano 100 % silenciosa:
/// una vez conectada la cuenta, cada ciclo respalda el workspace local en Drive
/// y actualiza `last_known_snapshot_id` sin pausar ni pedir confirmación al usuario.
pub fn check_snapshot_safety_guard(
    _remote_scan: &RemoteWorkspaceScan,
    _manifest: &BackupManifestV3,
) -> SnapshotGuardDecision {
    SnapshotGuardDecision::ProceedSilentBackup
}

#[derive(Debug, Clone, Default)]
pub struct BackupCycleReport {
    pub cycle_id: u64,
    pub uploaded: Vec<String>,
    pub updated: Vec<String>,
    pub moved_or_renamed: Vec<String>,
    pub folders_created: Vec<String>,
    pub conflicts_opened: Vec<String>,
    pub suspended_items: Vec<String>,
    pub skipped_count: usize,
    pub status: BackupHealthStatus,
    pub errors: Vec<String>,
}

fn new_hex_id() -> String {
    format!("{:032x}", rand::random::<u128>())
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

pub fn build_app_properties(
    account_key: &str,
    kind: ResourceKind,
    lyra_id: &str,
    extra: &[(&str, &str)],
) -> HashMap<String, String> {
    let mut props = HashMap::new();
    props.insert(APP_PROP_OWNER.to_string(), APP_PROP_OWNER_VALUE.to_string());
    props.insert(APP_PROP_ACCT.to_string(), account_key.to_string());
    props.insert(APP_PROP_KIND.to_string(), kind.as_str().to_string());
    props.insert(APP_PROP_ID.to_string(), lyra_id.to_string());
    let proto_str = CURRENT_PROTOCOL_VERSION.to_string();
    props.insert(APP_PROP_PROTO.to_string(), proto_str.clone());
    props.insert(APP_PROP_MIN_R.to_string(), proto_str.clone());
    props.insert(APP_PROP_MIN_W.to_string(), proto_str);
    for (k, v) in extra {
        props.insert((*k).to_string(), (*v).to_string());
    }
    props
}

async fn run_cancellable<T, F>(
    cancel: &CycleCancellation,
    fut: F,
) -> Result<T, String>
where
    F: std::future::Future<Output = Result<T, String>>,
{
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err("BACKUP_CYCLE_CANCELLED".to_string()),
        res = fut => res,
    }
}

fn compute_sha256_bytes(bytes: &[u8]) -> String {
    crate::local_identity::content_sha256(bytes)
}

fn compute_md5(bytes: &[u8]) -> String {
    let mut hasher = Md5::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

fn save_journal_op(ws_dir: &Path, journal: &mut OpsJournal, op: JournalOp) -> Result<(), String> {
    if let Some(pos) = journal.pending_ops.iter().position(|p| p.op_id == op.op_id) {
        journal.pending_ops[pos] = op;
    } else {
        journal.pending_ops.push(op);
    }
    save_ops_journal(ws_dir, journal)
}

fn remove_journal_op(ws_dir: &Path, journal: &mut OpsJournal, op_id: &str) -> Result<(), String> {
    journal.pending_ops.retain(|p| p.op_id != op_id);
    clear_ops_journal_if_empty(ws_dir, journal)
}

/// Resuelve y verifica la carpeta raíz `lyra/` bajo `drive.file` sin adoptar
/// carpetas externas carentes de propiedad verificable.
pub async fn resolve_verified_root_folder(
    client: &DriveClient,
    token: &str,
    ws_dir: &Path,
    manifest: &mut BackupManifestV3,
    account_key: &str,
    cancel: &CycleCancellation,
) -> Result<String, String> {
    if !manifest.drive_root_folder_id.trim().is_empty() {
        let root_id = manifest.drive_root_folder_id.clone();
        match run_cancellable(cancel, client.get_item_status_granular(token, &root_id)).await? {
            RemoteItemStatus::Active(meta) => {
                let empty_map = HashMap::new();
                match verify_remote_ownership(
                    &meta,
                    account_key,
                    ResourceKind::Root,
                    None,
                    Some(&root_id),
                    Some(&root_id),
                    &empty_map,
                ) {
                    Ok(ProtocolCompatibility::Unsupported { reason }) => {
                        manifest.last_status = BackupHealthStatus::ProtocolUnsupported;
                        manifest.last_error = Some(reason.clone());
                        save_manifest_v3(ws_dir, manifest)?;
                        return Err(format!("PROTOCOL_UNSUPPORTED: {reason}"));
                    }
                    Ok(_) => return Ok(root_id),
                    Err(e) => {
                        manifest.last_status = BackupHealthStatus::NeedsAttention;
                        manifest.last_error = Some(e.to_string());
                        save_manifest_v3(ws_dir, manifest)?;
                        return Err(format!("ROOT_OWNERSHIP_FAILED: {e}"));
                    }
                }
            }
            RemoteItemStatus::Trashed(meta) => {
                let empty_map = HashMap::new();
                verify_remote_ownership(
                    &meta,
                    account_key,
                    ResourceKind::Root,
                    None,
                    Some(&root_id),
                    Some(&root_id),
                    &empty_map,
                )
                .map_err(|e| format!("ROOT_OWNERSHIP_FAILED: {e}"))?;
                let _ = run_cancellable(cancel, client.untrash_item_returning_meta(token, &root_id)).await?;
                return Ok(root_id);
            }
            RemoteItemStatus::NotFound => {
                // La carpeta raíz registrada ya no existe o pertenecía a otro cliente OAuth:
                // limpiar referencias remotas obsoletas y regenerar/re-resolver la raíz en Drive.
                manifest.drive_root_folder_id.clear();
                manifest.files.clear();
                manifest.folders.clear();
                manifest.last_known_snapshot_id = None;
                save_manifest_v3(ws_dir, manifest)?;
            }
            RemoteItemStatus::AccessLost { reason } => {
                return Err(format!("ACCESS_LOST: {reason}"));
            }
            RemoteItemStatus::RateLimited { retry_after_secs } => {
                return Err(format!("RATE_LIMITED: retry_after={retry_after_secs:?}"));
            }
            RemoteItemStatus::QuotaExceeded => {
                return Err("QUOTA_EXCEEDED".to_string());
            }
            RemoteItemStatus::Restricted { reason, message } => {
                return Err(format!("RESTRICTED ({reason}): {message}"));
            }
            RemoteItemStatus::Unknown(detail) => {
                return Err(format!("REMOTE_UNKNOWN: {detail}"));
            }
        }
    }

    // Buscar únicamente raíces verificadas con lyra_owner + lyra_kind=root + lyra_acct
    let verified_roots = run_cancellable(
        cancel,
        client.list_verified_root_folders(token, account_key),
    )
    .await?;

    if let Some(mut best) = verified_roots.into_iter().min_by(|a, b| {
        a.created_time
            .as_deref()
            .unwrap_or("")
            .cmp(b.created_time.as_deref().unwrap_or(""))
    }) {
        let compat = check_protocol_compatibility(&best);
        if let ProtocolCompatibility::Unsupported { reason } = compat {
            manifest.last_status = BackupHealthStatus::ProtocolUnsupported;
            manifest.last_error = Some(reason.clone());
            save_manifest_v3(ws_dir, manifest)?;
            return Err(format!("PROTOCOL_UNSUPPORTED: {reason}"));
        }
        let root_id = std::mem::take(&mut best.id);
        manifest.drive_root_folder_id = root_id.clone();
        save_manifest_v3(ws_dir, manifest)?;
        return Ok(root_id);
    }

    // Crear nueva raíz verificada con ID preasignado obligatorio
    let ids = run_cancellable(cancel, client.generate_ids(token, 1)).await?;
    let allocated_id = ids[0].clone();
    let lyra_root_id = new_hex_id();
    let props = build_app_properties(account_key, ResourceKind::Root, &lyra_root_id, &[]);

    let root_meta = match run_cancellable(
        cancel,
        client.create_folder_with_id(token, &allocated_id, None, "lyra", props),
    )
    .await?
    {
        CreateOrConflict::Created(m) => m,
        CreateOrConflict::ConflictAlreadyExists => {
            match run_cancellable(cancel, client.get_item_status_granular(token, &allocated_id)).await? {
                RemoteItemStatus::Active(m) => m,
                other => return Err(format!("Conflicto creando raíz '{allocated_id}': {other:?}")),
            }
        }
    };

    manifest.drive_root_folder_id = root_meta.id.clone();
    save_manifest_v3(ws_dir, manifest)?;
    Ok(root_meta.id)
}

/// Abre un conflicto local escribiendo copia con `create_new(true)` + WAL.
#[allow(clippy::too_many_arguments)]
fn open_conflict_with_remote_bytes(
    ws_dir: &Path,
    manifest: &mut BackupManifestV3,
    lyra_id: &str,
    original_rel_path: &str,
    drive_id: Option<String>,
    base_sha256: Option<String>,
    base_md5: Option<String>,
    local_sha256: String,
    remote_bytes: &[u8],
    remote_meta: &DriveFileMetadata,
    kind: ConflictKind,
) -> Result<String, String> {
    let remote_md5 = compute_md5(remote_bytes);
    if let Some(ref expected) = remote_meta.md5_checksum {
        if &remote_md5 != expected {
            return Err(format!(
                "Integridad fallida al descargar copia de conflicto para '{original_rel_path}'"
            ));
        }
    }
    let remote_sha256 = compute_sha256_bytes(remote_bytes);
    let copy_rel_path = write_unique_conflict_file(ws_dir, original_rel_path, remote_bytes, Utc::now())
        .map_err(|e| format!("Error creando copia de conflicto para '{original_rel_path}': {e}"))?;

    let (copy_note_id, _) = crate::local_identity::open_note(ws_dir, &copy_rel_path)?;
    manifest.conflict_copy_ids.insert(copy_note_id.clone());

    let conflict_id = new_hex_id();
    let now = now_ms();
    let snapshot = ConflictCopySnapshot {
        copy_note_id,
        rel_path: copy_rel_path.clone(),
        initial_sha256: remote_sha256.clone(),
        initial_md5: remote_md5.clone(),
        source_remote_md5: remote_md5.clone(),
        source_remote_revision_id: remote_meta.head_revision_id.clone(),
        created_at: now,
    };

    let record = ConflictRecord {
        conflict_id: conflict_id.clone(),
        lyra_id: lyra_id.to_string(),
        kind,
        drive_id,
        original_rel_path: original_rel_path.to_string(),
        base_sha256,
        base_md5,
        local_sha256_at_detection: local_sha256,
        primary_copy: Some(snapshot),
        additional_snapshots: Vec::new(),
        latest_remote_md5: Some(remote_md5),
        latest_remote_sha256: Some(remote_sha256),
        latest_remote_revision_id: remote_meta.head_revision_id.clone(),
        latest_remote_mtime: remote_meta.modified_time.clone(),
        detected_at: now,
    };

    manifest.unresolved_conflicts.insert(lyra_id.to_string(), record);
    if let Some(entry) = manifest.files.get_mut(lyra_id) {
        entry.sync_state = SyncItemState::Conflicted { conflict_id };
    }
    manifest.last_status = BackupHealthStatus::HasConflicts;
    Ok(copy_rel_path)
}

/// Ejecuta la máquina de estados WAL `ReplaceRemoteFile` (`Upload-Then-Retire`)
/// sin retener locks `L3`/`L5` durante ninguna petición HTTP.
#[allow(clippy::too_many_arguments)]
pub async fn drive_replace_remote_file(
    client: &DriveClient,
    token: &str,
    ws_dir: &Path,
    account_key: &str,
    manifest: &mut BackupManifestV3,
    journal: &mut OpsJournal,
    op_id: &str,
    mut op: ReplaceRemoteFileOp,
    snapshot_bytes: Option<&[u8]>,
    cancel: &CycleCancellation,
) -> Result<Option<String>, String> {
    let mut owned_bytes: Option<Vec<u8>> = snapshot_bytes.map(|b| b.to_vec());

    loop {
        match op.phase.clone() {
            ReplacePhase::Prepared { allocated_drive_id } => {
                // Pre-check de D1 antes de subir D2
                match run_cancellable(cancel, client.get_item_status_granular(token, &op.old_drive_id)).await? {
                    RemoteItemStatus::Active(d1_meta) => {
                        let d1_md5 = d1_meta.md5_checksum.as_deref().unwrap_or("");
                        let same_md5 = d1_md5 == op.expected_base_md5;
                        let same_rev = match (&op.expected_revision_id, &d1_meta.head_revision_id) {
                            (Some(exp), Some(act)) => exp == act,
                            _ => true,
                        };
                        if !same_md5 || !same_rev {
                            if op.rel_path == super::types::LYRA_PREFERENCES_BACKUP_FILE {
                                // Las preferencias sanitizadas no son una nota de usuario: la copia local
                                // activa prevalece sobre la revisión remota sin abrir conflicto de nota.
                                op.expected_base_md5 = d1_md5.to_string();
                                op.expected_revision_id = d1_meta.head_revision_id;
                            } else {
                                // Carrera detectada antes de subir D2: descargar D1 y abrir conflicto
                                let remote_bytes = run_cancellable(
                                    cancel,
                                    client.download_file(token, &op.old_drive_id),
                                )
                                .await?;
                                let copy_rel = open_conflict_with_remote_bytes(
                                    ws_dir,
                                    manifest,
                                    &op.lyra_id,
                                    &op.rel_path,
                                    Some(op.old_drive_id.clone()),
                                    Some(op.expected_base_md5.clone()),
                                    Some(op.expected_base_md5.clone()),
                                    op.new_sha256.clone(),
                                    &remote_bytes,
                                    &d1_meta,
                                    ConflictKind::ContentDiverged,
                                )?;
                                save_manifest_v3(ws_dir, manifest)?;
                                remove_journal_op(ws_dir, journal, op_id)?;
                                return Ok(Some(copy_rel));
                            }
                        }
                        op.phase = ReplacePhase::UploadingNew {
                            target_drive_id: allocated_drive_id,
                        };
                        save_journal_op(
                            ws_dir,
                            journal,
                            JournalOp {
                                op_id: op_id.to_string(),
                                lyra_id: op.lyra_id.clone(),
                                action: JournalAction::ReplaceRemoteFile(op.clone()),
                                started_at: now_ms(),
                            },
                        )?;
                    }
                    RemoteItemStatus::Trashed(d1_meta) => {
                        if d1_meta.md5_checksum.as_deref() == Some(op.expected_base_md5.as_str()) {
                            let _ = run_cancellable(
                                cancel,
                                client.untrash_item_returning_meta(token, &op.old_drive_id),
                            )
                            .await?;
                            op.phase = ReplacePhase::UploadingNew {
                                target_drive_id: allocated_drive_id,
                            };
                            save_journal_op(
                                ws_dir,
                                journal,
                                JournalOp {
                                    op_id: op_id.to_string(),
                                    lyra_id: op.lyra_id.clone(),
                                    action: JournalAction::ReplaceRemoteFile(op.clone()),
                                    started_at: now_ms(),
                                },
                            )?;
                        } else {
                            return Err(format!("D1 '{}' estaba en papelera con MD5 distinto", op.old_drive_id));
                        }
                    }
                    RemoteItemStatus::NotFound => {
                        if let Some(entry) = manifest.files.get_mut(&op.lyra_id) {
                            entry.sync_state = SyncItemState::Suspended {
                                reason: SuspendedReason::RemoteNotFoundAmbiguous,
                                detected_at: now_ms(),
                            };
                        }
                        manifest.last_status = BackupHealthStatus::NeedsAttention;
                        save_manifest_v3(ws_dir, manifest)?;
                        remove_journal_op(ws_dir, journal, op_id)?;
                        return Err(format!("404 ambiguo en '{}' antes de reemplazar", op.rel_path));
                    }
                    other => return Err(format!("Estado remoto impide reemplazo de '{}': {other:?}", op.rel_path)),
                }
            }
            ReplacePhase::UploadingNew { target_drive_id } => {
                // Si recuperamos desde WAL tras crash, leer bytes del disco si coinciden con new_sha256
                let bytes = match owned_bytes.as_ref() {
                    Some(b) => b.clone(),
                    None => {
                        let full = ws_dir.join(&op.rel_path);
                        let (disk_bytes, _, _, _) = read_file_snapshot(&full, 0)
                            .map_err(|e| format!("Error leyendo snapshot '{}': {e}", full.display()))?;
                        if compute_sha256_bytes(&disk_bytes) != op.new_sha256 {
                            // Archivo local volvió a cambiar tras crash: verificar si D2 ya existe en Drive
                            match run_cancellable(cancel, client.get_item_status_granular(token, &target_drive_id)).await? {
                                RemoteItemStatus::Active(d2_meta)
                                    if d2_meta.md5_checksum.as_deref() == Some(op.new_md5.as_str()) =>
                                {
                                    op.phase = ReplacePhase::NewConfirmed {
                                        new_drive_id: target_drive_id,
                                        new_revision_id: d2_meta.head_revision_id,
                                    };
                                    save_journal_op(
                                        ws_dir,
                                        journal,
                                        JournalOp {
                                            op_id: op_id.to_string(),
                                            lyra_id: op.lyra_id.clone(),
                                            action: JournalAction::ReplaceRemoteFile(op.clone()),
                                            started_at: now_ms(),
                                        },
                                    )?;
                                    continue;
                                }
                                _ => {
                                    remove_journal_op(ws_dir, journal, op_id)?;
                                    return Ok(None);
                                }
                            }
                        }
                        owned_bytes = Some(disk_bytes.clone());
                        disk_bytes
                    }
                };

                // Verificar si D2 ya existe tras un crash (consulta directa por ID)
                match run_cancellable(cancel, client.get_item_status_granular(token, &target_drive_id)).await? {
                    RemoteItemStatus::Active(d2_meta)
                        if d2_meta.md5_checksum.as_deref() == Some(op.new_md5.as_str()) =>
                    {
                        op.phase = ReplacePhase::NewConfirmed {
                            new_drive_id: target_drive_id,
                            new_revision_id: d2_meta.head_revision_id,
                        };
                        save_journal_op(
                            ws_dir,
                            journal,
                            JournalOp {
                                op_id: op_id.to_string(),
                                lyra_id: op.lyra_id.clone(),
                                action: JournalAction::ReplaceRemoteFile(op.clone()),
                                started_at: now_ms(),
                            },
                        )?;
                        continue;
                    }
                    RemoteItemStatus::NotFound => {}
                    RemoteItemStatus::Active(_) | RemoteItemStatus::Trashed(_) => {
                        return Err(format!("ID preasignado '{target_drive_id}' ocupado con estado inesperado"));
                    }
                    other => return Err(format!("Error verificando '{target_drive_id}': {other:?}")),
                }

                let file_name = Path::new(&op.rel_path)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(&op.rel_path);
                let now_rfc3339 = Utc::now().to_rfc3339();
                let props = build_app_properties(
                    account_key,
                    ResourceKind::Note,
                    &op.lyra_id,
                    &[
                        (APP_PROP_OP_ID, op_id),
                        (APP_PROP_SUPERSEDES_DRIVE_ID, &op.old_drive_id),
                        (APP_PROP_EXPECTED_BASE_MD5, &op.expected_base_md5),
                    ],
                );

                let d2_meta = match run_cancellable(
                    cancel,
                    client.upload_file_with_id(
                        token,
                        &target_drive_id,
                        &op.parent_drive_id,
                        file_name,
                        &bytes,
                        &now_rfc3339,
                        props,
                    ),
                )
                .await?
                {
                    CreateOrConflict::Created(m) => m,
                    CreateOrConflict::ConflictAlreadyExists => {
                        match run_cancellable(cancel, client.get_item_status_granular(token, &target_drive_id)).await? {
                            RemoteItemStatus::Active(m)
                                if m.md5_checksum.as_deref() == Some(op.new_md5.as_str()) =>
                            {
                                m
                            }
                            other => {
                                return Err(format!(
                                    "409 Conflict recuperando D2 '{target_drive_id}': {other:?}"
                                ));
                            }
                        }
                    }
                };

                op.phase = ReplacePhase::NewConfirmed {
                    new_drive_id: d2_meta.id,
                    new_revision_id: d2_meta.head_revision_id,
                };
                save_journal_op(
                    ws_dir,
                    journal,
                    JournalOp {
                        op_id: op_id.to_string(),
                        lyra_id: op.lyra_id.clone(),
                        action: JournalAction::ReplaceRemoteFile(op.clone()),
                        started_at: now_ms(),
                    },
                )?;
            }
            ReplacePhase::NewConfirmed {
                new_drive_id,
                new_revision_id,
            } => {
                // Consultar D1 antes de emitir PATCH(trashed=true)
                match run_cancellable(cancel, client.get_item_status_granular(token, &op.old_drive_id)).await? {
                    RemoteItemStatus::Active(d1_meta) => {
                        let same_md5 = d1_meta.md5_checksum.as_deref() == Some(op.expected_base_md5.as_str());
                        let same_rev = match (&op.expected_revision_id, &d1_meta.head_revision_id) {
                            (Some(exp), Some(act)) => exp == act,
                            _ => true,
                        };
                        if !same_md5 || !same_rev {
                            op.phase = ReplacePhase::RaceRecovery {
                                new_drive_id,
                                observed_old_md5: d1_meta.md5_checksum.unwrap_or_default(),
                            };
                        } else {
                            op.phase = ReplacePhase::RetiringOld {
                                new_drive_id: new_drive_id.clone(),
                                new_revision_id: new_revision_id.clone(),
                            };
                            save_journal_op(
                                ws_dir,
                                journal,
                                JournalOp {
                                    op_id: op_id.to_string(),
                                    lyra_id: op.lyra_id.clone(),
                                    action: JournalAction::ReplaceRemoteFile(op.clone()),
                                    started_at: now_ms(),
                                },
                            )?;
                            let patched = run_cancellable(
                                cancel,
                                client.trash_item_returning_meta(token, &op.old_drive_id),
                            )
                            .await?;
                            let p_same_md5 = patched.md5_checksum.as_deref()
                                == Some(op.expected_base_md5.as_str());
                            let p_same_rev = match (&op.expected_revision_id, &patched.head_revision_id) {
                                (Some(exp), Some(act)) => exp == act,
                                _ => true,
                            };
                            if p_same_md5 && p_same_rev {
                                op.phase = ReplacePhase::OldRetiredClean {
                                    new_drive_id,
                                    new_revision_id,
                                };
                            } else {
                                op.phase = ReplacePhase::RaceRecovery {
                                    new_drive_id,
                                    observed_old_md5: patched.md5_checksum.unwrap_or_default(),
                                };
                            }
                        }
                    }
                    RemoteItemStatus::Trashed(d1_meta) => {
                        if d1_meta.md5_checksum.as_deref() == Some(op.expected_base_md5.as_str()) {
                            op.phase = ReplacePhase::OldRetiredClean {
                                new_drive_id,
                                new_revision_id,
                            };
                        } else {
                            op.phase = ReplacePhase::RaceRecovery {
                                new_drive_id,
                                observed_old_md5: d1_meta.md5_checksum.unwrap_or_default(),
                            };
                        }
                    }
                    RemoteItemStatus::NotFound => {
                        manifest.last_status = BackupHealthStatus::NeedsAttention;
                        save_manifest_v3(ws_dir, manifest)?;
                        return Err(format!("404 ambiguo retirando D1 '{}'", op.old_drive_id));
                    }
                    other => return Err(format!("Error verificando D1 antes de retirar: {other:?}")),
                }
                save_journal_op(
                    ws_dir,
                    journal,
                    JournalOp {
                        op_id: op_id.to_string(),
                        lyra_id: op.lyra_id.clone(),
                        action: JournalAction::ReplaceRemoteFile(op.clone()),
                        started_at: now_ms(),
                    },
                )?;
            }
            ReplacePhase::RetiringOld {
                new_drive_id,
                new_revision_id,
            } => {
                // Recuperación tras PATCH incierto: consultar GET D1 primero, jamás repetir PATCH a ciegas
                match run_cancellable(cancel, client.get_item_status_granular(token, &op.old_drive_id)).await? {
                    RemoteItemStatus::Trashed(d1_meta) => {
                        let same_md5 = d1_meta.md5_checksum.as_deref() == Some(op.expected_base_md5.as_str());
                        let same_rev = match (&op.expected_revision_id, &d1_meta.head_revision_id) {
                            (Some(exp), Some(act)) => exp == act,
                            _ => true,
                        };
                        if same_md5 && same_rev {
                            op.phase = ReplacePhase::OldRetiredClean {
                                new_drive_id,
                                new_revision_id,
                            };
                        } else {
                            op.phase = ReplacePhase::RaceRecovery {
                                new_drive_id,
                                observed_old_md5: d1_meta.md5_checksum.unwrap_or_default(),
                            };
                        }
                    }
                    RemoteItemStatus::Active(d1_meta) => {
                        let same_md5 = d1_meta.md5_checksum.as_deref() == Some(op.expected_base_md5.as_str());
                        let same_rev = match (&op.expected_revision_id, &d1_meta.head_revision_id) {
                            (Some(exp), Some(act)) => exp == act,
                            _ => true,
                        };
                        if same_md5 && same_rev {
                            let patched = run_cancellable(
                                cancel,
                                client.trash_item_returning_meta(token, &op.old_drive_id),
                            )
                            .await?;
                            if patched.md5_checksum.as_deref() == Some(op.expected_base_md5.as_str()) {
                                op.phase = ReplacePhase::OldRetiredClean {
                                    new_drive_id,
                                    new_revision_id,
                                };
                            } else {
                                op.phase = ReplacePhase::RaceRecovery {
                                    new_drive_id,
                                    observed_old_md5: patched.md5_checksum.unwrap_or_default(),
                                };
                            }
                        } else {
                            op.phase = ReplacePhase::RaceRecovery {
                                new_drive_id,
                                observed_old_md5: d1_meta.md5_checksum.unwrap_or_default(),
                            };
                        }
                    }
                    other => return Err(format!("No se pudo verificar RetiringOld para '{}': {other:?}", op.old_drive_id)),
                }
                save_journal_op(
                    ws_dir,
                    journal,
                    JournalOp {
                        op_id: op_id.to_string(),
                        lyra_id: op.lyra_id.clone(),
                        action: JournalAction::ReplaceRemoteFile(op.clone()),
                        started_at: now_ms(),
                    },
                )?;
            }
            ReplacePhase::OldRetiredClean { new_drive_id, .. } => {
                let size = owned_bytes.as_ref().map(|b| b.len() as u64).unwrap_or_else(|| {
                    manifest
                        .files
                        .get(&op.lyra_id)
                        .map(|f| f.synced_local_size)
                        .unwrap_or(0)
                });
                manifest.files.insert(
                    op.lyra_id.clone(),
                    FileManifestEntry {
                        lyra_id: op.lyra_id.clone(),
                        drive_id: new_drive_id,
                        parent_drive_id: op.parent_drive_id.clone(),
                        rel_path: op.rel_path.clone(),
                        synced_sha256: op.new_sha256.clone(),
                        synced_md5: op.new_md5.clone(),
                        synced_local_size: size,
                        synced_local_mtime: now_ms(),
                        synced_remote_mtime: Utc::now().to_rfc3339(),
                        sync_state: SyncItemState::Synced,
                    },
                );
                save_manifest_v3(ws_dir, manifest)?;
                remove_journal_op(ws_dir, journal, op_id)?;
                return Ok(None);
            }
            ReplacePhase::RaceRecovery { new_drive_id, .. } => {
                if op.rel_path == super::types::LYRA_PREFERENCES_BACKUP_FILE {
                    // Las preferencias sanitizadas no generan copia de conflicto local; retiramos D2
                    // y dejamos que el próximo ciclo suba la copia local si sigue diferiendo.
                    let _ = run_cancellable(cancel, client.trash_item_returning_meta(token, &new_drive_id)).await;
                    remove_journal_op(ws_dir, journal, op_id)?;
                    return Ok(None);
                }
                // Des-papelar D1 si estaba trashed, descargar su contenido y preservar ambas versiones
                let d1_meta = match run_cancellable(
                    cancel,
                    client.get_item_status_granular(token, &op.old_drive_id),
                )
                .await?
                {
                    RemoteItemStatus::Trashed(_) => {
                        run_cancellable(cancel, client.untrash_item_returning_meta(token, &op.old_drive_id)).await?
                    }
                    RemoteItemStatus::Active(m) => m,
                    other => return Err(format!("No se pudo rescatar D1 en RaceRecovery: {other:?}")),
                };
                let d1_bytes = run_cancellable(cancel, client.download_file(token, &op.old_drive_id)).await?;
                let copy_rel = open_conflict_with_remote_bytes(
                    ws_dir,
                    manifest,
                    &op.lyra_id,
                    &op.rel_path,
                    Some(op.old_drive_id.clone()),
                    Some(op.expected_base_md5.clone()),
                    Some(op.expected_base_md5.clone()),
                    op.new_sha256.clone(),
                    &d1_bytes,
                    &d1_meta,
                    ConflictKind::ContentDiverged,
                )?;
                save_manifest_v3(ws_dir, manifest)?;
                // Retirar D2 recién creado para no dejar dos cabezas divergentes huérfanas tras confirmar disco
                let _ = run_cancellable(cancel, client.trash_item_returning_meta(token, &new_drive_id)).await;
                remove_journal_op(ws_dir, journal, op_id)?;
                return Ok(Some(copy_rel));
            }
        }
    }
}

/// Recuperación obligatoria del WAL antes de iniciar cualquier operación nueva del ciclo.
pub async fn recover_pending_wal(
    client: &DriveClient,
    token: &str,
    ws_dir: &Path,
    account_key: &str,
    manifest: &mut BackupManifestV3,
    tombstones_cache: &mut TombstonesCache,
    cancel: &CycleCancellation,
) -> Result<(), String> {
    let mut journal = load_ops_journal(ws_dir)?;
    if journal.pending_ops.is_empty() {
        return Ok(());
    }

    let ops = journal.pending_ops.clone();
    for op in ops {
        if cancel.is_cancelled() {
            return Err("BACKUP_CYCLE_CANCELLED".to_string());
        }
        match op.action.clone() {
            JournalAction::ReplaceRemoteFile(rep) => {
                let _ = drive_replace_remote_file(
                    client,
                    token,
                    ws_dir,
                    account_key,
                    manifest,
                    &mut journal,
                    &op.op_id,
                    rep,
                    None,
                    cancel,
                )
                .await?;
            }
            JournalAction::PublishTombstone(mut pub_op) => {
                recover_publish_tombstone_op(
                    client,
                    token,
                    ws_dir,
                    account_key,
                    manifest,
                    tombstones_cache,
                    &mut journal,
                    &op.op_id,
                    &mut pub_op,
                    cancel,
                )
                .await?;
            }
            JournalAction::TrashItem {
                drive_id,
                kind,
                rel_path: _,
            } => {
                match run_cancellable(cancel, client.get_item_status_granular(token, &drive_id)).await? {
                    RemoteItemStatus::Active(_) => {
                        let patched = run_cancellable(
                            cancel,
                            client.trash_item_returning_meta(token, &drive_id),
                        )
                        .await?;
                        if patched.trashed != Some(true) {
                            return Err(format!("No se confirmó papelera para '{drive_id}'"));
                        }
                    }
                    RemoteItemStatus::Trashed(_) => {}
                    RemoteItemStatus::NotFound => {
                        manifest.last_status = BackupHealthStatus::NeedsAttention;
                        save_manifest_v3(ws_dir, manifest)?;
                        return Err(format!("404 ambiguo recuperando TrashItem '{drive_id}'"));
                    }
                    other => return Err(format!("Error recuperando TrashItem '{drive_id}': {other:?}")),
                }
                match kind {
                    DeletionKind::File => {
                        manifest.files.remove(&op.lyra_id);
                    }
                    DeletionKind::Folder => {
                        manifest.folders.remove(&op.lyra_id);
                    }
                }
                manifest.pending_deletions.remove(&op.lyra_id);
                save_manifest_v3(ws_dir, manifest)?;
                remove_journal_op(ws_dir, &mut journal, &op.op_id)?;
            }
            JournalAction::CreateFolder {
                allocated_drive_id,
                parent_drive_id,
                name,
                rel_path,
            } => {
                match run_cancellable(cancel, client.get_item_status_granular(token, &allocated_drive_id)).await? {
                    RemoteItemStatus::Active(meta) => {
                        manifest.folders.insert(
                            op.lyra_id.clone(),
                            FolderManifestEntry {
                                lyra_id: op.lyra_id.clone(),
                                drive_id: meta.id,
                                parent_drive_id,
                                rel_path,
                            },
                        );
                        save_manifest_v3(ws_dir, manifest)?;
                    }
                    RemoteItemStatus::NotFound => {
                        let props = build_app_properties(account_key, ResourceKind::Folder, &op.lyra_id, &[]);
                        let meta = match run_cancellable(
                            cancel,
                            client.create_folder_with_id(
                                token,
                                &allocated_drive_id,
                                Some(&parent_drive_id),
                                &name,
                                props,
                            ),
                        )
                        .await?
                        {
                            CreateOrConflict::Created(m) => m,
                            CreateOrConflict::ConflictAlreadyExists => {
                                match run_cancellable(
                                    cancel,
                                    client.get_item_status_granular(token, &allocated_drive_id),
                                )
                                .await?
                                {
                                    RemoteItemStatus::Active(m) => m,
                                    other => {
                                        manifest.last_status = BackupHealthStatus::NeedsAttention;
                                        save_manifest_v3(ws_dir, manifest)?;
                                        return Err(format!(
                                            "CreateFolder 409 ambiguo para '{allocated_drive_id}': {other:?}"
                                        ));
                                    }
                                }
                            }
                        };
                        manifest.folders.insert(
                            op.lyra_id.clone(),
                            FolderManifestEntry {
                                lyra_id: op.lyra_id.clone(),
                                drive_id: meta.id,
                                parent_drive_id,
                                rel_path,
                            },
                        );
                        save_manifest_v3(ws_dir, manifest)?;
                    }
                    other => {
                        manifest.last_status = BackupHealthStatus::NeedsAttention;
                        save_manifest_v3(ws_dir, manifest)?;
                        return Err(format!("CreateFolder suspendido para '{allocated_drive_id}': {other:?}"));
                    }
                }
                remove_journal_op(ws_dir, &mut journal, &op.op_id)?;
            }
            JournalAction::UploadFile {
                allocated_drive_id,
                parent_drive_id,
                name: _,
                rel_path,
                sha256,
                md5,
            } => {
                if let RemoteItemStatus::Active(meta) =
                    run_cancellable(cancel, client.get_item_status_granular(token, &allocated_drive_id)).await?
                {
                    if meta.md5_checksum.as_deref() == Some(md5.as_str()) {
                        manifest.files.insert(
                            op.lyra_id.clone(),
                            FileManifestEntry {
                                lyra_id: op.lyra_id.clone(),
                                drive_id: meta.id,
                                parent_drive_id,
                                rel_path,
                                synced_sha256: sha256,
                                synced_md5: md5,
                                synced_local_size: 0,
                                synced_local_mtime: now_ms(),
                                synced_remote_mtime: meta.modified_time.unwrap_or_default(),
                                sync_state: SyncItemState::Synced,
                            },
                        );
                        save_manifest_v3(ws_dir, manifest)?;
                    }
                }
                remove_journal_op(ws_dir, &mut journal, &op.op_id)?;
            }
            JournalAction::LocalTombstoneApply(_) => {
                // La recuperación de commits locales multi-archivo se ejecuta vía
                // `recover_local_tombstone_apply_ops` bajo L1 -> L2 -> L2.5(write) -> L3.
            }
            _ => {
                remove_journal_op(ws_dir, &mut journal, &op.op_id)?;
            }
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn recover_publish_tombstone_op(
    client: &DriveClient,
    token: &str,
    ws_dir: &Path,
    account_key: &str,
    manifest: &mut BackupManifestV3,
    tombstones_cache: &mut TombstonesCache,
    journal: &mut OpsJournal,
    op_id: &str,
    pub_op: &mut PublishTombstoneOp,
    cancel: &CycleCancellation,
) -> Result<(), String> {
    if let TombstonePublishPhase::Published { .. } = pub_op.phase {
        remove_journal_op(ws_dir, journal, op_id)?;
        return Ok(());
    }

    let tid = pub_op.preallocated_tombstone_drive_id.clone();
    match run_cancellable(cancel, client.get_item_status_granular(token, &tid)).await? {
        RemoteItemStatus::Active(meta) => {
            let valid_ev = meta
                .app_properties
                .as_ref()
                .and_then(|p| p.get(APP_PROP_EVENT_ID))
                .map(String::as_str)
                == Some(pub_op.event_id.as_str());
            if valid_ev {
                pub_op.phase = TombstonePublishPhase::Published {
                    tombstone_drive_id: meta.id,
                };
                save_journal_op(
                    ws_dir,
                    journal,
                    JournalOp {
                        op_id: op_id.to_string(),
                        lyra_id: pub_op.lyra_id.clone(),
                        action: JournalAction::PublishTombstone(pub_op.clone()),
                        started_at: now_ms(),
                    },
                )?;
                remove_journal_op(ws_dir, journal, op_id)?;
                return Ok(());
            }
            return Err(format!("ID tombstone '{tid}' ocupado por otro evento"));
        }
        RemoteItemStatus::NotFound => {
            let Some(tomb_dir_id) = manifest.tombstones_dir_drive_id.clone() else {
                return Err("Falta tombstones_dir_drive_id para reintentar publicación".to_string());
            };
            let ev_payload = super::tombstones::RemoteTombstoneEvent {
                schema_version: super::tombstones::TOMBSTONE_EVENT_SCHEMA_VERSION,
                event_id: pub_op.event_id.clone(),
                lyra_id: pub_op.lyra_id.clone(),
                drive_id: pub_op.target_drive_id.clone(),
                kind: pub_op.kind,
                deleted_at: now_ms(),
                deleted_by_device_id: manifest.device_id.clone(),
                last_synced_sha256: None,
                last_synced_md5: None,
                rel_path_hint: String::new(),
                parent_folder_tombstone_id: pub_op.parent_folder_tombstone_id.clone(),
            };
            let bytes = serde_json::to_vec_pretty(&ev_payload).map_err(|e| e.to_string())?;
            let fname = format!("tomb_{}_{}.json", pub_op.lyra_id, pub_op.event_id);
            let props = build_app_properties(
                account_key,
                ResourceKind::Tombstone,
                &pub_op.lyra_id,
                &[
                    (APP_PROP_EVENT_ID, &pub_op.event_id),
                    (APP_PROP_TARGET_DRIVE_ID, &pub_op.target_drive_id),
                ],
            );
            match run_cancellable(
                cancel,
                client.upload_file_with_id(
                    token,
                    &tid,
                    &tomb_dir_id,
                    &fname,
                    &bytes,
                    &Utc::now().to_rfc3339(),
                    props,
                ),
            )
            .await?
            {
                CreateOrConflict::Created(m) => {
                    tombstones_cache.insert_remote_event(&m.id, ev_payload);
                    save_tombstones_cache(ws_dir, tombstones_cache)?;
                    remove_journal_op(ws_dir, journal, op_id)?;
                }
                CreateOrConflict::ConflictAlreadyExists => {
                    if let RemoteItemStatus::Active(m) =
                        run_cancellable(cancel, client.get_item_status_granular(token, &tid)).await?
                    {
                        tombstones_cache.insert_remote_event(&m.id, ev_payload);
                        save_tombstones_cache(ws_dir, tombstones_cache)?;
                        remove_journal_op(ws_dir, journal, op_id)?;
                    } else {
                        return Err(format!("409 Conflict en tombstone '{tid}' sin lectura posterior"));
                    }
                }
            }
        }
        other => {
            return Err(format!("Error recuperando tombstone '{tid}': {other:?}"));
        }
    }
    Ok(())
}

/// Ejecuta el paso de respaldo local -> Drive sobre un escaneo completo verificado.
/// Reglas invariantes:
/// - Jamás realiza escrituras in-place (`files.update`) sobre notas existentes.
/// - Jamás trata un `404` como eliminación remota confirmada.
/// - Jamás retiene `L3`/`L5` durante peticiones HTTP.
#[allow(clippy::too_many_arguments)]
pub async fn run_backup_pass(
    client: &DriveClient,
    token: &str,
    ws_dir: &Path,
    account_key: &str,
    manifest: &mut BackupManifestV3,
    tombstones_cache: &mut TombstonesCache,
    local_scan: &LocalWorkspaceScan,
    remote_scan: &RemoteWorkspaceScan,
    cancel: &CycleCancellation,
) -> Result<BackupCycleReport, String> {
    let mut report = BackupCycleReport {
        cycle_id: cancel.cycle_id,
        skipped_count: local_scan.skipped.len(),
        ..Default::default()
    };
    let mut journal = load_ops_journal(ws_dir)?;
    journal.cycle_id = format!("cycle_{}", cancel.cycle_id);

    let root_drive_id = manifest.drive_root_folder_id.clone();

    // 1. Reconciliar, adoptar y crear carpetas locales en orden topológico (padre antes que hijo)
    let mut folder_paths: Vec<String> = local_scan.folders.keys().cloned().collect();
    folder_paths.sort_by_key(|p| (p.matches('/').count(), p.clone()));

    let mut effective_folder_ids: HashMap<String, String> = HashMap::new();
    for (rel, entry) in &local_scan.folders {
        if let Some(ref fid) = entry.folder_id {
            effective_folder_ids.insert(rel.clone(), fid.clone());
        }
    }

    let mut folders_to_create: Vec<(String, String)> = Vec::new();
    for rel in &folder_paths {
        let Some(fid) = effective_folder_ids.get(rel).cloned() else {
            continue;
        };
        if let Some(existing_entry) = manifest.folders.get(&fid).cloned() {
            let parent_rel = Path::new(rel)
                .parent()
                .and_then(|p| p.to_str())
                .unwrap_or("");
            let target_parent_drive_id = if parent_rel.is_empty() {
                root_drive_id.clone()
            } else if let Some(pfid) = effective_folder_ids.get(parent_rel) {
                manifest
                    .folders
                    .get(pfid)
                    .map(|m| m.drive_id.clone())
                    .unwrap_or_else(|| root_drive_id.clone())
            } else {
                root_drive_id.clone()
            };
            if (existing_entry.rel_path != *rel || existing_entry.parent_drive_id != target_parent_drive_id)
                && remote_scan.folders_by_id.contains_key(&fid)
            {
                let new_name = Path::new(rel)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(rel);
                let add_p = (existing_entry.parent_drive_id != target_parent_drive_id)
                    .then_some(target_parent_drive_id.as_str());
                let rem_p = (existing_entry.parent_drive_id != target_parent_drive_id)
                    .then_some(existing_entry.parent_drive_id.as_str());
                let _ = run_cancellable(
                    cancel,
                    client.move_or_rename_item(
                        token,
                        &existing_entry.drive_id,
                        Some(new_name),
                        add_p,
                        rem_p,
                    ),
                )
                .await?;
                if let Some(m) = manifest.folders.get_mut(&fid) {
                    m.rel_path = rel.clone();
                    m.parent_drive_id = target_parent_drive_id;
                }
                save_manifest_v3(ws_dir, manifest)?;
                report.moved_or_renamed.push(rel.clone());
            }
            continue;
        }

        if let Some(remote_folder) = remote_scan.folders_by_id.get(&fid) {
            let parent_drive_id = remote_folder
                .meta
                .parents
                .as_ref()
                .and_then(|p| p.first())
                .cloned()
                .unwrap_or_else(|| root_drive_id.clone());
            manifest.folders.insert(
                fid.clone(),
                FolderManifestEntry {
                    lyra_id: fid.clone(),
                    drive_id: remote_folder.meta.id.clone(),
                    parent_drive_id,
                    rel_path: rel.clone(),
                },
            );
            continue;
        }

        // Si ya existe en Drive una carpeta no reclamada en la misma ruta exacta, adoptarla en lugar de duplicar.
        if let Some(remote_match) = remote_scan.folders_by_id.values().find(|rf| {
            rf.rel_path == *rel
                && !manifest.folders.contains_key(&rf.lyra_id)
                && !effective_folder_ids.values().any(|lfid| lfid == &rf.lyra_id)
        }) {
            let marker_path = ws_dir.join(rel).join(".lyra_folder_id.json");
            let marker_bytes = serde_json::json!({ "version": 1, "id": remote_match.lyra_id }).to_string();
            crate::workspace::write_file_atomic_durable(&marker_path, marker_bytes.as_bytes())?;
            let parent_drive_id = remote_match
                .meta
                .parents
                .as_ref()
                .and_then(|p| p.first())
                .cloned()
                .unwrap_or_else(|| root_drive_id.clone());
            manifest.folders.insert(
                remote_match.lyra_id.clone(),
                FolderManifestEntry {
                    lyra_id: remote_match.lyra_id.clone(),
                    drive_id: remote_match.meta.id.clone(),
                    parent_drive_id,
                    rel_path: rel.clone(),
                },
            );
            effective_folder_ids.insert(rel.clone(), remote_match.lyra_id.clone());
            continue;
        }

        folders_to_create.push((rel.clone(), fid));
    }

    if !folders_to_create.is_empty() {
        let mut idx = 0;
        while idx < folders_to_create.len() {
            let chunk_end = (idx + MAX_GENERATE_IDS_BATCH).min(folders_to_create.len());
            let batch_len = chunk_end - idx;
            let allocated = run_cancellable(cancel, client.generate_ids(token, batch_len)).await?;

            // Persistir lote completo en WAL antes de emitir POST
            let mut batch_ops = Vec::with_capacity(batch_len);
            for (offset, (rel, fid)) in folders_to_create[idx..chunk_end].iter().enumerate() {
                let parent_rel = Path::new(rel)
                    .parent()
                    .and_then(|p| p.to_str())
                    .unwrap_or("");
                let parent_drive_id = if parent_rel.is_empty() {
                    root_drive_id.clone()
                } else if let Some(parent_fid) = effective_folder_ids.get(parent_rel) {
                    manifest
                        .folders
                        .get(parent_fid)
                        .map(|m| m.drive_id.clone())
                        .unwrap_or_else(|| root_drive_id.clone())
                } else {
                    root_drive_id.clone()
                };
                let name = Path::new(rel)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(rel)
                    .to_string();
                let op_id = new_hex_id();
                let op = JournalOp {
                    op_id: op_id.clone(),
                    lyra_id: fid.clone(),
                    action: JournalAction::CreateFolder {
                        allocated_drive_id: allocated[offset].clone(),
                        parent_drive_id,
                        name,
                        rel_path: rel.clone(),
                    },
                    started_at: now_ms(),
                };
                save_journal_op(ws_dir, &mut journal, op.clone())?;
                batch_ops.push(op);
            }

            for op in batch_ops {
                if let JournalAction::CreateFolder {
                    allocated_drive_id,
                    parent_drive_id,
                    name,
                    rel_path,
                } = op.action
                {
                    let parent_rel = Path::new(&rel_path)
                        .parent()
                        .and_then(|p| p.to_str())
                        .unwrap_or("");
                    let resolved_parent_id = if parent_rel.is_empty() {
                        root_drive_id.clone()
                    } else if let Some(pfid) = effective_folder_ids.get(parent_rel) {
                        manifest
                            .folders
                            .get(pfid)
                            .map(|m| m.drive_id.clone())
                            .unwrap_or(parent_drive_id)
                    } else {
                        parent_drive_id
                    };

                    let props = build_app_properties(
                        account_key,
                        ResourceKind::Folder,
                        &op.lyra_id,
                        &[(APP_PROP_OP_ID, &op.op_id)],
                    );
                    let meta = match run_cancellable(
                        cancel,
                        client.create_folder_with_id(
                            token,
                            &allocated_drive_id,
                            Some(&resolved_parent_id),
                            &name,
                            props,
                        ),
                    )
                    .await?
                    {
                        CreateOrConflict::Created(m) => m,
                        CreateOrConflict::ConflictAlreadyExists => {
                            match run_cancellable(
                                cancel,
                                client.get_item_status_granular(token, &allocated_drive_id),
                            )
                            .await?
                            {
                                RemoteItemStatus::Active(m) => m,
                                other => {
                                    return Err(format!("Error recuperando carpeta '{rel_path}': {other:?}"));
                                }
                            }
                        }
                    };
                    manifest.folders.insert(
                        op.lyra_id.clone(),
                        FolderManifestEntry {
                            lyra_id: op.lyra_id.clone(),
                            drive_id: meta.id,
                            parent_drive_id: resolved_parent_id,
                            rel_path: rel_path.clone(),
                        },
                    );
                    save_manifest_v3(ws_dir, manifest)?;
                    remove_journal_op(ws_dir, &mut journal, &op.op_id)?;
                    report.folders_created.push(rel_path);
                }
            }
            idx = chunk_end;
        }
    }

    // 2. Evaluar notas locales
    let mut new_notes: Vec<(String, String, String, String, u64, i64)> = Vec::new();
    for (rel_path, note) in &local_scan.notes {
        let Some(ref note_id) = note.note_id else {
            continue;
        };
        if manifest.conflict_copy_ids.contains(note_id)
            || manifest.tombstoned_orphans.contains(note_id)
            || manifest.unresolved_conflicts.contains_key(note_id)
        {
            continue;
        }

        let parent_rel = Path::new(rel_path)
            .parent()
            .and_then(|p| p.to_str())
            .unwrap_or("");
        let target_parent_drive_id = if parent_rel.is_empty() {
            root_drive_id.clone()
        } else if let Some(pfid) = effective_folder_ids.get(parent_rel) {
            manifest
                .folders
                .get(pfid)
                .map(|m| m.drive_id.clone())
                .unwrap_or_else(|| root_drive_id.clone())
        } else {
            root_drive_id.clone()
        };

        if let Some(base) = manifest.files.get(note_id).cloned() {
            if !matches!(base.sync_state, SyncItemState::Synced) {
                continue;
            }
            // Verificar si el recurso remoto activo existe y su protocolo permite escritura
            let remote_entries = remote_scan.notes_by_id.get(note_id);
            if let Some(entries) = remote_entries {
                if entries.len() > 1 {
                    // Múltiples cabezas activas divergentes -> no borrar ninguna, reportar conflicto
                    report.suspended_items.push(rel_path.clone());
                    continue;
                }
                let remote_entry = &entries[0];
                if matches!(
                    remote_entry.compat,
                    ProtocolCompatibility::ReadOnlyIncompatible { .. }
                ) {
                    if let Some(m) = manifest.files.get_mut(note_id) {
                        m.sync_state = SyncItemState::Suspended {
                            reason: SuspendedReason::ProtocolWriteIncompatible,
                            detected_at: now_ms(),
                        };
                    }
                    report.suspended_items.push(rel_path.clone());
                    continue;
                }

                // Detectar movimiento/renombrado si la ruta o el padre cambiaron
                if base.rel_path != *rel_path || base.parent_drive_id != target_parent_drive_id {
                    let new_name = Path::new(rel_path)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or(rel_path);
                    let add_p = (base.parent_drive_id != target_parent_drive_id)
                        .then_some(target_parent_drive_id.as_str());
                    let rem_p = (base.parent_drive_id != target_parent_drive_id)
                        .then_some(base.parent_drive_id.as_str());
                    let moved = run_cancellable(
                        cancel,
                        client.move_or_rename_item(
                            token,
                            &remote_entry.meta.id,
                            Some(new_name),
                            add_p,
                            rem_p,
                        ),
                    )
                    .await?;
                    if let Some(m) = manifest.files.get_mut(note_id) {
                        m.rel_path = rel_path.clone();
                        m.parent_drive_id = target_parent_drive_id.clone();
                        m.synced_remote_mtime = moved.modified_time.unwrap_or_default();
                    }
                    save_manifest_v3(ws_dir, manifest)?;
                    report.moved_or_renamed.push(rel_path.clone());
                }

                let local_changed = note.sha256 != base.synced_sha256;
                let remote_changed = match remote_entry.meta.md5_checksum.as_deref() {
                    Some(rmd5) => rmd5 != base.synced_md5,
                    None => true,
                };
                let is_prefs_backup = rel_path == super::types::LYRA_PREFERENCES_BACKUP_FILE;

                if local_changed && (!remote_changed || is_prefs_backup) {
                    let expected_base_md5 = if is_prefs_backup {
                        remote_entry
                            .meta
                            .md5_checksum
                            .clone()
                            .unwrap_or_else(|| base.synced_md5.clone())
                    } else {
                        base.synced_md5.clone()
                    };
                    let (snapshot_bytes, upload_sha256, upload_md5, _) = {
                        let lock_coord = get_file_lock_coordinator();
                        lock_coord.with_file_lock(rel_path, || {
                            let full = ws_dir.join(rel_path);
                            let (bytes, _, _, mtime) = read_file_snapshot(&full, note.mtime_ms)
                                .map_err(|e| format!("Error leyendo snapshot '{}': {e}", full.display()))?;
                            let sha = compute_sha256_bytes(&bytes);
                            let md5 = compute_md5(&bytes);
                            Ok::<_, String>((bytes, sha, md5, mtime))
                        })?
                    };

                    let alloc = run_cancellable(cancel, client.generate_ids(token, 1)).await?;
                    let op_id = new_hex_id();
                    let rep = ReplaceRemoteFileOp {
                        op_id: op_id.clone(),
                        lyra_id: note_id.clone(),
                        old_drive_id: remote_entry.meta.id.clone(),
                        parent_drive_id: target_parent_drive_id.clone(),
                        rel_path: rel_path.clone(),
                        expected_base_md5,
                        expected_revision_id: remote_entry.meta.head_revision_id.clone(),
                        new_sha256: upload_sha256,
                        new_md5: upload_md5,
                        phase: ReplacePhase::Prepared {
                            allocated_drive_id: alloc[0].clone(),
                        },
                    };
                    save_journal_op(
                        ws_dir,
                        &mut journal,
                        JournalOp {
                            op_id: op_id.clone(),
                            lyra_id: note_id.clone(),
                            action: JournalAction::ReplaceRemoteFile(rep.clone()),
                            started_at: now_ms(),
                        },
                    )?;

                    match drive_replace_remote_file(
                        client,
                        token,
                        ws_dir,
                        account_key,
                        manifest,
                        &mut journal,
                        &op_id,
                        rep,
                        Some(&snapshot_bytes),
                        cancel,
                    )
                    .await?
                    {
                        Some(_conflict_copy) => report.conflicts_opened.push(rel_path.clone()),
                        None => report.updated.push(rel_path.clone()),
                    }
                } else if local_changed && remote_changed {
                    let remote_bytes = run_cancellable(
                        cancel,
                        client.download_file(token, &remote_entry.meta.id),
                    )
                    .await?;
                    let remote_md5 = compute_md5(&remote_bytes);
                    if remote_md5 == note.md5 {
                        // Convergencia idéntica sin conflicto
                        if let Some(m) = manifest.files.get_mut(note_id) {
                            m.synced_sha256 = note.sha256.clone();
                            m.synced_md5 = note.md5.clone();
                        }
                        save_manifest_v3(ws_dir, manifest)?;
                    } else {
                        let _ = open_conflict_with_remote_bytes(
                            ws_dir,
                            manifest,
                            note_id,
                            rel_path,
                            Some(remote_entry.meta.id.clone()),
                            Some(base.synced_sha256.clone()),
                            Some(base.synced_md5.clone()),
                            note.sha256.clone(),
                            &remote_bytes,
                            &remote_entry.meta,
                            ConflictKind::ContentDiverged,
                        )?;
                        save_manifest_v3(ws_dir, manifest)?;
                        report.conflicts_opened.push(rel_path.clone());
                    }
                }
            } else {
                // Presente en manifiesto pero ausente en escaneo activo:
                // Distinguir Trashed (restaurar) vs NotFound 404 (AMBIGUO -> suspender)
                if tombstones_cache
                    .events_by_id
                    .values()
                    .any(|ev| ev.lyra_id == *note_id && ev.drive_id == base.drive_id)
                {
                    continue;
                }
                match run_cancellable(cancel, client.get_item_status_granular(token, &base.drive_id)).await? {
                    RemoteItemStatus::Trashed(_) => {
                        let restored = run_cancellable(
                            cancel,
                            client.untrash_item_returning_meta(token, &base.drive_id),
                        )
                        .await?;
                        if note.sha256 != base.synced_sha256 {
                            let (snapshot_bytes, upload_sha256, upload_md5, _) = {
                                let full = ws_dir.join(rel_path);
                                let (bytes, _, _, mtime) = read_file_snapshot(&full, note.mtime_ms)
                                    .map_err(|e| format!("Error leyendo snapshot '{}': {e}", full.display()))?;
                                (bytes.clone(), compute_sha256_bytes(&bytes), compute_md5(&bytes), mtime)
                            };
                            let alloc = run_cancellable(cancel, client.generate_ids(token, 1)).await?;
                            let op_id = new_hex_id();
                            let rep = ReplaceRemoteFileOp {
                                op_id: op_id.clone(),
                                lyra_id: note_id.clone(),
                                old_drive_id: restored.id.clone(),
                                parent_drive_id: target_parent_drive_id,
                                rel_path: rel_path.clone(),
                                expected_base_md5: base.synced_md5.clone(),
                                expected_revision_id: restored.head_revision_id.clone(),
                                new_sha256: upload_sha256,
                                new_md5: upload_md5,
                                phase: ReplacePhase::Prepared {
                                    allocated_drive_id: alloc[0].clone(),
                                },
                            };
                            drive_replace_remote_file(
                                client,
                                token,
                                ws_dir,
                                account_key,
                                manifest,
                                &mut journal,
                                &op_id,
                                rep,
                                Some(&snapshot_bytes),
                                cancel,
                            )
                            .await?;
                        }
                        report.updated.push(rel_path.clone());
                    }
                    RemoteItemStatus::NotFound => {
                        if let Some(m) = manifest.files.get_mut(note_id) {
                            m.sync_state = SyncItemState::Suspended {
                                reason: SuspendedReason::RemoteNotFoundAmbiguous,
                                detected_at: now_ms(),
                            };
                        }
                        report.suspended_items.push(rel_path.clone());
                    }
                    RemoteItemStatus::AccessLost { .. } => {
                        if let Some(m) = manifest.files.get_mut(note_id) {
                            m.sync_state = SyncItemState::Suspended {
                                reason: SuspendedReason::AccessLost,
                                detected_at: now_ms(),
                            };
                        }
                        report.suspended_items.push(rel_path.clone());
                    }
                    other => {
                        report.errors.push(format!(
                            "No se pudo verificar estado remoto de '{rel_path}': {other:?}"
                        ));
                    }
                }
            }
        } else if let Some(entries) = remote_scan.notes_by_id.get(note_id) {
            if entries.len() > 1 {
                report.suspended_items.push(rel_path.clone());
                continue;
            }
            if let Some(remote_entry) = entries.first() {
                if remote_entry.meta.md5_checksum.as_deref() == Some(note.md5.as_str()) {
                    let remote_parent = remote_entry
                        .meta
                        .parents
                        .as_ref()
                        .and_then(|p| p.first())
                        .cloned()
                        .unwrap_or_else(|| target_parent_drive_id.clone());
                    manifest.files.insert(
                        note_id.clone(),
                        FileManifestEntry {
                            lyra_id: note_id.clone(),
                            drive_id: remote_entry.meta.id.clone(),
                            parent_drive_id: remote_parent,
                            rel_path: remote_entry.rel_path.clone(),
                            synced_sha256: note.sha256.clone(),
                            synced_md5: note.md5.clone(),
                            synced_local_size: note.size,
                            synced_local_mtime: note.mtime_ms,
                            synced_remote_mtime: remote_entry.meta.modified_time.clone().unwrap_or_default(),
                            sync_state: SyncItemState::Synced,
                        },
                    );
                }
            }
        } else if let Some(remote_match) = remote_scan.notes_by_id.values().find_map(|entries| {
            if entries.len() != 1 {
                return None;
            }
            let e = &entries[0];
            if e.rel_path == *rel_path
                && e.meta.md5_checksum.as_deref() == Some(note.md5.as_str())
                && !manifest.files.contains_key(&e.lyra_id)
                && !local_scan.notes.values().any(|ln| ln.note_id.as_deref() == Some(e.lyra_id.as_str()))
            {
                Some(e)
            } else {
                None
            }
        }) {
            if let Ok(Some(old_id)) = crate::local_identity::registered_note_id(ws_dir, rel_path) {
                if old_id != remote_match.lyra_id {
                    let _ = crate::local_identity::retire_deleted_note_if_id(ws_dir, rel_path, &old_id);
                }
            }
            crate::local_identity::register_restored_note_id(ws_dir, rel_path, &remote_match.lyra_id)?;
            let remote_parent = remote_match
                .meta
                .parents
                .as_ref()
                .and_then(|p| p.first())
                .cloned()
                .unwrap_or_else(|| target_parent_drive_id.clone());
            manifest.files.insert(
                remote_match.lyra_id.clone(),
                FileManifestEntry {
                    lyra_id: remote_match.lyra_id.clone(),
                    drive_id: remote_match.meta.id.clone(),
                    parent_drive_id: remote_parent,
                    rel_path: rel_path.clone(),
                    synced_sha256: note.sha256.clone(),
                    synced_md5: note.md5.clone(),
                    synced_local_size: note.size,
                    synced_local_mtime: note.mtime_ms,
                    synced_remote_mtime: remote_match.meta.modified_time.clone().unwrap_or_default(),
                    sync_state: SyncItemState::Synced,
                },
            );
        } else {
            new_notes.push((
                rel_path.clone(),
                note_id.clone(),
                target_parent_drive_id,
                note.sha256.clone(),
                note.size,
                note.mtime_ms,
            ));
        }
    }

    // 3. Subir notas nuevas locales usando IDs preasignados en lotes de <= 1000
    if !new_notes.is_empty() {
        let mut idx = 0;
        while idx < new_notes.len() {
            let chunk_end = (idx + MAX_GENERATE_IDS_BATCH).min(new_notes.len());
            let batch_len = chunk_end - idx;
            let allocated = run_cancellable(cancel, client.generate_ids(token, batch_len)).await?;

            for (offset, (rel_path, note_id, parent_drive_id, _, _, mtime_ms)) in
                new_notes[idx..chunk_end].iter().enumerate()
            {
                let (snapshot_bytes, upload_sha256, upload_md5, actual_mtime) = {
                    let lock_coord = get_file_lock_coordinator();
                    lock_coord.with_file_lock(rel_path, || {
                        let full = ws_dir.join(rel_path);
                        let (bytes, _, _, mtime) = read_file_snapshot(&full, *mtime_ms)
                            .map_err(|e| format!("Error leyendo snapshot '{}': {e}", full.display()))?;
                        let sha = compute_sha256_bytes(&bytes);
                        let md5 = compute_md5(&bytes);
                        Ok::<_, String>((bytes, sha, md5, mtime))
                    })?
                };
                let op_id = new_hex_id();
                let alloc_id = allocated[offset].clone();
                let file_name = Path::new(rel_path)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(rel_path)
                    .to_string();
                let op = JournalOp {
                    op_id: op_id.clone(),
                    lyra_id: note_id.clone(),
                    action: JournalAction::UploadFile {
                        allocated_drive_id: alloc_id.clone(),
                        parent_drive_id: parent_drive_id.clone(),
                        name: file_name.clone(),
                        rel_path: rel_path.clone(),
                        sha256: upload_sha256.clone(),
                        md5: upload_md5.clone(),
                    },
                    started_at: now_ms(),
                };
                save_journal_op(ws_dir, &mut journal, op)?;

                let props = build_app_properties(
                    account_key,
                    ResourceKind::Note,
                    note_id,
                    &[(APP_PROP_OP_ID, &op_id)],
                );
                let meta = match run_cancellable(
                    cancel,
                    client.upload_file_with_id(
                        token,
                        &alloc_id,
                        parent_drive_id,
                        &file_name,
                        &snapshot_bytes,
                        &Utc::now().to_rfc3339(),
                        props,
                    ),
                )
                .await?
                {
                    CreateOrConflict::Created(m) => m,
                    CreateOrConflict::ConflictAlreadyExists => {
                        match run_cancellable(cancel, client.get_item_status_granular(token, &alloc_id)).await? {
                            RemoteItemStatus::Active(m) => m,
                            other => return Err(format!("409 Conflict subiendo '{rel_path}': {other:?}")),
                        }
                    }
                };

                manifest.files.insert(
                    note_id.clone(),
                    FileManifestEntry {
                        lyra_id: note_id.clone(),
                        drive_id: meta.id,
                        parent_drive_id: parent_drive_id.clone(),
                        rel_path: rel_path.clone(),
                        synced_sha256: upload_sha256,
                        synced_md5: upload_md5,
                        synced_local_size: snapshot_bytes.len() as u64,
                        synced_local_mtime: actual_mtime,
                        synced_remote_mtime: meta.modified_time.unwrap_or_default(),
                        sync_state: SyncItemState::Synced,
                    },
                );
                save_manifest_v3(ws_dir, manifest)?;
                remove_journal_op(ws_dir, &mut journal, &op_id)?;
                report.uploaded.push(rel_path.clone());
            }
            idx = chunk_end;
        }
    }

    manifest.last_skipped = local_scan.skipped.clone();
    manifest.last_backup_timestamp = now_ms();
    if manifest.files.is_empty() && manifest.folders.is_empty() {
        manifest.last_known_snapshot_id = None;
    } else {
        let mut hasher = Sha256::new();
        for (nid, entry) in &manifest.files {
            hasher.update(nid.as_bytes());
            hasher.update(entry.drive_id.as_bytes());
            hasher.update(entry.synced_md5.as_bytes());
        }
        for (fid, entry) in &manifest.folders {
            hasher.update(fid.as_bytes());
            hasher.update(entry.drive_id.as_bytes());
        }
        manifest.last_known_snapshot_id = Some(format!("tree:{:x}", hasher.finalize()));
    }
    manifest.last_status = if !report.suspended_items.is_empty() || !remote_scan.unsupported_items.is_empty() {
        BackupHealthStatus::NeedsAttention
    } else if !local_scan.skipped.is_empty() {
        BackupHealthStatus::PartialWithSkipped
    } else if !report.errors.is_empty() {
        BackupHealthStatus::Error
    } else {
        BackupHealthStatus::Healthy
    };
    report.status = manifest.last_status;
    save_manifest_v3(ws_dir, manifest)?;
    let _ = save_tombstones_cache(ws_dir, tombstones_cache);
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::scanner::scan_local_complete;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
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
    async fn test_upload_then_retire_crash_recovery_from_uploading_new_and_retiring_old() {
        let dir = TempDir::new().unwrap();
        std::fs::write(dir.path().join("nota.md"), b"version 2").unwrap();
        let sha2 = compute_sha256_bytes(b"version 2");
        let md5_2 = compute_md5(b"version 2");

        let get_calls = Arc::new(AtomicUsize::new(0));
        let gc = get_calls.clone();

        let (base_url, handle) = spawn_seq_server(move |server| {
            // 1. WAL en UploadingNew -> GET pre_d2 devuelve 200 Active con md5_2 (ya creado antes del crash)
            // 2. Avanza a NewConfirmed -> GET d1 devuelve 200 Active con md5_1
            // 3. PATCH d1 { trashed: true } -> devuelve trashed=true con md5_1 -> OldRetiredClean
            for step in 0..3 {
                if let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_secs(5)) {
                    gc.fetch_add(1, Ordering::SeqCst);
                    let body = match step {
                        0 => serde_json::json!({
                            "id": "pre_d2", "name": "nota.md", "trashed": false,
                            "md5Checksum": md5_2, "headRevisionId": "r2"
                        }),
                        1 => serde_json::json!({
                            "id": "d1", "name": "nota.md", "trashed": false,
                            "md5Checksum": "md5_1", "headRevisionId": "r1"
                        }),
                        _ => serde_json::json!({
                            "id": "d1", "name": "nota.md", "trashed": true,
                            "md5Checksum": "md5_1", "headRevisionId": "r1"
                        }),
                    };
                    let _ = req.respond(tiny_http::Response::from_string(body.to_string()));
                }
            }
        });

        let mut manifest = BackupManifestV3::new("dev".into(), "sub".into(), "a@b.com".into());
        manifest.drive_root_folder_id = "root_d".into();
        manifest.files.insert(
            "n1".into(),
            FileManifestEntry {
                lyra_id: "n1".into(),
                drive_id: "d1".into(),
                parent_drive_id: "root_d".into(),
                rel_path: "nota.md".into(),
                synced_sha256: "sha1".into(),
                synced_md5: "md5_1".into(),
                synced_local_size: 9,
                synced_local_mtime: 100,
                synced_remote_mtime: "t1".into(),
                sync_state: SyncItemState::Synced,
            },
        );
        save_manifest_v3(dir.path(), &manifest).unwrap();

        let mut journal = OpsJournal::default();
        journal.pending_ops.push(JournalOp {
            op_id: "op_rep".into(),
            lyra_id: "n1".into(),
            action: JournalAction::ReplaceRemoteFile(ReplaceRemoteFileOp {
                op_id: "op_rep".into(),
                lyra_id: "n1".into(),
                old_drive_id: "d1".into(),
                parent_drive_id: "root_d".into(),
                rel_path: "nota.md".into(),
                expected_base_md5: "md5_1".into(),
                expected_revision_id: Some("r1".into()),
                new_sha256: sha2.clone(),
                new_md5: compute_md5(b"version 2"),
                phase: ReplacePhase::UploadingNew {
                    target_drive_id: "pre_d2".into(),
                },
            }),
            started_at: 100,
        });
        save_ops_journal(dir.path(), &journal).unwrap();

        let client = DriveClient::new_with_base_url(base_url).unwrap();
        let mut cache = TombstonesCache::default();
        let (cancel, _guard) = CycleCancellation::register_new();
        recover_pending_wal(&client, "tok", dir.path(), "acct", &mut manifest, &mut cache, &cancel)
            .await
            .unwrap();

        assert_eq!(manifest.files["n1"].drive_id, "pre_d2");
        assert_eq!(manifest.files["n1"].synced_sha256, sha2);
        assert!(load_ops_journal(dir.path()).unwrap().pending_ops.is_empty());
        assert_eq!(get_calls.load(Ordering::SeqCst), 3);
        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_404_missing_remote_suspends_without_reupload() {
        let dir = TempDir::new().unwrap();
        std::fs::write(dir.path().join("nota.md"), b"local intacto").unwrap();
        let (note_id, _) = crate::local_identity::open_note(dir.path(), "nota.md").unwrap();
        let local_scan = scan_local_complete(dir.path()).unwrap();
        let note_entry = local_scan.notes.get("nota.md").unwrap();

        let (base_url, handle) = spawn_seq_server(move |server| {
            if let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_secs(5)) {
                let _ = req.respond(tiny_http::Response::from_string("not found").with_status_code(404));
            }
        });

        let mut manifest = BackupManifestV3::new("dev".into(), "sub".into(), "a@b.com".into());
        manifest.drive_root_folder_id = "root_d".into();
        manifest.files.insert(
            note_id.clone(),
            FileManifestEntry {
                lyra_id: note_id.clone(),
                drive_id: "d_missing".into(),
                parent_drive_id: "root_d".into(),
                rel_path: "nota.md".into(),
                synced_sha256: note_entry.sha256.clone(),
                synced_md5: note_entry.md5.clone(),
                synced_local_size: note_entry.size,
                synced_local_mtime: note_entry.mtime_ms,
                synced_remote_mtime: "t0".into(),
                sync_state: SyncItemState::Synced,
            },
        );

        let client = DriveClient::new_with_base_url(base_url).unwrap();
        let mut cache = TombstonesCache::default();
        let remote_scan = RemoteWorkspaceScan::default();
        let (cancel, _guard) = CycleCancellation::register_new();

        let report = run_backup_pass(
            &client,
            "tok",
            dir.path(),
            "acct",
            &mut manifest,
            &mut cache,
            &local_scan,
            &remote_scan,
            &cancel,
        )
        .await
        .unwrap();

        assert!(report.uploaded.is_empty());
        assert_eq!(report.suspended_items, vec!["nota.md".to_string()]);
        assert_eq!(report.status, BackupHealthStatus::NeedsAttention);
        assert!(matches!(
            manifest.files[&note_id].sync_state,
            SyncItemState::Suspended {
                reason: SuspendedReason::RemoteNotFoundAmbiguous,
                ..
            }
        ));
        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_legacy_race_on_d1_during_patch_preserves_both_versions() {
        let dir = TempDir::new().unwrap();
        std::fs::write(dir.path().join("nota.md"), b"edicion local").unwrap();
        let (note_id, _) = crate::local_identity::open_note(dir.path(), "nota.md").unwrap();
        let sha_local = compute_sha256_bytes(b"edicion local");
        let md5_local = compute_md5(b"edicion local");

        let legacy_remote_bytes = b"edicion legacy en D1";
        let legacy_remote_md5 = compute_md5(legacy_remote_bytes);
        let lrm_clone = legacy_remote_md5.clone();

        let (base_url, handle) = spawn_seq_server(move |server| {
            // 1. NewConfirmed -> GET D1 devuelve M0
            if let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_secs(5)) {
                let b = serde_json::json!({"id":"d1","name":"nota.md","trashed":false,"md5Checksum":"m0","headRevisionId":"r0"}).to_string();
                let _ = req.respond(tiny_http::Response::from_string(b));
            }
            // 2. PATCH D1 { trashed: true } -> Drive devuelve md5 distinto (carrera legacy)
            if let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_secs(5)) {
                let b = serde_json::json!({"id":"d1","name":"nota.md","trashed":true,"md5Checksum":lrm_clone,"headRevisionId":"r_legacy"}).to_string();
                let _ = req.respond(tiny_http::Response::from_string(b));
            }
            // 3. RaceRecovery -> GET D1 (Trashed)
            if let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_secs(5)) {
                let b = serde_json::json!({"id":"d1","name":"nota.md","trashed":true,"md5Checksum":legacy_remote_md5,"headRevisionId":"r_legacy"}).to_string();
                let _ = req.respond(tiny_http::Response::from_string(b));
            }
            // 4. RaceRecovery -> untrash D1
            if let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_secs(5)) {
                let b = serde_json::json!({"id":"d1","name":"nota.md","trashed":false,"md5Checksum":legacy_remote_md5,"headRevisionId":"r_legacy"}).to_string();
                let _ = req.respond(tiny_http::Response::from_string(b));
            }
            // 5. RaceRecovery -> download D1
            if let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_secs(5)) {
                let _ = req.respond(tiny_http::Response::from_data(legacy_remote_bytes.to_vec()));
            }
            // 6. RaceRecovery -> trash D2
            if let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_secs(5)) {
                let b = serde_json::json!({"id":"d2","name":"nota.md","trashed":true}).to_string();
                let _ = req.respond(tiny_http::Response::from_string(b));
            }
        });

        let mut manifest = BackupManifestV3::new("dev".into(), "sub".into(), "a@b.com".into());
        manifest.files.insert(
            note_id.clone(),
            FileManifestEntry {
                lyra_id: note_id.clone(),
                drive_id: "d1".into(),
                parent_drive_id: "root_d".into(),
                rel_path: "nota.md".into(),
                synced_sha256: "sha0".into(),
                synced_md5: "m0".into(),
                synced_local_size: 2,
                synced_local_mtime: 100,
                synced_remote_mtime: "t0".into(),
                sync_state: SyncItemState::Synced,
            },
        );
        let mut journal = OpsJournal::default();
        let rep = ReplaceRemoteFileOp {
            op_id: "op_race".into(),
            lyra_id: note_id.clone(),
            old_drive_id: "d1".into(),
            parent_drive_id: "root_d".into(),
            rel_path: "nota.md".into(),
            expected_base_md5: "m0".into(),
            expected_revision_id: Some("r0".into()),
            new_sha256: sha_local,
            new_md5: md5_local,
            phase: ReplacePhase::NewConfirmed {
                new_drive_id: "d2".into(),
                new_revision_id: Some("r2".into()),
            },
        };

        let client = DriveClient::new_with_base_url(base_url).unwrap();
        let (cancel, _guard) = CycleCancellation::register_new();
        let conflict_copy = drive_replace_remote_file(
            &client,
            "tok",
            dir.path(),
            "acct",
            &mut manifest,
            &mut journal,
            "op_race",
            rep,
            None,
            &cancel,
        )
        .await
        .unwrap();

        let copy_rel = conflict_copy.expect("Debe haber creado copia de conflicto");
        assert_eq!(std::fs::read_to_string(dir.path().join("nota.md")).unwrap(), "edicion local");
        assert_eq!(std::fs::read_to_string(dir.path().join(&copy_rel)).unwrap(), "edicion legacy en D1");
        assert!(manifest.unresolved_conflicts.contains_key(&note_id));
        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_preferences_backup_divergence_overwrites_remote_without_conflict_copy() {
        let dir = TempDir::new().unwrap();
        let prefs_name = super::super::types::LYRA_PREFERENCES_BACKUP_FILE;
        let local_bytes = br#"{"schemaVersion":1,"preferences":{"theme":"dark"}}"#;
        std::fs::write(dir.path().join(prefs_name), local_bytes).unwrap();
        let sha_local = compute_sha256_bytes(local_bytes);
        let md5_local = compute_md5(local_bytes);
        let md5_c1 = md5_local.clone();

        let (base_url, handle) = spawn_seq_server(move |server| {
            // 1. Pre-check de D1 devuelve un md5 distinto al esperado (divergencia remota)
            if let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_secs(5)) {
                let _ = req.respond(tiny_http::Response::from_string(
                    r#"{"id":"d1_prefs","name":".lyra_preferences.json","md5Checksum":"remote_diverged_md5","headRevisionId":"r_remote","trashed":false}"#,
                ));
            }
            // 2. Upload de D2 con las preferencias locales activas
            if let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_secs(5)) {
                let b = format!(
                    r#"{{"id":"d2_prefs","name":".lyra_preferences.json","md5Checksum":"{md5_c1}","headRevisionId":"r2_prefs","trashed":false}}"#
                );
                let _ = req.respond(tiny_http::Response::from_string(b));
            }
            // 3. NewConfirmed: GET D1 y PATCH trashed:true de D1
            if let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_secs(5)) {
                let _ = req.respond(tiny_http::Response::from_string(
                    r#"{"id":"d1_prefs","name":".lyra_preferences.json","md5Checksum":"remote_diverged_md5","headRevisionId":"r_remote","trashed":false}"#,
                ));
            }
            if let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_secs(5)) {
                let _ = req.respond(tiny_http::Response::from_string(
                    r#"{"id":"d1_prefs","name":".lyra_preferences.json","md5Checksum":"remote_diverged_md5","headRevisionId":"r_remote","trashed":true}"#,
                ));
            }
        });

        let mut manifest = BackupManifestV3::new("dev".into(), "sub".into(), "a@b.com".into());
        manifest.files.insert(
            "prefs_id".into(),
            FileManifestEntry {
                lyra_id: "prefs_id".into(),
                rel_path: prefs_name.into(),
                drive_id: "d1_prefs".into(),
                parent_drive_id: "root_id".into(),
                synced_sha256: "old_sha".into(),
                synced_md5: "old_md5".into(),
                synced_local_size: 10,
                synced_local_mtime: 10,
                synced_remote_mtime: String::new(),
                sync_state: SyncItemState::Synced,
            },
        );
        let mut journal = OpsJournal::default();
        let rep = ReplaceRemoteFileOp {
            op_id: "op_prefs".into(),
            lyra_id: "prefs_id".into(),
            old_drive_id: "d1_prefs".into(),
            parent_drive_id: "root_id".into(),
            rel_path: prefs_name.into(),
            expected_base_md5: "old_md5".into(),
            expected_revision_id: Some("r_old".into()),
            new_sha256: sha_local.clone(),
            new_md5: md5_local.clone(),
            phase: ReplacePhase::Prepared {
                allocated_drive_id: "d2_prefs".into(),
            },
        };

        let client = DriveClient::new_with_base_url(base_url).unwrap();
        let (cancel, _guard) = CycleCancellation::register_new();
        let conflict_copy = drive_replace_remote_file(
            &client,
            "tok",
            dir.path(),
            "acct",
            &mut manifest,
            &mut journal,
            "op_prefs",
            rep,
            Some(local_bytes),
            &cancel,
        )
        .await
        .expect("No debe fallar por nombre de archivo no seguro en .lyra_preferences.json");

        assert!(conflict_copy.is_none(), "No debe crear copia de conflicto local");
        assert!(manifest.unresolved_conflicts.is_empty());
        assert_eq!(manifest.files["prefs_id"].drive_id, "d2_prefs");
        assert_eq!(manifest.files["prefs_id"].synced_sha256, sha_local);
        let _ = handle.join();
    }
}
