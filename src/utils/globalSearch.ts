import { invoke } from "@tauri-apps/api/core";
import { getFileBaseName, getFileDirectory } from "./noteName.ts";
import { getHighlightSegments, hasNormalizedMatch } from "./searchHighlight.ts";
import { displayFolderName, displayNoteName } from "./visibleNames.ts";

export interface SearchMatch {
  relativePath: string;
  fileName: string;
  lineNumber: number;
  matchStart: number;
  matchEnd: number;
  snippet: string;
}

export interface GlobalSearchGroup {
  relativePath: string;
  displayTitle: string;
  displayFolder: string;
  matches: SearchMatch[];
  totalMatches: number;
}

export const DEFAULT_GLOBAL_SEARCH_LIMIT = 80;
export const DEFAULT_MATCHES_PER_NOTE = 4;

export function resolveVisibleFolderPath(relativePath: string): string {
  const dir = getFileDirectory(relativePath);
  if (!dir) return "";
  const segments = dir.split("/").filter(Boolean);
  const visibleSegments: string[] = [];
  let acc = "";
  for (const seg of segments) {
    acc = acc ? `${acc}/${seg}` : seg;
    visibleSegments.push(displayFolderName(acc));
  }
  return visibleSegments.join(" / ");
}

function buildTitleMatch(relativePath: string, displayTitle: string, query: string): SearchMatch | null {
  if (!hasNormalizedMatch(displayTitle, query)) return null;
  const segments = getHighlightSegments(displayTitle, query);
  let codePointCursor = 0;
  for (const seg of segments) {
    const segCpLen = Array.from(seg.text).length;
    if (seg.highlight) {
      return {
        relativePath,
        fileName: getFileBaseName(relativePath),
        lineNumber: 0,
        matchStart: codePointCursor,
        matchEnd: codePointCursor + segCpLen,
        snippet: displayTitle,
      };
    }
    codePointCursor += segCpLen;
  }
  return null;
}

export function groupSearchMatches(
  rawMatches: readonly SearchMatch[],
  query: string,
  activeFiles: readonly string[] = [],
  maxMatchesPerNote = DEFAULT_MATCHES_PER_NOTE,
): GlobalSearchGroup[] {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const groupMap = new Map<string, GlobalSearchGroup>();
  const orderedPaths: string[] = [];

  const ensureGroup = (rawPath: string): GlobalSearchGroup => {
    const relativePath = rawPath.replace(/\\/g, "/");
    let group = groupMap.get(relativePath);
    if (!group) {
      group = {
        relativePath,
        displayTitle: displayNoteName(relativePath),
        displayFolder: resolveVisibleFolderPath(relativePath),
        matches: [],
        totalMatches: 0,
      };
      groupMap.set(relativePath, group);
      orderedPaths.push(relativePath);
    }
    return group;
  };

  for (const match of rawMatches) {
    const normalizedPath = match.relativePath.replace(/\\/g, "/");
    const normalizedMatch =
      normalizedPath === match.relativePath ? match : { ...match, relativePath: normalizedPath };
    const group = ensureGroup(normalizedPath);
    if (normalizedMatch.lineNumber === 0) {
      const visibleTitleMatch = buildTitleMatch(normalizedPath, group.displayTitle, trimmed);
      group.matches.push(visibleTitleMatch ?? normalizedMatch);
    } else {
      group.matches.push(normalizedMatch);
    }
  }

  for (const filePath of activeFiles) {
    const normalizedPath = filePath.replace(/\\/g, "/");
    const displayTitle = displayNoteName(normalizedPath);
    const titleMatch = buildTitleMatch(normalizedPath, displayTitle, trimmed);
    if (!titleMatch) continue;

    const group = ensureGroup(normalizedPath);
    const existingTitleIdx = group.matches.findIndex(m => m.lineNumber === 0);
    if (existingTitleIdx === -1) {
      group.matches.unshift(titleMatch);
    } else {
      group.matches[existingTitleIdx] = titleMatch;
    }
  }

  return orderedPaths.map(path => {
    const group = groupMap.get(path)!;
    const totalMatches = group.matches.length;
    return {
      ...group,
      matches: group.matches.slice(0, Math.max(1, maxMatchesPerNote)),
      totalMatches,
    };
  });
}

export function splitSnippetByCharOffsets(
  snippet: string,
  matchStart: number,
  matchEnd: number,
): { before: string; match: string; after: string } {
  const chars = Array.from(snippet);
  const start = Math.max(0, Math.min(matchStart, chars.length));
  const end = Math.max(start, Math.min(matchEnd, chars.length));
  return {
    before: chars.slice(0, start).join(""),
    match: chars.slice(start, end).join(""),
    after: chars.slice(end).join(""),
  };
}

export function computeLineAndMatchRange(
  content: string,
  lineNumber: number,
  query: string,
): { start: number; end: number } {
  if (lineNumber <= 0) {
    return { start: 0, end: 0 };
  }

  const lines = content.split("\n");
  const targetIdx = Math.min(lineNumber - 1, Math.max(0, lines.length - 1));
  let lineOffset = 0;
  for (let i = 0; i < targetIdx; i++) {
    lineOffset += lines[i].length + 1;
  }

  const rawTargetLine = lines[targetIdx] ?? "";
  const targetLine = rawTargetLine.endsWith("\r") ? rawTargetLine.slice(0, -1) : rawTargetLine;
  const trimmed = query.trim();
  if (trimmed) {
    const segments = getHighlightSegments(targetLine, trimmed);
    let cursor = 0;
    for (const seg of segments) {
      if (seg.highlight) {
        return {
          start: lineOffset + cursor,
          end: lineOffset + cursor + seg.text.length,
        };
      }
      cursor += seg.text.length;
    }
  }

  return { start: lineOffset, end: lineOffset };
}

export async function searchWorkspaceNotes(
  workspacePath: string,
  query: string,
  maxResults = DEFAULT_GLOBAL_SEARCH_LIMIT,
  activeFiles: readonly string[] = [],
): Promise<GlobalSearchGroup[]> {
  if (!query.trim()) return [];
  const rawMatches = await invoke<SearchMatch[]>("search_workspace_notes", {
    workspacePath,
    query,
    maxResults,
  });
  return groupSearchMatches(rawMatches, query, activeFiles);
}
