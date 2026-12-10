import { ArrowUpLeft as RecoveryIcon, Trash as RemoveIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import useFile from "../hooks/useFile.ts";
import useStorage from "../hooks/useStorage.ts";
import { fileStore } from "../store/fileStore.ts";
import { useTranslation } from "../i18n/index.ts";
import { navigation, notification } from "../utils/helpers.ts";
import { isWelcomeFileName, setWelcomeManuallyRestored } from "../utils/welcome.ts";
import { setArchiveState, refreshArchiveState } from "../utils/archiveState.ts";
import { useSyncStore } from "../store/syncStore.ts";
import { GDRIVE_REMOTE_SYNC_ENABLED } from "../utils/gdriveRemote.ts";
import type { Component } from "../utils/types.ts";
import { useShallow } from "zustand/react/shallow";
import Modal from "./Modal.tsx";
import MoveItemDialog from "./MoveItemDialog.tsx";
import ContextMenu, { MenuItem, MenuSeparator } from "./ContextMenu.tsx";
import { runExclusiveDeletion } from "../utils/noteDeletion.ts";
import { displayNoteLabel, displayNoteName, displayNoteSuccessMessage } from "../utils/visibleNames.ts";
import { PAGES } from "../utils/consts.ts";
import { logger } from "../utils/logger.ts";

function MenuPaperFile({ fileName }: Props): Component {
  const { t } = useTranslation(),
    { getItem } = useStorage(),
    { deleteFile } = useFile(),
    { editedFile, removeFileFromList } = fileStore(
      useShallow(state => ({
        editedFile: state.editedFile,
        removeFileFromList: state.removeFileFromList,
      }))
    ),
    { goTo } = navigation(),
    [isRestoreOpen, setIsRestoreOpen] = useState<boolean>(false),
    restoringRef = useRef(false),
    [isDeleteOpen, setIsDeleteOpen] = useState<boolean>(false),
    isDeleting = fileStore(state => state.deletingFiles.includes(fileName)),
    isEmptyingArchived = fileStore(state => state.isEmptyingArchived),
    deletionBusy = isDeleting || isEmptyingArchived,
    mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  async function handleRestoreConfirm(): Promise<void> {
    if (restoringRef.current) return;
    restoringRef.current = true;
    const restoringName = fileName;
    fileStore.getState().retainForExit(restoringName, "paper");
    const isWelcome = isWelcomeFileName(restoringName);
    let prevWelcomeRestored = "false";

    try {
      prevWelcomeRestored = getItem("welcome_manually_restored", "false");
      if (isWelcome) setWelcomeManuallyRestored(true);
      const projection = await setArchiveState(restoringName, false);
      if (projection.archivedNames.includes(restoringName)) {
        throw new Error("The note remains archived after a concurrent change");
      }
      if (mountedRef.current) setIsRestoreOpen(false);
      if (GDRIVE_REMOTE_SYNC_ENABLED && useSyncStore.getState().isConnected && navigator.onLine) {
        void useSyncStore.getState().syncNow(true, true);
      }

      fileStore.getState().scheduleExitAnimation(restoringName, () => {
        editedFile();
      });
    } catch (err) {
      logger.error("Error al persistir recuperación de nota:", err);
      fileStore.getState().releaseRetainedExit(restoringName);
      if (isWelcome) {
        try { setWelcomeManuallyRestored(prevWelcomeRestored === "true"); }
        catch (restoreError) { logger.warn("Could not restore welcome preference:", restoreError); }
      }
      if (mountedRef.current) setIsRestoreOpen(false);
      notification("error", t("explorer.cannotRecoverFile", { name: displayNoteLabel(restoringName) }));
    } finally {
      restoringRef.current = false;
    }
  }

  async function handleDeleteConfirm(): Promise<void> {
    if (fileStore.getState().isEmptyingArchived) return;
    await runExclusiveDeletion(fileName, {
      setBusy: busy => fileStore.getState().setDeletingFile(fileName, busy),
      retain: name => fileStore.getState().retainForExit(name, "paper"),
      release: name => fileStore.getState().releaseRetainedExit(name),
      deleteNote: deleteFile,
      confirmed: name => {
        if (mountedRef.current) setIsDeleteOpen(false);
        notification("success", displayNoteSuccessMessage(name, "deleted"));
        fileStore.getState().scheduleExitAnimation(name, () => {
          removeFileFromList(name);
          editedFile();
        });
      },
      failed: error => {
        logger.error("Could not delete note:", error);
        if (mountedRef.current) setIsDeleteOpen(false);
        notification("error", t("explorer.cannotDeleteFile", { name: displayNoteLabel(fileName) }));
      },
    });
  }

  function onRecoveredToActive(): void {
    void (async () => {
      try {
        await refreshArchiveState();
      } catch { /* best effort */ }
      editedFile();
      goTo(PAGES.list);
    })();
  }

  return (
    <div className="relative flex items-center">
      <ContextMenu label={t("explorer.options")} title={t("explorer.options")} reveal="hover">
        <MenuItem
          icon={RecoveryIcon}
          label={t("common.recover")}
          tone="success"
          onSelect={() => setIsRestoreOpen(true)}
        />

        <MenuSeparator />

        <MenuItem
          icon={RemoveIcon}
          label={t("common.delete")}
          tone="danger"
          onSelect={() => setIsDeleteOpen(true)}
        />
      </ContextMenu>

      <MoveItemDialog
        isOpen={isRestoreOpen}
        kind="file"
        itemName={fileName}
        onClose={() => setIsRestoreOpen(false)}
        recovery
        onRecoverInPlace={handleRestoreConfirm}
        onCompleted={() => onRecoveredToActive()}
      />

      <Modal
        isOpen={isDeleteOpen}
        onClose={() => { if (!deletionBusy) setIsDeleteOpen(false); }}
        onConfirm={handleDeleteConfirm}
        title={t("explorer.deleteFileQuestion")}
        description={`"${displayNoteName(fileName)}"`}
        confirmText={t("common.delete")}
        cancelText={t("common.cancel")}
        variant="danger"
        busy={deletionBusy}
      />
    </div>
  );
}

export default MenuPaperFile;

interface Props {
  fileName: string;
}
