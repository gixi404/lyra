import ItemFile from "./ItemFile.tsx";
import FolderExplorer from "./FolderExplorer.tsx";
import Modal from "./Modal.tsx";
import NoFiles from "./NoFiles.tsx";
import NoMatches from "./NoMatches.tsx";
import useFile from "../hooks/useFile.ts";
import usePreferences from "../hooks/usePreferences.ts";
import { configStore } from "../store/configStore.ts";
import { normalize, notification, themes } from "../utils/helpers.ts";
import { filterFilesByNormalizedSearch } from "../utils/searchProjection.ts";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useShallow } from "zustand/react/shallow";
import { searchStore, type SortOptionId } from "../store/searchStore.ts";
import { fileStore } from "../store/fileStore.ts";
import { getActiveWorkspaceEpoch } from "../store/workspaceStore.ts";
import type { Component } from "../utils/types.ts";
import { AlertCircle } from "lucide-react";
import { includeRetainedExits, isListPathExiting } from "../utils/listExit.ts";
import { deleteArchivedBatch } from "../utils/archiveDeletion.ts";
import { displayNoteLabel } from "../utils/visibleNames.ts";
import { getNecessaryFolderPaths } from "../utils/searchProjection.ts";
import { getVirtualFolderParent, isUnderVirtualFolder, readFolderOrder } from "../utils/folderTree.ts";
import { getFileDirectory } from "../utils/noteName.ts";
import { ancestorsOf } from "../utils/dndExpansion.ts";
import { isPathInArchivedFolder } from "../utils/archivePathState.ts";
import { logger } from "../utils/logger.ts";
import { buildFileOrderFromPaths, registerFileOrderCapture } from "../utils/manualOrder.ts";
import { cleanupAfterDeletedPaths } from "../utils/deletedPathCleanup.ts";
import { flushActiveEditors } from "../utils/editorPersistence.ts";
import { readNoteSortNames, sortNotePaths } from "../utils/noteSort.ts";

const ListFiles = memo(({ arr }: Props): Component => {
  const { myPaper } = usePreferences(),
    { isDay } = themes(),
    { search, resetSearch, sortOption } = searchStore(
      useShallow(state => ({
        search: state.search,
        resetSearch: state.resetSearch,
        sortOption: (state.sortOption || state.sortOptions?.[0] || "mtime") as SortOptionId,
      }))
    ),
    { statsMap, folders, folderListingWarnings, archivedFolders, folderArchiveError, folderArchiveLoaded, isInitialized, retainedExits } = fileStore(
      useShallow(state => ({
        statsMap: state.statsMap,
        folders: state.folders,
        folderListingWarnings: state.folderListingWarnings,
        archivedFolders: state.archivedFolders,
        folderArchiveError: state.folderArchiveError,
        folderArchiveLoaded: state.folderArchiveLoaded,
        isInitialized: state.isInitialized,
        retainedExits: state.retainedExits,
      }))
    ),
    paperIsOpen = configStore(state => state.paperIsOpen),
    fileIsEdited = fileStore(state => state.fileIsEdited),
    normalizedSearch = useMemo(() => normalize(search), [search]),
    paperFiles = useMemo(() => {
      void fileIsEdited;
      void paperIsOpen;
      return myPaper(arr);
    }, [arr, fileIsEdited, paperIsOpen, myPaper]),
    paperSet = useMemo(() => new Set(paperFiles), [paperFiles]),
    [isEmptyModalOpen, setIsEmptyModalOpen] = useState<boolean>(false),
    isDeleting = fileStore(state => state.isEmptyingArchived),
    hasIndividualDeletion = fileStore(state => state.deletingFiles.length > 0),
    deletionBusy = isDeleting || hasIndividualDeletion,
    mountedRef = useRef(false),
    filesRef = useRef<string[]>([]),
    lastActiveFilesRef = useRef<string[]>([]),
    paperIsOpenRef = useRef(false),
    [showTooltip, setShowTooltip] = useState<boolean>(false),
    { deleteFile } = useFile(),
    exitingFiles = fileStore(state => state.exitingFiles),
    removeFileFromList = fileStore(state => state.removeFileFromList),
    editedFile = fileStore(state => state.editedFile);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      fileStore.getState().flushPendingExits();
    };
  }, []);

  async function handleEmptyArchivedConfirm(): Promise<void> {
    if (fileStore.getState().isEmptyingArchived || fileStore.getState().deletingFiles.length > 0) return;
    const folderRoots = archivedFolders.filter(path => !archivedFolders.some(parent =>
      parent !== path && path.startsWith(`${parent}/`)));
    const toDelete = paperFiles.filter(path => !folderRoots.some(folder => path.startsWith(`${folder}/`)));
    if (toDelete.length === 0 && folderRoots.length === 0) return;
    if (folderRoots.length > 0 && !(await flushActiveEditors())) {
      notification("error", "No se pudo guardar la nota abierta; los archivados no se eliminaron");
      return;
    }

    fileStore.getState().setEmptyingArchived(true);
    try {
      const { deleted, failed } = await deleteArchivedBatch(
        toDelete,
        deleteFile,
        name => fileStore.getState().retainForExit(name, "paper"),
        name => fileStore.getState().releaseRetainedExit(name),
      );
      for (const { name, error } of failed) {
        logger.error(`Error al eliminar ${name}:`, error);
      }

      const deletedFolders: string[] = [];
      const failedFolders: { name: string; error: unknown }[] = [];
      for (const path of folderRoots) {
        try {
          const result = await invoke<{ deletedFiles: string[]; deletedFolders: string[] }>(
            "delete_archived_folder_permanently", { relativePath: path, expected: null, expectedWorkspaceEpoch: getActiveWorkspaceEpoch() },
          );
          deletedFolders.push(...result.deletedFolders);
          cleanupAfterDeletedPaths(result.deletedFolders, result.deletedFiles);
        } catch (error) {
          failedFolders.push({ name: path, error });
          logger.error(`Error al eliminar la carpeta archivada ${path}:`, error);
        }
      }
      if (deletedFolders.length > 0) {
        try {
          const currentArchivedFolders = await invoke<string[]>("list_archived_folders");
          fileStore.getState().setArchivedFolders(currentArchivedFolders);
        } catch (error) {
          logger.error("Error al actualizar las carpetas archivadas:", error);
        }
      }

      const failedCount = failed.length + failedFolders.length;
      const totalDeleted = deleted.length + deletedFolders.length;
      if (totalDeleted > 0) {
        if (failedCount > 0) {
          notification("error", `Se eliminaron ${totalDeleted} de ${toDelete.length + folderRoots.length} elementos archivados`);
        } else {
          notification("success", "Elementos archivados enviados a la papelera del sistema");
        }
        if (deleted.length > 0) fileStore.getState().scheduleExitAnimation(deleted, () => {
          for (const fileName of deleted) {
            removeFileFromList(fileName);
          }
          editedFile();
        });
      } else if (failedCount > 0) {
        notification("error", toDelete.length === 1 && folderRoots.length === 0
          ? `No se pudo eliminar ${displayNoteLabel(toDelete[0])}`
          : "No se pudo eliminar ningún elemento archivado");
      }
    } finally {
      fileStore.getState().setEmptyingArchived(false);
      if (mountedRef.current) {
        setIsEmptyModalOpen(false);
      }
    }
  }

  const isReady = isInitialized && folderArchiveLoaded;
  const inArchivedFolder = useCallback((path: string) => isPathInArchivedFolder(path, archivedFolders), [archivedFolders]);
  const visibleFoldersBase = useMemo(
    () => folders.filter(path => inArchivedFolder(path) === paperIsOpen),
    [folders, inArchivedFolder, paperIsOpen]
  );

  const files = useMemo(() => {
    const current = paperIsOpen
      ? Array.from(new Set([...paperFiles, ...arr.filter(inArchivedFolder)]))
      : arr.filter(f => !paperSet.has(f) && !inArchivedFolder(f));

    const filtered = filterFilesByNormalizedSearch(current, normalizedSearch);

    const sorted = sortOption === "manual"
      ? filtered
      : sortNotePaths(filtered, sortOption, statsMap, readNoteSortNames());
    const matchingRetained = retainedExits.filter(item => normalize(item.name).includes(normalizedSearch));
    return includeRetainedExits(sorted, matchingRetained, paperIsOpen ? "paper" : "active");
  }, [arr, normalizedSearch, sortOption, paperFiles, paperIsOpen, paperSet, statsMap, retainedExits, inArchivedFolder]);

  // Mantiene disponible el orden visual vigente para capturarlo al elegir "Manual".
  filesRef.current = files;
  paperIsOpenRef.current = paperIsOpen;
  if (!paperIsOpen) lastActiveFilesRef.current = files;
  useEffect(() => registerFileOrderCapture(() =>
    buildFileOrderFromPaths(paperIsOpenRef.current ? lastActiveFilesRef.current : filesRef.current)
  ), []);

  useEffect(() => {
    fileStore.getState().setRenderedOrder(paperIsOpen ? "paper" : "active", files);
  }, [paperIsOpen, files]);

  // Solo un cambio real de vista (Documentos <-> Archivados) limpia la búsqueda.
  // Inicializar la referencia con el valor actual evita que un remontaje al
  // volver del editor (o el doble efecto de StrictMode) reinicie el filtro.
  const previousPaperIsOpenRef = useRef<boolean>(paperIsOpen);
  useEffect(() => {
    if (previousPaperIsOpenRef.current === paperIsOpen) return;
    previousPaperIsOpenRef.current = paperIsOpen;
    resetSearch();
    setShowTooltip(false);
    fileStore.getState().flushPendingExits();
  }, [paperIsOpen, resetSearch]);

  function renderFiles(): Component {
    if (!folderArchiveLoaded && !isInitialized) return <li className="p-3 text-sm opacity-60">Cargando carpetas…</li>;
    if (folderArchiveError) return <li role="alert" className="p-3 text-red-400">No se pudo leer el estado de carpetas archivadas. {folderArchiveError}</li>;
    const isSearching = normalizedSearch.length > 0;
    if (!paperIsOpen) {
      const necessaryFolders = isSearching ? getNecessaryFolderPaths(files) : null;
      if (necessaryFolders) {
        const order = readFolderOrder();
        if (files.some(path => getFileDirectory(path) === "" || isUnderVirtualFolder(order, path))) {
          const host = getVirtualFolderParent(order, visibleFoldersBase);
          for (const ancestor of ancestorsOf(host)) necessaryFolders.add(ancestor);
        }
      }
      const visibleFolders = necessaryFolders
        ? visibleFoldersBase.filter(path => necessaryFolders.has(path))
        : visibleFoldersBase;
      if (isSearching && files.length === 0) {
        return <NoMatches />;
      }
      return (
        <>
          {folderListingWarnings.length > 0 && <li role="alert" className="list-none p-3 text-amber-400">No se pudieron leer todas las carpetas o entradas. Comprueba los permisos del directorio de Lyra.</li>}
          <FolderExplorer
            folders={visibleFolders}
            files={files}
            manualOrder={sortOption === "manual"}
            searchActive={isSearching}
            renderFile={(name, depth) => <ItemFile fileName={name} key={name} folderDepth={depth} isExiting={isListPathExiting(name, exitingFiles)} />}
          />
        </>
      );
    }

    const archivedFiles = files.filter(inArchivedFolder);
    const separateFiles = files.filter(name => !inArchivedFolder(name));
    const necessaryArchivedFolders = isSearching ? getNecessaryFolderPaths(archivedFiles) : null;
    const visibleFolders = necessaryArchivedFolders
      ? visibleFoldersBase.filter(path => necessaryArchivedFolders.has(path))
      : visibleFoldersBase;

    if (files.length === 0 && visibleFolders.length === 0) {
      if (isSearching) return <NoMatches />;
      return <NoFiles />;
    }

    return (
      <>
        {(visibleFolders.length > 0 || archivedFiles.length > 0) && (
          <FolderExplorer
            folders={visibleFolders}
            files={archivedFiles}
            showRoot={false}
            archivedPaths={archivedFolders}
            searchActive={isSearching}
            renderFile={(name, depth) => <ItemFile fileName={name} key={name} folderDepth={depth} isExiting={isListPathExiting(name, exitingFiles)} />}
          />
        )}
        {separateFiles.map((n: string) => (
          <ItemFile
            fileName={n}
            key={n}
            isExiting={exitingFiles.includes(n)}
          />
        ))}
      </>
    );
  }

  const visibleFilesCount = useMemo(() => {
    if (exitingFiles.length === 0) return files.length;
    return files.filter(f => !exitingFiles.includes(f)).length;
  }, [files, exitingFiles]);

  const hasExistingExplorerData = isInitialized;

  return (
    <div className={`flex flex-col w-[680px] max-w-full transition-opacity duration-150 ${isReady || hasExistingExplorerData ? "opacity-100" : "opacity-0 pointer-events-none"}`}>
      {/* Cabecera DOCUMENTOS + Contador */}
      <div key={paperIsOpen ? "paper" : "active"} data-list-view={paperIsOpen ? "paper" : "active"} className="animate-list-switch">
      <div
        className={`flex items-center justify-between w-[680px] max-w-full px-1 pb-2.5 mb-1 border-b ${
          isDay ? "border-neutral-200 text-neutral-600/85" : "border-zinc-800/80 text-zinc-400/85"
        }`}
      >
        {paperIsOpen ? (
          <>
            <div className="flex items-center gap-x-1.5">
              <span
                className="font-mono text-[11px] font-semibold tracking-widest uppercase"
              >
                ARCHIVADOS
              </span>
              <div className="relative inline-flex items-center">
                <button
                  type="button"
                  onMouseEnter={() => setShowTooltip(true)}
                  onMouseLeave={() => setShowTooltip(false)}
                  onFocus={() => setShowTooltip(true)}
                  onBlur={() => setShowTooltip(false)}
                  onKeyDown={e => {
                    if (e.key === "Escape") setShowTooltip(false);
                  }}
                  className={`p-1 -my-1 rounded-full transition-colors duration-150 cursor-help outline-none focus-visible:ring-1 ${
                    isDay
                      ? "text-neutral-400 hover:text-neutral-600 focus-visible:text-neutral-700 focus-visible:ring-neutral-400"
                      : "text-zinc-500 hover:text-zinc-300 focus-visible:text-zinc-200 focus-visible:ring-zinc-600"
                  }`}
                  aria-label="Información sobre los archivos eliminados de Lyra"
                  aria-describedby="archived-delete-tooltip"
                >
                  <AlertCircle className="w-3.5 h-3.5" />
                </button>
                {showTooltip && (
                  <div
                    id="archived-delete-tooltip"
                    role="tooltip"
                    style={{
                      backgroundColor: isDay ? "#ffffff" : "#18181b",
                    }}
                    className={`absolute left-0 top-full mt-2 w-72 p-2.5 rounded-xl border text-[11px] leading-relaxed shadow-xl pointer-events-none z-50 animate-in fade-in zoom-in-95 duration-150 font-sans normal-case tracking-normal font-normal select-none ${
                      isDay
                        ? "border-neutral-200 text-neutral-600 shadow-neutral-300/40"
                        : "border-zinc-700 text-zinc-300 shadow-2xl shadow-black/80"
                    }`}
                  >
                    Los archivos y/o carpetas eliminados de Lyra pueden recuperarse desde la papelera de tu sistema operativo.
                  </div>
                )}
              </div>
            </div>
            <div className="flex items-center gap-x-3">
              {paperIsOpen && (paperFiles.length > 0 || archivedFolders.length > 0) && (
                <button
                  type="button"
                  onClick={() => setIsEmptyModalOpen(true)}
                  disabled={deletionBusy}
                  className={`text-[11px] font-mono font-semibold tracking-wider transition-all duration-150 select-none ${
                    deletionBusy
                      ? isDay
                        ? "text-danger-text/40 opacity-40 cursor-not-allowed disabled:hover:text-danger-text/40"
                        : "text-rose-500/40 opacity-40 cursor-not-allowed disabled:hover:text-rose-500/40"
                      : isDay
                        ? "text-danger-text/90 enabled:hover:text-danger-text cursor-pointer active:scale-95"
                        : "text-rose-500/90 enabled:hover:text-rose-500 cursor-pointer active:scale-95"
                  } disabled:opacity-40 disabled:cursor-not-allowed disabled:active:scale-100`}
                  title="Vaciar todos los archivos archivados"
                >
                  Limpiar
                </button>
              )}
              <span
                className="font-mono text-[11px] font-semibold tracking-widest pr-1.5"
              >
                {visibleFilesCount}
              </span>
            </div>
          </>
        ) : (
          <>
            <span
              className="font-mono text-[11px] font-semibold tracking-widest uppercase"
            >
              ARCHIVOS {visibleFilesCount}
            </span>
            <span
              className="font-mono text-[11px] font-semibold tracking-widest uppercase pr-1.5"
            >
              DIRECTORIOS {visibleFoldersBase.length}
            </span>
          </>
        )}
      </div>

      <ul
        className="flex flex-col w-[680px] max-w-full pb-20"
      >
        {renderFiles()}
      </ul>
      </div>

      <Modal
        isOpen={isEmptyModalOpen}
        onClose={() => { if (!deletionBusy) setIsEmptyModalOpen(false); }}
        onConfirm={handleEmptyArchivedConfirm}
        title="¿Limpiar los archivados?"
        description="Los archivos y carpetas archivados serán eliminados de Lyra y enviados a la papelera de tu sistema operativo."
        confirmText="Limpiar"
        cancelText="Cancelar"
        variant="danger"
        busy={deletionBusy}
      />
    </div>
  );
});

export default ListFiles;

interface Props {
  arr: string[];
}
