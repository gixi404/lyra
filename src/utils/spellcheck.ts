import type { WikiLinkDisplaySpan } from "./wikiLinks.ts";

export interface SpellError {
  start: number;
  end: number;
  word: string;
  occurrenceIndex?: number;
}

export interface IgnoredOccurrence {
  id: string;
  notePath: string;
  word: string;
  occurrenceIndex: number;
  context: string;
  createdAt: number;
}

export function extractContextSnippet(
  text: string,
  start: number,
  end: number,
  radius = 24
): string {
  const safeStart = Math.max(0, start - radius);
  const safeEnd = Math.min(text.length, end + radius);
  const raw = text.slice(safeStart, safeEnd).replace(/\s+/g, " ").trim();
  const prefix = safeStart > 0 ? "…" : "";
  const suffix = safeEnd < text.length ? "…" : "";
  return `${prefix}${raw}${suffix}`;
}

export function replaceAllExactWordOccurrences(
  text: string,
  targetWord: string,
  replacement: string
): { nextText: string; count: number } {
  if (!targetWord || !text) {
    return { nextText: text, count: 0 };
  }

  const isWordChar = (ch: string | undefined): boolean =>
    ch !== undefined && /[\p{L}\p{N}'’]/u.test(ch);

  let result = "";
  let cursor = 0;
  let count = 0;
  const targetLen = targetWord.length;

  while (cursor <= text.length - targetLen) {
    const idx = text.indexOf(targetWord, cursor);
    if (idx === -1) break;

    const charBefore = idx > 0 ? text[idx - 1] : undefined;
    const charAfter = idx + targetLen < text.length ? text[idx + targetLen] : undefined;

    if (!isWordChar(charBefore) && !isWordChar(charAfter)) {
      result += text.slice(cursor, idx) + replacement;
      cursor = idx + targetLen;
      count++;
    } else {
      result += text.slice(cursor, idx + 1);
      cursor = idx + 1;
    }
  }

  if (count === 0) {
    return { nextText: text, count: 0 };
  }

  result += text.slice(cursor);
  return { nextText: result, count };
}

/** Cuenta las apariciones de palabra completa exacta (misma regla que el reemplazo masivo). */
export function countExactWordOccurrences(text: string, targetWord: string): number {
  return replaceAllExactWordOccurrences(text, targetWord, targetWord).count;
}

export interface ParagraphSegment {
  text: string;
  search: "active" | "inactive" | null;
  spellError: SpellError | null;
  ttsActive?: boolean;
  wikiLink?: {
    role: "delimiter" | "label";
    isEditing: boolean;
    target: string;
  } | null;
}

export interface SearchHighlightInput {
  queryLength: number;
  matchIndices: number[];
  currentIndex: number;
}

export function findSpellErrorAtOffset(
  errors: readonly SpellError[],
  offset: number
): SpellError | null {
  for (const err of errors) {
    if (offset >= err.start && offset <= err.end) {
      return err;
    }
  }
  return null;
}

export function adjustSpellErrorsForTextChange(
  prevText: string,
  nextText: string,
  prevErrors: readonly SpellError[]
): SpellError[] {
  if (prevText === nextText || prevErrors.length === 0) {
    return prevErrors as SpellError[];
  }

  const minLen = Math.min(prevText.length, nextText.length);
  let prefix = 0;
  while (
    prefix < minLen &&
    prevText.charCodeAt(prefix) === nextText.charCodeAt(prefix)
  ) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    prevText.charCodeAt(prevText.length - 1 - suffix) ===
      nextText.charCodeAt(nextText.length - 1 - suffix)
  ) {
    suffix++;
  }

  const editStart = prefix;
  const prevEditEnd = prevText.length - suffix;
  const nextEditEnd = nextText.length - suffix;
  const delta = nextText.length - prevText.length;

  const adjusted: SpellError[] = [];

  for (const err of prevErrors) {
    if (err.end < editStart) {
      adjusted.push(err);
      continue;
    }

    if (err.end === editStart) {
      const boundaryChar = nextText[editStart];
      if (boundaryChar !== undefined && !/[\p{L}\p{N}'’]/u.test(boundaryChar)) {
        adjusted.push(err);
      }
      continue;
    }

    if (err.start > prevEditEnd) {
      adjusted.push({
        ...err,
        start: err.start + delta,
        end: err.end + delta,
      });
      continue;
    }

    if (err.start === prevEditEnd) {
      const charBefore = nextEditEnd > 0 ? nextText[nextEditEnd - 1] : undefined;
      if (charBefore !== undefined && !/[\p{L}\p{N}'’]/u.test(charBefore)) {
        adjusted.push({
          ...err,
          start: err.start + delta,
          end: err.end + delta,
        });
      }
    }
  }

  return adjusted;
}

export function buildParagraphSegments(
  paragraph: string,
  paraStartChar: number,
  search: SearchHighlightInput | null,
  spellErrors: readonly SpellError[],
  wikiLinkSpans: readonly WikiLinkDisplaySpan[] = [],
  ttsRange: { start: number; end: number } | null = null
): ParagraphSegment[] | null {
  if (!paragraph) return null;

  const paraEndChar = paraStartChar + paragraph.length;
  const searchRanges: { start: number; end: number; kind: "active" | "inactive" }[] = [];

  if (search && search.queryLength > 0 && search.matchIndices.length > 0) {
    for (let idx = 0; idx < search.matchIndices.length; idx++) {
      const mStart = search.matchIndices[idx];
      const mEnd = mStart + search.queryLength;
      if (mEnd > paraStartChar && mStart < paraEndChar) {
        searchRanges.push({
          start: Math.max(0, mStart - paraStartChar),
          end: Math.min(paragraph.length, mEnd - paraStartChar),
          kind: idx === search.currentIndex ? "active" : "inactive",
        });
      }
    }
  }

  const spellRanges: { start: number; end: number; error: SpellError }[] = [];
  for (const err of spellErrors) {
    if (err.end > paraStartChar && err.start < paraEndChar) {
      spellRanges.push({
        start: Math.max(0, err.start - paraStartChar),
        end: Math.min(paragraph.length, err.end - paraStartChar),
        error: err,
      });
    }
  }

  const wikiRanges: {
    start: number;
    end: number;
    role: "delimiter" | "label";
    isEditing: boolean;
    target: string;
  }[] = [];
  for (const span of wikiLinkSpans) {
    if (span.end > paraStartChar && span.start < paraEndChar) {
      wikiRanges.push({
        start: Math.max(0, span.start - paraStartChar),
        end: Math.min(paragraph.length, span.end - paraStartChar),
        role: span.role,
        isEditing: span.isEditing,
        target: span.target,
      });
    }
  }

  if (searchRanges.length === 0 && spellRanges.length === 0 && wikiRanges.length === 0) {
    if (!ttsRange || ttsRange.end <= paraStartChar || ttsRange.start >= paraEndChar) {
      return null;
    }
  }

  const ttsLocalRange =
    ttsRange && ttsRange.end > paraStartChar && ttsRange.start < paraEndChar
      ? {
          start: Math.max(0, ttsRange.start - paraStartChar),
          end: Math.min(paragraph.length, ttsRange.end - paraStartChar),
        }
      : null;

  const boundaries = new Set<number>([0, paragraph.length]);
  if (ttsLocalRange) {
    boundaries.add(ttsLocalRange.start);
    boundaries.add(ttsLocalRange.end);
  }
  for (const r of searchRanges) {
    boundaries.add(r.start);
    boundaries.add(r.end);
  }
  for (const r of spellRanges) {
    boundaries.add(r.start);
    boundaries.add(r.end);
  }
  for (const r of wikiRanges) {
    boundaries.add(r.start);
    boundaries.add(r.end);
  }

  const sorted = Array.from(boundaries).sort((a, b) => a - b);
  const segments: ParagraphSegment[] = [];

  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (a >= b) continue;

    let searchKind: "active" | "inactive" | null = null;
    for (const r of searchRanges) {
      if (a >= r.start && b <= r.end) {
        searchKind = r.kind;
        break;
      }
    }

    let spellErr: SpellError | null = null;
    for (const r of spellRanges) {
      if (a >= r.start && b <= r.end) {
        spellErr = r.error;
        break;
      }
    }

    let wikiLink: ParagraphSegment["wikiLink"] = null;
    for (const r of wikiRanges) {
      if (a >= r.start && b <= r.end) {
        wikiLink = { role: r.role, isEditing: r.isEditing, target: r.target };
        break;
      }
    }

    const ttsActive = Boolean(
      ttsLocalRange && a >= ttsLocalRange.start && b <= ttsLocalRange.end
    );

    segments.push({
      text: paragraph.slice(a, b),
      search: searchKind,
      spellError: spellErr,
      ...(ttsActive ? { ttsActive: true } : {}),
      ...(wikiLink ? { wikiLink } : {}),
    });
  }

  return segments;
}
