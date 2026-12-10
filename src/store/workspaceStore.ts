import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { MAIN_FOLDER } from "../utils/consts.ts";
import { logger } from "../utils/logger.ts";
import { flushActiveEditors } from "../utils/editorPersistence.ts";
import {
  reloadWorkspacePreferences,
  savePersistentPreferencesNow,
} from "../utils/persistentPreferences.ts";
import { fileStore } from "./fileStore.ts";
import { refreshArchiveState } from "../utils/archiveState.ts";
import { enqueueExternalFileImport } from "../utils/fileImporter.ts";
import { clearOpenedNoteIdentities } from "../utils/noteIdentity.ts";

export interface ActiveWorkspaceInfo {
  workspaceId: string;
  workspaceRel: string;
  accountSub: string | null;
  epoch: number;
}

export interface WorkspaceStoreState extends ActiveWorkspaceInfo {
  isInitialized: boolean;
  isTransitioning: boolean;
  pendingExternalFiles: string[];
  initWorkspace: () => Promise<ActiveWorkspaceInfo>;
  setActiveWorkspace: (info: ActiveWorkspaceInfo) => void;
  setTransitioning: (value: boolean) => void;
  enqueueExternalFiles: (paths: string[]) => void;
  drainPendingExternalFiles: () => string[];
}

const DEFAULT_WORKSPACE_REL = `${MAIN_FOLDER}/workspaces/local`;

export const workspaceStore = create<WorkspaceStoreState>((set, get) => ({
  workspaceId: "local",
  workspaceRel: DEFAULT_WORKSPACE_REL,
  accountSub: null,
  epoch: 1,
  isInitialized: false,
  isTransitioning: false,
  pendingExternalFiles: [],

  initWorkspace: async () => {
    try {
      const info = await invoke<ActiveWorkspaceInfo>("workspace_get_active");
      const rel = info.workspaceRel.startsWith(`${MAIN_FOLDER}/`)
        ? info.workspaceRel
        : `${MAIN_FOLDER}/${info.workspaceRel}`;
      const normalized: ActiveWorkspaceInfo = {
        workspaceId: info.workspaceId,
        workspaceRel: rel,
        accountSub: info.accountSub ?? null,
        epoch: info.epoch,
      };
      set({ ...normalized, isInitialized: true });
      return normalized;
    } catch (err) {
      logger.warn("No se pudo consultar workspace_get_active; usando workspaces/local", err);
      const fallback: ActiveWorkspaceInfo = {
        workspaceId: "local",
        workspaceRel: DEFAULT_WORKSPACE_REL,
        accountSub: null,
        epoch: get().epoch,
      };
      set({ ...fallback, isInitialized: true });
      return fallback;
    }
  },

  setActiveWorkspace: info => {
    const rel = info.workspaceRel.startsWith(`${MAIN_FOLDER}/`)
      ? info.workspaceRel
      : `${MAIN_FOLDER}/${info.workspaceRel}`;
    set({
      workspaceId: info.workspaceId,
      workspaceRel: rel,
      accountSub: info.accountSub ?? null,
      epoch: info.epoch,
      isInitialized: true,
    });
  },

  setTransitioning: value => set({ isTransitioning: value }),

  enqueueExternalFiles: paths =>
    set(state => ({
      pendingExternalFiles: [...state.pendingExternalFiles, ...paths],
    })),

  drainPendingExternalFiles: () => {
    const queued = get().pendingExternalFiles;
    if (queued.length > 0) {
      set({ pendingExternalFiles: [] });
    }
    return queued;
  },
}));

export function getActiveWorkspaceFolder(): string {
  return workspaceStore.getState().workspaceRel || DEFAULT_WORKSPACE_REL;
}

export function getActiveWorkspaceEpoch(): number {
  return workspaceStore.getState().epoch;
}

/**
 * Coordina una transición atómica de workspace en el frontend:
 * guarda preferencias pendientes, persiste editores abiertos, ejecuta el cambio en Rust,
 * recarga preferencias/estado del nuevo workspace y drena archivos externos encolados.
 */
export async function runWorkspaceTransition(
  performTransition: (expectedEpoch: number) => Promise<ActiveWorkspaceInfo>,
): Promise<ActiveWorkspaceInfo> {
  const store = workspaceStore.getState();
  if (store.isTransitioning) {
    throw new Error("Ya hay un cambio de cuenta o workspace en progreso");
  }
  store.setTransitioning(true);
  try {
    await savePersistentPreferencesNow().catch(err => {
      logger.warn("No se pudieron guardar preferencias antes de cambiar de workspace:", err);
    });
    const editorsSaved = await flushActiveEditors();
    if (!editorsSaved) {
      throw new Error("No se pudieron guardar los cambios pendientes del editor antes de cambiar de cuenta");
    }
    const next = await performTransition(getActiveWorkspaceEpoch());
    clearOpenedNoteIdentities();
    workspaceStore.getState().setActiveWorkspace(next);
    await reloadWorkspacePreferences();
    await refreshArchiveState().catch(err => {
      logger.warn("No se pudo refrescar archivados tras cambiar de workspace:", err);
    });
    fileStore.getState().setSelectedFile({ name: "", content: "" });
    fileStore.getState().editedFile();
    return next;
  } finally {
    workspaceStore.getState().setTransitioning(false);
    const queued = workspaceStore.getState().drainPendingExternalFiles();
    if (queued.length > 0) {
      void enqueueExternalFileImport(queued).promise;
    }
  }
}
