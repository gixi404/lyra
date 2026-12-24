//! Limpieza controlada de artefactos de usuario e integración con el sistema operativo.
//!
//! Identificador de la aplicación: `com.lyra.dev`.
//! Garantía fundamental: jamás elimina ni modifica `~/Documents/lyra`
//! (`%USERPROFILE%\Documents\lyra`).

use serde::Serialize;
#[cfg(any(target_os = "linux", target_os = "windows", test))]
use std::fs;
#[cfg(any(target_os = "linux", target_os = "windows", test))]
use std::path::Path;
#[cfg(any(target_os = "linux", target_os = "windows"))]
use std::path::PathBuf;

#[cfg(any(target_os = "linux", target_os = "windows", test))]
pub const APP_IDENTIFIER: &str = "com.lyra.dev";

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CleanupReport {
    pub removed_paths: Vec<String>,
    pub cleaned_mimeapps: bool,
    pub updated_desktop_db: bool,
    pub dev_restricted: bool,
    pub warnings: Vec<String>,
}

/// Detecta si el proceso recibió el argumento `--cleanup-user-data` (saltando `argv[0]`).
pub fn has_cleanup_user_data_arg<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter().skip(1).any(|a| a.as_ref() == "--cleanup-user-data")
}

#[cfg(any(target_os = "linux", test))]
pub fn is_lyra_desktop_filename(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".desktop") && (lower.contains("lyra") || lower == "com.lyra.dev.desktop")
}

#[cfg(any(target_os = "linux", test))]
pub fn is_lyra_autostart_filename(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.contains("lyra") || lower.contains("com.lyra.dev")
}

#[cfg(any(target_os = "linux", test))]
fn is_lyra_desktop_entry_token(token: &str) -> bool {
    let lower = token.trim().to_ascii_lowercase();
    lower.ends_with(".desktop") && (lower.contains("lyra") || lower == "com.lyra.dev.desktop")
}

/// Elimina únicamente las referencias a archivos `.desktop` de Lyra dentro de un
/// `mimeapps.list`, preservando secciones, comentarios y asociaciones de otras apps.
#[cfg(any(target_os = "linux", test))]
pub fn strip_lyra_from_mimeapps_content(content: &str) -> (String, bool) {
    let mut out_lines: Vec<String> = Vec::new();
    let mut changed = false;

    for raw_line in content.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('[') {
            out_lines.push(raw_line.to_string());
            continue;
        }
        let Some((mime, rhs)) = raw_line.split_once('=') else {
            out_lines.push(raw_line.to_string());
            continue;
        };

        let trailing_semi = rhs.trim_end().ends_with(';');
        let tokens: Vec<&str> = rhs
            .split(';')
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .collect();
        let kept: Vec<&str> = tokens
            .iter()
            .copied()
            .filter(|t| !is_lyra_desktop_entry_token(t))
            .collect();

        if kept.len() == tokens.len() {
            out_lines.push(raw_line.to_string());
            continue;
        }

        changed = true;
        if kept.is_empty() {
            // Eliminar por completo la línea cuando Lyra era la única asociación.
            continue;
        }

        let mut joined = kept.join(";");
        if trailing_semi {
            joined.push(';');
        }
        out_lines.push(format!("{}={joined}", mime.trim_end()));
    }

    let mut result = out_lines.join("\n");
    if content.ends_with('\n') && !result.is_empty() {
        result.push('\n');
    }
    (result, changed)
}

#[cfg(any(target_os = "linux", test))]
fn remove_matching_files_in_dir<F>(
    dir: &Path,
    predicate: F,
    report: &mut CleanupReport,
) where
    F: Fn(&str) -> bool,
{
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if !predicate(name_str) {
            continue;
        }
        let path = entry.path();
        match fs::symlink_metadata(&path) {
            Ok(meta) => {
                let res = if meta.is_dir() && !meta.file_type().is_symlink() {
                    fs::remove_dir_all(&path)
                } else {
                    fs::remove_file(&path)
                };
                match res {
                    Ok(()) => report.removed_paths.push(path.to_string_lossy().into_owned()),
                    Err(e) => report
                        .warnings
                        .push(format!("No se pudo eliminar '{}': {e}", path.display())),
                }
            }
            Err(e) => report
                .warnings
                .push(format!("No se pudo inspeccionar '{}': {e}", path.display())),
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "windows", test))]
fn remove_dir_if_exists(dir: &Path, report: &mut CleanupReport) {
    if !dir.exists() {
        return;
    }
    match fs::remove_dir_all(dir) {
        Ok(()) => report.removed_paths.push(dir.to_string_lossy().into_owned()),
        Err(e) => report
            .warnings
            .push(format!("No se pudo eliminar '{}': {e}", dir.display())),
    }
}

#[cfg(any(target_os = "linux", test))]
fn clean_mimeapps_file(mimeapps_path: &Path, report: &mut CleanupReport) {
    let Ok(content) = fs::read_to_string(mimeapps_path) else {
        return;
    };
    let (cleaned, changed) = strip_lyra_from_mimeapps_content(&content);
    if !changed {
        return;
    }
    match fs::write(mimeapps_path, cleaned.as_bytes()) {
        Ok(()) => report.cleaned_mimeapps = true,
        Err(e) => report
            .warnings
            .push(format!("No se pudo actualizar '{}': {e}", mimeapps_path.display())),
    }
}

/// Elimina lanzadores `.desktop`, entradas de `mimeapps.list` y archivos de `autostart`
/// de usuario en Linux, sin tocar cachés ni `~/Documents/lyra`.
#[cfg(any(target_os = "linux", test))]
pub fn cleanup_linux_os_integration_at(
    data_home: &Path,
    config_home: &Path,
) -> CleanupReport {
    let mut report = CleanupReport::default();

    let apps_dir = data_home.join("applications");
    remove_matching_files_in_dir(&apps_dir, is_lyra_desktop_filename, &mut report);

    let mimeapps = config_home.join("mimeapps.list");
    clean_mimeapps_file(&mimeapps, &mut report);

    let autostart_dir = config_home.join("autostart");
    remove_matching_files_in_dir(&autostart_dir, is_lyra_autostart_filename, &mut report);

    report
}

/// Limpieza completa en Linux: integración con el SO + cachés/configuración/datos de la app
/// (`com.lyra.dev`). Nunca recibe ni toca `~/Documents/lyra`.
#[cfg(any(target_os = "linux", test))]
pub fn cleanup_linux_user_data_at(
    data_home: &Path,
    config_home: &Path,
    cache_home: &Path,
) -> CleanupReport {
    let mut report = cleanup_linux_os_integration_at(data_home, config_home);

    remove_dir_if_exists(&config_home.join(APP_IDENTIFIER), &mut report);
    remove_dir_if_exists(&data_home.join(APP_IDENTIFIER), &mut report);
    remove_dir_if_exists(&cache_home.join(APP_IDENTIFIER), &mut report);

    report
}

#[cfg(target_os = "linux")]
fn linux_xdg_dirs_from_env() -> Option<(PathBuf, PathBuf, PathBuf)> {
    let home = std::env::var_os("HOME").map(PathBuf::from)?;
    let data_home = std::env::var_os("XDG_DATA_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local").join("share"));
    let config_home = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".config"));
    let cache_home = std::env::var_os("XDG_CACHE_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".cache"));
    Some((data_home, config_home, cache_home))
}

#[cfg(target_os = "linux")]
fn run_update_desktop_database(apps_dir: &Path) -> bool {
    if !apps_dir.is_dir() {
        return false;
    }
    std::process::Command::new("update-desktop-database")
        .arg(apps_dir)
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(target_os = "linux")]
fn terminate_other_lyra_instances() {
    let self_pid = std::process::id().to_string();
    for name in ["Lyra", "lyra"] {
        if let Ok(output) = std::process::Command::new("pgrep")
            .args(["-x", name])
            .output()
        {
            if output.status.success() {
                let stdout = String::from_utf8_lossy(&output.stdout);
                for line in stdout.lines() {
                    let pid = line.trim();
                    if pid.is_empty() || pid == self_pid || !pid.bytes().all(|b| b.is_ascii_digit()) {
                        continue;
                    }
                    let _ = std::process::Command::new("kill")
                        .args(["-TERM", pid])
                        .status();
                }
            }
        }
    }
    std::thread::sleep(std::time::Duration::from_millis(300));
}

#[cfg(target_os = "windows")]
fn run_windows_cleanup_user_data() -> CleanupReport {
    let mut report = CleanupReport::default();

    // Cerrar otras instancias activas de Lyra excluyendo nuestro propio PID.
    let self_pid = std::process::id();
    let _ = std::process::Command::new("taskkill")
        .args(["/F", "/IM", "Lyra.exe", "/FI", &format!("PID ne {self_pid}")])
        .status();

    // Limpiar entradas de registro de usuario (autostart y clases registradas).
    let reg_deletions: &[&[&str]] = &[
        &["delete", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run", "/v", "Lyra", "/f"],
        &["delete", r"HKCU\Software\com.lyra.dev", "/f"],
        &["delete", r"HKCU\Software\Lyra", "/f"],
        &["delete", r"HKCU\Software\Classes\Applications\Lyra.exe", "/f"],
    ];
    for args in reg_deletions {
        let _ = std::process::Command::new("reg").args(*args).status();
    }

    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
        remove_dir_if_exists(&local_app_data.join(APP_IDENTIFIER), &mut report);
    }
    if let Some(app_data) = std::env::var_os("APPDATA").map(PathBuf::from) {
        remove_dir_if_exists(&app_data.join(APP_IDENTIFIER), &mut report);
    }

    report
}

/// Punto de entrada para `Lyra --cleanup-user-data`.
/// Termina otras instancias, limpia integración del SO y datos/cachés de `com.lyra.dev`,
/// preservando siempre `~/Documents/lyra` (`%USERPROFILE%\Documents\lyra`).
pub fn run_cleanup_user_data() -> Result<CleanupReport, String> {
    #[cfg(target_os = "linux")]
    {
        terminate_other_lyra_instances();
        let (data_home, config_home, cache_home) = linux_xdg_dirs_from_env()
            .ok_or_else(|| "No se pudo determinar el directorio HOME del usuario.".to_string())?;
        let mut report = cleanup_linux_user_data_at(&data_home, &config_home, &cache_home);
        report.updated_desktop_db = run_update_desktop_database(&data_home.join("applications"));
        Ok(report)
    }
    #[cfg(target_os = "windows")]
    {
        Ok(run_windows_cleanup_user_data())
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        Ok(CleanupReport::default())
    }
}

/// Restablece la integración con el SO desde Preferencias sin cerrar la app ni borrar
/// notas ni la configuración de usuario en `~/Documents/lyra`.
pub fn reset_os_integration() -> Result<CleanupReport, String> {
    if crate::default_app::is_os_registration_blocked_in_dev() {
        return Ok(CleanupReport {
            dev_restricted: true,
            ..CleanupReport::default()
        });
    }

    #[cfg(target_os = "linux")]
    {
        let (data_home, config_home, _cache_home) = linux_xdg_dirs_from_env()
            .ok_or_else(|| "No se pudo determinar el directorio HOME del usuario.".to_string())?;
        let mut report = cleanup_linux_os_integration_at(&data_home, &config_home);
        report.updated_desktop_db = run_update_desktop_database(&data_home.join("applications"));
        Ok(report)
    }
    #[cfg(target_os = "windows")]
    {
        let report = CleanupReport::default();
        let reg_deletions: &[&[&str]] = &[
            &["delete", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run", "/v", "Lyra", "/f"],
            &["delete", r"HKCU\Software\Classes\Applications\Lyra.exe", "/f"],
        ];
        for args in reg_deletions {
            let _ = std::process::Command::new("reg").args(*args).status();
        }
        Ok(report)
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        Ok(CleanupReport::default())
    }
}

#[tauri::command]
pub fn reset_os_integration_cmd() -> Result<CleanupReport, String> {
    reset_os_integration()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn detects_cleanup_user_data_cli_flag() {
        assert!(has_cleanup_user_data_arg(["lyra", "--cleanup-user-data"]));
        assert!(has_cleanup_user_data_arg(["Lyra.exe", "--minimized", "--cleanup-user-data"]));
        assert!(!has_cleanup_user_data_arg(["--cleanup-user-data"]));
        assert!(!has_cleanup_user_data_arg(["lyra"]));
        assert!(!has_cleanup_user_data_arg(["lyra", "--cleanup-user-data=1"]));
    }

    #[test]
    fn matches_lyra_desktop_and_autostart_filenames_only() {
        assert!(is_lyra_desktop_filename("lyra.desktop"));
        assert!(is_lyra_desktop_filename("Lyra.desktop"));
        assert!(is_lyra_desktop_filename("com.lyra.dev.desktop"));
        assert!(is_lyra_desktop_filename("appimagekit_1234-lyra.desktop"));
        assert!(!is_lyra_desktop_filename("gedit.desktop"));
        assert!(!is_lyra_desktop_filename("lyra.txt"));

        assert!(is_lyra_autostart_filename("Lyra.desktop"));
        assert!(is_lyra_autostart_filename("com.lyra.dev.desktop"));
        assert!(!is_lyra_autostart_filename("other-app.desktop"));
    }

    #[test]
    fn strip_lyra_from_mimeapps_preserves_other_apps_and_sections() {
        let input = "\
# comentario
[Default Applications]
text/plain=lyra.desktop;
text/markdown=com.lyra.dev.desktop;org.gnome.TextEditor.desktop;
application/pdf=evince.desktop;

[Added Associations]
text/plain=gedit.desktop;lyra.desktop;code.desktop;
text/x-markdown=lyra.desktop
";
        let (out, changed) = strip_lyra_from_mimeapps_content(input);
        assert!(changed);
        let expected = "\
# comentario
[Default Applications]
text/markdown=org.gnome.TextEditor.desktop;
application/pdf=evince.desktop;

[Added Associations]
text/plain=gedit.desktop;code.desktop;
";
        assert_eq!(out, expected);

        let (out2, changed2) = strip_lyra_from_mimeapps_content(&out);
        assert!(!changed2);
        assert_eq!(out2, out);
    }

    #[test]
    fn cleanup_linux_user_data_removes_only_lyra_artifacts_and_preserves_documents() {
        let tmp = tempdir().unwrap();
        let data_home = tmp.path().join("data");
        let config_home = tmp.path().join("config");
        let cache_home = tmp.path().join("cache");
        let docs_lyra = tmp.path().join("Documents").join("lyra");

        fs::create_dir_all(data_home.join("applications")).unwrap();
        fs::create_dir_all(config_home.join("autostart")).unwrap();
        fs::create_dir_all(config_home.join(APP_IDENTIFIER)).unwrap();
        fs::create_dir_all(data_home.join(APP_IDENTIFIER).join("voice-models")).unwrap();
        fs::create_dir_all(cache_home.join(APP_IDENTIFIER).join("webkit")).unwrap();
        fs::create_dir_all(&docs_lyra).unwrap();

        fs::write(data_home.join("applications/lyra.desktop"), "[Desktop Entry]\nName=Lyra").unwrap();
        fs::write(data_home.join("applications/com.lyra.dev.desktop"), "[Desktop Entry]\nName=Lyra").unwrap();
        fs::write(data_home.join("applications/gedit.desktop"), "[Desktop Entry]\nName=GEdit").unwrap();

        fs::write(config_home.join("autostart/Lyra.desktop"), "[Desktop Entry]\nName=Lyra").unwrap();
        fs::write(config_home.join("autostart/other.desktop"), "[Desktop Entry]\nName=Other").unwrap();

        fs::write(
            config_home.join("mimeapps.list"),
            "[Default Applications]\ntext/plain=lyra.desktop;\ntext/markdown=com.lyra.dev.desktop;gedit.desktop;\n",
        )
        .unwrap();

        fs::write(config_home.join(APP_IDENTIFIER).join("prefs.json"), "{}").unwrap();
        fs::write(data_home.join(APP_IDENTIFIER).join("voice-models/model.bin"), b"data").unwrap();
        fs::write(cache_home.join(APP_IDENTIFIER).join("webkit/cache.db"), b"cache").unwrap();
        fs::write(docs_lyra.join("mi_nota.txt"), "datos del usuario").unwrap();

        let report = cleanup_linux_user_data_at(&data_home, &config_home, &cache_home);
        assert!(report.cleaned_mimeapps);
        assert!(report.warnings.is_empty());

        // Artefactos de Lyra eliminados
        assert!(!data_home.join("applications/lyra.desktop").exists());
        assert!(!data_home.join("applications/com.lyra.dev.desktop").exists());
        assert!(!config_home.join("autostart/Lyra.desktop").exists());
        assert!(!config_home.join(APP_IDENTIFIER).exists());
        assert!(!data_home.join(APP_IDENTIFIER).exists());
        assert!(!cache_home.join(APP_IDENTIFIER).exists());

        // Otras apps y mimeapps intactos
        assert!(data_home.join("applications/gedit.desktop").exists());
        assert!(config_home.join("autostart/other.desktop").exists());
        let mime_after = fs::read_to_string(config_home.join("mimeapps.list")).unwrap();
        assert!(!mime_after.contains("lyra"));
        assert!(mime_after.contains("text/markdown=gedit.desktop;"));

        // ~/Documents/lyra intacto
        assert_eq!(fs::read_to_string(docs_lyra.join("mi_nota.txt")).unwrap(), "datos del usuario");
    }

    #[test]
    fn reset_os_integration_is_restricted_in_debug_builds() {
        let report = reset_os_integration().expect("must return controlled report");
        assert!(report.dev_restricted);
        assert!(report.removed_paths.is_empty());
    }
}
