import { isUnderVirtualFolder, ROOT_FOLDER_ID, type FolderOrder } from "./folderTree.ts";
import { normalize } from "./helpers.ts";
import { getFileDirectory } from "./noteName.ts";
import { displayNoteName } from "./visibleNames.ts";
import { ancestorsOf } from "./dndExpansion.ts";

/**
 * Filtro compartido del explorador. Recibe la búsqueda ya normalizada para
 * evitar recalcularla por cada nota y conserva una única definición de qué
 * cuenta como coincidencia (ruta física o nombre visible).
 */
export function matchesNormalizedSearch(filePath: string, normalizedSearch: string): boolean {
  if (normalizedSearch.length === 0) return true;
  return normalize(filePath).includes(normalizedSearch)
    || normalize(displayNoteName(filePath)).includes(normalizedSearch);
}

export function filterFilesByNormalizedSearch(
  files: readonly string[],
  normalizedSearch: string,
): string[] {
  return normalizedSearch.length === 0
    ? [...files]
    : files.filter(file => matchesNormalizedSearch(file, normalizedSearch));
}

/**
 * Devuelve todos los directorios antecesores de una nota, de más externo a más interno.
 * Ej.: "A/B/C/nota.txt" -> ["A", "A/B", "A/B/C"]; "nota.txt" -> []
 */
export function getNoteAncestorFolders(filePath: string): string[] {
  const dir = getFileDirectory(filePath);
  if (!dir) return [];
  const parts = dir.split("/");
  const ancestors: string[] = [];
  for (let i = 1; i <= parts.length; i++) {
    ancestors.push(parts.slice(0, i).join("/"));
  }
  return ancestors;
}

/** Conjunto de carpetas necesarias para acceder a las notas indicadas (incluye todos sus antecesores). */
export function getNecessaryFolderPaths(matchingFiles: readonly string[]): Set<string> {
  const needed = new Set<string>();
  for (const file of matchingFiles) {
    for (const ancestor of getNoteAncestorFolders(file)) {
      needed.add(ancestor);
    }
  }
  return needed;
}

/**
 * Expansión forzada durante una búsqueda: abre todos los antecesores de las notas coincidentes
 * y, si hay coincidencias en la raíz y se muestra la fila raíz, expande Lyra.
 */
export function getForcedExpandedForSearch(
  matchingFiles: readonly string[],
  showRoot: boolean,
  virtualParent = "",
  order: FolderOrder = {},
): Record<string, boolean> {
  const forced: Record<string, boolean> = {};
  for (const file of matchingFiles) {
    const dir = getFileDirectory(file);
    if (showRoot && (!dir || isUnderVirtualFolder(order, dir))) {
      forced[ROOT_FOLDER_ID] = true;
      for (const ancestor of ancestorsOf(virtualParent)) forced[ancestor] = true;
    }
    for (const ancestor of getNoteAncestorFolders(file)) {
      forced[ancestor] = true;
    }
  }
  return forced;
}
