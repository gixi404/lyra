use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

/// Versión fija de `libvosk` (release oficial de alphacep/vosk-api).
const VOSK_VERSION: &str = "0.3.45";

/// Archivo nativo de Vosk por plataforma soportada (SHA-256 fijo del zip oficial).
struct VoskPackage {
    asset: &'static str,
    sha256: &'static str,
    /// Archivos a extraer del zip (nombre base).
    files: &'static [&'static str],
}

const VOSK_LINUX_X64: VoskPackage = VoskPackage {
    asset: "vosk-linux-x86_64-0.3.45.zip",
    sha256: "bbdc8ed85c43979f6443142889770ea95cbfbc56cffb5c5dcd73afa875c5fbb2",
    files: &["libvosk.so"],
};

const VOSK_WIN_X64: VoskPackage = VoskPackage {
    asset: "vosk-win64-0.3.45.zip",
    sha256: "f1dcc9cca460630f81ea8f71794f69c80bed6556d2a4e6237b5785e1d2dff34b",
    files: &[
        "libvosk.dll",
        "libvosk.lib",
        "libstdc++-6.dll",
        "libwinpthread-1.dll",
        "libgcc_s_seh-1.dll",
    ],
};

fn main() {
    // Silencia la advertencia de deprecación de STATIC_VCRUNTIME inyectada por @tauri-apps/cli
    std::env::remove_var("STATIC_VCRUNTIME");

    let now_str = chrono::Utc::now().to_rfc3339();
    println!("cargo:rustc-env=LYRA_BUILD_TIMESTAMP={now_str}");

    println!("cargo:rustc-check-cfg=cfg(lyra_voice)");
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed=LYRA_VOSK_DIR");
    println!("cargo:rerun-if-env-changed=LYRA_SKIP_VOSK");
    if let Err(err) = setup_vosk() {
        panic!("no se pudo preparar libvosk: {err}");
    }
    if let Err(err) = setup_espeak_data() {
        println!("cargo:warning=no se pudo preparar espeak-ng-data: {err}");
    }

    let is_release = std::env::var("PROFILE").as_deref() == Ok("release");
    tauri_build::try_build(
        tauri_build::Attributes::new().windows_attributes(
            tauri_build::WindowsAttributes::new().static_vc_runtime(is_release),
        ),
    )
    .expect("failed to run tauri-build");
}

/// Prepara `libvosk` para el dictado por voz (solo Linux/Windows x86_64).
///
/// - Descarga el zip oficial a `OUT_DIR` y verifica su SHA-256 fijo.
/// - Permite un directorio local ya preparado con `LYRA_VOSK_DIR` (builds sin red);
///   también se verifica contra los hashes de los archivos del zip no, pero el
///   directorio debe contener los archivos esperados.
/// - Emite `cargo:rustc-link-search`, `rpath` en Linux y el `cfg(lyra_voice)`.
/// - Deja una copia en `native/` (ignorada por git) para `bundle.resources` y
///   copia las DLL junto a los ejecutables de `target/<perfil>` en Windows.
fn setup_vosk() -> Result<(), String> {
    let os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let arch = std::env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    let package = match (os.as_str(), arch.as_str()) {
        ("linux", "x86_64") => &VOSK_LINUX_X64,
        ("windows", "x86_64") => &VOSK_WIN_X64,
        _ => return Ok(()),
    };
    if std::env::var_os("LYRA_SKIP_VOSK").is_some() {
        return Ok(());
    }

    let out_dir = PathBuf::from(std::env::var("OUT_DIR").map_err(|e| e.to_string())?);
    let manifest_dir =
        PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").map_err(|e| e.to_string())?);
    let lib_dir = out_dir.join("vosk");

    if let Some(local) = std::env::var_os("LYRA_VOSK_DIR") {
        copy_files(Path::new(&local), &lib_dir, package.files)?;
    } else {
        fetch_vosk(package, &lib_dir)?;
    }

    println!("cargo:rustc-cfg=lyra_voice");
    println!("cargo:rustc-link-search=native={}", lib_dir.display());

    // Copia para el empaquetado (`bundle.resources` en tauri.<plataforma>.conf.json).
    let native_dir = manifest_dir.join("native").join(&os);
    copy_files(&lib_dir, &native_dir, package.files)?;

    if os == "linux" {
        // Instalado (deb/rpm/AppImage): el binario está en usr/bin y los recursos en usr/lib/Lyra.
        println!("cargo:rustc-link-arg=-Wl,-rpath,$ORIGIN/../lib/Lyra");
        println!("cargo:rustc-link-arg=-Wl,-rpath,$ORIGIN/../lib");
        println!("cargo:rustc-link-arg=-Wl,-rpath,$ORIGIN");
        // Desarrollo y tests: ruta absoluta solo en perfiles no release.
        if std::env::var("PROFILE").map(|p| p != "release").unwrap_or(true) {
            println!("cargo:rustc-link-arg=-Wl,-rpath,{}", lib_dir.display());
        }
    } else if os == "windows" {
        // OUT_DIR = target/<perfil>/build/lyra-<hash>/out → ejecutables en target/<perfil>.
        if let Some(profile_dir) = out_dir.ancestors().nth(3) {
            let dlls: Vec<&str> = package
                .files
                .iter()
                .copied()
                .filter(|f| f.ends_with(".dll"))
                .collect();
            copy_files(&lib_dir, profile_dir, &dlls)?;
            copy_files(&lib_dir, &profile_dir.join("deps"), &dlls)?;
        }
    }
    Ok(())
}

fn fetch_vosk(package: &VoskPackage, lib_dir: &Path) -> Result<(), String> {
    if package.files.iter().all(|f| lib_dir.join(f).is_file()) {
        return Ok(());
    }
    let url = format!(
        "https://github.com/alphacep/vosk-api/releases/download/v{VOSK_VERSION}/{}",
        package.asset
    );
    let mut bytes = Vec::new();
    ureq::get(&url)
        .call()
        .map_err(|e| format!("descarga de {url} falló: {e}"))?
        .into_reader()
        .take(256 * 1024 * 1024)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;

    let digest = hex(&Sha256::digest(&bytes));
    if digest != package.sha256 {
        return Err(format!(
            "SHA-256 de {} no coincide (esperado {}, obtenido {digest})",
            package.asset, package.sha256
        ));
    }

    let mut archive =
        zip::ZipArchive::new(io::Cursor::new(bytes)).map_err(|e| e.to_string())?;
    fs::create_dir_all(lib_dir).map_err(|e| e.to_string())?;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        // Solo el nombre base (evita zip-slip) y solo los archivos esperados.
        let Some(name) = Path::new(entry.name())
            .file_name()
            .and_then(|n| n.to_str())
            .map(str::to_owned)
        else {
            continue;
        };
        if !package.files.contains(&name.as_str()) {
            continue;
        }
        let tmp = lib_dir.join(format!("{name}.tmp"));
        let mut out = fs::File::create(&tmp).map_err(|e| e.to_string())?;
        io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
        fs::rename(&tmp, lib_dir.join(&name)).map_err(|e| e.to_string())?;
    }
    for f in package.files {
        if !lib_dir.join(f).is_file() {
            return Err(format!("{} no contiene {f}", package.asset));
        }
    }
    Ok(())
}

fn copy_files(from: &Path, to: &Path, files: &[&str]) -> Result<(), String> {
    fs::create_dir_all(to).map_err(|e| e.to_string())?;
    for f in files {
        let src = from.join(f);
        let dst = to.join(f);
        if !src.is_file() {
            return Err(format!("falta {}", src.display()));
        }
        let up_to_date = match (fs::metadata(&src), fs::metadata(&dst)) {
            (Ok(a), Ok(b)) => a.len() == b.len(),
            _ => false,
        };
        if !up_to_date {
            fs::copy(&src, &dst).map_err(|e| format!("{}: {e}", dst.display()))?;
        }
    }
    Ok(())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Copia `espeak-ng-data` compilado por `espeak-rs-sys` hacia `src-tauri/native/espeak-ng-data/`
/// para que Tauri lo incluya en `bundle.resources` (DEB/RPM/AppImage/MSI/NSIS).
/// Sin esta carpeta, `espeak-rs` falla en producción porque no existe la ruta del runner de build.
fn setup_espeak_data() -> Result<(), String> {
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").map_err(|e| e.to_string())?);
    let manifest_dir =
        PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").map_err(|e| e.to_string())?);
    // OUT_DIR = target/<perfil>/build/lyra-<hash>/out -> build_dir = target/<perfil>/build
    let Some(build_dir) = out_dir.ancestors().nth(2) else {
        return Err("no se pudo resolver target/<perfil>/build".to_string());
    };
    let Some(src_dir) = find_espeak_data_source(build_dir) else {
        return Err(format!(
            "no se encontró espeak-ng-data en {}",
            build_dir.display()
        ));
    };

    let dst_dir = manifest_dir.join("native").join("espeak-ng-data");
    let up_to_date = match (
        fs::metadata(src_dir.join("phontab")),
        fs::metadata(dst_dir.join("phontab")),
    ) {
        (Ok(a), Ok(b)) => a.len() == b.len() && dst_dir.join("es_dict").is_file(),
        _ => false,
    };
    if up_to_date {
        return Ok(());
    }

    let tmp_dir = manifest_dir.join("native").join("espeak-ng-data.tmp");
    if tmp_dir.exists() {
        let _ = fs::remove_dir_all(&tmp_dir);
    }
    copy_dir_recursive(&src_dir, &tmp_dir)?;
    if dst_dir.exists() {
        fs::remove_dir_all(&dst_dir).map_err(|e| e.to_string())?;
    }
    fs::rename(&tmp_dir, &dst_dir).map_err(|e| e.to_string())?;
    Ok(())
}

fn find_espeak_data_source(build_dir: &Path) -> Option<PathBuf> {
    let entries = fs::read_dir(build_dir).ok()?;
    let mut candidates: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        if !name.to_string_lossy().starts_with("espeak-rs-sys-") {
            continue;
        }
        let base = entry.path().join("out");
        for rel in ["share/espeak-ng-data", "build/espeak-ng-data"] {
            let dir = base.join(rel);
            let marker = dir.join("phontab");
            if marker.is_file() {
                let mtime = fs::metadata(&marker)
                    .and_then(|m| m.modified())
                    .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
                candidates.push((mtime, dir));
                break;
            }
        }
    }
    candidates.sort_by_key(|b| std::cmp::Reverse(b.0));
    candidates.into_iter().next().map(|(_, p)| p)
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("{}: {e}", dst.display()))?;
    for entry in fs::read_dir(src).map_err(|e| format!("{}: {e}", src.display()))? {
        let entry = entry.map_err(|e| e.to_string())?;
        let ty = entry.file_type().map_err(|e| e.to_string())?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else if ty.is_file() {
            fs::copy(&from, &to).map_err(|e| format!("{}: {e}", to.display()))?;
        }
    }
    Ok(())
}
