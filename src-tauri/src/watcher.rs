use serde::Serialize;
use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

pub const WORKSPACE_FS_CHANGED_EVENT: &str = "lyra://workspace-fs-changed";

#[cfg(target_os = "linux")]
const DEBOUNCE_WINDOW: Duration = Duration::from_millis(120);
#[cfg(target_os = "linux")]
const MAX_BATCH_WAIT: Duration = Duration::from_millis(500);
const SUPPRESS_HASH_TTL: Duration = Duration::from_secs(3);
const SUPPRESS_PATH_TTL: Duration = Duration::from_millis(500);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFsChangedPayload {
    pub paths: Vec<String>,
    pub full_rescan: bool,
    pub workspace_epoch: u64,
}

#[derive(Default)]
struct SuppressionState {
    by_hash: HashMap<String, (String, Instant)>,
    by_path: HashMap<String, Instant>,
}

static SUPPRESSION: OnceLock<Mutex<SuppressionState>> = OnceLock::new();

fn suppression_lock() -> &'static Mutex<SuppressionState> {
    SUPPRESSION.get_or_init(|| Mutex::new(SuppressionState::default()))
}

fn normalize_rel(rel_path: &str) -> String {
    rel_path.replace('\\', "/").trim_start_matches('/').to_string()
}

/// Registers the hash of a file Lyra just wrote so the watcher ignores the
/// resulting OS event while still immediately detecting any subsequent external
/// edit with different bytes.
pub fn suppress_self_write(rel_path: &str, content: &[u8]) {
    let key = normalize_rel(rel_path);
    if key.is_empty() {
        return;
    }
    let hash = crate::local_identity::content_sha256(content);
    let expires = Instant::now() + SUPPRESS_HASH_TTL;
    if let Ok(mut guard) = suppression_lock().lock() {
        guard.by_hash.insert(key, (hash, expires));
    }
}

/// Briefly suppresses OS events for a path mutated by Lyra without content bytes
/// (e.g. delete or rename).
pub fn suppress_self_path(rel_path: &str) {
    let key = normalize_rel(rel_path);
    if key.is_empty() {
        return;
    }
    let expires = Instant::now() + SUPPRESS_PATH_TTL;
    if let Ok(mut guard) = suppression_lock().lock() {
        guard.by_path.insert(key, expires);
    }
}

fn should_suppress_event(ws_dir: &Path, lyra_root: Option<&Path>, rel_path: &str) -> bool {
    let key = if crate::external_links::is_external_ref(rel_path) {
        rel_path.to_string()
    } else {
        normalize_rel(rel_path)
    };
    let now = Instant::now();
    let Ok(mut guard) = suppression_lock().lock() else {
        return false;
    };
    guard.by_hash.retain(|_, (_, exp)| *exp > now);
    guard.by_path.retain(|_, exp| *exp > now);

    if let Some(exp) = guard.by_path.get(&key) {
        if *exp > now {
            return true;
        }
    }

    if let Some((expected_hash, exp)) = guard.by_hash.get(&key).cloned() {
        if exp > now {
            let target_path = if crate::external_links::is_external_ref(&key) {
                lyra_root.and_then(|root| {
                    crate::external_links::get_all_external_watch_targets(root)
                        .and_then(|targets| {
                            targets
                                .into_iter()
                                .find(|(r, _)| r == &key)
                                .map(|(_, p)| p)
                        })
                })
            } else {
                crate::gdrive::sync::resolve_safe_path(ws_dir, &key).ok()
            };
            if let Some(full) = target_path {
                if let Ok(bytes) = fs::read(&full) {
                    if crate::local_identity::content_sha256(&bytes) == expected_hash {
                        return true;
                    }
                }
            }
            guard.by_hash.remove(&key);
        }
    }

    false
}

fn is_ignored_name(name: &str) -> bool {
    name.is_empty() || name.starts_with('.')
}

pub fn start_workspace_watcher(app: AppHandle) {
    std::thread::Builder::new()
        .name("lyra-fs-watcher".into())
        .spawn(move || {
            run_watcher_loop(app);
        })
        .ok();
}

fn current_workspace_snapshot() -> Option<(PathBuf, u64)> {
    let gate = crate::workspace::workspace_gate();
    let guard = gate.try_read().ok()?;
    Some((guard.workspace_dir.clone(), guard.epoch))
}

#[cfg(target_os = "linux")]
mod platform {
    use super::*;
    use std::ffi::{CStr, CString};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    const WATCH_MASK: u32 = libc::IN_CLOSE_WRITE
        | libc::IN_MODIFY
        | libc::IN_MOVED_TO
        | libc::IN_MOVED_FROM
        | libc::IN_CREATE
        | libc::IN_DELETE
        | libc::IN_DELETE_SELF
        | libc::IN_MOVE_SELF;

    pub(super) struct InotifyWatcher {
        fd: OwnedFd,
        wd_to_rel: HashMap<i32, String>,
        ext_wd_to_targets: HashMap<i32, Vec<(String, String)>>,
    }

    impl InotifyWatcher {
        pub(super) fn new() -> Result<Self, String> {
            let raw_fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
            if raw_fd < 0 {
                return Err(format!(
                    "inotify_init1 failed: {}",
                    std::io::Error::last_os_error()
                ));
            }
            let fd = unsafe { OwnedFd::from_raw_fd(raw_fd) };
            Ok(Self {
                fd,
                wd_to_rel: HashMap::new(),
                ext_wd_to_targets: HashMap::new(),
            })
        }

        pub(super) fn add_dir_recursive(&mut self, root: &Path, rel_prefix: &str) {
            let mut stack = vec![(root.to_path_buf(), rel_prefix.to_string())];
            while let Some((dir, rel)) = stack.pop() {
                if let Ok(c_path) = CString::new(dir.as_os_str().as_encoded_bytes()) {
                    let wd = unsafe {
                        libc::inotify_add_watch(self.fd.as_raw_fd(), c_path.as_ptr(), WATCH_MASK)
                    };
                    if wd >= 0 {
                        self.wd_to_rel.insert(wd, rel.clone());
                    }
                }
                let Ok(entries) = fs::read_dir(&dir) else {
                    continue;
                };
                for entry in entries.flatten() {
                    let fname = entry.file_name().to_string_lossy().into_owned();
                    if is_ignored_name(&fname) {
                        continue;
                    }
                    let path = entry.path();
                    let Ok(meta) = fs::symlink_metadata(&path) else {
                        continue;
                    };
                    if meta.file_type().is_dir() && !meta.file_type().is_symlink() {
                        let next_rel = if rel.is_empty() {
                            fname
                        } else {
                            format!("{rel}/{fname}")
                        };
                        stack.push((path, next_rel));
                    }
                }
            }
        }

        pub(super) fn sync_external_watches(&mut self, lyra_root: Option<&Path>) {
            let Some(root) = lyra_root else {
                let old_wds: Vec<i32> = self.ext_wd_to_targets.keys().copied().collect();
                for wd in old_wds {
                    if !self.wd_to_rel.contains_key(&wd) {
                        unsafe {
                            libc::inotify_rm_watch(self.fd.as_raw_fd(), wd);
                        }
                    }
                }
                self.ext_wd_to_targets.clear();
                return;
            };
            let Some(targets) = crate::external_links::get_all_external_watch_targets(root) else {
                // Contención en registry_lock(): conservar los watches externos actuales.
                return;
            };
            let old_wds: Vec<i32> = self.ext_wd_to_targets.keys().copied().collect();
            for wd in old_wds {
                if !self.wd_to_rel.contains_key(&wd) {
                    unsafe {
                        libc::inotify_rm_watch(self.fd.as_raw_fd(), wd);
                    }
                }
            }
            self.ext_wd_to_targets.clear();

            for (ref_name, canonical_path) in targets {
                let Some(parent) = canonical_path.parent() else {
                    continue;
                };
                let Some(fname) = canonical_path.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                if let Ok(c_path) = CString::new(parent.as_os_str().as_encoded_bytes()) {
                    let wd = unsafe {
                        libc::inotify_add_watch(self.fd.as_raw_fd(), c_path.as_ptr(), WATCH_MASK)
                    };
                    if wd >= 0 {
                        self.ext_wd_to_targets
                            .entry(wd)
                            .or_default()
                            .push((fname.to_string(), ref_name));
                    }
                }
            }
        }

        pub(super) fn clear_watches(&mut self) {
            let mut all_wds: BTreeSet<i32> = self.wd_to_rel.keys().copied().collect();
            all_wds.extend(self.ext_wd_to_targets.keys().copied());
            for wd in all_wds {
                unsafe {
                    libc::inotify_rm_watch(self.fd.as_raw_fd(), wd);
                }
            }
            self.wd_to_rel.clear();
            self.ext_wd_to_targets.clear();
        }

        pub(super) fn poll_events(
            &mut self,
            ws_dir: &Path,
            lyra_root: Option<&Path>,
            pending_paths: &mut BTreeSet<String>,
            full_rescan: &mut bool,
            timeout_ms: i32,
        ) -> bool {
            let mut pfd = libc::pollfd {
                fd: self.fd.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            let ready = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
            if ready <= 0 || (pfd.revents & libc::POLLIN) == 0 {
                return false;
            }

            let mut buf = [0u8; 16384];
            let mut got_any = false;
            loop {
                let n = unsafe {
                    libc::read(
                        self.fd.as_raw_fd(),
                        buf.as_mut_ptr().cast(),
                        buf.len(),
                    )
                };
                if n <= 0 {
                    break;
                }
                let bytes = &buf[..n as usize];
                let mut offset = 0usize;
                let header_size = std::mem::size_of::<libc::inotify_event>();
                while offset + header_size <= bytes.len() {
                    let event = unsafe {
                        std::ptr::read_unaligned(
                            bytes[offset..].as_ptr().cast::<libc::inotify_event>(),
                        )
                    };
                    let name_start = offset + header_size;
                    let name_end = (name_start + event.len as usize).min(bytes.len());
                    offset = name_end;

                    if (event.mask & libc::IN_Q_OVERFLOW) != 0 {
                        *full_rescan = true;
                        got_any = true;
                        continue;
                    }

                    if (event.mask & (libc::IN_DELETE_SELF | libc::IN_MOVE_SELF)) != 0 {
                        *full_rescan = true;
                        got_any = true;
                        continue;
                    }

                    let name = if event.len > 0 && name_start < name_end {
                        CStr::from_bytes_until_nul(&bytes[name_start..name_end])
                            .ok()
                            .and_then(|c| c.to_str().ok())
                            .unwrap_or("")
                    } else {
                        ""
                    };

                    if let Some(ext_targets) = self.ext_wd_to_targets.get(&event.wd) {
                        for (target_name, ref_name) in ext_targets {
                            if name == target_name
                                && !super::should_suppress_event(ws_dir, lyra_root, ref_name)
                            {
                                pending_paths.insert(ref_name.clone());
                                got_any = true;
                            }
                        }
                    }

                    if is_ignored_name(name) {
                        continue;
                    }

                    let Some(dir_rel) = self.wd_to_rel.get(&event.wd).cloned() else {
                        if !self.ext_wd_to_targets.contains_key(&event.wd) {
                            *full_rescan = true;
                            got_any = true;
                        }
                        continue;
                    };

                    let rel_path = if dir_rel.is_empty() {
                        name.to_string()
                    } else {
                        format!("{dir_rel}/{name}")
                    };

                    if (event.mask & libc::IN_ISDIR) != 0 {
                        if (event.mask & (libc::IN_CREATE | libc::IN_MOVED_TO)) != 0 {
                            let full_dir = ws_dir.join(&rel_path);
                            if full_dir.is_dir() {
                                self.add_dir_recursive(&full_dir, &rel_path);
                            }
                        }
                        *full_rescan = true;
                        got_any = true;
                        continue;
                    }

                    if !super::should_suppress_event(ws_dir, lyra_root, &rel_path) {
                        pending_paths.insert(rel_path);
                        got_any = true;
                    }
                }
            }
            got_any
        }
    }

    pub fn run(app: AppHandle) {
        let Ok(mut watcher) = InotifyWatcher::new() else {
            super::fallback::run(app);
            return;
        };

        let lyra_root = app.path().document_dir().ok().map(|d| d.join("lyra"));
        let mut active_ws: Option<(PathBuf, u64)> = None;
        let mut pending_paths: BTreeSet<String> = BTreeSet::new();
        let mut full_rescan = false;
        let mut batch_started: Option<Instant> = None;
        let mut last_event: Option<Instant> = None;
        let mut last_ext_sync = Instant::now();

        loop {
            if let Some((ws_dir, epoch)) = current_workspace_snapshot() {
                if active_ws.as_ref() != Some(&(ws_dir.clone(), epoch)) {
                    watcher.clear_watches();
                    if ws_dir.is_dir() {
                        watcher.add_dir_recursive(&ws_dir, "");
                    }
                    watcher.sync_external_watches(lyra_root.as_deref());
                    last_ext_sync = Instant::now();
                    active_ws = Some((ws_dir, epoch));
                    pending_paths.clear();
                    full_rescan = false;
                    batch_started = None;
                    last_event = None;
                }
            }

            if last_ext_sync.elapsed() >= Duration::from_secs(2) {
                watcher.sync_external_watches(lyra_root.as_deref());
                last_ext_sync = Instant::now();
            }

            let Some((ref ws_dir, epoch)) = active_ws else {
                std::thread::sleep(Duration::from_millis(200));
                continue;
            };

            let timeout_ms = if batch_started.is_some() { 40 } else { 250 };
            if watcher.poll_events(
                ws_dir,
                lyra_root.as_deref(),
                &mut pending_paths,
                &mut full_rescan,
                timeout_ms,
            ) {
                let now = Instant::now();
                if batch_started.is_none() {
                    batch_started = Some(now);
                }
                last_event = Some(now);
            }

            if let (Some(started), Some(last)) = (batch_started, last_event) {
                let now = Instant::now();
                if now.duration_since(last) >= DEBOUNCE_WINDOW
                    || now.duration_since(started) >= MAX_BATCH_WAIT
                {
                    if full_rescan {
                        watcher.clear_watches();
                        if ws_dir.is_dir() {
                            watcher.add_dir_recursive(ws_dir, "");
                        }
                        watcher.sync_external_watches(lyra_root.as_deref());
                        last_ext_sync = Instant::now();
                    }
                    if !pending_paths.is_empty() || full_rescan {
                        let payload = WorkspaceFsChangedPayload {
                            paths: pending_paths.iter().cloned().collect(),
                            full_rescan,
                            workspace_epoch: epoch,
                        };
                        let _ = app.emit(WORKSPACE_FS_CHANGED_EVENT, payload);
                    }
                    pending_paths.clear();
                    full_rescan = false;
                    batch_started = None;
                    last_event = None;
                }
            }
        }
    }
}

mod fallback {
    use super::*;
    use std::time::UNIX_EPOCH;

    type Snapshot = HashMap<String, (u64, u128)>;

    pub(super) fn collect_snapshot(
        ws_dir: &Path,
        lyra_root: Option<&Path>,
        prev_snap: Option<&Snapshot>,
    ) -> Snapshot {
        let mut snap = Snapshot::new();
        let mut stack = vec![(ws_dir.to_path_buf(), String::new())];
        while let Some((dir, rel_prefix)) = stack.pop() {
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let fname = entry.file_name().to_string_lossy().into_owned();
                if is_ignored_name(&fname) {
                    continue;
                }
                let path = entry.path();
                let Ok(meta) = fs::symlink_metadata(&path) else {
                    continue;
                };
                if meta.file_type().is_symlink() {
                    continue;
                }
                let rel = if rel_prefix.is_empty() {
                    fname
                } else {
                    format!("{rel_prefix}/{fname}")
                };
                if meta.is_dir() {
                    stack.push((path, rel));
                } else if meta.is_file() {
                    let mtime_ns = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_nanos())
                        .unwrap_or(0);
                    snap.insert(rel, (meta.len(), mtime_ns));
                }
            }
        }
        if let Some(root) = lyra_root {
            match crate::external_links::get_all_external_watch_targets(root) {
                Some(targets) => {
                    for (ref_name, canonical_path) in targets {
                        if let Ok(meta) = fs::metadata(&canonical_path) {
                            if meta.is_file() {
                                let mtime_ns = meta
                                    .modified()
                                    .ok()
                                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                                    .map(|d| d.as_nanos())
                                    .unwrap_or(0);
                                snap.insert(ref_name, (meta.len(), mtime_ns));
                            }
                        }
                    }
                }
                None => {
                    // Contención al leer el registro externo: preservar las entradas previas
                    // para no emitir eventos falsos de borrado/cambio.
                    if let Some(prev) = prev_snap {
                        for (key, sig) in prev {
                            if crate::external_links::is_external_ref(key) {
                                snap.insert(key.clone(), *sig);
                            }
                        }
                    }
                }
            }
        }
        snap
    }

    #[allow(dead_code)]
    pub fn run(app: AppHandle) {
        let lyra_root = app.path().document_dir().ok().map(|d| d.join("lyra"));
        let mut active_ws: Option<(PathBuf, u64)> = None;
        let mut prev_snap: Snapshot = HashMap::new();

        loop {
            std::thread::sleep(Duration::from_millis(800));
            let Some((ws_dir, epoch)) = current_workspace_snapshot() else {
                continue;
            };
            if active_ws.as_ref() != Some(&(ws_dir.clone(), epoch)) {
                prev_snap = if ws_dir.is_dir() {
                    collect_snapshot(&ws_dir, lyra_root.as_deref(), None)
                } else {
                    HashMap::new()
                };
                active_ws = Some((ws_dir, epoch));
                continue;
            }
            if !ws_dir.is_dir() {
                continue;
            }
            let next_snap = collect_snapshot(&ws_dir, lyra_root.as_deref(), Some(&prev_snap));
            let mut changed = BTreeSet::new();
            for (path, sig) in &next_snap {
                if prev_snap.get(path) != Some(sig)
                    && !should_suppress_event(&ws_dir, lyra_root.as_deref(), path)
                {
                    changed.insert(path.clone());
                }
            }
            for path in prev_snap.keys() {
                if !next_snap.contains_key(path)
                    && !should_suppress_event(&ws_dir, lyra_root.as_deref(), path)
                {
                    changed.insert(path.clone());
                }
            }
            if !changed.is_empty() {
                let payload = WorkspaceFsChangedPayload {
                    paths: changed.into_iter().collect(),
                    full_rescan: false,
                    workspace_epoch: epoch,
                };
                let _ = app.emit(WORKSPACE_FS_CHANGED_EVENT, payload);
            }
            prev_snap = next_snap;
        }
    }
}

fn run_watcher_loop(app: AppHandle) {
    #[cfg(target_os = "linux")]
    platform::run(app);
    #[cfg(not(target_os = "linux"))]
    fallback::run(app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn self_write_suppression_ignores_same_bytes_but_detects_external_changes() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("nota.txt");
        fs::write(&file, b"lyra v1").unwrap();

        suppress_self_write("nota.txt", b"lyra v1");
        assert!(should_suppress_event(dir.path(), None, "nota.txt"));

        // External editor overwrites with different bytes immediately
        fs::write(&file, b"externo v2").unwrap();
        assert!(!should_suppress_event(dir.path(), None, "nota.txt"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn fedora_inotify_bidirectional_sync_end_to_end() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let mut watcher = platform::InotifyWatcher::new().unwrap();
        watcher.add_dir_recursive(base, "");

        let drain_events = |w: &mut platform::InotifyWatcher| -> (BTreeSet<String>, bool) {
            let mut paths = BTreeSet::new();
            let mut full_rescan = false;
            for _ in 0..5 {
                if !w.poll_events(base, None, &mut paths, &mut full_rescan, 30) {
                    break;
                }
            }
            (paths, full_rescan)
        };

        // 1. External create
        let note_path = base.join("externo.txt");
        fs::write(&note_path, "v1 externa").unwrap();
        let (paths, _) = drain_events(&mut watcher);
        assert!(paths.contains("externo.txt"), "expected create/write event for externo.txt, got {paths:?}");

        let (id1, c1) = crate::local_identity::open_note(base, "externo.txt").unwrap();
        assert_eq!(c1, "v1 externa");

        // 2. External atomic write (temp + rename)
        let tmp_path = base.join(".externo.txt.tmp");
        fs::write(&tmp_path, "v2 atomica").unwrap();
        fs::rename(&tmp_path, &note_path).unwrap();
        let (paths, _) = drain_events(&mut watcher);
        assert!(paths.contains("externo.txt"), "expected atomic rename event for externo.txt, got {paths:?}");

        let (id2, c2) = crate::local_identity::open_note(base, "externo.txt").unwrap();
        assert_eq!(id2, id1);
        assert_eq!(c2, "v2 atomica");

        // 3. Lyra save (suppressed self-write -> no loop)
        suppress_self_write("externo.txt", b"v3 lyra");
        crate::local_identity::save_note_versioned(
            base,
            "externo.txt",
            &id2,
            &crate::local_identity::content_sha256(c2.as_bytes()),
            b"v3 lyra",
        )
        .unwrap();
        let (paths, _) = drain_events(&mut watcher);
        assert!(!paths.contains("externo.txt"), "self-write should be suppressed, got {paths:?}");
        assert_eq!(fs::read_to_string(&note_path).unwrap(), "v3 lyra");

        // 4. External edit immediately after Lyra save (not suppressed!)
        fs::write(&note_path, "v4 externa inmediata").unwrap();
        let (paths, _) = drain_events(&mut watcher);
        assert!(paths.contains("externo.txt"), "immediate external edit must not be suppressed, got {paths:?}");

        // 5. External rename / extension change (.txt -> .md)
        let md_path = base.join("externo.md");
        fs::rename(&note_path, &md_path).unwrap();
        let (paths, _) = drain_events(&mut watcher);
        assert!(paths.contains("externo.md"), "expected rename target event, got {paths:?}");
        let (id3, c3) = crate::local_identity::open_note(base, "externo.md").unwrap();
        assert_eq!(id3, id1);
        assert_eq!(c3, "v4 externa inmediata");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn inotify_detects_external_link_changes_including_after_full_rescan() {
        let lyra_root = tempfile::tempdir().unwrap();
        let ws_dir = lyra_root.path().join("workspaces").join("local");
        fs::create_dir_all(&ws_dir).unwrap();

        let ext_dir = tempfile::tempdir().unwrap();
        let ext_file = ext_dir.path().join("externo_link.txt");
        fs::write(&ext_file, "v1").unwrap();

        let (ref_name, _) =
            crate::external_links::register_or_get_external_link(lyra_root.path(), &ext_file)
                .unwrap();

        let sync_ext_retry = |w: &mut platform::InotifyWatcher| {
            for _ in 0..50 {
                if crate::external_links::get_all_external_watch_targets(lyra_root.path()).is_some() {
                    w.sync_external_watches(Some(lyra_root.path()));
                    return;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            w.sync_external_watches(Some(lyra_root.path()));
        };

        let mut watcher = platform::InotifyWatcher::new().unwrap();
        watcher.add_dir_recursive(&ws_dir, "");
        sync_ext_retry(&mut watcher);

        let drain_events = |w: &mut platform::InotifyWatcher| -> BTreeSet<String> {
            let mut paths = BTreeSet::new();
            let mut full_rescan = false;
            for _ in 0..5 {
                if !w.poll_events(&ws_dir, Some(lyra_root.path()), &mut paths, &mut full_rescan, 30) {
                    break;
                }
            }
            paths
        };

        // Atomic external edit (temp + rename) on linked external file
        let tmp = ext_dir.path().join(".externo_link.txt.tmp");
        fs::write(&tmp, "v2 externa atomica").unwrap();
        fs::rename(&tmp, &ext_file).unwrap();
        let paths = drain_events(&mut watcher);
        assert!(
            paths.contains(&ref_name),
            "expected inotify event for external ref {ref_name}, got {paths:?}"
        );

        // Simulate full_rescan recovery: clear_watches + add_dir_recursive + sync_external_watches
        watcher.clear_watches();
        watcher.add_dir_recursive(&ws_dir, "");
        sync_ext_retry(&mut watcher);

        fs::write(&ext_file, "v3 tras rescan").unwrap();
        let paths_after = drain_events(&mut watcher);
        assert!(
            paths_after.contains(&ref_name),
            "expected external ref {ref_name} to remain watched after full_rescan, got {paths_after:?}"
        );
    }

    #[test]
    fn fallback_snapshot_detects_external_link_changes() {
        let lyra_root = tempfile::tempdir().unwrap();
        let ws_dir = lyra_root.path().join("workspaces").join("local");
        fs::create_dir_all(&ws_dir).unwrap();

        let ext_dir = tempfile::tempdir().unwrap();
        let ext_file = ext_dir.path().join("externo_poll.txt");
        fs::write(&ext_file, "v1").unwrap();

        let (ref_name, _) =
            crate::external_links::register_or_get_external_link(lyra_root.path(), &ext_file)
                .unwrap();

        let collect_with_retry = |prev: Option<&HashMap<String, (u64, u128)>>| {
            let mut snap = fallback::collect_snapshot(&ws_dir, Some(lyra_root.path()), prev);
            for _ in 0..50 {
                if snap.contains_key(&ref_name) {
                    return snap;
                }
                std::thread::sleep(Duration::from_millis(5));
                snap = fallback::collect_snapshot(&ws_dir, Some(lyra_root.path()), prev);
            }
            snap
        };

        let snap1 = collect_with_retry(None);
        assert!(
            snap1.contains_key(&ref_name),
            "fallback snapshot must include external link {ref_name}"
        );

        // Modify external file with different length so signature changes even within same mtime tick
        fs::write(&ext_file, "v2 modificado externamente con distinta longitud").unwrap();
        let snap2 = collect_with_retry(Some(&snap1));
        assert_ne!(
            snap1.get(&ref_name),
            snap2.get(&ref_name),
            "fallback snapshot must detect external link modification"
        );
    }
}
