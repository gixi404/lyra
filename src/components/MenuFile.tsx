import { Edit2 as EditIcon, Archive as TrashIcon, Info, FileDown, Move as MoveIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { downloadDir, join } from "@tauri-apps/api/path";
import useFile from "../hooks/useFile.ts";
import usePreferences from "../hooks/usePreferences.ts";
import { setArchiveState } from "../utils/archiveState.ts";
import { useSyncStore } from "../store/syncStore.ts";
import { fileStore } from "../store/fileStore.ts";
import { useTranslation } from "../i18n/index.ts";
import { notification } from "../utils/helpers.ts";
import type { Component } from "../utils/types.ts";
import { useShallow } from "zustand/react/shallow";
import Modal from "./Modal.tsx";
import ModalInfo from "./ModalInfo.tsx";
import MoveItemDialog from "./MoveItemDialog.tsx";
import ContextMenu, { MenuItem, MenuSeparator } from "./ContextMenu.tsx";
import { logger } from "../utils/logger.ts";
import { displayNoteLabel, displayNoteName, editableNoteBaseName, exportPdfBaseName } from "../utils/visibleNames.ts";
import { resolveRenamedNotePhysicalPath, validateVisibleEntryName } from "../utils/visibleNameOps.ts";
import { getFileBaseName, isExternalNoteRef, isMarkdownFile } from "../utils/noteName.ts";
import { exportMarkdownToPdf } from "../utils/markdownPdf.ts";

function MenuFile({ fileName }: Props): Component {
  const { t } = useTranslation(),
    { files: filesArr, editedFile } = fileStore(
      useShallow(state => ({ files: state.files, editedFile: state.editedFile }))
    ),
    files: string[] = filesArr,
    { renameFile, readFile, deleteFile } = useFile(),
    { myFontValue, myFontSize, mySpacing } = usePreferences(),
    [isInfoOpen, setIsInfoOpen] = useState<boolean>(false),
    [isMoveOpen, setIsMoveOpen] = useState<boolean>(false),
    [isEditOpen, setIsEditOpen] = useState<boolean>(false),
    [isTrashOpen, setIsTrashOpen] = useState<boolean>(false),
    [isArchiving, setIsArchiving] = useState<boolean>(false),
    archivingRef = useRef(false),
    mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  function sanitizePdfText(text: string): string {
    return text
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/[\u201C\u201D]/g, '"')
      .replace(/[\u2013\u2014]/g, "-")
      .replace(/\u2026/g, "...")
      .replace(/\u2022/g, "*")
      .normalize("NFC");
  }

  async function handleExportPDF(): Promise<void> {
    try {
      const content = await readFile(fileName);
      const title = exportPdfBaseName(fileName);

      if (isMarkdownFile(fileName)) {
        const downloadsPath = await downloadDir();
        if (!downloadsPath) {
          throw new Error("No se pudo determinar la carpeta de descargas");
        }
        const safeTitle = title.replace(/[/\\\0]/g, "_").trim() || "documento";
        const outputPath = await join(downloadsPath, `${safeTitle}.pdf`);

        await exportMarkdownToPdf({
          content: content || "",
          outputPath,
          fontClass: myFontValue(),
          fontSize: myFontSize(),
          letterSpacing: mySpacing(),
        });
      } else {
        const { jsPDF } = await import("jspdf");

        const doc = new jsPDF({
          orientation: "portrait",
          unit: "mm",
          format: "a4",
        });

        doc.setFontSize(11);
        doc.setFont("helvetica", "normal");

        const maxWidth = 170;
        const sanitizedContent = sanitizePdfText(content || "");
        const lines = doc.splitTextToSize(sanitizedContent, maxWidth);

        let y = 20;
        const lineHeight = 6;
        const pageHeight = 280;

        for (let i = 0; i < lines.length; i++) {
          if (y > pageHeight) {
            doc.addPage();
            y = 20;
          }
          doc.text(lines[i], 20, y);
          y += lineHeight;
        }

        doc.save(`${title}.pdf`);
      }

      notification("success", t("editor.exportedPdf", { name: displayNoteLabel(fileName) }));

      try {
        const downloadsPath = await downloadDir();
        if (downloadsPath) {
          await invoke("open_folder", { path: downloadsPath });
        }
      } catch (openErr) {
        logger.warn("Could not open Downloads folder:", openErr);
      }
    } catch (err) {
      logger.error("Error exporting PDF:", err);
      notification("error", t("editor.exportPdfError", { name: displayNoteLabel(fileName) }));
    }
  }

  function handleEditConfirm(value?: string): void {
    if (value === undefined || value === null) return notification("error", t("validation.invalidName"));
    const validation = validateVisibleEntryName(value, "file");
    if (!validation.ok) return notification("error", validation.reason ?? t("validation.invalidName"));

    const physicalBase = getFileBaseName(fileName);
    const lower = physicalBase.toLowerCase();
    const hiddenExt = [".txt", ".md"].find(ext => lower.endsWith(ext));
    // Para extensiones ocultas el campo muestra el título sin extensión; para técnicas muestra el nombre completo.
    // Preservar la extensión física del archivo (no cambiar formato accidentalmente).
    let visibleInput = value;
    if (hiddenExt) {
      // si el usuario no incluyó la extensión oculta, añadirla para conservarla
      if (!visibleInput.toLowerCase().endsWith(hiddenExt)) {
        visibleInput = `${visibleInput}${physicalBase.slice(-hiddenExt.length)}`;
      }
    } else {
      // extensión técnica: preservar la extensión física original
      const dot = physicalBase.lastIndexOf(".");
      const physExt = dot > 0 ? physicalBase.slice(dot) : "";
      if (physExt && !visibleInput.toLowerCase().endsWith(physExt.toLowerCase())) {
        // si el usuario cambió/quitó la extensión, forzar la extensión física original
        const vLower = visibleInput.toLowerCase();
        const vDot = vLower.lastIndexOf(".");
        const vStem = vDot > 0 ? visibleInput.slice(0, vDot) : visibleInput;
        visibleInput = `${vStem}${physExt}`;
      }
    }

    const { physicalPath: nextPhysicalPath, visibleSegment } = resolveRenamedNotePhysicalPath(visibleInput, fileName);

    if (nextPhysicalPath !== fileName && files.includes(nextPhysicalPath)) {
      notification("error", t("explorer.alreadyExists", { name: displayNoteLabel(nextPhysicalPath) }));
      return;
    }

    setIsEditOpen(false);
    renameFile(fileName, nextPhysicalPath, visibleSegment)
      .catch(() => notification("error", t("explorer.cannotRenameFile", { name: displayNoteLabel(fileName) })));
  }

  const isExternal = isExternalNoteRef(fileName);
  const externalArchiveOverride: { label?: string } = isExternal ? { label: "Quitar de Lyra" } : {};

  async function handleUnlinkConfirm(): Promise<void> {
    if (archivingRef.current) return;
    archivingRef.current = true;
    setIsArchiving(true);
    try {
      await deleteFile(fileName);
      if (mountedRef.current) setIsTrashOpen(false);
      editedFile();
    } catch (err) {
      logger.error("Error unlinking external note:", err);
      if (mountedRef.current) setIsTrashOpen(false);
      notification("error", String(err));
    } finally {
      archivingRef.current = false;
      if (mountedRef.current) setIsArchiving(false);
    }
  }

  async function handleTrashConfirm(): Promise<void> {
    if (archivingRef.current) return;
    archivingRef.current = true;
    setIsArchiving(true);
    const archivedName = fileName;
    fileStore.getState().retainForExit(archivedName, "active");
    try {
      const projection = await setArchiveState(archivedName, true);
      if (!projection.archivedNames.includes(archivedName)) {
        fileStore.getState().releaseRetainedExit(archivedName);
        if (mountedRef.current) setIsTrashOpen(false);
        return;
      }
      if (mountedRef.current) setIsTrashOpen(false);
      if (useSyncStore.getState().isConnected && navigator.onLine) {
        void useSyncStore.getState().syncNow(true, true);
      }

      fileStore.getState().scheduleExitAnimation(archivedName, () => {
        editedFile();
      });
    } catch (err) {
      logger.error("Error al persistir archivado de nota:", err);
      fileStore.getState().releaseRetainedExit(archivedName);
      if (mountedRef.current) setIsTrashOpen(false);
      notification("error", t("explorer.cannotArchiveFile", { name: displayNoteLabel(archivedName) }));
    } finally {
      archivingRef.current = false;
      if (mountedRef.current) setIsArchiving(false);
    }
  }

  return (
    <div className="relative flex items-center">
      <ContextMenu label={t("explorer.options")} title={t("explorer.options")} reveal="hover">
        <MenuItem
          icon={Info}
          label={t("common.info")}
          onSelect={() => setIsInfoOpen(true)}
        />

        {!isExternal && (
          <>
            <MenuSeparator />

            <MenuItem
              icon={EditIcon}
              label={t("common.rename")}
              onSelect={() => setIsEditOpen(true)}
            />

            <MenuSeparator />

            <MenuItem
              icon={MoveIcon}
              label={t("common.moveTo")}
              onSelect={() => setIsMoveOpen(true)}
            />
          </>
        )}

        <MenuSeparator />

        <MenuItem
          icon={FileDown}
          label={t("explorer.export")}
          onSelect={() => void handleExportPDF()}
        />

        <MenuSeparator />

        <MenuItem
          icon={TrashIcon}
          label={t("common.archive")}
          {...externalArchiveOverride}
          tone="danger"
          onSelect={() => setIsTrashOpen(true)}
        />
      </ContextMenu>

      <MoveItemDialog
        isOpen={isMoveOpen}
        kind="file"
        itemName={fileName}
        onClose={() => setIsMoveOpen(false)}
      />
      <ModalInfo
        isOpen={isInfoOpen}
        onClose={() => setIsInfoOpen(false)}
        fileName={fileName}
      />

      <Modal
        isOpen={isEditOpen}
        onClose={() => setIsEditOpen(false)}
        onConfirm={handleEditConfirm}
        title={t("explorer.enterNewName")}
        hasInput
        initialValue={editableNoteBaseName(fileName)}
        confirmText={t("common.save")}
        cancelText={t("common.cancel")}
      />

      <Modal
        isOpen={isTrashOpen}
        onClose={() => { if (!isArchiving) setIsTrashOpen(false); }}
        onConfirm={isExternal ? handleUnlinkConfirm : handleTrashConfirm}
        title={isExternal ? "¿Quitar este archivo externo de Lyra? El archivo original en disco no se eliminará." : t("explorer.archiveFileQuestion")}
        description={`"${displayNoteName(fileName)}"`}
        confirmText={t("common.confirm")}
        cancelText={t("common.cancel")}
        variant="danger"
        busy={isArchiving}
      />
    </div>
  );
}

export default MenuFile;

interface Props {
  fileName: string;
}
