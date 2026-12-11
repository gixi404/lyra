import { getFileBaseName, isReservedWindowsFileName } from "./noteName.ts";
import { resolvePhysicalSegment } from "./visibleNames.ts";

export type QuickNoteExtension = ".txt" | ".md";

export interface QuickNoteFileNameOptions {
  extension?: QuickNoteExtension;
  now?: Date;
  fallbackPrefix?: string;
}

export interface QuickNoteResolvedNames {
  physicalFileName: string;
  visibleFileName: string;
}

const MAX_WORDS = 3;
const MAX_TITLE_LENGTH = 60;
// eslint-disable-next-line no-control-regex
const INVALID_OR_PUNCTUATION_CHARS = /[<>:"/\\|?*\x00-\x1f.,;:!?¿¡()[\]{}'"´`~@#$%^&+=—–…•·*_]/g;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * Formatea una fecha local como `HH:MM DD/MM/AA` (hora 24h y año de 2 dígitos).
 */
export function formatQuickNoteTimestamp(date: Date): string {
  const hours = pad2(date.getHours());
  const minutes = pad2(date.getMinutes());
  const day = pad2(date.getDate());
  const month = pad2(date.getMonth() + 1);
  const shortYear = pad2(date.getFullYear() % 100);
  return `${hours}:${minutes} ${day}/${month}/${shortYear}`;
}

/**
 * Extrae las primeras 3 palabras limpias del contenido escrito, eliminando signos
 * de puntuación y caracteres prohibidos en Windows/Linux. Devuelve "" si no hay
 * al menos una palabra válida o si resulta en un nombre reservado de Windows.
 */
export function sanitizeQuickNoteTitle(content: string): string {
  const cleaned = content
    .replace(INVALID_OR_PUNCTUATION_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return "";

  const words = cleaned
    .split(" ")
    .map(w => w.replace(/^[.-]+|[.-]+$/g, ""))
    .filter(w => w.length > 0)
    .slice(0, MAX_WORDS);

  if (words.length === 0) return "";

  let title = words.join(" ");
  if (title.length > MAX_TITLE_LENGTH) {
    title = title.slice(0, MAX_TITLE_LENGTH).replace(/[.\s]+$/g, "");
  }

  if (!title || isReservedWindowsFileName(title)) {
    return "";
  }

  return title;
}

/**
 * Genera el título visible exacto `<3 palabras> <HH:MM> <DD/MM/AA>.<ext>` y
 * resuelve un nombre físico seguro y único en la raíz del workspace (sin `/` ni `:`
 * para evitar subcarpetas accidentales o fallos en NTFS/APFS/ext4).
 */
export function generateQuickNoteNames(
  content: string,
  existingFiles: readonly string[],
  options: QuickNoteFileNameOptions = {}
): QuickNoteResolvedNames {
  const extension: QuickNoteExtension = options.extension === ".md" ? ".md" : ".txt";
  const now = options.now ?? new Date();
  const fallbackPrefix = (options.fallbackPrefix ?? "Nota rápida").trim() || "Nota rápida";

  const titleFromContent = sanitizeQuickNoteTitle(content);
  const titlePart = titleFromContent || fallbackPrefix;
  const visibleFileName = `${titlePart} ${formatQuickNoteTimestamp(now)}${extension}`;

  const rootExistingSegments = existingFiles
    .filter(file => !file.replace(/\\/g, "/").includes("/"))
    .map(file => getFileBaseName(file));

  const { physical, visible } = resolvePhysicalSegment({
    visibleSegment: visibleFileName,
    kind: "file",
    parentDir: "",
    existingPhysicalSegments: rootExistingSegments,
  });

  const safePhysical = physical.replace(/[/\\]/g, "");
  return {
    physicalFileName: safePhysical,
    visibleFileName: visible,
  };
}

/**
 * Devuelve el nombre de archivo físico seguro y único en la raíz del workspace.
 */
export function generateQuickNoteFileName(
  content: string,
  existingFiles: readonly string[],
  options: QuickNoteFileNameOptions = {}
): string {
  return generateQuickNoteNames(content, existingFiles, options).physicalFileName;
}

export interface OpenMainFromQuickNoteDeps {
  content: string;
  saveQuickNote: () => Promise<void>;
  openMainWindow: () => Promise<void>;
}

/**
 * Coordina la apertura de la ventana principal desde Quick Note:
 * si hay contenido sin guardar, lo persiste primero; si está vacío,
 * abre directamente la ventana principal sin crear archivos vacíos.
 */
export async function openMainFromQuickNoteFlow({
  content,
  saveQuickNote,
  openMainWindow,
}: OpenMainFromQuickNoteDeps): Promise<{ saved: boolean }> {
  const hasUnsavedContent = content.trim().length > 0;
  if (hasUnsavedContent) {
    await saveQuickNote();
  }
  await openMainWindow();
  return { saved: hasUnsavedContent };
}
