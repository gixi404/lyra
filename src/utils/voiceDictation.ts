export type VoiceLang = "es" | "en";

export type VoiceDictationState = "idle" | "listening" | "error";

export type VoiceModelPhase =
  | "downloading"
  | "verifying"
  | "extracting"
  | "ready"
  | "cancelled"
  | "error";

export interface VoiceModelStatus {
  lang: VoiceLang;
  modelName: string;
  installed: boolean;
  sizeOnDisk: number;
  approxDownloadSize: number;
  downloading: boolean;
}

export interface VoiceModelProgress {
  lang: VoiceLang;
  downloaded: number;
  total: number | null;
  phase: VoiceModelPhase;
}

export interface VoiceTranscriptPayload {
  lang: VoiceLang;
  text: string;
}

export interface VoiceStatePayload {
  state: VoiceDictationState;
  lang: VoiceLang | null;
  code: string | null;
}

export const VOICE_LANG_STORAGE_KEY = "lyra-voice-lang";

export function isVoiceLang(value: unknown): value is VoiceLang {
  return value === "es" || value === "en";
}

export function resolveInitialVoiceLang(
  savedLang: string | null | undefined,
  appLang: string
): VoiceLang {
  if (isVoiceLang(savedLang)) {
    return savedLang;
  }
  const normalized = appLang.trim().toLowerCase();
  if (normalized.startsWith("en")) {
    return "en";
  }
  return "es";
}

export function getOtherVoiceLang(lang: VoiceLang): VoiceLang {
  return lang === "es" ? "en" : "es";
}

export function formatModelSizeMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 MB";
  }
  const mb = bytes / 1_000_000;
  return `${mb.toFixed(1)} MB`;
}

export function computeDownloadPercent(progress?: VoiceModelProgress): number {
  if (!progress || !progress.total || progress.total <= 0) {
    return 0;
  }
  return Math.min(100, Math.max(0, Math.round((progress.downloaded / progress.total) * 100)));
}

const LEADING_NO_SPACE_CHARS = new Set(["(", "[", "{", "«", "¿", "¡", '"', "'"]);

/**
 * Formatea una frase confirmada para insertarla en `[selectionStart, selectionEnd]`
 * evitando palabras pegadas sin añadir espacios redundantes.
 */
export function formatDictationInsertion(
  currentText: string,
  selectionStart: number,
  selectionEnd: number,
  dictatedText: string
): string {
  const clean = dictatedText.trim();
  if (!clean) {
    return "";
  }

  const safeStart = Math.max(0, Math.min(selectionStart, currentText.length));
  const safeEnd = Math.max(safeStart, Math.min(selectionEnd, currentText.length));

  let prefix = "";
  if (safeStart > 0) {
    const prevChar = currentText[safeStart - 1];
    if (!/\s/.test(prevChar) && !LEADING_NO_SPACE_CHARS.has(prevChar)) {
      prefix = " ";
    }
  }

  let suffix = "";
  if (safeEnd < currentText.length) {
    const nextChar = currentText[safeEnd];
    if (!/\s/.test(nextChar) && !/[.,;:!?)\]}"»]/.test(nextChar)) {
      suffix = " ";
    }
  }

  return `${prefix}${clean}${suffix}`;
}

export type VoiceErrorTranslationKey =
  | "voice.errors.model_not_installed"
  | "voice.errors.no_microphone"
  | "voice.errors.permission_denied"
  | "voice.errors.audio_stream_error"
  | "voice.errors.model_load_error"
  | "voice.errors.recognition_error"
  | "voice.errors.unknown";

export interface DictationAnchor {
  start: number;
  end: number;
}

export interface DictationRangeEdit {
  replaceStart: number;
  replaceEnd: number;
  insertedText: string;
  nextText: string;
  nextAnchor: DictationAnchor;
  caretPos: number;
}

/**
 * Calcula el reemplazo de rango `[start, end]` para texto parcial o final en el editor.
 * Si existe `anchor`, reemplaza únicamente el segmento provisional activo; si no,
 * parte de la selección actual `[selectionStart, selectionEnd]`.
 */
export function computeDictationRangeReplacement(
  currentText: string,
  anchor: DictationAnchor | null,
  selectionStart: number,
  selectionEnd: number,
  incomingText: string
): DictationRangeEdit | null {
  const replaceStart = anchor
    ? Math.max(0, Math.min(anchor.start, currentText.length))
    : Math.max(0, Math.min(selectionStart, currentText.length));
  const replaceEnd = anchor
    ? Math.max(replaceStart, Math.min(anchor.end, currentText.length))
    : Math.max(replaceStart, Math.min(selectionEnd, currentText.length));

  const insertedText = formatDictationInsertion(
    currentText,
    replaceStart,
    replaceEnd,
    incomingText
  );

  if (!insertedText && !anchor) {
    return null;
  }

  const nextText =
    currentText.slice(0, replaceStart) + insertedText + currentText.slice(replaceEnd);
  const caretPos = replaceStart + insertedText.length;

  return {
    replaceStart,
    replaceEnd,
    insertedText,
    nextText,
    nextAnchor: { start: replaceStart, end: caretPos },
    caretPos,
  };
}

export interface ShortcutKeyLike {
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  key: string;
}

export function isVoiceToggleShortcut(e: ShortcutKeyLike): boolean {
  return (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "m";
}

export function getVoiceErrorI18nKey(code?: string | null): VoiceErrorTranslationKey {
  switch (code) {
    case "model_not_installed":
    case "no_microphone":
    case "permission_denied":
    case "audio_stream_error":
    case "model_load_error":
    case "recognition_error":
      return `voice.errors.${code}`;
    default:
      return "voice.errors.unknown";
  }
}

export function extractVoiceErrorCode(error: unknown): string | null {
  const raw =
    typeof error === "string"
      ? error
      : error instanceof Error
      ? error.message
      : "";
  const match = raw.match(
    /^(model_not_installed|no_microphone|permission_denied|audio_stream_error|model_load_error|recognition_error)(?::|$)/
  );
  return match ? match[1] : null;
}
