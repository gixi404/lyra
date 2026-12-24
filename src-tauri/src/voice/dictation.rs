//! Captura de audio desde micrófono (`cpal`) y transcripción streaming offline (`Vosk`).
//!
//! El stream de audio, el remuestreador a 16 kHz mono PCM16 y el motor [`SpeechEngine`]
//! viven en un hilo dedicado para evitar problemas de `Send` con `cpal::Stream` en
//! distintos backends del SO y garantizar la liberación inmediata del micrófono y
//! la memoria al detener la sesión.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{Sample, SampleFormat, StreamConfig};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use vosk::{DecodingState, LogLevel, Model, Recognizer};

use super::models::{is_model_installed, model_dir, VoiceLang};
use super::{Recognition, SpeechEngine, VoiceState};

pub const TARGET_SAMPLE_RATE: u32 = 16_000;
pub const VOICE_PARTIAL_EVENT: &str = "lyra://voice-partial";
pub const VOICE_FINAL_EVENT: &str = "lyra://voice-final";
pub const VOICE_STATE_EVENT: &str = "lyra://voice-state";

const AUDIO_CHANNEL_CAPACITY: usize = 64;
const START_READY_TIMEOUT: Duration = Duration::from_secs(10);

/// Payload emitido en `lyra://voice-partial` y `lyra://voice-final`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTranscriptEvent {
    pub lang: String,
    pub text: String,
}

/// Payload emitido en `lyra://voice-state`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VoiceStateEvent {
    pub state: String,
    pub lang: Option<String>,
    pub code: Option<String>,
}

impl VoiceStateEvent {
    pub fn idle() -> Self {
        Self {
            state: "idle".to_string(),
            lang: None,
            code: None,
        }
    }

    pub fn listening(lang: VoiceLang) -> Self {
        Self {
            state: "listening".to_string(),
            lang: Some(lang.as_str().to_string()),
            code: None,
        }
    }

    pub fn error(lang: Option<VoiceLang>, code: &str) -> Self {
        Self {
            state: "error".to_string(),
            lang: lang.map(|l| l.as_str().to_string()),
            code: Some(code.to_string()),
        }
    }
}

/// Error tipado de dictado con código estable para i18n en el frontend.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DictationError {
    pub code: &'static str,
    pub message: String,
}

impl DictationError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

/// Motor Vosk detrás del trait [`SpeechEngine`].
pub struct VoskEngine {
    // El orden importa: `recognizer` toma referencia lógica al `Model` en C,
    // por lo que debe declararse antes que `model` para liberarse primero.
    recognizer: Recognizer,
    _model: Model,
}

impl VoskEngine {
    pub fn load(model_path: &Path) -> Result<Self, DictationError> {
        vosk::set_log_level(LogLevel::Error);
        let path_str = model_path.to_str().ok_or_else(|| {
            DictationError::new("model_load_error", "Ruta de modelo no válida en UTF-8")
        })?;
        let model = Model::new(path_str).ok_or_else(|| {
            DictationError::new(
                "model_load_error",
                format!("No se pudo cargar el modelo Vosk en {}", model_path.display()),
            )
        })?;
        let recognizer = Recognizer::new(&model, TARGET_SAMPLE_RATE as f32).ok_or_else(|| {
            DictationError::new(
                "model_load_error",
                "No se pudo inicializar el reconocedor Vosk a 16 kHz",
            )
        })?;
        Ok(Self {
            recognizer,
            _model: model,
        })
    }
}

impl SpeechEngine for VoskEngine {
    fn accept_audio(&mut self, samples: &[i16]) -> Result<Recognition, String> {
        match self.recognizer.accept_waveform(samples) {
            Ok(DecodingState::Running) => {
                let partial = self.recognizer.partial_result().partial.trim().to_string();
                Ok(Recognition::Partial(partial))
            }
            Ok(DecodingState::Finalized) => {
                let text = self
                    .recognizer
                    .result()
                    .single()
                    .map(|r| r.text.trim().to_string())
                    .unwrap_or_default();
                Ok(Recognition::Final(text))
            }
            Ok(DecodingState::Failed) | Err(_) => {
                Err("Error interno de decodificación Vosk".to_string())
            }
        }
    }

    fn finish(&mut self) -> String {
        self.recognizer
            .final_result()
            .single()
            .map(|r| r.text.trim().to_string())
            .unwrap_or_default()
    }
}

/// Remuestreador lineal continuo de audio multicanal a 16 kHz mono PCM16.
#[derive(Debug, Clone)]
pub struct AudioResampler {
    source_rate: u32,
    target_rate: u32,
    step: f64,
    phase: f64,
    prev_sample: f32,
    has_prev: bool,
}

impl AudioResampler {
    pub fn new(source_rate: u32, target_rate: u32) -> Self {
        let safe_source = source_rate.max(1);
        let safe_target = target_rate.max(1);
        Self {
            source_rate: safe_source,
            target_rate: safe_target,
            step: safe_source as f64 / safe_target as f64,
            phase: 0.0,
            prev_sample: 0.0,
            has_prev: false,
        }
    }

    /// Convierte muestras `f32` intercaladas (`channels` canales) a mono 16 kHz PCM16.
    pub fn process_f32(&mut self, interleaved: &[f32], channels: usize, out: &mut Vec<i16>) {
        out.clear();
        let ch = channels.max(1);
        let frame_count = interleaved.len() / ch;
        if frame_count == 0 {
            return;
        }

        if self.source_rate == self.target_rate {
            out.reserve(frame_count);
            for frame in interleaved.chunks_exact(ch) {
                let mono = average_frame(frame);
                out.push(f32_to_i16(mono));
            }
            self.prev_sample = average_frame(&interleaved[(frame_count - 1) * ch..frame_count * ch]);
            self.has_prev = true;
            return;
        }

        let estimated = ((frame_count as f64) / self.step).ceil() as usize + 2;
        out.reserve(estimated);

        let mut pos = self.phase;
        let len_f = frame_count as f64;

        // Si la fase cayó entre la última muestra del bloque anterior y la primera del actual.
        while pos < 0.0 && self.has_prev {
            let frac = (pos + 1.0).clamp(0.0, 1.0) as f32;
            let first = average_frame(&interleaved[..ch]);
            let sample = self.prev_sample + (first - self.prev_sample) * frac;
            out.push(f32_to_i16(sample));
            pos += self.step;
        }

        while pos < (frame_count - 1) as f64 {
            let idx = pos.floor() as usize;
            let frac = (pos - idx as f64) as f32;
            let s0 = average_frame(&interleaved[idx * ch..(idx + 1) * ch]);
            let s1 = average_frame(&interleaved[(idx + 1) * ch..(idx + 2) * ch]);
            let sample = s0 + (s1 - s0) * frac;
            out.push(f32_to_i16(sample));
            pos += self.step;
        }

        // Guardamos la última muestra y la fase relativa al inicio del siguiente bloque.
        self.prev_sample = average_frame(&interleaved[(frame_count - 1) * ch..frame_count * ch]);
        self.has_prev = true;
        self.phase = pos - len_f;
    }

    pub fn process_i16(&mut self, interleaved: &[i16], channels: usize, out: &mut Vec<i16>) {
        let mut scratch = Vec::with_capacity(interleaved.len());
        for &s in interleaved {
            scratch.push(s.to_sample::<f32>());
        }
        self.process_f32(&scratch, channels, out);
    }

    pub fn process_u16(&mut self, interleaved: &[u16], channels: usize, out: &mut Vec<i16>) {
        let mut scratch = Vec::with_capacity(interleaved.len());
        for &s in interleaved {
            scratch.push(s.to_sample::<f32>());
        }
        self.process_f32(&scratch, channels, out);
    }
}

#[inline]
fn average_frame(frame: &[f32]) -> f32 {
    if frame.len() == 1 {
        return frame[0];
    }
    let sum: f32 = frame.iter().copied().sum();
    sum / frame.len() as f32
}

#[inline]
fn f32_to_i16(sample: f32) -> i16 {
    let clamped = sample.clamp(-1.0, 1.0);
    if clamped >= 1.0 {
        i16::MAX
    } else if clamped <= -1.0 {
        i16::MIN
    } else {
        (clamped * i16::MAX as f32).round() as i16
    }
}

/// Tiempo máximo que `stop()` espera a que el worker libere el stream `cpal` y Vosk.
/// Si el driver de audio se cuelga (p. ej. WASAPI), el hilo llamante (evento de ventana) no se bloquea:
/// el worker queda desacoplado con `stop_flag` activo y libera sus recursos cuando el driver responda.
pub const STOP_JOIN_TIMEOUT: Duration = Duration::from_secs(2);

/// Espera a `handle` hasta `timeout`. Devuelve `true` si el hilo terminó a tiempo.
/// Si vence, el `join` continúa en un hilo auxiliar para no filtrar el `JoinHandle`.
fn join_with_timeout(handle: JoinHandle<()>, timeout: Duration) -> bool {
    let (done_tx, done_rx) = mpsc::sync_channel::<()>(1);
    let spawned = thread::Builder::new()
        .name("lyra-voice-join".to_string())
        .spawn(move || {
            let _ = handle.join();
            let _ = done_tx.send(());
        });
    match spawned {
        Ok(_) => done_rx.recv_timeout(timeout).is_ok(),
        Err(_) => false,
    }
}

/// Sesión activa de dictado.
struct ActiveSession {
    lang: VoiceLang,
    stop_flag: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

/// Gestor de sesiones de dictado (máximo una sesión activa a la vez).
#[derive(Default)]
pub struct DictationManager {
    active: Mutex<Option<ActiveSession>>,
}

/// Sink de eventos desacoplado de Tauri para facilitar pruebas unitarias.
pub trait DictationEventSink: Send + 'static {
    fn emit_partial(&self, lang: VoiceLang, text: &str);
    fn emit_final(&self, lang: VoiceLang, text: &str);
    fn emit_state(&self, event: VoiceStateEvent);
}

struct TauriEventSink {
    app: AppHandle,
}

impl DictationEventSink for TauriEventSink {
    fn emit_partial(&self, lang: VoiceLang, text: &str) {
        let _ = self.app.emit(
            VOICE_PARTIAL_EVENT,
            VoiceTranscriptEvent {
                lang: lang.as_str().to_string(),
                text: text.to_string(),
            },
        );
    }

    fn emit_final(&self, lang: VoiceLang, text: &str) {
        let _ = self.app.emit(
            VOICE_FINAL_EVENT,
            VoiceTranscriptEvent {
                lang: lang.as_str().to_string(),
                text: text.to_string(),
            },
        );
    }

    fn emit_state(&self, event: VoiceStateEvent) {
        let _ = self.app.emit(VOICE_STATE_EVENT, event);
    }
}

impl DictationManager {
    #[cfg(test)]
    pub fn active_lang(&self) -> Option<VoiceLang> {
        self.active
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(|s| s.lang))
    }

    /// Detiene la sesión activa si existe.
    pub fn stop(&self) -> Result<(), String> {
        self.stop_internal(None, STOP_JOIN_TIMEOUT)
    }

    /// Detiene la sesión activa solo si está usando `lang`.
    pub fn stop_if_lang(&self, lang: VoiceLang) -> Result<(), String> {
        self.stop_internal(Some(lang), STOP_JOIN_TIMEOUT)
    }

    fn stop_internal(&self, filter_lang: Option<VoiceLang>, join_timeout: Duration) -> Result<(), String> {
        let session = {
            let mut guard = self
                .active
                .lock()
                .map_err(|_| "Error al bloquear el gestor de dictado".to_string())?;
            match (&*guard, filter_lang) {
                (None, _) => None,
                (Some(s), Some(target)) if s.lang != target => None,
                (Some(_), _) => guard.take(),
            }
        };

        if let Some(mut s) = session {
            s.stop_flag.store(true, Ordering::SeqCst);
            if let Some(handle) = s.worker.take() {
                if !join_with_timeout(handle, join_timeout) {
                    log::warn!("[Voice] El worker de dictado no respondió en {join_timeout:?}; se libera en segundo plano.");
                }
            }
        }
        Ok(())
    }

    /// Inicia una sesión de dictado para `lang` usando `cpal` + `VoskEngine`.
    pub fn start_vosk(
        &self,
        app_data_dir: &Path,
        lang: VoiceLang,
        sink: impl DictationEventSink,
    ) -> Result<(), DictationError> {
        self.stop()
            .map_err(|e| DictationError::new("audio_stream_error", e))?;

        let m_dir = model_dir(app_data_dir, lang);
        if !is_model_installed(&m_dir) {
            let err = DictationError::new(
                "model_not_installed",
                format!("El modelo de voz para '{}' no está instalado", lang.as_str()),
            );
            sink.emit_state(VoiceStateEvent::error(Some(lang), err.code));
            return Err(err);
        }

        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_worker = Arc::clone(&stop_flag);
        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<(), DictationError>>(1);
        let model_path: PathBuf = m_dir;

        let handle = thread::Builder::new()
            .name(format!("lyra-voice-{}", lang.as_str()))
            .spawn(move || {
                run_vosk_session(lang, model_path, stop_worker, ready_tx, sink);
            })
            .map_err(|e| {
                DictationError::new(
                    "audio_stream_error",
                    format!("No se pudo crear el hilo de dictado: {e}"),
                )
            })?;

        let stop_flag_timeout = Arc::clone(&stop_flag);
        match ready_rx.recv_timeout(START_READY_TIMEOUT) {
            Ok(Ok(())) => {
                if let Ok(mut guard) = self.active.lock() {
                    *guard = Some(ActiveSession {
                        lang,
                        stop_flag,
                        worker: Some(handle),
                    });
                } else {
                    stop_flag.store(true, Ordering::SeqCst);
                    let _ = handle.join();
                    return Err(DictationError::new(
                        "audio_stream_error",
                        "No se pudo registrar la sesión de dictado",
                    ));
                }
                Ok(())
            }
            Ok(Err(err)) => {
                let _ = handle.join();
                Err(err)
            }
            Err(RecvTimeoutError::Timeout) => {
                stop_flag_timeout.store(true, Ordering::SeqCst);
                log::warn!("[Voice] El subsistema de audio no respondió en {START_READY_TIMEOUT:?} al iniciar el dictado.");
                Err(DictationError::new(
                    "audio_stream_error",
                    "El subsistema de audio no respondió a tiempo al iniciar el dictado",
                ))
            }
            Err(RecvTimeoutError::Disconnected) => {
                let _ = handle.join();
                Err(DictationError::new(
                    "audio_stream_error",
                    "El hilo de dictado finalizó inesperadamente al iniciar",
                ))
            }
        }
    }
}

fn run_vosk_session(
    lang: VoiceLang,
    model_path: PathBuf,
    stop_flag: Arc<AtomicBool>,
    ready_tx: SyncSender<Result<(), DictationError>>,
    sink: impl DictationEventSink,
) {
    let mut engine = match VoskEngine::load(&model_path) {
        Ok(e) => e,
        Err(err) => {
            sink.emit_state(VoiceStateEvent::error(Some(lang), err.code));
            let _ = ready_tx.send(Err(err));
            return;
        }
    };

    let host = cpal::default_host();
    let Some(device) = host.default_input_device() else {
        let err = DictationError::new(
            "no_microphone",
            "No se detectó ningún micrófono disponible",
        );
        sink.emit_state(VoiceStateEvent::error(Some(lang), err.code));
        let _ = ready_tx.send(Err(err));
        return;
    };

    let supported_config = match device.default_input_config() {
        Ok(cfg) => cfg,
        Err(e) => {
            let err = classify_cpal_config_error(e.to_string());
            sink.emit_state(VoiceStateEvent::error(Some(lang), err.code));
            let _ = ready_tx.send(Err(err));
            return;
        }
    };

    let sample_format = supported_config.sample_format();
    let config: StreamConfig = supported_config.into();
    let source_rate = config.sample_rate.0;
    let channels = config.channels as usize;

    let (audio_tx, audio_rx) = mpsc::sync_channel::<Vec<i16>>(AUDIO_CHANNEL_CAPACITY);
    let stream_error = Arc::new(AtomicBool::new(false));
    let stream_error_cb = Arc::clone(&stream_error);

    let err_fn = move |_err: cpal::StreamError| {
        stream_error_cb.store(true, Ordering::SeqCst);
    };

    let mut resampler = AudioResampler::new(source_rate, TARGET_SAMPLE_RATE);

    let stream_res = match sample_format {
        SampleFormat::F32 => device.build_input_stream(
            &config,
            move |data: &[f32], _| {
                let mut pcm = Vec::new();
                resampler.process_f32(data, channels, &mut pcm);
                if !pcm.is_empty() {
                    let _ = audio_tx.try_send(pcm);
                }
            },
            err_fn,
            None,
        ),
        SampleFormat::I16 => device.build_input_stream(
            &config,
            move |data: &[i16], _| {
                let mut pcm = Vec::new();
                resampler.process_i16(data, channels, &mut pcm);
                if !pcm.is_empty() {
                    let _ = audio_tx.try_send(pcm);
                }
            },
            err_fn,
            None,
        ),
        SampleFormat::U16 => device.build_input_stream(
            &config,
            move |data: &[u16], _| {
                let mut pcm = Vec::new();
                resampler.process_u16(data, channels, &mut pcm);
                if !pcm.is_empty() {
                    let _ = audio_tx.try_send(pcm);
                }
            },
            err_fn,
            None,
        ),
        other => {
            let err = DictationError::new(
                "audio_stream_error",
                format!("Formato de audio no soportado: {other:?}"),
            );
            sink.emit_state(VoiceStateEvent::error(Some(lang), err.code));
            let _ = ready_tx.send(Err(err));
            return;
        }
    };

    let stream = match stream_res {
        Ok(s) => s,
        Err(e) => {
            let err = classify_cpal_config_error(e.to_string());
            sink.emit_state(VoiceStateEvent::error(Some(lang), err.code));
            let _ = ready_tx.send(Err(err));
            return;
        }
    };

    if let Err(e) = stream.play() {
        let err = classify_cpal_config_error(e.to_string());
        sink.emit_state(VoiceStateEvent::error(Some(lang), err.code));
        let _ = ready_tx.send(Err(err));
        return;
    }

    sink.emit_state(VoiceStateEvent::listening(lang));
    let _ = ready_tx.send(Ok(()));

    let mut last_partial = String::new();
    let mut had_error = false;

    loop {
        if stop_flag.load(Ordering::SeqCst) {
            break;
        }
        if stream_error.load(Ordering::SeqCst) {
            had_error = true;
            sink.emit_state(VoiceStateEvent::error(Some(lang), "audio_stream_error"));
            break;
        }

        match audio_rx.recv_timeout(Duration::from_millis(80)) {
            Ok(chunk) => {
                if !feed_engine_chunk(&mut engine, lang, &chunk, &mut last_partial, &sink) {
                    had_error = true;
                    sink.emit_state(VoiceStateEvent::error(Some(lang), "recognition_error"));
                    break;
                }
            }
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }

    // Liberar micrófono inmediatamente antes de drenar el resto de buffers.
    drop(stream);

    if !had_error {
        while let Ok(chunk) = audio_rx.try_recv() {
            if !feed_engine_chunk(&mut engine, lang, &chunk, &mut last_partial, &sink) {
                break;
            }
        }
        let tail = engine.finish();
        if !tail.is_empty() {
            sink.emit_final(lang, &tail);
        }
        sink.emit_state(VoiceStateEvent::idle());
    }

    drop(engine);
}

fn feed_engine_chunk(
    engine: &mut impl SpeechEngine,
    lang: VoiceLang,
    chunk: &[i16],
    last_partial: &mut String,
    sink: &impl DictationEventSink,
) -> bool {
    match engine.accept_audio(chunk) {
        Ok(Recognition::Partial(text)) => {
            if !text.is_empty() && text != *last_partial {
                *last_partial = text.clone();
                sink.emit_partial(lang, &text);
            }
            true
        }
        Ok(Recognition::Final(text)) => {
            last_partial.clear();
            if !text.is_empty() {
                sink.emit_final(lang, &text);
            }
            true
        }
        Err(_) => false,
    }
}

fn classify_cpal_config_error(raw: String) -> DictationError {
    let lower = raw.to_lowercase();
    if lower.contains("permission") || lower.contains("denied") || lower.contains("access") {
        DictationError::new("permission_denied", raw)
    } else if lower.contains("no such device") || lower.contains("not found") {
        DictationError::new("no_microphone", raw)
    } else {
        DictationError::new("audio_stream_error", raw)
    }
}

// ---------------------------------------------------------------------------
// Comandos Tauri
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn start_dictation(
    lang: String,
    app: AppHandle,
    state: State<'_, VoiceState>,
) -> Result<(), String> {
    let parsed = VoiceLang::parse(&lang)?;
    let app_data_dir = state.require_app_data_dir()?;
    state
        .dictation
        .start_vosk(app_data_dir, parsed, TauriEventSink { app })
        .map_err(|e| format!("{}: {}", e.code, e.message))
}

#[tauri::command]
pub fn stop_dictation(state: State<'_, VoiceState>) -> Result<(), String> {
    state.dictation.stop()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::PI;
    use std::fs;
    use tempfile::TempDir;

    #[derive(Clone, Default)]
    struct MockSink {
        events: Arc<Mutex<Vec<String>>>,
    }

    impl MockSink {
        fn snapshot(&self) -> Vec<String> {
            self.events.lock().unwrap().clone()
        }
    }

    impl DictationEventSink for MockSink {
        fn emit_partial(&self, lang: VoiceLang, text: &str) {
            self.events
                .lock()
                .unwrap()
                .push(format!("partial:{}:{text}", lang.as_str()));
        }

        fn emit_final(&self, lang: VoiceLang, text: &str) {
            self.events
                .lock()
                .unwrap()
                .push(format!("final:{}:{text}", lang.as_str()));
        }

        fn emit_state(&self, event: VoiceStateEvent) {
            self.events.lock().unwrap().push(format!(
                "state:{}:{}:{}",
                event.state,
                event.lang.as_deref().unwrap_or("-"),
                event.code.as_deref().unwrap_or("-")
            ));
        }
    }

    struct FakeEngine {
        partials: Vec<&'static str>,
        final_on_finish: &'static str,
        step: usize,
    }

    impl SpeechEngine for FakeEngine {
        fn accept_audio(&mut self, _samples: &[i16]) -> Result<Recognition, String> {
            let idx = self.step;
            self.step += 1;
            if let Some(&p) = self.partials.get(idx) {
                Ok(Recognition::Partial(p.to_string()))
            } else {
                Ok(Recognition::Final("hola mundo".to_string()))
            }
        }

        fn finish(&mut self) -> String {
            self.final_on_finish.to_string()
        }
    }

    #[test]
    fn resampler_averages_stereo_and_downsamples_48khz_to_16khz() {
        let mut resampler = AudioResampler::new(48_000, 16_000);
        // 480 frames a 48 kHz = 10 ms -> debe producir ~160 muestras a 16 kHz.
        let mut stereo = Vec::with_capacity(480 * 2);
        for i in 0..480 {
            let v = (2.0 * PI * 440.0 * (i as f32 / 48_000.0)).sin() * 0.5;
            // Canal izquierdo = v, canal derecho = v -> promedio = v.
            stereo.push(v);
            stereo.push(v);
        }

        let mut out = Vec::new();
        resampler.process_f32(&stereo, 2, &mut out);
        assert!(
            (159..=161).contains(&out.len()),
            "longitud esperada ~160, obtenida {}",
            out.len()
        );
        assert!(out.iter().any(|&s| s.abs() > 1000));
    }

    #[test]
    fn resampler_passthrough_at_16khz_preserves_sample_count() {
        let mut resampler = AudioResampler::new(16_000, 16_000);
        let stereo = [0.5_f32, -0.5, 0.25, 0.25, -1.0, -1.0];
        let mut out = Vec::new();
        resampler.process_f32(&stereo, 2, &mut out);
        assert_eq!(out.len(), 3);
        assert_eq!(out[0], 0); // promedio de 0.5 y -0.5
        assert!((out[1] - (0.25 * i16::MAX as f32).round() as i16).abs() <= 1);
        assert_eq!(out[2], i16::MIN);
    }

    #[test]
    fn start_vosk_returns_typed_error_when_model_is_missing() {
        let tmp = TempDir::new().unwrap();
        let manager = DictationManager::default();
        let sink = MockSink::default();

        let err = manager
            .start_vosk(tmp.path(), VoiceLang::Es, sink.clone())
            .unwrap_err();
        assert_eq!(err.code, "model_not_installed");
        assert!(manager.active_lang().is_none());
        assert_eq!(
            sink.snapshot(),
            vec!["state:error:es:model_not_installed".to_string()]
        );
    }

    #[test]
    fn stop_if_lang_only_stops_matching_session() {
        let manager = DictationManager::default();
        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop_flag);
        let (tx, rx) = mpsc::sync_channel::<()>(1);
        let handle = thread::spawn(move || {
            while !stop_clone.load(Ordering::SeqCst) {
                thread::sleep(Duration::from_millis(10));
            }
            let _ = tx.send(());
        });

        {
            let mut guard = manager.active.lock().unwrap();
            *guard = Some(ActiveSession {
                lang: VoiceLang::Es,
                stop_flag: Arc::clone(&stop_flag),
                worker: Some(handle),
            });
        }

        // Detener 'en' no debe afectar la sesión 'es'.
        manager.stop_if_lang(VoiceLang::En).unwrap();
        assert_eq!(manager.active_lang(), Some(VoiceLang::Es));
        assert!(!stop_flag.load(Ordering::SeqCst));

        // Detener 'es' sí debe cerrarla limpiamente.
        manager.stop_if_lang(VoiceLang::Es).unwrap();
        assert_eq!(manager.active_lang(), None);
        assert!(stop_flag.load(Ordering::SeqCst));
        rx.recv_timeout(Duration::from_secs(1)).unwrap();
    }

    #[test]
    fn feed_engine_deduplicates_partials_and_emits_final_and_idle() {
        let mut engine = FakeEngine {
            partials: vec!["hola", "hola", "hola mun"],
            final_on_finish: "cierre",
            step: 0,
        };
        let sink = MockSink::default();
        let mut last_partial = String::new();

        sink.emit_state(VoiceStateEvent::listening(VoiceLang::Es));
        assert!(feed_engine_chunk(&mut engine, VoiceLang::Es, &[1, 2], &mut last_partial, &sink));
        assert!(feed_engine_chunk(&mut engine, VoiceLang::Es, &[1, 2], &mut last_partial, &sink));
        assert!(feed_engine_chunk(&mut engine, VoiceLang::Es, &[1, 2], &mut last_partial, &sink));
        assert!(feed_engine_chunk(&mut engine, VoiceLang::Es, &[1, 2], &mut last_partial, &sink));
        let tail = engine.finish();
        if !tail.is_empty() {
            sink.emit_final(VoiceLang::Es, &tail);
        }
        sink.emit_state(VoiceStateEvent::idle());

        assert_eq!(
            sink.snapshot(),
            vec![
                "state:listening:es:-",
                "partial:es:hola",
                "partial:es:hola mun",
                "final:es:hola mundo",
                "final:es:cierre",
                "state:idle:-:-",
            ]
        );
    }

    #[test]
    fn corrupted_model_dir_reports_model_load_error() {
        let tmp = TempDir::new().unwrap();
        let am = model_dir(tmp.path(), VoiceLang::Es).join("am");
        fs::create_dir_all(&am).unwrap();
        fs::write(am.join("final.mdl"), b"not-a-real-vosk-model").unwrap();

        let manager = DictationManager::default();
        let sink = MockSink::default();
        let err = manager
            .start_vosk(tmp.path(), VoiceLang::Es, sink.clone())
            .unwrap_err();
        assert_eq!(err.code, "model_load_error");
        assert_eq!(
            sink.snapshot(),
            vec!["state:error:es:model_load_error".to_string()]
        );
    }

    #[test]
    fn stop_returns_promptly_when_worker_is_slow_and_releases_it_later() {
        let manager = DictationManager::default();
        let stop_flag = Arc::new(AtomicBool::new(false));
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let (finished_tx, finished_rx) = mpsc::sync_channel::<()>(1);
        // Simula un driver de audio colgado: el worker ignora `stop_flag` hasta que se le libera.
        let handle = thread::spawn(move || {
            let _ = release_rx.recv();
            let _ = finished_tx.send(());
        });
        {
            let mut guard = manager.active.lock().unwrap();
            *guard = Some(ActiveSession {
                lang: VoiceLang::Es,
                stop_flag: Arc::clone(&stop_flag),
                worker: Some(handle),
            });
        }

        let started = std::time::Instant::now();
        manager.stop_internal(None, Duration::from_millis(100)).unwrap();
        assert!(started.elapsed() < Duration::from_secs(1), "stop() no debe colgar al hilo llamante");
        assert!(stop_flag.load(Ordering::SeqCst), "la señal de parada debe haberse enviado");
        assert_eq!(manager.active_lang(), None, "la sesión debe quedar desregistrada");
        assert!(finished_rx.try_recv().is_err(), "el worker sigue colgado");

        // Al responder el driver, el worker termina y sus recursos se liberan.
        release_tx.send(()).unwrap();
        finished_rx.recv_timeout(Duration::from_secs(2)).expect("el worker debe terminar al liberarse");
    }
}
