import { BaseDirectory } from "@tauri-apps/plugin-fs";

const BASE_DIRECTORY: { baseDir: BaseDirectory } = { baseDir: BaseDirectory.Document };

const MAIN_FOLDER: string = "lyra";

const PAGES: Pages = {
  list: "/",
  file: "/file",
  preferences: "/preferences",
  quickNote: "/quick-note",
};

const THEMES: Themes = {
  auto: "auto",
  clearNigth: "clear-nigth",
  darkNigth: "dark-nigth",
  Day: "sunny-day",
};

const TEXT_SIZES: TextSizes = {
  sm: "15px",
  md: "16px",
  lg: "18px",
  xl: "20px",
  xxl: "22px",
  xxxl: "24px",
};

const TEXT_ALIGNS: AlignsText = {
  start: "text-start",
  center: "text-center",
  end: "text-right",
};

const WELCOME_ES: string = "¡Bienvenid@ a Lyra!.txt";

const INTRO_ES: string = `¡Bienvenid@ a Lyra!

Lyra es tu espacio minimalista para escribir, organizar ideas y mantener tus notas siempre a mano, sin distracciones ni configuraciones complejas.

Primeros pasos y funciones principales:

• Notas rápidas (CTRL+ALT+N): captura una idea al instante en una ventana flotante sin tener que abrir Lyra. Puedes personalizar este atajo en Preferencias y activar el inicio automático con el equipo para tenerlo siempre disponible.
• Búsqueda global (CTRL+SHIFT+F): encuentra cualquier palabra o frase en segundos dentro de todos tus archivos y salta directo a la línea exacta.
• Enlaces entre notas: escribe doble corchete para conectar tus textos entre sí, por ejemplo: [[Mi próxima idea]].
• Respaldo automático en Google Drive: conecta tu cuenta en Preferencias para mantener una copia de seguridad silenciosa y automática de tus notas en la nube.
• Vista previa de Markdown: alterna con un clic entre la escritura limpia y la vista formateada de tus documentos .md.
• Dictado por voz: escribe hablando directamente al micrófono cuando prefieras dictar tus ideas.
• Archivos a tu medida: crea notas y documentos con la extensión que necesites (.md, .txt, .json, etc.), con corrección ortográfica integrada y tema día o noche.

Consejo rápido:
Puedes cambiar la carpeta donde se guardan tus notas, ajustar el tema o revisar todos los atajos de teclado desde el menú de Preferencias.

¡Que disfrutes escribiendo!`;

const INTRO_EN: string = `Welcome to Lyra!

Lyra is your minimalist space to write, organize ideas, and keep your notes always within reach, without distractions or complex setup.

Getting started & key features:

• Quick Notes (CTRL+ALT+N): capture an idea instantly in a floating window without opening Lyra. You can customize this shortcut in Preferences and enable launch at startup so it is always ready.
• Global Search (CTRL+SHIFT+F): find any word or phrase in seconds across all your files and jump straight to the exact line.
• Note Linking: use double brackets to connect your notes together, for example: [[My next idea]].
• Automatic Google Drive Backup: connect your account in Preferences to keep a silent, automatic cloud backup of your notes.
• Markdown Preview: switch with a single click between clean writing and the formatted preview of your .md documents.
• Voice Dictation: write by speaking directly into your microphone whenever you prefer to dictate your thoughts.
• Flexible File Types: create notes and documents with any extension you need (.md, .txt, .json, etc.), with built-in spell checking and day or night themes.

Quick tip:
You can change your notes folder, switch themes, or review all keyboard shortcuts anytime from Preferences.

Happy writing!`;

function getIntroText(lang?: string): string {
  return lang === "en" ? INTRO_EN : INTRO_ES;
}

export {
  BASE_DIRECTORY,
  getIntroText,
  INTRO_EN,
  INTRO_ES,
  MAIN_FOLDER,
  PAGES,
  TEXT_ALIGNS,
  TEXT_SIZES,
  THEMES,
  WELCOME_ES,
};

interface TextSizes {
  sm: string;
  md: string;
  lg: string;
  xl: string;
  xxl: string;
  xxxl: string;
}

interface AlignsText {
  start: string;
  center: string;
  end: string;
}

interface Pages {
  list: string;
  file: string;
  preferences: string;
  quickNote: string;
}

interface Themes {
  auto: string;
  clearNigth: string;
  darkNigth: string;
  Day: string;
}
