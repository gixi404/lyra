import {
  getFileBaseName,
  getFileDirectory,
  HIDDEN_NOTE_EXTENSIONS,
  noteTitle,
} from "./noteName.ts";
import { getVisibleNameMap } from "./visibleNames.ts";

function resolveVisibleTitleFast(
  filePath: string,
  normalizedPath: string,
  visibleMap: Record<string, string>
): string {
  const seg = visibleMap[filePath] ?? visibleMap[normalizedPath];
  if (!seg) return noteTitle(normalizedPath);
  const lower = seg.toLowerCase();
  const ext = HIDDEN_NOTE_EXTENSIONS.find(e => lower.endsWith(e));
  return ext && seg.length > ext.length ? seg.slice(0, -ext.length) : seg;
}

function foldAccents(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

export interface OpenWikiLinkMatch {
  start: number;
  end: number;
  query: string;
}

export interface WikiLinkMatch {
  start: number;
  end: number;
  raw: string;
  target: string;
  alias: string | null;
}

export type WikiLinkMatchKind = "exact" | "prefix" | "substring";

export interface WikiLinkCandidate {
  filePath: string;
  title: string;
  directory: string;
  insertTarget: string;
  matchKind: WikiLinkMatchKind;
}

export interface WikiLinkResolution {
  file: string | null;
  ambiguous: boolean;
  candidates: string[];
}

export interface WikiLinkDisplaySpan {
  start: number;
  end: number;
  role: "delimiter" | "label";
  isEditing: boolean;
  target: string;
}

export interface ActiveWikiLink {
  start: number;
  end: number;
  target: string;
  label: string;
}

export interface ParsedWikiDocument {
  cleanText: string;
  links: ActiveWikiLink[];
}

const WIKI_LINK_REGEX = /\[\[([^\]\r\n]+?)\]\]/g;

/**
 * Returns true if any path segment starts with a dot (e.g. `.gdrive_*`, `.lyra_*`).
 */
export function isHiddenInternalFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").trim();
  if (!normalized) return true;
  return normalized.split("/").some(segment => segment.startsWith("."));
}

/**
 * Filters out internal hidden files from a workspace file list.
 */
export function filterVisibleNoteFiles(files: string[]): string[] {
  return files.filter(filePath => !isHiddenInternalFile(filePath));
}

/**
 * Strips `.txt` or `.md` (case-insensitive) from a file name or relative path,
 * while preserving other explicit extensions (e.g. `.markdown`, `.json`, `.py`).
 */
export function stripHiddenNoteExtension(pathOrName: string): string {
  const normalized = pathOrName.replace(/\\/g, "/");
  const lower = normalized.toLowerCase();
  const ext = HIDDEN_NOTE_EXTENSIONS.find(value => lower.endsWith(value));
  if (ext && normalized.length > ext.length) {
    const baseName = getFileBaseName(normalized);
    if (baseName.length > ext.length) {
      return normalized.slice(0, -ext.length);
    }
  }
  return normalized;
}

/**
 * Detects an unclosed `[[query` before `cursorOffset` on the current line.
 * Returns `{ start, end, query }` or `null` if the cursor is not inside an open wiki link.
 */
export function detectOpenWikiLink(text: string, cursorOffset: number): OpenWikiLinkMatch | null {
  const offset = Math.max(0, Math.min(cursorOffset, text.length));
  const lastLF = text.lastIndexOf("\n", offset - 1);
  const lastCR = text.lastIndexOf("\r", offset - 1);
  const lineStart = Math.max(lastLF, lastCR) + 1;
  const linePrefix = text.slice(lineStart, offset);

  const openIdx = linePrefix.lastIndexOf("[[");
  if (openIdx === -1) return null;

  const afterOpen = linePrefix.slice(openIdx + 2);
  if (afterOpen.includes("]]") || afterOpen.includes("|")) {
    return null;
  }

  return {
    start: lineStart + openIdx,
    end: offset,
    query: afterOpen,
  };
}

/**
 * Extracts all well-formed `[[target]]` and `[[target|alias]]` wiki links from text.
 */
export function extractWikiLinks(text: string): WikiLinkMatch[] {
  const matches: WikiLinkMatch[] = [];
  WIKI_LINK_REGEX.lastIndex = 0;

  let m: RegExpExecArray | null = WIKI_LINK_REGEX.exec(text);
  while (m !== null) {
    const raw = m[0];
    const inner = m[1];
    const pipeIdx = inner.indexOf("|");
    const target = (pipeIdx !== -1 ? inner.slice(0, pipeIdx) : inner).trim();
    const alias = pipeIdx !== -1 ? inner.slice(pipeIdx + 1).trim() || null : null;

    if (target.length > 0 && !target.includes("[")) {
      matches.push({
        start: m.index,
        end: m.index + raw.length,
        raw,
        target,
        alias,
      });
    }
    m = WIKI_LINK_REGEX.exec(text);
  }

  return matches;
}

/**
 * Finds the wiki link covering `offset` (inclusive of boundaries).
 */
export function findWikiLinkAtOffset(text: string, offset: number): WikiLinkMatch | null {
  const links = extractWikiLinks(text);
  for (const link of links) {
    if (offset >= link.start && offset <= link.end) {
      return link;
    }
  }
  return null;
}

function buildDuplicateTitleSet(
  entries: ReadonlyArray<{ physicalTitle: string; visibleTitle: string }>
): Set<string> {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const physicalKey = entry.physicalTitle.toLowerCase();
    const visibleKey = entry.visibleTitle.toLowerCase();
    counts.set(physicalKey, (counts.get(physicalKey) ?? 0) + 1);
    if (visibleKey !== physicalKey) {
      counts.set(visibleKey, (counts.get(visibleKey) ?? 0) + 1);
    }
  }
  const duplicates = new Set<string>();
  for (const [key, count] of counts.entries()) {
    if (count > 1) duplicates.add(key);
  }
  return duplicates;
}

const MATCH_RANK: Record<WikiLinkMatchKind, number> = {
  exact: 0,
  prefix: 1,
  substring: 2,
};

/**
 * Searches and ranks workspace notes for `[[query` autocomplete.
 * Excludes hidden internal files and sorts by exact, prefix, then substring match.
 */
export function searchWikiLinkCandidates(
  query: string,
  files: string[],
  options: { currentFileName?: string; limit?: number } = {}
): WikiLinkCandidate[] {
  const { limit = 10 } = options;
  const visibleFiles = filterVisibleNoteFiles(files);
  const visibleMap = getVisibleNameMap("file");
  const prepared = visibleFiles.map(filePath => {
    const normalizedPath = filePath.replace(/\\/g, "/");
    return {
      filePath,
      normalizedPath,
      physicalTitle: noteTitle(normalizedPath),
      visibleTitle: resolveVisibleTitleFast(filePath, normalizedPath, visibleMap),
    };
  });
  const duplicateTitles = buildDuplicateTitleSet(prepared);
  const normalizedQuery = query.trim().replace(/\\/g, "/").toLowerCase();
  const foldedQuery = foldAccents(normalizedQuery);

  const candidates: WikiLinkCandidate[] = [];

  for (const { filePath, normalizedPath, physicalTitle, visibleTitle } of prepared) {
    const pathNoExt = stripHiddenNoteExtension(normalizedPath);
    const directory = getFileDirectory(normalizedPath);
    const visiblePathNoExt = directory ? `${directory}/${visibleTitle}` : visibleTitle;

    const titleLower = physicalTitle.toLowerCase();
    const visibleTitleLower = visibleTitle.toLowerCase();
    const pathNoExtLower = pathNoExt.toLowerCase();
    const visiblePathNoExtLower = visiblePathNoExt.toLowerCase();
    const pathLower = normalizedPath.toLowerCase();

    const haystacksExact = [
      titleLower,
      visibleTitleLower,
      pathNoExtLower,
      visiblePathNoExtLower,
      pathLower,
    ];
    const haystacksFolded = haystacksExact.map(foldAccents);

    let matchKind: WikiLinkMatchKind | null = null;
    if (!normalizedQuery) {
      matchKind = "prefix";
    } else if (
      haystacksExact.some(h => h === normalizedQuery) ||
      haystacksFolded.some(h => h === foldedQuery)
    ) {
      matchKind = "exact";
    } else if (
      haystacksExact.some(h => h.startsWith(normalizedQuery)) ||
      haystacksFolded.some(h => h.startsWith(foldedQuery))
    ) {
      matchKind = "prefix";
    } else if (
      haystacksExact.some(h => h.includes(normalizedQuery)) ||
      haystacksFolded.some(h => h.includes(foldedQuery))
    ) {
      matchKind = "substring";
    }

    if (!matchKind) continue;

    const insertTarget = duplicateTitles.has(visibleTitleLower)
      ? visiblePathNoExt
      : visibleTitle;
    candidates.push({
      filePath,
      title: visibleTitle,
      directory,
      insertTarget,
      matchKind,
    });
  }

  candidates.sort((a, b) => {
    const rankDiff = MATCH_RANK[a.matchKind] - MATCH_RANK[b.matchKind];
    if (rankDiff !== 0) return rankDiff;
    const titleCmp = a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
    if (titleCmp !== 0) return titleCmp;
    return a.filePath.localeCompare(b.filePath, undefined, { sensitivity: "base" });
  });

  return candidates.slice(0, Math.max(1, limit));
}

/**
 * Resolves a `[[target]]` string against workspace files.
 * Ignores `.md`/`.txt` extensions, matches case-insensitively, and supports `folder/note`.
 */
export function resolveWikiLinkTarget(
  target: string,
  files: string[],
  currentFileName?: string
): WikiLinkResolution {
  const cleanTarget = target.trim().replace(/\\/g, "/");
  if (!cleanTarget) {
    return { file: null, ambiguous: false, candidates: [] };
  }

  const visibleFiles = filterVisibleNoteFiles(files);
  const visibleMap = getVisibleNameMap("file");
  const targetLower = cleanTarget.toLowerCase();
  const targetNoExtLower = stripHiddenNoteExtension(cleanTarget).toLowerCase();
  const targetFolded = foldAccents(targetLower);
  const targetNoExtFolded = foldAccents(targetNoExtLower);
  const hasSlash = cleanTarget.includes("/");
  const currentDir = currentFileName ? getFileDirectory(currentFileName.replace(/\\/g, "/")).toLowerCase() : "";

  const exactFullPath: string[] = [];
  const exactPathNoExt: string[] = [];
  const exactBaseName: string[] = [];
  const exactTitle: string[] = [];
  const foldedMatches: string[] = [];

  for (const filePath of visibleFiles) {
    const normalizedPath = filePath.replace(/\\/g, "/");
    const directory = getFileDirectory(normalizedPath);
    const pathLower = normalizedPath.toLowerCase();
    const pathNoExtLower = stripHiddenNoteExtension(normalizedPath).toLowerCase();
    const baseNameLower = getFileBaseName(normalizedPath).toLowerCase();
    const titleLower = noteTitle(normalizedPath).toLowerCase();
    const visibleTitleLower = resolveVisibleTitleFast(filePath, normalizedPath, visibleMap).toLowerCase();
    const visiblePathNoExtLower = (
      directory ? `${directory}/${visibleTitleLower}` : visibleTitleLower
    ).toLowerCase();

    if (pathLower === targetLower) {
      exactFullPath.push(filePath);
    } else if (pathNoExtLower === targetNoExtLower || visiblePathNoExtLower === targetNoExtLower) {
      exactPathNoExt.push(filePath);
    } else if (!hasSlash && baseNameLower === targetLower) {
      exactBaseName.push(filePath);
    } else if (
      visibleTitleLower === targetNoExtLower ||
      (!hasSlash && titleLower === targetNoExtLower)
    ) {
      exactTitle.push(filePath);
    } else if (
      foldAccents(pathLower) === targetFolded ||
      foldAccents(pathNoExtLower) === targetNoExtFolded ||
      foldAccents(visiblePathNoExtLower) === targetNoExtFolded ||
      foldAccents(visibleTitleLower) === targetNoExtFolded ||
      (!hasSlash && foldAccents(titleLower) === targetNoExtFolded)
    ) {
      foldedMatches.push(filePath);
    }
  }

  const pickBest = (matches: string[]): WikiLinkResolution => {
    if (matches.length === 1) {
      return { file: matches[0], ambiguous: false, candidates: matches };
    }
    if (currentDir) {
      const sameDir = matches.filter(
        m => getFileDirectory(m.replace(/\\/g, "/")).toLowerCase() === currentDir
      );
      if (sameDir.length === 1) {
        return { file: sameDir[0], ambiguous: true, candidates: matches };
      }
    }
    return { file: matches[0], ambiguous: true, candidates: matches };
  };

  if (exactFullPath.length > 0) return pickBest(exactFullPath);
  if (exactPathNoExt.length > 0) return pickBest(exactPathNoExt);
  if (exactBaseName.length > 0) return pickBest(exactBaseName);
  if (exactTitle.length > 0) return pickBest(exactTitle);
  if (foldedMatches.length > 0) return pickBest(foldedMatches);

  return { file: null, ambiguous: false, candidates: [] };
}

export function formatWikiLinkInsertion(candidate: Pick<WikiLinkCandidate, "insertTarget">): string {
  return `[[${candidate.insertTarget}]]`;
}

/**
 * Parses raw Markdown text containing `[[target]]` or `[[target|alias]]` into
 * clean editable text (without `[[` or `]]`) plus active link ranges in clean-text coordinates.
 */
export function parseMarkdownWithWikiLinks(rawContent: string): ParsedWikiDocument {
  const matches = extractWikiLinks(rawContent);
  if (matches.length === 0) {
    return { cleanText: rawContent, links: [] };
  }

  let cleanText = "";
  let cursor = 0;
  const links: ActiveWikiLink[] = [];

  for (const m of matches) {
    cleanText += rawContent.slice(cursor, m.start);
    const label = m.alias ?? m.target;
    const start = cleanText.length;
    cleanText += label;
    const end = cleanText.length;
    links.push({ start, end, target: m.target, label });
    cursor = m.end;
  }

  cleanText += rawContent.slice(cursor);
  return { cleanText, links };
}

/**
 * Serializes clean editable text and active link ranges back into standard
 * Markdown `[[target]]` / `[[target|alias]]` syntax for disk persistence and preview.
 */
export function serializeWikiLinks(
  cleanText: string,
  links: readonly ActiveWikiLink[]
): string {
  if (links.length === 0) return cleanText;

  const sorted = [...links]
    .filter(l => l.start >= 0 && l.end > l.start && l.end <= cleanText.length && l.target.trim().length > 0)
    .sort((a, b) => a.start - b.start);

  let raw = "";
  let cursor = 0;

  for (const link of sorted) {
    if (link.start < cursor) continue;
    raw += cleanText.slice(cursor, link.start);
    const currentLabel = cleanText.slice(link.start, link.end);
    if (currentLabel === link.target) {
      raw += `[[${link.target}]]`;
    } else {
      raw += `[[${link.target}|${currentLabel}]]`;
    }
    cursor = link.end;
  }

  raw += cleanText.slice(cursor);
  return raw;
}

/**
 * Adjusts active wiki link ranges after a single text edit (`prevText -> nextText`).
 * - Links strictly before the edit are preserved.
 * - Links strictly after the edit are shifted by the character delta.
 * - Links whose interior is modified or deleted are removed so no stale/broken links remain.
 */
export function adjustWikiLinksForEdit(
  prevText: string,
  nextText: string,
  prevLinks: readonly ActiveWikiLink[]
): ActiveWikiLink[] {
  if (prevLinks.length === 0 || prevText === nextText) {
    return [...prevLinks];
  }

  const minLen = Math.min(prevText.length, nextText.length);
  let prefixLen = 0;
  while (prefixLen < minLen && prevText[prefixLen] === nextText[prefixLen]) {
    prefixLen++;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    prevText[prevText.length - 1 - suffixLen] === nextText[nextText.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  const changeStart = prefixLen;
  const prevChangeEnd = prevText.length - suffixLen;
  const delta = nextText.length - prevText.length;

  const nextLinks: ActiveWikiLink[] = [];
  for (const link of prevLinks) {
    if (changeStart >= link.end) {
      nextLinks.push({ ...link });
    } else if (prevChangeEnd <= link.start) {
      nextLinks.push({
        ...link,
        start: link.start + delta,
        end: link.end + delta,
      });
    }
    // Overlapping edit inside [link.start, link.end]: drop link cleanly.
  }

  return nextLinks;
}

/**
 * Finds an active wiki link at `offset` in clean-text coordinates.
 */
export function findActiveWikiLinkAtOffset(
  links: readonly ActiveWikiLink[],
  offset: number,
  inclusiveEnd = true
): ActiveWikiLink | null {
  for (const link of links) {
    if (offset >= link.start && (inclusiveEnd ? offset <= link.end : offset < link.end)) {
      return link;
    }
  }
  return null;
}

/**
 * Converts active wiki link ranges into display spans for `buildParagraphSegments`.
 */
export function buildActiveWikiLinkDisplaySpans(
  links: readonly ActiveWikiLink[]
): WikiLinkDisplaySpan[] {
  return links.map(link => ({
    start: link.start,
    end: link.end,
    role: "label",
    isEditing: false,
    target: link.target,
  }));
}

/**
 * Splits extracted wiki links into character-aligned display spans (`delimiter` and `label`)
 * so `[[`, `target|`, and `]]` can be visually hidden when the caret is outside the link
 * without shifting `<textarea>` character geometry.
 */
export function buildWikiLinkDisplaySpans(
  links: readonly WikiLinkMatch[],
  selectionStart: number,
  selectionEnd: number
): WikiLinkDisplaySpan[] {
  if (links.length === 0) return [];
  const selStart = Math.min(selectionStart, selectionEnd);
  const selEnd = Math.max(selectionStart, selectionEnd);
  const spans: WikiLinkDisplaySpan[] = [];

  for (const link of links) {
    const isEditing = selEnd >= link.start && selStart <= link.end;
    const pipeIdx = link.alias !== null ? link.raw.indexOf("|") : -1;
    const openEnd = pipeIdx !== -1 ? link.start + pipeIdx + 1 : link.start + 2;
    const closeStart = link.end - 2;

    if (openEnd > link.start) {
      spans.push({
        start: link.start,
        end: openEnd,
        role: "delimiter",
        isEditing,
        target: link.target,
      });
    }
    if (closeStart > openEnd) {
      spans.push({
        start: openEnd,
        end: closeStart,
        role: "label",
        isEditing,
        target: link.target,
      });
    }
    if (link.end > closeStart) {
      spans.push({
        start: closeStart,
        end: link.end,
        role: "delimiter",
        isEditing,
        target: link.target,
      });
    }
  }

  return spans;
}
