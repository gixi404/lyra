import { normalizeText } from "./editorSyncCoordinator.ts";
import { contentHash, draftIdFor, type DraftDiskPayload } from "./draftStore.ts";
import { getFileBaseName, isExternalNoteRef } from "./noteName.ts";
import type { EOLMetadata } from "./eol.ts";

export interface DraftPayload {
  content: string;
  updatedAt: number;
  baseHash?: string;
  eolMetadata?: EOLMetadata;
}

/**
 * Determina si dos contenidos de texto son idénticos normalizando únicamente
 * finales de línea (\r\n vs \n). NO ignora espacios finales para preservar
 * saltos de línea estrictos de Markdown (doble espacio) y sangrías del usuario.
 */
export function isContentEquivalent(a: string, b: string): boolean {
  if (a === b) return true;
  const normA = normalizeText(a);
  const normB = normalizeText(b);
  return normA === normB;
}

/**
 * Genera un nombre de archivo seguro y único para la copia de rescate del borrador.
 */
export function generateDraftRecoveryFileName(
  originalFileName: string,
  dateTag?: string,
  counter?: number
): string {
  const targetName = isExternalNoteRef(originalFileName)
    ? getFileBaseName(originalFileName)
    : originalFileName;
  const tag = dateTag ?? new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const dotIdx = targetName.lastIndexOf(".");
  const stem = dotIdx !== -1 ? targetName.slice(0, dotIdx) : targetName;
  const ext = dotIdx !== -1 ? targetName.slice(dotIdx) : ".txt";
  const suffix = counter && counter > 0 ? ` (${counter})` : "";
  return `${stem} (borrador recuperado ${tag})${suffix}${ext}`;
}

export async function resolveUniqueDraftRecoveryFileName(
  originalFileName: string,
  checkExists: (name: string) => Promise<boolean>,
  dateTag?: string
): Promise<string> {
  const fixedTag = dateTag ?? new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const baseName = generateDraftRecoveryFileName(originalFileName, fixedTag);
  if (!(await checkExists(baseName))) {
    return baseName;
  }

  let counter = 1;
  while (counter < 1000) {
    const candidateName = generateDraftRecoveryFileName(originalFileName, fixedTag, counter);
    if (!(await checkExists(candidateName))) {
      return candidateName;
    }
    counter++;
  }
  return generateDraftRecoveryFileName(originalFileName, fixedTag, counter);
}

/**
 * Escribe de forma atómica y exclusiva una copia de rescate del borrador.
 * Si ocurre una colisión concurrente con otro proceso o pestaña, reintenta
 * secuencialmente con sufijos (1), (2), etc., garantizando exclusividad y evitando
 * cualquier sobrescritura accidental.
 */
export async function writeUniqueRecoveryFile(
  originalFileName: string,
  content: string,
  saveExclusive: (name: string, content: string) => Promise<void>,
  fileExists: (name: string) => Promise<boolean>,
  dateTag?: string
): Promise<string> {
  const fixedTag = dateTag ?? new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  let counter = 0;

  while (counter < 1000) {
    const candidateName = generateDraftRecoveryFileName(
      originalFileName,
      fixedTag,
      counter === 0 ? undefined : counter
    );

    if (await fileExists(candidateName)) {
      counter++;
      continue;
    }

    try {
      await saveExclusive(candidateName, content);
      return candidateName;
    } catch (err) {
      const errStr = String(err).toLowerCase();
      if (
        errStr.includes("exist") ||
        errStr.includes("already") ||
        errStr.includes("os error 17")
      ) {
        counter++;
        continue;
      }
      throw err;
    }
  }

  throw new Error(
    "No se pudo generar un nombre único exclusivo para la copia de rescate tras 1000 intentos"
  );
}

export interface ReconcileDraftParams {
  fileName: string;
  diskContent: string;
  draft: DraftPayload | null;
  /** Respaldo en .drafts/ (con revisión y baseHash). Si existe, tiene autoridad
   *  sobre heurísticas de updatedAt del borrador legacy en localStorage. */
  diskDraft?: DraftDiskPayload | null;
  /** Hash SHA-256 físico actual del archivo en disco (obtenido en open_note_identity).
   *  Si está presente, un borrador de localStorage solo se aplica si su baseHash coincide exactamente. */
  diskPhysicalHash?: string;
  diskMtime: number | null;
  saveFile: (name: string, content: string) => Promise<void>;
  readFile: (name: string) => Promise<string>;
  fileExists: (name: string) => Promise<boolean>;
  clearDraft: (name: string) => void;
  onConflictCreated?: (conflictName: string) => void;
  onConflictError?: (error: unknown) => void;
  dateTag?: string;
}

export interface ReconcileDraftResult {
  action: "use_disk" | "use_draft" | "conflict_created" | "conflict_failed";
  contentToLoad: string;
  conflictFileName?: string;
  draftCleared: boolean;
}

/**
 * Reconcilia el estado entre el contenido de disco y el borrador local en localStorage.
 * Garantiza que NUNCA se descarte silenciosamente un borrador no guardado si el disco
 * fue modificado posteriormente con contenido diferente.
 */
export async function reconcileDraftState(params: ReconcileDraftParams): Promise<ReconcileDraftResult> {
  const {
    fileName,
    diskContent,
    draft,
    diskDraft,
    diskPhysicalHash,
    diskMtime,
    saveFile,
    readFile,
    fileExists,
    clearDraft,
    onConflictCreated,
    onConflictError,
    dateTag,
  } = params;

  if (diskDraft && draft && !isContentEquivalent(diskDraft.content, draft.content)) {
    const isLegacyDiskDraft = diskDraft.eolMetadata === undefined;
    const diskDraftBaseMatches =
      diskDraft.baseHash === contentHash(diskContent) ||
      (isLegacyDiskDraft && diskDraft.baseHash === draftIdFor(diskContent));
    const localDraftBaseMatches =
      diskPhysicalHash !== undefined
        ? Boolean(draft.baseHash && diskPhysicalHash.length > 0 && draft.baseHash === diskPhysicalHash)
        : !(diskMtime !== null && diskMtime > draft.updatedAt + 1000);

    // Si ninguno coincide con la base actual en disco (ambos obsoletos o sin base verificable),
    // rescatar ambos candidatos distintos del disco y cargar diskContent.
    if (!diskDraftBaseMatches && !localDraftBaseMatches) {
      const candidates = draft.updatedAt >= diskDraft.updatedAt ? [diskDraft, draft] : [draft, diskDraft];
      let lastRescueName: string | undefined;
      try {
        for (const candidate of candidates) {
          if (isContentEquivalent(candidate.content, diskContent)) continue;
          const rescueName = await writeUniqueRecoveryFile(fileName, candidate.content, saveFile, fileExists, dateTag);
          if (!isContentEquivalent(await readFile(rescueName), candidate.content)) {
            throw new Error(`Recovery copy could not be verified: ${rescueName}`);
          }
          lastRescueName = rescueName;
          onConflictCreated?.(rescueName);
        }
        clearDraft(fileName);
        return {
          action: "conflict_created",
          contentToLoad: diskContent,
          ...(lastRescueName ? { conflictFileName: lastRescueName } : {}),
          draftCleared: true,
        };
      } catch (error) {
        onConflictError?.(error);
        return { action: "conflict_failed", contentToLoad: diskContent, draftCleared: false };
      }
    }

    // Al menos uno coincide con la base actual: preferir el que coincide (y desempatar por updatedAt si ambos coinciden).
    const preferLocal =
      localDraftBaseMatches !== diskDraftBaseMatches
        ? localDraftBaseMatches
        : draft.updatedAt >= diskDraft.updatedAt;
    const selected = preferLocal ? draft : diskDraft;
    const other = preferLocal ? diskDraft : draft;
    try {
      let rescueName: string | undefined;
      if (!isContentEquivalent(other.content, diskContent)) {
        rescueName = await writeUniqueRecoveryFile(fileName, other.content, saveFile, fileExists, dateTag);
        if (!isContentEquivalent(await readFile(rescueName), other.content)) {
          throw new Error(`Recovery copy could not be verified: ${rescueName}`);
        }
        onConflictCreated?.(rescueName);
      }
      return {
        action: "use_draft",
        contentToLoad: selected.content,
        ...(rescueName ? { conflictFileName: rescueName } : {}),
        draftCleared: false,
      };
    } catch (error) {
      onConflictError?.(error);
      return {
        action: "conflict_failed",
        contentToLoad: diskPhysicalHash !== undefined ? diskContent : selected.content,
        draftCleared: false,
      };
    }
  }

  // 0. Candidatos: respaldo en disco (con revisión) o legacy localStorage.
  // Si hay disco, manda por revisión; si no, queda el legacy con updatedAt.
  const hasDiskDraft = Boolean(diskDraft);
  const effectiveDraft: DraftPayload | null = diskDraft
    ? { content: diskDraft.content, updatedAt: diskDraft.updatedAt }
    : draft;

  // 1. Si no hay borrador, cargar disco directamente
  if (!effectiveDraft) {
    return {
      action: "use_disk",
      contentToLoad: diskContent,
      draftCleared: false,
    };
  }

  // 2. Si el contenido del borrador es idéntico al de disco (normalizando CRLF a LF)
  if (isContentEquivalent(diskContent, effectiveDraft.content)) {
    clearDraft(fileName);
    return {
      action: "use_disk",
      contentToLoad: diskContent,
      draftCleared: true,
    };
  }

  // 3. Respaldo con revisión: obsoleto (crash tras guardado canónico) o canónico avanzado.
  if (hasDiskDraft && diskDraft) {
    // Older payloads may compare disk-draft and editor revisions from unrelated
    // counters. Only equal content above can prove a draft is redundant.
    // El canónico cambió respecto de la base del borrador: nunca auto-aplicar.
    // Ir a rescate por copia verificada (paso 5).
    const isLegacyDraft = diskDraft.eolMetadata === undefined;
    const baseMatches = diskDraft.baseHash === contentHash(diskContent) ||
      (isLegacyDraft && diskDraft.baseHash === draftIdFor(diskContent));

    if (!baseMatches) {
      // Los contenidos difieren y la base no coincide: rescate directo.
    } else {
      // Revisión viva sobre la misma base: usar borrador.
      return {
        action: "use_draft",
        contentToLoad: effectiveDraft.content,
        draftCleared: false,
      };
    }
  } else if (effectiveDraft) {
    if (diskPhysicalHash !== undefined) {
      // Verificación estricta por baseHash físico: solo auto-aplicar si el archivo en disco
      // conserva exactamente la misma versión sobre la que se creó el borrador.
      // Borradores con baseHash distinto o heredados sin baseHash NO sobrescriben el disco.
      const baseMatches = Boolean(
        effectiveDraft.baseHash &&
        diskPhysicalHash.length > 0 &&
        effectiveDraft.baseHash === diskPhysicalHash
      );
      if (baseMatches) {
        return {
          action: "use_draft",
          contentToLoad: effectiveDraft.content,
          draftCleared: false,
        };
      }
      // De lo contrario (disco modificado o borrador legacy sin baseHash), rescatar por copia y cargar disco.
    } else {
      // Fallback sin diskPhysicalHash (entornos fuera de Tauri / pruebas sin hash físico).
      const isDiskNewer = diskMtime !== null && diskMtime > effectiveDraft.updatedAt + 1000;
      if (!isDiskNewer) {
        return {
          action: "use_draft",
          contentToLoad: effectiveDraft.content,
          draftCleared: false,
        };
      }
    }
  }

  // 4. El disco es posterior y los contenidos difieren:
  // Crear copia de rescate exclusiva del borrador sin borrarlo de localStorage hasta verificar la persistencia
  try {
    const recoveryFileName = await writeUniqueRecoveryFile(
      fileName,
      effectiveDraft.content,
      saveFile,
      fileExists,
      dateTag
    );

    // Verificación de lectura obligatoria
    const readBack = await readFile(recoveryFileName);
    if (!isContentEquivalent(readBack, effectiveDraft.content)) {
      throw new Error(
        `Fallo de verificación de integridad al escribir copia de rescate '${recoveryFileName}'`
      );
    }

    // ÚNICAMENTE tras verificar la escritura física en disco se descarta el borrador de localStorage
    clearDraft(fileName);
    onConflictCreated?.(recoveryFileName);

    return {
      action: "conflict_created",
      contentToLoad: diskContent,
      conflictFileName: recoveryFileName,
      draftCleared: true,
    };
  } catch (error) {
    // Si falla la escritura o verificación, el borrador PERMANECE intacto en localStorage.
    // Cuando hay verificación por diskPhysicalHash, el disco gana por defecto para evitar
    // cualquier sobrescritura silenciosa del archivo modificado externamente.
    onConflictError?.(error);
    return {
      action: "conflict_failed",
      contentToLoad: diskPhysicalHash !== undefined ? diskContent : effectiveDraft.content,
      draftCleared: false,
    };
  }
}
