import { t } from "../i18n/index.ts";
import { isReservedWindowsFileName } from "./noteName.ts";

const FORBIDDEN_FOLDER_NAME_CHARS = ["\\", "/", ":", "*", "?", "\"", "<", ">", "|"];

export interface FolderNameValidation {
  ok: boolean;
  reason?: string;
}

export function validateFolderName(name: string): FolderNameValidation {
  if (!name || name.trim().length === 0) {
    return { ok: false, reason: t("validation.folderEmpty") };
  }
  if (name !== name.trim()) {
    return { ok: false, reason: t("validation.folderEdgeSpaces") };
  }
  if ([...name].some(c => c.charCodeAt(0) <= 31)) {
    return { ok: false, reason: t("validation.folderControlChars") };
  }
  if (FORBIDDEN_FOLDER_NAME_CHARS.some(c => name.includes(c))) {
    return { ok: false, reason: t("validation.folderInvalidChars") };
  }
  if (/^[ .]|[ .]$/.test(name)) {
    return { ok: false, reason: t("validation.folderEdgeDotsSpaces") };
  }
  if (name.length > 60) {
    return { ok: false, reason: t("validation.folderTooLong") };
  }
  if (isReservedWindowsFileName(name)) {
    return { ok: false, reason: t("validation.folderReservedWindows") };
  }
  return { ok: true };
}
