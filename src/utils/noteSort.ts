import type { SortOptionId } from "../store/searchStore.ts";
import type { FileItemStats } from "../store/fileStore.ts";

type SortNames = Record<string, string>;
type PathChange = { oldPath: string; newPath: string };

const STORAGE_KEY = "noteSortNames";
const SESSION_RANDOM_SALT = Math.floor(Math.random() * 0x7fffffff) + 1;

function storedName(names: SortNames, path: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(names, path) ? names[path] : undefined;
}

export function readNoteSortNames(): SortNames {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter(([, name]) => typeof name === "string"));
  } catch {
    return {};
  }
}

export function remapNoteSortNames(changes: readonly PathChange[], preserveName = false): void {
  if (changes.length === 0) return;
  const current = readNoteSortNames();
  const next = { ...current };
  for (const { oldPath, newPath } of changes) {
    const previous = storedName(current, oldPath);
    delete next[oldPath];
    delete next[newPath];
    const sortName = previous ?? (preserveName ? oldPath : undefined);
    if (sortName && sortName !== newPath) next[newPath] = sortName;
  }
  if (JSON.stringify(next) !== JSON.stringify(current)) {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  }
}

export function clearNoteSortName(path: string): void {
  const names = readNoteSortNames();
  if (!storedName(names, path)) return;
  delete names[path];
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(names));
}

function randomRank(name: string): number {
  let hash = SESSION_RANDOM_SALT;
  for (let i = 0; i < name.length; i++) {
    hash = Math.imul(hash, 31) + name.charCodeAt(i) | 0;
  }
  return hash;
}

function compareDiskNames(a: string, b: string): number {
  // Rust enumerates names in Unicode scalar order, including supplementary characters.
  const left = Array.from(a);
  const right = Array.from(b);
  const firstDifference = left.findIndex((character, index) => character !== right[index]);
  if (firstDifference === -1 || firstDifference >= right.length) return left.length - right.length;
  return left[firstDifference].codePointAt(0)! - right[firstDifference].codePointAt(0)!;
}

export function sortNotePaths(
  paths: string[],
  option: Exclude<SortOptionId, "manual">,
  stats: Record<string, FileItemStats>,
  names: SortNames,
): string[] {
  if (option === "az") return paths.sort((a, b) => a.localeCompare(b));
  if (option === "za") return paths.sort((a, b) => b.localeCompare(a));
  const sortName = (path: string) => storedName(names, path) ?? path;
  return paths.sort((a, b) => {
    const nameA = sortName(a);
    const nameB = sortName(b);
    let primary: number;
    switch (option) {
      case "mtime": primary = (stats[b]?.mtime ?? 0) - (stats[a]?.mtime ?? 0); break;
      case "recent": primary = (stats[b]?.birthtime ?? 0) - (stats[a]?.birthtime ?? 0); break;
      case "oldest": primary = (stats[a]?.birthtime ?? 0) - (stats[b]?.birthtime ?? 0); break;
      case "random": primary = randomRank(nameA) - randomRank(nameB); break;
    }
    return primary || nameA.localeCompare(nameB) || compareDiskNames(nameA, nameB);
  });
}
