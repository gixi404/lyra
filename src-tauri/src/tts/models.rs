use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

use super::TtsState;

const PROGRESS_EVENT: &str = "lyra://tts-model-progress";
const MIN_MAX_DOWNLOAD_BYTES: u64 = 16 * 1024 * 1024;
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(80);
const PROGRESS_EMIT_BYTE_STEP: u64 = 128 * 1024;

#[derive(Debug, Clone, Copy)]
pub struct TtsModelSpec {
    pub id: &'static str,
    pub name: &'static str,
    pub language: &'static str,
    pub gender: &'static str,
    pub model_url: &'static str,
    pub config_url: &'static str,
    pub model_file: &'static str,
    pub config_file: &'static str,
    pub model_sha256: &'static str,
    pub config_sha256: &'static str,
    pub approx_download_size: u64,
    pub speaker_id: Option<i64>,
}

pub const TTS_MODEL_SPECS: [TtsModelSpec; 4] = [
    TtsModelSpec {
        id: "es-male",
        name: "Español masculino",
        language: "es-ES",
        gender: "male",
        model_url: "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/es/es_ES/sharvard/medium/es_ES-sharvard-medium.onnx",
        config_url: "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/es/es_ES/sharvard/medium/es_ES-sharvard-medium.onnx.json",
        model_file: "es_ES-sharvard-medium.onnx",
        config_file: "es_ES-sharvard-medium.onnx.json",
        model_sha256: "40febfb1679c69a4505ff311dc136e121e3419a13a290ef264fdf43ddedd0fb1",
        config_sha256: "7438c9b699c72b0c3388dae1b68d3f364dc66a2150fe554a1c11f03372957b2c",
        approx_download_size: 76_733_615,
        speaker_id: Some(0),
    },
    TtsModelSpec {
        id: "es-female",
        name: "Español femenino",
        language: "es-419",
        gender: "female",
        model_url: "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/es/es_MX/claude/high/es_MX-claude-high.onnx",
        config_url: "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/es/es_MX/claude/high/es_MX-claude-high.onnx.json",
        model_file: "es_MX-claude-high.onnx",
        config_file: "es_MX-claude-high.onnx.json",
        model_sha256: "3ef40a71ea63852cd8ab7e6fa7d2ecdcfa67a0b47c9c48e3f10e02ee02083ea0",
        config_sha256: "1afc81f703c0e4cb3b4d7c0dca096b8b54a98806807f0170cf5eb5557723c12d",
        approx_download_size: 63_122_309,
        speaker_id: None,
    },
    TtsModelSpec {
        id: "en-male",
        name: "Inglés masculino",
        language: "en-US",
        gender: "male",
        model_url: "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_US/ryan/medium/en_US-ryan-medium.onnx",
        config_url: "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_US/ryan/medium/en_US-ryan-medium.onnx.json",
        model_file: "en_US-ryan-medium.onnx",
        config_file: "en_US-ryan-medium.onnx.json",
        model_sha256: "abf4c274862564ed647ba0d2c47f8ee7c9b717d27bdad9219100eb310db4047a",
        config_sha256: "44034c056cb15681b2ad494307c7f3f2e4499d1253c700c711fa0a4607ffe78d",
        approx_download_size: 63_201_294,
        speaker_id: None,
    },
    TtsModelSpec {
        id: "en-female",
        name: "Inglés femenino",
        language: "en-US",
        gender: "female",
        model_url: "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_US/lessac/medium/en_US-lessac-medium.onnx",
        config_url: "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_US/lessac/medium/en_US-lessac-medium.onnx.json",
        model_file: "en_US-lessac-medium.onnx",
        config_file: "en_US-lessac-medium.onnx.json",
        model_sha256: "5efe09e69902187827af646e1a6e9d269dee769f9877d17b16b1b46eeaaf019f",
        config_sha256: "efe19c417bed055f2d69908248c6ba650fa135bc868b0e6abb3da181dab690a0",
        approx_download_size: 63_201_294,
        speaker_id: None,
    },
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TtsModelStatus {
    pub id: String,
    pub name: String,
    pub language: String,
    pub gender: String,
    pub installed: bool,
    pub downloading: bool,
    pub size_on_disk: u64,
    pub approx_download_size: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TtsModelProgressPayload {
    pub id: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub phase: String,
}

#[derive(Default)]
pub struct TtsDownloadRegistry {
    active: Mutex<HashMap<String, Arc<AtomicBool>>>,
    deleting: Mutex<bool>,
}

pub struct TtsDeleteGuard<'a> {
    deleting: &'a Mutex<bool>,
}

impl Drop for TtsDeleteGuard<'_> {
    fn drop(&mut self) {
        let mut guard = self.deleting.lock().unwrap_or_else(|p| p.into_inner());
        *guard = false;
    }
}

impl TtsDownloadRegistry {
    pub fn try_start(&self, id: &str) -> Option<Arc<AtomicBool>> {
        let del = self.deleting.lock().unwrap_or_else(|p| p.into_inner());
        if *del {
            return None;
        }
        let mut guard = self.active.lock().unwrap_or_else(|p| p.into_inner());
        if !guard.is_empty() {
            return None;
        }
        let flag = Arc::new(AtomicBool::new(false));
        guard.insert(id.to_string(), Arc::clone(&flag));
        Some(flag)
    }

    pub fn try_begin_delete(&self) -> Result<TtsDeleteGuard<'_>, String> {
        let active = self.active.lock().unwrap_or_else(|p| p.into_inner());
        if !active.is_empty() {
            return Err("A TTS voice download is currently in progress".to_string());
        }
        let mut del = self.deleting.lock().unwrap_or_else(|p| p.into_inner());
        if *del {
            return Err("Another TTS voice deletion is already in progress".to_string());
        }
        *del = true;
        Ok(TtsDeleteGuard {
            deleting: &self.deleting,
        })
    }

    pub fn cancel(&self, id: &str) {
        let guard = self.active.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(flag) = guard.get(id) {
            flag.store(true, Ordering::SeqCst);
        }
    }

    pub fn is_downloading(&self, id: &str) -> bool {
        let guard = self.active.lock().unwrap_or_else(|p| p.into_inner());
        guard.contains_key(id)
    }

    pub fn finish(&self, id: &str) {
        let mut guard = self.active.lock().unwrap_or_else(|p| p.into_inner());
        guard.remove(id);
    }
}

pub fn find_model_spec(id: &str) -> Option<&'static TtsModelSpec> {
    let trimmed = id.trim();
    TTS_MODEL_SPECS.iter().find(|spec| spec.id == trimmed)
}

pub fn tts_models_root(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir error: {e}"))?;
    Ok(base.join("tts-models"))
}

pub fn model_dir_for_spec(root: &Path, spec: &TtsModelSpec) -> PathBuf {
    root.join(spec.id)
}

pub fn is_model_installed(dir: &Path, spec: &TtsModelSpec) -> bool {
    dir.join(spec.model_file).is_file() && dir.join(spec.config_file).is_file()
}

pub fn max_download_bytes_for(spec: &TtsModelSpec) -> u64 {
    spec.approx_download_size
        .saturating_mul(2)
        .max(MIN_MAX_DOWNLOAD_BYTES)
}

fn dir_size(path: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        let entry_path = entry.path();
        if let Ok(meta) = fs::symlink_metadata(&entry_path) {
            if meta.is_dir() {
                total = total.saturating_add(dir_size(&entry_path));
            } else if meta.is_file() {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

/// Limpia directorios temporales huérfanos de descargas interrumpidas.
pub fn sweep_orphan_temp_entries(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with(".staging-") || name.starts_with(".old-") || name.starts_with(".tmp") {
            let path = entry.path();
            if path.is_dir() {
                let _ = fs::remove_dir_all(&path);
            } else {
                let _ = fs::remove_file(&path);
            }
        }
    }
}

fn emit_progress(
    app: &AppHandle,
    id: &str,
    downloaded_bytes: u64,
    total_bytes: u64,
    phase: &str,
) {
    let _ = app.emit(
        PROGRESS_EVENT,
        TtsModelProgressPayload {
            id: id.to_string(),
            downloaded_bytes,
            total_bytes,
            phase: phase.to_string(),
        },
    );
}

#[tauri::command]
pub fn tts_get_models_status(
    app: AppHandle,
    state: State<'_, TtsState>,
) -> Result<Vec<TtsModelStatus>, String> {
    let root = tts_models_root(&app)?;
    sweep_orphan_temp_entries(&root);

    let statuses = TTS_MODEL_SPECS
        .iter()
        .map(|spec| {
            let dir = model_dir_for_spec(&root, spec);
            let installed = is_model_installed(&dir, spec);
            let size_on_disk = if installed { dir_size(&dir) } else { 0 };
            TtsModelStatus {
                id: spec.id.to_string(),
                name: spec.name.to_string(),
                language: spec.language.to_string(),
                gender: spec.gender.to_string(),
                installed,
                downloading: state.downloads.is_downloading(spec.id),
                size_on_disk,
                approx_download_size: spec.approx_download_size,
            }
        })
        .collect();

    Ok(statuses)
}

fn sha256_hex_lower(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn verify_sha256_digest(actual: &str, expected: &str, label: &str) -> Result<(), String> {
    if actual != expected {
        return Err(format!(
            "SHA-256 verification failed for {label} (expected {expected}, got {actual})"
        ));
    }
    Ok(())
}

#[tauri::command]
pub async fn tts_download_model(
    app: AppHandle,
    state: State<'_, TtsState>,
    id: String,
) -> Result<bool, String> {
    let spec = find_model_spec(&id).ok_or_else(|| format!("Unknown TTS model id: {id}"))?;
    #[cfg(debug_assertions)]
    eprintln!("[tts-download] start id={}", spec.id);
    let Some(cancel_flag) = state.downloads.try_start(spec.id) else {
        #[cfg(debug_assertions)]
        eprintln!("[tts-download] already in progress id={}", spec.id);
        return Err("Download already in progress".to_string());
    };

    struct FinishGuard<'a> {
        registry: &'a TtsDownloadRegistry,
        id: &'static str,
    }
    impl Drop for FinishGuard<'_> {
        fn drop(&mut self) {
            self.registry.finish(self.id);
        }
    }
    let _guard = FinishGuard {
        registry: &state.downloads,
        id: spec.id,
    };

    let root = tts_models_root(&app)?;
    fs::create_dir_all(&root).map_err(|e| format!("Failed to create tts-models dir: {e}"))?;
    sweep_orphan_temp_entries(&root);

    let final_dir = model_dir_for_spec(&root, spec);
    #[cfg(debug_assertions)]
    eprintln!("[tts-download] root={} final_dir={}", root.display(), final_dir.display());
    if is_model_installed(&final_dir, spec) {
        #[cfg(debug_assertions)]
        eprintln!("[tts-download] already installed id={}", spec.id);
        return Ok(true);
    }

    let pid = std::process::id();
    let staging_dir = root.join(format!(".staging-{}-{pid}", spec.id));
    let old_dir = root.join(format!(".old-{}-{pid}", spec.id));

    let cleanup = || {
        let _ = fs::remove_dir_all(&staging_dir);
        let _ = fs::remove_dir_all(&old_dir);
    };
    cleanup();
    fs::create_dir_all(&staging_dir).map_err(|e| format!("Failed to create staging dir: {e}"))?;

    let client = reqwest::Client::builder()
        .user_agent(concat!("Lyra/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    // 1. Descargar y verificar archivo de configuración .onnx.json
    #[cfg(debug_assertions)]
    eprintln!("[tts-download] fetching config {}", spec.config_url);
    let cfg_res = client
        .get(spec.config_url)
        .send()
        .await
        .map_err(|e| {
            #[cfg(debug_assertions)]
            eprintln!("[tts-download] config request failed: {e}");
            format!("Config download failed: {e}")
        })?;
    #[cfg(debug_assertions)]
    eprintln!("[tts-download] config status={}", cfg_res.status());
    if !cfg_res.status().is_success() {
        cleanup();
        return Err(format!("Config HTTP error {}", cfg_res.status()));
    }
    let cfg_bytes = cfg_res
        .bytes()
        .await
        .map_err(|e| format!("Config read failed: {e}"))?;
    if cfg_bytes.len() > 2 * 1024 * 1024 {
        cleanup();
        return Err("Config file too large".to_string());
    }
    let cfg_digest = sha256_hex_lower(&cfg_bytes);
    if let Err(err) = verify_sha256_digest(&cfg_digest, spec.config_sha256, spec.config_file) {
        cleanup();
        return Err(err);
    }
    fs::write(staging_dir.join(spec.config_file), &cfg_bytes)
        .map_err(|e| format!("Failed writing config file: {e}"))?;

    if cancel_flag.load(Ordering::SeqCst) {
        cleanup();
        return Ok(false);
    }

    // 2. Descargar modelo .onnx en streaming con límite, progreso y SHA-256
    #[cfg(debug_assertions)]
    eprintln!("[tts-download] fetching model {}", spec.model_url);
    let response = client
        .get(spec.model_url)
        .send()
        .await
        .map_err(|e| {
            #[cfg(debug_assertions)]
            eprintln!("[tts-download] model request failed: {e}");
            format!("Download request failed: {e}")
        })?;

    #[cfg(debug_assertions)]
    eprintln!("[tts-download] model status={} content_length={:?}", response.status(), response.content_length());
    if !response.status().is_success() {
        cleanup();
        return Err(format!("HTTP error {}", response.status()));
    }

    let max_bytes = max_download_bytes_for(spec);
    let total_bytes = response
        .content_length()
        .unwrap_or(spec.approx_download_size);
    if total_bytes > max_bytes {
        cleanup();
        return Err("Remote TTS model exceeds maximum allowed size".to_string());
    }

    let mut out_file = File::create(staging_dir.join(spec.model_file))
        .map_err(|e| format!("Failed to create model file: {e}"))?;
    let mut stream = response.bytes_stream();
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut last_emit_at = Instant::now();
    let mut last_emit_bytes: u64 = 0;

    emit_progress(&app, spec.id, 0, total_bytes, "downloading");

    while let Some(chunk_res) = stream.next().await {
        if cancel_flag.load(Ordering::SeqCst) {
            drop(out_file);
            cleanup();
            return Ok(false);
        }

        let chunk = match chunk_res {
            Ok(c) => c,
            Err(e) => {
                drop(out_file);
                cleanup();
                return Err(format!("Stream read error: {e}"));
            }
        };

        downloaded = downloaded.saturating_add(chunk.len() as u64);
        if downloaded > max_bytes {
            drop(out_file);
            cleanup();
            return Err("Downloaded TTS model exceeded size limit".to_string());
        }

        if let Err(e) = out_file.write_all(&chunk) {
            drop(out_file);
            cleanup();
            return Err(format!("Failed writing model file: {e}"));
        }
        hasher.update(&chunk);

        if downloaded.saturating_sub(last_emit_bytes) >= PROGRESS_EMIT_BYTE_STEP
            || last_emit_at.elapsed() >= PROGRESS_EMIT_INTERVAL
        {
            emit_progress(&app, spec.id, downloaded, total_bytes, "downloading");
            last_emit_at = Instant::now();
            last_emit_bytes = downloaded;
        }
    }

    if let Err(e) = out_file.flush() {
        drop(out_file);
        cleanup();
        return Err(format!("Flush error: {e}"));
    }
    drop(out_file);

    let cancelled = cancel_flag.load(Ordering::SeqCst);
    let installed_in_staging = is_model_installed(&staging_dir, spec);
    #[cfg(debug_assertions)]
    eprintln!(
        "[tts-download] stream done id={} downloaded={} cancelled={} installed_in_staging={}",
        spec.id, downloaded, cancelled, installed_in_staging
    );
    if cancelled || !installed_in_staging {
        cleanup();
        return Ok(false);
    }

    let model_digest = format!("{:x}", hasher.finalize());
    if let Err(err) = verify_sha256_digest(&model_digest, spec.model_sha256, spec.model_file) {
        cleanup();
        return Err(err);
    }

    if final_dir.exists() {
        let _ = fs::rename(&final_dir, &old_dir);
    }
    if let Err(e) = fs::rename(&staging_dir, &final_dir) {
        if old_dir.exists() {
            let _ = fs::rename(&old_dir, &final_dir);
        }
        cleanup();
        return Err(format!("Failed finalizing TTS model directory: {e}"));
    }
    let _ = fs::remove_dir_all(&old_dir);

    Ok(true)
}

#[tauri::command]
pub fn tts_cancel_model_download(state: State<'_, TtsState>, id: String) -> Result<(), String> {
    if find_model_spec(&id).is_none() {
        return Err(format!("Unknown TTS model id: {id}"));
    }
    state.downloads.cancel(id.trim());
    Ok(())
}

#[tauri::command]
pub fn tts_delete_model(
    app: AppHandle,
    state: State<'_, TtsState>,
    id: String,
) -> Result<(), String> {
    let spec = find_model_spec(&id).ok_or_else(|| format!("Unknown TTS model id: {id}"))?;
    let _delete_guard = state.downloads.try_begin_delete()?;
    state.evict_model_sync(spec.id);

    let root = tts_models_root(&app)?;
    let dir = model_dir_for_spec(&root, spec);
    if dir.exists() {
        fs::remove_dir_all(&dir)
            .map_err(|e| format!("Failed to delete TTS model directory: {e}"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn model_catalog_has_exact_four_voices_in_order() {
        assert_eq!(TTS_MODEL_SPECS.len(), 4);
        assert_eq!(TTS_MODEL_SPECS[0].id, "es-male");
        assert_eq!(TTS_MODEL_SPECS[0].name, "Español masculino");
        assert_eq!(TTS_MODEL_SPECS[0].language, "es-ES");

        assert_eq!(TTS_MODEL_SPECS[1].id, "es-female");
        assert_eq!(TTS_MODEL_SPECS[1].name, "Español femenino");
        assert_eq!(TTS_MODEL_SPECS[1].language, "es-419");

        assert_eq!(TTS_MODEL_SPECS[2].id, "en-male");
        assert_eq!(TTS_MODEL_SPECS[2].name, "Inglés masculino");
        assert_eq!(TTS_MODEL_SPECS[2].language, "en-US");

        assert_eq!(TTS_MODEL_SPECS[3].id, "en-female");
        assert_eq!(TTS_MODEL_SPECS[3].name, "Inglés femenino");
        assert_eq!(TTS_MODEL_SPECS[3].language, "en-US");
    }

    #[test]
    fn is_model_installed_requires_both_onnx_and_config() {
        let dir = tempdir().unwrap();
        let spec = &TTS_MODEL_SPECS[0];
        assert!(!is_model_installed(dir.path(), spec));

        fs::write(dir.path().join(spec.model_file), b"onnx").unwrap();
        assert!(!is_model_installed(dir.path(), spec));

        fs::write(dir.path().join(spec.config_file), b"{}").unwrap();
        assert!(is_model_installed(dir.path(), spec));
    }

    #[test]
    fn sweep_orphan_temp_entries_cleans_staging_and_preserves_installed() {
        let dir = tempdir().unwrap();
        let installed = dir.path().join("es-male");
        let staging = dir.path().join(".staging-es-male-123");
        let tmp = dir.path().join(".tmp-es-male-123");

        fs::create_dir_all(&installed).unwrap();
        fs::create_dir_all(&staging).unwrap();
        fs::write(&tmp, b"partial").unwrap();

        sweep_orphan_temp_entries(dir.path());

        assert!(installed.exists());
        assert!(!staging.exists());
        assert!(!tmp.exists());
    }

    #[test]
    fn model_specs_have_valid_sha256_and_verification_rejects_mismatch() {
        let is_hex64 = |s: &str| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase());
        for spec in &TTS_MODEL_SPECS {
            assert!(is_hex64(spec.model_sha256), "invalid model sha256 for {}", spec.id);
            assert!(is_hex64(spec.config_sha256), "invalid config sha256 for {}", spec.id);
        }
        assert!(verify_sha256_digest("abc", "abc", "test.onnx").is_ok());
        assert!(verify_sha256_digest("abc", "def", "test.onnx").is_err());
    }
}
