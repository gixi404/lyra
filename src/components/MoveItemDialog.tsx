import { useEffect, useState, type FormEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { animated, useTransition } from "@react-spring/web";
import { invoke } from "@tauri-apps/api/core";
import { getFileBaseName, getFileDirectory } from "../utils/noteName.ts";
import { displayFolderName, displayNoteName } from "../utils/visibleNames.ts";
import { moveLocalPath, recoverArchivedPathTo } from "../utils/pathOperations.ts";
import { fileStore } from "../store/fileStore.ts";
import { getActiveWorkspaceEpoch } from "../store/workspaceStore.ts";
import useStorage from "../hooks/useStorage.ts";
import { savePersistentPreferencesNow } from "../utils/persistentPreferences.ts";
import { expandAncestorsForNote, expandParentPath, readFolderExpandedState } from "../utils/folderTree.ts";
import { notification, themes } from "../utils/helpers.ts";
import { commitVisibleName, resolveNewFolderPhysicalPath, validateVisibleEntryName } from "../utils/visibleNameOps.ts";
import FolderPicker from "./FolderPicker.tsx";
import { buildFolderTree, getOrderedFolderPaths, getVirtualFolderParent, isUnderVirtualFolder, placeVirtualFolderInOrder, readFolderOrder, ROOT_FOLDER_ID } from "../utils/folderTree.ts";
import { flattenVisible } from "../utils/flattenExplorer.ts";
import { isPathInArchivedFolder } from "../utils/archivePathState.ts";
import { useTranslation } from "../i18n/index.ts";

interface MoveItemDialogProps {
  isOpen: boolean;
  kind: "file" | "folder";
  /** Ruta relativa del elemento a mover. */
  itemName: string;
  onClose: () => void;
  /** Carpetas que no pueden ser destino (la propia carpeta y sus descendientes). */
  excluded?: string[];
  /** Modo recuperación: usa comandos de recuperación y textos específicos. */
  recovery?: boolean;
  /** Restores the item without a filesystem move when its original parent is active. */
  onRecoverInPlace?: () => Promise<void>;
  /** Llamado tras completar correctamente el movimiento/recuperación. */
  onCompleted?: (destinationPath: string) => void;
}

/**
 * Diálogo de movimiento/recuperación compartido por archivos y carpetas.
 * Ambos tipos de elemento usan exactamente el mismo popup y selector.
 */
const EMPTY_EXCLUDED: string[] = [];

export default function MoveItemDialog({ isOpen, kind, itemName, onClose, excluded = EMPTY_EXCLUDED, recovery = false, onRecoverInPlace, onCompleted }: MoveItemDialogProps) {
  const { t } = useTranslation();
  const { isDay } = themes();
  const { setItem } = useStorage();
  const folders = fileStore(state => state.folders);
  const archivedFolders = fileStore(state => state.archivedFolders);
  const [destination, setDestination] = useState("");
  const [busy, setBusy] = useState(false);
  const isFolder = kind === "folder";
  const isVirtualFolder = isFolder && itemName === "" && !recovery;
  const order = readFolderOrder();
  const virtualChildren = order[ROOT_FOLDER_ID];
  const excludedPaths = isVirtualFolder && Array.isArray(virtualChildren) ? [...excluded, ...virtualChildren] : excluded;
  const excludedKey = excludedPaths.join("\u0000");
  const isVirtualChild = isFolder && !recovery && !getFileDirectory(itemName) && isUnderVirtualFolder(order, itemName);
  const currentDir = isVirtualFolder
    ? getVirtualFolderParent(order, folders.filter(path => !isPathInArchivedFolder(path, archivedFolders)))
    : isVirtualChild ? ROOT_FOLDER_ID : getFileDirectory(itemName);
  const canRecoverInPlace = recovery && !!onRecoverInPlace && !isPathInArchivedFolder(currentDir, archivedFolders);
  const allowRoot = currentDir !== "" || canRecoverInPlace;
  const displayName = isFolder ? displayFolderName(itemName) : displayNoteName(itemName);
  const topLevelLabel = isFolder && !recovery ? t("explorer.moveDialog.topLevel") : undefined;
  const destinationDisplayName = destination === "" && topLevelLabel ? topLevelLabel : displayFolderName(destination);
  const title = recovery
    ? t("explorer.moveDialog.recoverTitle", { name: displayName, destination: destinationDisplayName })
    : t("explorer.moveDialog.moveTitle", { name: displayName, destination: destinationDisplayName });

  const transitions = useTransition(isOpen, {
    from: { opacity: 0, transform: "scale(0.96) translateY(6px)" },
    enter: { opacity: 1, transform: "scale(1) translateY(0px)" },
    leave: { opacity: 0, transform: "scale(0.96) translateY(6px)" },
    config: { duration: 150 },
  });

  useEffect(() => {
    if (isOpen && recovery) setDestination(canRecoverInPlace ? currentDir : "");
  }, [isOpen, recovery, canRecoverInPlace, currentDir]);

  useEffect(() => {
    if (!isOpen || recovery) return;
    const archivedFolders = fileStore.getState().archivedFolders;
    const availableForDefault = folders.filter(path =>
      path !== currentDir
      && !excludedPaths.some(item => path === item || path.startsWith(`${item}/`))
      && !archivedFolders.some(item => path === item || path.startsWith(`${item}/`))
    );
    const order = readFolderOrder();
    const orderedAvailable = getOrderedFolderPaths(folders, order).filter(path => availableForDefault.includes(path));
    // Por defecto: carpeta especial Lyra (raíz) salvo que el elemento ya esté en ella;
    // en ese caso, la segunda carpeta tras Lyra (primera carpeta disponible en orden).
    if (currentDir === "") {
      setDestination(orderedAvailable[0] ?? "");
    } else {
      setDestination("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- excludedKey evita resetear la selección por referencias nuevas con igual contenido
  }, [isOpen, currentDir, folders, excludedKey, recovery]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose, busy]);

  useEffect(() => {
    if (!isOpen) return;
    const preventScroll = (e: WheelEvent | TouchEvent): void => {
      const target = e.target as HTMLElement | null;
      if (target?.closest(".modal-scrollable")) return;
      e.preventDefault();
    };
    window.addEventListener("wheel", preventScroll, { passive: false });
    window.addEventListener("touchmove", preventScroll, { passive: false });
    return () => {
      window.removeEventListener("wheel", preventScroll);
      window.removeEventListener("touchmove", preventScroll);
    };
  }, [isOpen]);

  async function createFolder(parent: string, name: string): Promise<string> {
    const validation = validateVisibleEntryName(name, "folder");
    if (!validation.ok) throw new Error(validation.reason ?? t("validation.invalidName"));
    const { physicalPath, visibleSegment } = resolveNewFolderPhysicalPath(name, parent);
    await invoke("create_folder", { relativePath: physicalPath, expectedWorkspaceEpoch: getActiveWorkspaceEpoch() });
    fileStore.getState().setFolders([...fileStore.getState().folders, physicalPath]);
    // Confirmar metadatos visibles tras la creación física.
    commitVisibleName(physicalPath, "folder", visibleSegment);
    if (parent) {
      const nextExpanded = expandParentPath(readFolderExpandedState(window.localStorage), parent);
      setItem("folderExpanded", JSON.stringify(nextExpanded));
    }
    return physicalPath;
  }

  async function move() {
    if (busy) return;
    const physicalBase = getFileBaseName(itemName);
    const target = isVirtualFolder ? itemName : destination ? `${destination}/${physicalBase}` : physicalBase;
    const restoreInPlace = canRecoverInPlace && destination === currentDir ? onRecoverInPlace : undefined;
    if (!restoreInPlace && (destination === currentDir || (!isVirtualFolder && !isVirtualChild && target === itemName))) return;

    setBusy(true);
    try {
      if (restoreInPlace) {
        await restoreInPlace();
        return;
      }
      const listing = fileStore.getState();
      const activeFolders = listing.folders.filter(path => !isPathInArchivedFolder(path, listing.archivedFolders));
      const order = readFolderOrder();
      if (isVirtualFolder) {
        if (destination && (!activeFolders.includes(destination) || isUnderVirtualFolder(order, destination))) return;
        const rows = flattenVisible(buildFolderTree(activeFolders, [], order), {}, true, order);
        const siblings = rows.filter(row => !row.isRoot && row.parent === destination).map(row => row.path);
        setItem("folderOrder", JSON.stringify(placeVirtualFolderInOrder(order, destination, [...siblings, ""])));
      } else if (isVirtualChild && !destination) {
        const children = order[ROOT_FOLDER_ID];
        if (Array.isArray(children)) {
          setItem("folderOrder", JSON.stringify({ ...order, [ROOT_FOLDER_ID]: children.filter(path => path !== itemName) }));
        }
      } else {
        const warnings = recovery
          ? await recoverArchivedPathTo(kind, itemName, target, onClose)
          : await moveLocalPath(kind, itemName, target);
        warnings.forEach(warning => notification("error", warning));
      }
      // Leer el estado actualizado tras el remapeo de preferencias del movimiento
      // (evita sobrescribir con un snapshot anterior). Aplicar expansión solo tras
      // confirmar el movimiento físico y solo cuando es necesario.
      const current = readFolderExpandedState(window.localStorage);
      let next = current;
      if (kind === "file") {
        // Nota a raíz: desplegar «Lyra»; nota a carpeta: desplegar destino y ancestros sin forzar Lyra.
        next = expandAncestorsForNote(current, destination, getVirtualFolderParent(order, activeFolders), isUnderVirtualFolder(order, destination));
      } else {
        // Carpeta movida a raíz: no modificar «Lyra»; dentro de otra: desplegar destino y ancestros.
        // Se conserva el estado propio/descendientes ya remapeado por migratePreferences.
        if (destination) {
          next = expandParentPath(current, destination);
        }
      }
      if (next !== current) setItem("folderExpanded", JSON.stringify(next));
      if (next !== current || isVirtualFolder || (isVirtualChild && !destination)) {
        try {
          await savePersistentPreferencesNow();
        } catch {
          // El movimiento físico ya finalizó; la expansión visual es preferencia no crítica.
          notification("error", t("explorer.moveExpansionWarning"));
        }
      }
      onCompleted?.(target);
      if (!recovery) onClose();
    } catch (error) {
      notification("error", error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void move();
  };

  const handleBackdropClick = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!busy) onClose();
  };

  const handleBackdropEvent = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };

  const targetElement = document.getElementById("modal-root") || document.body;

  return (
    <>
      {transitions(
        (styles, item) =>
          item &&
          createPortal(
            <animated.div
              style={{ opacity: styles.opacity }}
              aria-busy={busy}
              className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-black/70"
              onMouseDown={handleBackdropEvent}
              onMouseUp={handleBackdropEvent}
              onClick={handleBackdropClick}
            >
              <animated.div
                style={{ transform: styles.transform }}
                role="dialog"
                aria-modal="true"
                aria-label={title}
                className={`w-[420px] max-w-[92vw] p-6 rounded-2xl shadow-2xl border select-none ${
                  isDay
                    ? "bg-white border-neutral-200 text-neutral-900"
                    : "bg-zinc-900 border-zinc-800 text-zinc-100"
                }`}
                onMouseDown={e => e.stopPropagation()}
                onMouseUp={e => e.stopPropagation()}
                onClick={e => e.stopPropagation()}
              >
                <h3
                  title={title}
                  className="text-lg font-semibold tracking-tight overflow-hidden"
                  style={{
                    display: "-webkit-box",
                    WebkitBoxOrient: "vertical",
                    WebkitLineClamp: 2,
                    overflowWrap: "anywhere",
                    whiteSpace: "normal",
                  }}
                >
                  {title}
                </h3>

                <form onSubmit={handleSubmit} className="mt-4">
                  <FolderPicker
                    folders={folders}
                    value={destination}
                    onChange={setDestination}
                    onCreateFolder={createFolder}
                    excluded={excludedPaths}
                    excludedExact={canRecoverInPlace ? undefined : [currentDir]}
                    allowRoot={allowRoot}
                    rootLabel={topLevelLabel}
                    label=""
                  />

                  <div className="flex items-center gap-3 mt-6">
                    <button
                      type="button"
                      onClick={onClose}
                      disabled={busy}
                      className={`flex-1 px-4 py-2 text-sm font-medium rounded-xl transition-colors select-none outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                        busy
                          ? "opacity-40 cursor-not-allowed text-neutral-400"
                          : isDay
                          ? "text-neutral-600 enabled:hover:bg-neutral-100"
                          : "text-zinc-400 enabled:hover:bg-zinc-800 enabled:hover:text-zinc-200"
                      } disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:shadow-none`}
                    >
                      {t("common.cancel")}
                    </button>
                    <button
                      type="submit"
                      disabled={busy || (destination === currentDir && !canRecoverInPlace)}
                      className={`flex-1 px-4 py-2 text-sm font-semibold rounded-xl transition-all select-none outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1 ${
                        busy
                          ? "bg-accent text-ink opacity-40 cursor-not-allowed shadow-none"
                          : "bg-accent enabled:hover:bg-accent-hover text-ink shadow-accent/20 active:enabled:scale-95"
                      } disabled:opacity-40 disabled:cursor-not-allowed disabled:shadow-none disabled:active:scale-100 disabled:hover:bg-accent`}
                    >
                      {recovery ? t("common.recover") : t("common.move")}
                    </button>
                  </div>
                </form>
              </animated.div>
            </animated.div>,
            targetElement
          )
      )}
    </>
  );
}
