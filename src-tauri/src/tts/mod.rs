pub mod models;

use piper_rs::Piper;
use rodio::{buffer::SamplesBuffer, OutputStream, Sink};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::Mutex;
use std::thread::{self, JoinHandle};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};

use models::{
    find_model_spec, is_model_installed, model_dir_for_spec, tts_models_root, TtsDownloadRegistry,
    TTS_MODEL_SPECS,
};

const TTS_STATE_EVENT: &str = "lyra://tts-state";
const PIPER_ESPEAKNG_DATA_ENV: &str = "PIPER_ESPEAKNG_DATA_DIRECTORY";
const ESPEAKNG_DATA_DIR_NAME: &str = "espeak-ng-data";
const PLAYBACK_POLL_INTERVAL: Duration = Duration::from_millis(80);
const PIPER_NOISE_SCALE: f32 = 0.667;
const PIPER_NOISE_W: f32 = 0.85;
const MAX_PAUSE_MS: u32 = 5_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TtsPlaybackStatus {
    Idle,
    Speaking,
    Paused,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TtsStatePayload {
    pub status: TtsPlaybackStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TtsVoiceInfo {
    pub id: String,
    pub name: String,
    pub language: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gender: Option<String>,
}

struct SpeakRequest {
    text: String,
    lang: String,
    voice_id: Option<String>,
    rate: f32,
    pause_after_ms: u32,
}

enum WorkerCommand {
    Speak {
        app: AppHandle,
        req: SpeakRequest,
        reply: mpsc::SyncSender<Result<(), String>>,
    },
    Pause {
        app: AppHandle,
        reply: mpsc::SyncSender<Result<(), String>>,
    },
    Resume {
        app: AppHandle,
        reply: mpsc::SyncSender<Result<(), String>>,
    },
    Stop {
        app: Option<AppHandle>,
        reply: mpsc::SyncSender<Result<(), String>>,
    },
    EvictModel {
        id: String,
        reply: mpsc::SyncSender<()>,
    },
    Shutdown,
}

struct WorkerRuntime {
    tx: Sender<WorkerCommand>,
    handle: Option<JoinHandle<()>>,
}

pub struct TtsState {
    runtime: Mutex<Option<WorkerRuntime>>,
    pub downloads: TtsDownloadRegistry,
}

impl Default for TtsState {
    fn default() -> Self {
        Self::new()
    }
}

impl TtsState {
    pub fn new() -> Self {
        Self {
            runtime: Mutex::new(Some(spawn_worker())),
            downloads: TtsDownloadRegistry::default(),
        }
    }

    pub fn stop_sync(&self) {
        let tx = {
            let guard = self.runtime.lock().unwrap_or_else(|p| p.into_inner());
            guard.as_ref().map(|rt| rt.tx.clone())
        };
        if let Some(tx) = tx {
            let (reply_tx, reply_rx) = mpsc::sync_channel(1);
            if tx
                .send(WorkerCommand::Stop {
                    app: None,
                    reply: reply_tx,
                })
                .is_ok()
            {
                let _ = reply_rx.recv_timeout(Duration::from_millis(800));
            }
        }
    }

    pub fn evict_model_sync(&self, id: &str) {
        let tx = {
            let guard = self.runtime.lock().unwrap_or_else(|p| p.into_inner());
            guard.as_ref().map(|rt| rt.tx.clone())
        };
        if let Some(tx) = tx {
            let (reply_tx, reply_rx) = mpsc::sync_channel(1);
            if tx
                .send(WorkerCommand::EvictModel {
                    id: id.to_string(),
                    reply: reply_tx,
                })
                .is_ok()
            {
                let _ = reply_rx.recv_timeout(Duration::from_millis(800));
            }
        }
    }
}

impl Drop for TtsState {
    fn drop(&mut self) {
        let runtime = {
            let mut guard = self.runtime.lock().unwrap_or_else(|p| p.into_inner());
            guard.take()
        };
        if let Some(mut rt) = runtime {
            let _ = rt.tx.send(WorkerCommand::Shutdown);
            if let Some(handle) = rt.handle.take() {
                let _ = handle.join();
            }
        }
    }
}

pub fn init_tts_state() -> TtsState {
    TtsState::new()
}

pub fn resolve_target_model_id(lang: &str, voice_id: Option<&str>) -> &'static str {
    if let Some(req_id) = voice_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(spec) = find_model_spec(req_id) {
            return spec.id;
        }
    }
    if lang.trim().to_lowercase().starts_with("en") {
        "en-male"
    } else {
        "es-male"
    }
}

pub fn clamp_tts_rate(rate: f32) -> f32 {
    if !rate.is_finite() || rate <= 0.0 {
        1.0
    } else {
        rate.clamp(0.5, 2.0)
    }
}

pub fn compute_silence_sample_count(
    sample_rate: u32,
    channels: u16,
    pause_after_ms: u32,
    rate: f32,
) -> usize {
    if sample_rate == 0 || channels == 0 || pause_after_ms == 0 {
        return 0;
    }
    let speed = clamp_tts_rate(rate) as f64;
    let clamped_ms = pause_after_ms.min(MAX_PAUSE_MS) as f64;
    let effective_ms = clamped_ms / speed;
    let frames = ((sample_rate as f64) * (effective_ms / 1000.0)).round() as usize;
    frames.saturating_mul(channels as usize)
}

fn has_valid_espeak_data(parent_dir: &Path) -> bool {
    parent_dir
        .join(ESPEAKNG_DATA_DIR_NAME)
        .join("phontab")
        .is_file()
}

pub fn find_espeak_data_parent(candidates: &[PathBuf]) -> Option<PathBuf> {
    candidates
        .iter()
        .find(|dir| has_valid_espeak_data(dir))
        .cloned()
}

fn ensure_espeak_data_env(app: &AppHandle) -> Result<(), String> {
    if let Ok(existing) = std::env::var(PIPER_ESPEAKNG_DATA_ENV) {
        if has_valid_espeak_data(Path::new(&existing)) {
            return Ok(());
        }
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(res_dir) = app.path().resource_dir() {
        candidates.push(res_dir.clone());
        candidates.push(res_dir.join("resources"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            candidates.push(exe_dir.to_path_buf());
            candidates.push(exe_dir.join("../lib/Lyra"));
            candidates.push(exe_dir.join("../lib"));
        }
    }
    #[cfg(debug_assertions)]
    {
        candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("native"));
    }

    if let Some(parent) = find_espeak_data_parent(&candidates) {
        std::env::set_var(PIPER_ESPEAKNG_DATA_ENV, &parent);
        return Ok(());
    }

    Err("espeak-ng-data directory not found in app resources".to_string())
}

fn emit_status(app: Option<&AppHandle>, status: TtsPlaybackStatus) {
    if let Some(handle) = app {
        let _ = handle.emit(TTS_STATE_EVENT, TtsStatePayload { status });
    }
}

fn spawn_worker() -> WorkerRuntime {
    let (tx, rx) = mpsc::channel::<WorkerCommand>();

    let handle = thread::Builder::new()
        .name("lyra-tts-worker".to_string())
        .spawn(move || {
            let mut status = TtsPlaybackStatus::Idle;
            let mut active_app: Option<AppHandle> = None;
            let mut loaded_model_id: Option<String> = None;
            let mut loaded_piper: Option<Piper> = None;
            let mut audio_out: Option<(OutputStream, Sink)> = None;

            loop {
                let cmd = if status == TtsPlaybackStatus::Speaking {
                    match rx.recv_timeout(PLAYBACK_POLL_INTERVAL) {
                        Ok(cmd) => Some(cmd),
                        Err(RecvTimeoutError::Timeout) => {
                            let finished = audio_out
                                .as_ref()
                                .map(|(_, sink)| sink.empty())
                                .unwrap_or(true);
                            if finished {
                                audio_out = None;
                                status = TtsPlaybackStatus::Idle;
                                emit_status(active_app.as_ref(), TtsPlaybackStatus::Idle);
                            }
                            None
                        }
                        Err(RecvTimeoutError::Disconnected) => break,
                    }
                } else {
                    match rx.recv() {
                        Ok(cmd) => Some(cmd),
                        Err(_) => break,
                    }
                };

                let Some(cmd) = cmd else {
                    continue;
                };

                match cmd {
                    WorkerCommand::Speak { app, req, reply } => {
                        active_app = Some(app.clone());
                        if let Some((_, sink)) = audio_out.take() {
                            sink.stop();
                        }

                        if req.text.trim().is_empty() {
                            status = TtsPlaybackStatus::Idle;
                            emit_status(Some(&app), TtsPlaybackStatus::Idle);
                            let _ = reply.send(Ok(()));
                            continue;
                        }

                        let target_id = resolve_target_model_id(&req.lang, req.voice_id.as_deref());
                        let Some(spec) = find_model_spec(target_id) else {
                            status = TtsPlaybackStatus::Idle;
                            let _ = reply.send(Err("model_not_installed".to_string()));
                            continue;
                        };

                        let model_dir = match tts_models_root(&app) {
                            Ok(root) => model_dir_for_spec(&root, spec),
                            Err(e) => {
                                status = TtsPlaybackStatus::Idle;
                                let _ = reply.send(Err(e));
                                continue;
                            }
                        };

                        if !is_model_installed(&model_dir, spec) {
                            status = TtsPlaybackStatus::Idle;
                            emit_status(Some(&app), TtsPlaybackStatus::Idle);
                            let _ = reply.send(Err("model_not_installed".to_string()));
                            continue;
                        }

                        if loaded_model_id.as_deref() != Some(spec.id) || loaded_piper.is_none() {
                            drop(loaded_piper.take());

                            if let Err(e) = ensure_espeak_data_env(&app) {
                                status = TtsPlaybackStatus::Idle;
                                emit_status(Some(&app), TtsPlaybackStatus::Idle);
                                let _ = reply.send(Err(e));
                                continue;
                            }

                            match Piper::new(
                                &model_dir.join(spec.model_file),
                                &model_dir.join(spec.config_file),
                            ) {
                                Ok(piper) => {
                                    loaded_piper = Some(piper);
                                    loaded_model_id = Some(spec.id.to_string());
                                }
                                Err(e) => {
                                    status = TtsPlaybackStatus::Idle;
                                    emit_status(Some(&app), TtsPlaybackStatus::Idle);
                                    let _ = reply.send(Err(format!("Failed to load Piper voice: {e}")));
                                    continue;
                                }
                            }
                        }

                        let Some(piper) = loaded_piper.as_mut() else {
                            status = TtsPlaybackStatus::Idle;
                            let _ = reply.send(Err("Failed to initialize TTS voice".to_string()));
                            continue;
                        };

                        let speed = clamp_tts_rate(req.rate);
                        let length_scale = 1.0 / speed;
                        let (samples, sample_rate) = match piper.create(
                            &req.text,
                            false,
                            spec.speaker_id,
                            Some(length_scale),
                            Some(PIPER_NOISE_SCALE),
                            Some(PIPER_NOISE_W),
                        ) {
                            Ok(res) => res,
                            Err(e) => {
                                status = TtsPlaybackStatus::Idle;
                                emit_status(Some(&app), TtsPlaybackStatus::Idle);
                                let _ = reply.send(Err(format!("TTS synthesis failed: {e}")));
                                continue;
                            }
                        };

                        if samples.is_empty() {
                            status = TtsPlaybackStatus::Idle;
                            emit_status(Some(&app), TtsPlaybackStatus::Idle);
                            let _ = reply.send(Ok(()));
                            continue;
                        }

                        let (stream, stream_handle) = match OutputStream::try_default() {
                            Ok(pair) => pair,
                            Err(e) => {
                                status = TtsPlaybackStatus::Idle;
                                emit_status(Some(&app), TtsPlaybackStatus::Idle);
                                let _ = reply.send(Err(format!("Audio output error: {e}")));
                                continue;
                            }
                        };

                        let sink = match Sink::try_new(&stream_handle) {
                            Ok(s) => s,
                            Err(e) => {
                                status = TtsPlaybackStatus::Idle;
                                emit_status(Some(&app), TtsPlaybackStatus::Idle);
                                let _ = reply.send(Err(format!("Audio sink error: {e}")));
                                continue;
                            }
                        };

                        sink.append(SamplesBuffer::new(1, sample_rate, samples));
                        let silence_count =
                            compute_silence_sample_count(sample_rate, 1, req.pause_after_ms, speed);
                        if silence_count > 0 {
                            sink.append(SamplesBuffer::new(
                                1,
                                sample_rate,
                                vec![0.0f32; silence_count],
                            ));
                        }
                        sink.play();
                        audio_out = Some((stream, sink));
                        status = TtsPlaybackStatus::Speaking;
                        emit_status(Some(&app), TtsPlaybackStatus::Speaking);
                        let _ = reply.send(Ok(()));
                    }
                    WorkerCommand::Pause { app, reply } => {
                        active_app = Some(app.clone());
                        if status == TtsPlaybackStatus::Speaking {
                            if let Some((_, ref sink)) = audio_out {
                                sink.pause();
                            }
                            status = TtsPlaybackStatus::Paused;
                            emit_status(Some(&app), TtsPlaybackStatus::Paused);
                        }
                        let _ = reply.send(Ok(()));
                    }
                    WorkerCommand::Resume { app, reply } => {
                        active_app = Some(app.clone());
                        if status == TtsPlaybackStatus::Paused {
                            if let Some((_, ref sink)) = audio_out {
                                sink.play();
                                status = TtsPlaybackStatus::Speaking;
                                emit_status(Some(&app), TtsPlaybackStatus::Speaking);
                            } else {
                                status = TtsPlaybackStatus::Idle;
                                emit_status(Some(&app), TtsPlaybackStatus::Idle);
                            }
                        }
                        let _ = reply.send(Ok(()));
                    }
                    WorkerCommand::Stop { app, reply } => {
                        if let Some(ref handle) = app {
                            active_app = Some(handle.clone());
                        }
                        if let Some((_, sink)) = audio_out.take() {
                            sink.stop();
                        }
                        if status != TtsPlaybackStatus::Idle {
                            status = TtsPlaybackStatus::Idle;
                            emit_status(
                                app.as_ref().or(active_app.as_ref()),
                                TtsPlaybackStatus::Idle,
                            );
                        }
                        let _ = reply.send(Ok(()));
                    }
                    WorkerCommand::EvictModel { id, reply } => {
                        if loaded_model_id.as_deref() == Some(id.as_str()) {
                            if let Some((_, sink)) = audio_out.take() {
                                sink.stop();
                            }
                            if status != TtsPlaybackStatus::Idle {
                                status = TtsPlaybackStatus::Idle;
                                emit_status(active_app.as_ref(), TtsPlaybackStatus::Idle);
                            }
                            drop(loaded_piper.take());
                            let _ = loaded_model_id.take();
                        }
                        let _ = reply.send(());
                    }
                    WorkerCommand::Shutdown => {
                        if let Some((_, sink)) = audio_out.take() {
                            sink.stop();
                        }
                        drop(loaded_piper.take());
                        let _ = loaded_model_id.take();
                        break;
                    }
                }
            }
        })
        .ok();

    WorkerRuntime { tx, handle }
}

fn with_worker_tx<F, R>(state: &State<'_, TtsState>, f: F) -> Result<R, String>
where
    F: FnOnce(&Sender<WorkerCommand>) -> Result<R, String>,
{
    let tx = {
        let guard = state.runtime.lock().unwrap_or_else(|p| p.into_inner());
        guard.as_ref().map(|rt| rt.tx.clone())
    };
    let Some(tx) = tx else {
        return Err("TTS worker not available".to_string());
    };
    f(&tx)
}

#[tauri::command]
pub fn tts_is_available() -> bool {
    true
}

#[tauri::command]
pub fn tts_list_voices() -> Vec<TtsVoiceInfo> {
    TTS_MODEL_SPECS
        .iter()
        .map(|spec| TtsVoiceInfo {
            id: spec.id.to_string(),
            name: spec.name.to_string(),
            language: spec.language.to_string(),
            gender: Some(spec.gender.to_string()),
        })
        .collect()
}

#[tauri::command]
pub fn tts_speak(
    app: AppHandle,
    state: State<'_, TtsState>,
    text: String,
    lang: String,
    voice_id: Option<String>,
    rate: f32,
    pause_after_ms: Option<u32>,
) -> Result<(), String> {
    with_worker_tx(&state, |tx| {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        tx.send(WorkerCommand::Speak {
            app,
            req: SpeakRequest {
                text,
                lang,
                voice_id,
                rate,
                pause_after_ms: pause_after_ms.unwrap_or(0),
            },
            reply: reply_tx,
        })
        .map_err(|e| e.to_string())?;
        reply_rx
            .recv_timeout(Duration::from_secs(15))
            .map_err(|e| e.to_string())?
    })
}

#[tauri::command]
pub fn tts_pause(app: AppHandle, state: State<'_, TtsState>) -> Result<(), String> {
    with_worker_tx(&state, |tx| {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        tx.send(WorkerCommand::Pause {
            app,
            reply: reply_tx,
        })
        .map_err(|e| e.to_string())?;
        reply_rx
            .recv_timeout(Duration::from_secs(2))
            .map_err(|e| e.to_string())?
    })
}

#[tauri::command]
pub fn tts_resume(app: AppHandle, state: State<'_, TtsState>) -> Result<(), String> {
    with_worker_tx(&state, |tx| {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        tx.send(WorkerCommand::Resume {
            app,
            reply: reply_tx,
        })
        .map_err(|e| e.to_string())?;
        reply_rx
            .recv_timeout(Duration::from_secs(2))
            .map_err(|e| e.to_string())?
    })
}

#[tauri::command]
pub fn tts_stop(app: AppHandle, state: State<'_, TtsState>) -> Result<(), String> {
    with_worker_tx(&state, |tx| {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        tx.send(WorkerCommand::Stop {
            app: Some(app),
            reply: reply_tx,
        })
        .map_err(|e| e.to_string())?;
        reply_rx
            .recv_timeout(Duration::from_secs(2))
            .map_err(|e| e.to_string())?
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_target_model_id_uses_explicit_or_app_language_default() {
        assert_eq!(resolve_target_model_id("es", Some("es-female")), "es-female");
        assert_eq!(resolve_target_model_id("es", Some("en-female")), "en-female");
        assert_eq!(resolve_target_model_id("es", None), "es-male");
        assert_eq!(resolve_target_model_id("en", None), "en-male");
        assert_eq!(resolve_target_model_id("es", Some("unknown")), "es-male");
    }

    #[test]
    fn clamp_tts_rate_handles_extremes() {
        assert!((clamp_tts_rate(1.0) - 1.0).abs() < 1e-6);
        assert!((clamp_tts_rate(0.8) - 0.8).abs() < 1e-6);
        assert!((clamp_tts_rate(1.75) - 1.75).abs() < 1e-6);
        assert!((clamp_tts_rate(f32::NAN) - 1.0).abs() < 1e-6);
        assert!((clamp_tts_rate(-1.0) - 1.0).abs() < 1e-6);
        assert!((clamp_tts_rate(5.0) - 2.0).abs() < 1e-6);
        assert!((clamp_tts_rate(0.1) - 0.5).abs() < 1e-6);
    }

    #[test]
    fn tts_list_voices_returns_four_voices_in_order() {
        let voices = tts_list_voices();
        assert_eq!(voices.len(), 4);
        assert_eq!(voices[0].id, "es-male");
        assert_eq!(voices[1].id, "es-female");
        assert_eq!(voices[2].id, "en-male");
        assert_eq!(voices[3].id, "en-female");
    }

    #[test]
    fn tts_state_degrades_safely_without_panicking() {
        let state = init_tts_state();
        state.stop_sync();
        state.evict_model_sync("es-male");
        drop(state);
    }

    #[test]
    fn compute_silence_sample_count_scales_with_sample_rate_and_rate() {
        assert_eq!(compute_silence_sample_count(22050, 1, 0, 1.0), 0);
        assert_eq!(compute_silence_sample_count(0, 1, 380, 1.0), 0);
        assert_eq!(compute_silence_sample_count(22050, 0, 380, 1.0), 0);

        // 380 ms a 22050 Hz, 1 canal, velocidad 1.0 => ~8379 muestras
        assert_eq!(compute_silence_sample_count(22050, 1, 380, 1.0), 8379);
        // 650 ms a 22050 Hz, 1 canal, velocidad 1.5 => 650/1.5 ms * 22.05 ≈ 9555 muestras
        assert_eq!(compute_silence_sample_count(22050, 1, 650, 1.5), 9555);
        // 180 ms a 16000 Hz, 2 canales, velocidad 0.8 => (180/0.8 ms * 16) * 2 = 3600 * 2 = 7200
        assert_eq!(compute_silence_sample_count(16000, 2, 180, 0.8), 7200);
    }

    #[test]
    fn find_espeak_data_parent_selects_dir_with_phontab() {
        let dir = tempfile::tempdir().unwrap();
        let empty = dir.path().join("empty");
        let partial = dir.path().join("partial");
        let valid = dir.path().join("valid");
        std::fs::create_dir_all(&empty).unwrap();
        std::fs::create_dir_all(partial.join(ESPEAKNG_DATA_DIR_NAME)).unwrap();
        std::fs::create_dir_all(valid.join(ESPEAKNG_DATA_DIR_NAME)).unwrap();
        std::fs::write(valid.join(ESPEAKNG_DATA_DIR_NAME).join("phontab"), b"ok").unwrap();

        let found = find_espeak_data_parent(&[empty, partial, valid.clone()]);
        assert_eq!(found, Some(valid));
    }
}
