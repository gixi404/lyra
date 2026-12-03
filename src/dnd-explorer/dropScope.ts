export interface Bounds { left: number; right: number; top: number; bottom: number }

/** Verdadero si el puntero está dentro del área del explorador. */
export function isPointerInside(bounds: Bounds | null | undefined, x: number, y: number): boolean {
  return Boolean(bounds) && x >= bounds!.left && x <= bounds!.right && y >= bounds!.top && y <= bounds!.bottom;
}

/**
 * Un archivo solo puede soltarse en el scope de una carpeta válida: el puntero debe estar
 * dentro del explorador y el contenedor debe ser la raíz ("") o una carpeta existente.
 * Fuera de eso el movimiento se cancela sin efectos ni avisos.
 */
export function isValidFileDropScope(input: {
  containerKey: string | undefined;
  folders: readonly string[];
  pointerInside: boolean;
}): boolean {
  const { containerKey, folders, pointerInside } = input;
  if (!pointerInside || typeof containerKey !== "string") return false;
  return containerKey === "" || folders.includes(containerKey);
}

/**
 * Un archivo nunca puede quedar encima, entre o sobre el borde de subcarpetas: sobre una fila de
 * carpeta solo es válido el centro (mover dentro de ella). Los bordes se rechazan.
 */
export function isFileDropBlockedByFolderRow(rowKind: string | undefined, zone: "before" | "inside" | "after"): boolean {
  return rowKind === "folder" && zone !== "inside";
}

const FILE_GROUP_PREFIX = "files:";

/**
 * Los archivos y las subcarpetas no comparten grupo de ordenamiento: si lo hicieran, sus índices
 * colisionarían dentro de la misma carpeta padre y un archivo podría reordenarse contra carpetas.
 */
export function fileGroupKey(container: string): string {
  return `${FILE_GROUP_PREFIX}${container}`;
}

/** Devuelve la carpeta contenedora de un grupo de archivos, o undefined si no lo es. */
export function fileGroupContainer(group: unknown): string | undefined {
  return typeof group === "string" && group.startsWith(FILE_GROUP_PREFIX) ? group.slice(FILE_GROUP_PREFIX.length) : undefined;
}

/**
 * Soltar sobre la carpeta como destino (sin elegir posición) inserta el archivo al principio;
 * conserva el orden previo del resto de archivos de la carpeta.
 */
export function insertFileFirst(destFiles: readonly string[], destinationPath: string, draggedPath: string): string[] {
  return [destinationPath, ...destFiles.filter(path => path !== destinationPath && path !== draggedPath)];
}

/**
 * Ámbito de una carpeta expandida durante el arrastre: desde su fila hasta el final de su
 * contenido. Mientras el contenido aún crece (animación de expansión) el borde inferior medido
 * es transitorio, así que no se considera salida del destino. No usa temporizadores.
 */
export function isPointerInExpansionScope(input: {
  pointerY: number;
  headingTop: number;
  contentBottom: number;
  previousContentBottom: number | undefined;
}): boolean {
  const { pointerY, headingTop, contentBottom, previousContentBottom } = input;
  if (pointerY < headingTop) return false;
  if (pointerY <= contentBottom) return true;
  return previousContentBottom !== undefined && contentBottom > previousContentBottom;
}
