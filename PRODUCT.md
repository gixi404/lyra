# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Desktop users (**Linux** and **Windows** in official releases) writing, organizing, and editing plain-text and Markdown notes locally who want a fast, distraction-free workspace with full control over their files on disk.

## Product Purpose

Lyra is a Tauri v2 + React desktop note-taking and writing application centered on local-first plain-text files stored in `~/Documents/lyra/`. It provides a clean file/folder explorer, an uncluttered writing editor with configurable typography, paragraph focus, spellchecking, offline voice dictation (`es`/`en`), safe external file import, archive/recovery workflows, and silent Google Drive backup.

## Positioning

Local-first plain-text and Markdown editor where `~/Documents/lyra/` is the single source of truth on disk—supporting 25 plain-text/code formats without lock-in, atomic writes, and anti-data-loss protections.

## Operating Context

- Desktop app built with Tauri v2 (WebKitGTK on Linux, WebView2 on Windows) + React 18 + TypeScript + Tailwind CSS v3.
- Persistent workspace lives in `~/Documents/lyra/`, with `.preferences.json` / `.global_preferences.json` (and `.bak` recovery) for user settings, plus `.lyra_preferences.json` for sanitized Drive sync.
- Supports single-instance OS file opening ("Abrir con" / double-click / drag-and-drop) without mutating external source files.
- Supports light ("Día") and dark ("Noche") themes following system preference or explicit user selection.

## Capabilities and Constraints

- Strict TypeScript (`noUnusedLocals`, `noUnusedParameters`, `noFallthroughCasesInSwitch`), ESLint (`--max-warnings 0`), and Rust Clippy (`-D warnings`) enforced via `pnpm check`.
- Tauri filesystem access is scoped to `$DOCUMENT/lyra/**` with explicit `fs:scope deny` rules in `src-tauri/capabilities/migrated.json` protecting internal Drive manifests, WAL, and journals (`.gdrive_*`, `.lyra_backup_meta*`, `.lyra_local_delete*`, `.lyra_provenance*`, etc.) from the webview; paths must use `@tauri-apps/api/path` `join()`.
- Context menus and shared popups must render via `createPortal` onto `document.body` so `Collapsible` overflow and transforms never clip them.
- Virtual "Lyra" folder groups root-level notes and is protected from archival and deletion.
- Changelog / release notes in Preferences must remain plain text (no Markdown formatting).

## Brand Commitments

- Name: **Lyra**
- Language: Bilingual UI copy in **Spanish** and **English** (`src/i18n/es.ts`, `src/i18n/en.ts`) across navigation, preferences, modals, and notifications.
- Visual identity: Calm, distraction-free writing surface paired with Lyra's sky-blue accent (`#70C9F4`) and soft coral danger (`#F07575`) palette across both dark and light themes.

## Product Principles

1. **Local files first:** User notes on disk are always the primary source of truth; sync and imports never silently overwrite or lose data.
2. **Quiet, focused writing:** Keep chrome minimal so the editor and note list stay legible and calm in both light and dark environments.
3. **Shared, consistent surfaces:** Files, folders, and modals reuse unified components (`ContextMenu`, `InfoModal`, `MoveItemDialog`, `Modal`) rather than inventing one-off UI variants.
4. **Accessible by default:** Maintain WCAG AA contrast in both themes and clear keyboard focus indicators across all interactive controls.

## Accessibility & Inclusion

- WCAG AA contrast ratios explicitly maintained for accent/danger text on light surfaces (`--color-accent-text` `#056391`, `--color-danger-text` `#A92B35`) and dark surfaces (`--color-accent` `#70C9F4`, `--color-danger` `#F07575`).
- Full keyboard navigation with `focus-visible` rings, Escape-to-close dialogs, and `prefers-reduced-motion` support (`motion-reduce:transition-none`).
