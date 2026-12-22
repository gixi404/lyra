import { useCallback } from "react";
import useStorage from "./useStorage.ts";
import { BASE_DIRECTORY, INTRO_ES, PAGES } from "../utils/consts.ts";
import { fileStore, type FileItemStats } from "../store/fileStore.ts";
import { getActiveWorkspaceEpoch, getActiveWorkspaceFolder } from "../store/workspaceStore.ts";
import { clearDetachedSaveFailure, moveDetachedSaveFailure } from "../utils/editorPersistence.ts";
import { join } from "@tauri-apps/api/path";
import { invoke } from "@tauri-apps/api/core";
import { formatDisplayDateTime } from "../utils/formatDate.ts";
import {
  getCompatibleStorageKeys,
  notification,
  navigation,
  normalizeStoredFileNames,
  resolveDisplayFileName,
} from "../utils/helpers.ts";
import { handleWelcomeFileDeleted, isWelcomeFileName } from "../utils/welcome.ts";
import { ensureNoteExtension, hasSupportedNoteExtension, isExternalNoteRef } from "../utils/noteName.ts";
import {
  DirEntry,
  exists,
  readDir,
  readTextFile,
  stat,
  writeTextFile,
} from "@tauri-apps/plugin-fs";
import { clearDraft as clearDraftStore, migrateDraftDisk } from "../utils/draftStore.ts";
import { t } from "../i18n/index.ts";
import { logger } from "../utils/logger.ts";
import { confirmNotePhysicalHash, getOpenedNoteIdentity, getOpenedNotePhysicalHash, getOpenedNoteWorkspaceEpoch, rememberNoteIdentity, remapOpenedNoteIdentities } from "../utils/noteIdentity.ts";
import { runPathOperation } from "../utils/pathOperationLock.ts";
import { clearVisibleName, removeVisibleNamesForPath, setVisibleNameForPath } from "../utils/visibleNames.ts";
import { bindMetadata, bindMetadataWithFeedback, forgetMetadataBinding, prepareMetadataWrite, remapMetadataBindings } from "../utils/metadataIdentity.ts";
import { configStore } from "../store/configStore.ts";
import { savePersistentPreferencesNow, scheduleSavePersistentPreferences } from "../utils/persistentPreferences.ts";
import { readStoredFileOrder, remapManualFileOrder, writeStoredFileOrder } from "../utils/manualOrder.ts";
import { searchStore } from "../store/searchStore.ts";
import { readPaperList } from "../utils/archiveState.ts";
import { clearNoteSortName, remapNoteSortNames } from "../utils/noteSort.ts";
import { remapExplorerKeys } from "../utils/explorerKeys.ts";
import {
  clearNoteEOL,
  denormalizeEOL,
  getNoteEOL,
  normalizeToLF,
  registerNoteEOL,
  remapNoteEOL,
  updateNoteEOL,
} from "../utils/eol.ts";

const DRAFT_STORAGE_PREFIX = "lyra-draft";

function resolveDisplayName(fileName: string, currentName?: string): string {
  return resolveDisplayFileName(fileName, currentName);
}

function resolveFileName(fileName: string): string {
  return resolveDisplayName(fileName);
}

function useFile(): Files {
  const { goTo } = navigation();
  const { getItem, removeItem, setItem } = useStorage();
  const files = fileStore(state => state.files);

  const getFilePath = useCallback(async (fileName: string): Promise<{ pathFile: string }> => {
    if (!fileName) throw new Error("File name is required");
    const pathFile: string = await join(getActiveWorkspaceFolder(), resolveFileName(fileName));
    return { pathFile };
  }, []);

  async function renameFile(oldName: string, newName: string, visibleSegment: string): Promise<string> {
    return runPathOperation(() => renameFileLocked(oldName, newName, visibleSegment));
  }

  async function renameFileLocked(oldName: string, newName: string, visibleSegment: string): Promise<string> {
    if (!oldName || !newName) throw new Error("Both old and new names are required");
    if (oldName === newName) {
      if (!await bindMetadata("file", oldName)) throw new Error("Could not verify note identity");
      setVisibleNameForPath(oldName, "file", visibleSegment);
      configStore.getState().bumpPrefTick();
      scheduleSavePersistentPreferences();
      return newName;
    }
    if (await fileExists(newName)) throw new Error(`File "${newName}" already exists`);
    const expectedWorkspaceEpoch = getActiveWorkspaceEpoch();
    await invoke("gdrive_note_renamed", { oldName, newName, expectedWorkspaceEpoch });
    await invoke("remap_note_identity", { oldName, newName, expectedWorkspaceEpoch });

    moveCompatibleValue(oldName, newName, "", DRAFT_STORAGE_PREFIX);
    moveCompatibleValue(oldName, newName, "-modified");
    moveCompatibleValue(oldName, newName, "-scroll");
    syncPaperState(oldName, newName);
    moveDetachedSaveFailure(oldName, newName);
    // M9: la identidad cambia con el nombre; migrar respaldo en disco.
    // Si falla, el original se conserva (migrateDraftDisk no lo borra).
    try {
      const isTauri = typeof window !== "undefined" &&
        Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
      if (isTauri) {
        const mig = await migrateDraftDisk(oldName, newName);
        if (mig.error) {
          logger.warn(`Rename de ${oldName} mantuvo respaldo original: ${mig.error}`);
        }
      }
    } catch (err) {
      logger.warn("Could not migrate disk draft on rename:", err);
    }

    remapNoteEOL(oldName, newName, getOpenedNoteIdentity(oldName));
    const change = { oldPath: oldName, newPath: newName };
    // Retire stale destination metadata before installing the renamed note's metadata.
    prepareMetadataWrite("file", newName);
    removeVisibleNamesForPath(oldName, "file");
    setVisibleNameForPath(newName, "file", visibleSegment);
    const fileOrder = readStoredFileOrder();
    const remappedOrder = remapManualFileOrder(fileOrder, change, fileStore.getState().files,
      searchStore.getState().sortOption === "manual");
    if (remappedOrder !== fileOrder) writeStoredFileOrder(remappedOrder);

    remapNoteSortNames([change], true);
    remapOpenedNoteIdentities([change]);
    remapMetadataBindings([change]);
    bindMetadataWithFeedback("file", newName);
    remapExplorerKeys([change]);
    fileStore.setState(state => {
      const statsMap = { ...state.statsMap };
      const stats = statsMap[oldName];
      delete statsMap[oldName];
      if (stats) statsMap[newName] = stats;
      return {
        files: state.files.map(path => path === oldName ? newName : path),
        statsMap,
        listingGeneration: state.listingGeneration + 1,
        fileIsEdited: !state.fileIsEdited,
      };
    });
    configStore.getState().bumpPrefTick();
    scheduleSavePersistentPreferences();
    return newName;
  }

  async function deleteFile(name: string): Promise<void> {
    if (!name) throw new Error("File name is required");
    if (isExternalNoteRef(name)) {
      // Para archivos externos vinculados, solo se elimina la referencia en Lyra.
      // Nunca se borra ni se mueve a la papelera el archivo físico original.
      await invoke("unlink_external_note", { fileName: name });
    } else {
      // Eliminación autoritativa e íntegra vía gdrive_delete_file (registra tombstone antes del borrado físico).
      // No se utiliza fallback que omita el tombstone, garantizando que no haya desincronizaciones ni resurrecciones.
      await invoke("gdrive_delete_file", { fileName: name, expectedWorkspaceEpoch: getActiveWorkspaceEpoch() });
    }
    if (isWelcomeFileName(name)) {
      handleWelcomeFileDeleted(name);
      await savePersistentPreferencesNow();
    }
    removeCompatibleKeys(name, "", DRAFT_STORAGE_PREFIX);
    removeCompatibleKeys(name, "-modified");
    removeCompatibleKeys(name, "-scroll");
    clearDraftStore(name);
    forgetMetadataBinding("file", name);
    clearNoteSortName(name);
    clearNoteEOL(name, getOpenedNoteIdentity(name));
    syncPaperState(name);
    clearDetachedSaveFailure(name);
    try {
      clearVisibleName(name, "file");
    } catch { /* metadatos corruptos/ausentes: no bloquear la eliminación */ }
  }

  const createFile = useCallback(async (name: string, content: string = ""): Promise<string> => {
    if (!name) throw new Error("File name is required");
    const displayName: string = ensureNoteExtension(name);
    const isTauri = typeof window !== "undefined" &&
      Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
    if (isTauri) {
      const openedEpoch = getActiveWorkspaceEpoch();
      await invoke("create_note", { fileName: displayName, content, expectedWorkspaceEpoch: openedEpoch });
      const opened = await invoke<{ identity: string; physicalHash: string; firstSeen: boolean; pathReused: boolean; saveUnavailable?: string }>("open_note_identity", { fileName: displayName });
      // No limpiar aquí el nombre visible: en flujos de creación el llamador lo confirma
      // después (y una reutilización detectada invalida metadatos previos, no el recién asignado).
      if (opened.pathReused) {
        try { clearVisibleName(displayName, "file"); } catch { /* metadatos corruptos: no bloquear apertura */ }
      }
      rememberNoteIdentity(displayName, opened.identity, opened.firstSeen, opened.pathReused, opened.physicalHash, openedEpoch);
      if (opened.saveUnavailable) notification("error", t("editor.saveUnavailable", { reason: opened.saveUnavailable }));
    } else {
      const { pathFile } = await getFilePath(displayName);
      await writeTextFile(pathFile, content, { createNew: true, baseDir: BASE_DIRECTORY.baseDir });
    }

    return displayName;
  }, [getFilePath]);

  const getFiles = useCallback(async (): Promise<string[]> => {
    const isTauri = typeof window !== "undefined" &&
      Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
    if (isTauri) {
      const listing = await invoke<{ files: string[]; stats: Record<string, FileItemStats> }>("list_note_files_with_stats");
      return listing.files;
    }
    const readSubdir = async (folder: string, prefix = ""): Promise<string[]> => {
      const dir: DirEntry[] = await readDir(folder, BASE_DIRECTORY);
      const res: string[] = [];
      for (const f of dir) {
        if (f.name.startsWith(".")) continue;
        const rel = prefix ? `${prefix}/${f.name}` : f.name;
        if (f.isFile && hasSupportedNoteExtension(f.name)) {
          res.push(rel);
        } else if (f.isDirectory) {
          try {
            const sub = await readSubdir(`${folder}/${f.name}`, rel);
            res.push(...sub);
          } catch {}
        }
      }
      return res;
    };
    const files = await readSubdir(getActiveWorkspaceFolder());
    return files.sort((a, b) => a.localeCompare(b));
  }, []);

  const getFilesWithStats = useCallback(async (): Promise<{ files: string[]; stats: Record<string, FileItemStats>; folders: string[]; warnings?: string[] }> => {
    const isTauri = typeof window !== "undefined" &&
      Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
    if (isTauri) {
      return invoke<{ files: string[]; stats: Record<string, FileItemStats>; folders: string[]; warnings: string[] }>("list_note_files_with_stats");
    }
    const folders: string[] = [];
    const readSubdir = async (
      folder: string,
      prefix = ""
    ): Promise<Array<{ rel: string; mtime: number; birthtime: number }>> => {
      const dir: DirEntry[] = await readDir(folder, BASE_DIRECTORY);
      const res: Array<{ rel: string; mtime: number; birthtime: number }> = [];
      for (const f of dir) {
        if (f.name.startsWith(".")) continue;
        const rel = prefix ? `${prefix}/${f.name}` : f.name;
        if (f.isFile && hasSupportedNoteExtension(f.name)) {
          let mtime = 0;
          let birthtime = 0;
          try {
            const { pathFile } = await getFilePath(rel);
            const st = await stat(pathFile, BASE_DIRECTORY);
            mtime = st.mtime ? new Date(st.mtime).getTime() : 0;
            birthtime = st.birthtime ? new Date(st.birthtime).getTime() : mtime;
          } catch {}
          res.push({ rel, mtime, birthtime });
        } else if (f.isDirectory) {
          folders.push(rel);
          try {
            const sub = await readSubdir(`${folder}/${f.name}`, rel);
            res.push(...sub);
          } catch {}
        }
      }
      return res;
    };

    const items = await readSubdir(getActiveWorkspaceFolder());
    const validNames = items.map(i => i.rel).sort((a, b) => a.localeCompare(b));
    const stats: Record<string, FileItemStats> = {};
    for (const item of items) {
      stats[item.rel] = { mtime: item.mtime, birthtime: item.birthtime };
    }

    return { files: validNames, stats, folders: folders.sort((a, b) => a.localeCompare(b)) };
  }, [getFilePath]);

  const fileExists = useCallback(async (name: string): Promise<boolean> => {
    const isTauri = typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
    if (isExternalNoteRef(name) && isTauri) {
      return invoke<boolean>("external_note_exists", { fileName: name });
    }
    const { pathFile } = await getFilePath(name);
    const file: boolean = await exists(pathFile, BASE_DIRECTORY);
    return file;
  }, [getFilePath]);

  const writeFile = useCallback(async (name: string, text: string): Promise<void> => {
    const isTauri =
      typeof window !== "undefined" &&
      Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);

    if (isTauri) {
      // En entorno de producción de Tauri, se invoca save_note_atomic directamente sin capturar ni enmascarar errores.
      // Si falla (I/O, disco lleno, ruta insegura o symlink), el error debe propagarse directamente a
      // EditorSyncCoordinator para retener el borrador en localStorage y disparar onSaveError sin degradar a escrituras no atómicas.
      const expectedIdentity = getOpenedNoteIdentity(name);
      if (!expectedIdentity) throw new Error("Note identity is unavailable; reopen the note. Your draft remains recoverable.");
      const expectedPhysicalHash = getOpenedNotePhysicalHash(name);
      if (!expectedPhysicalHash) throw new Error("Note content version is unavailable; reopen the note. Your draft remains recoverable.");
      const expectedWorkspaceEpoch = getOpenedNoteWorkspaceEpoch(name);
      if (expectedWorkspaceEpoch === undefined) throw new Error("Note workspace epoch is unavailable; reopen the note. Your draft remains recoverable.");
      const saved = await invoke<{ physicalHash: string }>("save_note_atomic", {
        fileName: name,
        content: text,
        expectedIdentity,
        expectedPhysicalHash,
        expectedWorkspaceEpoch,
      });
      logger.info(`[LYRA_TRACE] frontend=writeFile cmd=save_note_atomic type=${isExternalNoteRef(name) ? "external" : "internal"} ref=${name} identity=${expectedIdentity}`);
      confirmNotePhysicalHash(name, expectedIdentity, saved.physicalHash);
      return;
    }

    // En entornos fuera de Tauri (ej. pruebas unitarias en Node/jsdom sin IPC nativo), usar writeTextFile
    const { pathFile } = await getFilePath(name);
    await writeTextFile(pathFile, text, BASE_DIRECTORY);
  }, [getFilePath]);

  const saveFileContent = useCallback(async (name: string, content: string): Promise<void> => {
    if (!name) {
      goTo(PAGES.list);
      return;
    }

    const identity = getOpenedNoteIdentity(name);
    const eolRecord = getNoteEOL(identity, name);
    const physicalContent = denormalizeEOL(content, eolRecord?.metadata, {
      hasEdits: true,
      rawOriginal: eolRecord?.rawOriginal,
    });

    await writeFile(name, physicalContent);
    updateNoteEOL(identity, name, physicalContent);
  }, [goTo, writeFile]);

  const readFile = useCallback(async (name: string): Promise<string> => {
    const isTauri = typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
    if (isTauri) {
      const openedEpoch = getActiveWorkspaceEpoch();
      const opened = await invoke<{ identity: string; content: string; physicalHash: string; firstSeen: boolean; pathReused: boolean; saveUnavailable?: string }>("open_note_identity", { fileName: name });
      logger.info(`[LYRA_TRACE] frontend=readFile cmd=open_note_identity type=${isExternalNoteRef(name) ? "external" : "internal"} ref=${name} identity=${opened.identity}`);
      // Si la ruta fue reutilizada por otro elemento, los metadatos visuales previos no son confiables.
      if (opened.pathReused) {
        try { clearVisibleName(name, "file"); } catch { /* metadatos corruptos: no bloquear lectura */ }
      }
      rememberNoteIdentity(name, opened.identity, opened.firstSeen, opened.pathReused, opened.physicalHash, openedEpoch);
      if (opened.saveUnavailable) notification("error", t("editor.saveUnavailable", { reason: opened.saveUnavailable }));

      const { metadata } = normalizeToLF(opened.content);
      registerNoteEOL(opened.identity, name, metadata, opened.content);

      if (isWelcomeFileName(name) &&
        (opened.content.includes("<p>") || (opened.content.includes("&oacute;") && opened.content.includes("&ntilde;")))) {
        try {
          const saved = await invoke<{ physicalHash: string }>("save_note_atomic", { fileName: name, content: INTRO_ES, expectedIdentity: opened.identity, expectedPhysicalHash: opened.physicalHash, expectedWorkspaceEpoch: openedEpoch });
          confirmNotePhysicalHash(name, opened.identity, saved.physicalHash);
        } catch (err) { logger.warn("Could not update legacy welcome file:", err); }
        return INTRO_ES;
      }
      return opened.content;
    }
    const { pathFile } = await getFilePath(name);
    let content: string = await readTextFile(pathFile, BASE_DIRECTORY);
    const { metadata } = normalizeToLF(content);
    registerNoteEOL(undefined, name, metadata, content);
    if (
      isWelcomeFileName(name) &&
      (content.includes("<p>") || (content.includes("&oacute;") && content.includes("&ntilde;")))
    ) {
      content = INTRO_ES;
      try {
        await writeTextFile(pathFile, INTRO_ES, BASE_DIRECTORY);
      } catch (err) {
        logger.warn("Could not overwrite legacy welcome file on disk:", err);
      }
    }
    return content;
  }, [getFilePath]);

  function getFirstCompatibleValue(fileName: string, suffix: string = "", prefix: string = ""): string | null {
    const storageKeys: string[] = getCompatibleStorageKeys(fileName, suffix, prefix);
    for (const key of storageKeys) {
      const value: string | null = window.localStorage.getItem(key);
      if (value !== null) return value;
    }

    return null;
  }

  function removeCompatibleKeys(fileName: string, suffix: string = "", prefix: string = ""): void {
    getCompatibleStorageKeys(fileName, suffix, prefix).forEach(key => removeItem(key));
  }

  function moveCompatibleValue(oldName: string, newName: string, suffix: string = "", prefix: string = ""): void {
    const value: string | null = getFirstCompatibleValue(oldName, suffix, prefix);
    removeCompatibleKeys(oldName, suffix, prefix);
    removeCompatibleKeys(newName, suffix, prefix);

    if (value !== null) {
      const [targetKey] = getCompatibleStorageKeys(newName, suffix, prefix);
      setItem(targetKey, value);
    }
  }

  function syncPaperState(oldName: string, nextName?: string): void {
    const rawPaper = readPaperList(getItem("paper", "[]"));
    const normalizedPaper: string[] =
      files && files.length > 0
        ? normalizeStoredFileNames(rawPaper, files)
        : rawPaper;
    const updatedPaper: string[] = normalizedPaper
      .map(fileName => (fileName === oldName && nextName ? nextName : fileName))
      .filter(fileName => fileName !== oldName || Boolean(nextName));

    setItem("paper", JSON.stringify(Array.from(new Set(updatedPaper))));
  }

  const getFileStats = useCallback(async (fileName: string): Promise<FileStats> => {
    const content = await readFile(fileName);
    let fileStat: { size?: number; birthtime?: Date | number | null; mtime?: Date | number | null } = {};
    const isTauri = typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);

    if (isExternalNoteRef(fileName) && isTauri) {
      try {
        const extStat = await invoke<{ size: number; mtime: number; birthtime: number }>("stat_external_note", { fileName });
        fileStat = { size: extStat.size, mtime: extStat.mtime, birthtime: extStat.birthtime };
      } catch (err) {
        logger.warn("Could not stat external note, using content fallback:", err);
      }
    } else {
      const { pathFile } = await getFilePath(fileName);
      try {
        fileStat = await stat(pathFile, BASE_DIRECTORY);
      } catch (err) {
        logger.warn("Could not get fs.stat, using content fallback:", err);
      }
    }

    const wordCount = content.trim() ? content.trim().split(/\s+/).length : 0;
    const extIndex = fileName.lastIndexOf(".");
    const extension = extIndex !== -1 ? fileName.slice(extIndex) : ".txt";

    const contentBytes = new TextEncoder().encode(content).length;
    const size = typeof fileStat.size === "number" ? fileStat.size : contentBytes;
    let sizeFormatted = `${size} B`;
    if (size >= 1024 * 1024) {
      sizeFormatted = `${(size / (1024 * 1024)).toFixed(2)} MB`;
    } else if (size >= 1024) {
      sizeFormatted = `${(size / 1024).toFixed(2)} KB`;
    }

    const createdAt = formatDisplayDateTime(fileStat.birthtime || fileStat.mtime);
    const modifiedAt = formatDisplayDateTime(fileStat.mtime || fileStat.birthtime);

    const charCount = content.length;
    const paragraphCount = content.trim()
      ? content.split(/\n\s*\n/).filter(p => p.trim().length > 0).length
      : 0;

    const readMins = Math.ceil(wordCount / 200);
    const readingTime =
      wordCount === 0 ? "0 min" : readMins <= 1 ? "< 1 min" : `${readMins} min`;

    const rawPaper = readPaperList(getItem("paper", "[]"));
    const isPaper = rawPaper.includes(fileName);
    const status = isPaper ? "Archivado" : "Activo";

    return {
      createdAt,
      modifiedAt,
      wordCount,
      charCount,
      paragraphCount,
      readingTime,
      sizeFormatted,
      extension,
      status,
    };
  }, [getFilePath, getItem, readFile]);

  const getFileMtime = useCallback(async (fileName: string): Promise<number | null> => {
    try {
      const isTauri = typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
      if (isExternalNoteRef(fileName) && isTauri) {
        const extStat = await invoke<{ mtime: number }>("stat_external_note", { fileName });
        return typeof extStat.mtime === "number" ? extStat.mtime : null;
      }
      const { pathFile } = await getFilePath(fileName);
      const fileStat = await stat(pathFile, BASE_DIRECTORY);
      if (fileStat.mtime) {
        return fileStat.mtime instanceof Date
          ? fileStat.mtime.getTime()
          : typeof fileStat.mtime === "number"
          ? fileStat.mtime
          : new Date(fileStat.mtime).getTime();
      }
    } catch {
      return null;
    }
    return null;
  }, [getFilePath]);

  return {
    readFile,
    renameFile,
    deleteFile,
    createFile,
    getFiles,
    getFilesWithStats,
    saveFileContent,
    fileExists,
    getFilePath,
    resolveDisplayName,
    writeFile,
    getFileStats,
    getFileMtime,
  };
}

export default useFile;

export interface FileStats {
  createdAt: string;
  modifiedAt: string;
  wordCount: number;
  charCount: number;
  paragraphCount: number;
  readingTime: string;
  sizeFormatted: string;
  extension: string;
  status: string;
}

interface Files {
  renameFile: (oldName: string, newName: string, visibleSegment: string) => Promise<string>;
  deleteFile: (name: string) => Promise<void>;
  createFile: (name: string, content?: string) => Promise<string>;
  getFiles: () => Promise<string[]>;
  getFilesWithStats: () => Promise<{ files: string[]; stats: Record<string, FileItemStats>; folders: string[]; warnings?: string[] }>;
  fileExists: (name: string) => Promise<boolean>;
  saveFileContent: (name: string, content: string) => Promise<void>;
  getFilePath: (fileName: string) => Promise<{ pathFile: string }>;
  readFile: (name: string) => Promise<string>;
  resolveDisplayName: (fileName: string, currentName?: string) => string;
  writeFile: (name: string, text: string) => Promise<void>;
  getFileStats: (fileName: string) => Promise<FileStats>;
  getFileMtime: (fileName: string) => Promise<number | null>;
}
