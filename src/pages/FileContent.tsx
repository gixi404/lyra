import MainContainer from "../components/MainContainer.tsx";
import useFile from "../hooks/useFile.ts";
import { fileStore } from "../store/fileStore.ts";
import { lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { INTRO_ES, PAGES } from "../utils/consts.ts";
import { isWelcomeFileName } from "../utils/welcome.ts";
import { getCompatibleStorageKeys, getDate, navigation, notification } from "../utils/helpers.ts";
import type { Component, File } from "../utils/types.ts";
import { useSyncStore, registerPreSyncHandler, type SyncResultPayload } from "../store/syncStore.ts";
import { listen } from "@tauri-apps/api/event";
import { GDRIVE_REMOTE_SYNC_ENABLED } from "../utils/gdriveRemote.ts";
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
  readOrphanedDraft,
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
import { canAttachDraft, getOpenedNoteIdentity, takeDraftIdentityConflict } from "../utils/noteIdentity.ts";
import {
  getNoteEOL,
  normalizeToLF,
  registerNoteEOL,
  type EOLMetadata,
} from "../utils/eol.ts";

const DRAFT_STORAGE_PREFIX = "lyra-draft";
const TinyEditor = lazy(() => import("../components/TinyEditor"));

interface DraftPayload {
  content: string;
  updatedAt: number;
  logicalIdentity?: string;
  eolMetadata?: EOLMetadata;
}

let cloudSyncTimer: ReturnType<typeof setTimeout> | null = null;
const CLOUD_SYNC_DEBOUNCE_MS = 15_000; // 15 segundos de inactividad de escritura para sincronizar con Google Drive

function scheduleCloudSync(onSyncStart?: () => void): void {
  if (!GDRIVE_REMOTE_SYNC_ENABLED) return;
  const syncState = useSyncStore.getState();
  if (!syncState.isConnected) return;
  if (cloudSyncTimer) clearTimeout(cloudSyncTimer);
  cloudSyncTimer = setTimeout(() => {
    cloudSyncTimer = null;
    onSyncStart?.();
    void useSyncStore.getState().syncNow(true);
  }, CLOUD_SYNC_DEBOUNCE_MS);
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
      notification("error", `No se pudo guardar ${displayNoteLabel(name)} (${String(error)}). Tus cambios permanecen en un borrador recuperable.`);
    } else {
      notification("error", `No se pudo guardar ni respaldar ${displayNoteLabel(name)}. Conserva esta ventana abierta y copia el texto antes de continuar.`);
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
  const updateInstallInProgress = useSyncExternalStore(subscribeUpdateInstall, getUpdateInstallInProgress);
  const { goTo } = navigation(),
    { saveFileContent, getFileMtime, readFile, fileExists, createFile } = useFile(),
    diskContent = selectedFile.content ?? "",
    initialDraft = readDraft(selectedFile.name),
    hasRealDraft = Boolean(
      initialDraft &&
      normalizeText(initialDraft.content) !== normalizeText(diskContent)
    ),
    rawInitial = hasRealDraft && initialDraft ? initialDraft.content : diskContent,
    isWelcomeLegacy =
      isWelcomeFileName(selectedFile.name) &&
      rawInitial.includes("<p>"),
    initialStartingContent = isWelcomeLegacy ? INTRO_ES : rawInitial,
    logicalStartingContent = normalizeToLF(initialStartingContent).text,
    logicalDiskContent = normalizeToLF(diskContent).text,
    [content, setContent] = useState<string>(logicalStartingContent),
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
      readFileContent: readFile,
      writeDraft,
      clearDraft,
      scheduleCloudSync: scheduleDebouncedCloudSync,
      onSaveSuccess: (name, prev, current, savedRevision) => {
        saveLastModified(name, prev, current);
        clearDetachedSaveFailure(name);
        markDraftSaved(name, current, savedRevision);
      },
      onSaveError: (name, _content, error) => reportSaveFailure(name, error),
      onContentReloaded: (newContent) => {
        if (mountedRef.current) setContent(normalizeToLF(newContent).text);
      },
      onConflictCreated: (conflictName) => {
        fileStore.getState().editedFile();
        notification(
          "error",
          `${displayNoteLabel(selectedFile.name)} se actualizó desde Google Drive. Tus cambios se conservaron en ${displayNoteLabel(conflictName)}`,
          undefined,
          8000
        );
      },
      onRemoteDeleted: (fileName, wasDirty) => {
        if (!wasDirty) {
          notification("info", `${displayNoteLabel(fileName)} fue eliminado en Google Drive.`);
          goTo(PAGES.list);
        } else {
          notification(
            "info",
            `${displayNoteLabel(fileName)} se eliminó de Google Drive, pero tus cambios se conservaron en Lyra`
          );
        }
      },
    });
    if (hasRealDraft) {
      coordinatorRef.current.handleUserContentChange(logicalStartingContent);
    }
  }

  useEffect(() => {
    coordinatorRef.current?.updateOptions({
      saveFileContent: async (name, newContent) => {
        await saveFileContent(name, newContent);
      },
      readFileContent: readFile,
      writeDraft,
      clearDraft,
      scheduleCloudSync: scheduleDebouncedCloudSync,
      onSaveSuccess: (name, prev, current, savedRevision) => {
        saveLastModified(name, prev, current);
        clearDetachedSaveFailure(name);
        markDraftSaved(name, current, savedRevision);
      },
      onSaveError: (name, _content, error) => reportSaveFailure(name, error),
      onContentReloaded: (newContent) => {
        if (mountedRef.current) setContent(normalizeToLF(newContent).text);
      },
      onConflictCreated: (conflictName) => {
        fileStore.getState().editedFile();
        notification(
          "error",
          `${displayNoteLabel(selectedFile.name)} se actualizó desde Google Drive. Tus cambios se conservaron en ${displayNoteLabel(conflictName)}`,
          undefined,
          8000
        );
      },
      onRemoteDeleted: (fileName, wasDirty) => {
        if (!wasDirty) {
          notification("info", `${displayNoteLabel(fileName)} fue eliminado en Google Drive.`);
          goTo(PAGES.list);
        } else {
          notification(
            "info",
            `${displayNoteLabel(fileName)} se eliminó de Google Drive, pero tus cambios se conservaron en Lyra`
          );
        }
      },
    });
  }, [selectedFile.name, saveFileContent, readFile, goTo, scheduleDebouncedCloudSync]);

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
    if (initialDraft && !hasRealDraft && selectedFile.name) {
      clearDraft(selectedFile.name);
    }
  }, [initialDraft, hasRealDraft, selectedFile.name]);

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
      if (coordinatorRef.current) {
        const name = coordinatorRef.current.getFileName();
        // Solo LS síncrono en beforeunload (no garantiza writes asíncronos).
        const latest = coordinatorRef.current.getLatestContent();
        const ok = flushDraftSync(name, latest);
        void coordinatorRef.current.flushAutosave();
        if (!ok && event) {
          // Preguntar al usuario: el respaldo aún no está confirmado.
          event.preventDefault();
        }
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
      const hadUnsyncedChanges =
        Boolean(cloudSyncTimer) ||
        Boolean(coordinatorRef.current?.getHasUnsyncedChanges());

      if (cloudSyncTimer) {
        clearTimeout(cloudSyncTimer);
        cloudSyncTimer = null;
      }
      if (coordinator) {
        void coordinator.handleUnmount().then(savedSuccessfully => {
          if (!savedSuccessfully) markDetachedSaveFailure(coordinator.getFileName());
          if (!GDRIVE_REMOTE_SYNC_ENABLED) return;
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
    const currentDiskContent: string = selectedFile.content ?? "";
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
        let orphaned = await readOrphanedDraft(selectedFile.name);
        if (isCancelled) return;
        if (!orphaned && typeof window !== "undefined") {
          const draftKeys = getCompatibleStorageKeys(selectedFile.name, "", DRAFT_STORAGE_PREFIX);
          for (const key of draftKeys) {
            const raw = window.localStorage.getItem(key);
            if (!raw) continue;
            try {
              const parsed = JSON.parse(raw) as { content?: unknown; updatedAt?: unknown };
              if (typeof parsed.content === "string") {
                orphaned = {
                  content: parsed.content,
                  updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
                };
                break;
              }
            } catch {
              /* ignore */
            }
          }
        }

        if (orphaned && !isContentEquivalent(orphaned.content, currentDiskContent)) {
          try {
            const rescueName = await writeUniqueRecoveryFile(
              selectedFile.name,
              orphaned.content,
              async (name, newContent) => {
                await createFile(name, newContent);
              },
              fileExists
            );
            if (isCancelled) return;
            const readBack = await readFile(rescueName);
            if (!isContentEquivalent(readBack, orphaned.content)) {
              throw new Error(`Recovery copy could not be verified: ${rescueName}`);
            }
            clearDraft(selectedFile.name);
            fileStore.getState().editedFile();
            notification(
              "info",
              `Se recuperaron tus modificaciones pendientes en ${displayNoteLabel(rescueName)} debido a un cambio de identidad en el archivo`,
              undefined,
              9000
            );
          } catch (error) {
            notification(
              "error",
              `Un borrador de ${displayNoteLabel(selectedFile.name)} tiene una identidad no verificada. No se pudo crear la copia de rescate (${String(error)}). Se conservó para recuperación manual.`
            );
          }
        } else if (orphaned) {
          clearDraft(selectedFile.name);
        }
      }

      const result = await reconcileDraftState({
        fileName: selectedFile.name,
        diskContent: currentDiskContent,
        draft,
        diskDraft,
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
            `Se recuperaron tus modificaciones pendientes en ${displayNoteLabel(conflictName)} debido a cambios más recientes en el archivo`,
            undefined,
            9000
          );
        },
        onConflictError: (err) => {
          notification(
            "error",
            `No se pudo crear la copia de rescate del borrador (${String(err)}). Tus cambios permanecen en el almacenamiento local.`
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
  }, [selectedFile.name, selectedFile.content, createFile, getFileMtime, saveFileContent, readFile, fileExists]);

  // GD-007: Prevención de carreras entre autosave, desmontaje y sincronización remota
  useEffect(() => {
    if (!GDRIVE_REMOTE_SYNC_ENABLED) return;
    let unlistenFinished: (() => void) | null = null;
    let unlistenError: (() => void) | null = null;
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

    return () => {
      isMounted = false;
      if (unlistenFinished) {
        unlistenFinished();
      }
      if (unlistenError) {
        unlistenError();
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
                : "Cambios sin protección: no se pudo guardar el borrador."}
            </p>
          )}
          <TinyEditor
            key={selectedFile.name}
            fileName={selectedFile.name}
            content={content}
            onContentChange={handleContentChange}
            readOnly={updateInstallInProgress}
            initialCaretPos={selectedFile.initialCaretPos}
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
