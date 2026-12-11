import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { notification } from "../utils/helpers.ts";
import { autoArchiveWelcomeOnSync } from "../utils/welcome.ts";
import { refreshArchiveState } from "../utils/archiveState.ts";
import {
  accountLabel,
  hasManageableLocalNotes,
  nextPendingRequest,
  shouldRefreshPending,
  type PendingAuthorizationRequest,
} from "../utils/pendingAuthorization.ts";
import { fileStore } from "./fileStore.ts";
import { acceptsSyncCompletion, isVisibleSyncReason, shouldAcceptSyncStart, shouldShowSyncStart, type SyncReason } from "../utils/syncEventPolicy.ts";
import { useToastStore } from "./toastStore.ts";
import { noteLabel } from "../utils/noteName.ts";
import { logger } from "../utils/logger.ts";
import { GDRIVE_REMOTE_SYNC_ENABLED } from "../utils/gdriveRemote.ts";
import { getActiveWorkspaceEpoch, runWorkspaceTransition } from "./workspaceStore.ts";
import { t } from "../i18n/index.ts";
import {
  applyRestoredPreferencesFromBackup,
  applyRestoredPreferencesFromJson,
  areSanitizedPreferencesEqual,
  BACKUP_PREFERENCES_FILE_NAME,
  exportSanitizedPreferencesToWorkspace,
  flushPersistentPreferences,
  setPreferencesDirtyNotifier,
} from "../utils/persistentPreferences.ts";

export interface SyncStatusPayload {
  is_connected: boolean;
  is_syncing: boolean;
  user_email?: string | null;
  user_name?: string | null;
  user_photo?: string | null;
  last_sync_timestamp?: number | null;
  last_error?: string | null;
  auto_sync_enabled: boolean;
  backend_version?: string | null;
  backend_build_timestamp?: string | null;
}

export interface SyncResultPayload {
  sync_id?: string;
  uploaded: string[];
  downloaded: string[];
  conflicts: string[];
  deleted_remote: string[];
  errors: string[];
  pending_authorization?: boolean;
  blocked_uploads?: string[];
  archive_conflicts?: string[];
  health_status?: BackupHealthStatus | null;
  skipped_items?: SkippedBackupItem[];
  unresolved_conflicts?: ConflictRecordView[];
  remote_preferences_json?: string | null;
}

export type PendingAuthorizationPayload = PendingAuthorizationRequest;

export interface LocalNoteStatus {
  noteId: string;
  name: string;
  status: "authorized" | "pending" | "declined" | "internal" | "blocked";
}

interface LocalNoteManagement {
  accountKey: string;
  accountEmail?: string | null;
  notes: LocalNoteStatus[];
  request: PendingAuthorizationRequest | null;
}

export interface UserProfilePayload {
  email: string;
  name?: string | null;
  picture?: string | null;
}

export type BackupHealthStatus =
  | "Healthy"
  | "PartialWithSkipped"
  | "QuotaExceeded"
  | "NeedsAttention"
  | "ProtocolUnsupported"
  | "HasConflicts";

export interface SkippedBackupItem {
  rel_path: string;
  reason: string;
}

export interface ConflictRecordView {
  conflict_id: string;
  rel_path: string;
  conflict_copy_path: string;
  kind: "DualVersion" | "EditedAfterRemoteDelete";
  local_sha256: string;
  remote_available: boolean;
}

export interface PersistentSyncNotification {
  notification_id: string;
  title: string;
  message: string;
  acknowledged: boolean;
  created_at_ms: number;
}

export type ConflictResolutionAction =
  | { type: "dual_version"; action: "KeepLocal" | "KeepRemote" | "KeepBoth" }
  | { type: "remote_deleted"; action: "KeepLocal" | "DiscardLocal" };

export const AUTO_BACKUP_DEBOUNCE_MS = 120_000;
export const AUTO_BACKUP_MAX_WAIT_MS = 600_000;
export const CLOSE_FLUSH_TIMEOUT_MS = 5_000;

/**
 * Marcador local (por equipo, fuera de PERSISTENT_KEYS: nunca se respalda en Drive) que indica
 * que hay cambios sin respaldar. Sobrevive a cierres interrumpidos y fuerza un respaldo al arrancar.
 */
export const PENDING_BACKUP_MARKER_KEY = "lyra_drive_backup_pending";

export function readPendingBackupMarker(): boolean {
  try {
    return typeof window !== "undefined" && window.localStorage?.getItem(PENDING_BACKUP_MARKER_KEY) === "1";
  } catch {
    return false;
  }
}

export function writePendingBackupMarker(pending: boolean): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    if (pending) window.localStorage.setItem(PENDING_BACKUP_MARKER_KEY, "1");
    else window.localStorage.removeItem(PENDING_BACKUP_MARKER_KEY);
  } catch {
    // Sin almacenamiento disponible: el respaldo seguirá dependiendo del escaneo de arranque.
  }
}

/** Se incrementa con cada cambio local; permite saber si llegaron cambios durante un respaldo. */
let dirtyRevision = 0;

export type CloseFlushOutcome = "done" | "timeout";

/**
 * Ejecuta el vaciado de cierre bajo un único límite de tiempo. Al vencer, señala la cancelación
 * (AbortSignal) al trabajo en curso, pide al backend cancelar el ciclo y deja el marcador pendiente
 * para que el siguiente arranque fuerce un respaldo inmediato.
 */
export async function performCloseFlush(options: {
  work: (signal: AbortSignal) => Promise<void>;
  cancelBackend: () => Promise<void>;
  timeoutMs?: number;
  cancelGraceMs?: number;
}): Promise<CloseFlushOutcome> {
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? CLOSE_FLUSH_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<"timeout">(resolve => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  const work = options
    .work(controller.signal)
    .then((): CloseFlushOutcome => "done")
    .catch((): CloseFlushOutcome => "done");
  const outcome = await Promise.race([work, timeout]);
  if (timer !== null) clearTimeout(timer);
  if (outcome === "timeout") {
    controller.abort();
    writePendingBackupMarker(true);
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      options.cancelBackend().catch(() => undefined),
      new Promise<void>(resolve => {
        graceTimer = setTimeout(resolve, options.cancelGraceMs ?? 1_000);
      }),
    ]);
    if (graceTimer !== null) clearTimeout(graceTimer);
  }
  return outcome;
}

export interface SyncStoreState {
  isConnected: boolean;
  isSyncing: boolean;
  userEmail: string | null;
  userName: string | null;
  userPhoto: string | null;
  lastSyncTimestamp: number | null;
  lastError: string | null;
  isInitialized: boolean;
  backendVersion: string | null;
  backendBuildTimestamp: string | null;
  pendingAuthorization: PendingAuthorizationRequest | null;
  isAuthorizingPending: boolean;
  pendingAuthorizationError: string | null;
  managementNotes: LocalNoteStatus[] | null;
  managementAccountLabel: string | null;
  hasManageableNotes: boolean;
  autoBackupEnabled: boolean;
  healthStatus: BackupHealthStatus;
  skippedItems: SkippedBackupItem[];
  unresolvedConflicts: ConflictRecordView[];
  persistentNotifications: PersistentSyncNotification[];
  pendingAccountTransition: boolean;
  pendingPreferencesDecision: string | null;
  dirty: boolean;

  fetchStatus: () => Promise<void>;
  login: () => Promise<void>;
  loginComplete: (copyLocalToAccount?: boolean) => Promise<void>;
  cancelLogin: () => Promise<void>;
  logout: () => Promise<boolean>;
  logoutV3: (copyToLocal: boolean) => Promise<boolean>;
  syncNow: (silent?: boolean, force?: boolean, reason?: "background" | "authorization" | "snapshot_restore" | "snapshot_use_local" | "initial_merge_backup") => Promise<void>;
  scheduleAutoBackup: (onSyncStart?: () => void) => void;
  cancelAutoBackup: () => void;
  flushBackupOnClose: (signal?: AbortSignal) => Promise<void>;
  resumePendingBackupIfOnline: () => void;
  setAutoBackupEnabled: (enabled: boolean) => void;
  resolvePreferencesDecision: (choice: "apply_remote" | "keep_local") => Promise<void>;
  resolveConflict: (conflictId: string, resolution: ConflictResolutionAction, expectedLocalSha256: string) => Promise<void>;
  refreshNotifications: () => Promise<void>;
  acknowledgeNotification: (notificationId: string) => Promise<void>;
  refreshPendingAuthorization: () => Promise<void>;
  checkManageableNotes: () => Promise<boolean>;
  authorizePending: (selectedIds: string[]) => Promise<void>;
  manageLocalNotes: (reopenDeclined?: boolean) => Promise<void>;
  dismissPending: () => Promise<void>;
}

let listenersInitialized = false;
let listenersPromise: Promise<void> | null = null;
let activeSyncToastId: string | null = null;
let activeBackendSyncId: string | null = null;
let activeBackendSyncReason: SyncReason = "background";
let activeBackendRequestId: string | null = null;
const visibleSyncRequests = new Set<string>();
let activeLoginRequestId: string | null = null;
let loginInProgress = false;
let logoutInProgress = false;
let connectionGeneration = 0;
let isManualSyncActive = false;
let syncQueued = false;
let queuedIsManual = false;
let queuedReason: "background" | "authorization" = "background";
let frontendSyncInvokeActive = false;
let autoSyncThrottleTimer: ReturnType<typeof setTimeout> | null = null;
let autoBackupDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let autoBackupMaxWaitTimer: ReturnType<typeof setTimeout> | null = null;
let lastAutoSyncTimestamp = 0;
let notifiedArchiveConflicts = new Set<string>();
const AUTO_SYNC_MIN_INTERVAL_MS = 5_000;

/** Solicitudes que el usuario descartó en esta sesión (no se autorizó nada). */
const dismissedPendingRequestIds = new Set<string>();

export type PreSyncHandler = () => Promise<boolean>;
let preSyncHandler: PreSyncHandler | null = null;

export function registerPreSyncHandler(handler: PreSyncHandler): () => void {
  preSyncHandler = handler;
  return () => {
    if (preSyncHandler === handler) {
      preSyncHandler = null;
    }
  };
}

function showSyncToast(): void {
  const currentToasts = useToastStore.getState().toasts;
  if (activeSyncToastId !== null && currentToasts.some(t => t.id === activeSyncToastId)) {
    return;
  }
  activeSyncToastId = useToastStore.getState().addToast("loading", t("sync.syncing"), undefined, 0);
}

function dismissSyncToast(): void {
  if (activeSyncToastId !== null) {
    useToastStore.getState().removeToast(activeSyncToastId);
    activeSyncToastId = null;
  }
}

function initSyncListeners(): Promise<void> {
  if (!GDRIVE_REMOTE_SYNC_ENABLED || listenersInitialized || typeof window === "undefined") return Promise.resolve();
  if (listenersPromise) return listenersPromise;
  listenersPromise = registerSyncListeners().finally(() => { listenersPromise = null; });
  return listenersPromise;
}

async function registerSyncListeners(): Promise<void> {
  const registrations = [listen<{ sync_id: string; reason: SyncReason; request_id?: string | null }>("gdrive:sync_started", event => {
    if (!logoutInProgress && shouldAcceptSyncStart(
      useSyncStore.getState().isConnected, loginInProgress,
      event.payload.reason, event.payload.request_id, visibleSyncRequests,
    )) {
      activeBackendSyncId = event.payload.sync_id;
      activeBackendRequestId = event.payload.request_id ?? null;
      const visible = shouldShowSyncStart(event.payload.reason, activeBackendRequestId, visibleSyncRequests);
      activeBackendSyncReason = visible ? event.payload.reason : "background";
      useSyncStore.setState({ isSyncing: true, lastError: null });
      if (visible) showSyncToast();
      else dismissSyncToast();
    }
  }),
  listen("gdrive:download_start", () => {}),

  listen<{ name: string }>("gdrive:file_downloaded", event => {
    const fileName = event.payload?.name;
    if (fileName) {
      fileStore.getState().updateListFiles(fileName);
      fileStore.getState().editedFile();
    }
  }),

  listen("gdrive:download_finish", () => {}),

  listen<SyncResultPayload>("gdrive:sync_finished", event => {
    if (logoutInProgress || !acceptsSyncCompletion(activeBackendSyncId, event.payload.sync_id, useSyncStore.getState().isConnected, loginInProgress)) return;
    const completedReason = activeBackendSyncReason;
    if (activeBackendRequestId) visibleSyncRequests.delete(activeBackendRequestId);
    if (activeBackendRequestId === activeLoginRequestId) activeLoginRequestId = null;
    activeBackendSyncId = null;
    activeBackendRequestId = null;
    activeBackendSyncReason = "background";
    dismissSyncToast();
    const res = event.payload;
    const hasErrors = Boolean(res && res.errors && res.errors.length > 0);
    if (hasErrors && !isManualSyncActive) notification("error", t("sync.syncError"));
    else if (!isManualSyncActive && isVisibleSyncReason(completedReason) && !res.pending_authorization &&
      res && (res.uploaded.length + res.downloaded.length + res.deleted_remote.length > 0))
      notification("success", t("sync.syncCompleted"));
    useSyncStore.setState(state => ({
      isSyncing: false,
      lastSyncTimestamp: Date.now(),
      lastError: hasErrors ? res.errors[0] : null,
      healthStatus: res.health_status ?? state.healthStatus,
      skippedItems: res.skipped_items ?? state.skippedItems,
      unresolvedConflicts: res.unresolved_conflicts ?? state.unresolvedConflicts,
    }));
    void useSyncStore.getState().refreshNotifications();
    if (!frontendSyncInvokeActive && syncQueued) {
      const manual = queuedIsManual;
      const reason = queuedReason;
      syncQueued = false;
      queuedIsManual = false;
      queuedReason = "background";
      setTimeout(() => void useSyncStore.getState().syncNow(!manual, true, reason), 0);
    }
    if (shouldRefreshPending(res)) {
      void useSyncStore.getState().refreshPendingAuthorization();
    } else {
      useSyncStore.setState({ pendingAuthorization: null, pendingAuthorizationError: null });
    }
    if (res && (res.downloaded.length > 0 || res.conflicts.length > 0)) {
      void autoArchiveWelcomeOnSync(res.downloaded).then(archived => {
        if (archived && useSyncStore.getState().isConnected && navigator.onLine) {
          void useSyncStore.getState().syncNow(true);
        }
      }).finally(() => {
        fileStore.getState().editedFile();
      });
    }
    void refreshArchiveState().then(projection => {
      const current = new Set(projection.conflictNames);
      const fresh = projection.conflictNames.filter(name => !notifiedArchiveConflicts.has(name));
      notifiedArchiveConflicts = current;
      if (fresh.length > 0) {
        notification("info", t("sync.archiveConflictResolved", { names: fresh.map(noteLabel).join(", ") }));
      }
    }).catch(error => logger.warn("Could not refresh archive state", error));
  }),

  listen<{ sync_id: string; message: string }>("gdrive:sync_error", event => {
    logger.error("[SyncListener] Evento gdrive:sync_error recibido:", event.payload);
    if (logoutInProgress || !acceptsSyncCompletion(activeBackendSyncId, event.payload.sync_id, useSyncStore.getState().isConnected, loginInProgress)) return;
    activeBackendSyncId = null;
    if (activeBackendRequestId) visibleSyncRequests.delete(activeBackendRequestId);
    if (activeBackendRequestId === activeLoginRequestId) activeLoginRequestId = null;
    activeBackendRequestId = null;
    activeBackendSyncReason = "background";
    dismissSyncToast();
    if (!isManualSyncActive) notification("error", t("sync.syncError"));
    useSyncStore.setState({ isSyncing: false, lastError: event.payload.message });
  })];
  const results = await Promise.allSettled(registrations);
  if (results.some(result => result.status === "rejected")) {
    for (const result of results) {
      if (result.status === "fulfilled") result.value();
    }
    throw new Error("Could not register all Google Drive listeners");
  }
  listenersInitialized = true;
}

let unlistenCloseRequested: (() => void) | null = null;
let isClosing = false;

export async function initCloseFlushListener(): Promise<() => void> {
  if (unlistenCloseRequested || typeof window === "undefined") {
    return () => {};
  }
  const isTauri = Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
  if (!isTauri) {
    return () => {};
  }
  const appWindow = getCurrentWindow();
  const unlisten = await appWindow.onCloseRequested(async event => {
    const state = useSyncStore.getState();
    const isOnline = typeof navigator === "undefined" || navigator.onLine;
    const exitRequested = await invoke<boolean>("is_app_exit_requested").catch(() => true);

    if (!exitRequested) {
      event.preventDefault();
      if (!state.dirty || !state.isConnected || !isOnline || isClosing) {
        return;
      }
      isClosing = true;
      try {
        await performCloseFlush({
          work: async signal => {
            if (preSyncHandler) {
              await preSyncHandler();
            }
            await state.flushBackupOnClose(signal);
          },
          cancelBackend: async () => {
            await invoke("gdrive_cancel_sync");
          },
        });
      } finally {
        isClosing = false;
      }
      return;
    }

    if (!state.dirty || !state.isConnected || !isOnline || isClosing) {
      return;
    }
    event.preventDefault();
    isClosing = true;
    try {
      await performCloseFlush({
        work: async signal => {
          if (preSyncHandler) {
            await preSyncHandler();
          }
          await state.flushBackupOnClose(signal);
        },
        cancelBackend: async () => {
          await invoke("gdrive_cancel_sync");
        },
      });
    } finally {
      try {
        await appWindow.destroy();
      } catch (err) {
        isClosing = false;
        logger.warn("No se pudo destruir la ventana tras el vaciado de cierre:", err);
      }
    }
  });
  unlistenCloseRequested = unlisten;
  return () => {
    unlistenCloseRequested?.();
    unlistenCloseRequested = null;
  };
}

const isQuickNoteRoute =
  typeof window !== "undefined" && window.location?.pathname === "/quick-note";

if (typeof window !== "undefined" && !isQuickNoteRoute && GDRIVE_REMOTE_SYNC_ENABLED) {
  void initSyncListeners().catch(error => logger.warn("Google Drive listeners unavailable", error));
  void initCloseFlushListener().catch(error => logger.warn("Google Drive close flush listener unavailable", error));
  window.addEventListener("online", () => {
    useSyncStore.getState().resumePendingBackupIfOnline();
  });
}

function waitForSyncIdle(signal?: AbortSignal): Promise<void> {
  return new Promise<void>(resolve => {
    if (!useSyncStore.getState().isSyncing || signal?.aborted) {
      resolve();
      return;
    }
    let unsubscribe: (() => void) | null = null;
    const finish = () => {
      unsubscribe?.();
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    unsubscribe = useSyncStore.subscribe(state => {
      if (!state.isSyncing) finish();
    });
    signal?.addEventListener("abort", finish, { once: true });
  });
}

export const useSyncStore = create<SyncStoreState>((set, get) => ({
  isConnected: false,
  isSyncing: false,
  userEmail: null,
  userName: null,
  userPhoto: null,
  lastSyncTimestamp: null,
  lastError: null,
  isInitialized: false,
  backendVersion: null,
  backendBuildTimestamp: null,
  pendingAuthorization: null,
  isAuthorizingPending: false,
  pendingAuthorizationError: null,
  managementNotes: null,
  managementAccountLabel: null,
  hasManageableNotes: false,
  autoBackupEnabled: true,
  healthStatus: "Healthy",
  skippedItems: [],
  unresolvedConflicts: [],
  persistentNotifications: [],
  pendingAccountTransition: false,
  pendingPreferencesDecision: null,
  dirty: readPendingBackupMarker(),

  fetchStatus: async () => {
    if (!GDRIVE_REMOTE_SYNC_ENABLED) {
      set({
        isConnected: false,
        isSyncing: false,
        userEmail: null,
        userName: null,
        userPhoto: null,
        lastSyncTimestamp: null,
        lastError: null,
        isInitialized: true,
        backendVersion: null,
        backendBuildTimestamp: null,
        pendingAuthorization: null,
        isAuthorizingPending: false,
        pendingAuthorizationError: null,
        managementNotes: null,
        managementAccountLabel: null,
        hasManageableNotes: false,
        pendingAccountTransition: false,
        pendingPreferencesDecision: null,
      });
      return;
    }
    const generation = connectionGeneration;
    try {
      await initSyncListeners();
    } catch (error) {
      logger.warn("Google Drive listeners will be retried before sync", error);
    }
    try {
      const status = await invoke<SyncStatusPayload>("gdrive_get_status");
      if (generation !== connectionGeneration) return;
      // (status log removed)
      set({
        isConnected: status.is_connected,
        isSyncing: status.is_syncing,
        userEmail: status.user_email ?? null,
        userName: status.user_name ?? null,
        userPhoto: status.user_photo ?? null,
        lastSyncTimestamp: status.last_sync_timestamp ?? null,
        lastError: status.last_error ?? null,
        backendVersion: status.backend_version ?? null,
        backendBuildTimestamp: status.backend_build_timestamp ?? null,
        isInitialized: true,
        ...(status.is_connected
          ? {}
          : { pendingAuthorization: null, pendingAuthorizationError: null }),
      });
      if (status.is_connected) {
        void get().refreshPendingAuthorization();
        void get().checkManageableNotes();
        // Un cierre interrumpido dejó cambios sin respaldar: forzar el respaldo inmediato.
        if (readPendingBackupMarker()) {
          set({ dirty: true });
          get().resumePendingBackupIfOnline();
        }
      } else {
        set({ hasManageableNotes: false });
      }
    } catch (err) {
      if (generation !== connectionGeneration) return;
      logger.warn("No se pudo obtener el estado de sincronización de Google Drive:", err);
      set({
        isInitialized: true,
        isConnected: false,
        userEmail: null,
        userName: null,
        userPhoto: null,
        pendingAuthorization: null,
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  login: async () => {
    if (!GDRIVE_REMOTE_SYNC_ENABLED) {
      return;
    }
    const loginRequestId = `login-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    activeLoginRequestId = loginRequestId;
    visibleSyncRequests.add(loginRequestId);
    loginInProgress = true;
    set({ isSyncing: true, lastError: null });
    try {
      await initSyncListeners();
      notification("info", t("sync.preparingConnection"));
      const user = await invoke<UserProfilePayload>("gdrive_login", { clientRequestId: loginRequestId });
      connectionGeneration += 1;
      dismissedPendingRequestIds.clear();
      set({
        isConnected: true,
        isSyncing: false,
        userEmail: user.email,
        userName: user.name ?? null,
        userPhoto: user.picture ?? null,
        lastError: null,
        pendingAuthorization: null,
        pendingAuthorizationError: null,
        managementNotes: null,
        managementAccountLabel: null,
        pendingAccountTransition: true,
      });
    } catch (err) {
      visibleSyncRequests.delete(loginRequestId);
      if (activeLoginRequestId === loginRequestId) activeLoginRequestId = null;
      set({ isSyncing: false });
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("cancelado")) {
        // Conexión cancelada: no mostrar notificación
      } else if (
        msg.includes("Tiempo de espera agotado") ||
        msg.toLowerCase().includes("tiempo de espera")
      ) {
        const timeoutMsg =
          "Se agotó el tiempo para conectar con Google Drive. Intenta nuevamente";
        set({ lastError: timeoutMsg });
        notification("error", timeoutMsg, undefined, 7000);
      } else {
        set({ lastError: msg });
        notification("error", t("sync.connectError"), undefined, 6000);
      }
    } finally {
      loginInProgress = false;
    }
  },

  cancelLogin: async () => {
    if (!GDRIVE_REMOTE_SYNC_ENABLED) {
      return;
    }
    try {
      await invoke("gdrive_cancel_login");
      if (activeLoginRequestId) visibleSyncRequests.delete(activeLoginRequestId);
      activeLoginRequestId = null;
      activeBackendSyncId = null;
      activeBackendRequestId = null;
      activeBackendSyncReason = "background";
      dismissSyncToast();
      set({ isSyncing: false });
    } catch (err) {
      logger.warn("Error al cancelar login:", err);
    }
  },

  logout: async () => {
    if (!GDRIVE_REMOTE_SYNC_ENABLED) {
      connectionGeneration += 1;
      dismissedPendingRequestIds.clear();
      set({
        isConnected: false,
        isSyncing: false,
        userEmail: null,
        userName: null,
        userPhoto: null,
        lastSyncTimestamp: null,
        lastError: null,
        pendingAuthorization: null,
        isAuthorizingPending: false,
        pendingAuthorizationError: null,
        managementNotes: null,
        managementAccountLabel: null,
        hasManageableNotes: false,
        pendingAccountTransition: false,
        pendingPreferencesDecision: null,
      });
      return true;
    }
    logoutInProgress = true;
    visibleSyncRequests.clear();
    activeLoginRequestId = null;
    activeBackendRequestId = null;
    activeBackendSyncId = null;
    dismissSyncToast();
    try {
      const remoteRevoked = await invoke<boolean>("gdrive_logout");
      connectionGeneration += 1;
      isManualSyncActive = false;
      syncQueued = false;
      queuedIsManual = false;
      queuedReason = "background";
      dismissSyncToast();
      activeBackendSyncId = null;
      dismissedPendingRequestIds.clear();
      set({
        isConnected: false,
        isSyncing: false,
        userEmail: null,
        userName: null,
        userPhoto: null,
        lastSyncTimestamp: null,
        lastError: null,
        pendingAuthorization: null,
        isAuthorizingPending: false,
        pendingAuthorizationError: null,
        managementNotes: null,
        managementAccountLabel: null,
        hasManageableNotes: false,
        pendingAccountTransition: false,
        pendingPreferencesDecision: null,
      });
      if (remoteRevoked === false) {
        notification(
          "info",
          t("sync.disconnectedRevokeFailed"),
          undefined,
          6000
        );
      }
      try {
        await refreshArchiveState();
      } catch (error) {
        logger.warn("Could not refresh archive view after logout", error);
      }
      return true;
    } catch {
      notification("error", t("sync.disconnectError"));
      void get().fetchStatus();
      return false;
    } finally {
      logoutInProgress = false;
    }
  },

  syncNow: async (silent = false, force = false, reason = "background") => {
    if (!GDRIVE_REMOTE_SYNC_ENABLED) {
      return;
    }
    const state = get();
    const reqId = `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const isManual = !silent;
    // trace log removed

    if (!state.isConnected) {
      logger.warn(`[SyncStore ${reqId}] Sincronización omitida: cuenta no conectada.`);
      return;
    }

    if (isManual && autoSyncThrottleTimer) {
      clearTimeout(autoSyncThrottleTimer);
      autoSyncThrottleTimer = null;
    }

    if (state.isSyncing) {
      logger.warn(`[SyncStore ${reqId}] Sincronización en curso. Marcando trailing sync.`);
      syncQueued = true;
      if (reason === "authorization") queuedReason = "authorization";
      if (isManual) {
        queuedIsManual = true;
        isManualSyncActive = true;
      }
      return;
    }

    // Si es sincronización automática y aún no transcurre el intervalo mínimo (5s):
    // Posponer para el tiempo restante en lugar de descartarla, asegurando que ningún cambio nuevo se pierda.
    if (!isManual && !force && Date.now() - lastAutoSyncTimestamp < AUTO_SYNC_MIN_INTERVAL_MS) {
      const elapsed = Date.now() - lastAutoSyncTimestamp;
      const remainingMs = Math.max(500, AUTO_SYNC_MIN_INTERVAL_MS - elapsed);
      // trace log removed
      if (!autoSyncThrottleTimer) {
        autoSyncThrottleTimer = setTimeout(() => {
          autoSyncThrottleTimer = null;
          void get().syncNow(true);
        }, remainingMs);
      }
      return;
    }

    if (autoSyncThrottleTimer) {
      clearTimeout(autoSyncThrottleTimer);
      autoSyncThrottleTimer = null;
    }

    try {
      await initSyncListeners();
    } catch (error) {
      set({ lastError: String(error) });
      return;
    }
    isManualSyncActive = isManual;
    set({ isSyncing: true, lastError: null });

    // Barrera asíncrona estricta:
    // Si existe un editor activo con cambios pendientes, esperar a que finalice físicamente
    // el guardado a disco (flushAutosave) y se capture la revisión persistida (markSyncInFlight)
    // ANTES de que Rust comience la lectura de archivos locales.
    const currentPreSync = preSyncHandler;
    if (currentPreSync) {
      try {
        const canProceed = await currentPreSync();
        if (!canProceed) {
          logger.warn(`[SyncStore ${reqId}] El guardado previo a la sincronización falló. Cancelando ejecución.`);
          set({ isSyncing: false });
          if (isManual) {
            isManualSyncActive = false;
            dismissSyncToast();
            notification("error", t("sync.saveBeforeSyncError"));
          }
          return;
        }
      } catch (err) {
        logger.error(`[SyncStore ${reqId}] Error en barrera preSyncHandler:`, err);
        set({ isSyncing: false });
        if (isManual) {
          isManualSyncActive = false;
          dismissSyncToast();
        }
        return;
      }
    }

    const startTime = Date.now();
    frontendSyncInvokeActive = true;
    let backendQueued = false;
    const visibleRequestId = reason === "authorization" ? reqId : null;
    if (visibleRequestId) visibleSyncRequests.add(visibleRequestId);
    try {
      if (reason !== "snapshot_restore") {
        await flushPersistentPreferences();
        await exportSanitizedPreferencesToWorkspace();
      }
      // trace log removed
      const dirtyRevisionAtStart = dirtyRevision;
      const res = await invoke<SyncResultPayload>("gdrive_sync_now", { reason, requestId: visibleRequestId });
      if (res.sync_id === "queued") {
        backendQueued = true;
        return;
      }
      // durationMs trace removed

      const hasErrors = res.errors && res.errors.length > 0;
      // Solo un respaldo exitoso y sin cambios nuevos durante su ejecución limpia el estado pendiente.
      if (!hasErrors && dirtyRevision === dirtyRevisionAtStart) {
        writePendingBackupMarker(false);
        set({ dirty: false });
      }
      set(state => ({
        isSyncing: false,
        lastSyncTimestamp: Date.now(),
        lastError: hasErrors ? res.errors[0] : null,
        healthStatus: res.health_status ?? state.healthStatus,
        skippedItems: res.skipped_items ?? state.skippedItems,
        unresolvedConflicts: res.unresolved_conflicts ?? state.unresolvedConflicts,
      }));
      void get().refreshNotifications();

      if (shouldRefreshPending(res)) {
        void get().refreshPendingAuthorization();
      } else {
        set({ pendingAuthorization: null, pendingAuthorizationError: null });
      }

      const totalChanges = res.uploaded.length + res.downloaded.length + res.deleted_remote.length;
      if (hasErrors) {
        logger.warn(`[SyncStore ${reqId}] Errores devueltos:`, res.errors);
        if (!silent) {
          notification(
            "error",
            t("sync.syncError"),
            undefined,
            7000
          );
        }
      } else if (res.conflicts.length > 0) {
        logger.warn(`[SyncStore ${reqId}] Conflictos detectados:`, res.conflicts);
        notification(
          "error",
          t("sync.conflictsDetected"),
          undefined,
          7000
        );
      } else if (!silent && !res.pending_authorization) {
        if (totalChanges === 0) {
          notification("success", t("sync.allSynced"));
        } else {
          notification("success", t("sync.syncCompleted"));
        }
      }

      if (reason === "snapshot_restore" || res.downloaded.includes(BACKUP_PREFERENCES_FILE_NAME)) {
        await applyRestoredPreferencesFromBackup();
      }

      if (reason === "initial_merge_backup") {
        if (
          res.remote_preferences_json &&
          !areSanitizedPreferencesEqual(res.remote_preferences_json)
        ) {
          set({ pendingPreferencesDecision: res.remote_preferences_json });
        } else {
          set({ pendingPreferencesDecision: null });
        }
      }

      if (res.downloaded.length > 0 || res.conflicts.length > 0) {
        await autoArchiveWelcomeOnSync(res.downloaded);
        fileStore.getState().editedFile();
      }
    } catch (err) {
      if (visibleRequestId) visibleSyncRequests.delete(visibleRequestId);
      const durationMs = Date.now() - startTime;
      const errMsg = err instanceof Error ? err.message : String(err);
      logger.error(`[SyncStore ${reqId}] Fallo al invocar 'gdrive_sync_now' (${durationMs}ms):`, err);
      set({ isSyncing: false, lastError: errMsg });
      if (!silent) {
        notification("error", t("sync.syncError"));
      }
    } finally {
      frontendSyncInvokeActive = false;
      if (!backendQueued) {
        const willRunQueued = syncQueued;
        const runManual = queuedIsManual;
        const runReason = queuedReason;
        syncQueued = false;
        queuedIsManual = false;
        queuedReason = "background";

        if (!isManual) {
          lastAutoSyncTimestamp = Date.now();
        }

        if (!willRunQueued) {
          isManualSyncActive = false;
          if (activeBackendSyncId === null) dismissSyncToast();
        } else {
          if (runManual) {
            isManualSyncActive = true;
          }
          setTimeout(() => {
            void get().syncNow(!runManual, true, runReason);
          }, 300);
        }
      }
    }
  },

  checkManageableNotes: async () => {
    if (!GDRIVE_REMOTE_SYNC_ENABLED || !get().isConnected) {
      set({ hasManageableNotes: false });
      return false;
    }
    const generation = connectionGeneration;
    try {
      const view = await invoke<LocalNoteManagement>("gdrive_manage_local_notes", { reopenDeclined: false });
      if (generation !== connectionGeneration || !get().isConnected) return false;
      const has = hasManageableLocalNotes(view);
      set({ hasManageableNotes: has });
      return has;
    } catch (err) {
      logger.warn("No se pudo verificar notas gestionables:", err);
      return false;
    }
  },

  refreshPendingAuthorization: async () => {
    if (!GDRIVE_REMOTE_SYNC_ENABLED || !get().isConnected) {
      set({ pendingAuthorization: null });
      return;
    }
    const generation = connectionGeneration;
    try {
      const request = await invoke<PendingAuthorizationRequest | null>(
        "gdrive_get_pending_authorizations"
      );
      if (generation !== connectionGeneration || !get().isConnected) return;
      set({
        pendingAuthorization: nextPendingRequest(request, dismissedPendingRequestIds),
      });
    } catch (err) {
      logger.warn(
        "No se pudo consultar las autorizaciones pendientes de Google Drive:",
        err
      );
    }
  },

  authorizePending: async (selectedIds: string[]) => {
    if (!GDRIVE_REMOTE_SYNC_ENABLED) return;
    const { pendingAuthorization, isAuthorizingPending } = get();
    if (!pendingAuthorization || isAuthorizingPending) return;
    const label = accountLabel(pendingAuthorization);
    const generation = connectionGeneration;
    set({ isAuthorizingPending: true, pendingAuthorizationError: null });
    try {
      const authorized = await invoke<number>("gdrive_authorize_pending", {
        requestId: pendingAuthorization.requestId,
        selectedIds,
      });
      if (generation !== connectionGeneration) return;
      dismissedPendingRequestIds.delete(pendingAuthorization.requestId);
      set({ pendingAuthorization: null, isAuthorizingPending: false, managementNotes: null, managementAccountLabel: null });
      notification("success", t("sync.authorizedNotes", { count: authorized, label }), undefined, 6000);
      if (authorized > 0) void get().syncNow(true, true, "authorization");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn("[SyncStore] No se pudo autorizar las notas pendientes:", err);
      set({ isAuthorizingPending: false });
      if (generation === connectionGeneration && get().isConnected) {
        await get().manageLocalNotes(false);
        set({ pendingAuthorizationError: msg });
      }
    }
  },

  manageLocalNotes: async (reopenDeclined = true) => {
    if (!GDRIVE_REMOTE_SYNC_ENABLED) {
      set({ managementNotes: null, managementAccountLabel: null, pendingAuthorization: null });
      return;
    }
    const generation = connectionGeneration;
    try {
      const view = await invoke<LocalNoteManagement>("gdrive_manage_local_notes", { reopenDeclined });
      if (generation !== connectionGeneration || !get().isConnected) return;
      dismissedPendingRequestIds.clear();
      set({ managementNotes: view.notes, managementAccountLabel: view.accountEmail || view.accountKey,
        pendingAuthorization: view.request, pendingAuthorizationError: null });
    } catch (err) {
      notification("error", t("sync.localNotesQueryError", { error: String(err) }));
    }
  },

  dismissPending: async () => {
    if (!GDRIVE_REMOTE_SYNC_ENABLED) {
      set({ pendingAuthorization: null, pendingAuthorizationError: null, managementNotes: null,
        managementAccountLabel: null, isAuthorizingPending: false });
      return;
    }
    const { pendingAuthorization, isAuthorizingPending } = get();
    if (isAuthorizingPending) return;
    if (pendingAuthorization) {
      const generation = connectionGeneration;
      set({ isAuthorizingPending: true, pendingAuthorizationError: null });
      try {
        await invoke("gdrive_decline_pending", { requestId: pendingAuthorization.requestId });
        if (generation !== connectionGeneration) return;
        dismissedPendingRequestIds.add(pendingAuthorization.requestId);
      } catch (error) {
        if (generation === connectionGeneration) {
          set({ isAuthorizingPending: false, pendingAuthorizationError: String(error) });
        }
        return;
      }
    }
    set({ pendingAuthorization: null, pendingAuthorizationError: null, managementNotes: null,
      managementAccountLabel: null, isAuthorizingPending: false });
  },

  scheduleAutoBackup: (onSyncStart?: () => void) => {
    if (!GDRIVE_REMOTE_SYNC_ENABLED) return;
    if (!get().isConnected || !get().autoBackupEnabled) return;
    dirtyRevision += 1;
    writePendingBackupMarker(true);
    set({ dirty: true });

    if (typeof navigator !== "undefined" && !navigator.onLine) {
      if (autoBackupDebounceTimer !== null) {
        clearTimeout(autoBackupDebounceTimer);
        autoBackupDebounceTimer = null;
      }
      return;
    }

    const triggerBackup = () => {
      get().cancelAutoBackup();
      if (!GDRIVE_REMOTE_SYNC_ENABLED) return;
      const current = get();
      if (!current.isConnected || !current.autoBackupEnabled || !current.dirty) return;
      if (typeof navigator !== "undefined" && !navigator.onLine) return;
      onSyncStart?.();
      void current.syncNow(true);
    };

    if (autoBackupDebounceTimer !== null) {
      clearTimeout(autoBackupDebounceTimer);
    }
    autoBackupDebounceTimer = setTimeout(triggerBackup, AUTO_BACKUP_DEBOUNCE_MS);

    if (autoBackupMaxWaitTimer === null) {
      autoBackupMaxWaitTimer = setTimeout(triggerBackup, AUTO_BACKUP_MAX_WAIT_MS);
    }
  },

  cancelAutoBackup: () => {
    if (autoBackupDebounceTimer !== null) {
      clearTimeout(autoBackupDebounceTimer);
      autoBackupDebounceTimer = null;
    }
    if (autoBackupMaxWaitTimer !== null) {
      clearTimeout(autoBackupMaxWaitTimer);
      autoBackupMaxWaitTimer = null;
    }
  },

  flushBackupOnClose: async (signal?: AbortSignal) => {
    if (!GDRIVE_REMOTE_SYNC_ENABLED) return;
    const current = get();
    if (!current.isConnected || !current.dirty) return;
    if (typeof navigator !== "undefined" && !navigator.onLine) return;
    current.cancelAutoBackup();
    // El marcador persiste hasta que un respaldo termine con éxito (ver syncNow).
    writePendingBackupMarker(true);
    // Si ya hay un respaldo en curso, esperar a que termine antes de lanzar el último.
    await waitForSyncIdle(signal);
    if (signal?.aborted) return;
    await get().syncNow(true, true);
  },

  resumePendingBackupIfOnline: () => {
    if (!GDRIVE_REMOTE_SYNC_ENABLED) return;
    const current = get();
    if (!current.isConnected || !current.dirty) return;
    if (typeof navigator !== "undefined" && !navigator.onLine) return;
    current.cancelAutoBackup();
    void current.syncNow(true, true);
  },

  resolvePreferencesDecision: async (choice: "apply_remote" | "keep_local") => {
    if (!GDRIVE_REMOTE_SYNC_ENABLED) return;
    const remoteJson = get().pendingPreferencesDecision;
    set({ pendingPreferencesDecision: null });
    if (choice === "apply_remote" && remoteJson) {
      await applyRestoredPreferencesFromJson(remoteJson);
    } else {
      await flushPersistentPreferences();
      await exportSanitizedPreferencesToWorkspace();
    }
    await get().syncNow(false, true, "snapshot_use_local");
  },

  setAutoBackupEnabled: (enabled: boolean) => {
    if (!enabled) {
      get().cancelAutoBackup();
    }
    set({ autoBackupEnabled: enabled });
  },

  loginComplete: async (copyLocalToAccount = true) => {
    if (!GDRIVE_REMOTE_SYNC_ENABLED) return;
    get().cancelAutoBackup();
    await runWorkspaceTransition(expectedEpoch =>
      invoke("gdrive_login_complete", {
        copyLocalToAccount,
        expectedWorkspaceEpoch: expectedEpoch,
      })
    );
    set({ pendingAccountTransition: false });
    await get().fetchStatus();
    await get().refreshNotifications();
    await get().syncNow(true, true, "initial_merge_backup");
    if (!get().pendingPreferencesDecision && !get().lastError) {
      await get().syncNow(false, true, "snapshot_use_local");
    }
  },

  logoutV3: async (copyToLocal: boolean) => {
    if (!GDRIVE_REMOTE_SYNC_ENABLED) {
      return get().logout();
    }
    get().cancelAutoBackup();
    await runWorkspaceTransition(expectedEpoch =>
      invoke("gdrive_logout_v3", {
        copyToLocal,
        expectedWorkspaceEpoch: expectedEpoch,
      })
    );
    connectionGeneration += 1;
    set({
      isConnected: false,
      isSyncing: false,
      userEmail: null,
      userName: null,
      userPhoto: null,
      lastSyncTimestamp: null,
      lastError: null,
      pendingAuthorization: null,
      isAuthorizingPending: false,
      pendingAuthorizationError: null,
      managementNotes: null,
      managementAccountLabel: null,
      hasManageableNotes: false,
      skippedItems: [],
      unresolvedConflicts: [],
      persistentNotifications: [],
      pendingAccountTransition: false,
      pendingPreferencesDecision: null,
      healthStatus: "Healthy",
    });
    return true;
  },

  resolveConflict: async (
    conflictId: string,
    resolution: ConflictResolutionAction,
    expectedLocalSha256: string,
  ) => {
    if (!GDRIVE_REMOTE_SYNC_ENABLED) return;
    await invoke("gdrive_resolve_conflict", {
      conflictId,
      resolution,
      expectedLocalSha256,
      expectedWorkspaceEpoch: getActiveWorkspaceEpoch(),
    });
    set(state => {
      const remaining = state.unresolvedConflicts.filter(c => c.conflict_id !== conflictId);
      return {
        unresolvedConflicts: remaining,
        healthStatus: remaining.length === 0 && state.healthStatus === "HasConflicts"
          ? "Healthy"
          : state.healthStatus,
      };
    });
    fileStore.getState().editedFile();
  },

  refreshNotifications: async () => {
    if (!GDRIVE_REMOTE_SYNC_ENABLED) return;
    try {
      const list = await invoke<PersistentSyncNotification[]>("gdrive_get_notifications");
      set({ persistentNotifications: list });
    } catch (err) {
      logger.warn("No se pudieron cargar notificaciones persistentes de Drive:", err);
    }
  },

  acknowledgeNotification: async (notificationId: string) => {
    if (!GDRIVE_REMOTE_SYNC_ENABLED) return;
    await invoke("gdrive_acknowledge_notification", {
      notificationId,
      expectedWorkspaceEpoch: getActiveWorkspaceEpoch(),
    });
    set(state => ({
      persistentNotifications: state.persistentNotifications.map(n =>
        n.notification_id === notificationId ? { ...n, acknowledged: true } : n
      ),
    }));
  },
}));

setPreferencesDirtyNotifier(() => {
  useSyncStore.getState().scheduleAutoBackup();
});
