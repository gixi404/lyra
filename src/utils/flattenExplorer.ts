import { folderOrderKey } from "./folderOrderKey.ts";
import { flattenFolderPaths, getVirtualFolderParent, isUnderVirtualFolder, ROOT_FOLDER_ID, type FolderNode } from "./folderTree.ts";

export interface FlatRow {
  /** Clave estable para React/DnD (no cambia al renombrar rutas). */
  id: string;
  kind: "file" | "folder";
  path: string;
  /** Parent path in the explorer. The virtual folder can have a parent without changing its path. */
  parent: string;
  depth: number;
  isRoot: boolean;
  /** false cuando algún ancestro está cerrado (la fila se colapsa a altura 0). */
  open: boolean;
}

export type RowKeyResolver = (kind: "file" | "folder", path: string) => string;

function defaultRowKey(kind: "file" | "folder", path: string): string {
  return kind === "folder" ? `folder:${path}` : `file:${path}`;
}

/**
 * Aplana el árbol en filas ordenadas para el explorador.
 * La jerarquía de carpetas se expresa solo con `depth` (sangría) para que todas
 * las filas sean hermanas visibles dentro de un único Droppable.
 *
 * Todas las filas se renderizan siempre; las cerradas quedan con altura 0
 * (animación Motion de altura auto ↔ 0 por fila), conservando la expansión y
 * contracción animada de carpetas sin contenedores entre hermanos.
 *
 * - showRoot=true: la fila virtual «Lyra» agrupa las notas sin carpeta y usa la posición guardada en folderOrder.
 * - showRoot=false (archivados): todo el árbol va plano desde depth 0.
 *
 * Las carpetas de primer nivel se ordenan con `order["$top"]`, igual que hace el
 * render actual del explorador.
 */
export function flattenVisible(
  tree: FolderNode,
  expanded: Record<string, boolean>,
  showRoot = true,
  folderOrder: Record<string, string[]> = {},
  keyFor: RowKeyResolver = defaultRowKey,
): FlatRow[] {
  const virtual = showRoot ? { path: "", name: tree.name,
    folders: tree.folders.filter(folder => isUnderVirtualFolder(folderOrder, folder.path)), files: tree.files } : null;
  const storedVirtualParent = virtual ? getVirtualFolderParent(folderOrder) : "";
  const virtualParent = storedVirtualParent && flattenFolderPaths(tree).includes(storedVirtualParent)
    ? storedVirtualParent : "";
  const rows: FlatRow[] = [];

  const walk = (node: FolderNode, depth: number, open: boolean) => {
    const includeVirtual = virtual && node !== virtual && node.path === virtualParent;
    let children = node === tree && virtual ? node.folders.filter(child => !virtual.folders.includes(child)) : node.folders;
    const parent = node === virtual ? ROOT_FOLDER_ID : node.path;
    if (node === tree || node === virtual || includeVirtual) {
      const entries = folderOrder[folderOrderKey(parent)];
      const positions = new Map((entries ?? []).map((path, index) => [path, index]));
      const position = (path: string) => positions.get(path) ?? (path === "" ? -1 : Number.MAX_SAFE_INTEGER);
      children = (includeVirtual ? [...children, virtual] : [...children])
        .sort((a, b) => position(a.path) - position(b.path) || a.name.localeCompare(b.name));
    }
    for (const child of children) {
      const isRoot = child === virtual;
      rows.push({ id: keyFor("folder", child.path), kind: "folder", parent, path: child.path, depth, isRoot, open });
      walk(child, depth + 1, open && (expanded[isRoot ? ROOT_FOLDER_ID : child.path] ?? true));
    }
    if (node !== tree || !showRoot) {
      for (const file of node.files) {
        rows.push({ id: keyFor("file", file), kind: "file", parent: node.path, path: file, depth, isRoot: false, open });
      }
    }
  };
  walk(tree, 0, true);
  return rows;
}
