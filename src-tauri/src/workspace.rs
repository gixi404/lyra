#![allow(dead_code)]
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::Manager;

pub const WORKSPACES_DIR_NAME: &str = "workspaces";
pub const WORKSPACES_REGISTRY_FILE: &str = ".workspaces.json";
pub const WORKSPACE_META_FILE: &str = ".workspace_meta.json";
pub const MIGRATION_JOURNAL_FILE: &str = ".migration_journal.json";
pub const GLOBAL_PREFERENCES_FILE: &str = ".global_preferences.json";
pub const WORKSPACE_PREFERENCES_FILE: &str = ".preferences.json";
pub const WORKSPACES_REGISTRY_VERSION: u32 = 1;
pub const WORKSPACE_META_VERSION: u32 = 1;
pub const MIGRATION_JOURNAL_VERSION: u32 = 1;

pub const GLOBAL_PREFERENCE_KEYS: &[&str] = &[
    "theme",
    "font",
    "font-size",
    "align-text",
    "spacing",
    "word-count",
    "last-modified",
    "paragraph-focus",
    "scroll-speed",
    "show-file-extension",
    "caret-particles",
    "language",
    "lyra_theme_migrated_v2",
];

pub const WORKSPACE_PREFERENCE_KEYS: &[&str] = &[
    "sortOption",
    "paper",
    "folderOrder",
    "fileOrder",
    "noteSortNames",
    "folderExpanded",
    "folderColors",
    "folderTextColors",
    "folderIconColors",
    "folderDividerColors",
    "folderIcons",
    "noteVisibleNames",
    "folderVisibleNames",
    "metadataIdentityBindings",
    "metadataIdentityHistory",
    "lyra_initialized",
    "welcome_dismissed",
    "welcome_manually_restored",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceKind {
    Local,
    GoogleDrive,
    LegacyPreserved,
    LocalUnclassified,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceHealth {
    #[default]
    Healthy,
    NeedsRepair,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceDescriptor {
    pub id: String,
    pub kind: WorkspaceKind,
    #[serde(default)]
    pub account_sub: Option<String>,
    #[serde(default)]
    pub account_email: Option<String>,
    #[serde(default)]
    pub health: WorkspaceHealth,
    pub created_at: i64,
    pub last_active_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspacesRegistry {
    pub version: u32,
    pub active_workspace_id: String,
    pub workspaces: BTreeMap<String, WorkspaceDescriptor>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceMeta {
    pub version: u32,
    pub id: String,
    pub kind: WorkspaceKind,
    #[serde(default)]
    pub account_sub: Option<String>,
    #[serde(default)]
    pub account_email: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrefsMigrationPhase {
    NotStarted,
    GlobalWritten,
    WorkspaceWritten,
    LegacyArchived,
    Completed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MigrationJournal {
    pub version: u32,
    pub target_workspace_id: String,
    pub target_kind: WorkspaceKind,
    pub entries: Vec<String>,
    #[serde(default)]
    pub moved_entries: Vec<String>,
    pub prefs_phase: PrefsMigrationPhase,
    pub started_at: i64,
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct WorkspacesInitResult {
    pub registry: WorkspacesRegistry,
    pub active_dir: PathBuf,
    pub active_rel: String,
    pub migrated_legacy: bool,
    pub warnings: Vec<String>,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Sincroniza el directorio padre tras un `rename` para garantizar durabilidad
/// de la nueva entrada de directorio ante un apagado inesperado.
pub fn fsync_parent_dir(target_path: &Path) -> Result<(), std::io::Error> {
    let Some(parent) = target_path.parent() else {
        return Ok(());
    };
    if parent.as_os_str().is_empty() {
        return Ok(());
    }
    #[cfg(unix)]
    {
        let dir = File::open(parent)?;
        dir.sync_all()?;
        Ok(())
    }
    #[cfg(windows)]
    {
        // En Windows, `FlushFileBuffers` sobre un handle de directorio estándar puede
        // devolver `ERROR_ACCESS_DENIED` (os error 5) cuando no se abre con
        // `FILE_FLAG_BACKUP_SEMANTICS`; en el resto de errores reales se falla cerrado.
        match File::open(parent) {
            Ok(dir) => match dir.sync_all() {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => Ok(()),
                Err(e) => Err(e),
            },
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => Ok(()),
            Err(e) => Err(e),
        }
    }
}

/// Escritura atómica durable en 5 pasos:
/// 1. Escribir archivo temporal en el mismo directorio.
/// 2. `fsync` (`sync_all`) sobre el archivo temporal.
/// 3. `rename` reemplazando el destino.
/// 4. `fsync` sobre el directorio padre.
/// 5. Limpiar temporales huérfanos solo tras confirmar los pasos 1–4.
pub fn write_file_atomic_durable(target_path: &Path, content: &[u8]) -> Result<(), String> {
    let parent = target_path
        .parent()
        .ok_or_else(|| format!("La ruta '{}' no tiene directorio padre", target_path.display()))?;
    if !parent.exists() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("No se pudo crear el directorio '{}': {e}", parent.display()))?;
    }
    let file_name = target_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| format!("Nombre de archivo inválido en '{}'", target_path.display()))?;

    let tmp_name = format!(".{file_name}.tmp.{:016x}", rand::random::<u64>());
    let tmp_path = parent.join(&tmp_name);

    let write_res = (|| -> Result<(), std::io::Error> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        file.write_all(content)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp_path, target_path)?;
        fsync_parent_dir(target_path)?;
        Ok(())
    })();

    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Error en escritura durable de '{}': {e}",
            target_path.display()
        ));
    }

    Ok(())
}

/// Persiste una copia de respaldo `.bak` de forma durable antes de reemplazar `target_path`.
pub fn write_with_durable_backup<F>(
    target_path: &Path,
    new_content: &[u8],
    validate_existing: F,
) -> Result<(), String>
where
    F: Fn(&[u8]) -> bool,
{
    if let Ok(existing) = fs::read(target_path) {
        if validate_existing(&existing) {
            let bak_path = backup_path_for(target_path);
            write_file_atomic_durable(&bak_path, &existing)?;
        }
    }
    write_file_atomic_durable(target_path, new_content)
}

pub fn backup_path_for(path: &Path) -> PathBuf {
    let fname = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    path.with_file_name(format!("{fname}.bak"))
}

pub fn is_valid_workspace_id(id: &str) -> bool {
    !id.is_empty()
        && !id.starts_with('.')
        && !id.contains('/')
        && !id.contains('\\')
        && id != ".."
        && id != "."
        && id.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn account_workspace_id_from_sub(sub: &str) -> String {
    let key = crate::gdrive::auth::derive_account_key(sub);
    format!("gdrive_{key}")
}

#[allow(dead_code)]
pub fn resolve_workspace_dir(base_lyra_dir: &Path, workspace_id: &str) -> Result<PathBuf, String> {
    if !is_valid_workspace_id(workspace_id) {
        return Err(format!("Identificador de workspace inválido: '{workspace_id}'"));
    }
    Ok(base_lyra_dir.join(WORKSPACES_DIR_NAME).join(workspace_id))
}

fn read_json_with_backup<T: for<'de> Deserialize<'de>>(path: &Path) -> Result<Option<T>, String> {
    if path.exists() {
        let raw = fs::read(path)
            .map_err(|e| format!("No se pudo leer '{}': {e}", path.display()))?;
        if let Ok(parsed) = serde_json::from_slice::<T>(&raw) {
            return Ok(Some(parsed));
        }
        let bak = backup_path_for(path);
        if bak.exists() {
            if let Ok(bak_raw) = fs::read(&bak) {
                if let Ok(parsed) = serde_json::from_slice::<T>(&bak_raw) {
                    return Ok(Some(parsed));
                }
            }
        }
        return Err(format!(
            "El archivo '{}' y su respaldo están corruptos o ilegibles",
            path.display()
        ));
    }
    let bak = backup_path_for(path);
    if bak.exists() {
        let bak_raw = fs::read(&bak)
            .map_err(|e| format!("No se pudo leer respaldo '{}': {e}", bak.display()))?;
        if let Ok(parsed) = serde_json::from_slice::<T>(&bak_raw) {
            return Ok(Some(parsed));
        }
        return Err(format!("El respaldo '{}' está corrupto", bak.display()));
    }
    Ok(None)
}

type JsonObjectBackup = Option<(Map<String, Value>, bool)>;

fn read_json_object_with_backup(path: &Path) -> Result<JsonObjectBackup, String> {
    if path.exists() {
        let raw = fs::read(path)
            .map_err(|e| format!("No se pudo leer '{}': {e}", path.display()))?;
        if let Ok(Value::Object(obj)) = serde_json::from_slice::<Value>(&raw) {
            return Ok(Some((obj, false)));
        }
        let bak = backup_path_for(path);
        if bak.exists() {
            if let Ok(bak_raw) = fs::read(&bak) {
                if let Ok(Value::Object(obj)) = serde_json::from_slice::<Value>(&bak_raw) {
                    return Ok(Some((obj, true)));
                }
            }
        }
        return Err(format!("JSON inválido o corrupto en '{}'", path.display()));
    }
    let bak = backup_path_for(path);
    if bak.exists() {
        let bak_raw = fs::read(&bak)
            .map_err(|e| format!("No se pudo leer respaldo '{}': {e}", bak.display()))?;
        if let Ok(Value::Object(obj)) = serde_json::from_slice::<Value>(&bak_raw) {
            return Ok(Some((obj, true)));
        }
        return Err(format!("JSON inválido o corrupto en '{}'", bak.display()));
    }
    Ok(None)
}

fn preserve_corrupt_file(path: &Path, warnings: &mut Vec<String>) {
    if !path.exists() {
        return;
    }
    let fname = path.file_name().and_then(|n| n.to_str()).unwrap_or("prefs");
    let corrupt_path = path.with_file_name(format!("{fname}.corrupt.{}", now_ms()));
    if let Ok(bytes) = fs::read(path) {
        if write_file_atomic_durable(&corrupt_path, &bytes).is_ok() {
            warnings.push(format!(
                "Se preservó el archivo corrupto en '{}'",
                corrupt_path.display()
            ));
        }
    }
}

fn extract_keys(source: &Map<String, Value>, keys: &[&str]) -> Map<String, Value> {
    let mut out = Map::new();
    out.insert("schema_version".to_string(), Value::from(1));
    for key in keys {
        if let Some(val) = source.get(*key) {
            out.insert((*key).to_string(), val.clone());
        }
    }
    if let Some(updated) = source.get("updatedAt") {
        out.insert("updatedAt".to_string(), updated.clone());
    } else {
        out.insert("updatedAt".to_string(), Value::from(now_ms()));
    }
    out
}

fn is_valid_json_object(bytes: &[u8]) -> bool {
    matches!(serde_json::from_slice::<Value>(bytes), Ok(Value::Object(_)))
}

fn is_registry_valid(bytes: &[u8]) -> bool {
    serde_json::from_slice::<WorkspacesRegistry>(bytes)
        .is_ok_and(|r| r.version == WORKSPACES_REGISTRY_VERSION)
}

fn ensure_safe_real_dir(dir: &Path) -> Result<(), String> {
    if !dir.exists() {
        fs::create_dir_all(dir)
            .map_err(|e| format!("No se pudo crear directorio '{}': {e}", dir.display()))?;
        fsync_parent_dir(dir)
            .map_err(|e| format!("No se pudo sincronizar padre de '{}': {e}", dir.display()))?;
    }
    let meta = fs::symlink_metadata(dir)
        .map_err(|e| format!("No se pudo inspeccionar '{}': {e}", dir.display()))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(format!("'{}' debe ser un directorio real, no un enlace simbólico", dir.display()));
    }
    Ok(())
}

fn is_root_control_entry(name: &str) -> bool {
    name == WORKSPACES_DIR_NAME
        || name == WORKSPACES_REGISTRY_FILE
        || name == format!("{WORKSPACES_REGISTRY_FILE}.bak")
        || name == MIGRATION_JOURNAL_FILE
        || name == format!("{MIGRATION_JOURNAL_FILE}.bak")
        || name == GLOBAL_PREFERENCES_FILE
        || name == format!("{GLOBAL_PREFERENCES_FILE}.bak")
        || name.starts_with(&format!("{GLOBAL_PREFERENCES_FILE}.corrupt."))
        || name == ".preferences.legacy.bak.json"
        || name.starts_with(".preferences.json.corrupt.")
        || name.starts_with(".gdrive_manifest_")
        || name == "editor_debug.log"
}

fn is_migratable_legacy_entry(name: &str) -> bool {
    if is_root_control_entry(name) || name.contains(".tmp.") || name.starts_with(".tmp_save_") {
        return false;
    }
    if !name.starts_with('.') {
        return true;
    }
    matches!(
        name,
        ".preferences.json"
            | ".preferences.json.bak"
            | ".lyra_folder_state.json"
            | ".lyra_folder_state.json.bak"
            | ".lyra_local_identity"
            | ".lyra_archive_state.json"
            | ".lyra_archive_state.json.bak"
            | ".lyra_provenance.json"
            | ".lyra_provenance.json.bak"
    )
}

fn directory_has_user_content(dir: &Path) -> Result<bool, String> {
    if !dir.exists() {
        return Ok(false);
    }
    for entry in fs::read_dir(dir)
        .map_err(|e| format!("No se pudo inspeccionar '{}': {e}", dir.display()))?
    {
        let entry = entry.map_err(|e| format!("Error leyendo entrada en '{}': {e}", dir.display()))?;
        let name = entry.file_name().to_string_lossy().to_string();
        if name == WORKSPACE_META_FILE || name == format!("{WORKSPACE_META_FILE}.bak") {
            continue;
        }
        return Ok(true);
    }
    Ok(false)
}

/// Pre-vuelo completo de entradas legacy en raíz: rechaza symlinks y errores de acceso
/// sin seguir symlinks ni mutar nada en disco.
fn preflight_legacy_entries(base_lyra_dir: &Path) -> Result<Vec<String>, String> {
    let mut entries = Vec::new();
    for entry in fs::read_dir(base_lyra_dir)
        .map_err(|e| format!("No se pudo leer '{}' en pre-vuelo: {e}", base_lyra_dir.display()))?
    {
        let entry = entry.map_err(|e| format!("Entrada inaccesible en raíz de Lyra: {e}"))?;
        let fname = entry
            .file_name()
            .into_string()
            .map_err(|_| "Una entrada en la carpeta raíz de Lyra tiene nombre no UTF-8".to_string())?;
        if !is_migratable_legacy_entry(&fname) {
            continue;
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)
            .map_err(|e| format!("No se pudo inspeccionar '{}': {e}", path.display()))?;
        if meta.file_type().is_symlink() {
            return Err(format!(
                "Se encontró un enlace simbólico '{}' en la raíz de Lyra; migración abortada por seguridad",
                path.display()
            ));
        }
        if meta.is_dir() {
            let mut stack = vec![path];
            while let Some(cur) = stack.pop() {
                for sub in fs::read_dir(&cur)
                    .map_err(|e| format!("No se pudo inspeccionar '{}': {e}", cur.display()))?
                {
                    let sub = sub.map_err(|e| format!("Entrada inaccesible en '{}': {e}", cur.display()))?;
                    let sub_path = sub.path();
                    let sub_meta = fs::symlink_metadata(&sub_path)
                        .map_err(|e| format!("No se pudo inspeccionar '{}': {e}", sub_path.display()))?;
                    if sub_meta.file_type().is_symlink() {
                        return Err(format!(
                            "Se encontró un enlace simbólico '{}' durante el pre-vuelo; migración abortada",
                            sub_path.display()
                        ));
                    }
                    if sub_meta.is_dir() {
                        stack.push(sub_path);
                    }
                }
            }
        }
        entries.push(fname);
    }
    entries.sort();
    Ok(entries)
}

#[derive(Deserialize)]
struct ManifestPeek {
    #[serde(default)]
    account_sub: Option<String>,
    #[serde(default)]
    account_email: Option<String>,
}

fn classify_existing_workspace(id: &str, dir: &Path) -> WorkspaceDescriptor {
    let now = now_ms();
    let meta_path = dir.join(WORKSPACE_META_FILE);
    match read_json_with_backup::<WorkspaceMeta>(&meta_path) {
        Ok(Some(meta)) if meta.version == WORKSPACE_META_VERSION && meta.id == id => {
            return WorkspaceDescriptor {
                id: id.to_string(),
                kind: meta.kind,
                account_sub: meta.account_sub,
                account_email: meta.account_email,
                health: WorkspaceHealth::Healthy,
                created_at: meta.created_at,
                last_active_at: now,
            };
        }
        Ok(Some(_)) | Err(_) => {
            return WorkspaceDescriptor {
                id: id.to_string(),
                kind: WorkspaceKind::LocalUnclassified,
                account_sub: None,
                account_email: None,
                health: WorkspaceHealth::NeedsRepair,
                created_at: now,
                last_active_at: now,
            };
        }
        Ok(None) => {}
    }

    let manifest_path = dir.join(".gdrive_manifest.json");
    match read_json_with_backup::<ManifestPeek>(&manifest_path) {
        Ok(Some(peek)) if peek.account_sub.as_deref().is_some_and(|s| !s.trim().is_empty()) => {
            return WorkspaceDescriptor {
                id: id.to_string(),
                kind: WorkspaceKind::GoogleDrive,
                account_sub: peek.account_sub,
                account_email: peek.account_email,
                health: WorkspaceHealth::Healthy,
                created_at: now,
                last_active_at: now,
            };
        }
        Err(_) => {
            return WorkspaceDescriptor {
                id: id.to_string(),
                kind: WorkspaceKind::LocalUnclassified,
                account_sub: None,
                account_email: None,
                health: WorkspaceHealth::NeedsRepair,
                created_at: now,
                last_active_at: now,
            };
        }
        _ => {}
    }

    let kind = if id == "local" {
        WorkspaceKind::Local
    } else {
        WorkspaceKind::LocalUnclassified
    };
    WorkspaceDescriptor {
        id: id.to_string(),
        kind,
        account_sub: None,
        account_email: None,
        health: WorkspaceHealth::Healthy,
        created_at: now,
        last_active_at: now,
    }
}

fn migrate_preferences_with_journal(
    base_lyra_dir: &Path,
    target_ws_dir: &Path,
    journal: &mut MigrationJournal,
    journal_path: &Path,
    warnings: &mut Vec<String>,
) -> Result<(), String> {
    let root_prefs = base_lyra_dir.join(WORKSPACE_PREFERENCES_FILE);
    let global_prefs = base_lyra_dir.join(GLOBAL_PREFERENCES_FILE);
    let target_prefs = target_ws_dir.join(WORKSPACE_PREFERENCES_FILE);
    let legacy_archive = base_lyra_dir.join(".preferences.legacy.bak.json");

    if !root_prefs.exists() && !backup_path_for(&root_prefs).exists() {
        // Sin preferencias legacy en raíz: si no hay .global_preferences.json pero
        // workspaces/local/.preferences.json tiene claves globales heredadas, extraerlas sin tocar local.
        if !global_prefs.exists() && !backup_path_for(&global_prefs).exists() && target_prefs.exists() {
            if let Ok(Some((obj, _))) = read_json_object_with_backup(&target_prefs) {
                let global_map = extract_keys(&obj, GLOBAL_PREFERENCE_KEYS);
                let bytes = serde_json::to_vec_pretty(&Value::Object(global_map))
                    .map_err(|e| e.to_string())?;
                write_with_durable_backup(&global_prefs, &bytes, is_valid_json_object)?;
            }
        }
        journal.prefs_phase = PrefsMigrationPhase::Completed;
        return Ok(());
    }

    let legacy_obj = match read_json_object_with_backup(&root_prefs) {
        Ok(Some((obj, _))) => Some(obj),
        Ok(None) => None,
        Err(e) => {
            warnings.push(format!("Preferencias legacy corruptas: {e}"));
            preserve_corrupt_file(&root_prefs, warnings);
            None
        }
    };

    if journal.prefs_phase == PrefsMigrationPhase::NotStarted {
        // Precedencia: si .global_preferences.json ya existe válido (o recuperable), prevalece al 100%.
        let global_already_valid = matches!(
            read_json_object_with_backup(&global_prefs),
            Ok(Some(_))
        );
        if !global_already_valid {
            if global_prefs.exists() {
                preserve_corrupt_file(&global_prefs, warnings);
            }
            if let Some(ref obj) = legacy_obj {
                let global_map = extract_keys(obj, GLOBAL_PREFERENCE_KEYS);
                let bytes = serde_json::to_vec_pretty(&Value::Object(global_map))
                    .map_err(|e| e.to_string())?;
                write_with_durable_backup(&global_prefs, &bytes, is_valid_json_object)?;
            }
        }
        journal.prefs_phase = PrefsMigrationPhase::GlobalWritten;
        let j_bytes = serde_json::to_vec_pretty(journal).map_err(|e| e.to_string())?;
        write_file_atomic_durable(journal_path, &j_bytes)?;
    }

    if journal.prefs_phase == PrefsMigrationPhase::GlobalWritten {
        // Verificar también si global se corrompió tras crash antes de avanzar
        if read_json_object_with_backup(&global_prefs).is_err() {
            preserve_corrupt_file(&global_prefs, warnings);
            if let Some(ref obj) = legacy_obj {
                let global_map = extract_keys(obj, GLOBAL_PREFERENCE_KEYS);
                let bytes = serde_json::to_vec_pretty(&Value::Object(global_map))
                    .map_err(|e| e.to_string())?;
                write_with_durable_backup(&global_prefs, &bytes, is_valid_json_object)?;
            }
        }

        let target_already_valid = matches!(
            read_json_object_with_backup(&target_prefs),
            Ok(Some(_))
        );
        if !target_already_valid {
            if target_prefs.exists() {
                preserve_corrupt_file(&target_prefs, warnings);
            }
            if let Some(ref obj) = legacy_obj {
                let ws_map = extract_keys(obj, WORKSPACE_PREFERENCE_KEYS);
                let bytes = serde_json::to_vec_pretty(&Value::Object(ws_map))
                    .map_err(|e| e.to_string())?;
                write_with_durable_backup(&target_prefs, &bytes, is_valid_json_object)?;
            }
        }
        journal.prefs_phase = PrefsMigrationPhase::WorkspaceWritten;
        let j_bytes = serde_json::to_vec_pretty(journal).map_err(|e| e.to_string())?;
        write_file_atomic_durable(journal_path, &j_bytes)?;
    }

    if journal.prefs_phase == PrefsMigrationPhase::WorkspaceWritten {
        // Asegurar integridad de ambos destinos antes de archivar el raíz
        if let Some(ref obj) = legacy_obj {
            if read_json_object_with_backup(&target_prefs).is_err() {
                preserve_corrupt_file(&target_prefs, warnings);
                let ws_map = extract_keys(obj, WORKSPACE_PREFERENCE_KEYS);
                let bytes = serde_json::to_vec_pretty(&Value::Object(ws_map))
                    .map_err(|e| e.to_string())?;
                write_with_durable_backup(&target_prefs, &bytes, is_valid_json_object)?;
            }
            if let Ok(raw_legacy) = fs::read(&root_prefs) {
                write_file_atomic_durable(&legacy_archive, &raw_legacy)?;
            }
        }
        journal.prefs_phase = PrefsMigrationPhase::LegacyArchived;
        let j_bytes = serde_json::to_vec_pretty(journal).map_err(|e| e.to_string())?;
        write_file_atomic_durable(journal_path, &j_bytes)?;
    }

    if journal.prefs_phase == PrefsMigrationPhase::LegacyArchived {
        if root_prefs.exists() {
            fs::remove_file(&root_prefs)
                .map_err(|e| format!("No se pudo retirar '{}': {e}", root_prefs.display()))?;
            fsync_parent_dir(&root_prefs).map_err(|e| e.to_string())?;
        }
        let root_bak = backup_path_for(&root_prefs);
        if root_bak.exists() {
            let _ = fs::remove_file(&root_bak);
        }
        journal.prefs_phase = PrefsMigrationPhase::Completed;
        let j_bytes = serde_json::to_vec_pretty(journal).map_err(|e| e.to_string())?;
        write_file_atomic_durable(journal_path, &j_bytes)?;
    }

    Ok(())
}

fn ensure_workspace_meta_file(ws_dir: &Path, desc: &WorkspaceDescriptor) -> Result<(), String> {
    let meta_path = ws_dir.join(WORKSPACE_META_FILE);
    if meta_path.exists() {
        return Ok(());
    }
    let meta = WorkspaceMeta {
        version: WORKSPACE_META_VERSION,
        id: desc.id.clone(),
        kind: desc.kind,
        account_sub: desc.account_sub.clone(),
        account_email: desc.account_email.clone(),
        created_at: desc.created_at,
    };
    let bytes = serde_json::to_vec_pretty(&meta).map_err(|e| e.to_string())?;
    write_with_durable_backup(&meta_path, &bytes, |raw| {
        serde_json::from_slice::<WorkspaceMeta>(raw).is_ok()
    })
}

/// Inicializa `~/Documents/lyra/workspaces/<id>/`:
/// 1. Preserva cualquier workspace existente bajo `workspaces/<id>/`.
/// 2. Reanuda o ejecuta la migración transaccional de entradas legacy en raíz.
/// 3. Separa preferencias globales y por workspace sin pérdida ni sobrescritura.
pub fn initialize_workspaces_at(base_lyra_dir: &Path) -> Result<WorkspacesInitResult, String> {
    ensure_safe_real_dir(base_lyra_dir)?;
    let workspaces_root = base_lyra_dir.join(WORKSPACES_DIR_NAME);
    ensure_safe_real_dir(&workspaces_root)?;

    let mut warnings = Vec::new();
    let registry_path = base_lyra_dir.join(WORKSPACES_REGISTRY_FILE);
    let journal_path = base_lyra_dir.join(MIGRATION_JOURNAL_FILE);

    let mut migrated_legacy = false;

    // 1. Reanudar migración interrumpida o evaluar nueva migración legacy
    let pending_journal: Option<MigrationJournal> = read_json_with_backup(&journal_path)?;
    let mut journal_opt = if let Some(j) = pending_journal {
        Some(j)
    } else {
        let legacy_entries = preflight_legacy_entries(base_lyra_dir)?;
        if legacy_entries.is_empty() {
            None
        } else {
            let local_ws_dir = workspaces_root.join("local");
            let (target_id, target_kind) = if directory_has_user_content(&local_ws_dir)? {
                (
                    format!("legacy_{}", now_ms()),
                    WorkspaceKind::LegacyPreserved,
                )
            } else {
                ("local".to_string(), WorkspaceKind::Local)
            };
            let j = MigrationJournal {
                version: MIGRATION_JOURNAL_VERSION,
                target_workspace_id: target_id,
                target_kind,
                entries: legacy_entries,
                moved_entries: Vec::new(),
                prefs_phase: PrefsMigrationPhase::NotStarted,
                started_at: now_ms(),
            };
            let bytes = serde_json::to_vec_pretty(&j).map_err(|e| e.to_string())?;
            write_file_atomic_durable(&journal_path, &bytes)?;
            Some(j)
        }
    };

    if let Some(ref mut journal) = journal_opt {
        let target_ws_dir = workspaces_root.join(&journal.target_workspace_id);
        ensure_safe_real_dir(&target_ws_dir)?;

        // Migrar preferencias primero (mantiene raíz intacta hasta Completed)
        migrate_preferences_with_journal(
            base_lyra_dir,
            &target_ws_dir,
            journal,
            &journal_path,
            &mut warnings,
        )?;

        // Mover archivos y carpetas dentro del mismo volumen preservando inodos/hard-links
        let moved_set: BTreeSet<String> = journal.moved_entries.iter().cloned().collect();
        for name in journal.entries.clone() {
            if name == WORKSPACE_PREFERENCES_FILE
                || name == format!("{WORKSPACE_PREFERENCES_FILE}.bak")
                || moved_set.contains(&name)
            {
                continue;
            }
            let src = base_lyra_dir.join(&name);
            let dst = target_ws_dir.join(&name);
            if !src.exists() {
                if dst.exists() {
                    journal.moved_entries.push(name);
                    let j_bytes = serde_json::to_vec_pretty(journal).map_err(|e| e.to_string())?;
                    write_file_atomic_durable(&journal_path, &j_bytes)?;
                    continue;
                }
                return Err(format!(
                    "Entrada de migración '{}' ausente en origen y destino",
                    src.display()
                ));
            }
            if dst.exists() {
                return Err(format!(
                    "Conflicto de migración: el destino '{}' ya existe; abortado sin sobrescribir",
                    dst.display()
                ));
            }
            fs::rename(&src, &dst).map_err(|e| {
                format!(
                    "No se pudo mover '{}' a '{}' (verifique que residan en el mismo volumen): {e}",
                    src.display(),
                    dst.display()
                )
            })?;
            fsync_parent_dir(&dst).map_err(|e| e.to_string())?;
            fsync_parent_dir(&src).map_err(|e| e.to_string())?;
            journal.moved_entries.push(name);
            let j_bytes = serde_json::to_vec_pretty(journal).map_err(|e| e.to_string())?;
            write_file_atomic_durable(&journal_path, &j_bytes)?;
        }

        // Auditar registro de identidades en destino si fue migrado
        if target_ws_dir.join(".lyra_local_identity").exists() {
            crate::local_identity::validate_registry_at(&target_ws_dir)?;
        }

        migrated_legacy = true;
    }

    // 2. Descubrir todos los workspaces bajo workspaces/<id>/ y construir registro
    let mut registry: WorkspacesRegistry = match read_json_with_backup::<WorkspacesRegistry>(&registry_path) {
        Ok(Some(reg)) if reg.version == WORKSPACES_REGISTRY_VERSION => reg,
        Ok(Some(_)) | Err(_) => {
            preserve_corrupt_file(&registry_path, &mut warnings);
            WorkspacesRegistry {
                version: WORKSPACES_REGISTRY_VERSION,
                active_workspace_id: "local".to_string(),
                workspaces: BTreeMap::new(),
            }
        }
        Ok(None) => WorkspacesRegistry {
            version: WORKSPACES_REGISTRY_VERSION,
            active_workspace_id: "local".to_string(),
            workspaces: BTreeMap::new(),
        },
    };

    let local_dir = workspaces_root.join("local");
    ensure_safe_real_dir(&local_dir)?;

    let mut discovered_ids = BTreeSet::new();
    for entry in fs::read_dir(&workspaces_root)
        .map_err(|e| format!("No se pudo leer '{}': {e}", workspaces_root.display()))?
    {
        let entry = entry.map_err(|e| e.to_string())?;
        let fname = entry.file_name().to_string_lossy().to_string();
        if fname.starts_with('.') || !is_valid_workspace_id(&fname) {
            continue;
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        discovered_ids.insert(fname.clone());
        let existing_created = registry.workspaces.get(&fname).map(|w| w.created_at);
        let mut desc = classify_existing_workspace(&fname, &path);
        if let Some(created) = existing_created {
            desc.created_at = created;
        }
        if desc.health == WorkspaceHealth::Healthy {
            let _ = ensure_workspace_meta_file(&path, &desc);
        }
        registry.workspaces.insert(fname, desc);
    }

    registry
        .workspaces
        .retain(|id, _| discovered_ids.contains(id));

    if let Some(ref journal) = journal_opt {
        if journal.target_kind == WorkspaceKind::LegacyPreserved {
            if let Some(desc) = registry.workspaces.get_mut(&journal.target_workspace_id) {
                desc.kind = WorkspaceKind::LegacyPreserved;
            }
        }
        // Si no había active_workspace_id distinto, activar el migrado solo si fue local;
        // si fue legacy_preserved mantener el local existente si era válido.
        if !registry.workspaces.contains_key(&registry.active_workspace_id) {
            registry.active_workspace_id = journal.target_workspace_id.clone();
        }
    }

    if !registry.workspaces.contains_key(&registry.active_workspace_id) {
        registry.active_workspace_id = "local".to_string();
    }

    let reg_bytes = serde_json::to_vec_pretty(&registry).map_err(|e| e.to_string())?;
    write_with_durable_backup(&registry_path, &reg_bytes, is_registry_valid)?;

    if journal_opt.is_some() && journal_path.exists() {
        fs::remove_file(&journal_path)
            .map_err(|e| format!("No se pudo limpiar '{}': {e}", journal_path.display()))?;
        fsync_parent_dir(&journal_path).map_err(|e| e.to_string())?;
    }

    let active_dir = workspaces_root.join(&registry.active_workspace_id);
    let active_rel = format!("{WORKSPACES_DIR_NAME}/{}", registry.active_workspace_id);

    Ok(WorkspacesInitResult {
        registry,
        active_dir,
        active_rel,
        migrated_legacy,
        warnings,
    })
}

/// Crea o recupera el descriptor de workspace aislado para una cuenta Google verificada.
pub const TRANSITION_ACQUIRE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone)]
pub struct WorkspaceState {
    pub workspace_id: String,
    pub workspace_dir: PathBuf,
    pub workspace_rel: String,
    pub account_sub: Option<String>,
    pub epoch: u64,
}

/// Jerarquía global única de bloqueos (adquisición estrictamente creciente):
/// L1: WORKSPACE_GATE
/// L2: SYNC_EXECUTION_LOCK
/// L2.5: TREE_MUTATION_GATE
/// L3: gdrive::sync::MANIFEST_LOCK
/// L4: gdrive::archive::ARCHIVE_LOCK
/// L5: FileLockCoordinator (rutas ordenadas lexicográficamente)
static WORKSPACE_GATE: OnceLock<tokio::sync::RwLock<WorkspaceState>> = OnceLock::new();
static SYNC_EXECUTION_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
static TREE_MUTATION_GATE: OnceLock<tokio::sync::RwLock<()>> = OnceLock::new();

pub fn init_workspace_gate(initial: WorkspaceState) -> Result<(), String> {
    WORKSPACE_GATE
        .set(tokio::sync::RwLock::new(initial))
        .map_err(|_| "WORKSPACE_GATE ya fue inicializado".to_string())
}

pub fn workspace_gate() -> &'static tokio::sync::RwLock<WorkspaceState> {
    WORKSPACE_GATE.get_or_init(|| {
        tokio::sync::RwLock::new(WorkspaceState {
            workspace_id: "local".to_string(),
            workspace_dir: PathBuf::new(),
            workspace_rel: "workspaces/local".to_string(),
            account_sub: None,
            epoch: 1,
        })
    })
}

pub fn sync_execution_lock() -> &'static tokio::sync::Mutex<()> {
    SYNC_EXECUTION_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

pub fn tree_mutation_gate() -> &'static tokio::sync::RwLock<()> {
    TREE_MUTATION_GATE.get_or_init(|| tokio::sync::RwLock::new(()))
}

pub fn require_expected_epoch(state: &WorkspaceState, expected_epoch: u64) -> Result<(), String> {
    if state.epoch != expected_epoch {
        return Err("WORKSPACE_EPOCH_MISMATCH".to_string());
    }
    Ok(())
}

/// Adquiere `L1 (read)` sobre el workspace activo y valida `expected_epoch` si se proporciona.
/// El guard devuelto debe mantenerse vivo durante toda la ejecución del comando.
pub async fn acquire_workspace_read(
    app: &tauri::AppHandle,
    expected_epoch: Option<u64>,
) -> Result<tokio::sync::RwLockReadGuard<'static, WorkspaceState>, String> {
    if WORKSPACE_GATE.get().is_none() {
        let doc_dir = app
            .path()
            .document_dir()
            .map_err(|e| format!("No se pudo resolver Documentos: {e}"))?;
        let local_dir = doc_dir.join("lyra").join(WORKSPACES_DIR_NAME).join("local");
        let _ = std::fs::create_dir_all(&local_dir);
        let _ = init_workspace_gate(WorkspaceState {
            workspace_id: "local".to_string(),
            workspace_dir: local_dir,
            workspace_rel: format!("{WORKSPACES_DIR_NAME}/local"),
            account_sub: None,
            epoch: 1,
        });
    }
    let guard = workspace_gate().read().await;
    if let Some(ep) = expected_epoch {
        require_expected_epoch(&guard, ep)?;
    }
    Ok(guard)
}

/// Adquiere `L1 (read)` para operaciones mutadoras exigiendo `expected_epoch = Some(epoch)`.
pub async fn acquire_workspace_mutation(
    app: &tauri::AppHandle,
    expected_epoch: Option<u64>,
) -> Result<tokio::sync::RwLockReadGuard<'static, WorkspaceState>, String> {
    if expected_epoch.is_none() {
        return Err("WORKSPACE_EPOCH_REQUIRED".to_string());
    }
    acquire_workspace_read(app, expected_epoch).await
}

/// Token único de cancelación cooperativa por ciclo de respaldo.
/// Un ciclo nuevo siempre obtiene un `cycle_id` nuevo con `cancelled == false`.
pub struct CycleCancellation {
    pub cycle_id: u64,
    cancelled: AtomicBool,
    notify: tokio::sync::Notify,
}

static NEXT_CYCLE_ID: AtomicU64 = AtomicU64::new(1);
static ACTIVE_CYCLE: Mutex<Option<Arc<CycleCancellation>>> = Mutex::new(None);

pub struct CycleRegistrationGuard {
    cycle_id: u64,
}

impl Drop for CycleRegistrationGuard {
    fn drop(&mut self) {
        if let Ok(mut active) = ACTIVE_CYCLE.lock() {
            if active.as_ref().is_some_and(|c| c.cycle_id == self.cycle_id) {
                *active = None;
            }
        }
    }
}

impl CycleCancellation {
    pub fn register_new() -> (Arc<Self>, CycleRegistrationGuard) {
        let cycle_id = NEXT_CYCLE_ID.fetch_add(1, Ordering::SeqCst);
        let token = Arc::new(Self {
            cycle_id,
            cancelled: AtomicBool::new(false),
            notify: tokio::sync::Notify::new(),
        });
        if let Ok(mut active) = ACTIVE_CYCLE.lock() {
            *active = Some(token.clone());
        }
        (token, CycleRegistrationGuard { cycle_id })
    }

    #[cfg(test)]
    pub fn new_isolated() -> Arc<Self> {
        let cycle_id = NEXT_CYCLE_ID.fetch_add(1, Ordering::SeqCst);
        Arc::new(Self {
            cycle_id,
            cancelled: AtomicBool::new(false),
            notify: tokio::sync::Notify::new(),
        })
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    /// Espera cancelación sin pérdida de wakeups mediante `Notified::enable()`.
    pub async fn cancelled(&self) {
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.cancelled.load(Ordering::SeqCst) {
                return;
            }
            notified.await;
        }
    }
}

/// Señaliza cancelación al ciclo activo (no bloqueante en condiciones normales:
/// solo clona el `Arc` bajo un mutex breve y ejecuta `cancel()` fuera del mutex).
pub fn cancel_active_cycle() -> Option<u64> {
    let active_opt = ACTIVE_CYCLE
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().cloned());
    if let Some(token) = active_opt {
        token.cancel();
        Some(token.cycle_id)
    } else {
        None
    }
}

/// Ejecuta una transición exclusiva de workspace bajo `L1 (write)` con timeout acotado.
/// Cancela cooperativamente cualquier respaldo activo y jamás invoca comandos públicos
/// ni readquiere `L1`.
pub async fn transition_workspace_with_timeout<F>(
    gate: &tokio::sync::RwLock<WorkspaceState>,
    timeout_dur: Duration,
    mutate: F,
) -> Result<WorkspaceState, String>
where
    F: FnOnce(&mut WorkspaceState) -> Result<(), String>,
{
    let _ = cancel_active_cycle();
    transition_workspace_inner(gate, timeout_dur, mutate).await
}

async fn transition_workspace_inner<F>(
    gate: &tokio::sync::RwLock<WorkspaceState>,
    timeout_dur: Duration,
    mutate: F,
) -> Result<WorkspaceState, String>
where
    F: FnOnce(&mut WorkspaceState) -> Result<(), String>,
{
    let mut guard = tokio::time::timeout(timeout_dur, gate.write())
        .await
        .map_err(|_| "WORKSPACE_TRANSITION_TIMEOUT".to_string())?;
    let mut next_state = guard.clone();
    next_state.epoch = next_state
        .epoch
        .checked_add(1)
        .ok_or_else(|| "Workspace epoch overflow".to_string())?;
    mutate(&mut next_state)?;
    *guard = next_state.clone();
    Ok(next_state)
}

/// Copia segura e independiente de un workspace origen a un workspace destino
/// (cero hard-links compartidos: archivos regulares nuevos verificados por SHA-256,
/// nuevos `folder_id` y `note_id`, y copia limpia de `.preferences.json`).
pub fn copy_workspace_contents_isolated_at(src_ws: &Path, dst_ws: &Path) -> Result<(), String> {
    ensure_safe_real_dir(src_ws)?;
    ensure_safe_real_dir(dst_ws)?;

    let mut stack: Vec<(PathBuf, PathBuf)> = vec![(src_ws.to_path_buf(), dst_ws.to_path_buf())];
    while let Some((cur_src, cur_dst)) = stack.pop() {
        for entry in fs::read_dir(&cur_src)
            .map_err(|e| format!("Error leyendo '{}' al copiar workspace: {e}", cur_src.display()))?
        {
            let entry = entry.map_err(|e| e.to_string())?;
            let fname = entry.file_name().to_string_lossy().to_string();
            if fname.starts_with('.') {
                continue;
            }
            let src_path = entry.path();
            let meta = fs::symlink_metadata(&src_path).map_err(|e| e.to_string())?;
            if meta.file_type().is_symlink() {
                continue;
            }
            let mut dst_path = cur_dst.join(&fname);
            if meta.is_dir() {
                ensure_safe_real_dir(&dst_path)?;
                // Generar nuevo folder_id independiente si no existe
                let marker = dst_path.join(".lyra_folder_id.json");
                if !marker.exists() {
                    let new_fid = format!("{:032x}", rand::random::<u128>());
                    let bytes = serde_json::json!({ "version": 1, "id": new_fid }).to_string();
                    write_file_atomic_durable(&marker, bytes.as_bytes())?;
                }
                stack.push((src_path, dst_path));
            } else if meta.is_file() {
                if dst_path.exists() {
                    let stem = Path::new(&fname)
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .unwrap_or("nota");
                    let ext = Path::new(&fname)
                        .extension()
                        .and_then(|e| e.to_str())
                        .map(|e| format!(".{e}"))
                        .unwrap_or_default();
                    for idx in 1..=1000 {
                        let cand = cur_dst.join(format!("{stem} (copia local {idx}){ext}"));
                        if !cand.exists() {
                            dst_path = cand;
                            break;
                        }
                    }
                }
                let bytes = fs::read(&src_path)
                    .map_err(|e| format!("Error leyendo '{}': {e}", src_path.display()))?;
                let src_sha = crate::local_identity::content_sha256(&bytes);
                write_file_atomic_durable(&dst_path, &bytes)?;
                let dst_bytes = fs::read(&dst_path)
                    .map_err(|e| format!("Error verificando '{}': {e}", dst_path.display()))?;
                if crate::local_identity::content_sha256(&dst_bytes) != src_sha {
                    return Err(format!("Verificación SHA-256 fallida copiando '{}'", dst_path.display()));
                }
                if let Ok(rel) = dst_path.strip_prefix(dst_ws) {
                    let rel_str = rel.to_string_lossy().replace('\\', "/");
                    if crate::gdrive::sync::has_supported_extension(&rel_str) {
                        let _ = crate::local_identity::open_note(dst_ws, &rel_str);
                    }
                }
            }
        }
    }

    let src_prefs = src_ws.join(WORKSPACE_PREFERENCES_FILE);
    let dst_prefs = dst_ws.join(WORKSPACE_PREFERENCES_FILE);
    if src_prefs.exists() && !dst_prefs.exists() {
        if let Ok(raw) = fs::read(&src_prefs) {
            if is_valid_json_object(&raw) {
                let _ = write_with_durable_backup(&dst_prefs, &raw, is_valid_json_object);
            }
        }
    }
    Ok(())
}

#[allow(dead_code)]
pub fn ensure_account_workspace_at(
    base_lyra_dir: &Path,
    account_sub: &str,
    account_email: &str,
) -> Result<WorkspaceDescriptor, String> {
    let ws_id = account_workspace_id_from_sub(account_sub);
    let ws_dir = resolve_workspace_dir(base_lyra_dir, &ws_id)?;
    ensure_safe_real_dir(&ws_dir)?;
    let now = now_ms();
    let desc = WorkspaceDescriptor {
        id: ws_id.clone(),
        kind: WorkspaceKind::GoogleDrive,
        account_sub: Some(account_sub.to_string()),
        account_email: Some(account_email.to_string()),
        health: WorkspaceHealth::Healthy,
        created_at: now,
        last_active_at: now,
    };
    ensure_workspace_meta_file(&ws_dir, &desc)?;
    Ok(desc)
}

/// Persiste el workspace activo en `.workspaces.json` (con respaldo durable) para que
/// los reinicios de la aplicación restauren exactamente el workspace conectado.
pub fn persist_active_workspace_at(
    base_lyra_dir: &Path,
    active_id: &str,
    descriptor: Option<&WorkspaceDescriptor>,
) -> Result<(), String> {
    if !is_valid_workspace_id(active_id) {
        return Err(format!("ID de workspace inválido: '{active_id}'"));
    }
    ensure_safe_real_dir(base_lyra_dir)?;
    let registry_path = base_lyra_dir.join(WORKSPACES_REGISTRY_FILE);
    let mut registry: WorkspacesRegistry = match read_json_with_backup::<WorkspacesRegistry>(&registry_path)? {
        Some(reg) if reg.version == WORKSPACES_REGISTRY_VERSION => reg,
        _ => WorkspacesRegistry {
            version: WORKSPACES_REGISTRY_VERSION,
            active_workspace_id: active_id.to_string(),
            workspaces: BTreeMap::new(),
        },
    };
    let now = now_ms();
    if let Some(desc) = descriptor {
        let mut updated = desc.clone();
        if let Some(existing) = registry.workspaces.get(&desc.id) {
            updated.created_at = existing.created_at;
        }
        updated.last_active_at = now;
        registry.workspaces.insert(desc.id.clone(), updated);
    } else if let Some(existing) = registry.workspaces.get_mut(active_id) {
        existing.last_active_at = now;
    } else if active_id == "local" {
        let local_dir = resolve_workspace_dir(base_lyra_dir, "local")?;
        if local_dir.exists() {
            let desc = classify_existing_workspace("local", &local_dir);
            registry.workspaces.insert("local".to_string(), desc);
        }
    }
    registry.active_workspace_id = active_id.to_string();
    let reg_bytes = serde_json::to_vec_pretty(&registry).map_err(|e| e.to_string())?;
    write_with_durable_backup(&registry_path, &reg_bytes, is_registry_valid)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn test_write_file_atomic_durable_and_backup_leaves_no_tmp() {
        let dir = TempDir::new().unwrap();
        let target = dir.path().join("state.json");
        write_with_durable_backup(&target, br#"{"v":1}"#, is_valid_json_object).unwrap();
        write_with_durable_backup(&target, br#"{"v":2}"#, is_valid_json_object).unwrap();

        assert_eq!(fs::read_to_string(&target).unwrap(), r#"{"v":2}"#);
        assert_eq!(fs::read_to_string(backup_path_for(&target)).unwrap(), r#"{"v":1}"#);
        let leftovers: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp."))
            .collect();
        assert!(leftovers.is_empty());
    }

    #[test]
    fn test_legacy_migration_preserves_identity_and_splits_preferences() {
        let tmp = TempDir::new().unwrap();
        let lyra = tmp.path().join("lyra");
        fs::create_dir_all(&lyra).unwrap();

        // Crear nota legacy + identidad con hard-link anchor
        let note_path = lyra.join("diario.md");
        fs::write(&note_path, b"mi diario").unwrap();
        let (note_id, _hash) = crate::local_identity::open_note(&lyra, "diario.md").unwrap();

        // Crear preferencias legacy mixtas
        fs::write(
            lyra.join(".preferences.json"),
            r##"{"theme":"sunny-day","font":"font-fira","paper":["diario.md"],"folderColors":{"Trabajo":"#112233"}}"##,
        )
        .unwrap();

        let init = initialize_workspaces_at(&lyra).unwrap();
        assert!(init.migrated_legacy);
        assert_eq!(init.registry.active_workspace_id, "local");
        assert!(init.active_dir.join("diario.md").exists());
        assert!(!lyra.join("diario.md").exists());
        assert!(!lyra.join(".preferences.json").exists());
        assert!(lyra.join(".preferences.legacy.bak.json").exists());

        // Validar que el registro e inodo/anchor siguen válidos tras rename
        let migrated_id = crate::local_identity::verified_note_id(&init.active_dir, "diario.md").unwrap();
        assert_eq!(migrated_id, Some(note_id));

        // Validar separación de globales y de workspace
        let global: Value = serde_json::from_str(&fs::read_to_string(lyra.join(".global_preferences.json")).unwrap()).unwrap();
        assert_eq!(global["theme"], "sunny-day");
        assert_eq!(global["font"], "font-fira");
        assert!(global.get("paper").is_none());

        let ws_prefs: Value = serde_json::from_str(&fs::read_to_string(init.active_dir.join(".preferences.json")).unwrap()).unwrap();
        assert_eq!(ws_prefs["paper"], serde_json::json!(["diario.md"]));
        assert!(ws_prefs.get("theme").is_none());
    }

    #[test]
    fn test_global_preferences_existing_wins_and_populated_local_uses_legacy_preserved() {
        let tmp = TempDir::new().unwrap();
        let lyra = tmp.path().join("lyra");
        let existing_local = lyra.join("workspaces").join("local");
        fs::create_dir_all(&existing_local).unwrap();
        fs::write(existing_local.join("nueva.md"), b"local nuevo").unwrap();
        fs::write(existing_local.join(".preferences.json"), r#"{"paper":["nueva.md"]}"#).unwrap();

        // Globales ya existentes deben prevalecer 100%
        fs::write(lyra.join(".global_preferences.json"), r#"{"theme":"clear-nigth","font":"font-inter"}"#).unwrap();

        // Contenido legacy adicional en raíz
        fs::write(lyra.join("antigua.md"), b"antigua").unwrap();
        fs::write(lyra.join(".preferences.json"), r#"{"theme":"sunny-day","paper":["antigua.md"]}"#).unwrap();

        let init = initialize_workspaces_at(&lyra).unwrap();
        assert!(init.migrated_legacy);

        // Global existente prevalece
        let global: Value = serde_json::from_str(&fs::read_to_string(lyra.join(".global_preferences.json")).unwrap()).unwrap();
        assert_eq!(global["theme"], "clear-nigth");

        // workspaces/local intacto
        assert!(existing_local.join("nueva.md").exists());
        let local_prefs: Value = serde_json::from_str(&fs::read_to_string(existing_local.join(".preferences.json")).unwrap()).unwrap();
        assert_eq!(local_prefs["paper"], serde_json::json!(["nueva.md"]));

        // Raíz migrada a legacy_<ts>
        let preserved = init
            .registry
            .workspaces
            .values()
            .find(|w| w.kind == WorkspaceKind::LegacyPreserved)
            .expect("Debe existir workspace legacy preservado");
        let preserved_dir = resolve_workspace_dir(&lyra, &preserved.id).unwrap();
        assert!(preserved_dir.join("antigua.md").exists());
        let preserved_prefs: Value = serde_json::from_str(&fs::read_to_string(preserved_dir.join(".preferences.json")).unwrap()).unwrap();
        assert_eq!(preserved_prefs["paper"], serde_json::json!(["antigua.md"]));
    }

    #[test]
    fn test_migration_crash_recovery_from_global_written_with_corrupt_target() {
        let tmp = TempDir::new().unwrap();
        let lyra = tmp.path().join("lyra");
        let local_ws = lyra.join("workspaces").join("local");
        fs::create_dir_all(&local_ws).unwrap();

        fs::write(lyra.join("nota.md"), b"hola").unwrap();
        fs::write(lyra.join(".preferences.json"), r#"{"theme":"sunny-day","paper":["nota.md"]}"#).unwrap();
        fs::write(lyra.join(".global_preferences.json"), "{corrupt").unwrap();

        let journal = MigrationJournal {
            version: MIGRATION_JOURNAL_VERSION,
            target_workspace_id: "local".to_string(),
            target_kind: WorkspaceKind::Local,
            entries: vec!["nota.md".to_string(), ".preferences.json".to_string()],
            moved_entries: Vec::new(),
            prefs_phase: PrefsMigrationPhase::GlobalWritten,
            started_at: 1000,
        };
        write_file_atomic_durable(
            &lyra.join(MIGRATION_JOURNAL_FILE),
            &serde_json::to_vec(&journal).unwrap(),
        )
        .unwrap();

        let init = initialize_workspaces_at(&lyra).unwrap();
        assert!(init.migrated_legacy);
        assert!(local_ws.join("nota.md").exists());
        let global: Value = serde_json::from_str(&fs::read_to_string(lyra.join(".global_preferences.json")).unwrap()).unwrap();
        assert_eq!(global["theme"], "sunny-day");
        let ws_prefs: Value = serde_json::from_str(&fs::read_to_string(local_ws.join(".preferences.json")).unwrap()).unwrap();
        assert_eq!(ws_prefs["paper"], serde_json::json!(["nota.md"]));
        assert!(!lyra.join(MIGRATION_JOURNAL_FILE).exists());
    }

    #[test]
    fn test_existing_unclassified_workspace_is_preserved_intact() {
        let tmp = TempDir::new().unwrap();
        let lyra = tmp.path().join("lyra");
        let custom = lyra.join("workspaces").join("custom_offline");
        fs::create_dir_all(&custom).unwrap();
        fs::write(custom.join("privada.md"), b"no tocar").unwrap();

        let init = initialize_workspaces_at(&lyra).unwrap();
        let desc = init.registry.workspaces.get("custom_offline").unwrap();
        assert_eq!(desc.kind, WorkspaceKind::LocalUnclassified);
        assert_eq!(desc.health, WorkspaceHealth::Healthy);
        assert_eq!(fs::read_to_string(custom.join("privada.md")).unwrap(), "no tocar");
    }

    #[cfg(unix)]
    #[test]
    fn test_preflight_aborts_on_symlink_without_moving_files() {
        let tmp = TempDir::new().unwrap();
        let lyra = tmp.path().join("lyra");
        fs::create_dir_all(&lyra).unwrap();
        fs::write(lyra.join("real.md"), b"seguro").unwrap();
        let outside = tmp.path().join("outside.md");
        fs::write(&outside, b"externo").unwrap();
        std::os::unix::fs::symlink(&outside, lyra.join("link.md")).unwrap();

        let res = initialize_workspaces_at(&lyra);
        assert!(res.is_err());
        assert!(lyra.join("real.md").exists());
        assert!(lyra.join("link.md").symlink_metadata().is_ok());
    }

    #[tokio::test]
    async fn test_cycle_cancellation_before_during_and_after_registration() {
        // 1. cancel() antes de cancelled().await
        let (t1, _g1) = CycleCancellation::register_new();
        t1.cancel();
        tokio::time::timeout(Duration::from_millis(200), t1.cancelled())
            .await
            .expect("cancelled() debe retornar inmediatamente si ya estaba cancelado");

        // 2. Nuevo ciclo tras cancelación no hereda estado cancelado
        let (t2, _g2) = CycleCancellation::register_new();
        assert!(t2.cycle_id > t1.cycle_id);
        assert!(!t2.is_cancelled());

        // 3. cancel() concurrente con el registro de cancelled() (sin wakeups perdidos)
        for _ in 0..300 {
            let (tok, _guard) = CycleCancellation::register_new();
            let tok_c = tok.clone();
            let waiter = tokio::spawn(async move {
                tok_c.cancelled().await;
            });
            tokio::task::yield_now().await;
            tok.cancel();
            tokio::time::timeout(Duration::from_millis(500), waiter)
                .await
                .expect("Ningún wakeup debe perderse")
                .unwrap();
        }
    }

    #[tokio::test]
    async fn test_workspace_gate_epoch_mismatch_and_transition_timeout() {
        let gate = tokio::sync::RwLock::new(WorkspaceState {
            workspace_id: "local".to_string(),
            workspace_dir: PathBuf::from("/tmp/local"),
            workspace_rel: "workspaces/local".to_string(),
            account_sub: None,
            epoch: 1,
        });

        // Timeout si un lector sostiene L1
        let read_guard = gate.read().await;
        let timed_out = transition_workspace_inner(&gate, Duration::from_millis(50), |ws| {
            ws.workspace_id = "other".to_string();
            Ok(())
        })
        .await;
        assert_eq!(timed_out.unwrap_err(), "WORKSPACE_TRANSITION_TIMEOUT");
        assert_eq!(read_guard.epoch, 1);
        assert_eq!(read_guard.workspace_id, "local");
        drop(read_guard);

        // Transición exitosa incrementa epoch e invalida epoch previo
        let updated = transition_workspace_inner(&gate, Duration::from_secs(1), |ws| {
            ws.workspace_id = "gdrive_abc".to_string();
            Ok(())
        })
        .await
        .unwrap();
        assert_eq!(updated.epoch, 2);

        let guard = gate.read().await;
        assert_eq!(require_expected_epoch(&guard, 1).unwrap_err(), "WORKSPACE_EPOCH_MISMATCH");
        assert!(require_expected_epoch(&guard, 2).is_ok());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_lock_hierarchy_stress_no_deadlocks() {
        let gate = Arc::new(tokio::sync::RwLock::new(WorkspaceState {
            workspace_id: "local".to_string(),
            workspace_dir: PathBuf::from("/tmp/local"),
            workspace_rel: "workspaces/local".to_string(),
            account_sub: None,
            epoch: 1,
        }));
        let sync_lock = Arc::new(tokio::sync::Mutex::new(()));
        let tree_gate = Arc::new(tokio::sync::RwLock::new(()));

        let mut handles = Vec::new();
        for i in 0..8 {
            let g = gate.clone();
            let s = sync_lock.clone();
            let t = tree_gate.clone();
            handles.push(tokio::spawn(async move {
                for step in 0..40 {
                    match (i + step) % 3 {
                        0 => {
                            // Mutación local: L1(read) -> L2.5(read)
                            let _l1 = g.read().await;
                            let _l25 = t.read().await;
                            tokio::task::yield_now().await;
                        }
                        1 => {
                            // Inspección consistente: L1(read) -> L2 -> L2.5(write)
                            let _l1 = g.read().await;
                            let _l2 = s.lock().await;
                            let _l25 = t.write().await;
                            tokio::task::yield_now().await;
                        }
                        _ => {
                            // Transición: L1(write)
                            let _ = transition_workspace_inner(&g, Duration::from_secs(2), |ws| {
                                ws.workspace_id = format!("ws_{}", ws.epoch);
                                Ok(())
                            })
                            .await;
                        }
                    }
                }
            }));
        }

        let all = async {
            for h in handles {
                h.await.unwrap();
            }
        };
        tokio::time::timeout(Duration::from_secs(10), all)
            .await
            .expect("Cero deadlocks en jerarquía L1 -> L2 -> L2.5");
    }
}
