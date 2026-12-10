import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Archive, Calendar, FilePlus, FileText, FolderPlus, HardDrive, Info, Move as MoveIcon, Paintbrush, Pencil, RotateCcw, Trash2 } from "lucide-react";
import { fileStore, publishAfterListExit } from "../store/fileStore.ts";
import { getActiveWorkspaceEpoch } from "../store/workspaceStore.ts";
import { configStore } from "../store/configStore.ts";
import useStorage from "../hooks/useStorage.ts";
import { expandParentPath, readFolderExpandedState } from "../utils/folderTree.ts";
import { getFileDirectory } from "../utils/noteName.ts";
import { displayFolderName } from "../utils/visibleNames.ts";
import { formatDisplayDateTime } from "../utils/formatDate.ts";
import { moveLocalPath } from "../utils/pathOperations.ts";
import { savePersistentPreferencesNow } from "../utils/persistentPreferences.ts";
import { flushActiveEditors } from "../utils/editorPersistence.ts";
import { navigation, notification, themes } from "../utils/helpers.ts";
import { commitVisibleName, resolveRenamedFolderPhysicalPath, validateVisibleEntryName } from "../utils/visibleNameOps.ts";
import { PAGES } from "../utils/consts.ts";
import { useTranslation } from "../i18n/index.ts";
import ContextMenu, { MenuItem, MenuSeparator } from "./ContextMenu.tsx";
import Modal from "./Modal.tsx";
import MoveItemDialog from "./MoveItemDialog.tsx";
import InfoModal, { InfoRow } from "./InfoModal.tsx";
import FolderAppearanceDialog from "./FolderAppearanceDialog.tsx";
import type { ArchivedFolderKind } from "../utils/archivePathState.ts";
import { cleanupAfterDeletedPaths } from "../utils/deletedPathCleanup.ts";
import { refreshArchiveState } from "../utils/archiveState.ts";

interface FolderInfo {
  name: string;
  location: string;
  directFiles: number;
  totalFiles: number;
  directFolders: number;
  totalFolders: number;
  totalBytes: number;
  createdAt: number | null;
  modifiedAt: number | null;
  scopeFingerprint?: string;
}

interface DeleteFolderResult {
  deletedFiles: string[];
  deletedFolders: string[];
  counts: { directFiles: number; totalFiles: number; directFolders: number; totalFolders: number };
}

type DialogMode = "rename" | "move" | "archive" | "restore" | "delete" | "info" | "personalize" | null;

export default function FolderMenu({ path, archived = false, structural = false, folderArchiveKind = archived ? "explicit" : "active" }: {
  path: string;
  archived?: boolean;
  structural?: boolean;
  folderArchiveKind?: ArchivedFolderKind | "active";
}) {
  const { t } = useTranslation();
  const { isDay } = themes();
  const { setItem } = useStorage();
  const { goTo } = navigation();
  const [mode, setMode] = useState<DialogMode>(null);
  const [info, setInfo] = useState<FolderInfo | null>(null);
  const [deleteCounts, setDeleteCounts] = useState<FolderInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const isRoot = path === "";
  const folderName = displayFolderName(path);
  const isArchivedItem = !structural && archived && folderArchiveKind !== "active";
  const canRename = !archived && !structural;
  const canPersonalize = !archived && !structural;
  const canMove = !archived && !structural;
  const canArchive = !isRoot && !archived && !structural;

  function handleRenameConfirm(value?: string): void {
    if (busy) return;
    const requested = value ?? "";
    const validation = validateVisibleEntryName(requested, "folder");
    if (!validation.ok) {
      return notification("error", validation.reason ?? t("validation.invalidName"));
    }
    if (isRoot) {
      commitVisibleName(path, "folder", requested.trim());
      setMode(null);
      return;
    }
    const { physicalPath: target, visibleSegment } = resolveRenamedFolderPhysicalPath(requested, path);
    if (target === path) {
      commitVisibleName(path, "folder", visibleSegment);
      setMode(null);
      return;
    }
    setBusy(true);
    void moveLocalPath("folder", path, target)
      .then(warnings => {
        warnings.forEach(warning => notification("error", warning));
        commitVisibleName(target, "folder", visibleSegment);
        setMode(null);
      })
      .catch(error => notification("error", error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(false));
  }

  async function setArchived(next: boolean): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      if (!(await flushActiveEditors())) {
        notification("error", "No se pudo guardar la nota abierta");
        setMode(null);
        return;
      }
      const selectedBefore = fileStore.getState().selectedFile.name;
      const paths = await invoke<string[]>("set_folder_archived", { relativePath: path, archived: next, expectedWorkspaceEpoch: getActiveWorkspaceEpoch() });
      setMode(null);
      const publish = () => fileStore.setState(state => ({
        archivedFolders: paths,
        folderArchiveError: null,
        folderArchiveLoaded: true,
        listingGeneration: state.listingGeneration + 1,
      }));
      if (configStore.getState().paperIsOpen !== next) await publishAfterListExit(path, publish);
      else publish();

      if (next && selectedBefore && (selectedBefore === path || selectedBefore.startsWith(`${path}/`))) {
        fileStore.getState().setSelectedFile({ name: "", content: "" });
        goTo(PAGES.list);
      }

      if (!next) {
        const effectivelyActive = !paths.some(archivedPath => path === archivedPath || path.startsWith(`${archivedPath}/`));
        if (effectivelyActive) {
          const parentPath = getFileDirectory(path);
          const currentExpanded = readFolderExpandedState(window.localStorage);
          const nextExpanded = parentPath ? expandParentPath(currentExpanded, parentPath) : currentExpanded;
          if (nextExpanded !== currentExpanded) {
            setItem("folderExpanded", JSON.stringify(nextExpanded));
            try {
              await savePersistentPreferencesNow();
            } catch {
              notification("error", t("explorer.folderRecoveredOrderWarning"));
            }
          }
        }
      }

    } catch (error) {
      notification("error", error instanceof Error ? error.message : String(error));
      setMode(null);
    } finally {
      setBusy(false);
    }
  }

  async function showInfo(): Promise<void> {
    try {
      const result = await invoke<FolderInfo>("folder_info", { relativePath: path });
      setInfo(result);
      setMode("info");
    } catch (error) {
      notification("error", error instanceof Error ? error.message : String(error));
    }
  }

  async function prepareDelete(): Promise<void> {
    try {
      const result = await invoke<FolderInfo>("folder_info", { relativePath: path });
      setDeleteCounts(result);
      setMode("delete");
    } catch (error) {
      notification("error", error instanceof Error ? error.message : String(error));
    }
  }

  async function handleDeleteConfirm(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      if (!(await flushActiveEditors())) {
        notification("error", t("explorer.cannotSaveOpenNote"));
        return;
      }
      const expected = deleteCounts
        ? { totalFiles: deleteCounts.totalFiles, totalFolders: deleteCounts.totalFolders, scopeFingerprint: deleteCounts.scopeFingerprint ?? "" }
        : null;
      const result = await invoke<DeleteFolderResult>("delete_archived_folder_permanently", { relativePath: path, expected, expectedWorkspaceEpoch: getActiveWorkspaceEpoch() });
      cleanupAfterDeletedPaths(result.deletedFolders, result.deletedFiles);
      try {
        await refreshArchiveState();
      } catch { /* best effort */ }
      const selected = fileStore.getState().selectedFile.name;
      if (selected && (result.deletedFiles.includes(selected) || result.deletedFolders.some(f => selected === f || selected.startsWith(`${f}/`)))) {
        fileStore.getState().setSelectedFile({ name: "", content: "" });
        goTo(PAGES.list);
      }
      fileStore.setState(state => ({
        folders: state.folders.filter(f => !result.deletedFolders.includes(f)),
        files: state.files.filter(f => !result.deletedFiles.includes(f)),
        archivedFolders: state.archivedFolders.filter(f => !result.deletedFolders.includes(f)),
        listingGeneration: state.listingGeneration + 1,
      }));
      setMode(null);
      notification("success", t("explorer.folderDeletedPermanently"));
    } catch (error) {
      onRecovered();
      notification("error", t("explorer.deleteError", { error: error instanceof Error ? error.message : String(error) }));
    } finally {
      setBusy(false);
    }
  }

  function onRecovered(): void {
    void (async () => {
      try {
        const paths = await invoke<string[]>("list_archived_folders");
        fileStore.setState(state => ({
          archivedFolders: paths,
          folderArchiveError: null,
          folderArchiveLoaded: true,
          listingGeneration: state.listingGeneration + 1,
        }));
      } catch {
        fileStore.setState(state => ({ listingGeneration: state.listingGeneration + 1 }));
      }
      try {
        await refreshArchiveState();
      } catch { /* best effort */ }
    })();
  }

  const showInfoAction = !archived && !structural;
  const hasActionsAfterInfo = canRename || canPersonalize || canMove || canArchive || isArchivedItem;

  return <div className="relative ml-auto" onClick={event => event.stopPropagation()}>
    <ContextMenu label={t("explorer.optionsFor", { name: folderName })} title={t("explorer.optionsFor", { name: folderName })}>
      {showInfoAction && (
        <>
          <MenuItem icon={Info} label={t("common.info")} onSelect={() => void showInfo()} />
          {hasActionsAfterInfo && <MenuSeparator />}
        </>
      )}

      {canRename && <>
        <MenuItem icon={Pencil} label={t("common.rename")} onSelect={() => { setMode("rename"); }} />
        <MenuSeparator />
        <MenuItem icon={FilePlus} label={t("explorer.newFile")} onSelect={() => { window.dispatchEvent(new CustomEvent<string>("lyra:create-note-in-folder", { detail: path })); }} />
        <MenuSeparator />
        {/* label="Nueva subcarpeta" */}
        <MenuItem icon={FolderPlus} label={t("explorer.newSubfolder")} onSelect={() => { window.dispatchEvent(new CustomEvent<string>("lyra:create-subfolder-in-folder", { detail: path })); }} />
        <MenuSeparator />
      </>}

      {canPersonalize && <>
        <MenuItem icon={Paintbrush} label={t("explorer.personalize")} onSelect={() => { setMode("personalize"); }} />
        {canMove && <MenuSeparator />}
      </>}

      {canMove && <>
        <MenuItem icon={MoveIcon} label={t("common.moveTo")} onSelect={() => { setMode("move"); }} />
        {canArchive && <MenuSeparator />}
      </>}

      {canArchive && <>
        <MenuItem icon={Archive} label={t("common.archive")} tone="danger" onSelect={() => { setMode("archive"); }} />
      </>}

      {isArchivedItem && (
        <MenuItem
          icon={RotateCcw}
          label={t("common.recover")}
          onSelect={() => setMode("restore")}
        />
      )}

      {isArchivedItem && (
        <>
          <MenuSeparator />
          <MenuItem icon={Trash2} label={t("common.delete")} tone="danger" onSelect={() => void prepareDelete()} />
        </>
      )}
    </ContextMenu>

    <Modal
      isOpen={mode === "rename"}
      onClose={() => { if (!busy) setMode(null); }}
      onConfirm={handleRenameConfirm}
      title={t("explorer.renameFolder")}
      hasInput
      initialValue={folderName}
      confirmText={t("common.save")}
      cancelText={t("common.cancel")}
      busy={busy}
      autoSelectInput
    />

    <Modal
      isOpen={mode === "archive"}
      onClose={() => { if (!busy) setMode(null); }}
      onConfirm={() => void setArchived(true)}
      title={t("explorer.archiveFolderQuestion")}
      description={`"${folderName}" — ${t("explorer.archiveFolderDescription")}`}
      confirmText={t("common.confirm")}
      cancelText={t("common.cancel")}
      variant="danger"
      busy={busy}
    />

    <MoveItemDialog
      isOpen={mode === "move"}
      kind="folder"
      itemName={path}
      excluded={[path]}
      onClose={() => setMode(null)}
    />

    <MoveItemDialog
      isOpen={mode === "restore"}
      kind="folder"
      itemName={path}
      excluded={[path]}
      recovery
      onRecoverInPlace={() => setArchived(false).then(onRecovered)}
      onClose={() => setMode(null)}
      onCompleted={() => onRecovered()}
    />

    <Modal
      isOpen={mode === "delete"}
      onClose={() => { if (!busy) setMode(null); }}
      onConfirm={() => void handleDeleteConfirm()}
      title={t("explorer.deleteFolderTitle")}
      description={deleteCounts ? t("explorer.deleteFolderWithCounts", { name: folderName, files: deleteCounts.totalFiles, folders: deleteCounts.totalFolders }) : t("explorer.deleteFolderSimple", { name: folderName })}
      confirmText={t("common.delete")}
      cancelText={t("common.cancel")}
      variant="danger"
      busy={busy}
    />

    <InfoModal
      isOpen={mode === "info"}
      onClose={() => setMode(null)}
      title={t("explorer.folderInfoTitle")}
      icon={Info}
      name={isRoot ? undefined : folderName}
    >
      {info ? (
        <div className="flex flex-col gap-y-2 text-xs">
          {isRoot && (
            <p
              className={`mb-1 rounded-lg border px-3 py-2 text-[11px] leading-relaxed ${
                isDay
                  ? "border-accent/30 bg-accent-subtle text-accent-text"
                  : "border-accent/30 bg-accent/15 text-accent"
              }`}
            >
              {t("explorer.rootFolderProtected", { name: folderName })}
            </p>
          )}
          <InfoRow icon={FileText} label={t("explorer.filesLabel")} value={info.totalFiles} />
          <InfoRow icon={FileText} label={t("explorer.subfoldersLabel")} value={info.totalFolders} />
          <InfoRow icon={HardDrive} label={t("explorer.sizeLabel")} value={`${info.totalBytes} B`} />
          <InfoRow icon={Calendar} label={t("explorer.created")} value={formatDisplayDateTime(info.createdAt)} />
          <InfoRow icon={Calendar} label={t("explorer.modified")} value={formatDisplayDateTime(info.modifiedAt)} last />
        </div>
      ) : null}
    </InfoModal>

    {canPersonalize && (
      <FolderAppearanceDialog
        isOpen={mode === "personalize"}
        folderPath={path}
        onClose={() => setMode(null)}
      />
    )}
  </div>;
}
