use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicU64;
#[cfg(target_os = "linux")]
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut};

pub const DEFAULT_QUICK_NOTE_SHORTCUT: &str = "Ctrl+Alt+N";
const SHORTCUT_CONFIG_FILE: &str = "quick_note_shortcut.txt";

#[cfg(target_os = "linux")]
const GNOME_KEYBINDINGS_SCHEMA: &str = "org.gnome.settings-daemon.plugins.media-keys";
#[cfg(target_os = "linux")]
const GNOME_CUSTOM_KEYBINDING_SCHEMA: &str =
    "org.gnome.settings-daemon.plugins.media-keys.custom-keybinding";
#[cfg(any(target_os = "linux", test))]
pub const GNOME_QUICK_NOTE_KEYBINDING_PATH: &str =
    "/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/lyra-quick-note/";
#[cfg(target_os = "linux")]
const QUICK_NOTE_NAME: &str = "Lyra Quick Note";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedShortcutSpec {
    pub canonical: String,
    pub xdg_portal: String,
    pub gnome: String,
    pub shortcut: Shortcut,
}

#[derive(Clone, Debug, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QuickNoteShortcutStatus {
    pub ok: bool,
    pub registered: bool,
    pub conflict: bool,
    pub mechanism: String,
    pub shortcut: String,
    pub message: Option<String>,
    pub error: Option<String>,
}

impl Default for QuickNoteShortcutStatus {
    fn default() -> Self {
        Self {
            ok: false,
            registered: false,
            conflict: false,
            mechanism: "pending".to_string(),
            shortcut: DEFAULT_QUICK_NOTE_SHORTCUT.to_string(),
            message: None,
            error: None,
        }
    }
}

#[derive(Default)]
struct InnerShortcutState {
    status: QuickNoteShortcutStatus,
    active_shortcut: Option<Shortcut>,
}

#[derive(Clone, Default)]
pub struct QuickNoteShortcutState {
    inner: Arc<Mutex<InnerShortcutState>>,
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    portal_generation: Arc<AtomicU64>,
}

impl QuickNoteShortcutState {
    pub fn get(&self) -> QuickNoteShortcutStatus {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .status
            .clone()
    }

    pub fn active_shortcut(&self) -> Option<Shortcut> {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .active_shortcut
    }

    pub fn set_active(&self, status: QuickNoteShortcutStatus, shortcut: Option<Shortcut>) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.status = status;
        guard.active_shortcut = shortcut;
    }

    pub fn matches_shortcut(&self, candidate: &Shortcut) -> bool {
        let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.active_shortcut.as_ref() == Some(candidate)
    }

    #[cfg(target_os = "linux")]
    pub fn next_portal_generation(&self) -> u64 {
        self.portal_generation.fetch_add(1, Ordering::SeqCst) + 1
    }

    #[cfg(target_os = "linux")]
    pub fn is_current_portal_generation(&self, gen_id: u64) -> bool {
        self.portal_generation.load(Ordering::SeqCst) == gen_id
    }
}

fn map_main_key(token: &str) -> Option<(String, Code, String, String)> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    match lower.as_str() {
        "ctrl" | "control" | "alt" | "option" | "shift" | "super" | "meta" | "cmd"
        | "command" | "win" | "esc" | "escape" => return None,
        "space" | "spacebar" | " " => {
            return Some((
                "Space".into(),
                Code::Space,
                "space".into(),
                "space".into(),
            ))
        }
        "enter" | "return" => {
            return Some((
                "Enter".into(),
                Code::Enter,
                "Return".into(),
                "Return".into(),
            ))
        }
        "tab" => return Some(("Tab".into(), Code::Tab, "Tab".into(), "Tab".into())),
        "backspace" => {
            return Some((
                "Backspace".into(),
                Code::Backspace,
                "BackSpace".into(),
                "BackSpace".into(),
            ))
        }
        "delete" | "del" => {
            return Some((
                "Delete".into(),
                Code::Delete,
                "Delete".into(),
                "Delete".into(),
            ))
        }
        "insert" | "ins" => {
            return Some((
                "Insert".into(),
                Code::Insert,
                "Insert".into(),
                "Insert".into(),
            ))
        }
        "home" => return Some(("Home".into(), Code::Home, "Home".into(), "Home".into())),
        "end" => return Some(("End".into(), Code::End, "End".into(), "End".into())),
        "pageup" => {
            return Some((
                "PageUp".into(),
                Code::PageUp,
                "Page_Up".into(),
                "Page_Up".into(),
            ))
        }
        "pagedown" => {
            return Some((
                "PageDown".into(),
                Code::PageDown,
                "Page_Down".into(),
                "Page_Down".into(),
            ))
        }
        "up" | "arrowup" => return Some(("Up".into(), Code::ArrowUp, "Up".into(), "Up".into())),
        "down" | "arrowdown" => {
            return Some(("Down".into(), Code::ArrowDown, "Down".into(), "Down".into()))
        }
        "left" | "arrowleft" => {
            return Some(("Left".into(), Code::ArrowLeft, "Left".into(), "Left".into()))
        }
        "right" | "arrowright" => {
            return Some((
                "Right".into(),
                Code::ArrowRight,
                "Right".into(),
                "Right".into(),
            ))
        }
        "f1" => return Some(("F1".into(), Code::F1, "F1".into(), "F1".into())),
        "f2" => return Some(("F2".into(), Code::F2, "F2".into(), "F2".into())),
        "f3" => return Some(("F3".into(), Code::F3, "F3".into(), "F3".into())),
        "f4" => return Some(("F4".into(), Code::F4, "F4".into(), "F4".into())),
        "f5" => return Some(("F5".into(), Code::F5, "F5".into(), "F5".into())),
        "f6" => return Some(("F6".into(), Code::F6, "F6".into(), "F6".into())),
        "f7" => return Some(("F7".into(), Code::F7, "F7".into(), "F7".into())),
        "f8" => return Some(("F8".into(), Code::F8, "F8".into(), "F8".into())),
        "f9" => return Some(("F9".into(), Code::F9, "F9".into(), "F9".into())),
        "f10" => return Some(("F10".into(), Code::F10, "F10".into(), "F10".into())),
        "f11" => return Some(("F11".into(), Code::F11, "F11".into(), "F11".into())),
        "f12" => return Some(("F12".into(), Code::F12, "F12".into(), "F12".into())),
        _ => {}
    }

    if lower.len() == 1 {
        let ch = lower.chars().next()?;
        let code = match ch {
            'a' => Code::KeyA,
            'b' => Code::KeyB,
            'c' => Code::KeyC,
            'd' => Code::KeyD,
            'e' => Code::KeyE,
            'f' => Code::KeyF,
            'g' => Code::KeyG,
            'h' => Code::KeyH,
            'i' => Code::KeyI,
            'j' => Code::KeyJ,
            'k' => Code::KeyK,
            'l' => Code::KeyL,
            'm' => Code::KeyM,
            'n' => Code::KeyN,
            'o' => Code::KeyO,
            'p' => Code::KeyP,
            'q' => Code::KeyQ,
            'r' => Code::KeyR,
            's' => Code::KeyS,
            't' => Code::KeyT,
            'u' => Code::KeyU,
            'v' => Code::KeyV,
            'w' => Code::KeyW,
            'x' => Code::KeyX,
            'y' => Code::KeyY,
            'z' => Code::KeyZ,
            '0' => Code::Digit0,
            '1' => Code::Digit1,
            '2' => Code::Digit2,
            '3' => Code::Digit3,
            '4' => Code::Digit4,
            '5' => Code::Digit5,
            '6' => Code::Digit6,
            '7' => Code::Digit7,
            '8' => Code::Digit8,
            '9' => Code::Digit9,
            _ => return None,
        };
        let upper = ch.to_ascii_uppercase().to_string();
        let lower_s = ch.to_string();
        return Some((upper, code, lower_s.clone(), lower_s));
    }

    None
}

/// Parsea y valida una combinación de atajo (requiere >= 1 modificador + tecla principal).
pub fn parse_shortcut_spec(raw: &str) -> Result<ParsedShortcutSpec, String> {
    let parts: Vec<&str> = raw
        .split('+')
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .collect();
    if parts.len() < 2 {
        return Err("Shortcut requires at least one modifier and one main key".into());
    }

    let mut has_ctrl = false;
    let mut has_alt = false;
    let mut has_shift = false;
    let mut has_super = false;
    let mut main_key: Option<(String, Code, String, String)> = None;

    for part in parts {
        match part.to_ascii_lowercase().as_str() {
            "ctrl" | "control" => has_ctrl = true,
            "alt" | "option" => has_alt = true,
            "shift" => has_shift = true,
            "super" | "meta" | "cmd" | "command" | "win" => has_super = true,
            _ => {
                if main_key.is_some() {
                    return Err("Shortcut cannot contain multiple main keys".into());
                }
                main_key = map_main_key(part);
                if main_key.is_none() {
                    return Err(format!("Unsupported shortcut key: '{part}'"));
                }
            }
        }
    }

    if !has_ctrl && !has_alt && !has_shift && !has_super {
        return Err("Shortcut must include at least one modifier".into());
    }
    let (canon_key, code, xdg_key, gnome_key) =
        main_key.ok_or_else(|| "Shortcut is missing a main key".to_string())?;

    let mut mods = Modifiers::empty();
    let mut canon_parts = Vec::new();
    let mut xdg_parts = Vec::new();
    let mut gnome_prefix = String::new();

    if has_ctrl {
        mods |= Modifiers::CONTROL;
        canon_parts.push("Ctrl");
        xdg_parts.push("CTRL");
        gnome_prefix.push_str("<Control>");
    }
    if has_alt {
        mods |= Modifiers::ALT;
        canon_parts.push("Alt");
        xdg_parts.push("ALT");
        gnome_prefix.push_str("<Alt>");
    }
    if has_shift {
        mods |= Modifiers::SHIFT;
        canon_parts.push("Shift");
        xdg_parts.push("SHIFT");
        gnome_prefix.push_str("<Shift>");
    }
    if has_super {
        mods |= Modifiers::SUPER;
        canon_parts.push("Super");
        xdg_parts.push("LOGO");
        gnome_prefix.push_str("<Super>");
    }

    canon_parts.push(&canon_key);
    xdg_parts.push(&xdg_key);

    Ok(ParsedShortcutSpec {
        canonical: canon_parts.join("+"),
        xdg_portal: xdg_parts.join("+"),
        gnome: format!("{gnome_prefix}{gnome_key}"),
        shortcut: Shortcut::new(Some(mods), code),
    })
}

fn shortcut_config_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join(SHORTCUT_CONFIG_FILE))
}

fn load_stored_shortcut_spec_at(path: Option<&Path>) -> ParsedShortcutSpec {
    if let Some(p) = path {
        if let Ok(raw) = std::fs::read_to_string(p) {
            if let Ok(parsed) = parse_shortcut_spec(raw.trim()) {
                return parsed;
            }
        }
    }
    parse_shortcut_spec(DEFAULT_QUICK_NOTE_SHORTCUT)
        .expect("default shortcut Ctrl+Alt+N must always be valid")
}

fn save_stored_shortcut_at(path: Option<&Path>, canonical: &str) {
    if let Some(p) = path {
        let _ = crate::workspace::write_file_atomic_durable(p, canonical.as_bytes());
    }
}

fn load_stored_shortcut_spec(app: &AppHandle) -> ParsedShortcutSpec {
    let path = shortcut_config_path(app);
    load_stored_shortcut_spec_at(path.as_deref())
}

fn save_stored_shortcut(app: &AppHandle, canonical: &str) {
    let path = shortcut_config_path(app);
    save_stored_shortcut_at(path.as_deref(), canonical);
}

/// Parsea una lista GVariant de `gsettings` (ej. `['a', 'b']` o `@as []`) en un `Vec<String>`.
#[cfg(any(target_os = "linux", test))]
pub fn parse_gsettings_string_array(raw: &str) -> Vec<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "@as []" || trimmed == "[]" {
        return Vec::new();
    }
    let inner = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed);

    let mut items = Vec::new();
    for part in inner.split(',') {
        let token = part.trim();
        let unquoted = token
            .strip_prefix('\'')
            .and_then(|s| s.strip_suffix('\''))
            .or_else(|| token.strip_prefix('"').and_then(|s| s.strip_suffix('"')))
            .unwrap_or(token)
            .trim();
        if !unquoted.is_empty() {
            items.push(unquoted.to_string());
        }
    }
    items
}

/// Formatea un `Vec<String>` como literal de array de cadenas para `gsettings set`.
#[cfg(any(target_os = "linux", test))]
pub fn format_gsettings_string_array(items: &[String]) -> String {
    if items.is_empty() {
        return "[]".to_string();
    }
    let quoted: Vec<String> = items
        .iter()
        .map(|item| format!("'{}'", item.replace('\'', "\\'")))
        .collect();
    format!("[{}]", quoted.join(", "))
}

/// Fusiona de forma idempotente `entry_path` dentro de la lista `custom-keybindings`
/// de GNOME preservando los atajos existentes del usuario.
#[cfg(any(target_os = "linux", test))]
pub fn merge_gnome_custom_keybindings(existing_raw: &str, entry_path: &str) -> Option<String> {
    let mut items = parse_gsettings_string_array(existing_raw);
    let count = items.iter().filter(|item| item.as_str() == entry_path).count();
    if count == 1 {
        return None;
    }
    if count > 1 {
        items.retain(|item| item.as_str() != entry_path);
    }
    items.push(entry_path.to_string());
    Some(format_gsettings_string_array(&items))
}

/// Formatea de forma segura el comando `<ejecutable> --quick-note` a partir de la ruta
/// del binario actual (usando `lyra --quick-note` si está instalado en ruta estándar).
#[cfg(any(target_os = "linux", test))]
pub fn format_quick_note_command(exe_path: &Path) -> String {
    let normalized = exe_path.to_string_lossy();
    if matches!(
        normalized.as_ref(),
        "/usr/bin/lyra" | "/usr/bin/Lyra" | "/usr/local/bin/lyra" | "/usr/local/bin/Lyra"
    ) {
        return "lyra --quick-note".to_string();
    }
    if normalized.chars().any(|c| c.is_whitespace() || c == '"' || c == '\'') {
        let escaped = normalized.replace('"', "\\\"");
        format!("\"{escaped}\" --quick-note")
    } else {
        format!("{normalized} --quick-note")
    }
}

#[cfg(target_os = "linux")]
fn is_gnome_desktop() -> bool {
    std::env::var("XDG_CURRENT_DESKTOP")
        .map(|val| val.to_ascii_uppercase().contains("GNOME"))
        .unwrap_or(false)
}

#[cfg(target_os = "linux")]
fn gsettings_get(schema: &str, key: &str) -> Result<String, String> {
    let output = std::process::Command::new("gsettings")
        .args(["get", schema, key])
        .output()
        .map_err(|e| format!("Failed to invoke gsettings: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("gsettings get failed: {}", stderr.trim()));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[cfg(target_os = "linux")]
fn gsettings_set(schema: &str, key: &str, value: &str) -> Result<(), String> {
    let output = std::process::Command::new("gsettings")
        .args(["set", schema, key, value])
        .output()
        .map_err(|e| format!("Failed to invoke gsettings: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("gsettings set failed: {}", stderr.trim()));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn unquote_gsettings_string(raw: &str) -> String {
    let trimmed = raw.trim();
    trimmed
        .strip_prefix('\'')
        .and_then(|s| s.strip_suffix('\''))
        .unwrap_or(trimmed)
        .to_string()
}

#[cfg(target_os = "linux")]
fn ensure_gnome_custom_shortcut(gnome_binding: &str) -> Result<(), String> {
    if !is_gnome_desktop() {
        return Err("Desktop environment is not GNOME".to_string());
    }

    let exe_path = std::env::current_exe()
        .map_err(|e| format!("Could not resolve current executable: {e}"))?;
    let expected_command = format_quick_note_command(&exe_path);

    let entry_schema = format!("{GNOME_CUSTOM_KEYBINDING_SCHEMA}:{GNOME_QUICK_NOTE_KEYBINDING_PATH}");
    let current_list = gsettings_get(GNOME_KEYBINDINGS_SCHEMA, "custom-keybindings")?;
    let merged_list = merge_gnome_custom_keybindings(&current_list, GNOME_QUICK_NOTE_KEYBINDING_PATH);

    let current_name = gsettings_get(&entry_schema, "name")
        .map(|s| unquote_gsettings_string(&s))
        .unwrap_or_default();
    let current_command = gsettings_get(&entry_schema, "command")
        .map(|s| unquote_gsettings_string(&s))
        .unwrap_or_default();
    let current_binding = gsettings_get(&entry_schema, "binding")
        .map(|s| unquote_gsettings_string(&s))
        .unwrap_or_default();

    if merged_list.is_none()
        && current_name == QUICK_NOTE_NAME
        && current_command == expected_command
        && current_binding == gnome_binding
    {
        return Ok(());
    }

    if current_name != QUICK_NOTE_NAME {
        gsettings_set(&entry_schema, "name", QUICK_NOTE_NAME)?;
    }
    if current_command != expected_command {
        gsettings_set(&entry_schema, "command", &expected_command)?;
    }
    if current_binding != gnome_binding {
        gsettings_set(&entry_schema, "binding", gnome_binding)?;
    }
    if let Some(new_list) = merged_list {
        gsettings_set(GNOME_KEYBINDINGS_SCHEMA, "custom-keybindings", &new_list)?;
    }

    Ok(())
}

#[cfg(target_os = "linux")]
fn ensure_portal_desktop_file_at(
    identifier: &str,
    exe_path: &Path,
    system_dirs: &[&Path],
    user_applications_dir: &Path,
) -> Result<Option<PathBuf>, String> {
    let desktop_filename = format!("{identifier}.desktop");
    for dir in system_dirs {
        if dir.join(&desktop_filename).is_file() {
            return Ok(None);
        }
    }

    let user_desktop = user_applications_dir.join(&desktop_filename);
    if user_desktop.is_file() {
        return Ok(None);
    }

    std::fs::create_dir_all(user_applications_dir)
        .map_err(|e| format!("Could not create applications dir: {e}"))?;

    let content = format_portal_desktop_entry(identifier, exe_path);
    std::fs::write(&user_desktop, content)
        .map_err(|e| format!("Could not write desktop entry: {e}"))?;

    Ok(Some(user_desktop))
}

#[cfg(target_os = "linux")]
fn format_portal_desktop_entry(_identifier: &str, exe_path: &Path) -> String {
    let exec_line = format_quick_note_exec(exe_path);
    format!(
        "[Desktop Entry]\nType=Application\nName=Lyra\nExec={exec_line} %U\nNoDisplay=true\nTerminal=false\nCategories=Utility;TextEditor;\n"
    )
}

#[cfg(target_os = "linux")]
fn format_quick_note_exec(exe_path: &Path) -> String {
    let normalized = exe_path.to_string_lossy();
    if normalized.chars().any(|c| c.is_whitespace() || c == '"' || c == '\'') {
        let escaped = normalized.replace('"', "\\\"");
        format!("\"{escaped}\"")
    } else {
        normalized.into_owned()
    }
}

#[cfg(target_os = "linux")]
fn ensure_portal_desktop_file(identifier: &str) {
    if cfg!(debug_assertions) {
        return;
    }
    let Ok(exe_path) = std::env::current_exe() else {
        return;
    };
    let home = match std::env::var_os("HOME") {
        Some(h) if !h.is_empty() => PathBuf::from(h),
        _ => return,
    };
    let user_apps = home.join(".local/share/applications");
    let sys_usr = Path::new("/usr/share/applications");
    let sys_local = Path::new("/usr/local/share/applications");
    let _ = ensure_portal_desktop_file_at(identifier, &exe_path, &[sys_usr, sys_local], &user_apps);
}

#[cfg(target_os = "linux")]
async fn try_register_xdg_portal(
    app: AppHandle,
    state: QuickNoteShortcutState,
    spec: &ParsedShortcutSpec,
) -> Result<(), String> {
    use ashpd::desktop::global_shortcuts::{GlobalShortcuts, NewShortcut};
    use ashpd::AppID;
    use futures_util::StreamExt;
    use std::str::FromStr;

    let identifier = app.config().identifier.clone();
    ensure_portal_desktop_file(&identifier);

    let app_id = AppID::from_str(&identifier)
        .map_err(|e| format!("Invalid portal AppID '{identifier}': {e}"))?;
    let _ = ashpd::register_host_app(app_id).await;

    let portal = GlobalShortcuts::new()
        .await
        .map_err(|e| format!("GlobalShortcuts portal unavailable: {e}"))?;
    let session = portal
        .create_session()
        .await
        .map_err(|e| format!("Could not create portal session: {e}"))?;

    let shortcut = NewShortcut::new("lyra-quick-note", QUICK_NOTE_NAME)
        .preferred_trigger(Some(spec.xdg_portal.as_str()));
    let request = portal
        .bind_shortcuts(&session, &[shortcut], None)
        .await
        .map_err(|e| format!("bind_shortcuts request failed: {e}"))?;
    let response = request
        .response()
        .map_err(|e| format!("bind_shortcuts rejected: {e}"))?;
    if response.shortcuts().is_empty() {
        return Err("No shortcuts were bound by portal".to_string());
    }

    state.set_active(
        QuickNoteShortcutStatus {
            ok: true,
            registered: true,
            conflict: false,
            mechanism: "xdg_portal".to_string(),
            shortcut: spec.canonical.clone(),
            message: None,
            error: None,
        },
        Some(spec.shortcut),
    );

    let mut activated = portal
        .receive_activated()
        .await
        .map_err(|e| format!("Could not subscribe to portal activated signal: {e}"))?;

    let gen_id = state.next_portal_generation();
    let state_for_task = state.clone();
    tauri::async_runtime::spawn(async move {
        let _keep_session = session;
        while let Some(event) = activated.next().await {
            if !state_for_task.is_current_portal_generation(gen_id) {
                break;
            }
            if event.shortcut_id() == "lyra-quick-note" {
                crate::reveal_quick_note_window(&app);
            }
        }
    });

    Ok(())
}

#[cfg(target_os = "linux")]
async fn register_wayland_cascade(
    app: AppHandle,
    state: QuickNoteShortcutState,
    spec: ParsedShortcutSpec,
) {
    match try_register_xdg_portal(app, state.clone(), &spec).await {
        Ok(()) => (),
        Err(portal_err) => match ensure_gnome_custom_shortcut(&spec.gnome) {
            Ok(()) => {
                state.set_active(
                    QuickNoteShortcutStatus {
                        ok: true,
                        registered: true,
                        conflict: false,
                        mechanism: "gnome_gsettings".to_string(),
                        shortcut: spec.canonical,
                        message: None,
                        error: None,
                    },
                    Some(spec.shortcut),
                );
            }
            Err(gnome_err) => {
                let err_msg = format!("{portal_err}; {gnome_err}");
                eprintln!("[QuickNote] No se pudo registrar el atajo en Wayland ({err_msg})");
                state.set_active(
                    QuickNoteShortcutStatus {
                        ok: false,
                        registered: false,
                        conflict: false,
                        mechanism: "failed".to_string(),
                        shortcut: spec.canonical,
                        message: Some(err_msg.clone()),
                        error: Some(err_msg),
                    },
                    None,
                );
            }
        },
    }
}

pub fn register_quick_note_shortcut(app: &AppHandle, state: &QuickNoteShortcutState) {
    let spec = load_stored_shortcut_spec(app);

    #[cfg(target_os = "linux")]
    if crate::is_wayland_session() {
        let app_clone = app.clone();
        let state_clone = state.clone();
        tauri::async_runtime::spawn(async move {
            register_wayland_cascade(app_clone, state_clone, spec).await;
        });
        return;
    }

    match app.global_shortcut().register(spec.shortcut) {
        Ok(()) => {
            state.set_active(
                QuickNoteShortcutStatus {
                    ok: true,
                    registered: true,
                    conflict: false,
                    mechanism: "global_shortcut".to_string(),
                    shortcut: spec.canonical,
                    message: None,
                    error: None,
                },
                Some(spec.shortcut),
            );
        }
        Err(err) => {
            let err_str = err.to_string();
            eprintln!("[QuickNote] No se pudo registrar el atajo global {}: {err_str}", spec.canonical);
            state.set_active(
                QuickNoteShortcutStatus {
                    ok: false,
                    registered: false,
                    conflict: true,
                    mechanism: "failed".to_string(),
                    shortcut: spec.canonical,
                    message: Some(err_str.clone()),
                    error: Some(err_str),
                },
                None,
            );
        }
    }
}

pub fn unregister_quick_note_shortcuts(app: &AppHandle) {
    let _ = app.global_shortcut().unregister_all();
}

#[tauri::command]
pub fn get_quick_note_shortcut_status(
    state: State<'_, QuickNoteShortcutState>,
) -> QuickNoteShortcutStatus {
    state.get()
}

#[tauri::command]
pub async fn set_quick_note_shortcut(
    app: AppHandle,
    state: State<'_, QuickNoteShortcutState>,
    shortcut: String,
) -> Result<QuickNoteShortcutStatus, String> {
    let new_spec = parse_shortcut_spec(&shortcut)?;

    #[cfg(target_os = "linux")]
    if crate::is_wayland_session() {
        save_stored_shortcut(&app, &new_spec.canonical);
        register_wayland_cascade(app, state.inner().clone(), new_spec).await;
        return Ok(state.get());
    }

    let previous_status = state.get();
    let previous_shortcut = state.active_shortcut();

    if let Some(prev) = previous_shortcut {
        let _ = app.global_shortcut().unregister(prev);
    }

    match app.global_shortcut().register(new_spec.shortcut) {
        Ok(()) => {
            save_stored_shortcut(&app, &new_spec.canonical);
            let next_status = QuickNoteShortcutStatus {
                ok: true,
                registered: true,
                conflict: false,
                mechanism: "global_shortcut".to_string(),
                shortcut: new_spec.canonical,
                message: None,
                error: None,
            };
            state.set_active(next_status.clone(), Some(new_spec.shortcut));
            Ok(next_status)
        }
        Err(err) => {
            let mut prev_restored = false;
            if let Some(prev) = previous_shortcut {
                prev_restored = app.global_shortcut().register(prev).is_ok();
            }
            let err_str = err.to_string();
            let conflict_status = QuickNoteShortcutStatus {
                ok: false,
                registered: prev_restored && previous_status.registered,
                conflict: true,
                mechanism: if prev_restored {
                    previous_status.mechanism
                } else {
                    "failed".to_string()
                },
                shortcut: previous_status.shortcut,
                message: Some(err_str.clone()),
                error: Some(err_str),
            };
            state.set_active(
                conflict_status.clone(),
                if prev_restored { previous_shortcut } else { None },
            );
            Ok(conflict_status)
        }
    }
}

#[tauri::command]
pub async fn retry_quick_note_shortcut_registration(
    app: AppHandle,
    state: State<'_, QuickNoteShortcutState>,
) -> Result<QuickNoteShortcutStatus, String> {
    #[cfg(target_os = "linux")]
    if crate::is_wayland_session() {
        let spec = load_stored_shortcut_spec(&app);
        register_wayland_cascade(app, state.inner().clone(), spec).await;
        return Ok(state.get());
    }

    register_quick_note_shortcut(&app, state.inner());
    Ok(state.get())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shortcut_parsing_validates_modifiers_and_converts_all_formats() {
        let default_spec = parse_shortcut_spec("Ctrl+Alt+N").unwrap();
        assert_eq!(default_spec.canonical, "Ctrl+Alt+N");
        assert_eq!(default_spec.xdg_portal, "CTRL+ALT+n");
        assert_eq!(default_spec.gnome, "<Control><Alt>n");
        assert_eq!(
            default_spec.shortcut,
            Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyN)
        );

        let space_spec = parse_shortcut_spec("Ctrl+Shift+Space").unwrap();
        assert_eq!(space_spec.canonical, "Ctrl+Shift+Space");
        assert_eq!(space_spec.xdg_portal, "CTRL+SHIFT+space");
        assert_eq!(space_spec.gnome, "<Control><Shift>space");
        assert_eq!(
            space_spec.shortcut,
            Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::Space)
        );

        let fn_spec = parse_shortcut_spec("Super+Shift+f5").unwrap();
        assert_eq!(fn_spec.canonical, "Shift+Super+F5");
        assert_eq!(fn_spec.xdg_portal, "SHIFT+LOGO+F5");
        assert_eq!(fn_spec.gnome, "<Shift><Super>F5");

        let digit_spec = parse_shortcut_spec("Alt+9").unwrap();
        assert_eq!(digit_spec.canonical, "Alt+9");
        assert_eq!(digit_spec.xdg_portal, "ALT+9");
        assert_eq!(digit_spec.gnome, "<Alt>9");
    }

    #[test]
    fn shortcut_parsing_rejects_bare_keys_modifier_only_and_escape() {
        assert!(parse_shortcut_spec("A").is_err());
        assert!(parse_shortcut_spec("Enter").is_err());
        assert!(parse_shortcut_spec("Ctrl+Alt").is_err());
        assert!(parse_shortcut_spec("Ctrl+Escape").is_err());
        assert!(parse_shortcut_spec("").is_err());
    }

    #[test]
    fn gnome_custom_keybindings_merge_is_idempotent_and_preserves_existing() {
        let entry = GNOME_QUICK_NOTE_KEYBINDING_PATH;
        let existing_other = "/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/custom0/";

        assert_eq!(
            merge_gnome_custom_keybindings("@as []", entry),
            Some(format!("['{entry}']"))
        );

        let with_user = format!("['{existing_other}']");
        assert_eq!(
            merge_gnome_custom_keybindings(&with_user, entry),
            Some(format!("['{existing_other}', '{entry}']"))
        );

        let already_present = format!("['{existing_other}', '{entry}']");
        assert_eq!(merge_gnome_custom_keybindings(&already_present, entry), None);
    }

    #[test]
    fn quick_note_command_formats_standard_and_spaced_exe_paths() {
        assert_eq!(
            format_quick_note_command(&PathBuf::from("/usr/bin/lyra")),
            "lyra --quick-note"
        );
        assert_eq!(
            format_quick_note_command(&PathBuf::from("/home/user/My Apps/Lyra.AppImage")),
            "\"/home/user/My Apps/Lyra.AppImage\" --quick-note"
        );
    }

    #[test]
    fn custom_shortcut_persists_and_reloads_on_startup_with_safe_fallback() {
        let base = std::env::temp_dir().join(format!("lyra_shortcut_cfg_{}", rand::random::<u64>()));
        let cfg_path = base.join(SHORTCUT_CONFIG_FILE);

        // Missing file falls back to default Ctrl+Alt+N
        let initial = load_stored_shortcut_spec_at(Some(&cfg_path));
        assert_eq!(initial.canonical, DEFAULT_QUICK_NOTE_SHORTCUT);

        // Persisted custom shortcut reloads cleanly
        save_stored_shortcut_at(Some(&cfg_path), "Ctrl+Shift+Space");
        let reloaded = load_stored_shortcut_spec_at(Some(&cfg_path));
        assert_eq!(reloaded.canonical, "Ctrl+Shift+Space");
        assert_eq!(reloaded.gnome, "<Control><Shift>space");
        assert_eq!(reloaded.xdg_portal, "CTRL+SHIFT+space");

        // Corrupt file falls back to default Ctrl+Alt+N
        std::fs::write(&cfg_path, "INVALID_KEY").unwrap();
        let fallback = load_stored_shortcut_spec_at(Some(&cfg_path));
        assert_eq!(fallback.canonical, DEFAULT_QUICK_NOTE_SHORTCUT);

        let _ = std::fs::remove_dir_all(base);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn portal_desktop_entry_creation_is_idempotent_and_respects_system_desktop_files() {
        let base = std::env::temp_dir().join(format!("lyra_portal_desktop_{}", rand::random::<u64>()));
        let sys_dir = base.join("sys_apps");
        let user_dir = base.join("user_apps");
        std::fs::create_dir_all(&sys_dir).unwrap();

        let exe = PathBuf::from("/home/user/dev/lyra/target/debug/lyra");
        let created = ensure_portal_desktop_file_at("com.lyra.dev", &exe, &[&sys_dir], &user_dir)
            .unwrap();
        assert!(created.is_some());

        let second = ensure_portal_desktop_file_at("com.lyra.dev", &exe, &[&sys_dir], &user_dir)
            .unwrap();
        assert!(second.is_none());

        let _ = std::fs::remove_dir_all(base);
    }
}
