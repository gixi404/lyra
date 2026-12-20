import { folderOrderKey } from "../utils/folderOrderKey.ts";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { DragDropProvider, DragOverlay as DndDragOverlay } from "@dnd-kit/react";
import { isSortable, useSortable } from "@dnd-kit/react/sortable";
import { AutoScroller, PointerActivationConstraints, PointerSensor, StyleInjector } from "@dnd-kit/dom";
import { motion } from "motion/react";
import { ChevronRight } from "lucide-react";
import useStorage from "../hooks/useStorage.ts";
import { buildFolderTree, getVirtualFolderParent, isUnderVirtualFolder, readFolderExpandedState, remapPath, ROOT_FOLDER_ID, type FolderOrder } from "../utils/folderTree.ts";
import { flattenVisible, type FlatRow } from "../utils/flattenExplorer.ts";
import { getExplorerRowKey } from "../utils/explorerKeys.ts";
import { fileGroupContainer, fileGroupKey, insertFileFirst, isPointerInExpansionScope, isPointerInside, isValidFileDropScope } from "../dnd-explorer/dropScope.ts";
import FolderMenu from "./FolderMenu.tsx";
import { classifyArchivedViewFolder, isPathInArchivedFolder } from "../utils/archivePathState.ts";
import { moveLocalPath } from "../utils/pathOperations.ts";
import { persistOrderAfterPhysicalMove } from "../utils/persistAfterPhysicalMove.ts";
import { getFileBaseName, getFileDirectory } from "../utils/noteName.ts";
import { notification } from "../utils/helpers.ts";
import { t } from "../i18n/index.ts";
import { fileStore } from "../store/fileStore.ts";
import { configStore } from "../store/configStore.ts";
import { searchStore } from "../store/searchStore.ts";
import { ancestorsOf } from "../utils/dndExpansion.ts";
import { EXPLORER_DND_ENABLED } from "../dnd-explorer/config.ts";
import { getFolderIconColors, getFolderIcons, getFolderTextColors, resolveFolderColor, resolveFolderIcon } from "../utils/folderAppearance.ts";
import { displayFolderName, getVisibleSegment } from "../utils/visibleNames.ts";
import { themes } from "../utils/helpers.ts";
import { getForcedExpandedForSearch } from "../utils/searchProjection.ts";
import { applyFolderPlacement, placeFolder, type FolderPlacement } from "../dnd-explorer/folderPlacement.ts";
import type { DragItem, DropTarget } from "../dnd-explorer/types.ts";
import { bindMetadataWithFeedback, metadataOrderValid, prepareMetadataWrite } from "../utils/metadataIdentity.ts";
import { explorerRowHoverClass } from "../utils/explorerRowStyles.ts";
import { isListPathExiting, listExitCollapsed, listExitTransition, listExitVisible } from "../utils/listExit.ts";

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) as T : fallback;
  } catch { return fallback; }
}

const EASING: [number, number, number, number] = [0.32, 0.72, 0.35, 1];
const ITEM_DURATION = 0.32;
const FOLD_DURATION = 0.3;
const CLOSED_Y = -36;
const STAGGER_SPREAD = 0.18;
const FOLDER_SLOT_MARGIN = 12;

/** Evaluates cubic-bezier(0.2, 0.8, 0.2, 1) at progress x in [0, 1]. */
function easeDrop(x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const cx = 3 * 0.2, bx = 3 * (0.2 - 0.2) - cx, ax = 1 - cx - bx;
  const cy = 3 * 0.8, by = 3 * (1 - 0.8) - cy, ay = 1 - cy - by;
  let u = x;
  for (let i = 0; i < 5; i++) {
    const dx = ((ax * u + bx) * u + cx) * u - x;
    const slope = (3 * ax * u + 2 * bx) * u + cx;
    if (Math.abs(slope) < 1e-6) break;
    u = Math.max(0, Math.min(1, u - dx / slope));
  }
  return ((ay * u + by) * u + cy) * u;
}

function fileContainerKeyForPath(path: string): string {
  return getFileDirectory(path);
}

function rowIdFromDndId(id: string | number | undefined): string | number | undefined {
  return typeof id === "string" && id.startsWith("drop-folder:")
    ? id.slice("drop-folder:".length)
    : id;
}

/** Evita iniciar un arrastre desde controles, pero permite hacerlo desde el encabezado de carpeta. */
function blocksDragActivation(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest("[data-no-drag]")) return true;
  if (target.closest("[data-folder-drag-handle]")) return false;
  return target.closest("button, a, input, select, textarea, [role='button']") !== null;
}

/**
 * Fila del explorador bajo el puntero, resuelta por geometría y no por hit-testing: el overlay
 * del arrastre, `inert` o los hijos de una fila no pueden ocultar la fila real, de modo que el
 * destino detectado es estable y determinista.
 */
function explorerRowAt(list: HTMLElement | null, x: number, y: number): HTMLElement | null {
  if (!list) return null;
  const bounds = list.getBoundingClientRect();
  if (x < bounds.left || x > bounds.right) return null;
  for (const node of Array.from(list.children)) {
    if (!(node instanceof HTMLElement) || node.dataset.explorerRowId === undefined) continue;
    const rect = node.getBoundingClientRect();
    if (rect.height > 0 && y >= rect.top && y < rect.bottom) return node;
  }
  return null;
}

function folderDropZone(bounds: DOMRect | undefined, y: number): FolderPlacement["zone"] {
  const ratio = bounds?.height ? (y - bounds.top) / bounds.height : 0.5;
  return ratio < 1 / 3 ? "before" : ratio > 2 / 3 ? "after" : "inside";
}

function readVisibleFilePlacement(list: HTMLElement, rowId: string, containerKey: string): string[] | undefined {
  const rows = Array.from(list.children).filter((node): node is HTMLElement =>
    node instanceof HTMLElement && node.dataset.open === "1");
  const isDestinationFile = (row: HTMLElement | undefined) =>
    row?.dataset.explorerRowKind === "file" && row.dataset.explorerPath !== undefined
      && fileContainerKeyForPath(row.dataset.explorerPath) === containerKey;
  const index = rows.findIndex(row => row.dataset.explorerRowId === rowId);
  // dnd-kit places the source beside a destination file in the flat list.
  if (index === -1 || (!isDestinationFile(rows[index - 1]) && !isDestinationFile(rows[index + 1]))) return;
  return rows.filter((row, position) => position === index || isDestinationFile(row))
    .map(row => row.dataset.explorerPath!);
}

/** Inserta `destinationPath` en el índice visible del drop, sin duplicados. */
function insertFileAtVisibleIndex(base: string[], insertAt: number, destinationPath: string, exclude: readonly string[]): string[] {
  const list = base.filter(path => path !== destinationPath && !exclude.includes(path));
  const index = Math.max(0, Math.min(insertAt, list.length));
  list.splice(index, 0, destinationPath);
  return list;
}

const folderDropId = (id: string) => `drop-folder:${id}`;

interface OptimisticMove {
  kind: "file" | "folder";
  placement?: FolderPlacement;
  subtreeKeys?: Map<string, string>;
  rowId: string;
  oldPath: string;
  newPath: string;
}

interface PendingOptimisticMove extends OptimisticMove {
  /** Clave de orden y padre destino que debe estar activo antes de retirar la proyección. */
  orderKey: "fileOrder" | "folderOrder";
  parentKey: string;
  /** Se rellena solo después de persistir el movimiento físico. */
  definitiveOrder: FolderOrder | null;
}

function sameOrderPaths(left: readonly string[] | undefined, right: readonly string[] | undefined, kind: "file" | "folder"): boolean {
  const a = (left ?? []).filter(path => metadataOrderValid(kind, path));
  const b = (right ?? []).filter(path => metadataOrderValid(kind, path));
  return a.length === b.length && a.every((path, index) => path === b[index]);
}

function SortableFileRow({ row, group, index, children, enabled, reducedMotion, folderLayout, isDropping }: {
  row: FlatRow; group: string; index: number; children: ReactNode; enabled: boolean; reducedMotion: boolean; folderLayout: boolean; isDropping: boolean;
}) {
  const { ref, isDragging } = useSortable({
    id: row.id,
    index,
    group,
    type: "file",
    accept: "file",
    disabled: !enabled,
    transition: reducedMotion ? null : { duration: 190, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
  });
  return (
    <motion.div ref={ref} layout={folderLayout && !reducedMotion ? "position" : false}
      transition={{ layout: { duration: 0.16, ease: EASING } }} data-explorer-row-id={row.id} data-explorer-row-kind="file" data-explorer-path={row.path}
      data-open={row.open ? "1" : "0"} role="listitem"
      className={`relative outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:rounded-md ${enabled ? "cursor-grab active:cursor-grabbing" : ""}`}
      style={{ opacity: isDragging ? 0.28 : isDropping ? 0 : 1, touchAction: enabled ? "none" : undefined }}>
      {children}
    </motion.div>
  );
}

function SortableFolderRow({ row, group, index, children, enabled, reducedMotion, folderLayout, dropZone, isDay, isDropping }: {
  row: FlatRow; group: string; index: number; children: ReactNode; enabled: boolean; reducedMotion: boolean; folderLayout: boolean;
  dropZone?: FolderPlacement["zone"]; isDay: boolean; isDropping: boolean;
}) {
  const { ref, isDragging, isDropTarget } = useSortable({
    id: folderDropId(row.id),
    index,
    group,
    type: "folder",
    accept: ["file", "folder"],
    collisionPriority: 1,
    disabled: { draggable: !enabled, droppable: !row.open },
    transition: reducedMotion ? null : { duration: 190, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
  });
  return (
    <motion.div ref={ref} layout={folderLayout && !reducedMotion ? "position" : false}
      transition={{ layout: { duration: 0.16, ease: EASING } }} data-explorer-row-id={row.id} data-explorer-row-kind="folder"
      data-explorer-path={row.path} data-folder-path={row.path} data-folder-drop-zone={dropZone} data-open={row.open ? "1" : "0"}
      role="listitem"
      className={`relative outline-none transition-colors duration-200 motion-reduce:transition-none ${dropZone === "inside" || (isDropTarget && !folderLayout) ? "rounded-md bg-accent/15" : explorerRowHoverClass(isDay)} ${enabled ? "cursor-grab active:cursor-grabbing" : ""}`}
      style={{ opacity: isDragging ? 0.28 : isDropping ? 0 : 1, touchAction: enabled ? "none" : undefined }}>
      {children}
    </motion.div>
  );
}

export default function FolderExplorer({ folders, files, renderFile, showRoot = true, archivedPaths = [], manualOrder = false, searchActive = false }: {
  folders: string[];
  files: string[];
  renderFile: (name: string, depth: number) => ReactNode;
  showRoot?: boolean;
  archivedPaths?: string[];
  manualOrder?: boolean;
  searchActive?: boolean;
}) {
  const { setItem } = useStorage();
  const { isDay } = themes();
  const [tempExpanded, setTempExpanded] = useState<Record<string, boolean>>({});
  const draggedFolderKeyRef = useRef<string | null>(null);
  const [folderDrag, setFolderDrag] = useState(false);
  const [folderHover, setFolderHover] = useState<FolderPlacement | null>(null);
  const [folderEdgePreview, setFolderEdgePreview] = useState<FolderPlacement | null>(null);
  const [optimisticMove, setOptimisticMove] = useState<OptimisticMove | null>(null);
  const [droppingRowId, setDroppingRowId] = useState<string | null>(null);
  const exitingPaths = fileStore(state => state.exitingFiles);
  // La proyección permanece pendiente hasta que el estado definitivo (props + orden)
  // reproduce exactamente el mismo árbol. `definitiveOrder` es el mapa que se ha
  // escrito en localStorage y que debe estar activo antes de retirar la proyección.
  const pendingOptimisticMoveRef = useRef<PendingOptimisticMove | null>(null);
  const prefTick = configStore(state => state.prefTick);
  const searchSnapshotRef = useRef<Record<string, boolean> | null>(null);
  const wasSearchingRef = useRef(false);
  // Captura el estado de expansión una sola vez al iniciar cada sesión de búsqueda y lo descarta al salir.
  if (searchActive && !wasSearchingRef.current) {
    searchSnapshotRef.current = readFolderExpandedState(window.localStorage);
  }
  if (!searchActive && wasSearchingRef.current) {
    searchSnapshotRef.current = null;
  }
  wasSearchingRef.current = searchActive;
  // Derivar preferencias del almacenamiento para mantener coherencia inmediata con renombres/movimientos
  // (evita estados intermedios entre props remapeadas y estado local desfasado).
  // eslint-disable-next-line react-hooks/exhaustive-deps -- re-read from localStorage on preference changes
  const expanded = useMemo(() => readFolderExpandedState(window.localStorage), [prefTick]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- re-read from localStorage on preference changes
  const storedOrder = useMemo(() => readJson<FolderOrder>("folderOrder", {}), [prefTick]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- re-read from localStorage on preference changes
  const storedFileOrder = useMemo(() => readJson<FolderOrder>("fileOrder", {}), [prefTick]);
  const [orderOverride, setOrderOverride] = useState<FolderOrder | null>(null);
  const [fileOrderOverride, setFileOrderOverride] = useState<FolderOrder | null>(null);
  const order = Object.fromEntries(Object.entries(orderOverride ?? storedOrder).map(([parent, paths]) =>
    [parent, orderOverride ? paths : paths.filter(path => metadataOrderValid("folder", path))]));
  const fileOrder = Object.fromEntries(Object.entries(fileOrderOverride ?? storedFileOrder).map(([parent, paths]) =>
    [parent, paths.filter(path => metadataOrderValid("file", path))]));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- re-read localStorage appearance maps on preference changes
  const folderTextColors = useMemo(() => getFolderTextColors(), [prefTick]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- re-read localStorage appearance maps on preference changes
  const folderIconColors = useMemo(() => getFolderIconColors(), [prefTick]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- re-read localStorage appearance maps on preference changes
  const folderIcons = useMemo(() => getFolderIcons(), [prefTick]);
  const [reducedMotion] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
  const noAnim = reducedMotion;
  const dndEnabled = EXPLORER_DND_ENABLED && showRoot && archivedPaths.length === 0 && !searchActive;

  const listRef = useRef<HTMLDivElement | null>(null);

  const activePlacement = optimisticMove?.placement ?? folderEdgePreview;
  const projectPath = (path: string) => activePlacement
    ? remapPath(path, activePlacement.oldPath, activePlacement.newPath) : path;
  const effectiveExpanded = useMemo(() => ({ ...expanded, ...tempExpanded }), [expanded, tempExpanded]);
  const forcedExpanded = searchActive ? getForcedExpandedForSearch(files, showRoot, getVirtualFolderParent(order, folders), order) : {};
  const baseExpanded = searchActive
    ? { ...(searchSnapshotRef.current ?? expanded), ...forcedExpanded } : effectiveExpanded;
  const baseTree = buildFolderTree(folders, files, order, manualOrder ? fileOrder : undefined, {
    allowDetachedRoots: !showRoot,
  });
  const baseRows = flattenVisible(baseTree, baseExpanded, showRoot, order, getExplorerRowKey);

  let flatRows = baseRows;
  let effectiveForRender = baseExpanded;
  if (activePlacement) {
    const projectedOrder = applyFolderPlacement(order, activePlacement);
    const projectedFileOrder = Object.fromEntries(Object.entries(fileOrder).map(([parent, paths]) =>
      [projectPath(parent), paths.map(projectPath)]));
    const projectedExpanded = Object.fromEntries(Object.entries(baseExpanded).map(([path, open]) => [projectPath(path), open]));
    effectiveForRender = projectedExpanded;
    const originalKeys = optimisticMove?.subtreeKeys;
    const baseKeys = new Map(baseRows.map(row => [`${row.kind}:${projectPath(row.path)}`, row.id]));
    const tree = buildFolderTree(folders.map(projectPath), files.map(projectPath), projectedOrder,
      manualOrder ? projectedFileOrder : undefined);
    flatRows = flattenVisible(tree, projectedExpanded, showRoot, projectedOrder, (kind, path) =>
      originalKeys?.get(`${kind}:${path}`) ?? baseKeys.get(`${kind}:${path}`) ?? getExplorerRowKey(kind, path));
  } else if (optimisticMove?.kind === "file") {
    const { oldPath, newPath, rowId } = optimisticMove;
    // A refresh can discover an occupied destination after the drag was released.
    if (!files.includes(oldPath) || !files.includes(newPath)) {
      const tree = buildFolderTree(folders, files.map(path => path === oldPath ? newPath : path), order, fileOrder);
      flatRows = flattenVisible(tree, baseExpanded, showRoot, order, (kind, path) =>
        kind === "file" && path === newPath ? rowId : getExplorerRowKey(kind, path));
    }
  }
  // Test seam for the WebKitGTK regression suite: only in Vite DEV and only
  // when the fixture explicitly opts in. It exposes the lifecycle of the
  // optimistic projection without affecting the production bundle.
  if (import.meta.env.DEV && (window as unknown as { __LYRA_DND_TEST__?: boolean }).__LYRA_DND_TEST__) {
    (window as unknown as { __lyraDndState?: unknown }).__lyraDndState = {
      optimisticMove,
      pending: pendingOptimisticMoveRef.current && { ...pendingOptimisticMoveRef.current },
    };
  }

  const expandedRef = useRef(expanded);
  const effectiveExpandedRef = useRef(effectiveExpanded);
  const orderRef = useRef(order);
  const fileOrderRef = useRef(fileOrder);
  const flatRowsRef = useRef(flatRows);
  const baseRowsRef = useRef(baseRows);
  const fileFolderRectsRef = useRef(new Map<string, DOMRect>());
  const folderPlacementRef = useRef<FolderPlacement | null>(null);
  // Props vigentes para decidir cuándo la proyección optimista ya puede retirarse
  // sin reintroducir la ruta de origen (lo que movería las filas de carpeta).
  const filesPropRef = useRef(files);
  const foldersPropRef = useRef(folders);
  filesPropRef.current = files;
  foldersPropRef.current = folders;
  expandedRef.current = expanded;
  effectiveExpandedRef.current = effectiveExpanded;
  orderRef.current = order;
  fileOrderRef.current = fileOrder;
  flatRowsRef.current = flatRows;
  baseRowsRef.current = baseRows;
  useEffect(() => { expandedRef.current = expanded; }, [expanded]);
  useEffect(() => { effectiveExpandedRef.current = effectiveExpanded; }, [effectiveExpanded]);
  useEffect(() => { orderRef.current = order; }, [order]);
  useEffect(() => { fileOrderRef.current = fileOrder; }, [fileOrder]);
  useEffect(() => { flatRowsRef.current = flatRows; }, [flatRows]);
  useEffect(() => { baseRowsRef.current = baseRows; }, [baseRows]);

  const settleOptimisticMove = useCallback((move: OptimisticMove) => {
    const pending = pendingOptimisticMoveRef.current;
    if (!pending || pending.kind !== move.kind
      || pending.oldPath !== move.oldPath || pending.newPath !== move.newPath) return false;
    const visible = move.kind === "file" ? filesPropRef.current : foldersPropRef.current;
    // El destino debe estar en las props y la ruta de origen debe haber
    // desaparecido. Como las rutas de hijos también cambian en movimientos de
    // carpeta, basta con comprobar la raíz: el store remapea todos sus
    // descendientes en la misma actualización atómica.
    if (!visible.includes(move.newPath) || visible.includes(move.oldPath)) return false;
    // Y el orden activo debe ser ya el orden definitivo persistido. Si todavía
    // rige el orden intermedio de migratePreferences (destino al final), retirar
    // la proyección reordenaría la fila a espaldas del overlay durante el drop.
    if (!pending.definitiveOrder) return false;
    const activeOrder = pending.orderKey === "fileOrder" ? fileOrderRef.current : orderRef.current;
    if (!sameOrderPaths(activeOrder[pending.parentKey], pending.definitiveOrder[pending.parentKey], move.kind)) return false;
    pendingOptimisticMoveRef.current = null;
    setOptimisticMove(current => (
      current && current.kind === move.kind
        && current.oldPath === move.oldPath && current.newPath === move.newPath ? null : current
    ));
    return true;
  }, []);

  // Red de seguridad: la proyección solo se retira cuando el estado definitivo
  // (props + orden persistido) reproduce exactamente el mismo árbol y orden.
  useEffect(() => {
    const move = optimisticMove;
    if (!move) return;
    settleOptimisticMove(move);
  }, [files, folders, fileOrder, order, optimisticMove, settleOptimisticMove]);

  // Sincronización: las preferencias base se derivan de localStorage por prefTick.
  // Los overrides locales (DnD optimista) se limpian cuando no hay movimiento pendiente.
  useEffect(() => {
    if (!pendingOptimisticMoveRef.current) {
      setOrderOverride(null);
      setFileOrderOverride(null);
    }
  }, [prefTick]);

  function toggle(path: string) {
    if (searchActive) return;
    const id = path || ROOT_FOLDER_ID;
    if (draggedFolderKeyRef.current !== null) return;
    const current = (expanded[id] ?? true) || !!tempExpanded[path];
    const nextVal = !current;
    if (path) {
      prepareMetadataWrite("folder", path);
      bindMetadataWithFeedback("folder", path);
    }
    const next = { ...expanded, [id]: nextVal };
    if (!nextVal && path && tempExpanded[path]) {
      setTempExpanded(prev => { const n = { ...prev }; delete n[path]; return n; });
    } else if (nextVal && path && tempExpanded[path]) {
      setTempExpanded(prev => { const n = { ...prev }; delete n[path]; return n; });
    }
    setItem("folderExpanded", JSON.stringify(next));
  }

  const setItemRef = useRef(setItem);
  useEffect(() => { setItemRef.current = setItem; }, [setItem]);

  const freshOrder = useCallback((): FolderOrder => readJson("folderOrder", {}), []);
  const freshFileOrder = useCallback((): FolderOrder => readJson("fileOrder", {}), []);
  const applyFolderOrder = useCallback((nextMap: FolderOrder) => {
    const existing = new Set(folders);
    for (const paths of Object.values(nextMap)) for (const path of paths) {
      if (existing.has(path)) bindMetadataWithFeedback("folder", path);
    }
    setOrderOverride(nextMap); setItemRef.current("folderOrder", JSON.stringify(nextMap));
  }, [folders]);
  const applyFileOrder = useCallback((nextMap: FolderOrder, changedContainer?: string) => {
    // Actualización visual optimista inmediata; vinculación y persistencia en segundo plano.
    setFileOrderOverride(nextMap);
    const existing = new Set(files);
    const pathsToBind = changedContainer !== undefined ? (nextMap[changedContainer] ?? []) : Object.values(nextMap).flat();
    queueMicrotask(() => {
      try {
        for (const path of pathsToBind) {
          if (existing.has(path)) bindMetadataWithFeedback("file", path);
        }
        setItemRef.current("fileOrder", JSON.stringify(nextMap));
      } catch (error) {
        setFileOrderOverride(null);
        notification("error", error instanceof Error ? error.message : String(error));
      }
    });
  }, [files]);

  const destinationExpansion = useCallback((path: string): string[] => {
    const physical = path === ROOT_FOLDER_ID ? "" : path;
    if (physical && !isUnderVirtualFolder(orderRef.current, physical)) return ancestorsOf(physical);
    const virtual = flatRowsRef.current.find(row => row.isRoot);
    return [...ancestorsOf(virtual?.parent ?? ""), ROOT_FOLDER_ID, ...ancestorsOf(physical)];
  }, []);

  // --- Drop execution (reuses existing move/persist/optimistic logic) ---
  const resolveDrop = useCallback(async (item: DragItem, target: DropTarget, reason: "drop" | "cancel"): Promise<string[] | null> => {
    if (reason === "cancel" || !target) return null;

    if (item.kind === "file") {
      const draggedPath = item.path;
      if (target.type === "file-into-folder") {
        const targetDir = target.folderPath; // "" raíz Lyra
        const destinationPath = targetDir ? `${targetDir}/${getFileBaseName(draggedPath)}` : getFileBaseName(draggedPath);
        if (destinationPath === draggedPath) return null;
        const sourceDir = getFileDirectory(draggedPath);
        if (sourceDir === targetDir) {
          // ya está en la carpeta: no-op para "al final" (sin reorden explícito)
          return null;
        }
        const containerKey = targetDir;
                // La subcarpeta puede estar plegada: sus archivos existen aunque sus filas estén cerradas.
        const destFiles = flatRowsRef.current.filter(r => r.kind === "file" && fileContainerKeyForPath(r.path) === containerKey).map(r => r.path);
        const selectedOrder = insertFileFirst(destFiles, destinationPath, draggedPath);
        const optimisticFileOrder = { ...freshFileOrder(), [containerKey]: selectedOrder };
        const move: OptimisticMove = { kind: "file", rowId: item.id, oldPath: draggedPath, newPath: destinationPath };
        pendingOptimisticMoveRef.current = { ...move, orderKey: "fileOrder", parentKey: containerKey, definitiveOrder: null };
        setFileOrderOverride(optimisticFileOrder);
        setOptimisticMove(move);
        let keepVisualAtDestination = false;
        let success = false;
        try {
          await moveLocalPath("file", draggedPath, destinationPath, selectedOrder);
          const pending = pendingOptimisticMoveRef.current;
          if (pending && pending.oldPath === move.oldPath && pending.newPath === move.newPath) {
            const nextMap = freshFileOrder();
            setFileOrderOverride(nextMap);
            pendingOptimisticMoveRef.current = { ...pending, definitiveOrder: nextMap };
          }
          success = true;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (message.includes("move journal was kept for recovery")) {
            keepVisualAtDestination = true;
            success = true;
          } else {
            pendingOptimisticMoveRef.current = null;
            setFileOrderOverride(null);
            setOptimisticMove(null);
          }
          notification("error", message);
        } finally {
          if (!keepVisualAtDestination) settleOptimisticMove(move);
        }
        return success ? destinationExpansion(containerKey) : null;
      }

      if (target.type === "file-insert") {
        const containerKey = target.containerKey;
        const sourceDir = getFileDirectory(draggedPath);
        const isSameContainer = sourceDir === containerKey;
        const containerFiles = flatRowsRef.current
          .filter(r => r.open && r.kind === "file" && fileContainerKeyForPath(r.path) === containerKey)
          .map(r => r.path)
          .filter(p => p !== draggedPath);
        const insertAt = Math.max(0, Math.min(target.index, containerFiles.length));

        if (isSameContainer) {
          const map = freshFileOrder();
          const list = insertFileAtVisibleIndex(containerFiles, insertAt, draggedPath, []);
          applyFileOrder({ ...map, [containerKey]: list }, containerKey);
          return destinationExpansion(containerKey);
        }

        const destinationPath = containerKey ? `${containerKey}/${getFileBaseName(draggedPath)}` : getFileBaseName(draggedPath);
        if (destinationPath === draggedPath) return null;
        const selectedOrder = target.visiblePaths && !target.visiblePaths.includes(destinationPath)
          ? target.visiblePaths.map(path => path === draggedPath ? destinationPath : path)
          : insertFileAtVisibleIndex(containerFiles, insertAt, destinationPath, [draggedPath]);
        const optimisticFileOrder = { ...freshFileOrder(), [containerKey]: selectedOrder };
        const move: OptimisticMove = { kind: "file", rowId: item.id, oldPath: draggedPath, newPath: destinationPath };
        pendingOptimisticMoveRef.current = { ...move, orderKey: "fileOrder", parentKey: containerKey, definitiveOrder: null };
        setFileOrderOverride(optimisticFileOrder);
        setOptimisticMove(move);
        let keepVisualAtDestination = false;
        let success = false;
        try {
          await moveLocalPath("file", draggedPath, destinationPath, selectedOrder);
          const pending = pendingOptimisticMoveRef.current;
          if (pending && pending.oldPath === move.oldPath && pending.newPath === move.newPath) {
            const nextMap = freshFileOrder();
            setFileOrderOverride(nextMap);
            pendingOptimisticMoveRef.current = { ...pending, definitiveOrder: nextMap };
          }
          success = true;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (message.includes("move journal was kept for recovery")) {
            keepVisualAtDestination = true;
            success = true;
          } else {
            pendingOptimisticMoveRef.current = null;
            setFileOrderOverride(null);
            setOptimisticMove(null);
          }
          notification("error", message);
        } finally {
          if (!keepVisualAtDestination) settleOptimisticMove(move);
        }
        return success ? destinationExpansion(containerKey) : null;
      }
      return null;
    }

    return null;
  }, [applyFileOrder, destinationExpansion, freshFileOrder, settleOptimisticMove]);

  const commitFolderPlacement = async (row: FlatRow, placement: FolderPlacement) => {
    const { oldPath, newPath, parent } = placement;
    const expandedPaths = parent ? destinationExpansion(parent) : [];
    if (oldPath === newPath) {
      applyFolderOrder(applyFolderPlacement(freshOrder(), placement));
      return expandedPaths;
    }
    // Preference migration remaps the key registry before the listing is published.
    const subtreeKeys = new Map(baseRowsRef.current
      .filter(candidate => candidate.path === oldPath || candidate.path.startsWith(`${oldPath}/`))
      .map(candidate => [`${candidate.kind}:${remapPath(candidate.path, oldPath, newPath)}`, candidate.id]));
    const optimistic: OptimisticMove = { kind: "folder", rowId: row.id, oldPath, newPath, placement, subtreeKeys };
    const optimisticOrder = applyFolderPlacement(freshOrder(), placement);
    pendingOptimisticMoveRef.current = {
      ...optimistic, orderKey: "folderOrder", parentKey: folderOrderKey(parent), definitiveOrder: null,
    };
    setOrderOverride(optimisticOrder);
    setOptimisticMove(optimistic);
    try {
      await moveLocalPath("folder", oldPath, newPath);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notification("error", message);
      const listing = fileStore.getState();
      const physicallyMoved = listing.folders.includes(newPath) && !listing.folders.includes(oldPath);
      const needsRecovery = message.includes("move journal was kept for recovery");
      if (!physicallyMoved && !needsRecovery) {
        dropPlacementRef.current = oldPath;
        pendingOptimisticMoveRef.current = null;
        setOrderOverride(null);
        setOptimisticMove(null);
        return null;
      }
      if (needsRecovery) listing.editedFile();
    }

    // Migration has bound the moved paths to their original identities.
    const definitiveOrder = applyFolderPlacement(freshOrder(), placement);
    for (const path of placement.siblings) {
      if (path) bindMetadataWithFeedback("folder", path);
    }
    setOrderOverride(definitiveOrder);
    await persistOrderAfterPhysicalMove("folderOrder", definitiveOrder);
    const pending = pendingOptimisticMoveRef.current;
    if (pending?.placement === placement) {
      pending.definitiveOrder = definitiveOrder;
      settleOptimisticMove(optimistic);
    }
    return expandedPaths;
  };

  const handleDragEndCleanup = useCallback((keepExpandedPaths: string[] | null, _cancelled: boolean) => {
    if (keepExpandedPaths && keepExpandedPaths.length > 0) {
      if (!searchActive) {
        const toKeep = new Set(keepExpandedPaths.filter(Boolean));
        const baseExpanded = readFolderExpandedState(window.localStorage);
        const nextExpanded = dragRowRef.current?.kind === "folder" ? baseExpanded : { ...baseExpanded, ...expandedRef.current };
        let changed = false;
        for (const p of toKeep) {
          if (!nextExpanded[p]) { nextExpanded[p] = true; changed = true; }
        }
        if (changed) {
          setItem("folderExpanded", JSON.stringify(nextExpanded));
        }
      }
      setTempExpanded({});
    } else {
      setTempExpanded({});
    }
  }, [setItem, searchActive]);

  const dragPointerRef = useRef<{ x: number; y: number } | null>(null);
  const dragSourceRef = useRef<import("@dnd-kit/dom").Draggable | null>(null);
  const folderAnchorRef = useRef<{ id: string; bounds: DOMRect } | null>(null);
  const dragRowRef = useRef<FlatRow | null>(null);
  const cancelMissingDragRef = useRef<(() => void) | null>(null);
  const dropPlacementRef = useRef<string | null>(null);
  const dropOverlayRectRef = useRef<{ x: number; y: number; width: number; height: number } | null>(null);
  const dropAnimationRef = useRef<Promise<void> | null>(null);
  const stopWaitingForDropRowRef = useRef<(() => void) | null>(null);
  const captureFrameRef = useRef<number | null>(null);
  const animateDrop = useCallback(({ element, feedbackElement }: { element: Element; feedbackElement: Element }) => {
    if (dropAnimationRef.current) return dropAnimationRef.current;
    const run = async () => {
      try {
        const list = listRef.current;
        const source = dragRowRef.current;
        if (!list?.isConnected || !source) {
          if (feedbackElement instanceof HTMLElement && feedbackElement.matches(":popover-open")) {
            feedbackElement.hidePopover();
          }
          return;
        }
        const findRow = () => [...list.querySelectorAll<HTMLElement>("[data-explorer-row-kind]")]
          .find(row => source.kind === "folder"
            ? row.dataset.explorerRowId === source.id
            : row.dataset.explorerPath === (dropPlacementRef.current ?? source.path));
        let target = findRow();
        // Allow a cross-folder projection to render without holding the drag open
        // indefinitely if the destination disappears or cannot be rendered.
        if (!target && !noAnim && source.kind === "file" && dropPlacementRef.current !== source.path) {
          target = await new Promise<HTMLElement | undefined>(resolve => {
            const finish = (row?: HTMLElement) => {
              observer.disconnect();
              clearTimeout(timeout);
              stopWaitingForDropRowRef.current = null;
              resolve(row);
            };
            const observer = new MutationObserver(() => {
              const row = findRow();
              if (row) finish(row);
            });
            // Give the optimistic destination one frame to render. If it is
            // still absent, start the drop animation from the source row now;
            // waiting hundreds of milliseconds leaves the overlay frozen.
            const timeout = setTimeout(() => finish(findRow()), 16);
            stopWaitingForDropRowRef.current = () => finish();
            observer.observe(list, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-explorer-path"] });
          });
        }
        if (!list.isConnected || !feedbackElement.isConnected) {
          if (feedbackElement instanceof HTMLElement && feedbackElement.matches(":popover-open")) {
            feedbackElement.hidePopover();
          }
          return;
        }
        const finalElement = target ?? (element.isConnected ? element : null);
        if (!finalElement) {
          if (feedbackElement instanceof HTMLElement && feedbackElement.matches(":popover-open")) {
            feedbackElement.hidePopover();
          }
          return;
        }
        const current = feedbackElement.getBoundingClientRect();
        const release = dropOverlayRectRef.current ?? current;
        const measureFinal = () => {
          const rect = finalElement.getBoundingClientRect();
          const transform = getComputedStyle(finalElement).transform;
          if (transform !== "none") {
            // Motion may still be translating the row into its final layout slot.
            const matrix = new DOMMatrixReadOnly(transform);
            rect.x -= matrix.m41;
            rect.y -= matrix.m42;
          }
          return rect;
        };
        // dnd-kit can restore its inline translate before invoking dropAnimation.
        const translate = getComputedStyle(feedbackElement).translate;
        const [translateX, translateY] = translate === "none" ? [0, 0] : translate.split(/\s+/).map(Number.parseFloat);
        const baseX = current.x - (translateX || 0);
        const baseY = current.y - (translateY || 0);
        if (feedbackElement instanceof HTMLElement && feedbackElement.hasAttribute("popover") && !feedbackElement.matches(":popover-open")) {
          feedbackElement.showPopover();
        }
        feedbackElement.setAttribute("data-dnd-dropping", "");
        let frame = 0;
        try {
          if (!noAnim && feedbackElement instanceof HTMLElement) {
            await new Promise<void>(resolve => {
              const duration = 200;
              const start = performance.now();
              const step = (now: number) => {
                if (!list.isConnected || !feedbackElement.isConnected || !finalElement.isConnected) {
                  resolve();
                  return;
                }
                const t = Math.min(1, (now - start) / duration);
                const p = easeDrop(t);
                const final = measureFinal();
                const x = release.x + (final.x - release.x) * p;
                const y = release.y + (final.y - release.y) * p;
                const width = release.width + (final.width - release.width) * p;
                const height = release.height + (final.height - release.height) * p;
                feedbackElement.style.translate = `${x - baseX}px ${y - baseY}px 0`;
                feedbackElement.style.minWidth = `${width}px`;
                feedbackElement.style.maxWidth = `${width}px`;
                feedbackElement.style.minHeight = `${height}px`;
                feedbackElement.style.maxHeight = `${height}px`;
                const settled = getComputedStyle(finalElement).transform === "none"
                  && feedbackElement.getAnimations({ subtree: true }).every(a => a.playState !== "running");
                if (t >= 1 && (settled || now - start >= 350)) frame = requestAnimationFrame(() => resolve());
                else frame = requestAnimationFrame(step);
              };
              step(start);
            });
          }
        } finally {
          if (frame) cancelAnimationFrame(frame);
          flushSync(() => setDroppingRowId(null));
          if (feedbackElement instanceof HTMLElement) {
            feedbackElement.style.translate = "";
            feedbackElement.style.minWidth = "";
            feedbackElement.style.maxWidth = "";
            feedbackElement.style.minHeight = "";
            feedbackElement.style.maxHeight = "";
          }
          feedbackElement.removeAttribute("data-dnd-dropping");
          if (feedbackElement instanceof HTMLElement && feedbackElement.matches(":popover-open")) {
            feedbackElement.hidePopover();
          }
        }
      } finally {
        setDroppingRowId(null);
        dropAnimationRef.current = null;
        dragRowRef.current = null;
      }
    };
    dropAnimationRef.current = run();
    return dropAnimationRef.current;
  }, [noAnim]);
  useEffect(() => () => {
    if (captureFrameRef.current !== null) cancelAnimationFrame(captureFrameRef.current);
    stopWaitingForDropRowRef.current?.();
    const overlay = document.querySelector<HTMLElement>("[data-dnd-overlay]");
    if (overlay?.matches(":popover-open")) {
      overlay.hidePopover();
    }
    dragRowRef.current = null;
    dropAnimationRef.current = null;
  }, []);
  useEffect(() => {
    const source = dragRowRef.current;
    if (!source || source.isRoot) return;
    if (!(source.kind === "file" ? files : folders).includes(source.path)) {
      cancelMissingDragRef.current?.();
    }
  }, [files, folders]);
  const folderTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverFolderRef = useRef<string | null>(null);
  const clickBlockUntilRef = useRef(0);
  const dropScrollCleanupRef = useRef<(() => void) | null>(null);
  const stopDropScrollLock = useCallback(() => {
    dropScrollCleanupRef.current?.();
    dropScrollCleanupRef.current = null;
  }, []);
  useEffect(() => stopDropScrollLock, [stopDropScrollLock]);
  // AutoScroller can leave a scheduled frame after disable(); preserve the release position until dnd-kit finishes placement.
  const lockDropScroll = useCallback((source: { status: string } | null) => {
    stopDropScrollLock();
    const container = listRef.current?.closest<HTMLElement>("#lyra-list-scroll-container, [data-explorer-scroll]");
    if (!container || !source) return;
    const position = container.scrollTop;
    let frame = 0;
    const restore = () => {
      const validPosition = Math.min(position, Math.max(0, container.scrollHeight - container.clientHeight));
      if (container.scrollTop !== validPosition) {
        container.scrollTo({ top: validPosition, behavior: "instant" });
      }
    };
    const watch = () => {
      restore();
      if (source.status === "idle") stopDropScrollLock();
      else frame = requestAnimationFrame(watch);
    };
    container.addEventListener("scroll", restore, { passive: true });
    frame = requestAnimationFrame(watch);
    dropScrollCleanupRef.current = () => {
      cancelAnimationFrame(frame);
      container.removeEventListener("scroll", restore);
    };
  }, [stopDropScrollLock]);
  const clearFolderTimer = useCallback(() => {
    if (folderTimerRef.current) clearTimeout(folderTimerRef.current);
    folderTimerRef.current = null;
  }, []);
  useEffect(() => clearFolderTimer, [clearFolderTimer]);

  const expansionBottomRef = useRef(new Map<string, number>());
  /** El puntero sigue dentro de la fila de la carpeta o de su contenido (incluida su expansión en curso). */
  const pointerInFolderScope = useCallback((key: string, activeGroupContainer?: string): boolean => {
    const pointer = dragPointerRef.current;
    const list = listRef.current;
    if (!pointer || !list || key === ROOT_FOLDER_ID) return false;
    const sourceId = dragRowRef.current?.id;
    const sourceInKey = activeGroupContainer !== undefined
      && (activeGroupContainer === key || activeGroupContainer.startsWith(`${key}/`));
    let headingTop: number | undefined;
    let contentBottom: number | undefined;
    for (const node of Array.from(list.children)) {
      if (!(node instanceof HTMLElement)) continue;
      const path = node.dataset.explorerPath;
      if (path === undefined) continue;
      const rect = node.getBoundingClientRect();
      if (node.dataset.explorerRowKind === "folder" && path === key) { headingTop = rect.top; contentBottom = rect.bottom; }
      else if (path.startsWith(`${key}/`) || (sourceInKey && node.dataset.explorerRowId === sourceId)) {
        contentBottom = Math.max(contentBottom ?? rect.bottom, rect.bottom);
      }
    }
    if (headingTop === undefined || contentBottom === undefined) return false;
    const inScope = isPointerInExpansionScope({
      pointerY: pointer.y, headingTop, contentBottom, previousContentBottom: expansionBottomRef.current.get(key),
    });
    expansionBottomRef.current.set(key, contentBottom);
    return inScope;
  }, []);

  const updateDragExpansion = useCallback((row: HTMLElement | null, targetId?: string) => {
    const source = dragRowRef.current;
    const sourceKey = source?.kind === "folder" ? (source.isRoot ? ROOT_FOLDER_ID : source.path) : null;
    if (!row) {
      const listRect = listRef.current?.getBoundingClientRect();
      const pointer = dragPointerRef.current;
      const isOutsideList = pointer && listRect
        ? (pointer.x < listRect.left || pointer.x > listRect.right || pointer.y < listRect.top || pointer.y > listRect.bottom)
        : false;
      if (!isOutsideList) return;
    }
    const rawPath = row?.dataset.explorerPath;
    const kind = row?.dataset.explorerRowKind;
    const isDraggedRow = Boolean(source && row?.dataset.explorerRowId === source.id);
    const activeGroupContainer = isDraggedRow && isSortable(dragSourceRef.current)
      ? fileGroupContainer(dragSourceRef.current.group)
      : undefined;
    const path = isDraggedRow && activeGroupContainer !== undefined ? activeGroupContainer : rawPath;
    const virtual = flatRowsRef.current.find(candidate => candidate.isRoot);
    const inVirtualFolder = path === "" || (kind === "file" && path !== undefined && getFileDirectory(path) === "")
      || (path !== undefined && isUnderVirtualFolder(orderRef.current, path));
    // The heading and its visible descendants are one hover area. Keep the dragged folder itself collapsed.
    if (path !== undefined) {
      setTempExpanded(current => {
        const leaving = Object.keys(current).filter(key => key !== sourceKey && (key === ROOT_FOLDER_ID
          ? !inVirtualFolder : path !== key && !path?.startsWith(`${key}/`)
            && !(inVirtualFolder && (virtual?.parent === key || virtual?.parent.startsWith(`${key}/`)))));
        const outside = leaving.filter(key => !pointerInFolderScope(key, activeGroupContainer));
        if (!outside.length) return current;
        const next = { ...current };
        for (const key of outside) { delete next[key]; expansionBottomRef.current.delete(key); }
        return next;
      });
    }
    // La carpeta bajo el puntero es el destino de expansión en cualquier zona de su fila (no solo
    // el centro), así que la expansión no depende de un punto exacto.
    const hoveredFolder = row?.dataset.explorerRowKind === "folder" && row.dataset.open === "1"
      ? row.dataset.explorerRowId ?? null : null;
    const id = hoveredFolder ?? (typeof targetId === "string" && targetId.startsWith("drop-folder:")
      ? targetId.slice("drop-folder:".length) : null);
    if (id !== hoverFolderRef.current) {
      clearFolderTimer();
      hoverFolderRef.current = id;
    }
    if (!id) return;
    const folder = flatRowsRef.current.find(candidate => candidate.id === id && candidate.kind === "folder");
    if (!folder) return;
    const key = folder.isRoot ? ROOT_FOLDER_ID : folder.path;
    if (sourceKey && (key === sourceKey || (sourceKey !== ROOT_FOLDER_ID && key.startsWith(`${sourceKey}/`)))) return;
    if (effectiveExpandedRef.current[key] ?? true) return;
    // El mismo destino conserva su temporizador entre eventos; uno nuevo solo si no hay ninguno.
    if (folderTimerRef.current) return;
    folderTimerRef.current = setTimeout(() => {
      if (draggedFolderKeyRef.current === key) return;
      setTempExpanded(prev => ({ ...prev, [key]: true }));
      folderTimerRef.current = null;
    }, 500);
  }, [clearFolderTimer, pointerInFolderScope]);

  function folderCenterTarget(hit: HTMLElement | null, y: number): string | undefined {
    if (hit?.dataset.explorerRowKind === "folder" && hit.dataset.open === "1" && hit.dataset.explorerRowId
      && folderDropZone(hit.getBoundingClientRect(), y) === "inside") {
      return folderDropId(hit.dataset.explorerRowId);
    }
  }

  function updateFolderPointer(x: number, y: number, scrolled = false) {
    const source = dragRowRef.current;
    const previous = dragPointerRef.current;
    if (source?.kind !== "folder" || (!scrolled && previous?.x === x && previous.y === y)) return;
    dragPointerRef.current = { x, y };
    const list = listRef.current;
    const pointerRow = explorerRowAt(list, x, y);
    const hoveredFolderId = hoverFolderRef.current;
    if (!scrolled && pointerRow && hoveredFolderId) {
      const pointerZone = folderDropZone(pointerRow.getBoundingClientRect(), y);
      const heading = pointerZone === "after" ? pointerRow
        : pointerZone === "before" ? pointerRow.previousElementSibling : null;
      if (heading instanceof HTMLElement && heading.dataset.explorerRowId === hoveredFolderId) {
        const hovered = flatRowsRef.current.find(row => row.id === hoveredFolderId);
        const nextHeading = heading.nextElementSibling;
        const nextFolder = nextHeading instanceof HTMLElement
          ? flatRowsRef.current.find(row => row.id === nextHeading.dataset.explorerRowId) : undefined;
        if (hovered && nextFolder?.kind === "folder" && nextFolder.open && nextFolder.id !== source.id) {
          const hoveredKey = hovered.isRoot ? ROOT_FOLDER_ID : hovered.path;
          // Keep the center selection across adjacent headings when descending
          // into a temporarily opened subtree. Reordering here shifts the target.
          if ((nextFolder.parent === hoveredKey && tempExpanded[hoveredKey])
            || (nextFolder.parent === hovered.parent && tempExpanded[hovered.parent])) return;
        }
      }
    }
    let hit = pointerRow;
    // The seam immediately above a heading belongs to that heading's insertion slot,
    // even when the pixel under the pointer is still part of the preceding row.
    const next = explorerRowAt(list, x, y + FOLDER_SLOT_MARGIN);
    const nextTop = next?.dataset.explorerRowKind === "folder" ? next.getBoundingClientRect().top : undefined;
    if (nextTop !== undefined && nextTop > y && nextTop <= y + FOLDER_SLOT_MARGIN) hit = next;
    const previousAnchor = folderAnchorRef.current;
    const previousPlacement = folderPlacementRef.current;
    let originalHit = baseRowsRef.current.find(row => row.id === hit?.dataset.explorerRowId);
    let preserveInside = false;
    if (previousPlacement?.zone === "inside" && previousAnchor && originalHit && originalHit.kind !== "folder") {
      const previousFolder = baseRowsRef.current.find(row => row.id === previousAnchor.id && row.kind === "folder");
      const previousPath = previousFolder?.isRoot ? "" : previousFolder?.path;
      const withinDestination = previousFolder?.isRoot
        ? originalHit.isRoot || (originalHit.path !== "" && isUnderVirtualFolder(orderRef.current, originalHit.path))
        : Boolean(previousPath && (originalHit.path === previousPath || originalHit.path.startsWith(`${previousPath}/`)));
      if (previousFolder && withinDestination) {
        hit = [...(list?.children ?? [])].find(node => (node as HTMLElement).dataset.explorerRowId === previousAnchor.id) as HTMLElement ?? null;
        originalHit = previousFolder;
        preserveInside = true;
      }
    }
    if (previousPlacement?.zone === "inside" && previousAnchor && originalHit?.kind === "file") {
      const previousFolder = baseRowsRef.current.find(row => row.id === previousAnchor.id && row.kind === "folder");
      const previousFolderPath = previousFolder?.isRoot ? "" : previousFolder?.path;
      if (previousFolderPath !== undefined && getFileDirectory(originalHit.path) === previousFolderPath) {
        const heading = [...(list?.children ?? [])].find(node =>
          (node as HTMLElement).dataset.explorerRowId === previousAnchor.id) as HTMLElement | undefined;
        if (heading) {
          hit = heading;
          originalHit = previousFolder;
          preserveInside = true;
        }
      }
    }
    const inVirtualFolder = originalHit?.isRoot || (originalHit?.kind === "file" && getFileDirectory(originalHit.path) === "");
    const originalLocation = inVirtualFolder ? baseRowsRef.current.find(row => row.isRoot)?.parent : originalHit?.path;
    // An edge preview can put the dragged subtree under the pointer. Match by
    // the original row identity so the projected path cannot become a target.
    const pointerOverSourceSubtree = source.isRoot ? inVirtualFolder
      : originalLocation === source.path || originalLocation?.startsWith(`${source.path}/`);
    const pointerWithinPreviousAnchor = previousAnchor && x >= previousAnchor.bounds.left && x <= previousAnchor.bounds.right
      && y >= previousAnchor.bounds.top - FOLDER_SLOT_MARGIN && y <= previousAnchor.bounds.bottom;
    if (!scrolled && hit && originalHit && previousAnchor && previousPlacement && pointerOverSourceSubtree
      && (previousPlacement.zone === "inside" || pointerWithinPreviousAnchor)) {
      hit = [...(list?.children ?? [])].find(node => (node as HTMLElement).dataset.explorerRowId === previousAnchor.id) as HTMLElement ?? null;
      preserveInside ||= previousPlacement.zone === "inside";
    }
    const anchor = baseRowsRef.current.find(row => row.id === hit?.dataset.explorerRowId);
    const liveBounds = hit?.getBoundingClientRect();
    // Keep edge insertion stable when a row translates, but remeasure a
    // subfolder whose height was still growing as its parent opened.
    const bounds = !scrolled && previousAnchor && previousAnchor.id === anchor?.id && liveBounds
      && Math.abs(previousAnchor.bounds.height - liveBounds.height) < 1
      && y >= previousAnchor.bounds.top - FOLDER_SLOT_MARGIN && y <= previousAnchor.bounds.bottom
      ? previousAnchor.bounds : liveBounds;
    const zone = preserveInside ? "inside" : folderDropZone(bounds, y);
    // The visible folder heading is a valid inside target even if its stored
    // expansion was false when this render began; hover expansion is temporary.
    const placementAnchor = anchor && zone === "inside" ? { ...anchor, open: true } : anchor;
    const placement = placementAnchor ? placeFolder(baseRowsRef.current, source, placementAnchor, zone) : null;
    folderAnchorRef.current = placement && bounds ? { id: placement.anchorId, bounds } : null;
    // A direct drop can be occupied while a subfolder is still a valid destination.
    const anchorPath = anchor?.isRoot ? anchor.parent : anchor?.path;
    const canExplore = anchor?.kind === "folder" && anchor.id !== source.id
      && (source.isRoot || (anchorPath !== source.path && !anchorPath?.startsWith(`${source.path}/`)));
    const centerTarget = zone === "inside" && canExplore ? folderDropId(anchor.id) : undefined;
    updateDragExpansion(hit, centerTarget);
    if (placement?.anchorId === previousPlacement?.anchorId && placement?.zone === previousPlacement?.zone) return;
    folderPlacementRef.current = placement;
    setFolderHover(placement);
    // Holding the center opens the target in place. Any preceding edge
    // preview stays put until another slot is selected or the drop completes.
    if (placement?.zone !== "inside") setFolderEdgePreview(placement);
  }

  function finishFolderDrag(row: FlatRow, cancelled: boolean, nativeEvent?: Event) {
    if (!cancelled && nativeEvent instanceof MouseEvent) updateFolderPointer(nativeEvent.clientX, nativeEvent.clientY);
    // The pointer has been released. The dragged folder may now regain its
    // previously stored expansion state as the drop is committed.
    draggedFolderKeyRef.current = null;
    const selected = folderPlacementRef.current;
    const anchor = baseRowsRef.current.find(candidate => candidate.id === selected?.anchorId);
    // The live flattened rows omit the source's descendants while it is
    // intentionally collapsed. Keep the drag-start identity for drop checks.
    const source = row;
    const listing = fileStore.getState();
    const placementAnchor = selected?.zone === "inside" && anchor ? { ...anchor, open: true } : anchor;
    const candidate = !cancelled && selected && placementAnchor
      ? placeFolder(baseRowsRef.current, source, placementAnchor, selected.zone) : null;
    const placement = candidate
      && !isPathInArchivedFolder(candidate.oldPath, listing.archivedFolders)
      && !isPathInArchivedFolder(candidate.newPath, listing.archivedFolders)
      && !isPathInArchivedFolder(candidate.parent, listing.archivedFolders)
      && (candidate.oldPath === candidate.newPath
        || (!listing.folders.includes(candidate.newPath) && !listing.files.includes(candidate.newPath)))
      ? candidate : null;
    folderPlacementRef.current = null;
    dragPointerRef.current = null;
    folderAnchorRef.current = null;
    clearFolderTimer();
    hoverFolderRef.current = null;
    dropPlacementRef.current = placement?.newPath ?? row.path;
    const overlay = document.querySelector<HTMLElement>("[data-dnd-overlay]");
    const expandedPaths = placement?.parent ? destinationExpansion(placement.parent) : [];
    const result = flushSync(() => {
      setFolderHover(null);
      setFolderEdgePreview(null);
      setTempExpanded(placement && expandedPaths.length > 0
        ? Object.fromEntries(expandedPaths.map(path => [path, true]))
        : {});
      if (overlay) setDroppingRowId(row.id);
      if (placement) return commitFolderPlacement(row, placement);
      return Promise.resolve(null);
    });
    const targetElement = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-explorer-row-id]") ?? [])]
      .find(node => node.dataset.explorerRowId === row.id);
    if (overlay && targetElement) {
      animateDrop({ element: targetElement, feedbackElement: overlay });
    } else if (overlay) {
      setDroppingRowId(null);
    }
    const dropAnim = dropAnimationRef.current ?? Promise.resolve();
    void result.then(keep => handleDragEndCleanup(keep, cancelled)).catch(error => {
      notification("error", error instanceof Error ? error.message : String(error));
      handleDragEndCleanup(null, true);
    }).finally(() => {
      // Keep layout transitions through rollback, drop animation, and handoff to the confirmed listing.
      void dropAnim.finally(() => {
        requestAnimationFrame(() => setFolderDrag(false));
      });
    });
  }

  // --- render helpers ---
  const stagger = useMemo(() => {
    const indices = new Map<string, { index: number; total: number }>();
    const groups = new Map<string, string[]>();
    for (const row of flatRows) {
      if (row.isRoot) continue;
      const key = row.kind === "folder"
        ? `f:${getFileDirectory(row.path) || "$top"}`
        : `n:${getFileDirectory(row.path)}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(row.id);
    }
    for (const ids of groups.values()) {
      const total = ids.length;
      ids.forEach((id, i) => indices.set(id, { index: i, total }));
    }
    return indices;
  }, [flatRows]);

  function rowInnerTransition(row: FlatRow) {
    const info = stagger.get(row.id);
    const delay = noAnim || !info || info.total <= 1 ? 0 : (info.index / (info.total - 1)) * STAGGER_SPREAD;
    if (noAnim) return { duration: 0 };
    return {
      duration: ITEM_DURATION,
      delay,
      ease: EASING,
      opacity: { duration: FOLD_DURATION, ease: EASING },
      visibility: { duration: 0, delay: row.open ? 0 : FOLD_DURATION },
    };
  }
  const heightTransition = noAnim ? { duration: 0 } : { duration: FOLD_DURATION, ease: EASING };

  const baseRowById = new Map(baseRows.map(row => [row.id, row]));
  const showingSourceListing = activePlacement && folders.includes(activePlacement.oldPath);
  const renderPath = (path: string) => showingSourceListing && activePlacement
    ? remapPath(path, activePlacement.newPath, activePlacement.oldPath) : path;

  function renderFolderHeading(row: FlatRow): ReactNode {
    const displayPath = renderPath(row.path);
    const isRoot = row.isRoot;
    const depth = row.depth;
    const selfKey = isRoot ? ROOT_FOLDER_ID : row.path;
    const selfOpen = effectiveForRender[selfKey] ?? (expanded[isRoot ? ROOT_FOLDER_ID : displayPath] ?? true);
    const textColor = resolveFolderColor(folderTextColors[displayPath] ?? folderTextColors[row.path], isDay);
    const iconColor = resolveFolderColor(folderIconColors[displayPath] ?? folderIconColors[row.path], isDay);
    const iconKey = folderIcons[displayPath] ?? folderIcons[row.path];
    const RowFolderIcon = resolveFolderIcon(iconKey);
    const folderLabel = displayPath === row.path
      ? displayFolderName(row.path)
      : getVisibleSegment(displayPath, "folder") ?? displayFolderName(row.path);
    const exiting = isListPathExiting(displayPath, exitingPaths);
    return (
      <div className={`flex items-center ${listExitTransition} ${exiting ? listExitCollapsed : listExitVisible}`}>
        <button type="button" data-folder-drag-handle="" onClick={() => toggle(displayPath)} aria-expanded={selfOpen} disabled={exiting}
          className="flex min-w-0 flex-1 items-center gap-2 py-3 text-left text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:rounded-md"
          style={{ paddingLeft: depth * 20, transition: (folderDrag || droppingRowId !== null) && !noAnim ? "padding-left 190ms cubic-bezier(0.2, 0.8, 0.2, 1)" : undefined }}>
          <motion.span initial={false} animate={{ rotate: selfOpen ? 90 : 0 }} transition={heightTransition}
            style={iconColor ? { color: iconColor } : undefined} className="flex items-center">
            <ChevronRight size={16} />
          </motion.span>
          <RowFolderIcon size={17} style={iconColor ? { color: iconColor } : undefined} />
          <span data-explorer-name className="truncate" style={textColor ? { color: textColor } : undefined}>{folderLabel}</span>
        </button>
        {(() => {
          const inArchivedView = archivedPaths.length > 0 || !showRoot;
          if (!inArchivedView) {
            return <FolderMenu path={displayPath} archived={false} structural={false} folderArchiveKind="active" />;
          }
          const kind = classifyArchivedViewFolder(row.path, archivedPaths);
          return <FolderMenu path={displayPath} archived={kind !== "structural"} structural={kind === "structural"} folderArchiveKind={kind} />;
        })()}
      </div>
    );
  }

  function renderRowInner(row: FlatRow): ReactNode {
    const open = row.open;
    const transition = rowInnerTransition(row);
    if (row.kind === "folder") {
      return (
        <motion.div initial={false} animate={{ height: open ? "auto" : 0 }} transition={heightTransition} style={{ overflow: "hidden" }} className="motion-reduce:transition-none">
          <motion.div initial={false} aria-hidden={!open}
            animate={open ? { y: 0, opacity: 1, visibility: "visible" } : { y: CLOSED_Y, opacity: 0, visibility: "hidden" }}
            transition={transition} style={{ pointerEvents: open ? "auto" : "none" }} className="motion-reduce:transition-none">
            {renderFolderHeading(row)}
          </motion.div>
        </motion.div>
      );
    }
    return (
      <motion.div initial={false} animate={{ height: open ? "auto" : 0 }} transition={heightTransition} style={{ overflow: "hidden" }} className="motion-reduce:transition-none">
        <motion.div initial={false} aria-hidden={!open}
          animate={open ? { y: 0, opacity: 1, visibility: "visible" } : { y: CLOSED_Y, opacity: 0, visibility: "hidden" }}
          transition={transition} style={{ pointerEvents: open ? "auto" : "none" }} className="motion-reduce:transition-none">
          {renderFile(renderPath(row.path), row.depth)}
        </motion.div>
      </motion.div>
    );
  }

  if (!dndEnabled || searchActive) {
    return (
      <div ref={listRef} className={`flex flex-col w-[680px] max-w-full${showRoot ? " pb-20" : ""}`} role="list">
        {flatRows.map(row => (
          <div key={row.id} role="listitem" data-explorer-row-id={row.id} data-explorer-row-kind={row.kind} data-explorer-path={row.path} data-open={row.open ? "1" : "0"}
            className={row.kind === "folder" ? `transition-colors duration-200 motion-reduce:transition-none ${explorerRowHoverClass(isDay)}` : undefined}>
            {renderRowInner(row)}
          </div>
        ))}
      </div>
    );
  }

  const fileIndices = new Map<string, number>();
  const fileGroupCounts = new Map<string, number>();
  const folderIndices = new Map<string, number>();
  const folderGroupCounts = new Map<string, number>();
  for (const row of (folderDrag ? baseRows : flatRows)) {
    if (row.kind === "file") {
      const group = fileContainerKeyForPath(row.path);
      const index = fileGroupCounts.get(group) ?? 0;
      fileIndices.set(row.id, index);
      fileGroupCounts.set(group, index + 1);
    } else {
      const group = folderOrderKey(row.parent);
      const index = folderGroupCounts.get(group) ?? 0;
      folderIndices.set(row.id, index);
      folderGroupCounts.set(group, index + 1);
    }
  }

  return (
    <DragDropProvider
      // Tauri assigns a per-document CSP nonce to the bundled bootstrap style.
      plugins={defaults => {
        const nonce = document.querySelector<HTMLStyleElement>("#lyra-bootstrap-style")?.nonce;
        return nonce ? [...defaults, StyleInjector.configure({ nonce })] : defaults;
      }}
      sensors={defaults => [...defaults.filter(sensor => sensor !== PointerSensor), PointerSensor.configure({
        activationConstraints: [
          new PointerActivationConstraints.Distance({ value: 8 }),
          new PointerActivationConstraints.Delay({ value: 150, tolerance: 12 }),
        ],
        preventActivation: event => blocksDragActivation(event.target),
      })]}
      onBeforeDragStart={event => {
        if (pendingOptimisticMoveRef.current?.kind === "folder") event.preventDefault();
      }}
      onDragStart={(event, manager) => {
        cancelMissingDragRef.current = () => manager.actions.stop({ canceled: true });
        stopDropScrollLock();
        dropPlacementRef.current = null;
        dropOverlayRectRef.current = null;
        dropAnimationRef.current = null;
        setDroppingRowId(null);
        if (captureFrameRef.current !== null) cancelAnimationFrame(captureFrameRef.current);
        const scroll = listRef.current?.closest<HTMLElement>("#lyra-list-scroll-container, [data-explorer-scroll]");
        let scrollTop = scroll?.scrollTop;
        const captureDragRect = () => {
          const overlay = document.querySelector<HTMLElement>("[data-dnd-overlay]");
          const rect = overlay?.getBoundingClientRect();
          if (rect?.width && getComputedStyle(overlay!).translate !== "none") {
            dropOverlayRectRef.current = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
          }
          if (scroll?.scrollTop !== scrollTop) {
            scrollTop = scroll?.scrollTop;
            const pointer = dragPointerRef.current;
            if (pointer && dragRowRef.current?.kind === "folder") {
              updateFolderPointer(pointer.x, pointer.y, true);
            } else if (pointer && dragRowRef.current?.kind === "file") {
              const row = explorerRowAt(listRef.current, pointer.x, pointer.y);
              updateDragExpansion(row, folderCenterTarget(row, pointer.y));
            }
          }
          captureFrameRef.current = requestAnimationFrame(captureDragRect);
        };
        captureFrameRef.current = requestAnimationFrame(captureDragRect);
        manager.registry.plugins.get(AutoScroller)?.enable();
        const sourceRowId = rowIdFromDndId(event.operation.source?.id);
        const row = flatRowsRef.current.find(candidate => candidate.id === sourceRowId);
        dragRowRef.current = row ?? null;
        dragSourceRef.current = event.operation.source ?? null;
        dragPointerRef.current = null;
        if (row?.kind === "folder") {
          folderAnchorRef.current = null;
          clearFolderTimer();
          hoverFolderRef.current = null;
          setFolderDrag(true);
          const key = row.isRoot ? ROOT_FOLDER_ID : row.path;
          draggedFolderKeyRef.current = key;
          setTempExpanded({ [key]: false });
        }
        if (row?.kind === "file") {
          fileFolderRectsRef.current = new Map([...document.querySelectorAll<HTMLElement>("[data-explorer-row-kind='folder']")]
            .map((element): [string, DOMRect] => [element.dataset.explorerRowId ?? "", element.getBoundingClientRect()])
            .filter(([id]) => id !== ""));
        }
        // Keep the established same-container reordering behavior while the
        // visible sort menu continues to omit the internal Manual mode.
        if (row?.kind === "file" && searchStore.getState().sortOption !== "manual") {
          searchStore.getState().setSortOption("manual");
        }
      }}
      onDragMove={event => {
        const pointer = event.nativeEvent instanceof MouseEvent
          ? { x: event.nativeEvent.clientX, y: event.nativeEvent.clientY }
          : event.to ?? event.operation.position.current;
        if (dragRowRef.current?.kind === "folder") {
          updateFolderPointer(pointer.x, pointer.y);
        } else if (dragRowRef.current?.kind === "file") {
          dragPointerRef.current = pointer;
          const row = explorerRowAt(listRef.current, pointer.x, pointer.y);
          updateDragExpansion(row, folderCenterTarget(row, pointer.y));
        }
      }}
      onDragOver={event => {
        if (dragRowRef.current?.kind === "folder") {
          // The sortable plugin moves a single DOM sibling, which would split a folder from its children.
          event.preventDefault();
          return;
        }
        const row = dragRowRef.current;
        if (!row) return;
        const { x, y } = event.operation.position.current;
        const pointerRow = explorerRowAt(listRef.current, x, y);
        const folderTarget = pointerRow?.dataset.explorerRowKind === "folder" && pointerRow.dataset.open === "1" && pointerRow.dataset.explorerRowId
          ? folderDropId(pointerRow.dataset.explorerRowId)
          : undefined;
        const collisionId = event.operation.target?.id;
        // A folder can overlap the drag shape while the pointer is still on
        // the source note. That collision cannot reorder the note at pickup.
        const folderTouchesSource = pointerRow?.dataset.explorerRowId === row.id
          && typeof collisionId === "string" && collisionId.startsWith("drop-folder:");
        const folderEdgeCollision = !folderTarget && typeof collisionId === "string" && collisionId.startsWith("drop-folder:");
        // Los archivos no se reubican junto a subcarpetas: sin reordenamiento sobre sus bordes.
        if (folderTarget || folderTouchesSource || folderEdgeCollision) event.preventDefault();
        const targetId = folderTarget ?? collisionId;
        if (typeof targetId === "string" && targetId.startsWith("drop-folder:")) {
          const folder = flatRowsRef.current.find(candidate => folderDropId(candidate.id) === targetId);
          if (folder?.kind === "folder" && folder.open) {
            const base = getFileBaseName(row.path);
            dropPlacementRef.current = folder.path ? `${folder.path}/${base}` : base;
          }
        } else if (isSortable(event.operation.source)) {
          const group = fileGroupContainer(event.operation.source.group);
          if (group !== undefined) dropPlacementRef.current = group ? `${group}/${getFileBaseName(row.path)}` : getFileBaseName(row.path);
        }
      }}
      onDragEnd={(event, manager) => {
        cancelMissingDragRef.current = null;
        if (captureFrameRef.current !== null) cancelAnimationFrame(captureFrameRef.current);
        captureFrameRef.current = null;
        const overlay = document.querySelector<HTMLElement>("[data-dnd-overlay]");
        const rect = overlay?.getBoundingClientRect();
        if (!dropOverlayRectRef.current && rect && rect.width > 0) {
          dropOverlayRectRef.current = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        }
        const source = event.operation.source;
        const sourceGroup = isSortable(source) ? source.group : undefined;
        const sourceIndex = isSortable(source) ? source.index : undefined;
        const initialGroup = isSortable(source) ? source.initialGroup : undefined;
        const initialIndex = isSortable(source) ? source.initialIndex : undefined;
        const targetId = event.operation.target?.id;
        const hasTarget = Boolean(event.operation.target);
        manager.registry.plugins.get(AutoScroller)?.disable();
        lockDropScroll(event.operation.source);
        clearFolderTimer(); hoverFolderRef.current = null;
        dragSourceRef.current = null;
        clickBlockUntilRef.current = Date.now() + 350;
        const row = dragRowRef.current;
        if (row?.kind === "folder") {
          finishFolderDrag(row, event.canceled, event.nativeEvent);
          return;
        }
        if (event.canceled || !row || !filesPropRef.current.includes(row.path)
          || !isSortable(source) || initialGroup !== fileGroupKey(getFileDirectory(row.path))) {
          dropPlacementRef.current = row?.path ?? null;
          handleDragEndCleanup(null, true);
          stopWaitingForDropRowRef.current?.();
          const overlay = document.querySelector<HTMLElement>("[data-dnd-overlay]");
          if (overlay?.matches(":popover-open")) {
            overlay.hidePopover();
          }
          dragRowRef.current = null;
          return;
        }
        let target: DropTarget = null;
        const pointer = event.nativeEvent instanceof MouseEvent
          ? { x: event.nativeEvent.clientX, y: event.nativeEvent.clientY }
          : event.operation.position.current;
        const pointerRow = explorerRowAt(listRef.current, pointer.x, pointer.y);
        const folderTarget = pointerRow?.dataset.explorerRowKind === "folder" && pointerRow.dataset.open === "1" && pointerRow.dataset.explorerRowId
          ? folderDropId(pointerRow.dataset.explorerRowId)
          : undefined;
        let resolvedTargetId = folderTarget ?? targetId;
        if (resolvedTargetId === source.id) {
          const collisions = manager.collisionObserver.collisions
            .map(collision => collision.id)
            .filter(id => id !== source.id);
          if (typeof collisions[0] === "string" && collisions[0].startsWith("drop-folder:")) {
            const pointerY = event.nativeEvent instanceof MouseEvent ? event.nativeEvent.clientY : undefined;
            const folderCollisions = collisions.filter(id => typeof id === "string" && id.startsWith("drop-folder:")) as string[];
            const underPointer = folderCollisions.filter(id => {
              const folder = flatRowsRef.current.find(candidate => folderDropId(candidate.id) === id);
              const rect = folder ? fileFolderRectsRef.current.get(folder.id) : undefined;
              return rect && typeof pointerY === "number" && pointerY >= rect.top && pointerY <= rect.bottom;
            });
            if (underPointer.length > 0) resolvedTargetId = underPointer.at(-1)!;
          }
        }
        const restoreDraggedNode = () => {
          // dnd-kit may have moved the DOM node between notes before the drop.
          // React's tree is unchanged, so restore the node and sortable positions here.
          if (sourceGroup !== initialGroup || sourceIndex !== initialIndex) {
            const list = listRef.current;
            const rows = flatRowsRef.current;
            const index = rows.findIndex(candidate => candidate.id === row.id);
            if (list && source.element?.parentElement === list && index >= 0) {
              const nextId = rows[index + 1]?.id;
              const next = Array.from(list.children).find(node => (node as HTMLElement).dataset.explorerRowId === nextId);
              list.insertBefore(source.element, next ?? null);
            }
            for (const draggable of manager.registry.draggables) {
              if (isSortable(draggable)) {
                draggable.sortable.group = draggable.initialGroup;
                draggable.sortable.index = draggable.initialIndex;
              }
            }
          }
        };
        if (typeof resolvedTargetId === "string" && resolvedTargetId.startsWith("drop-folder:")) {
          const folder = flatRowsRef.current.find(candidate => folderDropId(candidate.id) === resolvedTargetId);
          if (folder?.kind === "folder" && folder.open) target = { type: "file-into-folder", folderPath: folder.path };
        } else if (hasTarget && fileGroupContainer(sourceGroup) !== undefined && typeof sourceIndex === "number") {
          const sourceContainer = fileGroupContainer(sourceGroup)!;
          // A listing update can change the visible slot without updating the source's sortable index.
          const visiblePaths = sourceGroup !== initialGroup && listRef.current
            ? readVisibleFilePlacement(listRef.current, row.id, sourceContainer)
            : undefined;
          target = { type: "file-insert", containerKey: sourceContainer, index: sourceIndex, visiblePaths };
        }
        if (!target) {
          restoreDraggedNode();
          dropPlacementRef.current = row.path;
          handleDragEndCleanup(null, true);
          return;
        }
        if (target.type === "file-insert"
          && initialGroup === sourceGroup && initialIndex === sourceIndex) {
          dropPlacementRef.current = row.path;
          handleDragEndCleanup(null, false);
          return;
        }
        if (target.type === "file-insert" && !isValidFileDropScope({
          containerKey: target.containerKey,
          folders: fileStore.getState().folders,
          pointerInside: isPointerInside(listRef.current?.parentElement?.getBoundingClientRect(), pointer.x, pointer.y),
        })) {
          // Soltado fuera de toda carpeta válida: cancelar sin mover ni avisar.
          restoreDraggedNode();
          dropPlacementRef.current = row.path;
          handleDragEndCleanup(null, true);
          return;
        }
        const item: DragItem = { kind: row.kind, id: row.id, path: row.path, isRoot: row.isRoot };
        const baseName = getFileBaseName(row.path);
        const destinationPath = target.type === "file-into-folder"
          ? target.folderPath ? `${target.folderPath}/${baseName}` : baseName
          : target.containerKey ? `${target.containerKey}/${baseName}` : baseName;
        const listing = fileStore.getState();
        if (destinationPath !== row.path
          && (listing.files.includes(destinationPath) || listing.folders.includes(destinationPath))) {
          restoreDraggedNode();
          dropPlacementRef.current = row.path;
          notification("error", t("explorer.destinationAlreadyExists"));
          handleDragEndCleanup(null, true);
          return;
        }
        dropPlacementRef.current = destinationPath;
        const sourceElement = source.element ?? [...(listRef.current?.querySelectorAll<HTMLElement>("[data-explorer-row-kind]") ?? [])]
          .find(node => node.dataset.explorerPath === row.path);
        // Commit the cross-folder projection outside dnd-kit's React transition.
        // An urgent render could otherwise restore the old tree over the sorted DOM.
        const result = flushSync(() => {
          if (overlay && sourceElement) setDroppingRowId(row.id);
          return resolveDrop(item, target, "drop");
        });
        // dnd-kit invokes `dropAnimation` only after its React renderer commits,
        // which in a production bundle can leave the overlay parked at the drop
        // point. Start the same animation here, inside the dragend callback;
        // dnd-kit's later call reuses this in-flight promise through the guard.
        if (overlay && sourceElement) {
          animateDrop({ element: sourceElement, feedbackElement: overlay });
        } else if (overlay) {
          setDroppingRowId(null);
        }
        void result
          .then(keep => handleDragEndCleanup(keep, false))
          .catch(error => {
            notification("error", error instanceof Error ? error.message : String(error));
            handleDragEndCleanup(null, true);
          });
      }}
    >
      <div ref={listRef} onClickCapture={event => {
        if (Date.now() < clickBlockUntilRef.current) { event.preventDefault(); event.stopPropagation(); }
      }} className="flex flex-col w-[680px] max-w-full pb-20" role="list">
        {flatRows.map(row => row.kind === "folder" ? (
          <SortableFolderRow key={row.id} row={row}
            group={folderOrderKey((folderDrag ? baseRowById.get(row.id) : row)?.parent ?? row.parent)}
            folderLayout={folderDrag || droppingRowId !== null || optimisticMove?.kind === "folder"}
            dropZone={folderHover?.anchorId === row.id ? folderHover.zone : undefined}
            index={folderIndices.get(row.id) ?? 0}
            enabled={row.open} reducedMotion={noAnim} isDay={isDay}
            isDropping={droppingRowId === row.id}>
            {renderRowInner(row)}
          </SortableFolderRow>
        ) : (
          <SortableFileRow key={row.id} row={row}
            group={fileGroupKey(fileContainerKeyForPath((folderDrag ? baseRowById.get(row.id) : row)?.path ?? row.path))}
            folderLayout={folderDrag || droppingRowId !== null || optimisticMove?.kind === "folder"}
            index={fileIndices.get(row.id)!} enabled={row.open} reducedMotion={noAnim}
            isDropping={droppingRowId === row.id}>
            {renderRowInner(row)}
          </SortableFileRow>
        ))}
      </div>
      <DndDragOverlay dropAnimation={animateDrop}>
        {source => {
          const sourceRowId = rowIdFromDndId(source.id);
          const activeRow = dragRowRef.current;
          const row = flatRows.find(candidate => candidate.id === sourceRowId)
            ?? (activeRow && activeRow.id === sourceRowId ? activeRow : null);
          if (!row) return null;
          return (
            <div className="w-full rounded-md bg-zinc-800" aria-hidden="true" ref={element => {
              if (element) element.inert = true;
            }}>
              {row.kind === "folder" ? renderFolderHeading(row) : renderFile(row.path, row.depth)}
            </div>
          );
        }}
      </DndDragOverlay>
    </DragDropProvider>
  );
}
