use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use md5::Md5;
use sha2::{Digest, Sha256};
use tempfile::TempDir;

use super::auth::derive_account_key;
use super::backup::{
    recover_pending_wal, resolve_verified_root_folder, run_backup_pass, BackupCycleReport,
};
use super::client::DriveClient;
use super::journal::{
    load_manifest_v3, load_ops_journal, save_manifest_v3, save_ops_journal, JournalAction,
    JournalOp, OpsJournal, ReplacePhase, ReplaceRemoteFileOp,
};
use super::restore::{
    process_remote_tombstones, publish_pending_deletions, resolve_conflict_core,
    restore_missing_from_remote,
};
use super::scanner::{scan_local_complete, scan_remote_complete};
use super::tombstones::{load_tombstones_cache, save_tombstones_cache};
use super::types::{
    BackupHealthStatus, ConflictResolutionAction, DeletionKind, DualVersionResolution,
    PendingDeletionV3, SkipReason, APP_PROP_ACCT, APP_PROP_ID, APP_PROP_KIND, APP_PROP_OWNER,
    APP_PROP_PROTO,
};
use super::{transition_to_account_workspace, transition_to_local_workspace};
use crate::workspace::{CycleCancellation, WorkspaceState};

fn test_md5(bytes: &[u8]) -> String {
    let mut hasher = Md5::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

fn test_sha256(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

fn make_ws_state(dir: &std::path::Path) -> WorkspaceState {
    WorkspaceState {
        workspace_id: "local".into(),
        workspace_dir: dir.to_path_buf(),
        workspace_rel: "workspaces/local".into(),
        account_sub: None,
        epoch: 1,
    }
}

fn write_local_folder(ws_dir: &std::path::Path, rel: &str) {
    let mut cur = ws_dir.to_path_buf();
    for seg in rel.split('/').filter(|s| !s.is_empty()) {
        cur.push(seg);
        std::fs::create_dir_all(&cur).unwrap();
        let marker = cur.join(".lyra_folder_id.json");
        if !marker.exists() {
            let id = format!("{:032x}", rand::random::<u128>());
            let json = serde_json::json!({ "version": 1, "id": id });
            std::fs::write(marker, json.to_string()).unwrap();
        }
    }
}

fn write_local_note(ws_dir: &std::path::Path, rel: &str, content: &[u8]) {
    if let Some(parent) = std::path::Path::new(rel).parent().and_then(|p| p.to_str()) {
        if !parent.is_empty() {
            write_local_folder(ws_dir, parent);
        }
    }
    std::fs::write(ws_dir.join(rel), content).unwrap();
    let _ = crate::local_identity::open_note(ws_dir, rel).unwrap();
}

#[derive(Clone, Debug)]
struct MockDriveItem {
    id: String,
    name: String,
    mime_type: String,
    parents: Vec<String>,
    trashed: bool,
    app_properties: HashMap<String, String>,
    content: Vec<u8>,
    revision: u64,
}

#[derive(Default)]
struct MockDriveState {
    items: HashMap<String, MockDriveItem>,
    resumable_sessions: HashMap<String, serde_json::Value>,
    resumable_uploads: usize,
    upload_requests: usize,
    next_403_reasons: Vec<String>,
    next_id: u64,
    shutdown: bool,
}

impl MockDriveState {
    fn alloc_id(&mut self) -> String {
        self.next_id += 1;
        format!("mock_id_{}", self.next_id)
    }
}

struct MockDriveServer {
    base_url: String,
    state: Arc<Mutex<MockDriveState>>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl Drop for MockDriveServer {
    fn drop(&mut self) {
        if let Ok(mut s) = self.state.lock() {
            s.shutdown = true;
        }
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

fn percent_decode(s: &str) -> String {
    let mut out = Vec::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn query_param(url: &str, key: &str) -> Option<String> {
    let (_, q) = url.split_once('?')?;
    for pair in q.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key {
                return Some(percent_decode(v));
            }
        }
    }
    None
}

fn to_drive_json(item: &MockDriveItem) -> serde_json::Value {
    let md5 = test_md5(&item.content);
    serde_json::json!({
        "id": item.id,
        "name": item.name,
        "mimeType": item.mime_type,
        "parents": item.parents,
        "trashed": item.trashed,
        "md5Checksum": if item.mime_type == "application/vnd.google-apps.folder" { serde_json::Value::Null } else { serde_json::Value::String(md5) },
        "size": item.content.len().to_string(),
        "modifiedTime": format!("2026-12-09T00:00:{:02}Z", item.revision % 60),
        "createdTime": "2026-12-09T00:00:00Z",
        "headRevisionId": format!("rev_{}", item.revision),
        "appProperties": item.app_properties,
    })
}

fn split_part_headers(part: &[u8]) -> Option<&[u8]> {
    part.windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|idx| &part[idx + 4..])
}

fn parse_multipart(body: &[u8], content_type: &str) -> Option<(serde_json::Value, Vec<u8>)> {
    let boundary = content_type
        .split("boundary=")
        .nth(1)?
        .trim()
        .trim_matches('"');
    let delim = format!("--{boundary}").into_bytes();
    let mut parts = Vec::new();
    let mut pos = 0;
    while let Some(found) = body[pos..].windows(delim.len()).position(|w| w == delim.as_slice()) {
        let start = pos + found + delim.len();
        if start + 2 <= body.len() && &body[start..start + 2] == b"--" {
            break;
        }
        let after_crlf = if start + 2 <= body.len() && &body[start..start + 2] == b"\r\n" {
            start + 2
        } else {
            start
        };
        if let Some(next) = body[after_crlf..].windows(delim.len()).position(|w| w == delim.as_slice()) {
            let mut slice = &body[after_crlf..after_crlf + next];
            if slice.ends_with(b"\r\n") {
                slice = &slice[..slice.len() - 2];
            }
            parts.push(slice);
            pos = after_crlf + next;
        } else {
            break;
        }
    }
    if parts.len() < 2 {
        return None;
    }
    let meta_bytes = split_part_headers(parts[0])?;
    let data_bytes = split_part_headers(parts[1])?;
    let meta: serde_json::Value = serde_json::from_slice(meta_bytes).ok()?;
    Some((meta, data_bytes.to_vec()))
}

fn spawn_mock_drive() -> MockDriveServer {
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let port = server.server_addr().to_ip().unwrap().port();
    let base_url = format!("http://127.0.0.1:{port}");
    let state = Arc::new(Mutex::new(MockDriveState::default()));
    let state_clone = state.clone();

    let handle = std::thread::spawn(move || loop {
        {
            if state_clone.lock().unwrap().shutdown {
                break;
            }
        }
        let mut req = match server.recv_timeout(std::time::Duration::from_millis(50)) {
            Ok(Some(r)) => r,
            Ok(None) => continue,
            Err(_) => break,
        };

        let method = req.method().as_str().to_string();
        let url = req.url().to_string();
        let path = url.split('?').next().unwrap_or(&url).to_string();
        let content_type = req
            .headers()
            .iter()
            .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case("content-type"))
            .map(|h| h.value.as_str().to_string())
            .unwrap_or_default();

        let mut body_bytes = Vec::new();
        let _ = req.as_reader().read_to_end(&mut body_bytes);

        let mut st = state_clone.lock().unwrap();

        if method == "GET" && path == "/drive/v3/files/generateIds" {
            let count: usize = query_param(&url, "count")
                .and_then(|v| v.parse().ok())
                .unwrap_or(10);
            let ids: Vec<String> = (0..count).map(|_| st.alloc_id()).collect();
            let resp = serde_json::json!({ "ids": ids, "kind": "drive#generatedIds" });
            let _ = req.respond(tiny_http::Response::from_string(resp.to_string()));
            continue;
        }

        if method == "GET" && path == "/drive/v3/files" {
            let q = query_param(&url, "q").unwrap_or_default();
            let mut required_props: Vec<(String, String)> = Vec::new();
            let mut rest = q.as_str();
            while let Some(pos) = rest.find("key='") {
                rest = &rest[pos + 5..];
                if let Some(kend) = rest.find('\'') {
                    let k = rest[..kend].to_string();
                    rest = &rest[kend + 1..];
                    if let Some(vpos) = rest.find("value='") {
                        rest = &rest[vpos + 7..];
                        if let Some(vend) = rest.find('\'') {
                            let v = rest[..vend].to_string();
                            rest = &rest[vend + 1..];
                            required_props.push((k, v));
                        }
                    }
                }
            }
            let mut matched: Vec<serde_json::Value> = st
                .items
                .values()
                .filter(|item| {
                    if q.contains("trashed = false") && item.trashed {
                        return false;
                    }
                    if q.contains("mimeType = 'application/vnd.google-apps.folder'")
                        && item.mime_type != "application/vnd.google-apps.folder"
                    {
                        return false;
                    }
                    if q.contains("name = 'lyra'") && item.name != "lyra" {
                        return false;
                    }
                    for (k, v) in &required_props {
                        if item.app_properties.get(k) != Some(v) {
                            return false;
                        }
                    }
                    if let Some(idx) = q.find(" in parents") {
                        let before = q[..idx].trim_end_matches('\'');
                        if let Some(pstart) = before.rfind('\'') {
                            let parent_id = &before[pstart + 1..];
                            if !item.parents.iter().any(|p| p == parent_id) {
                                return false;
                            }
                        }
                    }
                    true
                })
                .map(to_drive_json)
                .collect();
            matched.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
            let resp = serde_json::json!({ "files": matched });
            let _ = req.respond(tiny_http::Response::from_string(resp.to_string()));
            continue;
        }

        if method == "GET" && path.starts_with("/drive/v3/files/") {
            let id = path.trim_start_matches("/drive/v3/files/");
            if let Some(item) = st.items.get(id) {
                if query_param(&url, "alt").as_deref() == Some("media") {
                    let _ = req.respond(tiny_http::Response::from_data(item.content.clone()));
                } else {
                    let _ = req.respond(tiny_http::Response::from_string(
                        to_drive_json(item).to_string(),
                    ));
                }
            } else {
                let _ = req.respond(
                    tiny_http::Response::from_string(r#"{"error":{"code":404}}"#)
                        .with_status_code(404),
                );
            }
            continue;
        }

        if method == "POST" && path == "/drive/v3/files" {
            let meta: serde_json::Value =
                serde_json::from_slice(&body_bytes).unwrap_or_default();
            let id = meta["id"]
                .as_str()
                .map(|s| s.to_string())
                .unwrap_or_else(|| st.alloc_id());
            if st.items.contains_key(&id) {
                let _ = req.respond(
                    tiny_http::Response::from_string(r#"{"error":{"code":409}}"#)
                        .with_status_code(409),
                );
                continue;
            }
            let item = MockDriveItem {
                id: id.clone(),
                name: meta["name"].as_str().unwrap_or("").to_string(),
                mime_type: meta["mimeType"]
                    .as_str()
                    .unwrap_or("application/octet-stream")
                    .to_string(),
                parents: meta["parents"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(|v| v.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default(),
                trashed: false,
                app_properties: meta["appProperties"]
                    .as_object()
                    .map(|o| {
                        o.iter()
                            .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                            .collect()
                    })
                    .unwrap_or_default(),
                content: Vec::new(),
                revision: 1,
            };
            let json = to_drive_json(&item);
            st.items.insert(id, item);
            let _ = req.respond(tiny_http::Response::from_string(json.to_string()));
            continue;
        }

        if method == "POST" && path == "/upload/drive/v3/files" {
            st.upload_requests += 1;
            if !st.next_403_reasons.is_empty() {
                let reason = st.next_403_reasons.remove(0);
                let err_json = serde_json::json!({
                    "error": { "code": 403, "errors": [{ "reason": reason, "message": "mock 403" }] }
                });
                let _ = req.respond(
                    tiny_http::Response::from_string(err_json.to_string()).with_status_code(403),
                );
                continue;
            }
            if query_param(&url, "uploadType").as_deref() == Some("resumable") {
                let meta: serde_json::Value = serde_json::from_slice(&body_bytes).unwrap_or_default();
                let session_id = st.alloc_id();
                st.resumable_sessions.insert(session_id.clone(), meta);
                let location = format!("http://{}/resumable_session/{session_id}", server.server_addr());
                let header = tiny_http::Header::from_bytes(&b"Location"[..], location.as_bytes()).unwrap();
                let _ = req.respond(tiny_http::Response::empty(200).with_header(header));
                continue;
            }
            if let Some((meta, content)) = parse_multipart(&body_bytes, &content_type) {
                let id = meta["id"]
                    .as_str()
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| st.alloc_id());
                if st.items.contains_key(&id) {
                    let _ = req.respond(
                        tiny_http::Response::from_string(r#"{"error":{"code":409}}"#)
                            .with_status_code(409),
                    );
                    continue;
                }
                let item = MockDriveItem {
                    id: id.clone(),
                    name: meta["name"].as_str().unwrap_or("").to_string(),
                    mime_type: meta["mimeType"]
                        .as_str()
                        .unwrap_or("text/plain")
                        .to_string(),
                    parents: meta["parents"]
                        .as_array()
                        .map(|a| {
                            a.iter()
                                .filter_map(|v| v.as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default(),
                    trashed: false,
                    app_properties: meta["appProperties"]
                        .as_object()
                        .map(|o| {
                            o.iter()
                                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                                .collect()
                        })
                        .unwrap_or_default(),
                    content,
                    revision: 1,
                };
                let json = to_drive_json(&item);
                st.items.insert(id, item);
                let _ = req.respond(tiny_http::Response::from_string(json.to_string()));
            } else {
                let _ = req.respond(tiny_http::Response::empty(400));
            }
            continue;
        }

        if method == "PUT" && path.starts_with("/resumable_session/") {
            let sid = path.trim_start_matches("/resumable_session/");
            if let Some(meta) = st.resumable_sessions.remove(sid) {
                let id = meta["id"]
                    .as_str()
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| st.alloc_id());
                if st.items.contains_key(&id) {
                    let _ = req.respond(
                        tiny_http::Response::from_string(r#"{"error":{"code":409}}"#)
                            .with_status_code(409),
                    );
                    continue;
                }
                let item = MockDriveItem {
                    id: id.clone(),
                    name: meta["name"].as_str().unwrap_or("").to_string(),
                    mime_type: meta["mimeType"]
                        .as_str()
                        .unwrap_or("text/plain")
                        .to_string(),
                    parents: meta["parents"]
                        .as_array()
                        .map(|a| {
                            a.iter()
                                .filter_map(|v| v.as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default(),
                    trashed: false,
                    app_properties: meta["appProperties"]
                        .as_object()
                        .map(|o| {
                            o.iter()
                                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                                .collect()
                        })
                        .unwrap_or_default(),
                    content: body_bytes,
                    revision: 1,
                };
                st.resumable_uploads += 1;
                let json = to_drive_json(&item);
                st.items.insert(id, item);
                let _ = req.respond(tiny_http::Response::from_string(json.to_string()));
            } else {
                let _ = req.respond(tiny_http::Response::empty(404));
            }
            continue;
        }

        if method == "PATCH" && path.starts_with("/drive/v3/files/") {
            let id = path.trim_start_matches("/drive/v3/files/");
            let meta: serde_json::Value =
                serde_json::from_slice(&body_bytes).unwrap_or_default();
            if let Some(item) = st.items.get_mut(id) {
                if let Some(t) = meta["trashed"].as_bool() {
                    item.trashed = t;
                }
                if let Some(n) = meta["name"].as_str() {
                    item.name = n.to_string();
                }
                if let Some(props) = meta["appProperties"].as_object() {
                    for (k, v) in props {
                        if let Some(sv) = v.as_str() {
                            item.app_properties.insert(k.clone(), sv.to_string());
                        }
                    }
                }
                if let Some(add_p) = query_param(&url, "addParents") {
                    for p in add_p.split(',').filter(|s| !s.is_empty()) {
                        if !item.parents.iter().any(|existing| existing == p) {
                            item.parents.push(p.to_string());
                        }
                    }
                }
                if let Some(rem_p) = query_param(&url, "removeParents") {
                    let remove_set: Vec<&str> = rem_p.split(',').filter(|s| !s.is_empty()).collect();
                    item.parents.retain(|p| !remove_set.contains(&p.as_str()));
                }
                if meta["trashed"].is_null() {
                    item.revision += 1;
                }
                let json = to_drive_json(item);
                let _ = req.respond(tiny_http::Response::from_string(json.to_string()));
            } else {
                let _ = req.respond(tiny_http::Response::empty(404));
            }
            continue;
        }

        let _ = req.respond(tiny_http::Response::empty(404));
    });

    MockDriveServer {
        base_url,
        state,
        handle: Some(handle),
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_pc_cycle(
    client: &DriveClient,
    ws_dir: &std::path::Path,
    device_id: &str,
    sub: &str,
    email: &str,
    gate: &tokio::sync::RwLock<WorkspaceState>,
    tree_gate: &tokio::sync::RwLock<()>,
    cancel: &CycleCancellation,
) -> BackupCycleReport {
    let account_key = derive_account_key(sub);
    let mut manifest = load_manifest_v3(ws_dir, device_id, sub, email).unwrap();
    let mut tombstones_cache = load_tombstones_cache(ws_dir).unwrap();

    if manifest.drive_root_folder_id.is_empty() {
        let root_id = resolve_verified_root_folder(
            client,
            "test_token",
            ws_dir,
            &mut manifest,
            &account_key,
            cancel,
        )
        .await
        .unwrap();
        manifest.drive_root_folder_id = root_id;
    }

    publish_pending_deletions(
        client,
        "test_token",
        ws_dir,
        &account_key,
        &mut manifest,
        &mut tombstones_cache,
        cancel,
    )
    .await
    .unwrap();

    let remote_scan = scan_remote_complete(
        client,
        "test_token",
        &manifest.drive_root_folder_id,
        &account_key,
    )
    .await
    .unwrap();

    process_remote_tombstones(
        client,
        "test_token",
        ws_dir,
        &mut manifest,
        &mut tombstones_cache,
        &remote_scan,
        gate,
        tree_gate,
        cancel,
    )
    .await
    .unwrap();

    restore_missing_from_remote(
        client,
        "test_token",
        ws_dir,
        &mut manifest,
        &tombstones_cache,
        &remote_scan,
        cancel,
    )
    .await
    .unwrap();

    let local_scan = scan_local_complete(ws_dir).unwrap();
    let report = run_backup_pass(
        client,
        "test_token",
        ws_dir,
        &account_key,
        &mut manifest,
        &mut tombstones_cache,
        &local_scan,
        &remote_scan,
        cancel,
    )
    .await
    .unwrap();

    save_manifest_v3(ws_dir, &manifest).unwrap();
    save_tombstones_cache(ws_dir, &tombstones_cache).unwrap();
    report
}

#[tokio::test]
async fn phase6_e2e_two_pcs_backup_and_full_restore_with_nested_and_empty_folders() {
    let _g = super::disabled_release_tests::PHASE4_GLOBAL_CYCLE_LOCK.lock().await;
    let server = spawn_mock_drive();
    let client = DriveClient::new_with_base_url(server.base_url.clone()).unwrap();

    let pc1 = TempDir::new().unwrap();
    let pc2 = TempDir::new().unwrap();
    write_local_folder(pc1.path(), "Proyectos/2026");
    write_local_folder(pc1.path(), "ArchivoVacio");
    write_local_note(pc1.path(), "nota.md", b"# Hola desde PC1");
    write_local_note(pc1.path(), "Proyectos/2026/plan.md", b"Roadmap 2026");

    let gate1 = tokio::sync::RwLock::new(make_ws_state(pc1.path()));
    let tree1 = tokio::sync::RwLock::new(());
    let gate2 = tokio::sync::RwLock::new(make_ws_state(pc2.path()));
    let tree2 = tokio::sync::RwLock::new(());
    let (cancel, _guard) = CycleCancellation::register_new();

    let r1 = run_pc_cycle(&client, pc1.path(), "pc1", "sub_A", "user@example.com", &gate1, &tree1, &cancel).await;
    assert_eq!(r1.uploaded.len(), 2, "r1 = {r1:?}");

    let r2 = run_pc_cycle(&client, pc2.path(), "pc2", "sub_A", "user@example.com", &gate2, &tree2, &cancel).await;
    assert!(r2.uploaded.is_empty());

    assert_eq!(std::fs::read(pc2.path().join("nota.md")).unwrap(), b"# Hola desde PC1");
    assert_eq!(std::fs::read(pc2.path().join("Proyectos/2026/plan.md")).unwrap(), b"Roadmap 2026");
    assert!(pc2.path().join("ArchivoVacio").is_dir());
}

#[tokio::test]
async fn phase6_e2e_multi_pc_deletion_tombstone_prevents_resurrection() {
    let _g = super::disabled_release_tests::PHASE4_GLOBAL_CYCLE_LOCK.lock().await;
    let server = spawn_mock_drive();
    let client = DriveClient::new_with_base_url(server.base_url.clone()).unwrap();

    let pc1 = TempDir::new().unwrap();
    let pc2 = TempDir::new().unwrap();
    write_local_note(pc1.path(), "borrar.md", b"contenido temporal");

    let gate1 = tokio::sync::RwLock::new(make_ws_state(pc1.path()));
    let tree1 = tokio::sync::RwLock::new(());
    let gate2 = tokio::sync::RwLock::new(make_ws_state(pc2.path()));
    let tree2 = tokio::sync::RwLock::new(());
    let (cancel, _guard) = CycleCancellation::register_new();

    run_pc_cycle(&client, pc1.path(), "pc1", "sub_A", "user@example.com", &gate1, &tree1, &cancel).await;
    run_pc_cycle(&client, pc2.path(), "pc2", "sub_A", "user@example.com", &gate2, &tree2, &cancel).await;
    assert!(pc2.path().join("borrar.md").exists());

    let mut m1 = load_manifest_v3(pc1.path(), "pc1", "sub_A", "user@example.com").unwrap();
    let (lyra_id, entry) = m1
        .files
        .iter()
        .find(|(_, e)| e.rel_path == "borrar.md")
        .map(|(k, v)| (k.clone(), v.clone()))
        .unwrap();
    std::fs::remove_file(pc1.path().join("borrar.md")).unwrap();
    m1.pending_deletions.insert(
        lyra_id.clone(),
        PendingDeletionV3 {
            event_id: "evt_del_1".into(),
            lyra_id,
            kind: DeletionKind::File,
            drive_id: entry.drive_id,
            rel_path: "borrar.md".into(),
            last_synced_sha256: Some(entry.synced_sha256),
            last_synced_md5: Some(entry.synced_md5),
            parent_folder_tombstone_id: None,
            deleted_at: 1000,
        },
    );
    save_manifest_v3(pc1.path(), &m1).unwrap();

    run_pc_cycle(&client, pc1.path(), "pc1", "sub_A", "user@example.com", &gate1, &tree1, &cancel).await;
    let _ = run_pc_cycle(&client, pc2.path(), "pc2", "sub_A", "user@example.com", &gate2, &tree2, &cancel).await;
    let r1_after = run_pc_cycle(&client, pc1.path(), "pc1", "sub_A", "user@example.com", &gate1, &tree1, &cancel).await;
    assert!(!pc1.path().join("borrar.md").exists());
    assert!(r1_after.uploaded.is_empty());
}

#[tokio::test]
async fn phase6_e2e_concurrent_edits_create_3way_conflict_and_typed_resolution() {
    let _g = super::disabled_release_tests::PHASE4_GLOBAL_CYCLE_LOCK.lock().await;
    let server = spawn_mock_drive();
    let client = DriveClient::new_with_base_url(server.base_url.clone()).unwrap();

    let pc1 = TempDir::new().unwrap();
    let pc2 = TempDir::new().unwrap();
    write_local_note(pc1.path(), "compartida.md", b"base v1");

    let gate1 = tokio::sync::RwLock::new(make_ws_state(pc1.path()));
    let tree1 = tokio::sync::RwLock::new(());
    let gate2 = tokio::sync::RwLock::new(make_ws_state(pc2.path()));
    let tree2 = tokio::sync::RwLock::new(());
    let (cancel, _guard) = CycleCancellation::register_new();

    run_pc_cycle(&client, pc1.path(), "pc1", "sub_A", "user@example.com", &gate1, &tree1, &cancel).await;
    run_pc_cycle(&client, pc2.path(), "pc2", "sub_A", "user@example.com", &gate2, &tree2, &cancel).await;

    std::fs::write(pc1.path().join("compartida.md"), b"edicion pc1").unwrap();
    std::fs::write(pc2.path().join("compartida.md"), b"edicion pc2").unwrap();

    run_pc_cycle(&client, pc1.path(), "pc1", "sub_A", "user@example.com", &gate1, &tree1, &cancel).await;

    let r2 = run_pc_cycle(&client, pc2.path(), "pc2", "sub_A", "user@example.com", &gate2, &tree2, &cancel).await;
    assert_eq!(r2.conflicts_opened.len(), 1, "r2 = {r2:?}");

    let mut m2 = load_manifest_v3(pc2.path(), "pc2", "sub_A", "user@example.com").unwrap();
    assert_eq!(m2.unresolved_conflicts.len(), 1);
    let conflict = m2.unresolved_conflicts.values().next().unwrap().clone();
    let copy_rel = conflict.primary_copy.as_ref().unwrap().rel_path.clone();
    assert!(pc2.path().join(&copy_rel).exists());

    let account_key = derive_account_key("sub_A");
    resolve_conflict_core(
        &client,
        "test_token",
        pc2.path(),
        &account_key,
        &mut m2,
        &conflict.conflict_id,
        ConflictResolutionAction::DualVersion(DualVersionResolution::KeepBoth),
        &conflict.local_sha256_at_detection,
        &cancel,
    )
    .await
    .unwrap();
    assert!(m2.unresolved_conflicts.is_empty());
    assert_eq!(std::fs::read(pc2.path().join("compartida.md")).unwrap(), b"edicion pc2");
    assert!(pc2.path().join(&copy_rel).exists());
}

#[tokio::test]
async fn phase6_e2e_account_switching_isolation_between_two_accounts() {
    let _g = super::disabled_release_tests::PHASE4_GLOBAL_CYCLE_LOCK.lock().await;
    let base = TempDir::new().unwrap();
    crate::workspace::initialize_workspaces_at(base.path()).unwrap();
    let local_dir = base.path().join("workspaces/local");
    std::fs::write(local_dir.join("solo_local.md"), b"local").unwrap();

    let gate = tokio::sync::RwLock::new(make_ws_state(&local_dir));

    let s_a = transition_to_account_workspace(&gate, base.path(), "sub_A", "a@test.com", false, 1)
        .await
        .unwrap();
    assert_eq!(s_a.epoch, 2);
    assert!(!s_a.workspace_dir.join("solo_local.md").exists());
    std::fs::write(s_a.workspace_dir.join("solo_A.md"), b"cuenta A").unwrap();

    let s_b = transition_to_account_workspace(&gate, base.path(), "sub_B", "b@test.com", false, 2)
        .await
        .unwrap();
    assert_eq!(s_b.epoch, 3);
    assert!(!s_b.workspace_dir.join("solo_A.md").exists());
    assert!(!s_b.workspace_dir.join("solo_local.md").exists());

    let s_local = transition_to_local_workspace(&gate, base.path(), false, 3)
        .await
        .unwrap();
    assert_eq!(s_local.epoch, 4);
    assert!(s_local.workspace_dir.join("solo_local.md").exists());
    assert!(!s_local.workspace_dir.join("solo_A.md").exists());
}

#[tokio::test]
async fn phase6_e2e_large_file_skipped_partial_backup_and_wal_crash_recovery() {
    let _g = super::disabled_release_tests::PHASE4_GLOBAL_CYCLE_LOCK.lock().await;
    let server = spawn_mock_drive();
    let client = DriveClient::new_with_base_url(server.base_url.clone()).unwrap();

    let pc1 = TempDir::new().unwrap();
    write_local_note(pc1.path(), "chica.md", b"ok");
    let big_bytes = vec![b'x'; 21 * 1024 * 1024];
    write_local_note(pc1.path(), "enorme.md", &big_bytes);

    let gate1 = tokio::sync::RwLock::new(make_ws_state(pc1.path()));
    let tree1 = tokio::sync::RwLock::new(());
    let (cancel, _guard) = CycleCancellation::register_new();

    let report = run_pc_cycle(&client, pc1.path(), "pc1", "sub_A", "user@example.com", &gate1, &tree1, &cancel).await;
    assert_eq!(report.uploaded, vec!["chica.md".to_string()]);
    assert_eq!(report.skipped_count, 1);
    assert_eq!(report.status, BackupHealthStatus::PartialWithSkipped);
    let mut m1 = load_manifest_v3(pc1.path(), "pc1", "sub_A", "user@example.com").unwrap();
    assert_eq!(m1.last_skipped.len(), 1);
    assert_eq!(m1.last_skipped[0].rel_path, "enorme.md");
    assert!(matches!(m1.last_skipped[0].reason, SkipReason::TooLarge { .. }));
    let (lyra_id, old_entry) = m1
        .files
        .iter()
        .find(|(_, e)| e.rel_path == "chica.md")
        .map(|(k, v)| (k.clone(), v.clone()))
        .unwrap();
    let new_bytes = b"chica v2";
    std::fs::write(pc1.path().join("chica.md"), new_bytes).unwrap();

    let account_key = derive_account_key("sub_A");
    let pre_id = "pre_crash_id".to_string();
    {
        let mut st = server.state.lock().unwrap();
        let mut props = HashMap::new();
        props.insert(APP_PROP_OWNER.into(), "lyra".into());
        props.insert(APP_PROP_KIND.into(), "note".into());
        props.insert(APP_PROP_ID.into(), lyra_id.clone());
        props.insert(APP_PROP_ACCT.into(), account_key.clone());
        props.insert(APP_PROP_PROTO.into(), "3".into());
        st.items.insert(
            pre_id.clone(),
            MockDriveItem {
                id: pre_id.clone(),
                name: "chica.md".into(),
                mime_type: "text/markdown".into(),
                parents: vec![m1.drive_root_folder_id.clone()],
                trashed: false,
                app_properties: props,
                content: new_bytes.to_vec(),
                revision: 1,
            },
        );
    }

    let mut journal = OpsJournal::default();
    journal.pending_ops.push(JournalOp {
        op_id: "op_crash_1".into(),
        lyra_id: lyra_id.clone(),
        action: JournalAction::ReplaceRemoteFile(ReplaceRemoteFileOp {
            op_id: "op_crash_1".into(),
            lyra_id: lyra_id.clone(),
            old_drive_id: old_entry.drive_id.clone(),
            parent_drive_id: m1.drive_root_folder_id.clone(),
            rel_path: "chica.md".into(),
            expected_base_md5: old_entry.synced_md5.clone(),
            expected_revision_id: Some("rev_1".into()),
            new_sha256: test_sha256(new_bytes),
            new_md5: test_md5(new_bytes),
            phase: ReplacePhase::UploadingNew {
                target_drive_id: pre_id.clone(),
            },
        }),
        started_at: 1000,
    });

    save_ops_journal(pc1.path(), &journal).unwrap();
    let mut tombstones_cache = load_tombstones_cache(pc1.path()).unwrap();
    recover_pending_wal(&client, "test_token", pc1.path(), &account_key, &mut m1, &mut tombstones_cache, &cancel)
        .await
        .unwrap();
    let recovered_journal = load_ops_journal(pc1.path()).unwrap();
    assert!(recovered_journal.pending_ops.is_empty());
    assert_eq!(m1.files.get(&lyra_id).unwrap().drive_id, pre_id);
    assert!(server.state.lock().unwrap().items.get(&old_entry.drive_id).unwrap().trashed);
}

#[tokio::test]
async fn phase6_entrega2_wal_trash_item_404_not_found_is_ambiguous_and_preserves_manifest() {
    let _g = super::disabled_release_tests::PHASE4_GLOBAL_CYCLE_LOCK.lock().await;
    let server = spawn_mock_drive();
    let client = DriveClient::new_with_base_url(server.base_url.clone()).unwrap();
    let ws = TempDir::new().unwrap();

    let mut manifest = super::types::BackupManifestV3::new("pc1".into(), "sub_A".into(), "a@b.com".into());
    manifest.files.insert(
        "n_404".into(),
        super::types::FileManifestEntry {
            lyra_id: "n_404".into(),
            drive_id: "missing_drive_id".into(),
            parent_drive_id: "root_d".into(),
            rel_path: "nota.md".into(),
            synced_sha256: "s1".into(),
            synced_md5: "m1".into(),
            synced_local_size: 2,
            synced_local_mtime: 1,
            synced_remote_mtime: "t1".into(),
            sync_state: super::types::SyncItemState::Synced,
        },
    );
    manifest.pending_deletions.insert(
        "n_404".into(),
        PendingDeletionV3 {
            event_id: "evt_404".into(),
            lyra_id: "n_404".into(),
            kind: DeletionKind::File,
            drive_id: "missing_drive_id".into(),
            rel_path: "nota.md".into(),
            last_synced_sha256: Some("s1".into()),
            last_synced_md5: Some("m1".into()),
            parent_folder_tombstone_id: None,
            deleted_at: 100,
        },
    );
    save_manifest_v3(ws.path(), &manifest).unwrap();

    let mut journal = OpsJournal::default();
    journal.pending_ops.push(JournalOp {
        op_id: "op_trash_404".into(),
        lyra_id: "n_404".into(),
        action: JournalAction::TrashItem {
            drive_id: "missing_drive_id".into(),
            kind: DeletionKind::File,
            rel_path: "nota.md".into(),
        },
        started_at: 100,
    });
    save_ops_journal(ws.path(), &journal).unwrap();

    let mut cache = load_tombstones_cache(ws.path()).unwrap();
    let (cancel, _guard) = CycleCancellation::register_new();
    let err = recover_pending_wal(
        &client,
        "test_token",
        ws.path(),
        &derive_account_key("sub_A"),
        &mut manifest,
        &mut cache,
        &cancel,
    )
    .await
    .unwrap_err();
    assert!(err.contains("404 ambiguo"));
    assert!(manifest.files.contains_key("n_404"));
    assert!(manifest.pending_deletions.contains_key("n_404"));
    assert_eq!(manifest.last_status, BackupHealthStatus::NeedsAttention);
    assert_eq!(load_ops_journal(ws.path()).unwrap().pending_ops.len(), 1);
}

#[tokio::test]
async fn phase6_entrega2_wal_create_folder_suspends_on_trashed_and_creates_only_on_404() {
    let _g = super::disabled_release_tests::PHASE4_GLOBAL_CYCLE_LOCK.lock().await;
    let server = spawn_mock_drive();
    let client = DriveClient::new_with_base_url(server.base_url.clone()).unwrap();
    let ws = TempDir::new().unwrap();

    {
        let mut st = server.state.lock().unwrap();
        st.items.insert(
            "root_d".into(),
            MockDriveItem {
                id: "root_d".into(),
                name: "lyra".into(),
                mime_type: "application/vnd.google-apps.folder".into(),
                parents: vec!["root".into()],
                trashed: false,
                app_properties: HashMap::new(),
                content: Vec::new(),
                revision: 1,
            },
        );
        st.items.insert(
            "alloc_trashed".into(),
            MockDriveItem {
                id: "alloc_trashed".into(),
                name: "Carpeta".into(),
                mime_type: "application/vnd.google-apps.folder".into(),
                parents: vec!["root_d".into()],
                trashed: true,
                app_properties: HashMap::new(),
                content: Vec::new(),
                revision: 1,
            },
        );
    }

    let mut manifest = super::types::BackupManifestV3::new("pc1".into(), "sub_A".into(), "a@b.com".into());
    let mut journal = OpsJournal::default();
    journal.pending_ops.push(JournalOp {
        op_id: "op_cf_trashed".into(),
        lyra_id: "f_1".into(),
        action: JournalAction::CreateFolder {
            allocated_drive_id: "alloc_trashed".into(),
            parent_drive_id: "root_d".into(),
            name: "Carpeta".into(),
            rel_path: "Carpeta".into(),
        },
        started_at: 100,
    });
    save_ops_journal(ws.path(), &journal).unwrap();

    let mut cache = load_tombstones_cache(ws.path()).unwrap();
    let (cancel, _guard) = CycleCancellation::register_new();
    let err = recover_pending_wal(
        &client,
        "test_token",
        ws.path(),
        &derive_account_key("sub_A"),
        &mut manifest,
        &mut cache,
        &cancel,
    )
    .await
    .unwrap_err();
    assert!(err.contains("CreateFolder suspendido"));
    assert!(!manifest.folders.contains_key("f_1"));

    let mut journal2 = OpsJournal::default();
    journal2.pending_ops.push(JournalOp {
        op_id: "op_cf_404".into(),
        lyra_id: "f_2".into(),
        action: JournalAction::CreateFolder {
            allocated_drive_id: "alloc_new_404".into(),
            parent_drive_id: "root_d".into(),
            name: "Nueva".into(),
            rel_path: "Nueva".into(),
        },
        started_at: 101,
    });
    save_ops_journal(ws.path(), &journal2).unwrap();
    recover_pending_wal(
        &client,
        "test_token",
        ws.path(),
        &derive_account_key("sub_A"),
        &mut manifest,
        &mut cache,
        &cancel,
    )
    .await
    .unwrap();
    assert_eq!(manifest.folders.get("f_2").unwrap().drive_id, "alloc_new_404");
    assert!(load_ops_journal(ws.path()).unwrap().pending_ops.is_empty());
}

#[test]
fn phase6_entrega2_record_v3_file_and_folder_tree_deletions_persist_before_delete() {
    let ws = TempDir::new().unwrap();
    let mut manifest = super::types::BackupManifestV3::new("pc1".into(), "sub_A".into(), "a@b.com".into());
    manifest.folders.insert(
        "f_root".into(),
        super::types::FolderManifestEntry {
            lyra_id: "f_root".into(),
            drive_id: "df_root".into(),
            parent_drive_id: "root_d".into(),
            rel_path: "Arch".into(),
        },
    );
    manifest.files.insert(
        "n_child".into(),
        super::types::FileManifestEntry {
            lyra_id: "n_child".into(),
            drive_id: "dn_child".into(),
            parent_drive_id: "df_root".into(),
            rel_path: "Arch/hijo.md".into(),
            synced_sha256: "s1".into(),
            synced_md5: "m1".into(),
            synced_local_size: 3,
            synced_local_mtime: 1,
            synced_remote_mtime: "t1".into(),
            sync_state: super::types::SyncItemState::Synced,
        },
    );
    save_manifest_v3(ws.path(), &manifest).unwrap();

    let recorded = super::record_v3_folder_tree_deletion_at(
        ws.path(),
        "sub_A",
        "a@b.com",
        "Arch",
        &["Arch".to_string()],
        &["Arch/hijo.md".to_string()],
    )
    .unwrap();
    assert_eq!(recorded.len(), 2);

    let reloaded = load_manifest_v3(ws.path(), "pc1", "sub_A", "a@b.com").unwrap();
    assert!(reloaded.folders.is_empty());
    assert!(reloaded.files.is_empty());
    assert_eq!(reloaded.pending_deletions.len(), 2);
    let root_evt = reloaded.pending_deletions.get("f_root").unwrap().event_id.clone();
    assert_eq!(
        reloaded
            .pending_deletions
            .get("n_child")
            .unwrap()
            .parent_folder_tombstone_id
            .as_deref(),
        Some(root_evt.as_str())
    );
}

#[tokio::test]
async fn phase6_entrega1_stale_epoch_blocks_old_workspace_write() {
    let _g = super::disabled_release_tests::PHASE4_GLOBAL_CYCLE_LOCK.lock().await;
    let base = TempDir::new().unwrap();
    crate::workspace::initialize_workspaces_at(base.path()).unwrap();
    let local_dir = base.path().join("workspaces/local");
    let gate = tokio::sync::RwLock::new(make_ws_state(&local_dir));

    let next = transition_to_account_workspace(&gate, base.path(), "sub_A", "a@test.com", false, 1)
        .await
        .unwrap();
    assert_eq!(next.epoch, 2);

    let guard = gate.read().await;
    let err = crate::workspace::require_expected_epoch(&guard, 1).unwrap_err();
    assert_eq!(err, "WORKSPACE_EPOCH_MISMATCH");
}

#[tokio::test]
async fn phase6_audit_restore_never_overwrites_existing_local_and_incomplete_scan_aborts() {
    let _g = super::disabled_release_tests::PHASE4_GLOBAL_CYCLE_LOCK.lock().await;
    let server = spawn_mock_drive();
    let client = DriveClient::new_with_base_url(server.base_url.clone()).unwrap();

    let pc1 = TempDir::new().unwrap();
    let pc2 = TempDir::new().unwrap();
    write_local_note(pc1.path(), "colision.md", b"contenido remoto pc1");

    let gate1 = tokio::sync::RwLock::new(make_ws_state(pc1.path()));
    let tree1 = tokio::sync::RwLock::new(());
    let (cancel, _guard) = CycleCancellation::register_new();
    run_pc_cycle(&client, pc1.path(), "pc1", "sub_A", "a@b.com", &gate1, &tree1, &cancel).await;

    // PC 2 ya tiene un archivo local distinto en la misma ruta sin entrada previa en manifiesto
    write_local_note(pc2.path(), "colision.md", b"contenido local pc2");
    let gate2 = tokio::sync::RwLock::new(make_ws_state(pc2.path()));
    let tree2 = tokio::sync::RwLock::new(());
    run_pc_cycle(&client, pc2.path(), "pc2", "sub_A", "a@b.com", &gate2, &tree2, &cancel).await;

    // El archivo local NO fue sobrescrito y se conservó una copia de conflicto
    assert_eq!(std::fs::read(pc2.path().join("colision.md")).unwrap(), b"contenido local pc2");
    let m2 = load_manifest_v3(pc2.path(), "pc2", "sub_A", "a@b.com").unwrap();
    assert_eq!(m2.unresolved_conflicts.len(), 1);

    // Un escaneo remoto incompleto (carpeta inexistente/error) debe abortar fail-closed
    let account_key = derive_account_key("sub_A");
    let scan_err = scan_remote_complete(&client, "test_token", "nonexistent_root", &account_key)
        .await
        .err();
    // Mock returns empty list for unknown parent, whereas invalid/unreachable URL fails INCOMPLETE_REMOTE_SCAN:
    let bad_client = DriveClient::new_with_base_url("http://127.0.0.1:1".into()).unwrap();
    let net_err = scan_remote_complete(&bad_client, "test_token", "root_x", &account_key)
        .await
        .unwrap_err();
    assert!(net_err.contains("INCOMPLETE_REMOTE_SCAN"), "net_err={net_err}");
    let _ = scan_err;
}

#[tokio::test]
async fn phase6_audit_folder_deletion_across_two_pcs_and_edited_child_protection() {
    let _g = super::disabled_release_tests::PHASE4_GLOBAL_CYCLE_LOCK.lock().await;
    let server = spawn_mock_drive();
    let client = DriveClient::new_with_base_url(server.base_url.clone()).unwrap();

    let pc1 = TempDir::new().unwrap();
    let pc2 = TempDir::new().unwrap();
    write_local_folder(pc1.path(), "CarpetaVacia");
    write_local_note(pc1.path(), "Vieja/sub/nota.md", b"v1");

    let gate1 = tokio::sync::RwLock::new(make_ws_state(pc1.path()));
    let tree1 = tokio::sync::RwLock::new(());
    let gate2 = tokio::sync::RwLock::new(make_ws_state(pc2.path()));
    let tree2 = tokio::sync::RwLock::new(());
    let (cancel, _guard) = CycleCancellation::register_new();

    run_pc_cycle(&client, pc1.path(), "pc1", "sub_A", "a@b.com", &gate1, &tree1, &cancel).await;
    run_pc_cycle(&client, pc2.path(), "pc2", "sub_A", "a@b.com", &gate2, &tree2, &cancel).await;
    assert!(pc2.path().join("CarpetaVacia").is_dir());
    assert!(pc2.path().join("Vieja/sub/nota.md").exists());

    // PC 2 edita Vieja/sub/nota.md offline mientras PC 1 elimina CarpetaVacia y Vieja
    std::fs::write(pc2.path().join("Vieja/sub/nota.md"), b"edicion local protegida").unwrap();

    let recorded_empty = super::record_v3_folder_tree_deletion_at(
        pc1.path(),
        "sub_A",
        "a@b.com",
        "CarpetaVacia",
        &["CarpetaVacia".to_string()],
        &[],
    )
    .unwrap();
    assert_eq!(recorded_empty.len(), 1);
    std::fs::remove_dir_all(pc1.path().join("CarpetaVacia")).unwrap();

    let recorded_tree = super::record_v3_folder_tree_deletion_at(
        pc1.path(),
        "sub_A",
        "a@b.com",
        "Vieja",
        &["Vieja".to_string(), "Vieja/sub".to_string()],
        &["Vieja/sub/nota.md".to_string()],
    )
    .unwrap();
    assert_eq!(recorded_tree.len(), 3);
    std::fs::remove_dir_all(pc1.path().join("Vieja")).unwrap();

    // PC 1 publica todos los tombstones
    run_pc_cycle(&client, pc1.path(), "pc1", "sub_A", "a@b.com", &gate1, &tree1, &cancel).await;

    // PC 2 procesa tombstones: CarpetaVacia se elimina, pero Vieja/sub/nota.md editada se preserva en EditedAfterRemoteDelete
    run_pc_cycle(&client, pc2.path(), "pc2", "sub_A", "a@b.com", &gate2, &tree2, &cancel).await;
    assert!(!pc2.path().join("CarpetaVacia").exists());
    assert_eq!(
        std::fs::read(pc2.path().join("Vieja/sub/nota.md")).unwrap(),
        b"edicion local protegida"
    );
    let m2 = load_manifest_v3(pc2.path(), "pc2", "sub_A", "a@b.com").unwrap();
    assert_eq!(m2.unresolved_conflicts.len(), 1);
}

#[tokio::test]
async fn phase6_audit_crash_after_backup_pass_before_final_save_no_duplicates() {
    let _g = super::disabled_release_tests::PHASE4_GLOBAL_CYCLE_LOCK.lock().await;
    let server = spawn_mock_drive();
    let client = DriveClient::new_with_base_url(server.base_url.clone()).unwrap();

    let pc1 = TempDir::new().unwrap();
    write_local_note(pc1.path(), "persistida.md", b"contenido durable");
    let account_key = derive_account_key("sub_A");
    let (cancel, _guard) = CycleCancellation::register_new();

    let mut manifest = load_manifest_v3(pc1.path(), "pc1", "sub_A", "a@b.com").unwrap();
    let mut cache = load_tombstones_cache(pc1.path()).unwrap();
    let root_id = resolve_verified_root_folder(&client, "test_token", pc1.path(), &mut manifest, &account_key, &cancel)
        .await
        .unwrap();
    manifest.drive_root_folder_id = root_id.clone();
    let remote_scan = scan_remote_complete(&client, "test_token", &root_id, &account_key).await.unwrap();
    let local_scan = scan_local_complete(pc1.path()).unwrap();

    let r1 = run_backup_pass(
        &client,
        "test_token",
        pc1.path(),
        &account_key,
        &mut manifest,
        &mut cache,
        &local_scan,
        &remote_scan,
        &cancel,
    )
    .await
    .unwrap();
    assert_eq!(r1.uploaded, vec!["persistida.md".to_string()]);
    // Simulamos cierre abrupto SIN llamar a save_manifest_v3 final en run_v3_sync_cycle:
    drop(manifest);

    // Al reiniciar, el manifiesto en disco ya registró el archivo y no se vuelve a subir ni duplica
    let gate1 = tokio::sync::RwLock::new(make_ws_state(pc1.path()));
    let tree1 = tokio::sync::RwLock::new(());
    let r2 = run_pc_cycle(&client, pc1.path(), "pc1", "sub_A", "a@b.com", &gate1, &tree1, &cancel).await;
    assert!(r2.uploaded.is_empty());
    assert!(r2.updated.is_empty());
}

#[tokio::test]
async fn phase6_audit_workspace_transition_cancels_active_cycle() {
    let _g = super::disabled_release_tests::PHASE4_GLOBAL_CYCLE_LOCK.lock().await;
    let base = TempDir::new().unwrap();
    crate::workspace::initialize_workspaces_at(base.path()).unwrap();
    let local_dir = base.path().join("workspaces/local");
    let gate = tokio::sync::RwLock::new(make_ws_state(&local_dir));

    let (cancel, _guard) = CycleCancellation::register_new();
    assert!(!cancel.is_cancelled());

    let next = transition_to_account_workspace(&gate, base.path(), "sub_A", "a@test.com", false, 1)
        .await
        .unwrap();
    assert_eq!(next.epoch, 2);
    assert!(cancel.is_cancelled());
}

#[tokio::test]
async fn phase6_backup_fast_filter_and_snapshot_guard_coalescing() {
    let _g = super::disabled_release_tests::PHASE4_GLOBAL_CYCLE_LOCK.lock().await;
    let server = spawn_mock_drive();
    let client = DriveClient::new_with_base_url(server.base_url.clone()).unwrap();

    let pc1 = TempDir::new().unwrap();
    write_local_note(pc1.path(), "nota.md", b"contenido sin cambios");
    let account_key = derive_account_key("sub_A");
    let (cancel, _guard) = CycleCancellation::register_new();

    let mut m1 = load_manifest_v3(pc1.path(), "pc1", "sub_A", "a@b.com").unwrap();
    let mut cache = load_tombstones_cache(pc1.path()).unwrap();
    let root_id = resolve_verified_root_folder(&client, "test_token", pc1.path(), &mut m1, &account_key, &cancel)
        .await
        .unwrap();
    m1.drive_root_folder_id = root_id.clone();

    let remote_1 = scan_remote_complete(&client, "test_token", &root_id, &account_key).await.unwrap();
    assert_eq!(
        super::backup::check_snapshot_safety_guard(&remote_1, &m1),
        super::backup::SnapshotGuardDecision::ProceedSilentBackup
    );

    let local_1 = super::scanner::scan_local_with_fast_filter(pc1.path(), Some(&m1.files)).unwrap();
    let r1 = run_backup_pass(&client, "test_token", pc1.path(), &account_key, &mut m1, &mut cache, &local_1, &remote_1, &cancel)
        .await
        .unwrap();
    assert_eq!(r1.uploaded.len(), 1);
    assert!(m1.last_known_snapshot_id.is_some());
    let reqs_after_first = server.state.lock().unwrap().upload_requests;

    // Segundo ciclo sin cambios: fast-filter reutiliza hashes y guarda coincide -> 0 subidas
    let remote_2 = scan_remote_complete(&client, "test_token", &root_id, &account_key).await.unwrap();
    assert_eq!(
        super::backup::check_snapshot_safety_guard(&remote_2, &m1),
        super::backup::SnapshotGuardDecision::ProceedSilentBackup
    );
    let local_2 = super::scanner::scan_local_with_fast_filter(pc1.path(), Some(&m1.files)).unwrap();
    let r2 = run_backup_pass(&client, "test_token", pc1.path(), &account_key, &mut m1, &mut cache, &local_2, &remote_2, &cancel)
        .await
        .unwrap();
    assert!(r2.uploaded.is_empty());
    assert!(r2.updated.is_empty());
    assert_eq!(server.state.lock().unwrap().upload_requests, reqs_after_first);

    // Incluso sin last_known_snapshot_id (o con discrepancia remota), el respaldo automático continúa silenciosamente
    let pc_new = tempfile::TempDir::new().unwrap();
    std::fs::write(pc_new.path().join("nueva_pc.md"), b"contenido en pc nueva").unwrap();
    let new_id = "00000000000000000000000000000099";
    crate::local_identity::register_restored_note_id(pc_new.path(), "nueva_pc.md", new_id).unwrap();
    let mut fresh_manifest = super::types::BackupManifestV3::new("pc_new".into(), "sub_A".into(), "a@b.com".into());
    fresh_manifest.drive_root_folder_id = root_id.clone();
    assert_eq!(
        super::backup::check_snapshot_safety_guard(&remote_2, &fresh_manifest),
        super::backup::SnapshotGuardDecision::ProceedSilentBackup
    );
    let local_new = super::scanner::scan_local_with_fast_filter(pc_new.path(), Some(&fresh_manifest.files)).unwrap();
    let r3 = run_backup_pass(&client, "test_token", pc_new.path(), &account_key, &mut fresh_manifest, &mut cache, &local_new, &remote_2, &cancel)
        .await
        .unwrap();
    assert!(r3.errors.is_empty());
    assert_eq!(r3.uploaded.len(), 1);
    assert!(fresh_manifest.last_known_snapshot_id.is_some());
}

#[tokio::test]
async fn phase6_backup_resumable_upload_over_4mb() {
    let server = spawn_mock_drive();
    let client = DriveClient::new_with_base_url(server.base_url.clone()).unwrap();

    let big = vec![b'A'; 5 * 1024 * 1024];
    let mut props = HashMap::new();
    props.insert(APP_PROP_OWNER.into(), "lyra".into());
    let res = client
        .upload_file_with_id("test_token", "big_id_1", "root_d", "grande.md", &big, "2026-12-10T00:00:00Z", props)
        .await
        .unwrap();
    assert!(matches!(res, super::types::CreateOrConflict::Created(_)));
    let st = server.state.lock().unwrap();
    assert_eq!(st.resumable_uploads, 1);
    assert_eq!(st.items.get("big_id_1").unwrap().content.len(), 5 * 1024 * 1024);
}

#[tokio::test]
async fn phase6_backup_http_403_rate_limit_retry_and_quota_immediate_fail() {
    let server = spawn_mock_drive();
    let client = DriveClient::new_with_base_url(server.base_url.clone()).unwrap();

    // 1) rateLimitExceeded reintenta y logra subir
    {
        let mut st = server.state.lock().unwrap();
        st.next_403_reasons = vec!["rateLimitExceeded".into()];
    }
    let res = client
        .upload_file_with_id("test_token", "rl_id_1", "root_d", "retry.md", b"ok", "2026-12-10T00:00:00Z", HashMap::new())
        .await
        .unwrap();
    assert!(matches!(res, super::types::CreateOrConflict::Created(_)));
    assert_eq!(server.state.lock().unwrap().upload_requests, 2);

    // 2) storageQuotaExceeded falla inmediatamente sin reintentar
    {
        let mut st = server.state.lock().unwrap();
        st.upload_requests = 0;
        st.next_403_reasons = vec!["storageQuotaExceeded".into(), "storageQuotaExceeded".into()];
    }
    let err = client
        .upload_file_with_id("test_token", "q_id_1", "root_d", "quota.md", b"ok", "2026-12-10T00:00:00Z", HashMap::new())
        .await
        .unwrap_err();
    assert!(err.contains("STORAGE_QUOTA_EXCEEDED"));
    assert_eq!(server.state.lock().unwrap().upload_requests, 1);
}

#[tokio::test]
async fn phase6_backup_atomic_restore_nested_and_rollback_on_mid_failure() {
    let _g = super::disabled_release_tests::PHASE4_GLOBAL_CYCLE_LOCK.lock().await;
    let server = spawn_mock_drive();
    let client = DriveClient::new_with_base_url(server.base_url.clone()).unwrap();

    let pc1 = TempDir::new().unwrap();
    write_local_folder(pc1.path(), "ArchivoVacio");
    write_local_note(pc1.path(), "Proyectos/2026/plan.md", b"plan 2026");
    write_local_note(pc1.path(), "nota.md", b"nota raiz");

    let gate1 = tokio::sync::RwLock::new(make_ws_state(pc1.path()));
    let tree1 = tokio::sync::RwLock::new(());
    let (cancel, _guard) = CycleCancellation::register_new();
    run_pc_cycle(&client, pc1.path(), "pc1", "sub_A", "a@b.com", &gate1, &tree1, &cancel).await;

    let account_key = derive_account_key("sub_A");
    let m1 = load_manifest_v3(pc1.path(), "pc1", "sub_A", "a@b.com").unwrap();
    let remote_scan = scan_remote_complete(&client, "test_token", &m1.drive_root_folder_id, &account_key)
        .await
        .unwrap();

    // 1) Si falla una descarga a mitad, rollback preserva la nota local de PC 2
    let pc2 = TempDir::new().unwrap();
    write_local_note(pc2.path(), "mi_local.md", b"no se debe perder");
    let mut m2 = super::types::BackupManifestV3::new("pc2".into(), "sub_A".into(), "a@b.com".into());
    m2.drive_root_folder_id = m1.drive_root_folder_id.clone();

    let mut broken_scan = remote_scan.clone();
    if let Some((_, entries)) = broken_scan.notes_by_id.iter_mut().next() {
        entries[0].meta.id = "nonexistent_blob_id".into();
    }
    let err = super::restore::restore_snapshot_atomic_with_rollback(
        &client,
        "test_token",
        pc2.path(),
        &mut m2,
        &broken_scan,
        &cancel,
    )
    .await
    .unwrap_err();
    assert!(!err.is_empty());
    assert_eq!(std::fs::read(pc2.path().join("mi_local.md")).unwrap(), b"no se debe perder");
    assert!(!pc2.path().join("Proyectos/2026/plan.md").exists());

    // 2) Restauración exitosa restaura árbol anidado y carpeta vacía y actualiza last_known_snapshot_id
    let restored = super::restore::restore_snapshot_atomic_with_rollback(
        &client,
        "test_token",
        pc2.path(),
        &mut m2,
        &remote_scan,
        &cancel,
    )
    .await
    .unwrap();
    assert_eq!(restored.len(), 2);
    assert_eq!(std::fs::read(pc2.path().join("Proyectos/2026/plan.md")).unwrap(), b"plan 2026");
    assert_eq!(std::fs::read(pc2.path().join("nota.md")).unwrap(), b"nota raiz");
    assert!(pc2.path().join("ArchivoVacio").is_dir());
    assert!(m2.last_known_snapshot_id.is_some());
}

#[tokio::test]
async fn phase6_e2e_connect_backup_restart_preserves_workspace_listing_and_note_identity() {
    let _g = super::disabled_release_tests::PHASE4_GLOBAL_CYCLE_LOCK.lock().await;
    let server = spawn_mock_drive();
    let client = DriveClient::new_with_base_url(server.base_url.clone()).unwrap();

    let base = TempDir::new().unwrap();
    crate::workspace::initialize_workspaces_at(base.path()).unwrap();
    let local_dir = base.path().join("workspaces/local");
    write_local_note(&local_dir, "6 - La desdicha de Milton.md", b"# Milton\nContenido inicial");
    write_local_note(&local_dir, "otra_nota.md", b"otra nota");
    write_local_note(&local_dir, "Carpeta/anidada.md", b"nota anidada");
    crate::local_identity::open_note(&local_dir, "6 - La desdicha de Milton.md").unwrap();

    let gate = tokio::sync::RwLock::new(make_ws_state(&local_dir));
    let tree_gate = tokio::sync::RwLock::new(());

    // 1. Conectar Google Drive copiando notas locales al workspace de la cuenta
    let acc_ws = transition_to_account_workspace(&gate, base.path(), "sub_milton", "milton@test.com", true, 1)
        .await
        .unwrap();
    assert_ne!(acc_ws.workspace_id, "local");

    let (cancel, _guard) = CycleCancellation::register_new();

    // 2. Respaldo inicial a Drive
    let report = run_pc_cycle(&client, &acc_ws.workspace_dir, "pc1", "sub_milton", "milton@test.com", &gate, &tree_gate, &cancel).await;
    assert!(report.errors.is_empty(), "errores inesperados en backup: {:?}", report.errors);
    assert_eq!(report.uploaded.len(), 3);

    // 3. Simular reinicio de Lyra: initialize_workspaces_at debe restaurar el workspace de la cuenta conectada
    let restarted = crate::workspace::initialize_workspaces_at(base.path()).unwrap();
    assert_eq!(restarted.registry.active_workspace_id, acc_ws.workspace_id);
    assert_eq!(restarted.active_dir, acc_ws.workspace_dir);

    let listing = crate::list_note_files_with_stats_at(&restarted.active_dir).unwrap();
    assert_eq!(
        listing.files,
        vec![
            "6 - La desdicha de Milton.md".to_string(),
            "Carpeta/anidada.md".to_string(),
            "otra_nota.md".to_string(),
        ]
    );

    // 4. Abrir y guardar la nota tras el reinicio sin errores de Note identity
    let (note_id, content) = crate::local_identity::open_note(&restarted.active_dir, "6 - La desdicha de Milton.md")
        .expect("abrir nota tras reinicio no debe fallar");
    assert_eq!(content, "# Milton\nContenido inicial");
    crate::local_identity::save_note(
        &restarted.active_dir,
        "6 - La desdicha de Milton.md",
        &note_id,
        b"# Milton\nEditado tras reinicio",
    )
    .expect("guardar nota tras reinicio debe funcionar sin Note identity errors");

    // 5. Verificar que register_restored_note_id re-vincula el ancla si un reemplazo atómico cambia el inodo
    crate::workspace::write_file_atomic_durable(
        &restarted.active_dir.join("6 - La desdicha de Milton.md"),
        b"# Milton\nRestaurado desde Drive",
    )
    .unwrap();
    crate::local_identity::register_restored_note_id(
        &restarted.active_dir,
        "6 - La desdicha de Milton.md",
        &note_id,
    )
    .expect("register_restored_note_id debe re-vincular el ancla tras escritura atómica");
    let (reopened_id, reopened_content) =
        crate::local_identity::open_note(&restarted.active_dir, "6 - La desdicha de Milton.md")
            .expect("abrir nota re-vinculada no debe reportar Note identity changed externally");
    assert_eq!(reopened_id, note_id);
    assert_eq!(reopened_content, "# Milton\nRestaurado desde Drive");
}

#[tokio::test]
async fn phase6_no_duplicates_across_consecutive_cycles_and_restarts() {
    let dir = TempDir::new().unwrap();
    let ws = dir.path();
    write_local_note(ws, "Proyectos/plan.md", b"# Plan\nEstable");

    let mock = spawn_mock_drive();
    let client = DriveClient::new_with_base_url(mock.base_url.clone()).unwrap();
    let (cancel, _cancel_guard) = CycleCancellation::register_new();

    // Ciclo 1: respaldo inicial
    let mut m1 = load_manifest_v3(ws, "dev1", "sub_dup", "u@example.com").unwrap();
    let mut tc1 = super::tombstones::TombstonesCache::default();
    let root_id = resolve_verified_root_folder(&client, "tok", ws, &mut m1, "acct_dup", &cancel)
        .await
        .unwrap();
    m1.drive_root_folder_id = root_id.clone();
    let r1 = scan_remote_complete(&client, "tok", &root_id, "acct_dup").await.unwrap();
    let l1 = super::scanner::scan_local_with_fast_filter(ws, Some(&m1.files)).unwrap();
    let rep1 = run_backup_pass(&client, "tok", ws, "acct_dup", &mut m1, &mut tc1, &l1, &r1, &cancel)
        .await
        .unwrap();
    assert_eq!(rep1.folders_created, vec!["Proyectos".to_string()]);
    assert_eq!(rep1.uploaded, vec!["Proyectos/plan.md".to_string()]);

    // Ciclos 2 y 3 tras simular reinicio de Lyra (recargar manifiesto desde disco) sin cambios locales
    for _ in 0..2 {
        let mut m_restarted = load_manifest_v3(ws, "dev1", "sub_dup", "u@example.com").unwrap();
        let mut tc_restarted = super::tombstones::TombstonesCache::default();
        let root_re = resolve_verified_root_folder(
            &client,
            "tok",
            ws,
            &mut m_restarted,
            "acct_dup",
            &cancel,
        )
        .await
        .unwrap();
        assert_eq!(root_re, root_id);
        let r_re = scan_remote_complete(&client, "tok", &root_re, "acct_dup").await.unwrap();
        let l_re = super::scanner::scan_local_with_fast_filter(ws, Some(&m_restarted.files)).unwrap();
        let rep_re = run_backup_pass(
            &client,
            "tok",
            ws,
            "acct_dup",
            &mut m_restarted,
            &mut tc_restarted,
            &l_re,
            &r_re,
            &cancel,
        )
        .await
        .unwrap();
        assert!(rep_re.folders_created.is_empty());
        assert!(rep_re.uploaded.is_empty());
        assert!(rep_re.updated.is_empty());
        assert!(rep_re.moved_or_renamed.is_empty());
    }

    let st = mock.state.lock().unwrap();
    let active_folders = st
        .items
        .values()
        .filter(|i| !i.trashed && i.mime_type == "application/vnd.google-apps.folder" && i.name == "Proyectos")
        .count();
    let active_notes = st
        .items
        .values()
        .filter(|i| !i.trashed && i.name == "plan.md")
        .count();
    assert_eq!(active_folders, 1);
    assert_eq!(active_notes, 1);
}

#[tokio::test]
async fn phase6_initial_merge_and_backup_adopt_existing_remote_folder_and_note_without_duplicates() {
    let mock = spawn_mock_drive();
    let remote_fid = format!("{:032x}", 0xAAAAu128);
    let remote_nid = format!("{:032x}", 0xBBBBu128);
    let note_bytes = b"# Nota compartida\nContenido identico".to_vec();

    // Pre-poblar Drive como si otro dispositivo ya hubiera respaldado legacy/nota.md
    {
        let mut st = mock.state.lock().unwrap();
        let mut root_props = HashMap::new();
        root_props.insert(APP_PROP_OWNER.into(), super::types::APP_PROP_OWNER_VALUE.into());
        root_props.insert(APP_PROP_KIND.into(), "root".into());
        root_props.insert(APP_PROP_ID.into(), "root_lyra_id".into());
        root_props.insert(APP_PROP_ACCT.into(), "acct_merge".into());
        root_props.insert(APP_PROP_PROTO.into(), "3".into());
        st.items.insert(
            "d_root".into(),
            MockDriveItem {
                id: "d_root".into(),
                name: "lyra".into(),
                mime_type: "application/vnd.google-apps.folder".into(),
                parents: vec![],
                trashed: false,
                app_properties: root_props,
                content: vec![],
                revision: 1,
            },
        );

        let mut f_props = HashMap::new();
        f_props.insert(APP_PROP_OWNER.into(), super::types::APP_PROP_OWNER_VALUE.into());
        f_props.insert(APP_PROP_KIND.into(), "folder".into());
        f_props.insert(APP_PROP_ID.into(), remote_fid.clone());
        f_props.insert(APP_PROP_ACCT.into(), "acct_merge".into());
        f_props.insert(APP_PROP_PROTO.into(), "3".into());
        st.items.insert(
            "d_legacy".into(),
            MockDriveItem {
                id: "d_legacy".into(),
                name: "legacy".into(),
                mime_type: "application/vnd.google-apps.folder".into(),
                parents: vec!["d_root".into()],
                trashed: false,
                app_properties: f_props,
                content: vec![],
                revision: 1,
            },
        );

        let mut n_props = HashMap::new();
        n_props.insert(APP_PROP_OWNER.into(), super::types::APP_PROP_OWNER_VALUE.into());
        n_props.insert(APP_PROP_KIND.into(), "note".into());
        n_props.insert(APP_PROP_ID.into(), remote_nid.clone());
        n_props.insert(APP_PROP_ACCT.into(), "acct_merge".into());
        n_props.insert(APP_PROP_PROTO.into(), "3".into());
        st.items.insert(
            "d_note".into(),
            MockDriveItem {
                id: "d_note".into(),
                name: "nota.md".into(),
                mime_type: "text/markdown".into(),
                parents: vec!["d_legacy".into()],
                trashed: false,
                app_properties: n_props,
                content: note_bytes.clone(),
                revision: 1,
            },
        );
    }

    let client = DriveClient::new_with_base_url(mock.base_url.clone()).unwrap();
    let (cancel, _cancel_guard) = CycleCancellation::register_new();

    // Workspace local tras copy_workspace_contents_isolated_at: mismas rutas, pero IDs locales distintos
    let dir = TempDir::new().unwrap();
    let ws = dir.path();
    write_local_note(ws, "legacy/nota.md", &note_bytes);

    let mut manifest = load_manifest_v3(ws, "dev1", "sub_merge", "u@example.com").unwrap();
    let mut tc = super::tombstones::TombstonesCache::default();
    let root_id = resolve_verified_root_folder(&client, "tok", ws, &mut manifest, "acct_merge", &cancel)
        .await
        .unwrap();
    manifest.drive_root_folder_id = root_id.clone();
    let remote_scan = scan_remote_complete(&client, "tok", &root_id, "acct_merge").await.unwrap();

    // 1. InitialMergeBackup debe adoptar carpeta y nota existentes sin duplicar
    let merge = super::restore::import_remote_merge_non_destructive(
        &client,
        "tok",
        ws,
        &mut manifest,
        &remote_scan,
        &cancel,
    )
    .await
    .unwrap();
    assert!(merge.downloaded.is_empty());
    assert!(manifest.folders.contains_key(&remote_fid));
    assert!(manifest.files.contains_key(&remote_nid));

    // 2. SnapshotUseLocal / Backup siguiente no debe crear duplicados
    let local_scan = super::scanner::scan_local_with_fast_filter(ws, Some(&manifest.files)).unwrap();
    let rep = run_backup_pass(
        &client,
        "tok",
        ws,
        "acct_merge",
        &mut manifest,
        &mut tc,
        &local_scan,
        &remote_scan,
        &cancel,
    )
    .await
    .unwrap();
    assert!(rep.folders_created.is_empty());
    assert!(rep.uploaded.is_empty());

    // 3. Una nota nueva dentro de legacy/ debe subirse dentro de d_legacy y no a d_root
    write_local_note(ws, "legacy/nueva.md", b"nueva");
    let remote_scan2 = scan_remote_complete(&client, "tok", &root_id, "acct_merge").await.unwrap();
    let local_scan2 = super::scanner::scan_local_with_fast_filter(ws, Some(&manifest.files)).unwrap();
    let rep2 = run_backup_pass(
        &client,
        "tok",
        ws,
        "acct_merge",
        &mut manifest,
        &mut tc,
        &local_scan2,
        &remote_scan2,
        &cancel,
    )
    .await
    .unwrap();
    assert_eq!(rep2.uploaded, vec!["legacy/nueva.md".to_string()]);

    let st = mock.state.lock().unwrap();
    let legacy_folders: Vec<_> = st
        .items
        .values()
        .filter(|i| !i.trashed && i.mime_type == "application/vnd.google-apps.folder" && i.name == "legacy")
        .collect();
    assert_eq!(legacy_folders.len(), 1);
    let nota_copies: Vec<_> = st
        .items
        .values()
        .filter(|i| !i.trashed && i.name == "nota.md")
        .collect();
    assert_eq!(nota_copies.len(), 1);
    let nueva_item = st
        .items
        .values()
        .find(|i| !i.trashed && i.name == "nueva.md")
        .expect("nueva.md debe existir en Drive");
    assert_eq!(nueva_item.parents, vec!["d_legacy".to_string()]);
}

#[tokio::test]
async fn phase6_wal_create_folder_409_conflict_adopts_without_duplicate() {
    let mock = spawn_mock_drive();
    let fid = format!("{:032x}", 0xCCCCu128);
    {
        let mut st = mock.state.lock().unwrap();
        let mut props = HashMap::new();
        props.insert(APP_PROP_OWNER.into(), super::types::APP_PROP_OWNER_VALUE.into());
        props.insert(APP_PROP_KIND.into(), "folder".into());
        props.insert(APP_PROP_ID.into(), fid.clone());
        props.insert(APP_PROP_ACCT.into(), "acct_wal".into());
        props.insert(APP_PROP_PROTO.into(), "3".into());
        st.items.insert(
            "pre_folder_1".into(),
            MockDriveItem {
                id: "pre_folder_1".into(),
                name: "CarpetaWAL".into(),
                mime_type: "application/vnd.google-apps.folder".into(),
                parents: vec!["d_root".into()],
                trashed: false,
                app_properties: props,
                content: vec![],
                revision: 1,
            },
        );
    }

    let client = DriveClient::new_with_base_url(mock.base_url.clone()).unwrap();
    let (cancel, _cancel_guard) = CycleCancellation::register_new();

    let dir = TempDir::new().unwrap();
    let ws = dir.path();
    let mut manifest = load_manifest_v3(ws, "dev1", "sub_wal", "u@example.com").unwrap();
    let mut tc = super::tombstones::TombstonesCache::default();

    let journal = OpsJournal {
        version: 1,
        cycle_id: "c_wal".into(),
        pending_ops: vec![JournalOp {
            op_id: "op_cf".into(),
            lyra_id: fid.clone(),
            action: JournalAction::CreateFolder {
                allocated_drive_id: "pre_folder_1".into(),
                parent_drive_id: "d_root".into(),
                name: "CarpetaWAL".into(),
                rel_path: "CarpetaWAL".into(),
            },
            started_at: 1000,
        }],
    };
    save_ops_journal(ws, &journal).unwrap();

    recover_pending_wal(&client, "tok", ws, "acct_wal", &mut manifest, &mut tc, &cancel)
        .await
        .unwrap();

    assert_eq!(manifest.folders.get(&fid).map(|f| f.drive_id.as_str()), Some("pre_folder_1"));
    assert!(load_ops_journal(ws).unwrap().pending_ops.is_empty());
}
