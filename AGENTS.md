# AGENTS.md

## What matters here

- This is a Tauri v2 + React 18 + TypeScript + Tailwind app. The UI boots from `src/main.tsx`; routes live in `src/pages/*`.
- Persistent app files live in `~/Documents/lyra/`. `verifyMainFolder()` creates the folder and the welcome file (`¡Bienvenid@ a Lyra!.txt`) on first run or when empty.
- `pnpm check` is the repo’s unified code validation gate running ESLint (`pnpm lint`), TypeScript typechecking (`pnpm typecheck`), and Rust Clippy (`pnpm lint:rust`).
- `pnpm test` executes the complete Node.js test suite (`tests/*.test.ts`).
- `pnpm run build` compiles TypeScript and creates the production web bundle.
- `pnpm run dev` starts Vite on port `1420`; Tauri expects that port.
- `pnpm run tauri build` is the full Rust build producing DEB, RPM, AppImage (Linux) and MSI (Windows).

## Repo-specific gotchas

- TypeScript is strict (`noUnusedLocals`, `noUnusedParameters`, `noFallthroughCasesInSwitch`), so avoid dead bindings and loose refactors.
- Tauri filesystem access is scoped to `$DOCUMENT/**/**`; keep file-path work inside the Documents folder and use `@tauri-apps/api/path` `join()` instead of string concatenation.

## Fedora / Linux build setup

Tauri v2 tiene soporte nativo para WebKitGTK 4.1. No necesita shims ni workarounds.

### Dependencias del sistema (Fedora)

```bash
sudo dnf install \
  webkit2gtk4.1-devel \
  gtk3-devel \
  glib2-devel \
  cairo-devel \
  gdk-pixbuf2-devel \
  atk-devel \
  pango-devel \
  openssl-devel \
  dbus-devel \
  alsa-lib-devel \
  pkg-config \
  gcc
```

### Build

```bash
pnpm run tauri build    # build completo (Rust + bundle deb, rpm y appimage)
pnpm run tauri dev      # desarrollo con hot-reload
```

> **Compatibilidad linuxdeploy en Fedora / Linux**: En distribuciones modernas (como Fedora Workstation), las bibliotecas de sistema usan reubicaciones relativas compactadas DT_RELR (`.relr.dyn`, sección ELF `0x13`). El binario `strip` interno de `linuxdeploy` no reconoce este formato y aborta el empaquetado de AppImage. El wrapper del proyecto (`scripts/tauri.js`) define automáticamente `NO_STRIP=true` y `APPIMAGE_EXTRACT_AND_RUN=1` en entornos Linux, además de autodetectar la clave de firma `~/.tauri/lyra.key`, garantizando que `pnpm run tauri build` compile y genere exitosamente todos los bundles sin errores.

## Code shape to expect

- React components in this repo commonly use default inline function exports.
- Shared UI/app logic is split across `src/components/`, `src/hooks/`, `src/store/`, and `src/utils/`.
- Existing repo guidance also lives in `CLAUDE.md`; trust package/config files over prose when they disagree.

## Menús contextuales compartidos (archivos y carpetas)

- **Referencia visual**: los menús contextuales y popups de los archivos son la referencia. Los componentes de carpetas se adaptan a ellos; nunca al revés. No debe existir una segunda implementación visual de la misma clase de componente.
- **Componentes compartidos**:
  - `src/components/ContextMenu.tsx`: menú contextual flotante (disparador de tres puntos + panel). Exporta `MenuItem` y `MenuSeparator`.
  - `src/components/InfoModal.tsx`: marco de las ventanas de información (archivos y carpetas) con `InfoRow` para las filas de datos.
  - `src/components/MoveItemDialog.tsx`: diálogo de movimiento para archivos y carpetas (`kind: "file" | "folder"`).
  - `src/utils/menuStyles.ts`: clases compartidas de panel, opción, separador y disparador.
  - `src/utils/menuPosition.ts`: posicionamiento puro del panel (volteado arriba/abajo y ajuste a los bordes del viewport).
- **Renderizado por portal**: el panel se monta con `createPortal` sobre `document.body` y posicionamiento `fixed`. Es obligatorio: dentro de las carpetas desplegadas el `overflow: hidden` de `Collapsible` y los contextos de apilamiento creados por `transform` recortan y ocultan el menú si se renderiza en línea.
- **Seguimiento del ancla**: mientras el menú está abierto sigue la posición del disparador (bucle `requestAnimationFrame` que **se detiene solo** tras dos mediciones consecutivas sin movimiento, más listeners de `scroll`/`resize` y un `ResizeObserver` sobre los ancestros), de modo que se mantiene pegado al desplazar la lista y durante las animaciones de expansión y contracción de carpetas. El bucle se cancela al cerrar o desmontar el menú y una posición idéntica no provoca re-renderizados.
- **Visibilidad del disparador de tres puntos**:
  - Archivos (`MenuFile`, `MenuPaperFile`): oculto por defecto (`opacity-0`), visible con `group-hover`, `group-focus-within` y `focus-visible`. No modifica el flujo ni las dimensiones de la fila.
  - Carpetas (`FolderMenu`): siempre visible, con el mismo estilo de disparador.
- **Acciones**. Los menús de carpeta reutilizan `Modal` para crear, renombrar y archivar, e `InfoModal` para información. Archivar una carpeta exige confirmación previa con `variant="danger"` y un texto adaptado. La opción «Archivar» usa el mismo hover rojo que los archivos. «Recuperar» abre `MoveItemDialog` para elegir el destino de cualquier nota o carpeta archivada.
- **Orden e iconos de las acciones**: todas las acciones llevan icono (incluida «Mover a…»). **«Información» es la primera opción** en los menús de archivos y carpetas activos, seguida de un separador; el resto de acciones conservan su orden relativo. En «Archivados» el menú no se modifica: mantiene Recuperar / Eliminar y no incluye «Información».
- **Temas**: los popups compartidos (`Modal`, `InfoModal`, `MoveItemDialog`, `CreateNoteDialog`, `FolderPicker`) adaptan colores a `isDay`; el tema oscuro conserva su aspecto original y el tema claro deja de usar superficies oscuras.
- **Reglas de negocio**. La carpeta virtual «Lyra» agrupa las notas sin carpeta. Se puede reordenar y anidar en el explorador junto con esas notas, que conservan sus rutas físicas. Está protegida contra archivado y eliminación. Archivados muestra cada carpeta archivada con todo su contenido. Si su padre sigue activo, la carpeta archivada se muestra como raíz visual con su ruta física original.

## Editor Debugging & Diagnostics System

- **Módulo logger**: `src/utils/editorDebug.ts` implementa `editorDebug`, un logger de alta resolución (`performance.now()`) para eventos (`EVENT`), cambios de selección (`STATE`), renders (`RENDER`) y transiciones (`TRANSITION`).
- **HUD visual**: `src/components/EditorDebugHUD.tsx` es un panel flotante que permite inspeccionar la selección y estado en vivo, además de guardar logs a disco con un clic.
- **Cómo activarlo**: En `src/components/TinyEditor.tsx`, descomentar las dos líneas señaladas:
  1. `// import EditorDebugHUD from "./EditorDebugHUD";`
  2. `{/* <EditorDebugHUD ... /> */}`
- **Exportación de logs**: Al presionar "Guardar Log" (o invocar `window.__lyraDebug.saveToFile()`), se genera el archivo `~/Documents/lyra/editor_debug.log`.

## Auto-Updates (Tauri Updater)

- **Plugins**: `tauri-plugin-updater` y `tauri-plugin-process` en Cargo y NPM.
- **Clave pública**: Registrada en `src-tauri/tauri.conf.json`.
- **Clave privada**: `~/.tauri/lyra.key`.
- **Script todo-en-uno de release**:
  ```bash
  pnpm newversion              # Incrementa patch (2.0.1 -> 2.0.2), compila, firma y sube el tag para generar el borrador
  pnpm newversion minor        # Incrementa minor (2.0.1 -> 2.1.0)
  pnpm newversion major        # Incrementa major (2.0.1 -> 3.0.0)
  pnpm newversion 2.0.5        # Versión explícita
  pnpm newversion --no-build   # Bump y tag rápido delegando la compilación a GitHub Actions
  ```
- **Compilar release manual con firma**:
  ```bash
  export TAURI_SIGNING_PRIVATE_KEY="$(cat ~/.tauri/lyra.key)"
  export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
  pnpm run tauri build
  ```
- **Publicación y validación multiplataforma**. La matriz de GitHub Actions sube los instaladores de Windows y Linux con sus firmas `.sig` a un borrador. El job `validate-release` ejecuta `node scripts/validate-release.js`, que verifica cada instalador con la clave pública del actualizador y adjunta `latest.json`. Tras un resultado correcto y las pruebas de actualización, el responsable de la versión publica el borrador desde GitHub. Para auditar una publicación existente en modo de solo lectura, instala `gh` y `minisign` y ejecuta `node scripts/validate-release.js vX.Y.Z --check-only`.

## Sección de Novedades (Changelog)

- **Sin formato Markdown**: Al agregar o redactar funcionalidades en la sección de novedades (`defaultChangelog` en `src/pages/Preferences.tsx` o notas de actualización de versiones para `lyra_release_notes`), **NO usar formato markdown** (evitar negritas `**texto**`, cursivas `*texto*`, enlaces `[texto](url)`, viñetas manuales, etc.).
- Las novedades se renderizan como texto plano directo en elementos `<li>{item}</li>` dentro de la interfaz; redactar siempre texto plano, simple y directo.

## Motor de Sincronización Google Drive y Protección Antiperdida

- **Arquitectura Backend**: Ubicado en `src-tauri/src/gdrive/` (`auth.rs`, `client.rs`, `sync.rs`, `types.rs`, `mod.rs`).
- **Comandos Tauri**:
  - `gdrive_sync_now`: Orquesta la sincronización bidireccional no bloqueante con trailing sync (`SYNC_QUEUED`).
  - `gdrive_cancel_sync`: Cancela cooperativamente el ciclo de respaldo activo (invocado por `performCloseFlush` al vencer el límite de 5 s al cerrar ventana).
  - `gdrive_delete_file`: Registra un tombstone persistente en `manifest.pending_deletions` antes de eliminar el archivo local, propagándolo inmediatamente a la papelera de Drive si hay conexión.
  - `gdrive_get_status`, `gdrive_start_auth`, `gdrive_logout`: Gestión de autenticación OAuth 2.0 PKCE.
- **Almacén Seguro y Alcance `fs`**:
  - `credential_store.rs` soporta oficialmente **Windows** (`windows-native`) y **Linux** (`sync-secret-service`). macOS queda explícitamente sin soporte en `Cargo.toml` y `SystemCredentialStore::entry` (no forma parte de la matriz oficial de releases).
  - `src-tauri/capabilities/migrated.json` aplica reglas `deny` explícitas en `fs:scope` sobre manifiestos, WAL y journals internos (`.gdrive_*`, `.lyra_backup_meta*`, `.lyra_local_delete*`, `.lyra_folder_id.json`, `.lyra_provenance*`, `.lyra_archive_state*`, `.workspaces.json`, `.workspace_meta.json`, `.migration_journal.json`) para protegerlos del webview, e incluye `core:window:allow-destroy` para el cierre tras `performCloseFlush`.
  - `.lyra_preferences.json` (`LYRA_PREFERENCES_BACKUP_FILE`) nunca genera copias de conflicto local en `backup.rs`; ante divergencia remota durante un respaldo, prevalecen las preferencias sanitizadas locales activas.
- **Regla Fundamental Antiperdida**: La eliminación de notas o de la carpeta `lyra` directamente en Google Drive NUNCA borra archivos locales. El motor des-papela (`untrash_file`) o regenera la copia remota.
- **Restauración y Reconciliación de Notas Des-papeladas en Drive**: Si el usuario des-papela en la web de Drive una nota previamente eliminada, el motor la sincroniza y descarga a local. Si ya existe una nota local recreada con el mismo nombre, la copia remota se descarga como archivo de conflicto único y se renombra en Drive para preservar ambas notas sin pérdida de información ni sobreescrituras.
- **Aislamiento Multi-Cuenta Google Drive**:
  - Manifiestos independientes por cuenta Google utilizando el identificador estable `sub` de Google UserInfo (con fallback a email sanitizado): `.gdrive_manifest_{account_key}.json`.
  - Aislamiento completo de tombstones (`pending_deletions`), mapeo de archivos y `drive_folder_id` entre cuentas.
  - Al cerrar sesión (`gdrive_logout`), las credenciales se eliminan pero los manifiestos y respaldos se conservan para permitir alternar cuentas sin re-descargas ni pérdida de estado.
  - Validación activa de `drive_folder_id`: se valida la carpeta antes de listar mediante `check_file_status`. Errores 404 o 403 provocan el descarte del ID obsoleto y la resolución/búsqueda de la carpeta de la cuenta activa sin perder notas ni abortar.
- **Estrategia 4 Híbrida de Bajo Consumo**:
  - Escaneo local optimizado con verificación rápida de `mtime` y `size` (evita computar MD5 o leer bytes innecesariamente).
  - Validación y reutilización de `drive_folder_id` con verificación de pertenencia a la cuenta activa.
  - Sincronización rezagada (*trailing sync*) para no descartar eventos concurrentes de guardado.
  - Reintentos con retroceso exponencial, jitter y soporte de cabecera `Retry-After` para errores 429 y 5xx.
  - Sincronización por foco de ventana con acelerador/throttle de 3 minutos.

---

## Formatos de Texto y Motor de Importación Externa

- **Extensiones Compatibles**: 25 extensiones de texto plano registradas en `src/utils/noteName.ts` y `src-tauri/src/gdrive/sync.rs` (`.txt`, `.md`, `.markdown`, `.json`, `.jsonc`, `.yaml`, `.yml`, `.toml`, `.ini`, `.cfg`, `.csv`, `.log`, `.html`, `.htm`, `.xml`, `.css`, `.scss`, `.js`, `.jsx`, `.ts`, `.tsx`, `.py`, `.rs`, `.sh`, `.sql`).
- **Regla de Visibilidad**: `.txt` y `.md` se ocultan en la lista de notas (`noteTitle`). Todas las demás extensiones técnicas y estructuradas se muestran completas (`config.json`, `script.py`) para evitar ambigüedades.
- **Vinculación Directa de Archivos Externos (`lyra-ext://`)**: Archivos abiertos externamente (doble clic del SO, "Abrir con" o Drag-and-Drop) fuera del workspace activo NO se copian a `~/Documents/lyra/`. Se validan en Rust (`src-tauri/src/importer.rs`: límite de 20 MB, sin bytes nulos/binarios, UTF-8 válido preservando BOM y EOL) y se vinculan en `~/Documents/lyra/.lyra_external_links.json` como `lyra-ext://<id>/<nombre>` (`src-tauri/src/external_links.rs`), editándose directamente sobre su ruta canónica original con guardado atómico y verificación de hash.
- **Protección del Editor Activo**: Si el usuario tiene cambios sin guardar en el editor activo al recibir un archivo externo, `flushActiveEditors()` en `src/utils/editorPersistence.ts` fuerza la persistencia atómica inmediata. Si la persistencia falla, la navegación se bloquea para evitar pérdidas de datos en memoria.
- **Instancia Única y Eventos del SO**: Administrado mediante `tauri-plugin-single-instance` (Windows/Linux) y `RunEvent::Opened` (macOS), emitiendo el evento `lyra://open-files` hacia `src/utils/fileImporter.ts`.

---

## Configuración de Aplicación Predeterminada

- **Arquitectura Backend**: Módulo Rust `src-tauri/src/default_app.rs` con comandos `open_default_apps_settings` y `get_platform_os`.
- **Estrategia Inteligente por Prioridades**:
  - *Linux (Prioridad 1 - Automática)*: Detecta el archivo `.desktop` instalado (`lyra.desktop`, `com.lyra.dev.desktop`, Flatpak, AppImage o Snap), comprueba el estado actual con `xdg-mime query default`, reporta idempotencia sin mutaciones si ya es default, o asocia y verifica exclusivamente los tipos MIME de `.txt` y `.md` (`text/plain`, `text/markdown`, `text/x-markdown`). Si Lyra no está registrada o falla, recurre a Prioridad 3 (`DefaultAppModal.tsx`).
  - *Windows 10/11 (Prioridad 2 - Ajustes Nativos)*: Respeta la integridad de `UserChoice` sin hacks de registro; solicita abrir `ms-settings:defaultapps` mediante argumentos constantes inmutables (`cmd /C start "" "ms-settings:defaultapps"`). Si falla, recurre a Prioridad 3.
  - *macOS (Prioridad 3 - Instrucciones Finder)*: Dado que las APIs de Launch Services para modificar asociaciones por tipo están obsoletas y restringidas en macOS 12+, y Ajustes del Sistema no cuenta con panel por extensión, guía con los 4 pasos nativos del Finder («Obtener información» [Cmd+I] > «Abrir con: Lyra» > «Cambiar todo...»).
- **Consulta de Estado Real y Comportamiento del Botón**:
  - En `src/pages/Preferences.tsx`, diseño unificado en fila con botón «Configurar». Subtítulo eliminado.
  - Al entrar o ganar foco, consulta el estado real en el SO mediante `get_default_app_status`.
  - Si Lyra ya es la predeterminada para ambos formatos (`all_default`), el botón se deshabilita automáticamente.
  - Si la asociación es parcial o nula, permanece habilitado.
  - En plataformas con estado desconocido (`unknown` como Windows o macOS), se muestra habilitado inicialmente, se deshabilita tras el primer clic durante la visita a Preferencias para evitar ejecuciones repetidas, y se rehabilita de forma efímera al salir y reingresar.
- **Apertura de Archivos Internos vs Externos (Anti-Duplicados)**:
  - Backend Rust `is_internal_lyra_file` detecta canónicamente si la ruta reside dentro del workspace activo (`~/Documents/lyra/workspaces/<id>/`).
  - Archivos internos: se abren directamente sin crear copias y sin renombrar. Si la nota ya está abierta en el editor activo, se recarga desde disco si hubo cambios externos (`handleExternalFileChange`); si el editor estaba desmontado, se relee con `open_note_identity` para refrescar contenido y `physicalHash`.
  - Archivos externos: se vinculan directamente en `.lyra_external_links.json` (`lyra-ext://`) sin copiarlos al workspace, editando siempre el archivo original.

---

## Riesgos Conocidos y Observabilidad (Auditoría de Logs)

- **Bajo — Procedencia**: Un fallo en `record_local_write` (`save_note_atomic`, `create_local_note`, `import_paths`) no impide guardar la nota física en disco, pero tampoco se comunica al usuario en release (retorna `Ok` sin toast ni error visual). La reconciliación de autorización queda postergada al escaneo en los siguientes ciclos de Google Drive.
- **Mitigado — Explorador**: `list_notes` (`list_note_files_with_stats_at`) ya no omite en silencio entradas inaccesibles: los directorios o entradas ilegibles, los nombres no UTF-8 y los fallos de `file_type` se informan en `listing.warnings`, que el frontend muestra como alerta en `ListFiles.tsx` (`folderListingWarnings`).
- **Preferencias**: `.preferences.json` se escribe desde el webview (sin renombrado atómico). Cada guardado escribe antes una copia completa en `.preferences.json.bak`; si al iniciar el archivo principal está vacío o dañado, se conserva en `.preferences.corrupt.json` y se restaura desde la copia (`readPreferencesWithRecovery` en `src/utils/persistentPreferences.ts`).

---

## Arranque minimizado para pruebas automatizadas

- La variable de entorno `LYRA_START_MINIMIZED=1` hace que la ventana principal de Lyra arranque **minimizada y sin robar foco** (se muestra minimizada en la barra de tareas). Cualquier valor distinto de `""`/`"0"` activa el modo.
- Alcanza a los caminos de revelado inicial (`show_main_window` y el fallback de `main.rs`). Las aperturas explícitas por el usuario (segundo lanzamiento vía single-instance, «Abrir con» / doble clic de archivo) siempre traen la ventana al frente.
- Cuando lances la app para pruebas (`pnpm tauri dev`, binario de prueba, etc.), usa `LYRA_START_MINIMIZED=1 pnpm run tauri dev` para no interrumpir al usuario con popups en pantalla.
- Implementado en `src-tauri/src/main.rs` (`start_minimized` / `reveal_main_window`, comando `is_start_minimized`) y en `src/utils/window.ts` (fallback del frontend).

## Diseño UI y uso de Impeccable

- El proyecto cuenta con contexto de producto y diseño en `PRODUCT.md` y `DESIGN.md`, y con la skill `impeccable` en `.agent/skills/impeccable/SKILL.md` (más hooks en `.agents/hooks.json`).
- **Cuándo usar `impeccable`**: en cualquier tarea que cree, modifique, audite o corrija interfaz de usuario (`src/pages/*`, `src/components/*`, `src/styles.css`, `tailwind.config.js`).
  1. Cargar `.agent/skills/impeccable/SKILL.md` y ejecutar `.agent/skills/impeccable/scripts/impeccable context` una vez por sesión para cargar `PRODUCT.md` y `DESIGN.md`.
  2. Elegir el playbook adecuado según el objetivo:
     - `audit` (+ `.agent/skills/impeccable/scripts/impeccable detect src`): detectar fallos de contraste, accesibilidad (`focus-visible`, `aria-label`), theming (`isDay` / `html.light` / `html.dark`) o clases inválidas.
     - `critique`: evaluar jerarquía visual, densidad y usabilidad de una vista o flujo.
     - `polish` (cargando `reference/craft-floor.md`): pasada final de consistencia antes de entregar cambios de UI.
     - `harden`: validar textos largos, rutas profundas, desbordamientos y estados de error/vacío.
     - `layout` / `typeset`: ajustar ritmo, espaciado, alineación y escala tipográfica.
     - `shape`: planificar UX/UI antes de implementar una vista o flujo nuevo.
     - `document`: sincronizar `DESIGN.md` si cambian tokens, componentes compartidos o reglas visuales.
  3. **Restricciones del sistema**: usar Tailwind CSS v3 (`shadow-sm`, `backdrop-blur-sm`; nunca `shadow-xs` ni `backdrop-blur-xs`) y respetar los tokens de `src/styles.css` y las reglas de `AGENTS.md`.

## Dictado por Voz Offline (`cpal` + Vosk)

- **Arquitectura Backend (`src-tauri/src/voice/`):**
  - `mod.rs`: Define `VoiceState`, el trait `SpeechEngine` (para mantener desacoplado el motor Vosk de un eventual reemplazo por Sherpa-ONNX) y el comando `get_voice_backend_info`.
  - `models.rs`: Catálogo fijo para `es` (`vosk-model-small-es-0.42`) y `en` (`vosk-model-small-en-us-0.15`) en `app_data_dir()/voice-models/<lang>/`. Cero descargas automáticas; comandos `get_voice_models_status`, `download_voice_model`, `cancel_voice_model_download` y `delete_voice_model` (con progreso `lyra://voice-model-progress`, límite de descarga `max_download_bytes` igual a `2x` del tamaño esperado, verificación SHA-256 fija, extracción anti zip-slip, rename atómico y barrido inicial `sweep_orphan_temp_entries` de `.staging-*`/`.old-*`/`.tmp*`).
  - `dictation.rs`: Captura de micrófono con `cpal` y `AudioResampler` continuo a 16 kHz mono PCM16, canal acotado (`sync_channel(64)`) desde el callback de audio y hilo dedicado con `VoskEngine`. Comandos `start_dictation` y `stop_dictation` (con `STOP_JOIN_TIMEOUT` de 2 s para no bloquear el cierre de ventana si el driver de audio se cuelga); eventos `lyra://voice-partial`, `lyra://voice-final` y `lyra://voice-state`. Se detiene automáticamente al eliminar el modelo activo o al cerrar/destruir la ventana principal.
- **Empaquetado nativo (`src-tauri/build.rs`, `tauri.linux.conf.json`, `tauri.windows.conf.json`):** Descarga `libvosk` (`0.3.45`) a `OUT_DIR` con SHA-256 fijo (o desde `LYRA_VOSK_DIR` sin red), configura `rpath` en Linux y copia las librerías nativas a `src-tauri/native/` para `bundle.resources`.
- **Frontend:**
  - `src/utils/voiceDictation.ts` y `src/hooks/useVoiceDictation.ts`: Suscripción a eventos, persistencia de idioma (`lyra-voice-lang`), formateo de inserción inteligente y mapeo de errores i18n (`voice.*` en `es.ts` y `en.ts`).
  - `src/components/EditorToolsPopover.tsx` + `src/components/TinyEditor.tsx`: Popover unificado en esquina discreta (vista Markdown + dictado por voz con `ES`/`EN` y descarga opcional por idioma), escritura en vivo del texto parcial en el `<textarea>` rastreado por `dictationAnchorRef`, consolidación final con `document.execCommand("insertText")` preservando `Ctrl+Z`, `displayRef` y `scrollTop`, y atajo `Ctrl+M`.
  - `src/components/VoiceModelsSection.tsx` + `src/pages/Preferences.tsx`: Gestión individual de modelos en Preferencias (General).

## Post-Task: Auto-Doc Sync

After completing any task with significant changes (architecture, conventions, commands, dependencies, API, schema, auth, env vars), load the `docs-autosync` skill and follow its instructions to sync project documentation.
