import MainContainer from "../components/MainContainer.tsx";
import useFile from "../hooks/useFile.ts";
import { fileStore } from "../store/fileStore.ts";
import { lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { INTRO_ES, PAGES } from "../utils/consts.ts";
import { isWelcomeFileName } from "../utils/welcome.ts";
import { getCompatibleStorageKeys, getDate, navigation, notification } from "../utils/helpers.ts";
import type { Component, File } from "../utils/types.ts";
import { useSyncStore, registerPreSyncHandler, type SyncResultPayload } from "../store/syncStore.ts";
import { getActiveWorkspaceEpoch } from "../store/workspaceStore.ts";
import { listen } from "@tauri-apps/api/event";
import {
  EditorSyncCoordinator,
  normalizeText,
} from "../utils/editorSyncCoordinator.ts";
import {
  isContentEquivalent,
  reconcileDraftState,
  writeUniqueRecoveryFile,
} from "../utils/draftRecovery.ts";
import {
  clearDraft as clearDraftStore,
  flushDraftSync,
  flushDraftAsync,
  getDraftProtection as getPersistedDraftProtection,
  markDraftSaved,
  readDraftDisk,
  readDraftLS,
  readOrphanedDrafts,
  seedDraftRevision,
  subscribeDraftProtection,
  writeDraft as writeDraftStore,
  type DraftProtection,
} from "../utils/draftStore.ts";
import { displayNoteLabel } from "../utils/visibleNames.ts";
import {
  clearDetachedSaveFailure,
  getUpdateInstallInProgress,
  markDetachedSaveFailure,
  registerEditorSession,
  subscribeUpdateInstall,
} from "../utils/editorPersistence.ts";
import { logger } from "../utils/logger.ts";
import { canAttachDraft, getOpenedNoteIdentity, getOpenedNotePhysicalHash, takeDraftIdentityConflict } from "../utils/noteIdentity.ts";
import {
  getNoteEOL,
  normalizeToLF,
  registerNoteEOL,
  type EOLMetadata,
} from "../utils/eol.ts";
import { t, useTranslation } from "../i18n/index.ts";

const DRAFT_STORAGE_PREFIX = "lyra-draft";
const TinyEditor = lazy(() => import("../components/TinyEditor"));

interface DraftPayload {
  content: string;
  updatedAt: number;
  logicalIdentity?: string;
  baseHash?: string;
  eolMetadata?: EOLMetadata;
}

function scheduleCloudSync(onSyncStart?: () => void): void {
  const syncState = useSyncStore.getState();
  if (!syncState.isConnected || !syncState.autoBackupEnabled) return;
  syncState.scheduleAutoBackup(onSyncStart);
}


function readDraft(fileName: string): DraftPayload | null {
  if (!fileName) return null;

  const draftKeys: string[] = getCompatibleStorageKeys(fileName, "", DRAFT_STORAGE_PREFIX);
  const rawDraft: string | null = draftKeys.reduce<string | null>((draft, key) => {
    if (draft !== null) return draft;
    return window.localStorage.getItem(key);
  }, null);
  if (!rawDraft) {
    // Fallback legacy: draftStore LS (clave canónica).
    return readDraftLS(fileName);
  }

  try {
    const parsed: DraftPayload = JSON.parse(rawDraft);
    if (typeof parsed.content !== "string" || typeof parsed.updatedAt !== "number") return null;
    if (!canAttachDraft(fileName, parsed.logicalIdentity)) return null;

    if (
      parsed.content.includes("<p>") &&
      (parsed.content.includes("&oacute;") ||
        parsed.content.includes("espacio ideal") ||
        parsed.content.includes("&ntilde;") ||
        isWelcomeFileName(fileName))
    ) {
      clearDraft(fileName);
      return null;
    }

    return parsed;
  } catch {
    return null;
  }
}

function writeDraft(fileName: string, draftContent: string): void {
  if (!fileName) return;
  writeDraftStore(fileName, draftContent);
}

function reportSaveFailure(name: string, error: unknown): void {
  void (async () => {
    const protectedInStorage = getPersistedDraftProtection() === "protected_ls" || await flushDraftAsync(name);
    if (protectedInStorage) {
      notification("error", t("editor.saveErrorWithDraft", { name: displayNoteLabel(name), error: String(error) }));
    } else {
      notification("error", t("editor.saveErrorCritical", { name: displayNoteLabel(name) }));
    }
  })();
}

function clearDraft(fileName: string): void {
  if (!fileName) return;
  getCompatibleStorageKeys(fileName, "", DRAFT_STORAGE_PREFIX).forEach(key => {
    window.localStorage.removeItem(key);
  });
  if (typeof window !== "undefined") {
    window.localStorage.removeItem(`lyra-untrusted-legacy-draft:${fileName}`);
  }
  clearDraftStore(fileName);
}

function saveLastModified(fileName: string, previousContent: string, currentContent: string): void {
  if (fileName && normalizeText(previousContent) !== normalizeText(currentContent)) {
    const date: string = getDate();
    const [modifiedKey] = getCompatibleStorageKeys(fileName, "-modified");
    window.localStorage.setItem(modifiedKey, date);
  }
}

function FileContentSession({ selectedFile }: { selectedFile: File }): Component {
  const { t: translate } = useTranslation();
  const updateInstallInProgress = useSyncExternalStore(subscribeUpdateInstall, getUpdateInstallInProgress);
  const { goTo } = navigation(),
    { saveFileContent, getFileMtime, readFile, fileExists, createFile } = useFile(),
    initialDiskContentRef = useRef<string>(selectedFile.content ?? ""),
    diskContent = initialDiskContentRef.current,
    isWelcomeLegacy =
      isWelcomeFileName(selectedFile.name) &&
      diskContent.includes("<p>"),
    initialStartingContent = isWelcomeLegacy ? INTRO_ES : diskContent,
    logicalDiskContent = normalizeToLF(initialStartingContent).text,
    [content, setContent] = useState<string>(logicalDiskContent),
    [draftRescueBlocked, setDraftRescueBlocked] = useState(false),
    loadedFileNameRef = useRef<string>(""),
    mountedRef = useRef(false),
    coordinatorRef = useRef<EditorSyncCoordinator | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const scheduleDebouncedCloudSync = useCallback(() => {
    scheduleCloudSync(() => {
      coordinatorRef.current?.markSyncInFlight();
    });
  }, []);

  if (!coordinatorRef.current) {
    coordinatorRef.current = new EditorSyncCoordinator({
      fileName: selectedFile.name,
      initialContent: logicalDiskContent,
      saveFileContent: async (name, newContent) => {
        await saveFileContent(name, newContent);
      },
      createConflictFile: async (name, newContent) => {
        await createFile(name, newContent);
      },
      checkFileExists: fileExists,
      readFileContent: readFile,
      writeDraft,
      clearDraft,
      scheduleCloudSync: scheduleDebouncedCloudSync,
      onSaveSuccess: (name, prev, current, savedRevision) => {
        saveLastModified(name, prev, current);
        clearDetachedSaveFailure(name);
        markDraftSaved(name, current, savedRevision);
        fileStore.getState().syncSelectedFileContent(name, current);
      },
      onSaveError: (name, _content, error) => {
        const msg = String(error);
        if (msg.includes("changed externally") || msg.includes("replaced externally")) {
          void coordinatorRef.current?.handleExternalFileChange();
          return;
        }
        reportSaveFailure(name, error);
      },
      onContentReloaded: (newContent) => {
        const normalized = normalizeToLF(newContent).text;
        if (mountedRef.current) setContent(normalized);
        fileStore.getState().syncSelectedFileContent(selectedFile.name, normalized);
      },
      onConflictCreated: (conflictName, _userEdits, source) => {
        fileStore.getState().editedFile();
        const i18nKey =
          source === "external"
            ? "editor.updatedExternallyConflict"
            : "editor.updatedFromDriveConflict";
        notification(
          "error",
          t(i18nKey, {
            name: displayNoteLabel(selectedFile.name),
            conflictName: displayNoteLabel(conflictName),
          }),
          undefined,
          8000
        );
      },
      onExternalDeleted: (_fileName, wasDirty) => {
        if (!wasDirty) {
          fileStore.getState().editedFile();
          goTo(PAGES.list);
        }
      },
      onRemoteDeleted: (fileName, wasDirty) => {
        if (!wasDirty) {
          notification("info", t("editor.deletedInDrive", { name: displayNoteLabel(fileName) }));
          goTo(PAGES.list);
        } else {
          notification(
            "info",
            t("editor.deletedInDriveKeptLocal", { name: displayNoteLabel(fileName) })
          );
        }
      },
    });
  }

  useEffect(() => {
    coordinatorRef.current?.updateOptions({
      saveFileContent: async (name, newContent) => {
        await saveFileContent(name, newContent);
      },
      createConflictFile: async (name, newContent) => {
        await createFile(name, newContent);
      },
      checkFileExists: fileExists,
      readFileContent: readFile,
      writeDraft,
      clearDraft,
      scheduleCloudSync: scheduleDebouncedCloudSync,
      onSaveSuccess: (name, prev, current, savedRevision) => {
        saveLastModified(name, prev, current);
        clearDetachedSaveFailure(name);
        markDraftSaved(name, current, savedRevision);
        fileStore.getState().syncSelectedFileContent(name, current);
      },
      onSaveError: (name, _content, error) => {
        const msg = String(error);
        if (msg.includes("changed externally") || msg.includes("replaced externally")) {
          void coordinatorRef.current?.handleExternalFileChange();
          return;
        }
        reportSaveFailure(name, error);
      },
      onContentReloaded: (newContent) => {
        const normalized = normalizeToLF(newContent).text;
        if (mountedRef.current) setContent(normalized);
        fileStore.getState().syncSelectedFileContent(selectedFile.name, normalized);
      },
      onConflictCreated: (conflictName, _userEdits, source) => {
        fileStore.getState().editedFile();
        const i18nKey =
          source === "external"
            ? "editor.updatedExternallyConflict"
            : "editor.updatedFromDriveConflict";
        notification(
          "error",
          t(i18nKey, {
            name: displayNoteLabel(selectedFile.name),
            conflictName: displayNoteLabel(conflictName),
          }),
          undefined,
          8000
        );
      },
      onExternalDeleted: (_fileName, wasDirty) => {
        if (!wasDirty) {
          fileStore.getState().editedFile();
          goTo(PAGES.list);
        }
      },
      onRemoteDeleted: (fileName, wasDirty) => {
        if (!wasDirty) {
          notification("info", t("editor.deletedInDrive", { name: displayNoteLabel(fileName) }));
          goTo(PAGES.list);
        } else {
          notification(
            "info",
            t("editor.deletedInDriveKeptLocal", { name: displayNoteLabel(fileName) })
          );
        }
      },
    });
  }, [selectedFile.name, saveFileContent, createFile, fileExists, readFile, goTo, scheduleDebouncedCloudSync]);

  useEffect(() => {
    const unregister = registerPreSyncHandler(async () => {
      const coordinator = coordinatorRef.current;
      if (!coordinator) return true;

      // 1. Guardar los cambios pendientes en disco y esperar su conclusión antes de leer
      if (coordinator.getIsDirty()) {
        const saved = await coordinator.flushAutosave();
        if (!saved) {
          return false;
        }
      }

      // 2. Capturar la revisión persistida en disco para la subida
      coordinator.markSyncInFlight();
      return true;
    });

    return () => {
      unregister();
    };
  }, [selectedFile.name]);

  useEffect(() => {
    if (!selectedFile.name) {
      goTo(PAGES.list);
    }
  }, [selectedFile.name, goTo]);

  const [protection, setProtection] = useState<DraftProtection>(getPersistedDraftProtection);
  useEffect(() => {
    const unsub = subscribeDraftProtection(() => {
      setProtection(getPersistedDraftProtection());
    });
    return unsub;
  }, []);

  useEffect(() => {
    const flushOnLifecycleChange = (event?: BeforeUnloadEvent): void => {
      const coordinator = coordinatorRef.current;
      if (!coordinator) return;
      const name = coordinator.getFileName();
      if (!coordinator.getIsDirty()) {
        clearDraft(name);
        return;
      }
      // Solo LS síncrono en beforeunload (no garantiza writes asíncronos).
      const latest = coordinator.getLatestContent();
      const ok = flushDraftSync(name, latest);
      void coordinator.flushAutosave();
      if (!ok && event) {
        // Preguntar al usuario: el respaldo aún no está confirmado.
        event.preventDefault();
      }
    };
    const flushOnPagehide = (): void => flushOnLifecycleChange();

    window.addEventListener("beforeunload", flushOnLifecycleChange);
    window.addEventListener("pagehide", flushOnPagehide);

    return () => {
      window.removeEventListener("beforeunload", flushOnLifecycleChange);
      window.removeEventListener("pagehide", flushOnPagehide);
    };
  }, []);

  useEffect(() => {
    const coordinator = coordinatorRef.current;
    if (!coordinator) return;
    const release = registerEditorSession(coordinator);
    return () => {
      const hadUnsyncedChanges = Boolean(coordinatorRef.current?.getHasUnsyncedChanges());
      useSyncStore.getState().cancelAutoBackup();
      if (coordinator) {
        void coordinator.handleUnmount().then(savedSuccessfully => {
          if (!savedSuccessfully) markDetachedSaveFailure(coordinator.getFileName());
          const syncState = useSyncStore.getState();
          if (syncState.isConnected && hadUnsyncedChanges && savedSuccessfully) {
            coordinator.markSyncInFlight();
            void syncState.syncNow(true);
          }
        }).catch(error => {
          markDetachedSaveFailure(coordinator.getFileName());
          logger.error("Could not finish editor save during unmount", error);
        }).finally(release);
      }
    };
  }, [selectedFile.name]);

  useEffect(() => {
    if (!selectedFile.name) return;
    if (loadedFileNameRef.current === selectedFile.name) return;
    loadedFileNameRef.current = selectedFile.name;

    let isCancelled = false;
    setDraftRescueBlocked(false);
    const currentDiskContent: string = initialDiskContentRef.current;
    const draft: DraftPayload | null = readDraft(selectedFile.name);

    const initContent = async () => {
      if (
        isWelcomeFileName(selectedFile.name) &&
        (currentDiskContent.includes("<p>") || currentDiskContent.includes("espacio ideal"))
      ) {
        if (isCancelled) return;
        clearDraft(selectedFile.name);
        if (!coordinatorRef.current?.getIsDirty()) {
          setContent(INTRO_ES);
          coordinatorRef.current?.setCleanContent(INTRO_ES, selectedFile.name);
        }
        return;
      }

      // Sembrar con base canónica ANTES de pedir mtime/draft y antes de la
      // primera edición (gana la carrera con el debounce de 250ms).
      const noteIdentity = getOpenedNoteIdentity(selectedFile.name);
      if (draft?.eolMetadata) {
        registerNoteEOL(noteIdentity, selectedFile.name, draft.eolMetadata, currentDiskContent);
      } else if (!getNoteEOL(noteIdentity, selectedFile.name)) {
        const { metadata: detectedMeta } = normalizeToLF(currentDiskContent);
        registerNoteEOL(noteIdentity, selectedFile.name, detectedMeta, currentDiskContent);
      }
      await seedDraftRevision(selectedFile.name, currentDiskContent);
      if (isCancelled) return;
      const diskMtime = await getFileMtime(selectedFile.name);
      if (isCancelled) return;
      const diskDraft = await readDraftDisk(selectedFile.name);
      if (isCancelled) return;
      if (takeDraftIdentityConflict(selectedFile.name)) {
        setDraftRescueBlocked(true);
        const keys = getCompatibleStorageKeys(selectedFile.name, "", DRAFT_STORAGE_PREFIX);
        const orphaned = await readOrphanedDrafts(selectedFile.name, keys);
        if (isCancelled) return;
        takeDraftIdentityConflict(selectedFile.name);
        const recovered = new Set<string>();
        if (!orphaned.length) {
          notification("error", t("editor.draftReadError", { name: displayNoteLabel(selectedFile.name) }));
          return;
        }
        let rescueFailed = false;
        for (const entry of orphaned) {
          try {
            if (!recovered.has(entry.content) && !isContentEquivalent(entry.content, currentDiskContent)) {
              const rescueName = await writeUniqueRecoveryFile(
                selectedFile.name, entry.content,
                async (name, content) => { await createFile(name, content); },
                fileExists
              );
              if (isCancelled) return;
              if (!isContentEquivalent(await readFile(rescueName), entry.content)) {
                throw new Error(`Recovery copy could not be verified: ${rescueName}`);
              }
              recovered.add(entry.content);
              fileStore.getState().editedFile();
              notification("info", t("editor.draftRecovered", { name: displayNoteLabel(rescueName) }), undefined, 9000);
            }
            if (isCancelled) return;
            await entry.removeIfUnchanged();
          } catch (error) {
            rescueFailed = true;
            notification("error", t("editor.draftRescueError", { name: displayNoteLabel(selectedFile.name), error: String(error) }));
          }
        }
        if (rescueFailed) return;
        setDraftRescueBlocked(false);
      }

      const result = await reconcileDraftState({
        fileName: selectedFile.name,
        diskContent: currentDiskContent,
        draft,
        diskDraft,
        diskPhysicalHash: getOpenedNotePhysicalHash(selectedFile.name) ?? "",
        diskMtime,
        saveFile: async (name, newContent) => {
          await createFile(name, newContent);
        },
        readFile,
        fileExists,
        clearDraft,
        onConflictCreated: (conflictName) => {
          fileStore.getState().editedFile();
          notification(
            "info",
            t("editor.draftRecoveredConflict", { conflictName: displayNoteLabel(conflictName) }),
            undefined,
            9000
          );
        },
        onConflictError: (err) => {
          notification(
            "error",
            t("editor.draftConflictCreateError", { error: String(err) })
          );
        },
      });

      if (isCancelled) return;

      // Si el usuario ya comenzó a escribir en este archivo, no sobreescribir su contenido en vivo
      if (!coordinatorRef.current?.getIsDirty()) {
        const logicalToLoad = normalizeToLF(result.contentToLoad).text;
        setContent(logicalToLoad);
        if (result.action === "use_draft") {
          coordinatorRef.current?.handleUserContentChange(logicalToLoad);
        } else {
          coordinatorRef.current?.setCleanContent(logicalToLoad, selectedFile.name);
        }
      }
    };

    void initContent();

    return () => {
      isCancelled = true;
      loadedFileNameRef.current = "";
    };
  }, [selectedFile.name, createFile, getFileMtime, readFile, fileExists]);

  // GD-007 + Watcher local: Prevención de carreras entre autosave, desmontaje, sincronización remota y cambios externos en disco
  useEffect(() => {
    let unlistenFinished: (() => void) | null = null;
    let unlistenError: (() => void) | null = null;
    let unlistenFs: (() => void) | null = null;
    let isMounted = true;

    void listen<SyncResultPayload>("gdrive:sync_finished", async event => {
      if (!isMounted || !coordinatorRef.current) return;
      await coordinatorRef.current.handleSyncFinished(event.payload);
    }).then(unlistenFn => {
      if (isMounted) {
        unlistenFinished = unlistenFn;
      } else {
        unlistenFn();
      }
    });

    void listen<string>("gdrive:sync_error", () => {
      if (!isMounted || !coordinatorRef.current) return;
      coordinatorRef.current.handleSyncError();
    }).then(unlistenFn => {
      if (isMounted) {
        unlistenError = unlistenFn;
      } else {
        unlistenFn();
      }
    });

    void listen<{ paths: string[]; fullRescan: boolean; workspaceEpoch: number }>(
      "lyra://workspace-fs-changed",
      event => {
        if (!isMounted || !coordinatorRef.current) return;
        if (event.payload.workspaceEpoch !== getActiveWorkspaceEpoch()) return;
        const current = coordinatorRef.current.getFileName();
        if (!current) return;
        if (event.payload.fullRescan || event.payload.paths.includes(current)) {
          void coordinatorRef.current.handleExternalFileChange();
        }
      }
    ).then(unlistenFn => {
      if (isMounted) {
        unlistenFs = unlistenFn;
      } else {
        unlistenFn();
      }
    });

    const onFocus = () => {
      if (!isMounted || !coordinatorRef.current) return;
      void coordinatorRef.current.handleExternalFileChange();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        onFocus();
      }
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      isMounted = false;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (unlistenFinished) {
        unlistenFinished();
      }
      if (unlistenError) {
        unlistenError();
      }
      if (unlistenFs) {
        unlistenFs();
      }
    };
  }, []);

  function handleContentChange(newContent: string): void {
    if (getUpdateInstallInProgress()) return;
    coordinatorRef.current?.handleUserContentChange(newContent);
    setContent(newContent);
  }


  if (!selectedFile.name) {
    return (
      <MainContainer>
        <div className="w-full flex-1" />
      </MainContainer>
    );
  }

  return (
    <MainContainer>
      <Suspense fallback={<div className="w-full flex-1" />}>
        <div className="w-full flex-1 flex flex-col items-center justify-start animate-editor-enter">
          {(protection === "pending" || protection === "unprotected") && (
            <p role="alert" className="text-sm opacity-80">
              {protection === "pending"
                ? "Respaldando cambios…"
                : translate("editor.unprotectedDraftError")}
            </p>
          )}
          <TinyEditor
            key={selectedFile.name}
            fileName={selectedFile.name}
            content={content}
            onContentChange={handleContentChange}
            readOnly={updateInstallInProgress || draftRescueBlocked}
            initialCaretPos={selectedFile.initialCaretPos}
            initialCaretEnd={selectedFile.initialCaretEnd}
          />
        </div>
      </Suspense>
    </MainContainer>
  );
}

function FileContent(): Component {
  const selectedFile = fileStore(state => state.selectedFile);
  const generation = fileStore(state => state.selectionGeneration);
  return <FileContentSession key={`${generation}:${selectedFile.name}`} selectedFile={selectedFile} />;
}
export default FileContent;
