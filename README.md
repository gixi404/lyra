# Lyra

Un editor de texto minimalista, local-first y sin distracciones, construido con Tauri v2, React 18, TypeScript y Tailwind CSS.

![image](assets/preview-1.png)

![image](assets/preview-2.png)

## Funcionalidades principales

- **Local-first sin lock-in:** tus notas viven en `~/Documents/lyra/` con soporte para 25 formatos de texto plano y código (`.txt`, `.md`, `.json`, `.yaml`, `.ts`, `.py`, `.rs`, etc.) y vista previa Markdown.
- **Editor minimalista:** tipografías configurables, enfoque por párrafo, modo Zen, partículas al escribir, búsqueda/reemplazo y corrector ortográfico integrado.
- **Dictado por voz offline:** reconocimiento en streaming (`cpal` + Vosk) en español e inglés con descarga opcional por idioma.
- **Respaldo automático en Google Drive:** sincronización silenciosa con OAuth 2.0 PKCE + OIDC, almacenamiento de credenciales en el llavero nativo (Windows y Linux), WAL de recuperación ante fallos y protección antiperdida.
- **Bilingüe y tematizado:** interfaz completa en español e inglés con temas Día y Noche.

## Desarrollo y validación

```bash
pnpm install
pnpm run dev            # Vite (puerto 1420)
pnpm run tauri dev      # App Tauri con hot-reload (usa LYRA_START_MINIMIZED=1 para pruebas)
pnpm check              # ESLint (--max-warnings 0) + TypeScript + cargo clippy (-D warnings)
pnpm test               # Suite Node.js (tests/*.test.ts)
cargo test --manifest-path src-tauri/Cargo.toml
pnpm run tauri build    # Bundles de producción (.AppImage/.deb/.rpm en Linux, .msi/.exe en Windows)
```


