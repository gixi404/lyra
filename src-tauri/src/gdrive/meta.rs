#![allow(dead_code)]

use super::types::CURRENT_PROTOCOL_VERSION;
use crate::workspace::write_file_atomic_durable;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

pub const BACKUP_META_FILE_NAME: &str = ".lyra_backup_meta.json";
pub const SUPPORTED_META_SCHEMA_VERSION: u32 = 1;
pub const META_LYRA_ID: &str = "meta-v1";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArchivedMetaEntry {
    pub archived: bool,
    pub updated_at: i64,
    #[serde(default)]
    pub path_hint: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct FolderStyleEntry {
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub text_color: Option<String>,
    #[serde(default)]
    pub icon_color: Option<String>,
    #[serde(default)]
    pub divider_color: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub visible_name: Option<String>,
    pub updated_at: i64,
    #[serde(default)]
    pub path_hint: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VisibleNameEntry {
    pub visible_name: String,
    pub updated_at: i64,
    #[serde(default)]
    pub path_hint: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct ExplorerOrderMeta {
    #[serde(default)]
    pub folder_order: Vec<String>,
    #[serde(default)]
    pub file_order_by_folder: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackupMetaV1 {
    #[serde(default = "default_meta_info")]
    pub _info: String,
    pub schema_version: u32,
    #[serde(default = "default_min_reader_version")]
    pub min_reader_version: u32,
    #[serde(default = "default_protocol_version")]
    pub protocol_version: u32,
    #[serde(default = "default_protocol_version")]
    pub min_reader_protocol: u32,
    #[serde(default = "default_protocol_version")]
    pub min_writer_protocol: u32,
    #[serde(default)]
    pub lyra_version: String,
    pub updated_at: i64,
    #[serde(default)]
    pub archived_folders: BTreeMap<String, ArchivedMetaEntry>,
    #[serde(default)]
    pub archived_notes: BTreeMap<String, ArchivedMetaEntry>,
    #[serde(default)]
    pub folder_styles: BTreeMap<String, FolderStyleEntry>,
    #[serde(default)]
    pub note_visible_names: BTreeMap<String, VisibleNameEntry>,
    #[serde(default)]
    pub explorer_order: ExplorerOrderMeta,
}

fn default_meta_info() -> String {
    "Metadatos internos de copia de seguridad de Lyra. No editar manualmente.".to_string()
}

fn default_min_reader_version() -> u32 {
    SUPPORTED_META_SCHEMA_VERSION
}

fn default_protocol_version() -> u32 {
    CURRENT_PROTOCOL_VERSION
}

impl Default for BackupMetaV1 {
    fn default() -> Self {
        Self {
            _info: default_meta_info(),
            schema_version: SUPPORTED_META_SCHEMA_VERSION,
            min_reader_version: SUPPORTED_META_SCHEMA_VERSION,
            protocol_version: CURRENT_PROTOCOL_VERSION,
            min_reader_protocol: CURRENT_PROTOCOL_VERSION,
            min_writer_protocol: CURRENT_PROTOCOL_VERSION,
            lyra_version: env!("CARGO_PKG_VERSION").to_string(),
            updated_at: 0,
            archived_folders: BTreeMap::new(),
            archived_notes: BTreeMap::new(),
            folder_styles: BTreeMap::new(),
            note_visible_names: BTreeMap::new(),
            explorer_order: ExplorerOrderMeta::default(),
        }
    }
}

#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MetaParseOutcome {
    Supported(BackupMetaV1),
    UnsupportedFuture {
        schema_version: u32,
        min_reader_version: u32,
        min_reader_protocol: u32,
    },
}

#[derive(Deserialize)]
struct MetaHeaderPeek {
    schema_version: u32,
    #[serde(default = "default_min_reader_version")]
    min_reader_version: u32,
    #[serde(default = "default_protocol_version")]
    min_reader_protocol: u32,
}

/// Parsea metadatos remotos verificando `min_reader_version` y `min_reader_protocol`.
/// Si una versión futura no es legible por este cliente, devuelve `UnsupportedFuture`
/// para prohibir su sobrescritura.
pub fn parse_remote_meta(raw: &[u8]) -> Result<MetaParseOutcome, String> {
    let peek: MetaHeaderPeek = serde_json::from_slice(raw)
        .map_err(|e| format!("Metadatos remotos inválidos o corruptos: {e}"))?;
    if peek.min_reader_version > SUPPORTED_META_SCHEMA_VERSION
        || peek.min_reader_protocol > CURRENT_PROTOCOL_VERSION
    {
        return Ok(MetaParseOutcome::UnsupportedFuture {
            schema_version: peek.schema_version,
            min_reader_version: peek.min_reader_version,
            min_reader_protocol: peek.min_reader_protocol,
        });
    }
    let meta: BackupMetaV1 = serde_json::from_slice(raw)
        .map_err(|e| format!("No se pudo decodificar BackupMetaV1: {e}"))?;
    Ok(MetaParseOutcome::Supported(meta))
}

/// Guarda una copia `.lyra_backup_meta.v<N>.bak.json` de forma durable antes de cualquier migración.
pub fn backup_meta_before_migration(ws_dir: &Path, version: u32, raw: &[u8]) -> Result<(), String> {
    let bak_path = ws_dir.join(format!(".lyra_backup_meta.v{version}.bak.json"));
    write_file_atomic_durable(&bak_path, raw)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MetaReconcileResult {
    pub merged: BackupMetaV1,
    pub archive_conflicts: Vec<String>,
    pub local_changed: bool,
    pub remote_needs_upload: bool,
}

fn reconcile_archived_map(
    base: Option<&BTreeMap<String, ArchivedMetaEntry>>,
    local: &BTreeMap<String, ArchivedMetaEntry>,
    remote: &BTreeMap<String, ArchivedMetaEntry>,
    live_ids: &BTreeSet<String>,
    conflicts_out: &mut Vec<String>,
) -> BTreeMap<String, ArchivedMetaEntry> {
    let mut keys = BTreeSet::new();
    keys.extend(local.keys().cloned());
    keys.extend(remote.keys().cloned());

    let mut out = BTreeMap::new();
    for id in keys {
        if !live_ids.contains(&id) {
            continue;
        }
        let b = base.and_then(|m| m.get(&id));
        let l = local.get(&id);
        let r = remote.get(&id);

        let chosen = match (b, l, r) {
            (_, Some(lv), None) => {
                let b_arch = b.map(|e| e.archived).unwrap_or(false);
                if b.is_some() && lv.archived == b_arch {
                    None
                } else {
                    Some(lv.clone())
                }
            }
            (_, None, Some(rv)) => {
                let b_arch = b.map(|e| e.archived).unwrap_or(false);
                if b.is_some() && rv.archived == b_arch {
                    None
                } else {
                    Some(rv.clone())
                }
            }
            (_, Some(lv), Some(rv)) => {
                if lv.archived == rv.archived {
                    if lv.updated_at >= rv.updated_at {
                        Some(lv.clone())
                    } else {
                        Some(rv.clone())
                    }
                } else {
                    let b_arch = b.map(|e| e.archived);
                    let l_changed = b_arch != Some(lv.archived);
                    let r_changed = b_arch != Some(rv.archived);
                    match (l_changed, r_changed) {
                        (true, false) => Some(lv.clone()),
                        (false, true) => Some(rv.clone()),
                        _ => {
                            // Ambos cambiaron a valores opuestos -> archivado gana siempre
                            conflicts_out.push(id.clone());
                            if lv.archived {
                                Some(lv.clone())
                            } else {
                                Some(rv.clone())
                            }
                        }
                    }
                }
            }
            (_, None, None) => None,
        };

        if let Some(entry) = chosen {
            out.insert(id, entry);
        }
    }
    out
}

fn reconcile_lww_map<V: Clone + PartialEq>(
    base: Option<&BTreeMap<String, V>>,
    local: &BTreeMap<String, V>,
    remote: &BTreeMap<String, V>,
    live_ids: &BTreeSet<String>,
    updated_at_of: impl Fn(&V) -> i64,
) -> BTreeMap<String, V> {
    let mut keys = BTreeSet::new();
    keys.extend(local.keys().cloned());
    keys.extend(remote.keys().cloned());

    let mut out = BTreeMap::new();
    for id in keys {
        if !live_ids.contains(&id) {
            continue;
        }
        let b = base.and_then(|m| m.get(&id));
        let l = local.get(&id);
        let r = remote.get(&id);

        let chosen = match (b, l, r) {
            (_, Some(lv), None) => {
                if b == Some(lv) {
                    None
                } else {
                    Some(lv.clone())
                }
            }
            (_, None, Some(rv)) => {
                if b == Some(rv) {
                    None
                } else {
                    Some(rv.clone())
                }
            }
            (_, Some(lv), Some(rv)) => {
                if lv == rv {
                    Some(lv.clone())
                } else {
                    let l_changed = b != Some(lv);
                    let r_changed = b != Some(rv);
                    match (l_changed, r_changed) {
                        (true, false) => Some(lv.clone()),
                        (false, true) => Some(rv.clone()),
                        _ => {
                            if updated_at_of(lv) >= updated_at_of(rv) {
                                Some(lv.clone())
                            } else {
                                Some(rv.clone())
                            }
                        }
                    }
                }
            }
            (_, None, None) => None,
        };

        if let Some(entry) = chosen {
            out.insert(id, entry);
        }
    }
    out
}

fn reconcile_order_list(
    base: Option<&Vec<String>>,
    local: &[String],
    remote: &[String],
    allowed_ids: &BTreeSet<String>,
) -> Vec<String> {
    let l_changed = base.map(|b| b.as_slice() != local).unwrap_or(!local.is_empty());
    let r_changed = base.map(|b| b.as_slice() != remote).unwrap_or(!remote.is_empty());

    let raw = if l_changed && !r_changed {
        local.to_vec()
    } else if !l_changed && r_changed {
        remote.to_vec()
    } else if local == remote {
        local.to_vec()
    } else {
        // Ambos cambiaron: conservar lista local y añadir al final IDs nuevos de Drive
        let mut combined = local.to_vec();
        let existing: BTreeSet<&str> = local.iter().map(String::as_str).collect();
        for id in remote {
            if !existing.contains(id.as_str()) {
                combined.push(id.clone());
            }
        }
        combined
    };

    let mut seen = BTreeSet::new();
    raw.into_iter()
        .filter(|id| allowed_ids.contains(id) && seen.insert(id.clone()))
        .collect()
}

/// Reconciliación 3-way con políticas individuales por campo:
/// - `archived_*`: archivado gana ante conflicto opuesto.
/// - `folder_styles` / `note_visible_names`: por ID; ante cambio simultáneo gana `updated_at` mayor (empate local).
/// - `explorer_order`: unidad atómica por lista sin mezcla intercalada.
pub fn reconcile_backup_meta(
    base: Option<&BackupMetaV1>,
    local: &BackupMetaV1,
    remote: &BackupMetaV1,
    live_folder_ids: &BTreeSet<String>,
    live_note_ids: &BTreeSet<String>,
    now_ms: i64,
) -> MetaReconcileResult {
    let mut archive_conflicts = Vec::new();

    let archived_folders = reconcile_archived_map(
        base.map(|b| &b.archived_folders),
        &local.archived_folders,
        &remote.archived_folders,
        live_folder_ids,
        &mut archive_conflicts,
    );
    let archived_notes = reconcile_archived_map(
        base.map(|b| &b.archived_notes),
        &local.archived_notes,
        &remote.archived_notes,
        live_note_ids,
        &mut archive_conflicts,
    );

    let folder_styles = reconcile_lww_map(
        base.map(|b| &b.folder_styles),
        &local.folder_styles,
        &remote.folder_styles,
        live_folder_ids,
        |s| s.updated_at,
    );
    let note_visible_names = reconcile_lww_map(
        base.map(|b| &b.note_visible_names),
        &local.note_visible_names,
        &remote.note_visible_names,
        live_note_ids,
        |n| n.updated_at,
    );

    let mut allowed_folders = live_folder_ids.clone();
    allowed_folders.insert("__lyra__".to_string());
    let folder_order = reconcile_order_list(
        base.map(|b| &b.explorer_order.folder_order),
        &local.explorer_order.folder_order,
        &remote.explorer_order.folder_order,
        &allowed_folders,
    );

    let mut order_buckets = BTreeSet::new();
    order_buckets.extend(local.explorer_order.file_order_by_folder.keys().cloned());
    order_buckets.extend(remote.explorer_order.file_order_by_folder.keys().cloned());
    let mut file_order_by_folder = BTreeMap::new();
    for bucket in order_buckets {
        if bucket != "__root__" && !live_folder_ids.contains(&bucket) {
            continue;
        }
        let b_list = base.and_then(|b| b.explorer_order.file_order_by_folder.get(&bucket));
        let l_list = local
            .explorer_order
            .file_order_by_folder
            .get(&bucket)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let r_list = remote
            .explorer_order
            .file_order_by_folder
            .get(&bucket)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let merged_list = reconcile_order_list(b_list, l_list, r_list, live_note_ids);
        if !merged_list.is_empty() {
            file_order_by_folder.insert(bucket, merged_list);
        }
    }

    let merged = BackupMetaV1 {
        _info: default_meta_info(),
        schema_version: SUPPORTED_META_SCHEMA_VERSION,
        min_reader_version: SUPPORTED_META_SCHEMA_VERSION,
        protocol_version: CURRENT_PROTOCOL_VERSION,
        min_reader_protocol: CURRENT_PROTOCOL_VERSION,
        min_writer_protocol: CURRENT_PROTOCOL_VERSION,
        lyra_version: env!("CARGO_PKG_VERSION").to_string(),
        updated_at: now_ms,
        archived_folders,
        archived_notes,
        folder_styles,
        note_visible_names,
        explorer_order: ExplorerOrderMeta {
            folder_order,
            file_order_by_folder,
            updated_at: now_ms,
        },
    };

    let same_as_local = merged.archived_folders == local.archived_folders
        && merged.archived_notes == local.archived_notes
        && merged.folder_styles == local.folder_styles
        && merged.note_visible_names == local.note_visible_names
        && merged.explorer_order.folder_order == local.explorer_order.folder_order
        && merged.explorer_order.file_order_by_folder
            == local.explorer_order.file_order_by_folder;

    let same_as_remote = merged.archived_folders == remote.archived_folders
        && merged.archived_notes == remote.archived_notes
        && merged.folder_styles == remote.folder_styles
        && merged.note_visible_names == remote.note_visible_names
        && merged.explorer_order.folder_order == remote.explorer_order.folder_order
        && merged.explorer_order.file_order_by_folder
            == remote.explorer_order.file_order_by_folder;

    MetaReconcileResult {
        merged,
        archive_conflicts,
        local_changed: !same_as_local,
        remote_needs_upload: !same_as_remote,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn test_parse_remote_meta_rejects_future_min_reader_without_overwrite() {
        let future_json = br#"{
            "schema_version": 2,
            "min_reader_version": 2,
            "protocol_version": 4,
            "min_reader_protocol": 4,
            "updated_at": 1000
        }"#;
        let outcome = parse_remote_meta(future_json).unwrap();
        assert_eq!(
            outcome,
            MetaParseOutcome::UnsupportedFuture {
                schema_version: 2,
                min_reader_version: 2,
                min_reader_protocol: 4,
            }
        );
    }

    #[test]
    fn test_backup_meta_before_migration_creates_durable_bak() {
        let dir = TempDir::new().unwrap();
        backup_meta_before_migration(dir.path(), 1, br#"{"schema_version":1}"#).unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join(".lyra_backup_meta.v1.bak.json")).unwrap(),
            r#"{"schema_version":1}"#
        );
    }

    #[test]
    fn test_reconcile_meta_policies_per_field() {
        let live_folders: BTreeSet<String> = ["f1", "f2", "f3"].into_iter().map(String::from).collect();
        let live_notes: BTreeSet<String> = ["n1", "n2"].into_iter().map(String::from).collect();

        let mut base = BackupMetaV1::default();
        base.archived_folders.insert(
            "f1".into(),
            ArchivedMetaEntry { archived: false, updated_at: 100, path_hint: "F1".into() },
        );
        base.folder_styles.insert(
            "f1".into(),
            FolderStyleEntry { color: Some("#111".into()), updated_at: 100, ..Default::default() },
        );
        base.explorer_order.folder_order = vec!["f1".into(), "f2".into()];

        let mut local = base.clone();
        // Local desarchiva? No, local archiva f1; remoto lo deja en false -> archivado gana si ambos cambian,
        // aquí simulamos ambos cambiando f2: local=false(200), remote=true(150) -> true gana.
        local.archived_folders.insert(
            "f2".into(),
            ArchivedMetaEntry { archived: false, updated_at: 200, path_hint: "F2".into() },
        );
        local.folder_styles.insert(
            "f1".into(),
            FolderStyleEntry { color: Some("#222".into()), updated_at: 150, ..Default::default() },
        );
        local.explorer_order.folder_order = vec!["f2".into(), "f1".into()];

        let mut remote = base.clone();
        remote.archived_folders.insert(
            "f2".into(),
            ArchivedMetaEntry { archived: true, updated_at: 150, path_hint: "F2".into() },
        );
        remote.folder_styles.insert(
            "f1".into(),
            FolderStyleEntry { color: Some("#333".into()), updated_at: 250, ..Default::default() },
        );
        remote.explorer_order.folder_order = vec!["f1".into(), "f3".into(), "f2".into()];

        let res = reconcile_backup_meta(Some(&base), &local, &remote, &live_folders, &live_notes, 500);
        // Archivo opuesto en f2 -> archived=true gana
        assert!(res.merged.archived_folders["f2"].archived);
        assert_eq!(res.archive_conflicts, vec!["f2".to_string()]);
        // Estilo en f1 -> updated_at 250 (#333) gana sobre 150 (#222)
        assert_eq!(res.merged.folder_styles["f1"].color.as_deref(), Some("#333"));
        // Orden de carpetas -> conserva orden local [f2, f1] y añade f3 nuevo de Drive al final
        assert_eq!(res.merged.explorer_order.folder_order, vec!["f2", "f1", "f3"]);
    }
}
