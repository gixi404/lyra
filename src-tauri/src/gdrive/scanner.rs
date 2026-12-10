#![allow(dead_code)]

use super::client::{verify_remote_ownership, DriveClient};
use super::sync::{has_supported_extension, is_safe_relative_path};
use super::types::{
    DeletionKind, DriveFileMetadata, OwnershipVerificationError, ProtocolCompatibility,
    ResourceKind, SkipReason, SkippedBackupItem, APP_PROP_ID, APP_PROP_KIND, APP_PROP_OWNER,
    APP_PROP_OWNER_VALUE,
};
use crate::workspace::WorkspaceState;
use md5::{Digest as Md5Digest, Md5};
use serde::Deserialize;
use sha2::Sha256;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

pub const MAX_BACKUP_FILE_BYTES: u64 = 20 * 1024 * 1024;
const STREAM_BUF_SIZE: usize = 64 * 1024;
const FOLDER_ID_FILE: &str = ".lyra_folder_id.json";

#[derive(Deserialize)]
struct FolderMarkerPeek {
    version: u32,
    id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalFolderEntry {
    pub rel_path: String,
    pub folder_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalNoteEntry {
    pub rel_path: String,
    pub note_id: Option<String>,
    pub sha256: String,
    pub md5: String,
    pub size: u64,
    pub mtime_ms: i64,
}

#[derive(Debug, Clone, Default)]
pub struct LocalWorkspaceScan {
    pub folders: BTreeMap<String, LocalFolderEntry>,
    pub notes: BTreeMap<String, LocalNoteEntry>,
    pub skipped: Vec<SkippedBackupItem>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConsistentIdentityLookup {
    Found {
        rel_path: String,
        sha256: Option<String>,
    },
    ConfirmedAbsent,
}

#[derive(Debug, Clone)]
pub struct VerifiedRemoteEntry {
    pub meta: DriveFileMetadata,
    pub rel_path: String,
    pub lyra_id: String,
    pub compat: ProtocolCompatibility,
}

#[derive(Debug, Clone, Default)]
pub struct RemoteWorkspaceScan {
    pub items_by_id: HashMap<String, DriveFileMetadata>,
    pub folders_by_id: BTreeMap<String, VerifiedRemoteEntry>,
    pub notes_by_id: BTreeMap<String, Vec<VerifiedRemoteEntry>>,
    pub meta_item: Option<VerifiedRemoteEntry>,
    pub tombstones_dir_id: Option<String>,
    pub tombstone_files: Vec<DriveFileMetadata>,
    pub read_only_incompatible: Vec<VerifiedRemoteEntry>,
    pub unsupported_items: Vec<(String, String)>,
    pub external_ignored: Vec<DriveFileMetadata>,
}

/// Calcula simultáneamente `SHA-256` y `MD5` en streaming (chunks de 64 KB),
/// sin usar `mtime` ni `size` para omitir lectura.
pub fn stream_file_hashes(path: &Path) -> Result<(String, String, u64, i64), String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|e| format!("No se pudo inspeccionar '{}': {e}", path.display()))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(format!("'{}' no es un archivo regular seguro", path.display()));
    }
    let size = meta.len();
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|st| st.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    let mut file = File::open(path)
        .map_err(|e| format!("No se pudo abrir '{}': {e}", path.display()))?;
    let mut sha = Sha256::new();
    let mut md5 = Md5::new();
    let mut buf = vec![0u8; STREAM_BUF_SIZE];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("Error leyendo '{}': {e}", path.display()))?;
        if n == 0 {
            break;
        }
        sha.update(&buf[..n]);
        md5.update(&buf[..n]);
    }
    let sha_hex = format!("{:x}", sha.finalize());
    let md5_hex = format!("{:x}", md5.finalize());
    Ok((sha_hex, md5_hex, size, mtime_ms))
}

fn read_folder_marker_if_valid(dir: &Path) -> Result<Option<String>, String> {
    let marker_path = dir.join(FOLDER_ID_FILE);
    match fs::symlink_metadata(&marker_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(format!("Marcador de carpeta inválido en '{}'", dir.display()));
            }
            let raw = fs::read(&marker_path)
                .map_err(|e| format!("No se pudo leer marcador '{}': {e}", marker_path.display()))?;
            let parsed: FolderMarkerPeek = serde_json::from_slice(&raw)
                .map_err(|e| format!("Marcador corrupto en '{}': {e}", marker_path.display()))?;
            if parsed.version != 1
                || parsed.id.len() != 32
                || !parsed.id.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err(format!("ID de carpeta inválido en '{}'", marker_path.display()));
            }
            Ok(Some(parsed.id))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Error inspeccionando marcador en '{}': {e}", dir.display())),
    }
}

/// Escaneo local completo y recursivo del workspace.
/// Política fail-closed: falla ante errores de E/S, permisos o symlinks inseguros en directorios.
pub fn scan_local_complete(ws_dir: &Path) -> Result<LocalWorkspaceScan, String> {
    scan_local_with_fast_filter(ws_dir, None)
}

/// Escaneo local completo con filtro rápido `(size, mtime_ms)` opcional:
/// si el archivo coincide en tamaño y `mtime` con `manifest_files`, reutiliza
/// `synced_sha256` y `synced_md5` sin releer ni recalcular hashes.
pub fn scan_local_with_fast_filter(
    ws_dir: &Path,
    manifest_files: Option<&BTreeMap<String, super::types::FileManifestEntry>>,
) -> Result<LocalWorkspaceScan, String> {
    let ws_meta = fs::symlink_metadata(ws_dir)
        .map_err(|e| format!("No se pudo inspeccionar workspace '{}': {e}", ws_dir.display()))?;
    if ws_meta.file_type().is_symlink() || !ws_meta.is_dir() {
        return Err("El directorio del workspace debe ser un directorio real".to_string());
    }

    let live_ids = crate::local_identity::list_live_identities(ws_dir)?;
    let mut id_by_rel: HashMap<String, String> = HashMap::new();
    for (note_id, rel) in live_ids {
        id_by_rel.insert(rel, note_id);
    }

    let mut scan = LocalWorkspaceScan::default();
    let mut stack: Vec<(PathBuf, String)> = vec![(ws_dir.to_path_buf(), String::new())];

    while let Some((dir_path, rel_prefix)) = stack.pop() {
        let entries = fs::read_dir(&dir_path)
            .map_err(|e| format!("Escaneo local incompleto en '{}': {e}", dir_path.display()))?;

        for entry_res in entries {
            let entry = entry_res
                .map_err(|e| format!("Entrada ilegible durante escaneo en '{}': {e}", dir_path.display()))?;
            let fname = entry
                .file_name()
                .into_string()
                .map_err(|_| format!("Nombre de archivo no UTF-8 en '{}'", dir_path.display()))?;
            let is_prefs_backup = rel_prefix.is_empty() && fname == super::types::LYRA_PREFERENCES_BACKUP_FILE;
            if fname.starts_with('.') && !is_prefs_backup {
                continue;
            }
            let rel_path = if rel_prefix.is_empty() {
                fname.clone()
            } else {
                format!("{rel_prefix}/{fname}")
            };
            let full_path = entry.path();
            let meta = fs::symlink_metadata(&full_path)
                .map_err(|e| format!("No se pudo inspeccionar '{rel_path}': {e}"))?;

            if meta.file_type().is_symlink() {
                return Err(format!(
                    "Escaneo local abortado: enlace simbólico no permitido en '{rel_path}'"
                ));
            }

            if meta.is_dir() {
                let folder_id = read_folder_marker_if_valid(&full_path)?;
                scan.folders.insert(
                    rel_path.clone(),
                    LocalFolderEntry {
                        rel_path: rel_path.clone(),
                        folder_id,
                    },
                );
                stack.push((full_path, rel_path));
            } else if meta.is_file() {
                if !is_prefs_backup && !has_supported_extension(&fname) {
                    scan.skipped.push(SkippedBackupItem {
                        rel_path,
                        reason: SkipReason::UnsupportedExtension,
                    });
                    continue;
                }
                if !is_prefs_backup && !is_safe_relative_path(&rel_path) {
                    scan.skipped.push(SkippedBackupItem {
                        rel_path,
                        reason: SkipReason::InvalidName,
                    });
                    continue;
                }
                let size = meta.len();
                if size > MAX_BACKUP_FILE_BYTES {
                    scan.skipped.push(SkippedBackupItem {
                        rel_path,
                        reason: SkipReason::TooLarge {
                            bytes: size,
                            limit_bytes: MAX_BACKUP_FILE_BYTES,
                        },
                    });
                    continue;
                }
                let mtime_ms = meta
                    .modified()
                    .ok()
                    .and_then(|st| st.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                let note_id = if is_prefs_backup {
                    Some(super::types::LYRA_PREFERENCES_BACKUP_LYRA_ID.to_string())
                } else {
                    id_by_rel.get(&rel_path).cloned()
                };
                let cached_entry = manifest_files.and_then(|mf| {
                    note_id
                        .as_ref()
                        .and_then(|nid| mf.get(nid))
                        .filter(|e| {
                            e.rel_path == rel_path
                                && e.synced_local_size == size
                                && e.synced_local_mtime == mtime_ms
                                && mtime_ms > 0
                        })
                });
                let (sha256, md5, actual_size, actual_mtime) = if let Some(entry) = cached_entry {
                    (
                        entry.synced_sha256.clone(),
                        entry.synced_md5.clone(),
                        entry.synced_local_size,
                        entry.synced_local_mtime,
                    )
                } else {
                    stream_file_hashes(&full_path)?
                };
                scan.notes.insert(
                    rel_path.clone(),
                    LocalNoteEntry {
                        rel_path,
                        note_id,
                        sha256,
                        md5,
                        size: actual_size,
                        mtime_ms: actual_mtime,
                    },
                );
            } else {
                return Err(format!("Entrada especial no soportada en '{rel_path}'"));
            }
        }
    }

    Ok(scan)
}

/// Búsqueda global consistente de `lyra_id` dentro de un workspace.
/// Mantiene `L1(read) -> L2.5(tree_gate.write)` y exige `epoch_before == epoch_after`
/// antes de confirmar ausencia. Falla cerrado ante errores de E/S o registro corrupto.
pub async fn find_local_identity_consistent(
    lyra_id: &str,
    kind: DeletionKind,
    gate: &tokio::sync::RwLock<WorkspaceState>,
    tree_gate: &tokio::sync::RwLock<()>,
) -> Result<ConsistentIdentityLookup, String> {
    let l1 = gate.read().await;
    let _l25 = tree_gate.write().await;
    let epoch_before = l1.epoch;
    let ws_dir = l1.workspace_dir.clone();

    let result = match kind {
        DeletionKind::File => {
            let live = crate::local_identity::list_live_identities(&ws_dir)?;
            let scan = scan_local_complete(&ws_dir)?;
            if let Some(rel_path) = live.get(lyra_id) {
                if let Some(entry) = scan.notes.get(rel_path) {
                    ConsistentIdentityLookup::Found {
                        rel_path: rel_path.clone(),
                        sha256: Some(entry.sha256.clone()),
                    }
                } else {
                    let candidate = ws_dir.join(rel_path);
                    if candidate.exists() {
                        let (sha, _, _, _) = stream_file_hashes(&candidate)?;
                        ConsistentIdentityLookup::Found {
                            rel_path: rel_path.clone(),
                            sha256: Some(sha),
                        }
                    } else {
                        return Err(format!(
                            "Índice de identidades desfasado para '{lyra_id}' en '{rel_path}'"
                        ));
                    }
                }
            } else {
                ConsistentIdentityLookup::ConfirmedAbsent
            }
        }
        DeletionKind::Folder => {
            let scan = scan_local_complete(&ws_dir)?;
            if let Some(folder) = scan
                .folders
                .values()
                .find(|f| f.folder_id.as_deref() == Some(lyra_id))
            {
                ConsistentIdentityLookup::Found {
                    rel_path: folder.rel_path.clone(),
                    sha256: None,
                }
            } else {
                ConsistentIdentityLookup::ConfirmedAbsent
            }
        }
    };

    let epoch_after = l1.epoch;
    if epoch_after != epoch_before {
        return Err("WORKSPACE_EPOCH_CHANGED_DURING_SCAN".to_string());
    }

    Ok(result)
}

/// Escaneo remoto BFS completo bajo la raíz verificada dentro del ámbito `drive.file`.
/// Si falla cualquier carpeta intermedia, aborta completo (`INCOMPLETE_REMOTE_SCAN`).
pub async fn scan_remote_complete(
    client: &DriveClient,
    token: &str,
    root_drive_id: &str,
    account_key: &str,
) -> Result<RemoteWorkspaceScan, String> {
    let mut scan = RemoteWorkspaceScan::default();
    let mut queue: VecDeque<(String, String)> = VecDeque::new();
    let mut visited_folders: HashSet<String> = HashSet::new();

    queue.push_back((root_drive_id.to_string(), String::new()));

    while let Some((parent_drive_id, parent_rel)) = queue.pop_front() {
        if !visited_folders.insert(parent_drive_id.clone()) {
            continue;
        }
        let children = client
            .list_children_in_folder(token, &parent_drive_id)
            .await
            .map_err(|e| format!("INCOMPLETE_REMOTE_SCAN: fallo listando '{parent_drive_id}': {e}"))?;

        for child in &children {
            scan.items_by_id.insert(child.id.clone(), child.clone());
        }

        for child in children {
            let Some(ref props) = child.app_properties else {
                scan.external_ignored.push(child);
                continue;
            };
            if props.get(APP_PROP_OWNER).map(String::as_str) != Some(APP_PROP_OWNER_VALUE) {
                scan.external_ignored.push(child);
                continue;
            }
            let kind_str = props.get(APP_PROP_KIND).map(String::as_str).unwrap_or("");
            let expected_kind = match kind_str {
                "folder" => ResourceKind::Folder,
                "note" => ResourceKind::Note,
                "meta" => ResourceKind::Meta,
                "tombstones_dir" => ResourceKind::TombstonesDir,
                _ => {
                    scan.external_ignored.push(child);
                    continue;
                }
            };

            if parent_drive_id == root_drive_id && expected_kind == ResourceKind::TombstonesDir {
                match verify_remote_ownership(
                    &child,
                    account_key,
                    ResourceKind::TombstonesDir,
                    None,
                    None,
                    Some(root_drive_id),
                    &scan.items_by_id,
                ) {
                    Ok(_) => {
                        scan.tombstones_dir_id = Some(child.id.clone());
                        let tomb_children = client
                            .list_children_in_folder(token, &child.id)
                            .await
                            .map_err(|e| format!("INCOMPLETE_REMOTE_SCAN: fallo listando tombstones: {e}"))?;
                        scan.tombstone_files.extend(tomb_children);
                    }
                    Err(e) => {
                        scan.unsupported_items.push((child.id.clone(), e.to_string()));
                    }
                }
                continue;
            }

            let compat = match verify_remote_ownership(
                &child,
                account_key,
                expected_kind,
                None,
                None,
                Some(root_drive_id),
                &scan.items_by_id,
            ) {
                Ok(c) => c,
                Err(OwnershipVerificationError::ProtocolUnsupported(reason)) => {
                    scan.unsupported_items.push((child.id.clone(), reason));
                    continue;
                }
                Err(_) => {
                    scan.external_ignored.push(child);
                    continue;
                }
            };

            let lyra_id = props.get(APP_PROP_ID).cloned().unwrap_or_default();
            let rel_path = if parent_rel.is_empty() {
                child.name.clone()
            } else {
                format!("{parent_rel}/{}", child.name)
            };

            let entry = VerifiedRemoteEntry {
                meta: child.clone(),
                rel_path: rel_path.clone(),
                lyra_id: lyra_id.clone(),
                compat: compat.clone(),
            };

            if matches!(compat, ProtocolCompatibility::ReadOnlyIncompatible { .. }) {
                scan.read_only_incompatible.push(entry.clone());
            }

            match expected_kind {
                ResourceKind::Folder => {
                    scan.folders_by_id.insert(lyra_id, entry);
                    queue.push_back((child.id.clone(), rel_path));
                }
                ResourceKind::Note => {
                    scan.notes_by_id.entry(lyra_id).or_default().push(entry);
                }
                ResourceKind::Meta => {
                    scan.meta_item = Some(entry);
                }
                _ => {}
            }
        }
    }

    Ok(scan)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gdrive::types::{APP_PROP_ACCT, APP_PROP_MIN_R, APP_PROP_MIN_W, APP_PROP_PROTO};
    use tempfile::TempDir;

    #[test]
    fn test_stream_hashes_detects_edit_with_same_size_and_same_mtime() {
        let dir = TempDir::new().unwrap();
        let file_path = dir.path().join("nota.md");
        fs::write(&file_path, b"aaa").unwrap();
        let mtime = fs::metadata(&file_path).unwrap().modified().unwrap();
        let (sha1, md5_1, s1, _) = stream_file_hashes(&file_path).unwrap();

        // Sobrescribir con mismo tamaño y restaurar exactamente el mismo mtime
        fs::write(&file_path, b"bbb").unwrap();
        File::options()
            .write(true)
            .open(&file_path)
            .unwrap()
            .set_modified(mtime)
            .unwrap();

        let (sha2, md5_2, s2, _) = stream_file_hashes(&file_path).unwrap();
        assert_eq!(s1, s2);
        assert_ne!(sha1, sha2);
        assert_ne!(md5_1, md5_2);
    }

    #[test]
    fn test_scan_local_complete_reports_too_large_and_rejects_symlink() {
        let dir = TempDir::new().unwrap();
        let big = dir.path().join("grande.txt");
        let f = File::create(&big).unwrap();
        f.set_len(MAX_BACKUP_FILE_BYTES + 1).unwrap();
        fs::write(dir.path().join("ok.md"), b"hola").unwrap();

        let scan = scan_local_complete(dir.path()).unwrap();
        assert!(scan.notes.contains_key("ok.md"));
        assert!(scan.skipped.iter().any(|s| {
            s.rel_path == "grande.txt" && matches!(s.reason, SkipReason::TooLarge { .. })
        }));

        #[cfg(unix)]
        {
            let outside = dir.path().join("ok.md");
            std::os::unix::fs::symlink(&outside, dir.path().join("sym.md")).unwrap();
            assert!(scan_local_complete(dir.path()).is_err());
        }
    }

    #[tokio::test]
    async fn test_find_local_identity_consistent_finds_moved_note() {
        let dir = TempDir::new().unwrap();
        fs::create_dir_all(dir.path().join("Sub")).unwrap();
        fs::write(dir.path().join("Sub/movida.md"), b"contenido intacto").unwrap();
        let (note_id, _) =
            crate::local_identity::open_note(dir.path(), "Sub/movida.md").unwrap();
        let expected_sha = crate::local_identity::content_sha256(b"contenido intacto");

        let gate = tokio::sync::RwLock::new(WorkspaceState {
            workspace_id: "local".into(),
            workspace_dir: dir.path().to_path_buf(),
            workspace_rel: "workspaces/local".into(),
            account_sub: None,
            epoch: 7,
        });
        let tree_gate = tokio::sync::RwLock::new(());

        let found = find_local_identity_consistent(&note_id, DeletionKind::File, &gate, &tree_gate)
            .await
            .unwrap();
        assert_eq!(
            found,
            ConsistentIdentityLookup::Found {
                rel_path: "Sub/movida.md".into(),
                sha256: Some(expected_sha),
            }
        );

        let absent = find_local_identity_consistent("00000000000000000000000000000000", DeletionKind::File, &gate, &tree_gate)
            .await
            .unwrap();
        assert_eq!(absent, ConsistentIdentityLookup::ConfirmedAbsent);
    }

    #[tokio::test]
    async fn test_scan_remote_complete_aborts_on_subfolder_error_and_classifies_protocols() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let base_url = format!("http://127.0.0.1:{port}");

        let handle = std::thread::spawn(move || {
            // 1. Escaneo que falla en la subcarpeta -> debe abortar todo el escaneo
            if let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_secs(5)) {
                let body = serde_json::json!({
                    "files": [{
                        "id": "d_sub", "name": "Sub", "mimeType": "application/vnd.google-apps.folder",
                        "parents": ["d_root"],
                        "appProperties": {
                            APP_PROP_OWNER: APP_PROP_OWNER_VALUE,
                            APP_PROP_KIND: "folder",
                            APP_PROP_ID: "f_id_1",
                            APP_PROP_ACCT: "acct_a",
                            APP_PROP_PROTO: "3"
                        }
                    }]
                }).to_string();
                let _ = req.respond(tiny_http::Response::from_string(body));
            }
            while let Ok(Some(req)) = server.recv_timeout(std::time::Duration::from_millis(400)) {
                let _ = req.respond(tiny_http::Response::from_string("err").with_status_code(500));
            }
        });

        let client = DriveClient::new_with_base_url(base_url).unwrap();
        let err = scan_remote_complete(&client, "tok", "d_root", "acct_a")
            .await
            .unwrap_err();
        assert!(err.contains("INCOMPLETE_REMOTE_SCAN"));
        let _ = handle.join();

        // 2. Escaneo completo con mezcla de protocolos
        let server2 = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port2 = server2.server_addr().to_ip().unwrap().port();
        let base_url2 = format!("http://127.0.0.1:{port2}");
        let handle2 = std::thread::spawn(move || {
            if let Ok(Some(req)) = server2.recv_timeout(std::time::Duration::from_secs(5)) {
                let body = serde_json::json!({
                    "files": [
                        {
                            "id": "n_ro", "name": "ro.md", "mimeType": "text/markdown", "parents": ["d_root2"],
                            "appProperties": {
                                APP_PROP_OWNER: APP_PROP_OWNER_VALUE, APP_PROP_KIND: "note",
                                APP_PROP_ID: "id_ro", APP_PROP_ACCT: "acct_a",
                                APP_PROP_PROTO: "4", APP_PROP_MIN_R: "3", APP_PROP_MIN_W: "4"
                            }
                        },
                        {
                            "id": "n_unsup", "name": "fut.md", "mimeType": "text/markdown", "parents": ["d_root2"],
                            "appProperties": {
                                APP_PROP_OWNER: APP_PROP_OWNER_VALUE, APP_PROP_KIND: "note",
                                APP_PROP_ID: "id_fut", APP_PROP_ACCT: "acct_a",
                                APP_PROP_PROTO: "5", APP_PROP_MIN_R: "5", APP_PROP_MIN_W: "5"
                            }
                        }
                    ]
                }).to_string();
                let _ = req.respond(tiny_http::Response::from_string(body));
            }
        });

        let client2 = DriveClient::new_with_base_url(base_url2).unwrap();
        let scan2 = scan_remote_complete(&client2, "tok", "d_root2", "acct_a").await.unwrap();
        assert_eq!(scan2.read_only_incompatible.len(), 1);
        assert_eq!(scan2.unsupported_items.len(), 1);
        let _ = handle2.join();
    }
}
