import { exists, mkdir, readTextFile, writeTextFile } from "@tauri-apps/plugin-fs";
import { join } from "@tauri-apps/api/path";
import { BASE_DIRECTORY, MAIN_FOLDER } from "./consts.ts";
import { configStore, normalizeAppLanguage } from "../store/configStore.ts";
import { getActiveWorkspaceFolder, workspaceStore } from "../store/workspaceStore.ts";
import { logger } from "./logger.ts";

const GLOBAL_PREFERENCES_FILE_NAME = ".global_preferences.json";
const GLOBAL_PREFERENCES_BACKUP_FILE_NAME = ".global_preferences.json.bak";
const GLOBAL_PREFERENCES_CORRUPT_FILE_NAME = ".global_preferences.corrupt.json";

const PREFERENCES_FILE_NAME = ".preferences.json";
// The webview can only truncate-and-write files (no atomic rename is granted to
// it), so every save first stores a complete copy here. A crash while the main
// file is being rewritten therefore always leaves one complete, parseable copy.
const PREFERENCES_BACKUP_FILE_NAME = ".preferences.json.bak";
// Unreadable main files are preserved here before anything overwrites them.
const PREFERENCES_CORRUPT_FILE_NAME = ".preferences.corrupt.json";
export const BACKUP_PREFERENCES_FILE_NAME = ".lyra_preferences.json";

let preferencesDirtyNotifier: (() => void) | null = null;
let isApplyingRestoredPreferences = false;

export function setPreferencesDirtyNotifier(notifier: (() => void) | null): void {
  preferencesDirtyNotifier = notifier;
}

export async function ensurePreferencesDirectory(): Promise<void> {
  try {
    const activeFolder = getActiveWorkspaceFolder();
    const folderExists = await exists(activeFolder, BASE_DIRECTORY);
    if (!folderExists) {
      await mkdir(activeFolder, { ...BASE_DIRECTORY, recursive: true });
    }
  } catch (err: unknown) {
    const msg = String(err);
    if (
      !msg.includes("os error 17") &&
      !msg.includes("ya existe") &&
      !msg.includes("AlreadyExists")
    ) {
      logger.warn("ensurePreferencesDirectory warning:", err);
    }
  }
}

export const GLOBAL_PERSISTENT_KEYS = [
  "theme",
  "font",
  "font-size",
  "align-text",
  "spacing",
  "word-count",
  "last-modified",
  "paragraph-focus",
  "language",
  "app-language",
  "lyra_theme_migrated_v2",
  "scroll-speed",
  "show-file-extension",
  "caret-particles",
  "spellcheck-mode",
] as const;

export const WORKSPACE_PERSISTENT_KEYS = [
  "sortOption",
  "folderOrder",
  "fileOrder",
  "noteSortNames",
  "folderExpanded",
  "folderColors",
  "folderTextColors",
  "folderIconColors",
  "folderDividerColors",
  "folderIcons",
  "noteVisibleNames",
  "folderVisibleNames",
  "metadataIdentityBindings",
  "metadataIdentityHistory",
  "paper",
  "lyra_initialized",
  "welcome_dismissed",
  "welcome_manually_restored",
] as const;

export const PERSISTENT_KEYS = [
  ...GLOBAL_PERSISTENT_KEYS,
  ...WORKSPACE_PERSISTENT_KEYS,
] as const;

export type PersistentKey = (typeof PERSISTENT_KEYS)[number];

export interface PreferencesData {
  theme?: string;
  font?: string;
  "font-size"?: string;
  "align-text"?: string;
  spacing?: string | number;
  "word-count"?: string | boolean;
  "last-modified"?: string | boolean;
  "paragraph-focus"?: string | boolean;
  sortOption?: string;
  folderOrder?: string;
  fileOrder?: string;
  noteSortNames?: string;
  folderExpanded?: string;
  folderColors?: string;
  folderTextColors?: string;
  folderIconColors?: string;
  folderDividerColors?: string;
  folderIcons?: string;
  noteVisibleNames?: string;
  folderVisibleNames?: string;
  metadataIdentityBindings?: string;
  metadataIdentityHistory?: string;
  paper?: string[];
  language?: string;
  "app-language"?: string;
  lyra_initialized?: string | boolean;
  lyra_theme_migrated_v2?: string | boolean;
  welcome_dismissed?: string | boolean;
  welcome_manually_restored?: string | boolean;
  "scroll-speed"?: string | number;
  "show-file-extension"?: string | boolean;
  "caret-particles"?: string | boolean;
  "spellcheck-mode"?: string;
  initialized?: boolean;
  updatedAt?: number;
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;

export async function getGlobalPreferencesFilePath(): Promise<string> {
  return join(MAIN_FOLDER, GLOBAL_PREFERENCES_FILE_NAME);
}

async function getGlobalPreferencesBackupFilePath(): Promise<string> {
  return join(MAIN_FOLDER, GLOBAL_PREFERENCES_BACKUP_FILE_NAME);
}

export async function getPreferencesFilePath(): Promise<string> {
  return join(getActiveWorkspaceFolder(), PREFERENCES_FILE_NAME);
}

async function getPreferencesBackupFilePath(): Promise<string> {
  return join(getActiveWorkspaceFolder(), PREFERENCES_BACKUP_FILE_NAME);
}

function parsePreferencesObject(raw: string): PreferencesData | null {
  if (!raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as PreferencesData : null;
  } catch {
    return null;
  }
}

async function readJsonWithRecovery(
  filePath: string,
  backupPath: string,
  corruptPath: string
): Promise<{ data: PreferencesData | null; recovered: boolean }> {
  const content = await readTextFile(filePath, BASE_DIRECTORY);
  const data = parsePreferencesObject(content);
  if (data) return { data, recovered: false };

  logger.error("El archivo de preferencias está vacío o dañado; se intentará restaurar la copia de respaldo");
  if (content.length > 0) {
    try {
      await writeTextFile(corruptPath, content, BASE_DIRECTORY);
    } catch (err) {
      logger.error("No se pudo conservar el archivo de preferencias dañado:", err);
    }
  }
  try {
    if (await exists(backupPath, BASE_DIRECTORY)) {
      const backup = parsePreferencesObject(await readTextFile(backupPath, BASE_DIRECTORY));
      if (backup) return { data: backup, recovered: true };
    }
  } catch (err) {
    logger.error("No se pudo leer la copia de respaldo de preferencias:", err);
  }
  logger.error("No existe una copia de respaldo válida de las preferencias; se conservan los valores locales");
  return { data: null, recovered: false };
}

async function writeJsonWithBackup(
  filePath: string,
  backupPath: string,
  serialized: string
): Promise<void> {
  try {
    await writeTextFile(backupPath, serialized, BASE_DIRECTORY);
  } catch (err) {
    logger.warn("No se pudo actualizar la copia de respaldo de preferencias:", err);
  }
  await writeTextFile(filePath, serialized, BASE_DIRECTORY);
}

async function loadGlobalPreferencesFromDisk(): Promise<void> {
  try {
    if (!(await exists(MAIN_FOLDER, BASE_DIRECTORY))) {
      await mkdir(MAIN_FOLDER, { ...BASE_DIRECTORY, recursive: true });
    }
    const globalPath = await getGlobalPreferencesFilePath();
    if (!(await exists(globalPath, BASE_DIRECTORY))) return;

    const { data, recovered } = await readJsonWithRecovery(
      globalPath,
      await getGlobalPreferencesBackupFilePath(),
      await join(MAIN_FOLDER, GLOBAL_PREFERENCES_CORRUPT_FILE_NAME)
    );
    if (!data) return;

    for (const key of GLOBAL_PERSISTENT_KEYS) {
      const val = data[key];
      if (val !== undefined && val !== null) {
        window.localStorage.setItem(key, String(val));
      }
    }
    configStore
      .getState()
      .setLanguage(normalizeAppLanguage(window.localStorage.getItem("app-language")));
    if (recovered) {
      await writeJsonWithBackup(
        globalPath,
        await getGlobalPreferencesBackupFilePath(),
        JSON.stringify(data, null, 2)
      );
    }
  } catch (err) {
    logger.warn("No se pudo cargar .global_preferences.json:", err);
  }
}

/**
 * Recarga exclusivamente las preferencias del workspace activo tras una transición
 * de cuenta, limpiando primero las claves de contenido del workspace anterior y
 * conservando intactas las preferencias globales del equipo.
 */
export async function reloadWorkspacePreferences(): Promise<void> {
  for (const key of WORKSPACE_PERSISTENT_KEYS) {
    if (key === "paper") {
      window.localStorage.setItem("paper", JSON.stringify([]));
    } else {
      window.localStorage.removeItem(key);
    }
  }
  await initPersistentPreferencesInternal();
}

let initPreferencesPromise: Promise<void> | null = null;
let startupPreferencesPromise: Promise<void> | null = null;

export function initStartupPreferences(): Promise<void> {
  startupPreferencesPromise ??= initPersistentPreferences();
  return startupPreferencesPromise;
}

export async function initPersistentPreferences(): Promise<void> {
  if (initPreferencesPromise) {
    return initPreferencesPromise;
  }
  initPreferencesPromise = initPersistentPreferencesInternal().finally(() => {
    initPreferencesPromise = null;
  });
  return initPreferencesPromise;
}

async function initPersistentPreferencesInternal(): Promise<void> {
  try {
    await workspaceStore.getState().initWorkspace();
    await loadGlobalPreferencesFromDisk();
    await ensurePreferencesDirectory();
    const activeFolder = getActiveWorkspaceFolder();
    const filePath = await getPreferencesFilePath();
    const hasFile = await exists(filePath, BASE_DIRECTORY);

    if (hasFile) {
      const { data: fileData, recovered } = await readJsonWithRecovery(
        filePath,
        await getPreferencesBackupFilePath(),
        await join(activeFolder, PREFERENCES_CORRUPT_FILE_NAME)
      );
      if (fileData) {
        let needsSave = recovered;

        // 1. Sincronizar 'paper' (Archivados)
        const localPaperRaw = window.localStorage.getItem("paper");
        let localPaper: string[] | null = null;
        if (localPaperRaw !== null) {
          try {
            const parsed = JSON.parse(localPaperRaw);
            if (Array.isArray(parsed)) localPaper = parsed;
          } catch {}
        }

        const filePaper = Array.isArray(fileData.paper) ? fileData.paper : null;

        if (filePaper !== null) {
          window.localStorage.setItem("paper", JSON.stringify(filePaper));
        } else if (localPaper !== null) {
          fileData.paper = localPaper;
          needsSave = true;
        } else {
          window.localStorage.setItem("paper", JSON.stringify([]));
          fileData.paper = [];
          needsSave = true;
        }

        // 2. Sincronizar el resto de preferencias de workspace
        const isThemeMigrated =
          fileData.lyra_theme_migrated_v2 === true ||
          fileData.lyra_theme_migrated_v2 === "true" ||
          window.localStorage.getItem("lyra_theme_migrated_v2") === "true";

        if (!isThemeMigrated) {
          fileData.theme = "auto";
          fileData.lyra_theme_migrated_v2 = true;
          window.localStorage.setItem("theme", "auto");
          window.localStorage.setItem("lyra_theme_migrated_v2", "true");
          needsSave = true;
        }

        for (const key of WORKSPACE_PERSISTENT_KEYS) {
          if (key === "paper") continue;
          const fileVal = fileData[key];
          const localVal = window.localStorage.getItem(key);

          if (fileVal !== undefined && fileVal !== null) {
            window.localStorage.setItem(key, String(fileVal));
          } else if (localVal !== null && fileVal === undefined) {
            (fileData as Record<string, unknown>)[key] = localVal;
            needsSave = true;
          }
        }

        if (fileData.initialized || fileData.lyra_initialized) {
          window.localStorage.setItem("lyra_initialized", "true");
        }

        const effectiveTimestamp = Number(fileData.updatedAt || Date.now());
        window.localStorage.setItem("lyra_preferences_updated_at", String(effectiveTimestamp));

        if (needsSave) {
          const now = Date.now();
          fileData.updatedAt = now;
          window.localStorage.setItem("lyra_preferences_updated_at", String(now));
          await writeJsonWithBackup(
            filePath,
            await getPreferencesBackupFilePath(),
            JSON.stringify(fileData, null, 2)
          );
        }

        configStore.getState().bumpPrefTick();
        configStore.getState().toggleThemeTick();
      }
    } else {
      // Si no existe el archivo .preferences.json en disco, es un inicio limpio o la carpeta se reseteó.
      // Purgamos residuos huérfanos de archivados o estado de bienvenida previo.
      if (typeof window !== "undefined" && window.localStorage) {
        window.localStorage.removeItem("welcome_dismissed");
        window.localStorage.removeItem("welcome_manually_restored");
        window.localStorage.setItem("paper", JSON.stringify([]));
        configStore.getState().bumpPrefTick();
      }
      await savePersistentPreferencesNow();
    }
  } catch (err) {
    logger.error("Error al inicializar preferencias persistentes:", err);
  }
}

interface QueuedSave {
  resolve: () => void;
  reject: (err: unknown) => void;
}

let isWriting = false;
let pendingQueue: QueuedSave[] = [];

export function savePersistentPreferencesNow(): Promise<void> {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }

  return new Promise<void>((resolve, reject) => {
    pendingQueue.push({ resolve, reject });
    void processSaveQueue();
  });
}

async function processSaveQueue(): Promise<void> {
  if (isWriting) return;
  if (pendingQueue.length === 0) return;

  isWriting = true;
  const currentBatch = [...pendingQueue];
  pendingQueue = [];

  try {
    await ensurePreferencesDirectory();
    const globalPath = await getGlobalPreferencesFilePath();
    const filePath = await getPreferencesFilePath();
    const now = Date.now();

    const globalData: Record<string, unknown> = {
      schema_version: 1,
      updatedAt: now,
    };
    for (const key of GLOBAL_PERSISTENT_KEYS) {
      const val = window.localStorage.getItem(key);
      if (val !== null) {
        globalData[key] = val;
      }
    }
    await writeJsonWithBackup(
      globalPath,
      await getGlobalPreferencesBackupFilePath(),
      JSON.stringify(globalData, null, 2)
    );

    const wsData: PreferencesData = {
      updatedAt: now,
      initialized: true,
    };
    for (const key of WORKSPACE_PERSISTENT_KEYS) {
      const val = window.localStorage.getItem(key);
      if (val !== null) {
        if (key === "paper") {
          try {
            wsData.paper = JSON.parse(val);
          } catch {
            wsData.paper = [];
          }
        } else {
          (wsData as Record<string, unknown>)[key] = val;
        }
      }
    }
    await writeJsonWithBackup(
      filePath,
      await getPreferencesBackupFilePath(),
      JSON.stringify(wsData, null, 2)
    );
    window.localStorage.setItem("lyra_preferences_updated_at", String(now));

    const backupChanged = await exportSanitizedPreferencesToWorkspace();
    if (backupChanged && !isApplyingRestoredPreferences && preferencesDirtyNotifier) {
      preferencesDirtyNotifier();
    }

    for (const req of currentBatch) {
      req.resolve();
    }
  } catch (err) {
    logger.error("Error al guardar preferencias persistentes en disco:", err);
    for (const req of currentBatch) {
      req.reject(err);
    }
  } finally {
    isWriting = false;
    if (pendingQueue.length > 0) {
      void processSaveQueue();
    }
  }
}

export async function flushPersistentPreferences(): Promise<void> {
  return savePersistentPreferencesNow();
}

export function scheduleSavePersistentPreferences(): void {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
  }
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void savePersistentPreferencesNow();
  }, 150);
}

function buildSanitizedPreferencesBackupPayload(): string {
  const preferences: Record<string, unknown> = {};
  for (const key of PERSISTENT_KEYS) {
    const val = window.localStorage.getItem(key);
    if (val === null) continue;
    if (key === "paper") {
      try {
        const parsed: unknown = JSON.parse(val);
        preferences[key] = Array.isArray(parsed) ? parsed : [];
      } catch {
        preferences[key] = [];
      }
    } else {
      preferences[key] = val;
    }
  }
  return JSON.stringify(
    {
      schemaVersion: 1,
      preferences,
    },
    null,
    2
  );
}

export async function exportSanitizedPreferencesToWorkspace(): Promise<boolean> {
  try {
    await ensurePreferencesDirectory();
    const backupPath = await join(getActiveWorkspaceFolder(), BACKUP_PREFERENCES_FILE_NAME);
    const serialized = buildSanitizedPreferencesBackupPayload();
    if (await exists(backupPath, BASE_DIRECTORY)) {
      try {
        const current = await readTextFile(backupPath, BASE_DIRECTORY);
        if (current === serialized) {
          return false;
        }
      } catch {
        // Si no se pudo leer, reescribir con el contenido sanitizado actualizado.
      }
    }
    await writeTextFile(backupPath, serialized, BASE_DIRECTORY);
    return true;
  } catch (err) {
    logger.warn("No se pudo exportar .lyra_preferences.json:", err);
    return false;
  }
}

const SORTED_PERSISTENT_KEYS = [...PERSISTENT_KEYS].sort();

export function canonicalizeSanitizedPreferences(raw: unknown): Record<string, unknown> | null {
  let obj: Record<string, unknown> | null = null;
  if (typeof raw === "string") {
    obj = parsePreferencesObject(raw) as Record<string, unknown> | null;
  } else if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }
  if (!obj) return null;

  const nested = obj.preferences;
  const source =
    nested !== null && typeof nested === "object" && !Array.isArray(nested)
      ? (nested as Record<string, unknown>)
      : obj;

  const canonical: Record<string, unknown> = {};
  for (const key of SORTED_PERSISTENT_KEYS) {
    const val = source[key];
    if (val === undefined || val === null) continue;
    if (key === "paper") {
      canonical[key] = Array.isArray(val) ? val.map(v => String(v)) : [];
    } else {
      canonical[key] = String(val);
    }
  }
  return canonical;
}

export function areSanitizedPreferencesEqual(
  remoteJson: string,
  localJsonOverride?: string
): boolean {
  const remoteCanonical = canonicalizeSanitizedPreferences(remoteJson);
  if (!remoteCanonical) return true;
  const localCanonical = canonicalizeSanitizedPreferences(
    localJsonOverride ?? buildSanitizedPreferencesBackupPayload()
  );
  if (!localCanonical) return false;
  return JSON.stringify(remoteCanonical) === JSON.stringify(localCanonical);
}

export async function applyRestoredPreferencesFromJson(raw: string): Promise<boolean> {
  try {
    const parsed = parsePreferencesObject(raw) as
      | (PreferencesData & { preferences?: Record<string, unknown> })
      | null;
    if (!parsed) return false;

    const source =
      parsed.preferences &&
      typeof parsed.preferences === "object" &&
      !Array.isArray(parsed.preferences)
        ? parsed.preferences
        : (parsed as Record<string, unknown>);

    isApplyingRestoredPreferences = true;
    try {
      for (const key of PERSISTENT_KEYS) {
        const val = source[key];
        if (val === undefined || val === null) continue;
        if (key === "paper") {
          window.localStorage.setItem("paper", JSON.stringify(Array.isArray(val) ? val : []));
        } else {
          window.localStorage.setItem(key, String(val));
        }
      }

      const config = configStore.getState();
      config.setLanguage(normalizeAppLanguage(window.localStorage.getItem("app-language")));
      const spellMode = window.localStorage.getItem("spellcheck-mode");
      if (spellMode === "off" || spellMode === "es" || spellMode === "en" || spellMode === "es+en") {
        config.setSpellcheckMode(spellMode);
      }
      config.bumpSpellcheckTick();

      await savePersistentPreferencesNow();

      config.bumpPrefTick();
      config.toggleThemeTick();
      return true;
    } finally {
      isApplyingRestoredPreferences = false;
    }
  } catch (err) {
    logger.warn("No se pudo aplicar .lyra_preferences.json restaurado:", err);
    return false;
  }
}

export async function applyRestoredPreferencesFromBackup(): Promise<boolean> {
  try {
    const backupPath = await join(getActiveWorkspaceFolder(), BACKUP_PREFERENCES_FILE_NAME);
    if (!(await exists(backupPath, BASE_DIRECTORY))) {
      return false;
    }
    const raw = await readTextFile(backupPath, BASE_DIRECTORY);
    return applyRestoredPreferencesFromJson(raw);
  } catch (err) {
    logger.warn("No se pudo aplicar .lyra_preferences.json restaurado:", err);
    return false;
  }
}
