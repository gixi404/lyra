import { folderOrderKey, folderOrderParent } from "../utils/folderOrderKey.ts";
import { placeVirtualFolderInOrder, remapPath, ROOT_FOLDER_ID, type FolderOrder } from "../utils/folderTree.ts";
import type { FlatRow } from "../utils/flattenExplorer.ts";
import { getFileBaseName } from "../utils/noteName.ts";

export interface FolderPlacement {
  oldPath: string;
  newPath: string;
  parent: string;
  anchorId: string;
  zone: "inside" | "before" | "after";
  siblings: string[];
}

export function placeFolder(
  rows: readonly FlatRow[],
  source: FlatRow,
  anchor: FlatRow,
  zone: FolderPlacement["zone"],
): FolderPlacement | null {
  if (source.kind !== "folder" || anchor.kind !== "folder" || !anchor.open || source.id === anchor.id) return null;
  const anchorLocation = anchor.isRoot ? anchor.parent : anchor.path;
  if (!source.isRoot && (anchorLocation === source.path || anchorLocation.startsWith(`${source.path}/`))) return null;
  const parent = zone === "inside" ? (anchor.isRoot ? ROOT_FOLDER_ID : anchor.path) : anchor.parent;
  const virtual = rows.find(row => row.isRoot);
  const insideVirtual = parent === ROOT_FOLDER_ID || rows.some(row => row.kind === "folder" && row.parent === ROOT_FOLDER_ID
    && (parent === row.path || parent.startsWith(`${row.path}/`)));
  if (insideVirtual && (source.isRoot || virtual?.parent === source.path || virtual?.parent.startsWith(`${source.path}/`))) return null;
  const physicalParent = parent === ROOT_FOLDER_ID ? "" : parent;
  // A virtual placement changes only its explorer parent. Unfiled notes keep their paths.
  const base = getFileBaseName(source.path);
  const newPath = source.isRoot || !physicalParent ? base : `${physicalParent}/${base}`;
  if (newPath !== source.path && rows.some(row => row.path === newPath)) return null;
  const siblings = rows.filter(row => row.kind === "folder"
    && row.id !== source.id && row.parent === parent).map(row => row.path);
  const index = zone === "inside" ? siblings.length : siblings.indexOf(anchor.path);
  if (index < 0) return null;
  siblings.splice(zone === "after" ? index + 1 : index, 0, newPath);
  return { oldPath: source.path, newPath, parent, anchorId: anchor.id, zone, siblings };
}

export function applyFolderPlacement(order: FolderOrder, placement: FolderPlacement): FolderOrder {
  const { oldPath, newPath, parent, siblings } = placement;
  if (oldPath === "") return placeVirtualFolderInOrder(order, parent, siblings);
  const remap = (path: string) => remapPath(path, oldPath, newPath);
  const updated: FolderOrder = {};
  for (const [key, entries] of Object.entries(order)) {
    if (!Array.isArray(entries)) continue;
    const currentParent = folderOrderParent(key);
    const nextKey = currentParent ? folderOrderKey(remap(currentParent)) : key;
    updated[nextKey] = entries.filter(path => path !== oldPath && path !== newPath).map(remap);
  }
  updated[folderOrderKey(parent)] = siblings;
  return updated;
}
