//! Gestión bajo demanda de modelos de voz Vosk (`es` y `en`).
//!
//! Reglas de diseño:
//! - Cero descargas automáticas al iniciar la app.
//! - Sin rutas que descarguen ambos idiomas juntos.
//! - Descarga individual opcional con verificación SHA-256 fija, extracción
//!   segura anti zip-slip y rename atómico en `app_data_dir()/voice-models/<lang>/`.
//! - Borrado individual que detiene antes cualquier sesión activa en ese idioma.

use std::collections::HashMap;
use std::fs;
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, State};
use tempfile::NamedTempFile;
use zip::ZipArchive;

use super::VoiceState;

pub const PROGRESS_EVENT: &str = "lyra://voice-model-progress";

/// Idiomas de dictado soportados.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum VoiceLang {
    Es,
    En,
}

impl VoiceLang {
    pub fn as_str(self) -> &'static str {
        match self {
            VoiceLang::Es => "es",
            VoiceLang::En => "en",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "es" => Ok(VoiceLang::Es),
            "en" => Ok(VoiceLang::En),
            _ => Err(format!("Idioma de voz no soportado: {raw}")),
        }
    }

    pub const ALL: [VoiceLang; 2] = [VoiceLang::Es, VoiceLang::En];
}

/// Especificación fija de cada modelo en el catálogo oficial de alphacephei.com.
#[derive(Debug, Clone, Copy)]
pub struct VoiceModelSpec {
    pub lang: VoiceLang,
    pub model_name: &'static str,
    pub url: &'static str,
    pub approx_download_size: u64,
    pub sha256: &'static str,
}

pub const ES_MODEL_SPEC: VoiceModelSpec = VoiceModelSpec {
    lang: VoiceLang::Es,
    model_name: "vosk-model-small-es-0.42",
    url: "https://alphacephei.com/vosk/models/vosk-model-small-es-0.42.zip",
    approx_download_size: 39_817_833,
    sha256: "09b239888f633ef2f0b4e09736e3d9936acfd810bc65d53fad45261762c6511f",
};

pub const EN_MODEL_SPEC: VoiceModelSpec = VoiceModelSpec {
    lang: VoiceLang::En,
    model_name: "vosk-model-small-en-us-0.15",
    url: "https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip",
    approx_download_size: 41_205_931,
    sha256: "30f26242c4eb449f948e42cb302dd7a686cb29a3423a8367f99ff41780942498",
};

/// Factor sobre el tamaño esperado a partir del cual se aborta la descarga.
const MAX_DOWNLOAD_FACTOR: u64 = 2;
/// Suelo del tope para no rechazar modelos legítimos si `approx_download_size` es muy pequeño.
const MIN_DOWNLOAD_CAP_BYTES: u64 = 1024 * 1024;

/// Máximo de bytes que se aceptan antes de verificar el SHA-256 (`approx_download_size * 2`).
pub fn max_download_bytes(spec: &VoiceModelSpec) -> u64 {
    spec.approx_download_size
        .saturating_mul(MAX_DOWNLOAD_FACTOR)
        .max(MIN_DOWNLOAD_CAP_BYTES)
}

pub fn spec_for(lang: VoiceLang) -> &'static VoiceModelSpec {
    match lang {
        VoiceLang::Es => &ES_MODEL_SPEC,
        VoiceLang::En => &EN_MODEL_SPEC,
    }
}

/// Estado observable de un modelo de voz en disco.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VoiceModelStatus {
    pub lang: String,
    pub model_name: String,
    pub installed: bool,
    pub size_on_disk: u64,
    pub approx_download_size: u64,
    pub downloading: bool,
}

/// Evento de progreso emitido durante la descarga/instalación de un modelo.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VoiceModelProgress {
    pub lang: String,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub phase: String,
}

/// Registro interno de descargas activas para evitar duplicados y permitir cancelación.
#[derive(Default)]
pub struct VoiceModelsManager {
    active_downloads: Mutex<HashMap<VoiceLang, Arc<AtomicBool>>>,
}

impl VoiceModelsManager {
    pub fn is_downloading(&self, lang: VoiceLang) -> bool {
        self.active_downloads
            .lock()
            .map(|map| map.contains_key(&lang))
            .unwrap_or(false)
    }

    pub fn try_begin_download(&self, lang: VoiceLang) -> Result<Arc<AtomicBool>, String> {
        let mut map = self
            .active_downloads
            .lock()
            .map_err(|_| "Error interno al bloquear el gestor de descargas".to_string())?;
        if map.contains_key(&lang) {
            return Err(format!(
                "Ya hay una descarga en curso para el idioma '{}'",
                lang.as_str()
            ));
        }
        let flag = Arc::new(AtomicBool::new(false));
        map.insert(lang, Arc::clone(&flag));
        Ok(flag)
    }

    pub fn finish_download(&self, lang: VoiceLang) {
        if let Ok(mut map) = self.active_downloads.lock() {
            map.remove(&lang);
        }
    }

    pub fn cancel_download(&self, lang: VoiceLang) -> bool {
        if let Ok(map) = self.active_downloads.lock() {
            if let Some(flag) = map.get(&lang) {
                flag.store(true, Ordering::SeqCst);
                return true;
            }
        }
        false
    }
}

struct DownloadGuard<'a> {
    manager: &'a VoiceModelsManager,
    lang: VoiceLang,
}

impl Drop for DownloadGuard<'_> {
    fn drop(&mut self) {
        self.manager.finish_download(self.lang);
    }
}

/// Carpeta raíz donde residen todos los modelos de voz (`app_data_dir()/voice-models/`).
pub fn models_root_dir(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("voice-models")
}

/// Carpeta de un modelo específico (`app_data_dir()/voice-models/<lang>/`).
pub fn model_dir(app_data_dir: &Path, lang: VoiceLang) -> PathBuf {
    models_root_dir(app_data_dir).join(lang.as_str())
}

/// Verifica si un directorio contiene un modelo Vosk válido instalado.
pub fn is_model_installed(dir: &Path) -> bool {
    dir.join("am").join("final.mdl").is_file()
}

/// Calcula el tamaño total en bytes ocupado por un directorio (0 si no existe).
pub fn dir_size_bytes(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut total: u64 = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if meta.is_dir() {
                total = total.saturating_add(dir_size_bytes(&path));
            } else if meta.is_file() {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

/// Construye el estado de todos los modelos soportados (`es` y `en`).
pub fn collect_models_status(
    app_data_dir: &Path,
    manager: &VoiceModelsManager,
) -> Vec<VoiceModelStatus> {
    VoiceLang::ALL
        .iter()
        .map(|&lang| {
            let spec = spec_for(lang);
            let dir = model_dir(app_data_dir, lang);
            let installed = is_model_installed(&dir);
            let size_on_disk = if installed { dir_size_bytes(&dir) } else { 0 };
            VoiceModelStatus {
                lang: lang.as_str().to_string(),
                model_name: spec.model_name.to_string(),
                installed,
                size_on_disk,
                approx_download_size: spec.approx_download_size,
                downloading: manager.is_downloading(lang),
            }
        })
        .collect()
}

/// Elimina residuos de instalaciones interrumpidas dentro de `voice-models/`:
/// directorios `.staging-*`, directorios `.old-<lang>-*` y descargas temporales `.tmp*`.
///
/// Si un `.old-<lang>-*` es la única copia (falta `<lang>/`, porque el proceso murió entre el
/// renombrado del modelo anterior y la instalación del nuevo), se restaura en lugar de borrarse.
/// Debe ejecutarse al iniciar, antes de cualquier descarga. Devuelve cuántas entradas se procesaron.
pub fn sweep_orphan_temp_entries(models_root: &Path) -> usize {
    let Ok(entries) = fs::read_dir(models_root) else {
        return 0;
    };
    let mut handled = 0;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else { continue };
        // Nunca seguir enlaces simbólicos.
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() && name.starts_with(".staging-") {
            if fs::remove_dir_all(&path).is_ok() {
                handled += 1;
            }
        } else if file_type.is_dir() && name.starts_with(".old-") {
            let lang = [VoiceLang::Es, VoiceLang::En]
                .into_iter()
                .find(|lang| name.starts_with(&format!(".old-{}-", lang.as_str())));
            let restored = lang
                .map(|lang| models_root.join(lang.as_str()))
                .filter(|target| !target.exists())
                .is_some_and(|target| fs::rename(&path, target).is_ok());
            if restored || fs::remove_dir_all(&path).is_ok() {
                handled += 1;
            }
        } else if file_type.is_file() && name.starts_with(".tmp") && fs::remove_file(&path).is_ok() {
            handled += 1;
        }
    }
    handled
}

/// Descarga, verifica SHA-256, extrae de forma segura e instala un único modelo.
pub async fn download_and_install_model(
    app_data_dir: &Path,
    spec: &VoiceModelSpec,
    url_override: Option<&str>,
    cancel_flag: &AtomicBool,
    mut on_progress: impl FnMut(VoiceModelProgress),
) -> Result<PathBuf, String> {
    let root = models_root_dir(app_data_dir);
    fs::create_dir_all(&root).map_err(|e| format!("No se pudo crear {}: {e}", root.display()))?;

    let url = url_override.unwrap_or(spec.url);
    let lang_str = spec.lang.as_str().to_string();

    if cancel_flag.load(Ordering::SeqCst) {
        on_progress(VoiceModelProgress {
            lang: lang_str,
            downloaded: 0,
            total: Some(spec.approx_download_size),
            phase: "cancelled".to_string(),
        });
        return Err("Descarga cancelada".to_string());
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|e| format!("Error al crear cliente HTTP: {e}"))?;

    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("Error de red al descargar modelo: {e}"))?;

    if !response.status().is_success() {
        return Err(format!(
            "El servidor respondió con estado HTTP {}",
            response.status()
        ));
    }

    let max_bytes = max_download_bytes(spec);
    if let Some(declared) = response.content_length() {
        if declared > max_bytes {
            on_progress(VoiceModelProgress {
                lang: lang_str,
                downloaded: 0,
                total: Some(spec.approx_download_size),
                phase: "error".to_string(),
            });
            return Err(format!(
                "El servidor anuncia {declared} bytes, por encima del máximo permitido ({max_bytes})"
            ));
        }
    }

    let total = response.content_length().or(Some(spec.approx_download_size));

    let mut tmp_zip = NamedTempFile::new_in(&root)
        .map_err(|e| format!("No se pudo crear archivo temporal: {e}"))?;
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now() - Duration::from_secs(1);

    on_progress(VoiceModelProgress {
        lang: lang_str.clone(),
        downloaded: 0,
        total,
        phase: "downloading".to_string(),
    });

    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("Error durante la descarga: {e}"))?
    {
        if cancel_flag.load(Ordering::SeqCst) {
            on_progress(VoiceModelProgress {
                lang: lang_str,
                downloaded,
                total,
                phase: "cancelled".to_string(),
            });
            return Err("Descarga cancelada".to_string());
        }

        if downloaded.saturating_add(chunk.len() as u64) > max_bytes {
            // El archivo temporal se elimina al soltar `tmp_zip`; no queda nada parcial en disco.
            on_progress(VoiceModelProgress {
                lang: lang_str,
                downloaded,
                total,
                phase: "error".to_string(),
            });
            return Err(format!(
                "La descarga superó el máximo permitido ({max_bytes} bytes); se abortó antes de verificar"
            ));
        }

        tmp_zip
            .write_all(&chunk)
            .map_err(|e| format!("Error al escribir archivo temporal: {e}"))?;
        hasher.update(&chunk);
        downloaded = downloaded.saturating_add(chunk.len() as u64);

        if last_emit.elapsed() >= Duration::from_millis(120) {
            last_emit = Instant::now();
            on_progress(VoiceModelProgress {
                lang: lang_str.clone(),
                downloaded,
                total,
                phase: "downloading".to_string(),
            });
        }
    }

    tmp_zip
        .flush()
        .map_err(|e| format!("Error al vaciar buffer de descarga: {e}"))?;

    on_progress(VoiceModelProgress {
        lang: lang_str.clone(),
        downloaded,
        total,
        phase: "verifying".to_string(),
    });

    let digest = hex_lower(&hasher.finalize());
    if digest != spec.sha256 {
        on_progress(VoiceModelProgress {
            lang: lang_str,
            downloaded,
            total,
            phase: "error".to_string(),
        });
        return Err(format!(
            "Verificación SHA-256 fallida para {} (esperado {}, obtenido {digest})",
            spec.model_name, spec.sha256
        ));
    }

    if cancel_flag.load(Ordering::SeqCst) {
        on_progress(VoiceModelProgress {
            lang: lang_str,
            downloaded,
            total,
            phase: "cancelled".to_string(),
        });
        return Err("Descarga cancelada".to_string());
    }

    on_progress(VoiceModelProgress {
        lang: lang_str.clone(),
        downloaded,
        total,
        phase: "extracting".to_string(),
    });

    let zip_path = tmp_zip.into_temp_path();
    let root_clone = root.clone();
    let lang = spec.lang;
    let extract_result = tokio::task::spawn_blocking(move || {
        extract_zip_to_model_dir(&zip_path, &root_clone, lang)
    })
    .await
    .map_err(|e| format!("Error en tarea de extracción: {e}"))?;

    match extract_result {
        Ok(final_dir) => {
            on_progress(VoiceModelProgress {
                lang: lang_str,
                downloaded,
                total,
                phase: "ready".to_string(),
            });
            Ok(final_dir)
        }
        Err(err) => {
            on_progress(VoiceModelProgress {
                lang: lang_str,
                downloaded,
                total,
                phase: "error".to_string(),
            });
            Err(err)
        }
    }
}

/// Extrae un zip de modelo Vosk a un directorio temporal y lo renombra atómicamente a
/// `<root>/<lang>/`, rechazando cualquier path traversal (zip-slip).
pub fn extract_zip_to_model_dir(
    zip_path: &Path,
    models_root: &Path,
    lang: VoiceLang,
) -> Result<PathBuf, String> {
    let file = fs::File::open(zip_path).map_err(|e| format!("No se pudo abrir el zip: {e}"))?;
    let mut archive = ZipArchive::new(file).map_err(|e| format!("Zip inválido: {e}"))?;

    let common_prefix = detect_common_root_prefix(&mut archive)?;

    let staging_dir = tempfile::Builder::new()
        .prefix(&format!(".staging-{}-", lang.as_str()))
        .tempdir_in(models_root)
        .map_err(|e| format!("No se pudo crear directorio staging: {e}"))?;

    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("Error leyendo entrada zip: {e}"))?;

        let enclosed = entry
            .enclosed_name()
            .ok_or_else(|| format!("Entrada zip insegura detectada: {}", entry.name()))?;

        let rel_path = match &common_prefix {
            Some(prefix) => enclosed.strip_prefix(prefix).unwrap_or(&enclosed),
            None => &enclosed,
        };

        if rel_path.as_os_str().is_empty() {
            continue;
        }
        if !is_safe_relative_path(rel_path) {
            return Err(format!("Ruta relativa inválida en zip: {}", entry.name()));
        }

        let out_path = staging_dir.path().join(rel_path);
        if entry.is_dir() {
            fs::create_dir_all(&out_path)
                .map_err(|e| format!("No se pudo crear carpeta {}: {e}", out_path.display()))?;
        } else {
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent).map_err(|e| {
                    format!("No se pudo crear carpeta padre {}: {e}", parent.display())
                })?;
            }
            let mut out_file = fs::File::create(&out_path)
                .map_err(|e| format!("No se pudo crear {}: {e}", out_path.display()))?;
            io::copy(&mut entry, &mut out_file)
                .map_err(|e| format!("Error extrayendo {}: {e}", out_path.display()))?;
        }
    }

    if !is_model_installed(staging_dir.path()) {
        return Err("El archivo descargado no contiene un modelo Vosk válido".to_string());
    }

    let target_dir = models_root.join(lang.as_str());
    let staging_path = staging_dir.keep();

    let backup_dir = if target_dir.exists() {
        let backup = models_root.join(format!(".old-{}-{}", lang.as_str(), std::process::id()));
        if backup.exists() {
            let _ = fs::remove_dir_all(&backup);
        }
        fs::rename(&target_dir, &backup).map_err(|e| {
            let _ = fs::remove_dir_all(&staging_path);
            format!("No se pudo respaldar modelo previo: {e}")
        })?;
        Some(backup)
    } else {
        None
    };

    if let Err(err) = fs::rename(&staging_path, &target_dir) {
        let _ = fs::remove_dir_all(&staging_path);
        if let Some(backup) = backup_dir {
            let _ = fs::rename(&backup, &target_dir);
        }
        return Err(format!("No se pudo instalar modelo en destino: {err}"));
    }

    if let Some(backup) = backup_dir {
        let _ = fs::remove_dir_all(&backup);
    }

    Ok(target_dir)
}

fn detect_common_root_prefix(archive: &mut ZipArchive<fs::File>) -> Result<Option<PathBuf>, String> {
    let mut prefix: Option<String> = None;
    for i in 0..archive.len() {
        let entry = archive
            .by_index(i)
            .map_err(|e| format!("Error inspeccionando zip: {e}"))?;
        let enclosed = entry
            .enclosed_name()
            .ok_or_else(|| format!("Entrada zip insegura detectada: {}", entry.name()))?;
        let Some(Component::Normal(first)) = enclosed.components().next() else {
            return Ok(None);
        };
        let first_str = first.to_string_lossy().into_owned();
        match &prefix {
            None => prefix = Some(first_str),
            Some(existing) if existing != &first_str => return Ok(None),
            _ => {}
        }
    }
    Ok(prefix.map(PathBuf::from))
}

fn is_safe_relative_path(path: &Path) -> bool {
    path.components()
        .all(|c| matches!(c, Component::Normal(_)))
}

fn hex_lower(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Elimina el directorio de un único modelo en disco tras detener una sesión de dictado
/// si estaba usando ese idioma y cancelar cualquier descarga en curso para él.
pub fn delete_model_dir(
    app_data_dir: &Path,
    lang: VoiceLang,
    manager: &VoiceModelsManager,
    stop_active_session_if_lang: impl FnOnce(VoiceLang) -> Result<(), String>,
) -> Result<(), String> {
    stop_active_session_if_lang(lang)?;
    manager.cancel_download(lang);

    let target = model_dir(app_data_dir, lang);
    if target.exists() {
        fs::remove_dir_all(&target)
            .map_err(|e| format!("No se pudo eliminar {}: {e}", target.display()))?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Comandos Tauri
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn get_voice_models_status(state: State<'_, VoiceState>) -> Result<Vec<VoiceModelStatus>, String> {
    let app_data_dir = state.require_app_data_dir()?;
    Ok(collect_models_status(app_data_dir, &state.models))
}

#[tauri::command]
pub async fn download_voice_model(
    lang: String,
    app: AppHandle,
    state: State<'_, VoiceState>,
) -> Result<VoiceModelStatus, String> {
    let parsed_lang = VoiceLang::parse(&lang)?;
    let app_data_dir = state.require_app_data_dir()?.to_path_buf();
    let spec = spec_for(parsed_lang);

    let cancel_flag = state.models.try_begin_download(parsed_lang)?;
    let _guard = DownloadGuard {
        manager: &state.models,
        lang: parsed_lang,
    };

    download_and_install_model(&app_data_dir, spec, None, &cancel_flag, |progress| {
        let _ = app.emit(PROGRESS_EVENT, progress);
    })
    .await?;

    let dir = model_dir(&app_data_dir, parsed_lang);
    let installed = is_model_installed(&dir);
    Ok(VoiceModelStatus {
        lang: parsed_lang.as_str().to_string(),
        model_name: spec.model_name.to_string(),
        installed,
        size_on_disk: if installed { dir_size_bytes(&dir) } else { 0 },
        approx_download_size: spec.approx_download_size,
        downloading: false,
    })
}

#[tauri::command]
pub fn cancel_voice_model_download(
    lang: String,
    state: State<'_, VoiceState>,
) -> Result<bool, String> {
    let parsed_lang = VoiceLang::parse(&lang)?;
    Ok(state.models.cancel_download(parsed_lang))
}

#[tauri::command]
pub fn delete_voice_model(lang: String, state: State<'_, VoiceState>) -> Result<(), String> {
    let parsed_lang = VoiceLang::parse(&lang)?;
    let app_data_dir = state.require_app_data_dir()?;
    delete_model_dir(app_data_dir, parsed_lang, &state.models, |target_lang| {
        state.stop_dictation_if_lang(target_lang)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use tempfile::TempDir;
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    fn build_fake_model_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let buf = io::Cursor::new(Vec::new());
        let mut writer = ZipWriter::new(buf);
        let opts = SimpleFileOptions::default();
        for (name, content) in entries {
            writer.start_file(*name, opts).unwrap();
            writer.write_all(content).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    #[test]
    fn parse_lang_accepts_only_es_and_en() {
        assert_eq!(VoiceLang::parse("es"), Ok(VoiceLang::Es));
        assert_eq!(VoiceLang::parse("en"), Ok(VoiceLang::En));
        assert!(VoiceLang::parse("fr").is_err());
        assert!(VoiceLang::parse("").is_err());
        assert!(VoiceLang::parse("../es").is_err());
        assert!(VoiceLang::parse("ES").is_err());
    }

    #[test]
    fn model_paths_stay_inside_voice_models_dir() {
        let base = Path::new("/tmp/lyra-app-data");
        assert_eq!(
            models_root_dir(base),
            PathBuf::from("/tmp/lyra-app-data/voice-models")
        );
        assert_eq!(
            model_dir(base, VoiceLang::Es),
            PathBuf::from("/tmp/lyra-app-data/voice-models/es")
        );
        assert_eq!(
            model_dir(base, VoiceLang::En),
            PathBuf::from("/tmp/lyra-app-data/voice-models/en")
        );
    }

    #[test]
    fn status_reports_uninstalled_by_default_and_size_when_installed() {
        let tmp = TempDir::new().unwrap();
        let mgr = VoiceModelsManager::default();

        let initial = collect_models_status(tmp.path(), &mgr);
        assert_eq!(initial.len(), 2);
        assert!(initial.iter().all(|s| !s.installed && s.size_on_disk == 0));

        // Simular solo el modelo 'es' instalado.
        let es_am = model_dir(tmp.path(), VoiceLang::Es).join("am");
        fs::create_dir_all(&es_am).unwrap();
        fs::write(es_am.join("final.mdl"), vec![1u8; 1024]).unwrap();

        let after = collect_models_status(tmp.path(), &mgr);
        let es = after.iter().find(|s| s.lang == "es").unwrap();
        let en = after.iter().find(|s| s.lang == "en").unwrap();
        assert!(es.installed);
        assert_eq!(es.size_on_disk, 1024);
        assert!(!en.installed);
        assert_eq!(en.size_on_disk, 0);
    }

    #[test]
    fn extract_rejects_zip_slip_traversal() {
        let tmp = TempDir::new().unwrap();
        let root = models_root_dir(tmp.path());
        fs::create_dir_all(&root).unwrap();

        let zip_bytes = build_fake_model_zip(&[
            ("../../outside.txt", b"evil"),
            ("am/final.mdl", b"model"),
        ]);
        let zip_path = tmp.path().join("slip.zip");
        fs::write(&zip_path, zip_bytes).unwrap();

        let res = extract_zip_to_model_dir(&zip_path, &root, VoiceLang::Es);
        assert!(res.is_err());
        assert!(!tmp.path().join("outside.txt").exists());
        assert!(!model_dir(tmp.path(), VoiceLang::Es).exists());
    }

    #[tokio::test]
    async fn download_rejects_invalid_sha256_and_leaves_no_partial_model() {
        let tmp = TempDir::new().unwrap();
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let addr = format!("http://{}/model.zip", server.server_addr());

        let zip_bytes = build_fake_model_zip(&[("vosk-model-small-es-0.42/am/final.mdl", b"abc")]);
        let handle = std::thread::spawn(move || {
            if let Ok(req) = server.recv() {
                let _ = req.respond(tiny_http::Response::from_data(zip_bytes));
            }
        });

        let spec = VoiceModelSpec {
            lang: VoiceLang::Es,
            model_name: "test-es",
            url: "https://unused.invalid",
            approx_download_size: 100,
            sha256: "0000000000000000000000000000000000000000000000000000000000000000",
        };

        let cancel = AtomicBool::new(false);
        let mut phases = Vec::new();
        let res = download_and_install_model(tmp.path(), &spec, Some(&addr), &cancel, |p| {
            phases.push(p.phase);
        })
        .await;

        let _ = handle.join();
        assert!(res.is_err());
        assert!(res.unwrap_err().contains("SHA-256"));
        assert_eq!(phases.last().map(String::as_str), Some("error"));
        assert!(!is_model_installed(&model_dir(tmp.path(), VoiceLang::Es)));
    }

    #[tokio::test]
    async fn download_respects_cancellation_and_succeeds_with_valid_sha256() {
        let tmp = TempDir::new().unwrap();
        let zip_bytes = build_fake_model_zip(&[
            ("vosk-model-small-es-0.42/am/final.mdl", b"fake-model-bytes"),
            ("vosk-model-small-es-0.42/conf/model.conf", b"cfg"),
        ]);
        let expected_sha = hex_lower(&Sha256::digest(&zip_bytes));
        let spec = VoiceModelSpec {
            lang: VoiceLang::Es,
            model_name: "test-es",
            url: "https://unused.invalid",
            approx_download_size: zip_bytes.len() as u64,
            sha256: Box::leak(expected_sha.into_boxed_str()),
        };

        // 1. Cancelación previa inmediata.
        let cancel_true = AtomicBool::new(true);
        let mut cancelled_phases = Vec::new();
        let cancelled = download_and_install_model(
            tmp.path(),
            &spec,
            Some("http://127.0.0.1:1/unused"),
            &cancel_true,
            |p| cancelled_phases.push(p.phase),
        )
        .await;
        assert!(cancelled.is_err());
        assert_eq!(
            cancelled_phases.last().map(String::as_str),
            Some("cancelled")
        );

        // 2. Descarga válida completa.
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let addr = format!("http://{}/model.zip", server.server_addr());
        let handle = std::thread::spawn(move || {
            if let Ok(req) = server.recv() {
                let _ = req.respond(tiny_http::Response::from_data(zip_bytes));
            }
        });

        let cancel_false = AtomicBool::new(false);
        let mut ok_phases = Vec::new();
        let installed =
            download_and_install_model(tmp.path(), &spec, Some(&addr), &cancel_false, |p| {
                ok_phases.push(p.phase);
            })
            .await
            .unwrap();

        let _ = handle.join();
        assert_eq!(installed, model_dir(tmp.path(), VoiceLang::Es));
        assert!(is_model_installed(&installed));
        assert!(installed.join("conf").join("model.conf").is_file());
        assert_eq!(ok_phases.last().map(String::as_str), Some("ready"));
    }

    #[test]
    fn delete_removes_only_requested_language_and_stops_matching_session() {
        let tmp = TempDir::new().unwrap();
        let mgr = VoiceModelsManager::default();

        for lang in VoiceLang::ALL {
            let am = model_dir(tmp.path(), lang).join("am");
            fs::create_dir_all(&am).unwrap();
            fs::write(am.join("final.mdl"), b"data").unwrap();
        }

        let stopped_lang = Cell::new(None);
        delete_model_dir(tmp.path(), VoiceLang::Es, &mgr, |l| {
            stopped_lang.set(Some(l));
            Ok(())
        })
        .unwrap();

        assert_eq!(stopped_lang.get(), Some(VoiceLang::Es));
        assert!(!model_dir(tmp.path(), VoiceLang::Es).exists());
        assert!(is_model_installed(&model_dir(tmp.path(), VoiceLang::En)));
    }

    fn tiny_spec(approx: u64) -> VoiceModelSpec {
        VoiceModelSpec {
            lang: VoiceLang::Es,
            model_name: "test-es",
            url: "https://unused.invalid",
            approx_download_size: approx,
            sha256: "0000000000000000000000000000000000000000000000000000000000000000",
        }
    }

    #[test]
    fn max_download_bytes_is_double_the_expected_size_with_a_floor() {
        assert_eq!(max_download_bytes(&ES_MODEL_SPEC), ES_MODEL_SPEC.approx_download_size * 2);
        assert_eq!(max_download_bytes(&tiny_spec(100)), MIN_DOWNLOAD_CAP_BYTES);
    }

    #[tokio::test]
    async fn download_aborts_when_declared_content_length_exceeds_the_cap() {
        let tmp = TempDir::new().unwrap();
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let addr = format!("http://{}/model.zip", server.server_addr());
        let handle = std::thread::spawn(move || {
            if let Ok(req) = server.recv() {
                let _ = req.respond(tiny_http::Response::from_data(vec![7u8; 2 * 1024 * 1024]));
            }
        });
        let cancel = AtomicBool::new(false);
        let mut phases = Vec::new();
        let res = download_and_install_model(tmp.path(), &tiny_spec(100), Some(&addr), &cancel, |p| {
            phases.push(p.phase);
        })
        .await;
        let _ = handle.join();
        assert!(res.unwrap_err().contains("máximo permitido"));
        assert_eq!(phases.last().map(String::as_str), Some("error"));
        assert!(!is_model_installed(&model_dir(tmp.path(), VoiceLang::Es)));
    }

    #[tokio::test]
    async fn download_aborts_mid_stream_without_content_length_and_leaves_no_temp_files() {
        let tmp = TempDir::new().unwrap();
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let addr = format!("http://{}/model.zip", server.server_addr());
        let handle = std::thread::spawn(move || {
            if let Ok(req) = server.recv() {
                // Sin longitud declarada (chunked): el tope debe aplicarse durante el streaming.
                let body = std::io::Cursor::new(vec![7u8; 3 * 1024 * 1024]);
                let response = tiny_http::Response::new(tiny_http::StatusCode(200), vec![], body, None, None);
                let _ = req.respond(response);
            }
        });
        let cancel = AtomicBool::new(false);
        let mut downloaded_max = 0;
        let res = download_and_install_model(tmp.path(), &tiny_spec(100), Some(&addr), &cancel, |p| {
            downloaded_max = downloaded_max.max(p.downloaded);
        })
        .await;
        let _ = handle.join();
        assert!(res.unwrap_err().contains("superó el máximo"));
        assert!(downloaded_max <= MIN_DOWNLOAD_CAP_BYTES, "no se debe escribir más del tope");
        let leftovers: Vec<_> = fs::read_dir(models_root_dir(tmp.path()))
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(leftovers.is_empty(), "sin temporales tras abortar: {leftovers:?}");
    }

    #[test]
    fn sweep_removes_orphan_staging_old_and_tmp_entries_but_keeps_installed_models() {
        let tmp = TempDir::new().unwrap();
        let root = models_root_dir(tmp.path());
        fs::create_dir_all(root.join("es/am")).unwrap();
        fs::write(root.join("es/am/final.mdl"), b"ok").unwrap();
        fs::create_dir_all(root.join(".staging-es-abc/am")).unwrap();
        fs::write(root.join(".staging-es-abc/am/final.mdl"), b"parcial").unwrap();
        fs::create_dir_all(root.join(".old-es-1234")).unwrap();
        fs::write(root.join(".tmpAbC123"), b"zip a medias").unwrap();
        fs::write(root.join("notas-del-usuario.txt"), b"no tocar").unwrap();

        let handled = sweep_orphan_temp_entries(&root);

        assert_eq!(handled, 3);
        assert!(!root.join(".staging-es-abc").exists());
        assert!(!root.join(".old-es-1234").exists());
        assert!(!root.join(".tmpAbC123").exists());
        assert!(root.join("es/am/final.mdl").exists(), "el modelo instalado no se toca");
        assert!(root.join("notas-del-usuario.txt").exists(), "archivos ajenos no se tocan");
        assert_eq!(sweep_orphan_temp_entries(&root), 0, "idempotente");
    }

    #[test]
    fn sweep_restores_old_backup_when_the_installed_model_is_missing() {
        let tmp = TempDir::new().unwrap();
        let root = models_root_dir(tmp.path());
        fs::create_dir_all(root.join(".old-en-99/am")).unwrap();
        fs::write(root.join(".old-en-99/am/final.mdl"), b"modelo previo").unwrap();

        assert_eq!(sweep_orphan_temp_entries(&root), 1);
        assert!(!root.join(".old-en-99").exists());
        assert_eq!(fs::read(root.join("en/am/final.mdl")).unwrap(), b"modelo previo");
    }

    #[test]
    fn sweep_on_missing_root_is_a_noop() {
        let tmp = TempDir::new().unwrap();
        assert_eq!(sweep_orphan_temp_entries(&models_root_dir(tmp.path())), 0);
    }
}
