#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
use std::process::Command;
use std::path::Path;
use std::time::UNIX_EPOCH;
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tauri::Manager;

mod default_app;
mod drafts;
mod external_links;
mod folders;
mod gdrive;
mod importer;
mod local_identity;
mod native_updater;
mod pdf_export;
mod quick_note_shortcut;
mod search;
mod spellcheck;
mod tts;
#[cfg(lyra_voice)]
mod voice;
mod watcher;
mod workspace;

#[derive(Default, Clone)]
pub struct PendingOpenFiles(pub Arc<Mutex<Vec<String>>>);

#[tauri::command]
fn get_pending_open_files(state: tauri::State<'_, PendingOpenFiles>) -> Vec<String> {
    let mut lock = state.0.lock().unwrap_or_else(|p| p.into_inner());
    let files = lock.clone();
    lock.clear();
    files
}

// Instrumentación temporal de scroll eliminada: sin comandos IPC ni escritura en /tmp.


fn resolve_lyra_root(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let documents = app
        .path()
        .document_dir()
        .map_err(|e| format!("Could not resolve Documents: {e}"))?;
    Ok(documents.join("lyra"))
}

#[tauri::command]
async fn import_external_files(
    app: tauri::AppHandle,
    paths: Vec<String>,
    expected_workspace_epoch: Option<u64>,
) -> Result<importer::ImportBatchResult, String> {
    let ws = workspace::acquire_workspace_mutation(&app, expected_workspace_epoch).await?;
    let _tree_guard = workspace::tree_mutation_gate().read().await;
    let lyra_dir = ws.workspace_dir.clone();
    let lyra_root = resolve_lyra_root(&app)?;

    Ok(importer::import_paths_with_root(&lyra_root, &lyra_dir, &paths).await)
}

#[tauri::command]
fn open_default_apps_settings() -> Result<default_app::DefaultAppSettingsResult, String> {
    default_app::open_default_apps_settings()
}

#[tauri::command]
fn get_default_app_status() -> Result<default_app::DefaultAppStatusResult, String> {
    default_app::get_default_app_status()
}

#[tauri::command]
fn get_platform_os() -> String {
    default_app::get_os_name().to_string()
}


#[derive(serde::Serialize)]
struct NoteStats {
    mtime: u128,
    birthtime: u128,
}

#[derive(serde::Serialize)]
struct NoteListing {
    files: Vec<String>,
    stats: std::collections::HashMap<String, NoteStats>,
    folders: Vec<String>,
    warnings: Vec<String>,
}

fn timestamp_ms(value: Option<std::time::SystemTime>) -> u128 {
    value.and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis()).unwrap_or(0)
}

fn list_note_files_with_stats_at(dir: &Path) -> Result<NoteListing, String> {
    let mut listing = NoteListing { files: Vec::new(), stats: std::collections::HashMap::new(), folders: Vec::new(), warnings: Vec::new() };

    if !dir.exists() {
        return Err(format!("Could not list notes: directory '{}' does not exist", dir.display()));
    }

    let root_canonical = dir
        .canonicalize()
        .map_err(|e| format!("Could not inspect notes folder: {e}"))?;

    let mut visited_dirs: std::collections::HashSet<std::path::PathBuf> = std::collections::HashSet::new();
    visited_dirs.insert(root_canonical.clone());

    let mut queue = std::collections::VecDeque::new();
    queue.push_back((dir.to_path_buf(), String::new()));

    while let Some((current_dir, rel_prefix)) = queue.pop_front() {
        let entries = match std::fs::read_dir(&current_dir) {
            Ok(e) => e,
            Err(_err) => {
                listing.warnings.push(format!("Cannot read directory: {}", current_dir.display()));
                #[cfg(debug_assertions)]
                eprintln!("[list_notes] Skipping unreadable directory '{}': {_err}", current_dir.display());
                continue;
            }
        };

        let mut dir_entries = Vec::new();
        for entry in entries {
            match entry {
                Ok(e) => dir_entries.push(e),
                Err(_err) => {
                    listing.warnings.push(format!("Cannot read an entry in: {}", current_dir.display()));
                    #[cfg(debug_assertions)]
                    eprintln!("[list_notes] Skipping unreadable entry in '{}': {_err}", current_dir.display());
                }
            }
        }
        dir_entries.sort_by_key(|e| e.file_name());

        for entry in dir_entries {
            let file_name = match entry.file_name().into_string() {
                Ok(name) => name,
                Err(raw) => {
                    listing.warnings.push(format!("Skipped an entry with a non-UTF-8 name in: {} ({raw:?})", current_dir.display()));
                    continue;
                }
            };

            // Ignorar archivos y directorios ocultos (.git, .gdrive, .tmp_save_*, etc.)
            if file_name.starts_with('.') {
                continue;
            }

            let file_type = match entry.file_type() {
                Ok(ft) => ft,
                Err(_) => {
                    listing.warnings.push(format!("Cannot inspect the entry '{file_name}' in: {}", current_dir.display()));
                    continue;
                }
            };

            let entry_path = entry.path();

            if file_type.is_dir() {
                if let Ok(canonical_dir) = entry_path.canonicalize() {
                    if canonical_dir.starts_with(&root_canonical) && visited_dirs.insert(canonical_dir) {
                        let next_prefix = if rel_prefix.is_empty() {
                            file_name
                        } else {
                            format!("{rel_prefix}/{file_name}")
                        };
                        listing.folders.push(next_prefix.clone());
                        queue.push_back((entry_path, next_prefix));
                    }
                }
            } else if file_type.is_file() {
                let rel_path = if rel_prefix.is_empty() {
                    file_name.clone()
                } else {
                    format!("{rel_prefix}/{file_name}")
                };

                if !gdrive::sync::has_supported_extension(&file_name)
                    && !local_identity::is_registered_note(dir, &rel_path)
                {
                    continue;
                }

                let stats = match entry.metadata() {
                    Ok(metadata) => {
                        let mtime = timestamp_ms(metadata.modified().ok());
                        let birthtime = metadata
                            .created()
                            .ok()
                            .map(|time| timestamp_ms(Some(time)))
                            .unwrap_or(mtime);
                        NoteStats { mtime, birthtime }
                    }
                    Err(_) => NoteStats { mtime: 0, birthtime: 0 },
                };

                listing.stats.insert(rel_path.clone(), stats);
                listing.files.push(rel_path);
            }
        }
    }

    listing.files.sort();
    listing.folders.sort();
    Ok(listing)
}

#[tauri::command]
async fn list_note_files_with_stats(app: tauri::AppHandle) -> Result<NoteListing, String> {
    let ws = workspace::acquire_workspace_read(&app, None).await?;
    let dir = ws.workspace_dir.clone();
    let documents = app.path().document_dir()
        .map_err(|e| format!("Could not resolve Documents: {e}"))?;
    gdrive::sync::ensure_safe_base_dir(&dir)?;
    let allowed = documents.canonicalize().map_err(|e| format!("Could not inspect Documents: {e}"))?;
    let actual = dir.canonicalize().map_err(|e| format!("Could not inspect notes folder: {e}"))?;
    if !actual.starts_with(&allowed) {
        return Err("Notes folder is outside Documents".to_string());
    }
    {
        let _guard = gdrive::sync::MANIFEST_LOCK.lock().await;
        gdrive::recover_local_delete_at(&dir)?;
        local_identity::recover_save(&dir)?;
        folders::recover_move_at(&dir)?;
    }
    let mut listing = tokio::task::spawn_blocking(move || list_note_files_with_stats_at(&dir)).await
        .map_err(|e| format!("Could not finish note listing: {e}"))??;
    if let Ok(lyra_root) = resolve_lyra_root(&app) {
        if let Ok(ext_links) = external_links::list_external_links(&lyra_root) {
            for (ref_name, _entry, mtime, birthtime) in ext_links {
                listing.stats.insert(ref_name.clone(), NoteStats { mtime, birthtime });
                listing.files.push(ref_name);
            }
        }
    }
    Ok(listing)
}

fn is_path_allowed(target: &std::path::Path, allowed_base: &std::path::Path) -> bool {
    if let (Ok(canonical_target), Ok(canonical_base)) =
        (target.canonicalize(), allowed_base.canonicalize())
    {
        canonical_target.starts_with(canonical_base) && canonical_target.is_dir()
    } else {
        false
    }
}

#[tauri::command]
async fn open_folder(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let ws = workspace::acquire_workspace_read(&app, None).await?;
    let path_buf = std::path::PathBuf::from(&path);
    if !path_buf.exists() || !path_buf.is_dir() {
        return Err("Path does not exist or is not a directory".to_string());
    }

    let documents_dir = app
        .path()
        .document_dir()
        .map_err(|e| format!("Could not resolve documents directory: {e}"))?;
    let allowed_lyra = documents_dir.join("lyra");
    let allowed_ws = &ws.workspace_dir;
    let allowed_downloads = app.path().download_dir().ok();

    let is_allowed = is_path_allowed(&path_buf, allowed_ws)
        || is_path_allowed(&path_buf, &allowed_lyra)
        || allowed_downloads
            .as_ref()
            .map(|d| is_path_allowed(&path_buf, d))
            .unwrap_or(false);

    if !is_allowed {
        return Err("Access denied: path is outside authorized folders".to_string());
    }

    let canonical_path = path_buf
        .canonicalize()
        .map_err(|e| format!("Could not canonicalize path: {e}"))?;

    match std::env::consts::OS {
        "windows" => {
            Command::new("explorer")
                .arg(&canonical_path)
                .spawn()
                .map_err(|e: std::io::Error| e.to_string())?;
            Ok(())
        }
        "macos" => {
            let status = Command::new("open")
                .arg(&canonical_path)
                .status()
                .map_err(|e: std::io::Error| e.to_string())?;

            if status.success() {
                Ok(())
            } else {
                Err(format!(
                    "Failed to open folder on macOS (exit status: {status})"
                ))
            }
        }
        "linux" => {
            if let Ok(xdg_status) = Command::new("xdg-open").arg(&canonical_path).status() {
                if xdg_status.success() {
                    return Ok(());
                }
            }

            match Command::new("gio").arg("open").arg(&canonical_path).status() {
                Ok(gio_status) if gio_status.success() => Ok(()),
                Ok(gio_status) => Err(format!(
                    "Failed to open folder on Linux (gio open exit status: {gio_status})"
                )),
                Err(e) => Err(format!("Failed to open folder on Linux: {e}")),
            }
        }
        os => Err(format!("Unsupported OS for open_folder: {os}")),
    }
}

#[tauri::command]
async fn open_github_release(version: String) -> Result<(), String> {
    let trimmed = version.trim().trim_start_matches(['v', 'V']);
    if trimmed.is_empty()
        || trimmed.len() > 32
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
    {
        return Err("Invalid release version".to_string());
    }

    let url = format!("https://github.com/gixi404/lyra/releases/tag/v{trimmed}");

    match std::env::consts::OS {
        "windows" => {
            Command::new("rundll32")
                .args(["url.dll,FileProtocolHandler", &url])
                .spawn()
                .map_err(|e| format!("Failed to open release URL on Windows: {e}"))?;
            Ok(())
        }
        "macos" => {
            Command::new("open")
                .arg(&url)
                .spawn()
                .map_err(|e| format!("Failed to open release URL on macOS: {e}"))?;
            Ok(())
        }
        "linux" => {
            if Command::new("xdg-open").arg(&url).spawn().is_ok() {
                return Ok(());
            }
            Command::new("gio")
                .args(["open", &url])
                .spawn()
                .map_err(|e| format!("Failed to open release URL on Linux: {e}"))?;
            Ok(())
        }
        os => Err(format!("Unsupported OS for open_github_release: {os}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn detects_minimized_flag_in_args() {
        assert!(has_minimized_arg(["lyra", "--minimized"]));
        assert!(has_minimized_arg(["--minimized"]));
        assert!(!has_minimized_arg(["lyra"]));
        assert!(!has_minimized_arg(["lyra", "--minimized=true"]));
        assert!(!has_minimized_arg(["lyra", "notes/hello.txt"]));
    }

    #[cfg(unix)]
    #[test]
    fn list_notes_reports_non_utf8_and_unreadable_entries_instead_of_hiding_them() {
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("lyra_listing_warn_{}", rand::random::<u64>()));
        fs::create_dir_all(dir.join("locked")).unwrap();
        fs::write(dir.join("visible.md"), "ok").unwrap();
        fs::write(dir.join("locked/inside.md"), "hidden by permissions").unwrap();
        let bad_name = std::ffi::OsStr::from_bytes(b"bad-\xff-name.md");
        // macOS (APFS/HFS+) rejects non-UTF-8 file names with EILSEQ, so only
        // assert the non-UTF-8 listing warning on filesystems that allow them.
        let non_utf8_created = match fs::write(dir.join(bad_name), "non utf8") {
            Ok(()) => true,
            Err(err) if err.raw_os_error() == Some(libc::EILSEQ) => false,
            Err(err) => panic!("failed to create non-UTF-8 note fixture: {err}"),
        };
        fs::set_permissions(dir.join("locked"), fs::Permissions::from_mode(0o000)).unwrap();
        let listed = list_note_files_with_stats_at(&dir).unwrap();
        // Restore permissions first so cleanup always succeeds.
        fs::set_permissions(dir.join("locked"), fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(listed.files, vec!["visible.md".to_string()]);
        if non_utf8_created {
            assert!(listed.warnings.iter().any(|w| w.contains("non-UTF-8")), "{:?}", listed.warnings);
        }
        let running_as_root = unsafe { libc::geteuid() } == 0;
        if !running_as_root {
            assert!(listed.warnings.iter().any(|w| w.contains("Cannot read directory")), "{:?}", listed.warnings);
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn list_notes_batches_metadata_and_ignores_internal_files() {
        let dir = std::env::temp_dir().join(format!("lyra_listing_{}", rand::random::<u64>()));
        fs::create_dir_all(&dir).unwrap();
        assert!(list_note_files_with_stats_at(&dir).unwrap().files.is_empty());
        for index in 0..1000 {
            fs::write(dir.join(format!("note-{index}.txt")), "sample").unwrap();
        }
        fs::write(dir.join("canción.md"), "sample").unwrap();
        fs::write(dir.join(".gdrive_manifest.json"), "private").unwrap();
        fs::write(dir.join("image.png"), "private").unwrap();
        fs::create_dir(dir.join("folder.md")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(dir.join("note-0.txt"), dir.join("linked.md")).unwrap();
        let listed = list_note_files_with_stats_at(&dir).unwrap();
        assert_eq!(listed.files.len(), 1001);
        assert_eq!(listed.stats.len(), 1001);
        assert!(listed.files.contains(&"canción.md".to_string()));
        assert!(!listed.files.contains(&".gdrive_manifest.json".to_string()));
        assert!(!listed.files.contains(&"linked.md".to_string()));
        assert!(listed.stats["canción.md"].mtime > 0);
        fs::rename(dir.join("note-0.txt"), dir.join("renamed.md")).unwrap();
        fs::remove_file(dir.join("note-1.txt")).unwrap();
        let updated = list_note_files_with_stats_at(&dir).unwrap();
        assert_eq!(updated.files.len(), 1000);
        assert!(updated.files.contains(&"renamed.md".to_string()));
        assert!(!updated.files.contains(&"note-0.txt".to_string()));
        assert!(!updated.files.contains(&"note-1.txt".to_string()));
        fs::write(dir.join("new.md"), "sample").unwrap();
        assert!(list_note_files_with_stats_at(&dir).unwrap().files.contains(&"new.md".to_string()));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn list_notes_reports_missing_directory() {
        let dir = std::env::temp_dir().join(format!("lyra_missing_{}", rand::random::<u64>()));
        assert!(list_note_files_with_stats_at(&dir).is_err());
    }

    #[test]
    fn autosave_refuses_missing_old_path_after_move() {
        let dir = std::env::temp_dir().join(format!("lyra_moved_save_{}", rand::random::<u64>()));
        fs::create_dir(&dir).unwrap();
        let old = dir.join("old.md");
        let moved = dir.join("moved.md");
        fs::write(&old, "preserved").unwrap();
        let (identity, _) = local_identity::open_note(&dir, "old.md").unwrap();
        fs::rename(&old, &moved).unwrap();
        assert!(local_identity::save_note(&dir, "old.md", &identity, b"pending").is_err());
        assert_eq!(fs::read_to_string(&moved).unwrap(), "preserved");
        assert!(!old.exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn local_listing_does_not_depend_on_archive_or_drive_state() {
        let dir = std::env::temp_dir().join(format!("lyra_local_listing_{}", rand::random::<u64>()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("Local.md"), "fictional note").unwrap();
        fs::write(dir.join(".lyra_archive_state.json"), "{invalid").unwrap();
        assert!(gdrive::archive::projection(&dir, None).is_err());
        let listed = list_note_files_with_stats_at(&dir).unwrap();
        assert_eq!(listed.files, ["Local.md"]);
        assert!(listed.stats.contains_key("Local.md"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn test_is_path_allowed_valid_subdir() {
        let temp_base = std::env::temp_dir().join("lyra_test_base");
        let temp_sub = temp_base.join("notes");
        let _ = fs::create_dir_all(&temp_sub);

        assert!(is_path_allowed(&temp_base, &temp_base));
        assert!(is_path_allowed(&temp_sub, &temp_base));

        let _ = fs::remove_dir_all(&temp_base);
    }

    #[test]
    fn test_is_path_allowed_outside() {
        let temp_base = std::env::temp_dir().join("lyra_test_base2");
        let temp_outside = std::env::temp_dir().join("lyra_test_outside");
        let _ = fs::create_dir_all(&temp_base);
        let _ = fs::create_dir_all(&temp_outside);

        assert!(!is_path_allowed(&temp_outside, &temp_base));

        let _ = fs::remove_dir_all(&temp_base);
        let _ = fs::remove_dir_all(&temp_outside);
    }

    #[test]
    fn test_is_path_allowed_path_traversal() {
        let temp_base = std::env::temp_dir().join("lyra_test_traversal");
        let temp_sub = temp_base.join("notes");
        let _ = fs::create_dir_all(&temp_sub);

        let escape_path = temp_sub.join("../../..");
        assert!(!is_path_allowed(&escape_path, &temp_base));

        let _ = fs::remove_dir_all(&temp_base);
    }

    #[test]
    fn test_is_path_allowed_prefix_trick() {
        let temp_base = std::env::temp_dir().join("lyra_test_pref");
        let temp_evil = std::env::temp_dir().join("lyra_test_pref_evil");
        let _ = fs::create_dir_all(&temp_base);
        let _ = fs::create_dir_all(&temp_evil);

        assert!(!is_path_allowed(&temp_evil, &temp_base));

        let _ = fs::remove_dir_all(&temp_base);
        let _ = fs::remove_dir_all(&temp_evil);
    }

    #[test]
    fn test_is_path_allowed_file_rejected() {
        let temp_base = std::env::temp_dir().join("lyra_test_file");
        let temp_file = temp_base.join("note.txt");
        let _ = fs::create_dir_all(&temp_base);
        let _ = fs::write(&temp_file, "content");

        assert!(!is_path_allowed(&temp_file, &temp_base));

        let _ = fs::remove_dir_all(&temp_base);
    }

    #[cfg(unix)]
    #[test]
    fn test_is_path_allowed_symlink_escape() {
        use std::os::unix::fs::symlink;
        let temp_base = std::env::temp_dir().join("lyra_test_sym");
        let temp_outside = std::env::temp_dir().join("lyra_test_sym_out");
        let _ = fs::create_dir_all(&temp_base);
        let _ = fs::create_dir_all(&temp_outside);

        let symlink_path = temp_base.join("link_to_outside");
        let _ = symlink(&temp_outside, &symlink_path);

        assert!(!is_path_allowed(&symlink_path, &temp_base));

        let _ = fs::remove_dir_all(&temp_base);
        let _ = fs::remove_dir_all(&temp_outside);
    }

    #[test]
    fn test_is_path_allowed_nonexistent() {
        let temp_base = std::env::temp_dir().join("lyra_test_nonexistent_base");
        let temp_fake = temp_base.join("fake_dir_12345");
        let _ = fs::create_dir_all(&temp_base);

        assert!(!is_path_allowed(&temp_fake, &temp_base));

        let _ = fs::remove_dir_all(&temp_base);
    }

    #[test]
    fn test_validate_update_url_parser() {
        use native_updater::validate_update_url;

        // Valid URLs
        let valid_github = "https://github.com/gixi404/lyra/releases/download/v2.0.29/lyra-2.0.29-1.x86_64.rpm";
        assert!(validate_update_url(valid_github).is_ok());

        let valid_objects = "https://objects.githubusercontent.com/github-production-release-asset-2e65be/12345/lyra.rpm";
        assert!(validate_update_url(valid_objects).is_ok());

        // Actual GitHub Release Asset CDN host
        let valid_release_assets = "https://release-assets.githubusercontent.com/github-production-release-asset/800827602/7004a272-738c-4122-b941-adec16c0c530?sp=r&rscd=attachment";
        assert!(validate_update_url(valid_release_assets).is_ok());

        let valid_github_releases = "https://github-releases.githubusercontent.com/12345/asset.rpm";
        assert!(validate_update_url(valid_github_releases).is_ok());

        // Host spoofing attempts
        let spoofed_domain = "https://github.com.attacker.com/gixi404/lyra/releases/download/v2.0.29/lyra.rpm";
        let err1 = validate_update_url(spoofed_domain).unwrap_err();
        assert!(err1.contains("Host no autorizado"));

        let spoofed_objects = "https://evil-objects.githubusercontent.com/asset/lyra.rpm";
        let err2 = validate_update_url(spoofed_objects).unwrap_err();
        assert!(err2.contains("Host no autorizado"));

        // Arbitrary githubusercontent subdomains with "release" must NOT be allowed (closed whitelist)
        let spoofed_wildcard = "https://arbitrary-release.githubusercontent.com/asset/lyra.rpm";
        let err_wildcard = validate_update_url(spoofed_wildcard).unwrap_err();
        assert!(err_wildcard.contains("Host no autorizado"));

        // Empty path on CDN host
        let empty_path = "https://objects.githubusercontent.com/";
        let err_empty = validate_update_url(empty_path).unwrap_err();
        assert!(err_empty.contains("Ruta vacía no permitida"));

        // Insecure scheme
        let http_url = "http://github.com/gixi404/lyra/releases/download/v2.0.29/lyra.rpm";
        let err3 = validate_update_url(http_url).unwrap_err();
        assert!(err3.contains("esquema debe ser estrictamente HTTPS"));

        // Wrong repository on github.com
        let foreign_repo = "https://github.com/malicious/fork/releases/download/v2.0.29/lyra.rpm";
        let err4 = validate_update_url(foreign_repo).unwrap_err();
        assert!(err4.contains("Ruta no permitida"));

        // Malformed URL
        assert!(validate_update_url("not a valid url").is_err());
    }

    #[test]
    fn test_validate_native_update_request_valid() {
        let url_rpm = "https://github.com/gixi404/lyra/releases/download/v2.0.29/lyra-2.0.29-1.x86_64.rpm";
        let sig = "untrusted comment: signature\nRWRi...";
        let res_rpm = validate_native_update_request(url_rpm, sig, "rpm", native_updater::InstallationFormat::Rpm);
        assert_eq!(res_rpm.unwrap(), native_updater::InstallationFormat::Rpm);

        let url_deb = "https://github.com/gixi404/lyra/releases/download/v2.0.29/lyra_2.0.29_amd64.deb";
        let res_deb = validate_native_update_request(url_deb, sig, "deb", native_updater::InstallationFormat::Deb);
        assert_eq!(res_deb.unwrap(), native_updater::InstallationFormat::Deb);

        // Also allows GitHub redirected objects domain
        let url_obj = "https://objects.githubusercontent.com/github-production-release-asset-2e65be/12345/lyra.rpm";
        let res_obj = validate_native_update_request(url_obj, sig, "rpm", native_updater::InstallationFormat::Rpm);
        assert_eq!(res_obj.unwrap(), native_updater::InstallationFormat::Rpm);
    }

    #[test]
    fn test_validate_native_update_request_disallowed_urls() {
        let sig = "some_valid_looking_signature";
        let invalid_urls = [
            "http://github.com/gixi404/lyra/releases/download/v2.0.29/lyra.rpm",
            "https://attacker.com/malicious.rpm",
            "file:///tmp/malicious.rpm",
            "https://github.com/otherrepo/lyra/releases/download/v2.0.29/lyra.rpm",
            "https://github.com.evil.com/gixi404/lyra/releases/download/v2.0.29/lyra.rpm",
            "javascript:alert(1)",
        ];

        for url in invalid_urls {
            let res = validate_native_update_request(url, sig, "rpm", native_updater::InstallationFormat::Rpm);
            assert!(res.is_err(), "URL must be rejected: {url}");
        }
    }

    #[test]
    fn test_validate_native_update_request_empty_signature() {
        let url = "https://github.com/gixi404/lyra/releases/download/v2.0.29/lyra.rpm";
        let res_empty = validate_native_update_request(url, "", "rpm", native_updater::InstallationFormat::Rpm);
        assert!(res_empty.is_err());
        assert!(res_empty.unwrap_err().contains("Firma criptográfica vacía"));

        let res_whitespace = validate_native_update_request(url, "   \n\t ", "rpm", native_updater::InstallationFormat::Rpm);
        assert!(res_whitespace.is_err());
        assert!(res_whitespace.unwrap_err().contains("Firma criptográfica vacía"));
    }

    #[test]
    fn test_validate_native_update_request_unsupported_formats() {
        let url = "https://github.com/gixi404/lyra/releases/download/v2.0.29/lyra.exe";
        let sig = "valid_sig";
        for fmt in ["windows", "appimage", "dmg", "exe", "tar.gz", "unknown"] {
            let res = validate_native_update_request(url, sig, fmt, native_updater::InstallationFormat::Windows);
            assert!(res.is_err());
            assert!(res.unwrap_err().contains("Formato de actualización no soportado"));
        }
    }

    #[test]
    fn test_validate_native_update_request_format_mismatch() {
        let url_rpm = "https://github.com/gixi404/lyra/releases/download/v2.0.29/lyra.rpm";
        let sig = "valid_sig";
        // Requesting RPM on Debian
        let res1 = validate_native_update_request(url_rpm, sig, "rpm", native_updater::InstallationFormat::Deb);
        assert!(res1.is_err());
        assert!(res1.unwrap_err().contains("no es compatible con la instalación activa"));

        // Requesting DEB on RPM
        let url_deb = "https://github.com/gixi404/lyra/releases/download/v2.0.29/lyra.deb";
        let res2 = validate_native_update_request(url_deb, sig, "deb", native_updater::InstallationFormat::Rpm);
        assert!(res2.is_err());
        assert!(res2.unwrap_err().contains("no es compatible con la instalación activa"));

        // Requesting RPM on Windows
        let res3 = validate_native_update_request(url_rpm, sig, "rpm", native_updater::InstallationFormat::Windows);
        assert!(res3.is_err());
        assert!(res3.unwrap_err().contains("no es compatible con la instalación activa"));
    }

    #[test]
    fn test_recursive_note_enumeration_comprehensive() {
        let base = std::env::temp_dir().join(format!("lyra_recursive_test_{}", rand::random::<u64>()));
        fs::create_dir_all(&base).unwrap();

        // 1. Archivo en la raíz
        fs::write(base.join("nota_raiz.txt"), "raiz").unwrap();

        // 2. Archivo en una subcarpeta
        let sub_trabajo = base.join("trabajo");
        fs::create_dir_all(&sub_trabajo).unwrap();
        fs::write(sub_trabajo.join("proyecto.md"), "proyecto").unwrap();

        // 3. Archivo anidado en múltiples niveles
        let sub_clientes = sub_trabajo.join("clientes");
        fs::create_dir_all(&sub_clientes).unwrap();
        fs::write(sub_clientes.join("reunion.txt"), "reunion").unwrap();

        // 4. Dos archivos con el mismo nombre en carpetas diferentes (homónimos)
        let sub_personal = base.join("personal");
        fs::create_dir_all(&sub_personal).unwrap();
        fs::write(sub_personal.join("notas.txt"), "personal").unwrap();

        let sub_desarrollo = base.join("desarrollo");
        fs::create_dir_all(&sub_desarrollo).unwrap();
        fs::write(sub_desarrollo.join("notas.txt"), "desarrollo").unwrap();

        // Archivo en raíz con el mismo nombre también
        fs::write(base.join("notas.txt"), "raiz notas").unwrap();

        // Archivo técnico en subcarpeta profunda
        let sub_rust = sub_desarrollo.join("rust");
        fs::create_dir_all(&sub_rust).unwrap();
        fs::write(sub_rust.join("apuntes.rs"), "fn main() {}").unwrap();

        // 5. Extensiones incompatibles que deben ser ignoradas
        fs::write(base.join("foto.png"), "bin").unwrap();
        fs::write(sub_trabajo.join("archivo.exe"), "bin").unwrap();
        fs::write(sub_clientes.join("documento.pdf"), "bin").unwrap();

        // 6. Archivos y directorios ocultos que deben ser ignorados
        fs::write(base.join(".gdrive_manifest.json"), "{}").unwrap();
        fs::write(sub_trabajo.join(".tmp_save_123_temp.txt"), "tmp").unwrap();
        let sub_git = base.join(".git");
        fs::create_dir_all(&sub_git).unwrap();
        fs::write(sub_git.join("config.txt"), "git config").unwrap();

        // 7. Directorios vacíos (no deben generar entradas ni fallos)
        let sub_vacia = base.join("carpeta_vacia");
        fs::create_dir_all(&sub_vacia).unwrap();
        let sub_vacia_anidada = sub_vacia.join("otra_vacia");
        fs::create_dir_all(&sub_vacia_anidada).unwrap();

        // 8. Enlaces simbólicos: symlink apuntando fuera de raíz debe ser ignorado
        #[cfg(unix)]
        {
            let outside = std::env::temp_dir().join(format!("lyra_outside_{}", rand::random::<u64>()));
            fs::create_dir_all(&outside).unwrap();
            let outside_file = outside.join("secreto.txt");
            fs::write(&outside_file, "secreto").unwrap();
            let outside_dir = outside.join("carpeta_externa");
            fs::create_dir_all(&outside_dir).unwrap();
            fs::write(outside_dir.join("externo.md"), "externo").unwrap();

            // Symlink a archivo externo
            let link_file = base.join("link_externo.txt");
            let _ = std::os::unix::fs::symlink(&outside_file, &link_file);

            // Symlink a directorio externo
            let link_dir = base.join("link_dir_externo");
            let _ = std::os::unix::fs::symlink(&outside_dir, &link_dir);

            // Symlink loop / ciclo interno
            let loop_link = sub_desarrollo.join("ciclo_link");
            let _ = std::os::unix::fs::symlink(&base, &loop_link);

            let listed = list_note_files_with_stats_at(&base).unwrap();

            // No debe incluir archivos externos enlazados
            assert!(!listed.files.contains(&"link_externo.txt".to_string()));
            assert!(!listed.files.iter().any(|f| f.contains("externo.md")));

            let _ = fs::remove_dir_all(outside);
        }

        // Ejecutar listado y verificar
        let listing = list_note_files_with_stats_at(&base).unwrap();
        assert!(listing.folders.contains(&"carpeta_vacia".to_string()));
        assert!(listing.folders.contains(&"carpeta_vacia/otra_vacia".to_string()));
        assert!(listing.folders.contains(&"trabajo/clientes".to_string()));
        assert!(!listing.folders.iter().any(|path| path.starts_with('.')));

        // Verificar que los 6 archivos esperados están presentes:
        // 1. nota_raiz.txt
        // 2. notas.txt
        // 3. trabajo/proyecto.md
        // 4. trabajo/clientes/reunion.txt
        // 5. personal/notas.txt
        // 6. desarrollo/notas.txt
        // 7. desarrollo/rust/apuntes.rs
        assert!(listing.files.contains(&"nota_raiz.txt".to_string()));
        assert!(listing.files.contains(&"notas.txt".to_string()));
        assert!(listing.files.contains(&"trabajo/proyecto.md".to_string()));
        assert!(listing.files.contains(&"trabajo/clientes/reunion.txt".to_string()));
        assert!(listing.files.contains(&"personal/notas.txt".to_string()));
        assert!(listing.files.contains(&"desarrollo/notas.txt".to_string()));
        assert!(listing.files.contains(&"desarrollo/rust/apuntes.rs".to_string()));

        // Homónimos coexisten
        let homonimos: Vec<_> = listing.files.iter().filter(|f| f.ends_with("notas.txt")).collect();
        assert_eq!(homonimos.len(), 3);

        // Incompatibles y ocultos excluidos
        assert!(!listing.files.contains(&"foto.png".to_string()));
        assert!(!listing.files.iter().any(|f| f.ends_with(".exe") || f.ends_with(".pdf")));
        assert!(!listing.files.iter().any(|f| f.starts_with(".gdrive") || f.contains(".tmp_save") || f.contains(".git")));

        // Stats existen para cada archivo
        for f in &listing.files {
            assert!(listing.stats.contains_key(f));
            assert!(listing.stats[f].mtime > 0);
        }

        // Orden determinista (ordenado alfabéticamente)
        let mut sorted = listing.files.clone();
        sorted.sort();
        assert_eq!(listing.files, sorted);

        // Directorio grande con 300 archivos en múltiples subcarpetas
        for i in 0..100 {
            fs::write(sub_trabajo.join(format!("tarea_{i}.md")), "test").unwrap();
            fs::write(sub_clientes.join(format!("cliente_{i}.txt")), "test").unwrap();
            fs::write(sub_rust.join(format!("mod_{i}.rs")), "test").unwrap();
        }
        let large_listing = list_note_files_with_stats_at(&base).unwrap();
        assert!(large_listing.files.len() >= 307);

        let _ = fs::remove_dir_all(base);
    }

    fn make_lyra_base(name: &str) -> std::path::PathBuf {
        let base = std::env::temp_dir().join(format!("lyra_{name}_{}", rand::random::<u64>()));
        std::fs::create_dir_all(&base).unwrap();
        base
    }

    fn run_create_note(base: &std::path::Path, file_name: &str, content: &str) -> Result<(), String> {
        tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(create_note_in_dir(base, file_name, content, None))
    }

    fn snapshot_entries(base: &std::path::Path) -> Vec<String> {
        fn walk(dir: &std::path::Path, base: &std::path::Path, out: &mut Vec<String>) {
            if let Ok(entries) = std::fs::read_dir(dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    let rel = path.strip_prefix(base).unwrap().to_string_lossy().replace('\\', "/");
                    out.push(rel.clone());
                    if path.is_dir() {
                        walk(&path, base, out);
                    }
                }
            }
        }
        let mut out = Vec::new();
        walk(base, base, &mut out);
        out.sort();
        out
    }

    #[test]
    fn create_note_flow_creates_in_root_existing_folder_and_subfolder() {
        let base = make_lyra_base("create_note_ok");
        run_create_note(&base, "raiz.txt", "hola").unwrap();
        assert_eq!(std::fs::read_to_string(base.join("raiz.txt")).unwrap(), "hola");

        std::fs::create_dir(base.join("Carpeta")).unwrap();
        run_create_note(&base, "Carpeta/dentro.md", "uno").unwrap();
        assert_eq!(std::fs::read_to_string(base.join("Carpeta/dentro.md")).unwrap(), "uno");

        std::fs::create_dir(base.join("Carpeta/Sub")).unwrap();
        run_create_note(&base, "Carpeta/Sub/nieta.txt", "dos").unwrap();
        assert_eq!(std::fs::read_to_string(base.join("Carpeta/Sub/nieta.txt")).unwrap(), "dos");

        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn create_note_flow_rejects_nonexistent_parent_without_creating_intermediates() {
        let base = make_lyra_base("create_note_missing");
        let before = snapshot_entries(&base);

        let err = run_create_note(&base, "NoExiste/nota.txt", "x").unwrap_err();
        assert!(err.contains("no existe") || err.contains("destino"), "{err}");
        assert!(!base.join("NoExiste").exists(), "must not create missing parent");
        assert_eq!(snapshot_entries(&base), before, "no residual dirs/files/records");

        let err = run_create_note(&base, "A/B/C/nota.txt", "x").unwrap_err();
        assert!(err.contains("no existe") || err.contains("destino"), "{err}");
        assert!(!base.join("A").exists() && !base.join("A/B").exists() && !base.join("A/B/C").exists());
        assert_eq!(snapshot_entries(&base), before, "no residual dirs/files/records");

        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn create_note_flow_rejects_duplicates_without_modifying_original() {
        let base = make_lyra_base("create_note_dup");
        std::fs::create_dir(base.join("Carpeta")).unwrap();
        run_create_note(&base, "Carpeta/nota.txt", "original").unwrap();

        let err = run_create_note(&base, "Carpeta/nota.txt", "nuevo").unwrap_err();
        assert!(err.to_lowercase().contains("exist") || err.contains("Cannot create note"), "{err}");
        assert_eq!(std::fs::read_to_string(base.join("Carpeta/nota.txt")).unwrap(), "original");

        // Same name in different folder is allowed
        std::fs::create_dir(base.join("Otra")).unwrap();
        run_create_note(&base, "Otra/nota.txt", "distinta").unwrap();
        assert_eq!(std::fs::read_to_string(base.join("Otra/nota.txt")).unwrap(), "distinta");

        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn create_note_flow_rejects_archived_destination_without_residuals() {
        let base = make_lyra_base("create_note_archived");
        std::fs::create_dir(base.join("Archivada")).unwrap();
        let id = "0123456789abcdef0123456789abcdef";
        std::fs::write(
            base.join("Archivada/.lyra_folder_id.json"),
            format!("{{\"version\":1,\"id\":\"{id}\"}}"),
        )
        .unwrap();
        let state = serde_json::json!({
            "version": 2,
            "archived": ["Archivada"],
            "identities": { "Archivada": id }
        });
        std::fs::write(base.join(".lyra_folder_state.json"), serde_json::to_vec_pretty(&state).unwrap()).unwrap();
        let before = snapshot_entries(&base);

        let err = run_create_note(&base, "Archivada/nota.txt", "x").unwrap_err();
        assert!(err.contains("Restaura") || err.to_lowercase().contains("archiv"), "{err}");
        assert!(!base.join("Archivada/nota.txt").exists());
        let mut after = snapshot_entries(&base);
        // state/marker files remain as before; no new note/dirs created
        after.retain(|p| p != "Archivada/nota.txt");
        assert_eq!(after, before, "no residual note or records created");

        let _ = std::fs::remove_dir_all(base);
    }

    #[cfg(unix)]
    #[test]
    fn create_note_flow_rejects_symlinked_parent_paths() {
        let base = make_lyra_base("create_note_symlink");
        let outside = std::env::temp_dir().join(format!("lyra_outside_note_{}", rand::random::<u64>()));
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, base.join("link_fuera")).unwrap();
        let before = snapshot_entries(&base);

        let err = run_create_note(&base, "link_fuera/nota.txt", "x").unwrap_err();
        assert!(err.contains("enlace") || err.contains("simb") || err.contains("no existe") || err.contains("destino"), "{err}");
        assert!(!outside.join("nota.txt").exists(), "must not write through symlink");
        assert_eq!(snapshot_entries(&base), before, "no residual dirs/files/records in workspace");

        // Internal symlink directory should also be rejected
        std::fs::create_dir(base.join("Real")).unwrap();
        std::os::unix::fs::symlink(base.join("Real"), base.join("link_dentro")).unwrap();
        let before2 = snapshot_entries(&base);
        let err = run_create_note(&base, "link_dentro/nota.txt", "x").unwrap_err();
        assert!(err.contains("enlace") || err.contains("simb") || err.contains("no existe") || err.contains("destino"), "{err}");
        assert!(!base.join("Real/nota.txt").exists());
        assert_eq!(snapshot_entries(&base), before2, "no residual note or records created");

        let _ = std::fs::remove_dir_all(base);
        let _ = std::fs::remove_dir_all(outside);
    }

    #[test]
    fn quick_note_arg_detection_ignores_program_name_and_matches_flag() {
        assert!(!has_quick_note_arg(["lyra"]));
        assert!(!has_quick_note_arg(["--quick-note"]));
        assert!(has_quick_note_arg(["lyra", "--quick-note"]));
        assert!(has_quick_note_arg(["lyra", "--minimized", "--quick-note"]));
        assert!(!has_quick_note_arg(["lyra", "--quick-note=1"]));
    }

    #[test]
    fn wayland_session_detection_from_env() {
        assert!(is_wayland_session_from_env(Some("wayland"), None));
        assert!(is_wayland_session_from_env(Some("Wayland"), None));
        assert!(is_wayland_session_from_env(Some("x11"), Some("wayland-0")));
        assert!(!is_wayland_session_from_env(Some("x11"), None));
        assert!(!is_wayland_session_from_env(Some("x11"), Some("  ")));
        assert!(!is_wayland_session_from_env(None, None));
    }

    #[test]
    fn app_exit_flag_controls_hide_vs_quit_on_main_close() {
        let exit_flag = AtomicBool::new(false);
        assert!(!is_app_exit_allowed_with(&exit_flag));
        assert!(should_hide_main_on_close(is_app_exit_allowed_with(&exit_flag)));

        request_app_exit_with(&exit_flag);
        assert!(is_app_exit_allowed_with(&exit_flag));
        assert!(!should_hide_main_on_close(is_app_exit_allowed_with(&exit_flag)));
    }

    #[test]
    fn debug_or_dev_exe_detection_catches_debug_assertions_and_target_debug_paths() {
        assert!(is_debug_or_dev_exe(true, None));
        assert!(is_debug_or_dev_exe(
            false,
            Some(Path::new("/home/user/lyra/src-tauri/target/debug/lyra"))
        ));
        assert!(is_debug_or_dev_exe(
            false,
            Some(Path::new("C:\\dev\\lyra\\src-tauri\\target\\debug\\Lyra.exe"))
        ));
        assert!(!is_debug_or_dev_exe(
            false,
            Some(Path::new("/usr/bin/lyra"))
        ));
        assert!(!is_debug_or_dev_exe(false, None));
    }

    #[test]
    fn quick_note_window_dimensions_are_480_by_260() {
        assert_eq!(QUICK_NOTE_WINDOW_WIDTH, 480.0);
        assert_eq!(QUICK_NOTE_WINDOW_HEIGHT, 260.0);
    }

    #[test]
    fn quick_note_background_color_matches_theme_preference() {
        assert_eq!(
            theme_background_color_from_preference(Some("sunny-day"), false),
            LYRA_LIGHT_BG
        );
        assert_eq!(
            theme_background_color_from_preference(Some("Day"), false),
            LYRA_LIGHT_BG
        );
        assert_eq!(
            theme_background_color_from_preference(Some("clear-nigth"), true),
            LYRA_DARK_BG
        );
        assert_eq!(
            theme_background_color_from_preference(Some("dark-nigth"), true),
            LYRA_DARK_BG
        );
        assert_eq!(
            theme_background_color_from_preference(Some("auto"), true),
            LYRA_LIGHT_BG
        );
        assert_eq!(
            theme_background_color_from_preference(Some("auto"), false),
            LYRA_DARK_BG
        );
        assert_eq!(
            theme_background_color_from_preference(None, true),
            LYRA_LIGHT_BG
        );
    }
}

/// Detecta si el proceso se inició con el argumento `--minimized` (p. ej. autostart).
fn has_minimized_arg<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter().any(|a| a.as_ref() == "--minimized")
}

/// Detecta si el proceso recibió el argumento `--quick-note` (saltando `argv[0]`).
fn has_quick_note_arg<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter().skip(1).any(|a| a.as_ref() == "--quick-note")
}

#[cfg(any(target_os = "linux", test))]
fn is_wayland_session_from_env(
    xdg_session_type: Option<&str>,
    wayland_display: Option<&str>,
) -> bool {
    if let Some(session_type) = xdg_session_type {
        if session_type.trim().eq_ignore_ascii_case("wayland") {
            return true;
        }
    }
    wayland_display
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
}

#[tauri::command]
fn is_wayland_session() -> bool {
    #[cfg(target_os = "linux")]
    {
        let xdg = std::env::var("XDG_SESSION_TYPE").ok();
        let wayland = std::env::var("WAYLAND_DISPLAY").ok();
        is_wayland_session_from_env(xdg.as_deref(), wayland.as_deref())
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

/// Modo de arranque minimizado (argumento `--minimized` o variable de entorno
/// `LYRA_START_MINIMIZED` distinta de ""/"0"): la ventana se muestra pero queda
/// minimizada en la barra de tareas y sin robar el foco.
fn start_minimized() -> bool {
    if has_minimized_arg(std::env::args()) {
        return true;
    }
    std::env::var("LYRA_START_MINIMIZED")
        .map(|v| !v.is_empty() && v != "0")
        .unwrap_or(false)
}

/// Muestra la ventana principal. En modo minimizado (y sin force_foreground)
/// la deja minimizada y sin foco; en caso contrario la restaura, centra y enfoca.
fn reveal_main_window(window: &tauri::WebviewWindow, force_foreground: bool) {
    if !force_foreground && start_minimized() {
        let _ = window.show();
        let _ = window.minimize();
        return;
    }
    let _ = window.unminimize();
    let _ = window.center();
    let _ = window.show();
    let _ = window.center();
    let _ = window.set_focus();
}

/// Estado de montaje/visibilidad de la ventana flotante `quick-note` para evitar
/// el parpadeo blanco inicial esperando a que React pinte el primer frame.
#[derive(Default)]
struct QuickNoteWindowState {
    ready: AtomicBool,
    pending_reveal: AtomicBool,
    reveal_gen: AtomicU64,
}

const QUICK_NOTE_WINDOW_WIDTH: f64 = 480.0;
const QUICK_NOTE_WINDOW_HEIGHT: f64 = 260.0;
const QUICK_NOTE_READY_FALLBACK_MS: u64 = 250;
const LYRA_DARK_BG: tauri::window::Color = tauri::window::Color(16, 16, 16, 255);
const LYRA_LIGHT_BG: tauri::window::Color = tauri::window::Color(247, 248, 250, 255);

fn theme_background_color_from_preference(
    theme: Option<&str>,
    system_is_light: bool,
) -> tauri::window::Color {
    match theme {
        Some("sunny-day") | Some("Day") => LYRA_LIGHT_BG,
        Some("clear-nigth") | Some("dark-nigth") => LYRA_DARK_BG,
        _ => {
            if system_is_light {
                LYRA_LIGHT_BG
            } else {
                LYRA_DARK_BG
            }
        }
    }
}

fn resolve_quick_note_background_color(app: &tauri::AppHandle) -> tauri::window::Color {
    let saved_theme = app.path().document_dir().ok().and_then(|doc_dir| {
        let prefs_path = doc_dir.join("lyra").join(workspace::GLOBAL_PREFERENCES_FILE);
        let raw = std::fs::read_to_string(prefs_path).ok()?;
        let json: serde_json::Value = serde_json::from_str(&raw).ok()?;
        json.get("theme")?.as_str().map(|s| s.to_string())
    });

    let system_is_light = app
        .get_webview_window("main")
        .and_then(|w| w.theme().ok())
        .map(|t| matches!(t, tauri::Theme::Light))
        .unwrap_or(false);

    theme_background_color_from_preference(saved_theme.as_deref(), system_is_light)
}

fn present_quick_note_window(window: &tauri::WebviewWindow) {
    let _ = window.center();
    let _ = window.show();
    let _ = window.center();
    let _ = window.set_focus();
    use tauri::Emitter;
    let _ = window.emit("lyra://quick-note-opened", ());
}

/// Muestra y enfoca únicamente la ventana de captura rápida sin restaurar ni robar
/// foco con la ventana principal. En su primera creación arranca oculta (`visible(false)`)
/// con el color de fondo del tema activo y espera el handshake `quick_note_ready`
/// (con un respaldo de 250 ms) para evitar cualquier frame blanco del WebView.
fn reveal_quick_note_window(app: &tauri::AppHandle) {
    let bg_color = resolve_quick_note_background_color(app);

    if let Some(window) = app.get_webview_window("quick-note") {
        if window.is_visible().unwrap_or(false) {
            if let Some(state) = app.try_state::<QuickNoteWindowState>() {
                state.pending_reveal.store(false, Ordering::SeqCst);
            }
            let _ = window.hide();
            return;
        }
        let _ = window.set_background_color(Some(bg_color));
        let is_ready = app
            .try_state::<QuickNoteWindowState>()
            .map(|state| state.ready.load(Ordering::SeqCst))
            .unwrap_or(true);
        if is_ready {
            present_quick_note_window(&window);
        } else if let Some(state) = app.try_state::<QuickNoteWindowState>() {
            state.pending_reveal.store(true, Ordering::SeqCst);
        }
        return;
    }

    let gen = if let Some(state) = app.try_state::<QuickNoteWindowState>() {
        state.ready.store(false, Ordering::SeqCst);
        state.pending_reveal.store(true, Ordering::SeqCst);
        state.reveal_gen.fetch_add(1, Ordering::SeqCst) + 1
    } else {
        1
    };

    let builder = tauri::WebviewWindowBuilder::new(
        app,
        "quick-note",
        tauri::WebviewUrl::App("/quick-note".into()),
    )
    .title("Lyra — Quick Note")
    .inner_size(QUICK_NOTE_WINDOW_WIDTH, QUICK_NOTE_WINDOW_HEIGHT)
    .resizable(false)
    .maximizable(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .decorations(false)
    .transparent(false)
    .background_color(bg_color)
    .focused(true)
    .visible(false);

    if builder.build().is_ok() {
        let app_handle = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(QUICK_NOTE_READY_FALLBACK_MS));
            let handle = app_handle.clone();
            let _ = app_handle.run_on_main_thread(move || {
                let Some(state) = handle.try_state::<QuickNoteWindowState>() else {
                    return;
                };
                if state.reveal_gen.load(Ordering::SeqCst) != gen {
                    return;
                }
                if state.pending_reveal.swap(false, Ordering::SeqCst) {
                    if let Some(window) = handle.get_webview_window("quick-note") {
                        present_quick_note_window(&window);
                    }
                }
            });
        });
    } else if let Some(state) = app.try_state::<QuickNoteWindowState>() {
        state.pending_reveal.store(false, Ordering::SeqCst);
    }
}

#[tauri::command]
fn quick_note_ready(app: tauri::AppHandle) {
    let should_present = if let Some(state) = app.try_state::<QuickNoteWindowState>() {
        state.ready.store(true, Ordering::SeqCst);
        state.pending_reveal.swap(false, Ordering::SeqCst)
    } else {
        true
    };

    if should_present {
        if let Some(window) = app.get_webview_window("quick-note") {
            present_quick_note_window(&window);
        }
    }
}

#[cfg(target_os = "linux")]
fn has_status_notifier_watcher() -> bool {
    let Ok(output) = std::process::Command::new("gdbus")
        .args([
            "call",
            "--session",
            "--dest",
            "org.freedesktop.DBus",
            "--object-path",
            "/org/freedesktop/DBus",
            "--method",
            "org.freedesktop.DBus.NameHasOwner",
            "org.kde.StatusNotifierWatcher",
        ])
        .output()
    else {
        return false;
    };
    if !output.status.success() {
        return false;
    }
    String::from_utf8_lossy(&output.stdout).contains("true")
}

fn should_enable_system_tray() -> bool {
    #[cfg(target_os = "linux")]
    {
        if is_wayland_session() && !has_status_notifier_watcher() {
            return false;
        }
    }
    true
}

fn build_system_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let open_item = MenuItemBuilder::with_id("tray-open", "Abrir Lyra").build(app)?;
    let quick_note_item = MenuItemBuilder::with_id("tray-quick-note", "Nota rápida").build(app)?;
    let quit_item = MenuItemBuilder::with_id("tray-quit", "Salir").build(app)?;
    let tray_menu = MenuBuilder::new(app)
        .items(&[&open_item, &quick_note_item, &quit_item])
        .build()?;

    let mut tray_builder = TrayIconBuilder::new()
        .tooltip("Lyra")
        .menu(&tray_menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray-open" => {
                if let Some(window) = app.get_webview_window("main") {
                    reveal_main_window(&window, true);
                }
            }
            "tray-quick-note" => {
                reveal_quick_note_window(app);
            }
            "tray-quit" => {
                request_app_exit_with(&ALLOW_APP_EXIT);
                quick_note_shortcut::unregister_quick_note_shortcuts(app);
                #[cfg(lyra_voice)]
                if let Some(voice_state) = app.try_state::<voice::VoiceState>() {
                    let _ = voice_state.stop_dictation();
                }
                if let Some(window) = app.get_webview_window("main") {
                    if window.close().is_err() {
                        app.exit(0);
                    }
                } else {
                    app.exit(0);
                }
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(window) = app.get_webview_window("main") {
                    reveal_main_window(&window, true);
                }
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        tray_builder = tray_builder.icon(icon);
    }
    let _tray = tray_builder.build(app)?;
    Ok(())
}

static ALLOW_APP_EXIT: AtomicBool = AtomicBool::new(false);

fn request_app_exit_with(flag: &AtomicBool) {
    flag.store(true, Ordering::SeqCst);
}

fn is_app_exit_allowed_with(flag: &AtomicBool) -> bool {
    flag.load(Ordering::SeqCst)
}

fn should_hide_main_on_close(allow_exit: bool) -> bool {
    !allow_exit
}

#[tauri::command]
fn is_app_exit_requested() -> bool {
    is_app_exit_allowed_with(&ALLOW_APP_EXIT)
}

#[tauri::command]
fn show_main_window(app: tauri::AppHandle) -> Result<(), String> {
    if has_quick_note_arg(std::env::args()) {
        return Ok(());
    }
    if let Some(window) = app.get_webview_window("main") {
        reveal_main_window(&window, false);
    }
    Ok(())
}

#[tauri::command]
fn open_main_from_quick_note(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(qn) = app.get_webview_window("quick-note") {
        let _ = qn.hide();
    }
    if let Some(window) = app.get_webview_window("main") {
        reveal_main_window(&window, true);
    }
    Ok(())
}

#[tauri::command]
fn is_start_minimized() -> bool {
    start_minimized()
}

fn is_debug_or_dev_exe(debug_assertions: bool, exe_path: Option<&Path>) -> bool {
    if debug_assertions {
        return true;
    }
    exe_path
        .map(|p| p.to_string_lossy().replace('\\', "/").contains("/target/debug/"))
        .unwrap_or(false)
}

#[tauri::command]
fn is_debug_build() -> bool {
    is_debug_or_dev_exe(cfg!(debug_assertions), std::env::current_exe().ok().as_deref())
}

#[tauri::command]
fn get_installation_info() -> native_updater::InstallationInfo {
    native_updater::detect_installation_format()
}

#[tauri::command]
async fn check_native_update(
    format: Option<String>,
    current_version: Option<String>,
) -> Result<Option<native_updater::NativeUpdateInfo>, String> {
    let install_info = native_updater::detect_installation_format();
    let fmt = match format.as_deref() {
        Some("rpm") => native_updater::InstallationFormat::Rpm,
        Some("deb") => native_updater::InstallationFormat::Deb,
        _ => install_info.format,
    };
    let cur_ver = current_version.unwrap_or_else(|| gdrive::BACKEND_VERSION.to_string());
    native_updater::check_native_update(fmt, &cur_ver).await
}

pub fn validate_native_update_request(
    url: &str,
    signature: &str,
    format: &str,
    current_format: native_updater::InstallationFormat,
) -> Result<native_updater::InstallationFormat, String> {
    // 1. Validar URL con parser estricto y correspondencia de host exacto
    native_updater::validate_update_url(url)?;

    // 2. Validar que la firma criptográfica no esté vacía
    if signature.trim().is_empty() {
        return Err("Firma criptográfica vacía o no proporcionada".to_string());
    }

    // 3. Validar correspondencia estricta de formato del gestor de paquetes
    let fmt = match format {
        "rpm" => native_updater::InstallationFormat::Rpm,
        "deb" => native_updater::InstallationFormat::Deb,
        _ => return Err(format!("Formato de actualización no soportado: {format}")),
    };

    if current_format != fmt {
        return Err(format!(
            "El formato de actualización solicitado ({format}) no es compatible con la instalación activa ({current_format:?})"
        ));
    }

    Ok(fmt)
}

#[tauri::command]
async fn apply_native_update(
    url: String,
    signature: String,
    format: String,
) -> Result<(), String> {
    let _guard = native_updater::NativeUpdateLockGuard::try_acquire()?;
    let detected = native_updater::detect_installation_format();
    let fmt = validate_native_update_request(&url, &signature, &format, detected.format)?;
    let (_tmp_dir, pkg_path) = native_updater::download_and_verify_package(&url, &signature, fmt).await?;
    native_updater::install_package_elevated(&pkg_path, fmt)
}


fn ensure_existing_note_destination(base_dir: &std::path::Path, file_name: &str) -> Result<(), String> {
    let target = gdrive::sync::resolve_safe_path(base_dir, file_name)?;
    let parent = target
        .parent()
        .ok_or_else(|| "Ruta de nota inválida".to_string())?;
    let metadata = std::fs::symlink_metadata(parent)
        .map_err(|_| "La carpeta de destino no existe".to_string())?;
    if metadata.file_type().is_symlink() {
        return Err("La carpeta de destino no puede ser un enlace simbólico".to_string());
    }
    if !metadata.file_type().is_dir() {
        return Err("La carpeta de destino no existe".to_string());
    }
    let canonical_base = base_dir
        .canonicalize()
        .map_err(|e| format!("Cannot inspect notes directory: {e}"))?;
    let canonical_parent = parent
        .canonicalize()
        .map_err(|_| "La carpeta de destino no existe".to_string())?;
    if !canonical_parent.starts_with(&canonical_base) {
        return Err("La ruta de la nota intenta escapar del directorio base".to_string());
    }
    Ok(())
}

async fn create_note_in_dir(
    lyra_dir: &std::path::Path,
    file_name: &str,
    content: &str,
    account_key: Option<&str>,
) -> Result<(), String> {
    let _guard = gdrive::sync::MANIFEST_LOCK.lock().await;
    gdrive::recover_local_delete_at(lyra_dir)?;
    ensure_existing_note_destination(lyra_dir, file_name)?;
    folders::ensure_active_parent_at(lyra_dir, file_name)?;
    gdrive::sync::ensure_safe_parent_hierarchy(lyra_dir, file_name)?;
    gdrive::sync::get_file_lock_coordinator().with_file_lock(file_name, || {
        watcher::suppress_self_write(file_name, content.as_bytes());
        gdrive::provenance::create_local_note(lyra_dir, file_name, content.as_bytes(), account_key)
    })
}

#[tauri::command]
async fn create_note(
    app: tauri::AppHandle,
    file_name: String,
    content: String,
    expected_workspace_epoch: Option<u64>,
) -> Result<(), String> {
    let ws = workspace::acquire_workspace_mutation(&app, expected_workspace_epoch).await?;
    let _tree_guard = workspace::tree_mutation_gate().read().await;
    let lyra_dir = ws.workspace_dir.clone();
    let account = gdrive::auth::verify_current_account(&app).ok();
    create_note_in_dir(
        &lyra_dir,
        &file_name,
        &content,
        account.as_ref().map(|a| a.account_key.as_str()),
    )
    .await
}

#[tauri::command]
async fn create_internal_welcome(
    app: tauri::AppHandle,
    content: String,
    expected_workspace_epoch: Option<u64>,
) -> Result<bool, String> {
    use sha2::{Digest, Sha256};
    const NAME: &str = "¡Bienvenid@ a Lyra!.txt";
    const ORIGINAL_SHA256_ES: &str = "b1885adf1808adeee2300da5cd101be7d559f9b49fe9d0a6c734444cd04c34c1";
    const ORIGINAL_SHA256_EN: &str = "a4d1602af72ac9c2442c51d906590dd5824345685a6fe4e297dc16b0e180cda7";
    let digest = format!("{:x}", Sha256::digest(content.as_bytes()));
    if digest != ORIGINAL_SHA256_ES && digest != ORIGINAL_SHA256_EN {
        return Err("Invalid welcome content".into());
    }
    let ws = workspace::acquire_workspace_mutation(&app, expected_workspace_epoch).await?;
    let _tree_guard = workspace::tree_mutation_gate().read().await;
    let lyra_dir = ws.workspace_dir.clone();
    gdrive::sync::ensure_safe_base_dir(&lyra_dir)?;
    let target = gdrive::sync::resolve_safe_path(&lyra_dir, NAME)?;
    let _guard = gdrive::sync::MANIFEST_LOCK.lock().await;
    gdrive::sync::get_file_lock_coordinator().with_file_lock(NAME, || {
        if target.exists() { return Ok(false); }
        watcher::suppress_self_write(NAME, content.as_bytes());
        gdrive::provenance::create_local_note(&lyra_dir, NAME, content.as_bytes(), None)?;
        gdrive::provenance::mark_internal_welcome(&lyra_dir, NAME, content.as_bytes())?;
        Ok(true)
    })
}

#[tauri::command]
async fn was_welcome_deleted(app: tauri::AppHandle) -> Result<bool, String> {
    let ws = workspace::acquire_workspace_read(&app, None).await?;
    let lyra_dir = ws.workspace_dir.clone();
    let _guard = gdrive::sync::MANIFEST_LOCK.lock().await;
    gdrive::recover_local_delete_at(&lyra_dir)?;
    if lyra_dir.join("¡Bienvenid@ a Lyra!.txt").exists() { return Ok(false); }
    gdrive::provenance::was_deleted_name(&lyra_dir, "¡Bienvenid@ a Lyra!.txt")
}

#[tauri::command]
async fn save_note_atomic(
    app: tauri::AppHandle,
    file_name: String,
    content: String,
    expected_identity: String,
    expected_physical_hash: String,
    expected_workspace_epoch: Option<u64>,
) -> Result<SaveNoteResult, String> {
    let ws = workspace::acquire_workspace_mutation(&app, expected_workspace_epoch).await?;
    if external_links::is_external_ref(&file_name) {
        let lyra_root = resolve_lyra_root(&app)?;
        let mtime = gdrive::sync::get_file_lock_coordinator().with_file_lock(&file_name, || {
            external_links::save_external_note_versioned(
                &lyra_root,
                &file_name,
                &expected_identity,
                &expected_physical_hash,
                content.as_bytes(),
            )
        })?;
        return Ok(SaveNoteResult {
            mtime,
            physical_hash: local_identity::content_sha256(content.as_bytes()),
        });
    }
    let lyra_dir = ws.workspace_dir.clone();
    // Coordinación exclusiva por archivo para mitigar condiciones de carrera TOCTOU
    // con descargas o reemplazos concurrentes del motor de Google Drive.
    let _guard = gdrive::sync::MANIFEST_LOCK.lock().await;
    gdrive::recover_local_delete_at(&lyra_dir)?;
    let mtime = gdrive::sync::get_file_lock_coordinator().with_file_lock(&file_name, || {
        local_identity::verify_note(&lyra_dir, &file_name, &expected_identity)?;
        watcher::suppress_self_write(&file_name, content.as_bytes());
        let mtime = local_identity::save_note_versioned(&lyra_dir, &file_name, &expected_identity, &expected_physical_hash, content.as_bytes())?;

        if let Err(_e) = gdrive::provenance::record_local_write(&lyra_dir, &file_name, None, false) {
            #[cfg(debug_assertions)]
            eprintln!("[save_note_atomic] Note saved locally without updated cloud authorization: {_e}");
        }
        Ok::<i64, String>(mtime)
    })?;

    Ok(SaveNoteResult { mtime, physical_hash: local_identity::content_sha256(content.as_bytes()) })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SaveNoteResult { mtime: i64, physical_hash: String }

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenedNote { identity: String, content: String, physical_hash: String, first_seen: bool, path_reused: bool, save_unavailable: Option<String> }

#[tauri::command]
async fn open_note_identity(app: tauri::AppHandle, file_name: String) -> Result<OpenedNote, String> {
    let ws = workspace::acquire_workspace_read(&app, None).await?;
    if external_links::is_external_ref(&file_name) {
        let lyra_root = resolve_lyra_root(&app)?;
        let (identity, content, physical_hash) =
            external_links::open_external_note(&lyra_root, &file_name)?;
        return Ok(OpenedNote {
            identity,
            content,
            physical_hash,
            first_seen: false,
            path_reused: false,
            save_unavailable: None,
        });
    }
    let lyra_dir = ws.workspace_dir.clone();
    let _guard = gdrive::sync::MANIFEST_LOCK.lock().await;
    gdrive::recover_local_delete_at(&lyra_dir)?;
    let _ = folders::recover_move_at(&lyra_dir);
    if let Err(error) = local_identity::recover_save(&lyra_dir) {
        let content = local_identity::read_unverified(&lyra_dir, &file_name)?;
        return Ok(OpenedNote { identity: String::new(), physical_hash: local_identity::content_sha256(content.as_bytes()), content, first_seen: true, path_reused: true, save_unavailable: Some(error) });
    }
    if local_identity::save_conflict_for_note(&lyra_dir, &file_name)? {
        let content = local_identity::read_unverified(&lyra_dir, &file_name)?;
        return Ok(OpenedNote { identity: String::new(), physical_hash: local_identity::content_sha256(content.as_bytes()),
            content, first_seen: false, path_reused: false,
            save_unavailable: Some("A previous save conflict requires recovery; the physical note and pending versions were retained".into()) });
    }
    let status = local_identity::registration_status(&lyra_dir, &file_name);
    match local_identity::open_note(&lyra_dir, &file_name) {
        Ok((identity, content)) => {
            let (first_seen, path_reused) = status.unwrap_or((false, false));
            Ok(OpenedNote { identity, physical_hash: local_identity::content_sha256(content.as_bytes()), content, first_seen, path_reused, save_unavailable: None })
        }
        Err(error) => {
            let content = local_identity::read_unverified(&lyra_dir, &file_name)?;
            Ok(OpenedNote { identity: String::new(), physical_hash: local_identity::content_sha256(content.as_bytes()), content, first_seen: true, path_reused: true, save_unavailable: Some(error) })
        }
    }
}

#[tauri::command]
async fn metadata_identity(
    app: tauri::AppHandle,
    kind: String,
    path: String,
    create: bool,
    legacy: bool,
    expected_workspace_epoch: Option<u64>,
) -> Result<Option<String>, String> {
    let ws = if create {
        workspace::acquire_workspace_mutation(&app, expected_workspace_epoch).await?
    } else {
        workspace::acquire_workspace_read(&app, expected_workspace_epoch).await?
    };
    let lyra_dir = ws.workspace_dir.clone();
    let _guard = gdrive::sync::MANIFEST_LOCK.lock().await;
    match kind.as_str() {
        "file" => {
            if create {
                if legacy && local_identity::registration_status(&lyra_dir, &path)?.1 { return Ok(None); }
                local_identity::open_note(&lyra_dir, &path).map(|(id, _)| Some(id))
            }
            else { local_identity::verified_note_id(&lyra_dir, &path) }
        }
        "folder" => folders::verified_folder_id(&lyra_dir, &path, create),
        _ => Err("Invalid metadata identity kind".into()),
    }
}

#[tauri::command]
async fn pending_save_conflicts(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    let ws = workspace::acquire_workspace_read(&app, None).await?;
    let lyra_dir = ws.workspace_dir.clone();
    let _guard = gdrive::sync::MANIFEST_LOCK.lock().await;
    local_identity::pending_save_conflicts(&lyra_dir)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ExternalNoteStatResult {
    size: u64,
    mtime: u128,
    birthtime: u128,
    canonical_path: String,
}

#[tauri::command]
async fn unlink_external_note(app: tauri::AppHandle, file_name: String) -> Result<bool, String> {
    let _ws = workspace::acquire_workspace_read(&app, None).await?;
    let lyra_root = resolve_lyra_root(&app)?;
    external_links::unlink_external_note(&lyra_root, &file_name)
}

#[tauri::command]
async fn external_note_exists(app: tauri::AppHandle, file_name: String) -> Result<bool, String> {
    let _ws = workspace::acquire_workspace_read(&app, None).await?;
    let lyra_root = resolve_lyra_root(&app)?;
    external_links::external_note_exists(&lyra_root, &file_name)
}

#[tauri::command]
async fn stat_external_note(
    app: tauri::AppHandle,
    file_name: String,
) -> Result<ExternalNoteStatResult, String> {
    let _ws = workspace::acquire_workspace_read(&app, None).await?;
    let lyra_root = resolve_lyra_root(&app)?;
    let (size, mtime, birthtime, canonical_path) =
        external_links::stat_external_note(&lyra_root, &file_name)?;
    Ok(ExternalNoteStatResult {
        size,
        mtime,
        birthtime,
        canonical_path,
    })
}

#[tauri::command]
async fn remap_note_identity(
    app: tauri::AppHandle,
    old_name: String,
    new_name: String,
    expected_workspace_epoch: Option<u64>,
) -> Result<(), String> {
    let ws = workspace::acquire_workspace_mutation(&app, expected_workspace_epoch).await?;
    let _tree_guard = workspace::tree_mutation_gate().read().await;
    let lyra_dir = ws.workspace_dir.clone();
    let _guard = gdrive::sync::MANIFEST_LOCK.lock().await;
    watcher::suppress_self_path(&old_name);
    watcher::suppress_self_path(&new_name);
    local_identity::remap_notes(&lyra_dir, &[(old_name, new_name)])
}

#[tauri::command]
async fn save_draft_file(
    app: tauri::AppHandle,
    draft_id: String,
    payload_json: String,
    expected_workspace_epoch: Option<u64>,
) -> Result<(), String> {
    let ws = workspace::acquire_workspace_mutation(&app, expected_workspace_epoch).await?;
    let lyra_dir = ws.workspace_dir.clone();
    drafts::save_draft_file(&lyra_dir, &draft_id, &payload_json)
}

#[tauri::command]
async fn read_draft_file(
    app: tauri::AppHandle,
    draft_id: String,
) -> Result<Option<String>, String> {
    let ws = workspace::acquire_workspace_read(&app, None).await?;
    let lyra_dir = ws.workspace_dir.clone();
    drafts::read_draft_file(&lyra_dir, &draft_id)
}

#[tauri::command]
async fn delete_draft_file(
    app: tauri::AppHandle,
    draft_id: String,
    expected_workspace_epoch: Option<u64>,
) -> Result<(), String> {
    let ws = workspace::acquire_workspace_mutation(&app, expected_workspace_epoch).await?;
    let lyra_dir = ws.workspace_dir.clone();
    drafts::delete_draft_file(&lyra_dir, &draft_id)
}

#[tauri::command]
async fn check_and_drain_recovered_notes(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    let ws = workspace::acquire_workspace_read(&app, None).await?;
    let lyra_dir = ws.workspace_dir.clone();

    // Escanear temporales huérfanos que hayan superado el TTL
    gdrive::sync::clean_stale_tmp_save_files(&lyra_dir);

    // Drenar las notas rescatadas que no se hayan notificado aún
    let recovered = gdrive::sync::drain_recovered_notes();
    Ok(recovered)
}

fn main() {
    #[cfg(target_os = "linux")]
    {
        // Evita fallos/stuttering del compositor DMA-BUF de WebKitGTK (AppImage, Wayland/NVIDIA).
        if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }
    }

    #[cfg(target_os = "linux")]
    {
        // En distribuciones Wayland modernas (Fedora, Arch, etc.), los paquetes AppImage
        // construidos en CI pueden incorporar librerías antiguas de Wayland incompatibles
        // con el compositor del host y drivers Mesa recientes, provocando el fallo
        // "Could not create default EGL display: EGL_BAD_PARAMETER" y pantalla negra.
        // Si detectamos la biblioteca nativa en el host y no está en LD_PRELOAD, relanzar
        // de forma transparente el proceso vinculando la biblioteca del sistema.
        if std::env::var("LYRA_WAYLAND_WRAPPED").is_err() {
            let candidate_libs = [
                "/usr/lib64/libwayland-client.so.0",
                "/lib64/libwayland-client.so.0",
                "/usr/lib/x86_64-linux-gnu/libwayland-client.so.0",
                "/usr/lib/libwayland-client.so.0",
            ];

            if let Some(host_lib) = candidate_libs.iter().find(|p| std::path::Path::new(p).exists()) {
                let current_preload = std::env::var("LD_PRELOAD").unwrap_or_default();
                if !current_preload.contains("libwayland-client") {
                    let new_preload = if current_preload.is_empty() {
                        host_lib.to_string()
                    } else {
                        format!("{}:{}", host_lib, current_preload)
                    };

                    if let Ok(current_exe) = std::env::current_exe() {
                        use std::os::unix::process::CommandExt;
                        let mut cmd = std::process::Command::new(current_exe);
                        cmd.args(std::env::args().skip(1));
                        cmd.env("LD_PRELOAD", new_preload);
                        cmd.env("LYRA_WAYLAND_WRAPPED", "1");
                        let _ = cmd.exec();
                    }
                }
            }
        }

        // En Wayland/WebKitGTK, el renderizador DMA-BUF provoca que al redimensionar,
        // arrastrar o poner la ventana en pantalla completa, el compositor estire el buffer
        // antiguo durante unos milisegundos produciendo parpadeo y contenido deformado.
        // Desactivar el renderizador DMA-BUF fuerza el uso del buffer sincronizado de GTK.
        if std::env::var("WEBKIT_DISABLE_DMABUF_RENDERER").is_err() {
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }
    }

    let mut initial_open_files = Vec::new();
    for arg in std::env::args().skip(1) {
        if arg.starts_with('-') {
            continue;
        }
        let p = std::path::PathBuf::from(&arg);
        if p.is_file() {
            initial_open_files.push(p.to_string_lossy().to_string());
        }
    }
    let pending_files = PendingOpenFiles(Arc::new(Mutex::new(initial_open_files)));
    let pending_single_instance = pending_files.clone();

    let app = tauri::Builder::default()
        .manage(pending_files)
        .manage(QuickNoteWindowState::default())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_single_instance::init(move |app, args, cwd| {
            if has_quick_note_arg(&args) {
                reveal_quick_note_window(app);
                return;
            }

            if let Some(window) = app.get_webview_window("main") {
                reveal_main_window(&window, true);
            }

            let mut incoming = Vec::new();
            for arg in args.into_iter().skip(1) {
                if arg.starts_with('-') {
                    continue;
                }
                let path = std::path::PathBuf::from(&arg);
                let full_path = if path.is_absolute() {
                    path
                } else {
                    std::path::PathBuf::from(&cwd).join(path)
                };
                if full_path.is_file() {
                    incoming.push(full_path.to_string_lossy().to_string());
                }
            }

            if !incoming.is_empty() {
                use tauri::Emitter;
                let _ = app.emit("lyra://open-files", incoming.clone());
                let mut lock = pending_single_instance.0.lock().unwrap_or_else(|p| p.into_inner());
                lock.extend(incoming);
            }
        }))
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    use tauri_plugin_global_shortcut::ShortcutState;
                    if event.state() == ShortcutState::Pressed {
                        if let Some(state) = app.try_state::<quick_note_shortcut::QuickNoteShortcutState>() {
                            if state.matches_shortcut(shortcut) {
                                reveal_quick_note_window(app);
                            }
                        }
                    }
                })
                .build(),
        )
        .setup(|app| {
            #[cfg(debug_assertions)]
            eprintln!(
                "[Lyra Backend] Iniciando v{} (compilado: {})",
                gdrive::BACKEND_VERSION,
                gdrive::BACKEND_BUILD_TIMESTAMP
            );

            if let Some(window) = app.get_webview_window("main") {
                if let Some(icon) = app.default_window_icon() {
                    let _ = window.set_icon(icon.clone());
                }
                #[cfg(target_os = "linux")]
                if let Ok(gtk_win) = window.gtk_window() {
                    use gtk::prelude::WidgetExt;
                    gtk_win.realize();
                }
                if has_minimized_arg(std::env::args()) {
                    let _ = window.show();
                    let _ = window.minimize();
                }
            }

            gdrive::sync::set_app_handle_for_recovery(app.handle().clone());

            if let Ok(doc_dir) = app.path().document_dir() {
                let lyra_root = doc_dir.join("lyra");
                match workspace::initialize_workspaces_at(&lyra_root) {
                    Ok(mut init) => {
                        if init.registry.active_workspace_id == "local" {
                            if let Ok(account) = gdrive::auth::verify_current_account(app.handle()) {
                                let account_ws_id = workspace::account_workspace_id_from_sub(&account.sub);
                                if init.registry.workspaces.contains_key(&account_ws_id) {
                                    if let Ok(account_dir) = workspace::resolve_workspace_dir(&lyra_root, &account_ws_id) {
                                        if account_dir.is_dir() {
                                            init.registry.active_workspace_id = account_ws_id.clone();
                                            init.active_dir = account_dir;
                                            init.active_rel = format!("{}/{}", workspace::WORKSPACES_DIR_NAME, account_ws_id);
                                            let _ = workspace::persist_active_workspace_at(&lyra_root, &account_ws_id, None);
                                        }
                                    }
                                }
                            }
                        }
                        let _ = workspace::init_workspace_gate(workspace::WorkspaceState {
                            workspace_id: init.registry.active_workspace_id.clone(),
                            workspace_dir: init.active_dir.clone(),
                            workspace_rel: init.active_rel.clone(),
                            account_sub: init
                                .registry
                                .workspaces
                                .get(&init.registry.active_workspace_id)
                                .and_then(|d| d.account_sub.clone()),
                            epoch: 1,
                        });
                    }
                    Err(err) => {
                        eprintln!("[Workspace] Error inicializando workspaces en {}: {err}", lyra_root.display());
                        let local_dir = lyra_root.join("workspaces").join("local");
                        if let Err(dir_err) = std::fs::create_dir_all(&local_dir) {
                            eprintln!("[Workspace] No se pudo crear fallback workspaces/local: {dir_err}");
                        }
                        let _ = workspace::init_workspace_gate(workspace::WorkspaceState {
                            workspace_id: "local".to_string(),
                            workspace_dir: local_dir,
                            workspace_rel: "workspaces/local".to_string(),
                            account_sub: None,
                            epoch: 1,
                        });
                    }
                }
            }

            watcher::start_workspace_watcher(app.handle().clone());

            let cleanup_handle = app.handle().clone();
            std::thread::spawn(move || {
                if let Ok(doc_dir) = cleanup_handle.path().document_dir() {
                    let fallback_dir = doc_dir.join("lyra").join("workspaces").join("local");
                    let target_dir = workspace::workspace_gate()
                        .try_read()
                        .map(|g| g.workspace_dir.clone())
                        .unwrap_or(fallback_dir);
                    gdrive::sync::clean_stale_tmp_save_files(&target_dir);
                }
            });

            let app_handle = app.handle().clone();
            std::thread::spawn(move || {
                // Fallback de seguridad: si el frontend no solicita mostrar la ventana,
                // forzar visibilidad tras 800ms para evitar que la app quede oculta.
                std::thread::sleep(std::time::Duration::from_millis(800));
                let handle = app_handle.clone();
                let _ = app_handle.run_on_main_thread(move || {
                    if has_quick_note_arg(std::env::args()) {
                        return;
                    }
                    if let Some(window) = handle.get_webview_window("main") {
                        if !window.is_visible().unwrap_or(true) {
                            reveal_main_window(&window, false);
                        }
                    }
                });
            });

            app.manage(spellcheck::init_spellcheck_state(app.handle()));
            app.manage(tts::init_tts_state());
            #[cfg(lyra_voice)]
            app.manage(voice::init_voice_state(app.handle()));

            if is_debug_build() {
                use tauri_plugin_autostart::ManagerExt;
                if app.autolaunch().is_enabled().unwrap_or(false) {
                    let _ = app.autolaunch().disable();
                }
            }

            let shortcut_state = quick_note_shortcut::QuickNoteShortcutState::default();
            quick_note_shortcut::register_quick_note_shortcut(app.handle(), &shortcut_state);
            app.manage(shortcut_state);

            let tray_handle = app.handle().clone();
            std::thread::spawn(move || {
                if should_enable_system_tray() {
                    let handle_for_main = tray_handle.clone();
                    let _ = tray_handle.run_on_main_thread(move || {
                        if let Err(_err) = build_system_tray(&handle_for_main) {
                            #[cfg(debug_assertions)]
                            eprintln!("[Tray] No se pudo inicializar el ícono de bandeja: {_err}");
                        }
                    });
                }
            });

            if has_quick_note_arg(std::env::args()) {
                reveal_quick_note_window(app.handle());
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "quick-note" {
                match event {
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        if let Some(state) = window.app_handle().try_state::<QuickNoteWindowState>() {
                            state.pending_reveal.store(false, Ordering::SeqCst);
                        }
                        let _ = window.hide();
                    }
                    tauri::WindowEvent::Destroyed => {
                        if let Some(state) = window.app_handle().try_state::<QuickNoteWindowState>() {
                            state.ready.store(false, Ordering::SeqCst);
                            state.pending_reveal.store(false, Ordering::SeqCst);
                        }
                    }
                    _ => {}
                }
                return;
            }
            if window.label() == "main" {
                #[cfg(lyra_voice)]
                if matches!(
                    event,
                    tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed
                ) {
                    if let Some(voice_state) = window.app_handle().try_state::<voice::VoiceState>() {
                        let _ = voice_state.stop_dictation();
                    }
                }
                match event {
                    tauri::WindowEvent::CloseRequested { api, .. }
                        if should_hide_main_on_close(is_app_exit_allowed_with(&ALLOW_APP_EXIT)) =>
                    {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                    tauri::WindowEvent::Destroyed if is_app_exit_allowed_with(&ALLOW_APP_EXIT) => {
                        quick_note_shortcut::unregister_quick_note_shortcuts(window.app_handle());
                        window.app_handle().exit(0);
                    }
                    _ => {}
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            open_folder,
            open_github_release,
            open_default_apps_settings,
            get_default_app_status,
            get_platform_os,
            show_main_window,
            open_main_from_quick_note,
            quick_note_ready,
            is_app_exit_requested,
            is_start_minimized,
            is_debug_build,
            is_wayland_session,
            quick_note_shortcut::get_quick_note_shortcut_status,
            quick_note_shortcut::set_quick_note_shortcut,
            quick_note_shortcut::retry_quick_note_shortcut_registration,
            #[cfg(lyra_voice)]
            voice::get_voice_backend_info,
            #[cfg(lyra_voice)]
            voice::models::get_voice_models_status,
            #[cfg(lyra_voice)]
            voice::models::download_voice_model,
            #[cfg(lyra_voice)]
            voice::models::cancel_voice_model_download,
            #[cfg(lyra_voice)]
            voice::models::delete_voice_model,
            #[cfg(lyra_voice)]
            voice::dictation::start_dictation,
            #[cfg(lyra_voice)]
            voice::dictation::stop_dictation,
            tts::tts_is_available,
            tts::tts_list_voices,
            tts::tts_speak,
            tts::tts_pause,
            tts::tts_resume,
            tts::tts_stop,
            tts::models::tts_get_models_status,
            tts::models::tts_download_model,
            tts::models::tts_cancel_model_download,
            tts::models::tts_delete_model,
            save_note_atomic,
            open_note_identity,
            unlink_external_note,
            external_note_exists,
            stat_external_note,
            metadata_identity,
            pending_save_conflicts,
            remap_note_identity,
            save_draft_file,
            read_draft_file,
            delete_draft_file,
            list_note_files_with_stats,
            create_note,
            folders::create_folder,
            folders::folder_info,
            folders::list_archived_folders,
            folders::set_folder_archived,
            folders::is_folder_explicitly_archived,
            folders::delete_archived_folder_permanently,
            folders::filter_existing_relative_paths,
            folders::move_folder_local,
            folders::move_note_local,
            folders::recover_archived_folder_to,
            folders::recover_archived_note_to,
            folders::recover_folder_move,
            folders::local_move_status,
            folders::pending_local_move,
            folders::acknowledge_local_move,
            import_external_files,
            get_pending_open_files,
            get_installation_info,
            check_native_update,
            apply_native_update,
            create_internal_welcome,
            check_and_drain_recovered_notes,
            search::search_workspace_notes,
            pdf_export::export_markdown_pdf,
            spellcheck::check_text,
            spellcheck::suggest_word,
            spellcheck::add_to_personal_dict,
            spellcheck::get_personal_dict,
            spellcheck::remove_from_personal_dict,
            spellcheck::add_to_ignored_words,
            spellcheck::get_ignored_words,
            spellcheck::remove_from_ignored_words,
            spellcheck::add_ignored_occurrence,
            spellcheck::get_ignored_occurrences,
            spellcheck::remove_ignored_occurrence,
            gdrive::get_backend_build_info,
            gdrive::gdrive_login,
            gdrive::gdrive_logout,
            gdrive::gdrive_cancel_login,
            gdrive::gdrive_cancel_sync,
            gdrive::gdrive_get_status,
            gdrive::gdrive_sync_now,
            gdrive::gdrive_delete_file,
            gdrive::gdrive_set_auto_sync,
            gdrive::gdrive_get_pending_authorizations,
            gdrive::gdrive_manage_local_notes,
            gdrive::gdrive_is_internal_welcome,
            was_welcome_deleted,
            gdrive::gdrive_authorize_pending,
            gdrive::gdrive_decline_pending,
            gdrive::gdrive_note_renamed,
            gdrive::archive_initialize,
            gdrive::archive_set,
            gdrive::archive_get_projection,
            gdrive::workspace_get_active,
            gdrive::gdrive_login_complete,
            gdrive::gdrive_logout_v3,
            gdrive::gdrive_get_notifications,
            gdrive::gdrive_acknowledge_notification,
            gdrive::gdrive_resolve_conflict,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(move |app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            if let Some(tts_state) = app_handle.try_state::<tts::TtsState>() {
                tts_state.stop_sync();
            }
        }
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = event {
            let mut incoming = Vec::new();
            for url in urls {
                if let Ok(path) = url.to_file_path() {
                    if path.is_file() {
                        incoming.push(path.to_string_lossy().to_string());
                    }
                }
            }
            if !incoming.is_empty() {
                if let Some(state) = app_handle.try_state::<PendingOpenFiles>() {
                    let mut lock = state.0.lock().unwrap_or_else(|p| p.into_inner());
                    lock.extend(incoming.clone());
                }
                use tauri::Emitter;
                let _ = app_handle.emit("lyra://open-files", incoming);
                if let Some(window) = app_handle.get_webview_window("main") {
                    reveal_main_window(&window, true);
                }
            }
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (app_handle, event);
    });
}
