# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Lyra is a focused writing application built with Tauri v2, React 18, TypeScript, and Tailwind CSS. It's a distraction-free text editor that stores files locally in the user's Documents folder (`Documents/lyra/`). The app works offline and supports bilingual content (Spanish/English).

## Build & Development Commands

**Development:**
```bash
pnpm run dev            # Vite dev server (port 1420)
pnpm run tauri dev      # Tauri dev mode (use LYRA_START_MINIMIZED=1 for automated tests)
```

**Validation & Tests:**
```bash
pnpm check              # ESLint (--max-warnings 0), TypeScript (tsc), and Rust Clippy (-D warnings)
pnpm test               # Node.js test suite (tests/*.test.ts)
cargo test --manifest-path src-tauri/Cargo.toml
pnpm run build          # Production web bundle
```

**Production build:**
```bash
pnpm run tauri build    # Builds DEB/RPM/AppImage (Linux) and MSI/NSIS EXE (Windows)
```

**Automated Release & Auto-Update:**
```bash
pnpm newversion         # Bumps patch (2.0.1 -> 2.0.2), builds, signs, tags, and creates GitHub Release
pnpm newversion minor   # Bumps minor (2.0.1 -> 2.1.0)
pnpm newversion major   # Bumps major (2.0.1 -> 3.0.0)
pnpm newversion 2.0.5   # Specific version
```

## Architecture

### Frontend Structure

**State Management (Zustand):**
- `configStore.ts`: UI configuration (paper menu, spellcheck, header visibility, theme ticks)
- `fileStore.ts`: File management (file list, selected file, edit state)
- `searchStore.ts`: Search, sort and filter functionality
- `syncStore.ts`: Silent Google Drive backup state, 2 min debounce / 10 min cap, and 5 s `onCloseRequested` flush (`performCloseFlush`)
- `toastStore.ts`: In-app notification toast alerts

**Core Hooks:**
- `useFile.ts`: File operations via Tauri APIs (CRUD operations across 25 supported plain-text/code formats)
- `useStorage.ts`: LocalStorage wrapper for user preferences and reactivity
- `usePreferences.ts`: Manages theme, font, alignment, spellcheck, and display settings
- `useSpellcheck.ts`: Offline spellchecking integration with LRU `suggestionCache.ts`
- `useVoiceDictation.ts`: Offline streaming voice dictation (`es`/`en`) and model download lifecycle

**Pages:**
- `List.tsx`: File list view with search, sort, folder explorer, and modal actions
- `FileContent.tsx`: Plain text editor view with auto-save, FIFO write queue, and draft recovery
- `Preferences.tsx`: Settings (theme, font, alignment, paragraph focus, Drive backup, voice models, changelog)

**Key Components:**
- `TinyEditor.tsx`: Controlled textarea editor component with Zen-mode auto-hide, search/replace, spellcheck popover, voice live insertion, and caret scrolling
- `EditorToolsPopover.tsx`: Unified top-right popover for Markdown preview and offline voice dictation (`Ctrl+M`)
- `DriveBackupSection.tsx` / `DriveConnectionModal.tsx`: Minimal Google Drive backup connection UI
- `VoiceModelsSection.tsx`: Per-language (`es`/`en`) Vosk model management in Preferences
- `EditorDebugHUD.tsx`: Floating on-screen diagnostic HUD for inspecting events, selection, and paragraph focus transitions (commented out by default in `TinyEditor.tsx`)
- `SearchReplaceModal.tsx`: In-editor search and replace modal with case-sensitivity matching
- `ContextMenu.tsx` / `InfoModal.tsx` / `MoveItemDialog.tsx`: Shared portal-rendered menus and modals for files and folders

**Key Utilities:**
- `updater.ts`: Handles automatic background and manual update checks via `@tauri-apps/plugin-updater` and `@tauri-apps/plugin-process`.
- `editorDebug.ts`: High-resolution telemetry logger (`editorDebug`), attaches to `window.__lyraDebug` and exports logs to `~/Documents/lyra/editor_debug.log`
- `persistentPreferences.ts`: Disk persistence with `.bak` recovery and sanitized `.lyra_preferences.json` backup export (`PERSISTENT_KEYS` excludes tokens, machine paths, and local markers)
- `helpers.ts` / `noteName.ts`: File validation, 25 supported plain-text extensions, reserved names protection, theme management, main folder initialization
- `consts.ts`: Application constants (pages, themes, text sizes, base directory)
- `src/i18n/es.ts`, `src/i18n/en.ts`: Bilingual translations (ES/EN)

### Backend (Tauri)

**Rust Modules (`src-tauri/src/`):**
- `gdrive/` (`auth.rs`, `credential_store.rs`, `client.rs`, `scanner.rs`, `backup.rs`, `restore.rs`, `sync.rs`, `journal.rs`, `mod.rs`): OAuth 2.0 PKCE + OIDC verification, native keyring storage (Windows/Linux), WAL crash recovery, and anti-data-loss Google Drive sync.
- `voice/` (`mod.rs`, `models.rs`, `dictation.rs`): Offline streaming dictation via `cpal` + `vosk` (`libvosk`), SHA-256 verified per-language model downloads with zip-slip protection, and non-blocking `STOP_JOIN_TIMEOUT` shutdown.
- `spellcheck.rs`, `folders.rs`, `importer.rs`, `default_app.rs`, `native_updater.rs`, `pdf_export.rs`, `workspace.rs`, `drafts.rs`, `local_identity.rs`.
- **Capabilities (`src-tauri/capabilities/migrated.json`)**: Scoped to `$DOCUMENT/lyra/**` with explicit `fs:scope deny` rules protecting internal `.gdrive_*` / `.lyra_*` manifests and journals from the webview, plus `core:window:allow-destroy` for close flush.

**File Storage:**
- Base directory: User's Documents folder
- Main folder: `Documents/lyra/`
- File formats: 25 plain-text and code extensions (`.txt`, `.md`, `.json`, `.yaml`, `.ts`, `.py`, `.rs`, etc.; `.txt` and `.md` hide their suffix in the list view)
- Auto-creates welcome file on first run (language-dependent)

### Routing

Uses React Router v6 with View Transitions API for smooth page transitions. All navigation goes through `helpers.navigation()` function which wraps `startViewTransition`.

### Styling

- Tailwind CSS with custom configuration
- Theme system: "sunny-day" (light), "clear-nigth", "dark-nigth" (dark variants)
- Font options: IA Writer Duo, Sarabun
- Responsive design with mobile support

### Text Editor

- **Native `<textarea>`**: Plain text editor
- **Features**: Auto-save, word count, theme-aware
- **Customization**: Respects user preferences (font size, alignment, opacity, letter spacing)

## Important Technical Details

**TypeScript Configuration:**
- Strict mode enabled
- No unused locals/parameters allowed
- Target: ES2020
- Module resolution: bundler

**Component Export Pattern:**
All React components use default inline function exports:
```typescript
export default function ComponentName(): Component {
  // component logic
}
```

**File Operations:**
All file operations use `BASE_DIRECTORY.Document` and work with relative paths inside `MAIN_FOLDER` constant. Files are automatically suffixed with `.txt`.

**Keyboard Shortcuts:**
Implemented with native window keyboard event listeners. Commands include fullscreen toggle, text size adjustment, undo/redo, and search.

**Error Handling:**
The `verifyMainFolder()` function in `helpers.ts` initializes the main folder and creates a welcome file on first run. Errors must be typed as `unknown` and checked with `instanceof Error`.

## Common Patterns

**Zustand Store Usage:**
```typescript
const { stateVar, setStateVar } = storeInstance();
```

**File Path Construction:**
Always use Tauri's `join()` function from `@tauri-apps/api/path` to construct paths:
```typescript
const pathFile: string = await join(MAIN_FOLDER, `${fileName}.txt`);
```

**Navigation:**
```typescript
const { goTo } = navigation();
goTo(PAGES.list); // with view transition
```

**Notifications:**
```typescript
notification("success", "Message"); // or "error"
```

## Build Configuration

**Vite:**
- Dev server on port 1420 (strict)
- React plugin with automatic JSX transform

**Tauri Bundle:**
- Targets: `.AppImage`, `.deb`, `.rpm` (Linux) and `.msi` / `.exe` (Windows), bundling `resources/dictionaries/*` and native `libvosk` (`libvosk.so` / `libvosk.dll`)
- Spanish language for Windows installers
- Custom dialog/banner images in `src-tauri/assets/`
- Includes silent webview installation

## Auto-Updates (Tauri Updater)

Lyra uses the official Tauri v2 Updater (`tauri-plugin-updater` and `@tauri-apps/plugin-updater`):
- **Endpoint**: `https://github.com/gixi404/lyra/releases/latest/download/latest.json`
- **Signing Key**: Public key configured in `src-tauri/tauri.conf.json`. Private key generated at `~/.tauri/lyra.key`.
- **Workflow**:
  - Silent automatic check 3s after startup in `src/main.tsx`.
  - Manual button in `src/pages/Preferences.tsx`.
  - Updates download in the background and notify the user before restarting with `@tauri-apps/plugin-process`.
- **Building signed releases**:
  ```bash
  export TAURI_SIGNING_PRIVATE_KEY="$(cat ~/.tauri/lyra.key)"
  export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
  pnpm run tauri build
  ```

## Sección de Novedades (Changelog)

- Al agregar o redactar funcionalidades en la sección de novedades (`defaultChangelog` en `src/pages/Preferences.tsx` o notas de actualización de versiones):
  - **No usar formato markdown** (evitar negritas `**texto**`, cursivas `*texto*`, enlaces `[texto](url)`, viñetas manuales, etc.).
  - Los ítems se renderizan como texto plano directamente dentro de la lista de novedades (`<li>{item}</li>`). Redactar siempre texto plano simple y limpio.

## Editor Diagnostics & Debugging

The repository includes a telemetry and live HUD system for diagnosing cursor, caret, and paragraph focus behaviors:
- **Module**: `src/utils/editorDebug.ts` records `[EVENT]`, `[STATE]`, `[RENDER]`, and `[TRANSITION]` with millisecond timestamps.
- **HUD Component**: `src/components/EditorDebugHUD.tsx` renders an on-screen collapsible HUD with live metrics and file export.
- **Enabling HUD**: In `src/components/TinyEditor.tsx`, uncomment the import `// import EditorDebugHUD from "./EditorDebugHUD";` and the JSX `<EditorDebugHUD ... />`.
- **Exporting Logs**: Click "Guardar Log" in the HUD, or execute `window.__lyraDebug.saveToFile()` in the browser devtools. The log file is written directly to `~/Documents/lyra/editor_debug.log`.

**Rust Release Profile:**
Optimized for size: LTO enabled, panic=abort, opt-level="z", symbols stripped.

## UI Design & Impeccable Workflow

- Product and visual design context live in `PRODUCT.md` and `DESIGN.md`; the `impeccable` skill is installed at `.agent/skills/impeccable/SKILL.md`.
- For any UI task (`src/pages/*`, `src/components/*`, `src/styles.css`, `tailwind.config.js`), load `impeccable` (`impeccable context`), respect `PRODUCT.md`/`DESIGN.md`, and apply the matching command playbook when appropriate: `audit` (a11y, contrast, theming, `impeccable detect src`), `critique` (UX hierarchy), `polish` (final UI pass with `craft-floor.md`), `harden` (overflow/edge cases), `layout`/`typeset` (spacing/type), `shape` (new UI planning), or `document` (update `DESIGN.md` when tokens/patterns change).
