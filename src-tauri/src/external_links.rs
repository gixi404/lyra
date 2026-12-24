use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;

pub const EXTERNAL_LINK_PREFIX: &str = "lyra-ext://";
const REGISTRY_FILE: &str = ".lyra_external_links.json";
const REGISTRY_BACKUP: &str = ".lyra_external_links.json.bak";
const MAX_EXTERNAL_FILE_BYTES: u64 = 20 * 1024 * 1024;

static EXTERNAL_REGISTRY_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn registry_lock() -> &'static Mutex<()> {
    EXTERNAL_REGISTRY_LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalLinkEntry {
    pub id: String,
    pub canonical_path: String,
    pub display_name: String,
    #[serde(default)]
    pub last_physical_id: Option<String>,
    pub added_at_ms: i64,
    pub last_opened_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct ExternalLinksRegistry {
    version: u32,
    links: BTreeMap<String, ExternalLinkEntry>,
}

impl Default for ExternalLinksRegistry {
    fn default() -> Self {
        Self {
            version: 1,
            links: BTreeMap::new(),
        }
    }
}

pub fn is_external_ref(name: &str) -> bool {
    name.starts_with(EXTERNAL_LINK_PREFIX)
}

pub fn parse_external_ref(name: &str) -> Option<&str> {
    let rest = name.strip_prefix(EXTERNAL_LINK_PREFIX)?;
    let id = rest.split('/').next()?;
    if id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(id)
    } else {
        None
    }
}

pub fn make_external_ref(id: &str, display_name: &str) -> String {
    format!("{EXTERNAL_LINK_PREFIX}{id}/{display_name}")
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn timestamp_ms(time: Option<std::time::SystemTime>) -> u128 {
    time.and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn read_registry(lyra_root: &Path) -> Result<ExternalLinksRegistry, String> {
    let primary = lyra_root.join(REGISTRY_FILE);
    let backup = lyra_root.join(REGISTRY_BACKUP);
    let parse = |raw: &[u8]| -> Result<ExternalLinksRegistry, String> {
        let reg: ExternalLinksRegistry =
            serde_json::from_slice(raw).map_err(|e| format!("Invalid external links registry: {e}"))?;
        if reg.version != 1 {
            return Err("Unsupported external links registry version".into());
        }
        Ok(reg)
    };
    match fs::read(&primary) {
        Ok(raw) => parse(&raw).or_else(|err| {
            let bak = fs::read(&backup).map_err(|_| err)?;
            parse(&bak)
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => match fs::read(&backup) {
            Ok(bak) => parse(&bak),
            Err(be) if be.kind() == std::io::ErrorKind::NotFound => Ok(ExternalLinksRegistry::default()),
            Err(be) => Err(format!("Cannot read external links backup: {be}")),
        },
        Err(e) => Err(format!("Cannot read external links registry: {e}")),
    }
}

fn write_registry(lyra_root: &Path, reg: &ExternalLinksRegistry) -> Result<(), String> {
    fs::create_dir_all(lyra_root)
        .map_err(|e| format!("Cannot create Lyra root directory: {e}"))?;
    let primary = lyra_root.join(REGISTRY_FILE);
    let backup = lyra_root.join(REGISTRY_BACKUP);
    if let Ok(existing) = fs::read(&primary) {
        if serde_json::from_slice::<ExternalLinksRegistry>(&existing).is_ok() {
            let _ = crate::workspace::write_file_atomic_durable(&backup, &existing);
        }
    }
    let raw = serde_json::to_vec_pretty(reg).map_err(|e| e.to_string())?;
    crate::workspace::write_file_atomic_durable(&primary, &raw)
}

fn read_validated_utf8(path: &Path) -> Result<Vec<u8>, String> {
    let meta = fs::metadata(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => {
            format!("El archivo original '{}' ya no existe o fue movido", path.display())
        }
        std::io::ErrorKind::PermissionDenied => {
            format!("Permiso denegado al acceder a '{}'", path.display())
        }
        _ => format!("No se pudo inspeccionar '{}': {e}", path.display()),
    })?;
    if !meta.is_file() {
        return Err(format!("'{}' no es un archivo regular", path.display()));
    }
    if meta.len() > MAX_EXTERNAL_FILE_BYTES {
        return Err(format!(
            "El archivo '{}' supera el límite de 20 MB",
            path.display()
        ));
    }
    let mut file = File::open(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::PermissionDenied => {
            format!("Permiso denegado al leer '{}'", path.display())
        }
        _ => format!("No se pudo abrir '{}': {e}", path.display()),
    })?;
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    std::io::Read::by_ref(&mut file)
        .take(MAX_EXTERNAL_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Error leyendo '{}': {e}", path.display()))?;
    if bytes.len() as u64 > MAX_EXTERNAL_FILE_BYTES {
        return Err(format!(
            "El archivo '{}' supera el límite de 20 MB",
            path.display()
        ));
    }
    if bytes.contains(&0) {
        return Err(format!(
            "El archivo '{}' parece binario y no puede abrirse como texto",
            path.display()
        ));
    }
    if std::str::from_utf8(&bytes).is_err() {
        return Err(format!(
            "El archivo '{}' no tiene codificación UTF-8 válida",
            path.display()
        ));
    }
    Ok(bytes)
}

fn try_reconcile_moved_in_parent(entry: &mut ExternalLinkEntry) -> Option<PathBuf> {
    let old_path = PathBuf::from(&entry.canonical_path);
    let expected_pid = entry.last_physical_id.as_ref()?;
    let parent = old_path.parent()?;
    let entries = fs::read_dir(parent).ok()?;
    for item in entries.flatten() {
        let p = item.path();
        let fname = item.file_name().to_string_lossy().into_owned();
        if fname.starts_with('.') || !crate::gdrive::sync::has_supported_extension(&fname) {
            continue;
        }
        if let Ok(pid) = crate::local_identity::physical_id_at_path(&p) {
            if &pid == expected_pid {
                if let Ok(canon) = fs::canonicalize(&p) {
                    entry.canonical_path = canon.to_string_lossy().into_owned();
                    entry.display_name = fname;
                    return Some(canon);
                }
            }
        }
    }
    None
}

pub fn register_or_get_external_link(
    lyra_root: &Path,
    source_path: &Path,
) -> Result<(String, ExternalLinkEntry), String> {
    let canonical = fs::canonicalize(source_path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => {
            format!("El archivo '{}' no existe", source_path.display())
        }
        std::io::ErrorKind::PermissionDenied => {
            format!("Permiso denegado al acceder a '{}'", source_path.display())
        }
        _ => format!("No se pudo resolver la ruta '{}': {e}", source_path.display()),
    })?;

    let display_name = canonical
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| format!("Nombre de archivo inválido en '{}'", canonical.display()))?
        .to_string();

    if !crate::gdrive::sync::has_supported_extension(&display_name) {
        return Err(format!(
            "El formato de '{}' no es compatible con Lyra",
            display_name
        ));
    }

    // Validate readable UTF-8 text file within size limit without copying.
    let _ = read_validated_utf8(&canonical)?;
    let canonical_str = canonical.to_string_lossy().into_owned();
    let pid = crate::local_identity::physical_id_at_path(&canonical).ok();

    let _guard = registry_lock().lock().unwrap_or_else(|p| p.into_inner());
    let mut reg = read_registry(lyra_root)?;
    let now = now_ms();

    if let Some(existing) = reg
        .links
        .values_mut()
        .find(|e| e.canonical_path == canonical_str)
    {
        existing.last_opened_ms = now;
        if pid.is_some() {
            existing.last_physical_id = pid;
        }
        let cloned = existing.clone();
        let ref_name = make_external_ref(&cloned.id, &cloned.display_name);
        write_registry(lyra_root, &reg)?;
        return Ok((ref_name, cloned));
    }

    let id = format!("{:032x}", rand::random::<u128>());
    let entry = ExternalLinkEntry {
        id: id.clone(),
        canonical_path: canonical_str,
        display_name: display_name.clone(),
        last_physical_id: pid,
        added_at_ms: now,
        last_opened_ms: now,
    };
    reg.links.insert(id.clone(), entry.clone());
    write_registry(lyra_root, &reg)?;
    #[cfg(debug_assertions)]
    eprintln!(
        "[LYRA_TRACE] cmd=register_external_link type=external id={id} canonical_path={}",
        entry.canonical_path
    );
    Ok((make_external_ref(&id, &display_name), entry))
}

pub fn list_external_links(
    lyra_root: &Path,
) -> Result<Vec<(String, ExternalLinkEntry, u128, u128)>, String> {
    let _guard = registry_lock().lock().unwrap_or_else(|p| p.into_inner());
    let reg = read_registry(lyra_root)?;
    let mut out = Vec::with_capacity(reg.links.len());
    for entry in reg.links.values() {
        let p = Path::new(&entry.canonical_path);
        let (mtime, birthtime) = match fs::metadata(p) {
            Ok(meta) => {
                let m = timestamp_ms(meta.modified().ok());
                let b = meta.created().ok().map(|t| timestamp_ms(Some(t))).unwrap_or(m);
                (m, b)
            }
            Err(_) => (0, 0),
        };
        out.push((
            make_external_ref(&entry.id, &entry.display_name),
            entry.clone(),
            mtime,
            birthtime,
        ));
    }
    Ok(out)
}

pub fn open_external_note(
    lyra_root: &Path,
    ref_name: &str,
) -> Result<(String, String, String), String> {
    let id = parse_external_ref(ref_name)
        .ok_or_else(|| format!("Referencia externa inválida: {ref_name}"))?;

    let _guard = registry_lock().lock().unwrap_or_else(|p| p.into_inner());
    let mut reg = read_registry(lyra_root)?;
    let entry = reg
        .links
        .get_mut(id)
        .ok_or_else(|| format!("El archivo externo '{ref_name}' ya no está vinculado en Lyra"))?;

    let mut path = PathBuf::from(&entry.canonical_path);
    if !path.exists() {
        if let Some(reconciled) = try_reconcile_moved_in_parent(entry) {
            path = reconciled;
        }
    }

    let bytes = read_validated_utf8(&path)?;
    let content = String::from_utf8(bytes.clone())
        .map_err(|_| format!("El archivo '{}' no tiene codificación UTF-8 válida", path.display()))?;
    let physical_hash = crate::local_identity::content_sha256(&bytes);

    entry.last_opened_ms = now_ms();
    if let Ok(pid) = crate::local_identity::physical_id_at_path(&path) {
        entry.last_physical_id = Some(pid);
    }
    let _ = write_registry(lyra_root, &reg);
    #[cfg(debug_assertions)]
    eprintln!(
        "[LYRA_TRACE] cmd=open_external_note type=external id={id} read_path={}",
        path.display()
    );

    Ok((format!("ext:{id}"), content, physical_hash))
}

fn write_external_atomic(target: &Path, content: &[u8]) -> Result<(), String> {
    let canonical = fs::canonicalize(target).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => {
            format!("El archivo original '{}' ya no existe", target.display())
        }
        std::io::ErrorKind::PermissionDenied => {
            format!("Permiso denegado al guardar '{}'", target.display())
        }
        _ => format!("No se pudo resolver '{}': {e}", target.display()),
    })?;

    let orig_perms = fs::metadata(&canonical).ok().map(|m| m.permissions());
    let parent = canonical
        .parent()
        .ok_or_else(|| format!("Ruta inválida sin directorio padre: '{}'", canonical.display()))?;

    let nonce = format!("{:032x}", rand::random::<u128>());
    let temp = parent.join(format!(".lyra_ext_save_{nonce}.tmp"));

    match OpenOptions::new().write(true).create_new(true).open(&temp) {
        Ok(mut f) => {
            if let Err(e) = f.write_all(content).and_then(|_| f.sync_all()) {
                drop(f);
                let _ = fs::remove_file(&temp);
                return Err(format!("Error escribiendo '{}': {e}", canonical.display()));
            }
            drop(f);
            if let Some(perms) = orig_perms {
                let _ = fs::set_permissions(&temp, perms);
            }
            if let Err(e) = fs::rename(&temp, &canonical) {
                let _ = fs::remove_file(&temp);
                return Err(format!("Error actualizando '{}': {e}", canonical.display()));
            }
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            // Directory may be read-only while the target file itself is writable.
            let mut f = OpenOptions::new()
                .write(true)
                .truncate(true)
                .open(&canonical)
                .map_err(|open_err| {
                    format!(
                        "Permiso denegado al guardar '{}': {open_err}",
                        canonical.display()
                    )
                })?;
            f.write_all(content)
                .and_then(|_| f.sync_all())
                .map_err(|write_err| {
                    format!("Error escribiendo '{}': {write_err}", canonical.display())
                })?;
            Ok(())
        }
        Err(e) => Err(format!(
            "No se pudo preparar el guardado en '{}': {e}",
            canonical.display()
        )),
    }
}

pub fn save_external_note_versioned(
    lyra_root: &Path,
    ref_name: &str,
    expected_identity: &str,
    expected_hash: &str,
    content: &[u8],
) -> Result<i64, String> {
    let id = parse_external_ref(ref_name)
        .ok_or_else(|| format!("Referencia externa inválida: {ref_name}"))?;
    if expected_identity != format!("ext:{id}") {
        return Err("Note identity changed; save refused and draft retained".into());
    }

    let _guard = registry_lock().lock().unwrap_or_else(|p| p.into_inner());
    let mut reg = read_registry(lyra_root)?;
    let entry = reg
        .links
        .get_mut(id)
        .ok_or_else(|| format!("El archivo externo '{ref_name}' ya no está vinculado en Lyra"))?;

    let path = PathBuf::from(&entry.canonical_path);
    let current_bytes = read_validated_utf8(&path)?;
    let current_hash = crate::local_identity::content_sha256(&current_bytes);
    if current_hash != expected_hash {
        return Err("Note content changed externally; save refused and draft retained".into());
    }

    crate::watcher::suppress_self_write(ref_name, content);
    write_external_atomic(&path, content)?;

    if let Ok(pid) = crate::local_identity::physical_id_at_path(&path) {
        entry.last_physical_id = Some(pid);
    }
    let _ = write_registry(lyra_root, &reg);
    #[cfg(debug_assertions)]
    eprintln!(
        "[LYRA_TRACE] cmd=save_external_note_versioned type=external id={id} save_path={}",
        path.display()
    );

    let mtime = fs::metadata(&path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or_else(now_ms);
    Ok(mtime)
}

pub fn unlink_external_note(lyra_root: &Path, ref_name: &str) -> Result<bool, String> {
    let Some(id) = parse_external_ref(ref_name) else {
        return Ok(false);
    };
    let _guard = registry_lock().lock().unwrap_or_else(|p| p.into_inner());
    let mut reg = read_registry(lyra_root)?;
    let removed = reg.links.remove(id).is_some();
    if removed {
        write_registry(lyra_root, &reg)?;
    }
    Ok(removed)
}

pub fn external_note_exists(lyra_root: &Path, ref_name: &str) -> Result<bool, String> {
    let Some(id) = parse_external_ref(ref_name) else {
        return Ok(false);
    };
    let _guard = registry_lock().lock().unwrap_or_else(|p| p.into_inner());
    let reg = read_registry(lyra_root)?;
    let Some(entry) = reg.links.get(id) else {
        return Ok(false);
    };
    let path = Path::new(&entry.canonical_path);
    Ok(fs::metadata(path).map(|m| m.is_file()).unwrap_or(false))
}

pub fn stat_external_note(
    lyra_root: &Path,
    ref_name: &str,
) -> Result<(u64, u128, u128, String), String> {
    let id = parse_external_ref(ref_name)
        .ok_or_else(|| format!("Referencia externa inválida: {ref_name}"))?;
    let _guard = registry_lock().lock().unwrap_or_else(|p| p.into_inner());
    let reg = read_registry(lyra_root)?;
    let entry = reg
        .links
        .get(id)
        .ok_or_else(|| format!("El archivo externo '{ref_name}' no está vinculado"))?;
    let meta = fs::metadata(&entry.canonical_path)
        .map_err(|e| format!("No se pudo leer metadatos de '{}': {e}", entry.canonical_path))?;
    let mtime = timestamp_ms(meta.modified().ok());
    let birthtime = meta.created().ok().map(|t| timestamp_ms(Some(t))).unwrap_or(mtime);
    Ok((meta.len(), mtime, birthtime, entry.canonical_path.clone()))
}

pub fn get_all_external_watch_targets(lyra_root: &Path) -> Option<Vec<(String, PathBuf)>> {
    let guard = registry_lock().try_lock().ok()?;
    let reg = read_registry(lyra_root).ok()?;
    drop(guard);
    Some(
        reg.links
            .values()
            .map(|entry| {
                (
                    make_external_ref(&entry.id, &entry.display_name),
                    PathBuf::from(&entry.canonical_path),
                )
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn external_file_edits_directly_without_copy_and_survives_restart_and_atomic_writes() {
        let lyra_root = tempdir().unwrap();
        let ws_dir = lyra_root.path().join("workspaces").join("local");
        fs::create_dir_all(&ws_dir).unwrap();

        let ext_dir = tempdir().unwrap();
        let ext_file = ext_dir.path().join("config.txt");
        fs::write(&ext_file, "inicial externo").unwrap();

        // 1. Vincular sin copiar al workspace
        let (ref_name, entry) = register_or_get_external_link(lyra_root.path(), &ext_file).unwrap();
        assert!(ref_name.starts_with(EXTERNAL_LINK_PREFIX));
        assert!(!ws_dir.join("config.txt").exists());
        assert_eq!(entry.canonical_path, fs::canonicalize(&ext_file).unwrap().to_string_lossy());

        // 2. Abrir y editar desde Lyra -> modifica el archivo original
        let (id1, content1, hash1) = open_external_note(lyra_root.path(), &ref_name).unwrap();
        assert_eq!(content1, "inicial externo");
        save_external_note_versioned(
            lyra_root.path(),
            &ref_name,
            &id1,
            &hash1,
            b"editado desde lyra",
        )
        .unwrap();
        assert_eq!(fs::read_to_string(&ext_file).unwrap(), "editado desde lyra");

        // 3. Modificar desde otro editor con temp + rename -> Lyra detecta y mantiene identidad
        let tmp = ext_dir.path().join(".config.txt.tmp");
        fs::write(&tmp, "editado por otro editor").unwrap();
        fs::rename(&tmp, &ext_file).unwrap();

        // Guardado con hash viejo debe rechazarse para no sobrescribir cambios externos
        assert!(save_external_note_versioned(
            lyra_root.path(),
            &ref_name,
            &id1,
            &hash1,
            b"sobrescritura obsoleta",
        )
        .is_err());
        assert_eq!(fs::read_to_string(&ext_file).unwrap(), "editado por otro editor");

        // Reabrir ("reinicio de Lyra"): apunta a la ruta original con el nuevo contenido y misma identidad
        let (id2, content2, hash2) = open_external_note(lyra_root.path(), &ref_name).unwrap();
        assert_eq!(id2, id1);
        assert_eq!(content2, "editado por otro editor");

        // 4. Guardar nuevamente desde Lyra
        save_external_note_versioned(lyra_root.path(), &ref_name, &id2, &hash2, b"final lyra").unwrap();
        assert_eq!(fs::read_to_string(&ext_file).unwrap(), "final lyra");

        // 5. Google Drive scanner sobre el workspace NO incluye archivos externos
        let scan = crate::gdrive::scanner::scan_local_complete(&ws_dir).unwrap();
        assert!(scan.notes.is_empty());

        // 6. Desvincular de Lyra NO borra el archivo físico original
        assert!(unlink_external_note(lyra_root.path(), &ref_name).unwrap());
        assert!(ext_file.exists());
        assert_eq!(fs::read_to_string(&ext_file).unwrap(), "final lyra");
    }

    #[test]
    fn external_files_from_different_dirs_reconcile_renames_and_handle_missing_or_readonly() {
        let lyra_root = tempdir().unwrap();
        let dir_a = tempdir().unwrap();
        let dir_b = tempdir().unwrap();

        let file_a = dir_a.path().join("notas.txt");
        let file_b = dir_b.path().join("notas.txt");
        fs::write(&file_a, "contenido A").unwrap();
        fs::write(&file_b, "contenido B").unwrap();

        let (ref_a, _) = register_or_get_external_link(lyra_root.path(), &file_a).unwrap();
        let (ref_b, _) = register_or_get_external_link(lyra_root.path(), &file_b).unwrap();
        assert_ne!(ref_a, ref_b);
        assert_eq!(open_external_note(lyra_root.path(), &ref_a).unwrap().1, "contenido A");
        assert_eq!(open_external_note(lyra_root.path(), &ref_b).unwrap().1, "contenido B");

        // Renombrado externo de file_a en el mismo directorio -> reconciliación por inodo
        let file_a_renamed = dir_a.path().join("notas_renombradas.txt");
        fs::rename(&file_a, &file_a_renamed).unwrap();
        let (_, content_after_rename, _) = open_external_note(lyra_root.path(), &ref_a).unwrap();
        assert_eq!(content_after_rename, "contenido A");

        // Archivo desaparecido -> error claro
        fs::remove_file(&file_b).unwrap();
        assert!(!external_note_exists(lyra_root.path(), &ref_b).unwrap());
        let missing_err = open_external_note(lyra_root.path(), &ref_b).unwrap_err();
        assert!(missing_err.contains("no existe"));

        // Permisos insuficientes en Unix
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&file_a_renamed, fs::Permissions::from_mode(0o000)).unwrap();
            let perm_err = open_external_note(lyra_root.path(), &ref_a);
            fs::set_permissions(&file_a_renamed, fs::Permissions::from_mode(0o644)).unwrap();
            assert!(perm_err.is_err());
        }
    }

    #[tokio::test]
    async fn acceptance_test_real_fedora_paths_and_traces() {
        let lyra_root = tempdir().unwrap();
        let ws_dir = lyra_root.path().join("workspaces").join("local");
        fs::create_dir_all(&ws_dir).unwrap();

        let ext_dir = tempdir().unwrap();
        let orig_file = ext_dir.path().join("prueba-externa.txt");
        fs::write(&orig_file, "ORIGINAL").unwrap();

        // 1. Importar desde Lyra
        let batch = crate::importer::import_paths_with_root(
            lyra_root.path(),
            &ws_dir,
            &[orig_file.to_string_lossy().into_owned()],
        )
        .await;
        assert_eq!(batch.imported.len(), 1);
        let ref_name = &batch.imported[0].file_name;
        assert!(ref_name.starts_with(EXTERNAL_LINK_PREFIX));

        // 2. Ninguna copia dentro del workspace
        assert!(!ws_dir.join("prueba-externa.txt").exists());

        // 3. Abrir y guardar CAMBIO_LYRA desde Lyra
        let (id1, c1, h1) = open_external_note(lyra_root.path(), ref_name).unwrap();
        assert_eq!(c1, "ORIGINAL");
        save_external_note_versioned(lyra_root.path(), ref_name, &id1, &h1, b"CAMBIO_LYRA").unwrap();

        // 4. Leer directamente el archivo original desde el sistema de archivos
        assert_eq!(fs::read_to_string(&orig_file).unwrap(), "CAMBIO_LYRA");

        // 5. Modificar el archivo original desde otro editor (temp + rename) con CAMBIO_EXTERNO
        let tmp = ext_dir.path().join(".prueba-externa.txt.tmp");
        fs::write(&tmp, "CAMBIO_EXTERNO").unwrap();
        fs::rename(&tmp, &orig_file).unwrap();

        // 6. Lyra lee CAMBIO_EXTERNO manteniendo la misma identidad
        let (id2, c2, h2) = open_external_note(lyra_root.path(), ref_name).unwrap();
        assert_eq!(id2, id1);
        assert_eq!(c2, "CAMBIO_EXTERNO");

        // 7. Volver a guardar desde Lyra y verificar que se modifica el mismo archivo original
        save_external_note_versioned(lyra_root.path(), ref_name, &id2, &h2, b"CAMBIO_LYRA_2").unwrap();
        assert_eq!(fs::read_to_string(&orig_file).unwrap(), "CAMBIO_LYRA_2");

        // 8. Simular reinicio: list_external_links sigue apuntando al archivo original
        let listed = list_external_links(lyra_root.path()).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].0, *ref_name);
        assert_eq!(listed[0].1.canonical_path, fs::canonicalize(&orig_file).unwrap().to_string_lossy());
        assert!(!ws_dir.join("prueba-externa.txt").exists());
    }

    #[test]
    fn get_all_external_watch_targets_returns_none_when_registry_is_locked() {
        let lyra_root = tempdir().unwrap();
        let ext_dir = tempdir().unwrap();
        let ext_file = ext_dir.path().join("nota.txt");
        fs::write(&ext_file, "hola").unwrap();

        let (ref_name, _) = register_or_get_external_link(lyra_root.path(), &ext_file).unwrap();

        let mut unlocked = None;
        for _ in 0..200 {
            if let Some(targets) = get_all_external_watch_targets(lyra_root.path()) {
                unlocked = Some(targets);
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        let unlocked = unlocked.expect("expected Some(targets) when registry lock is released");
        assert_eq!(unlocked.len(), 1);
        assert_eq!(unlocked[0].0, ref_name);

        let _guard = registry_lock().lock().unwrap_or_else(|p| p.into_inner());
        assert!(
            get_all_external_watch_targets(lyra_root.path()).is_none(),
            "must return None under lock contention so fallback watcher preserves previous entries"
        );
    }
}
