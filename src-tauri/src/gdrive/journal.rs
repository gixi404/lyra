#![allow(dead_code)]

use super::types::{
    BackupManifestV3, ConflictResolutionAction, DeletionKind, MANIFEST_V3_SCHEMA_VERSION,
};
use crate::workspace::{backup_path_for, write_file_atomic_durable, write_with_durable_backup};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

pub const OPS_JOURNAL_FILE: &str = ".gdrive_ops_journal.json";
pub const MANIFEST_V3_FILE: &str = ".gdrive_manifest.json";
pub const OPS_JOURNAL_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReplacePhase {
    Prepared { allocated_drive_id: String },
    UploadingNew { target_drive_id: String },
    NewConfirmed { new_drive_id: String, new_revision_id: Option<String> },
    RetiringOld { new_drive_id: String, new_revision_id: Option<String> },
    OldRetiredClean { new_drive_id: String, new_revision_id: Option<String> },
    RaceRecovery { new_drive_id: String, observed_old_md5: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplaceRemoteFileOp {
    pub op_id: String,
    pub lyra_id: String,
    pub old_drive_id: String,
    pub parent_drive_id: String,
    pub rel_path: String,
    pub expected_base_md5: String,
    #[serde(default)]
    pub expected_revision_id: Option<String>,
    pub new_sha256: String,
    pub new_md5: String,
    pub phase: ReplacePhase,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TombstonePublishPhase {
    Prepared,
    Publishing,
    Published { tombstone_drive_id: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublishTombstoneOp {
    pub event_id: String,
    pub lyra_id: String,
    pub target_drive_id: String,
    pub kind: DeletionKind,
    #[serde(default)]
    pub parent_folder_tombstone_id: Option<String>,
    pub preallocated_tombstone_drive_id: String,
    pub phase: TombstonePublishPhase,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalTombstoneCommitRecord {
    pub event_id: String,
    pub lyra_id: String,
    pub kind: DeletionKind,
    pub rel_path_hint: String,
    pub notification_id: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalApplyPhase {
    Pending,
    FilesystemEffectConfirmed { commit: LocalTombstoneCommitRecord },
    Completed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalTombstoneApplyOp {
    pub event_id: String,
    pub lyra_id: String,
    pub target_drive_id: String,
    pub kind: DeletionKind,
    pub rel_path: String,
    pub expected_local_sha256: String,
    pub phase: LocalApplyPhase,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum JournalAction {
    CreateFolder {
        allocated_drive_id: String,
        parent_drive_id: String,
        name: String,
        rel_path: String,
    },
    UploadFile {
        allocated_drive_id: String,
        parent_drive_id: String,
        name: String,
        rel_path: String,
        sha256: String,
        md5: String,
    },
    ReplaceRemoteFile(ReplaceRemoteFileOp),
    MoveRename {
        drive_id: String,
        new_parent_drive_id: String,
        old_parent_drive_id: String,
        new_name: String,
        rel_path: String,
    },
    PublishTombstone(PublishTombstoneOp),
    TrashItem {
        drive_id: String,
        kind: DeletionKind,
        rel_path: String,
    },
    UploadMeta {
        drive_id: String,
        is_new: bool,
        md5: String,
    },
    PatchAppProperties {
        drive_id: String,
        kind: DeletionKind,
    },
    CreateConflictCopy {
        conflict_id: String,
        copy_rel_path: String,
        expected_sha256: String,
        is_additional_snapshot: bool,
    },
    UpdateConflictCopy {
        conflict_id: String,
        copy_rel_path: String,
        expected_sha256: String,
    },
    ResolveConflict {
        conflict_id: String,
        resolution: ConflictResolutionAction,
        snapshot_sha256: String,
        #[serde(default)]
        expected_remote_revision_id: Option<String>,
        #[serde(default)]
        target_drive_id: Option<String>,
        #[serde(default)]
        new_lyra_id: Option<String>,
    },
    LocalTombstoneApply(LocalTombstoneApplyOp),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JournalOp {
    pub op_id: String,
    pub lyra_id: String,
    pub action: JournalAction,
    pub started_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpsJournal {
    pub version: u32,
    pub cycle_id: String,
    #[serde(default)]
    pub pending_ops: Vec<JournalOp>,
}

impl Default for OpsJournal {
    fn default() -> Self {
        Self {
            version: OPS_JOURNAL_VERSION,
            cycle_id: String::new(),
            pending_ops: Vec::new(),
        }
    }
}

pub fn ops_journal_path(ws_dir: &Path) -> PathBuf {
    ws_dir.join(OPS_JOURNAL_FILE)
}

pub fn manifest_v3_path(ws_dir: &Path) -> PathBuf {
    ws_dir.join(MANIFEST_V3_FILE)
}

pub fn load_ops_journal(ws_dir: &Path) -> Result<OpsJournal, String> {
    let path = ops_journal_path(ws_dir);
    if !path.exists() && !backup_path_for(&path).exists() {
        return Ok(OpsJournal::default());
    }
    if path.exists() {
        let raw = fs::read(&path)
            .map_err(|e| format!("No se pudo leer WAL '{}': {e}", path.display()))?;
        if let Ok(parsed) = serde_json::from_slice::<OpsJournal>(&raw) {
            if parsed.version == OPS_JOURNAL_VERSION {
                return Ok(parsed);
            }
        }
    }
    let bak = backup_path_for(&path);
    if bak.exists() {
        let raw = fs::read(&bak)
            .map_err(|e| format!("No se pudo leer respaldo WAL '{}': {e}", bak.display()))?;
        if let Ok(parsed) = serde_json::from_slice::<OpsJournal>(&raw) {
            if parsed.version == OPS_JOURNAL_VERSION {
                return Ok(parsed);
            }
        }
    }
    Err(format!(
        "El diario WAL '{}' y su respaldo están corruptos o tienen versión incompatible",
        path.display()
    ))
}

pub fn save_ops_journal(ws_dir: &Path, journal: &OpsJournal) -> Result<(), String> {
    let path = ops_journal_path(ws_dir);
    let bytes = serde_json::to_vec_pretty(journal)
        .map_err(|e| format!("Error serializando WAL: {e}"))?;
    write_with_durable_backup(&path, &bytes, |raw| {
        serde_json::from_slice::<OpsJournal>(raw)
            .is_ok_and(|j| j.version == OPS_JOURNAL_VERSION)
    })
}

pub fn clear_ops_journal_if_empty(ws_dir: &Path, journal: &OpsJournal) -> Result<(), String> {
    if !journal.pending_ops.is_empty() {
        return save_ops_journal(ws_dir, journal);
    }
    let path = ops_journal_path(ws_dir);
    if path.exists() {
        let empty = OpsJournal::default();
        let bytes = serde_json::to_vec_pretty(&empty).map_err(|e| e.to_string())?;
        write_file_atomic_durable(&path, &bytes)?;
    }
    Ok(())
}

pub fn load_manifest_v3(
    ws_dir: &Path,
    device_id: &str,
    account_sub: &str,
    account_email: &str,
) -> Result<BackupManifestV3, String> {
    let path = manifest_v3_path(ws_dir);
    if !path.exists() && !backup_path_for(&path).exists() {
        return Ok(BackupManifestV3::new(
            device_id.to_string(),
            account_sub.to_string(),
            account_email.to_string(),
        ));
    }
    if path.exists() {
        if let Ok(raw) = fs::read(&path) {
            if let Ok(parsed) = serde_json::from_slice::<BackupManifestV3>(&raw) {
                if parsed.version == MANIFEST_V3_SCHEMA_VERSION {
                    return Ok(parsed);
                }
            }
        }
    }
    let bak = backup_path_for(&path);
    if bak.exists() {
        if let Ok(raw) = fs::read(&bak) {
            if let Ok(parsed) = serde_json::from_slice::<BackupManifestV3>(&raw) {
                if parsed.version == MANIFEST_V3_SCHEMA_VERSION {
                    return Ok(parsed);
                }
            }
        }
    }
    Err(format!(
        "El manifiesto '{}' y su respaldo están corruptos o tienen versión incompatible",
        path.display()
    ))
}

pub fn save_manifest_v3(ws_dir: &Path, manifest: &BackupManifestV3) -> Result<(), String> {
    let path = manifest_v3_path(ws_dir);
    let bytes = serde_json::to_vec_pretty(manifest)
        .map_err(|e| format!("Error serializando manifiesto v3: {e}"))?;
    write_with_durable_backup(&path, &bytes, |raw| {
        serde_json::from_slice::<BackupManifestV3>(raw)
            .is_ok_and(|m| m.version == MANIFEST_V3_SCHEMA_VERSION)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gdrive::types::FileManifestEntry;
    use tempfile::TempDir;

    #[test]
    fn test_manifest_v3_durable_roundtrip_and_backup_recovery() {
        let dir = TempDir::new().unwrap();
        let mut m = BackupManifestV3::new("dev_1".into(), "sub_1".into(), "a@b.com".into());
        m.drive_root_folder_id = "root_drive".into();
        m.files.insert(
            "note_1".into(),
            FileManifestEntry {
                lyra_id: "note_1".into(),
                drive_id: "d_1".into(),
                parent_drive_id: "root_drive".into(),
                rel_path: "nota.md".into(),
                synced_sha256: "sha".into(),
                synced_md5: "md5".into(),
                synced_local_size: 4,
                synced_local_mtime: 100,
                synced_remote_mtime: "2026-12-09T00:00:00Z".into(),
                sync_state: Default::default(),
            },
        );
        save_manifest_v3(dir.path(), &m).unwrap();

        // Segunda escritura crea .bak del anterior
        let mut m2 = m.clone();
        m2.last_backup_timestamp = 999;
        save_manifest_v3(dir.path(), &m2).unwrap();

        // Corromper principal -> debe recuperar desde .bak
        fs::write(manifest_v3_path(dir.path()), b"{corrupt").unwrap();
        let recovered = load_manifest_v3(dir.path(), "dev_1", "sub_1", "a@b.com").unwrap();
        assert_eq!(recovered.drive_root_folder_id, "root_drive");
        assert!(recovered.files.contains_key("note_1"));
    }

    #[test]
    fn test_ops_journal_wal_persists_preallocated_ids_and_commit_record() {
        let dir = TempDir::new().unwrap();
        let mut j = OpsJournal {
            version: OPS_JOURNAL_VERSION,
            cycle_id: "cycle_42".into(),
            pending_ops: vec![
                JournalOp {
                    op_id: "op_1".into(),
                    lyra_id: "n_1".into(),
                    action: JournalAction::ReplaceRemoteFile(ReplaceRemoteFileOp {
                        op_id: "op_1".into(),
                        lyra_id: "n_1".into(),
                        old_drive_id: "d1".into(),
                        parent_drive_id: "root".into(),
                        rel_path: "a.md".into(),
                        expected_base_md5: "m0".into(),
                        expected_revision_id: Some("r0".into()),
                        new_sha256: "s1".into(),
                        new_md5: "m1".into(),
                        phase: ReplacePhase::UploadingNew {
                            target_drive_id: "pre_d2".into(),
                        },
                    }),
                    started_at: 1000,
                },
                JournalOp {
                    op_id: "op_2".into(),
                    lyra_id: "n_2".into(),
                    action: JournalAction::LocalTombstoneApply(LocalTombstoneApplyOp {
                        event_id: "ev_1".into(),
                        lyra_id: "n_2".into(),
                        target_drive_id: "d_old".into(),
                        kind: DeletionKind::File,
                        rel_path: "b.md".into(),
                        expected_local_sha256: "sha_b".into(),
                        phase: LocalApplyPhase::FilesystemEffectConfirmed {
                            commit: LocalTombstoneCommitRecord {
                                event_id: "ev_1".into(),
                                lyra_id: "n_2".into(),
                                kind: DeletionKind::File,
                                rel_path_hint: "b.md".into(),
                                notification_id: "tombstone:ev_1".into(),
                                created_at: 2000,
                            },
                        },
                    }),
                    started_at: 2000,
                },
            ],
        };
        save_ops_journal(dir.path(), &j).unwrap();
        let loaded = load_ops_journal(dir.path()).unwrap();
        assert_eq!(loaded, j);

        j.pending_ops.clear();
        clear_ops_journal_if_empty(dir.path(), &j).unwrap();
        let empty = load_ops_journal(dir.path()).unwrap();
        assert!(empty.pending_ops.is_empty());
    }
}
