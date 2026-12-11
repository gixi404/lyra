//! Dictado por voz offline (`cpal` + Vosk).
//!
//! El motor queda detrás de [`SpeechEngine`] para poder sustituir Vosk por
//! Sherpa-ONNX sin alterar los comandos Tauri ni la interfaz.

pub mod dictation;
pub mod models;

use std::path::{Path, PathBuf};

use cpal::traits::HostTrait;
use serde::Serialize;
use tauri::{AppHandle, Manager};

pub use dictation::DictationManager;
pub use models::{VoiceLang, VoiceModelsManager};

/// Estado global del subsistema de voz registrado en Tauri.
pub struct VoiceState {
    app_data_dir: Option<PathBuf>,
    pub models: VoiceModelsManager,
    pub dictation: DictationManager,
}

impl VoiceState {
    pub fn new(app_data_dir: Option<PathBuf>) -> Self {
        // Limpia residuos de descargas/instalaciones interrumpidas en segundo plano para no bloquear el arranque.
        if let Some(dir) = app_data_dir.clone() {
            std::thread::spawn(move || {
                let removed = models::sweep_orphan_temp_entries(&models::models_root_dir(&dir));
                if removed > 0 {
                    log::info!("[Voice] Se limpiaron {removed} temporales huérfanos de modelos de voz.");
                }
            });
        }
        Self {
            app_data_dir,
            models: VoiceModelsManager::default(),
            dictation: DictationManager::default(),
        }
    }

    pub fn require_app_data_dir(&self) -> Result<&Path, String> {
        self.app_data_dir
            .as_deref()
            .ok_or_else(|| "No se pudo resolver app_data_dir para modelos de voz".to_string())
    }

    /// Detiene la sesión de dictado activa si está utilizando el idioma indicado.
    pub fn stop_dictation_if_lang(&self, lang: VoiceLang) -> Result<(), String> {
        self.dictation.stop_if_lang(lang)
    }

    /// Detiene cualquier sesión de dictado activa.
    pub fn stop_dictation(&self) -> Result<(), String> {
        self.dictation.stop()
    }
}

pub fn init_voice_state(app: &AppHandle) -> VoiceState {
    let app_data_dir = app.path().app_data_dir().ok();
    VoiceState::new(app_data_dir)
}

/// Resultado parcial o final de un motor de reconocimiento en streaming.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Recognition {
    /// Texto provisional que puede cambiar.
    Partial(String),
    /// Frase confirmada.
    Final(String),
}

/// Motor de reconocimiento de voz en streaming (audio PCM16 mono a 16 kHz).
pub trait SpeechEngine {
    /// Procesa un bloque de audio y devuelve el estado actual del reconocimiento.
    fn accept_audio(&mut self, samples: &[i16]) -> Result<Recognition, String>;
    /// Cierra la frase en curso y devuelve el texto restante.
    fn finish(&mut self) -> String;
}

/// Información de diagnóstico de la capa nativa de voz.
#[derive(Debug, Serialize)]
pub struct VoiceBackendInfo {
    pub engine: &'static str,
    pub audio_host: String,
    pub has_input_device: bool,
}

/// Comprueba que `cpal` y `libvosk` están enlazados y operativos sin abrir el micrófono
/// ni cargar ningún modelo.
#[tauri::command]
pub fn get_voice_backend_info() -> VoiceBackendInfo {
    // Referencia un símbolo de libvosk para forzar su enlazado y su carga en tiempo de ejecución.
    vosk::set_log_level(vosk::LogLevel::Error);
    let host = cpal::default_host();
    VoiceBackendInfo {
        engine: "vosk",
        audio_host: format!("{:?}", host.id()),
        has_input_device: host.default_input_device().is_some(),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn libvosk_links_and_loads() {
        // Falla en la carga dinámica si `rpath` o la librería nativa no se resuelven.
        vosk::set_log_level(vosk::LogLevel::Error);
    }
}
