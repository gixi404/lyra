export const TTS_SPEED_OPTIONS = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0] as const;
export type TtsSpeed = (typeof TTS_SPEED_OPTIONS)[number];

export const DEFAULT_TTS_RATE: TtsSpeed = 1.0;
export const DEFAULT_TTS_VOICE_ID = "auto";

export const TTS_RATE_STORAGE_KEY = "lyra-tts-rate";
export const TTS_VOICE_STORAGE_KEY = "lyra-tts-voice-id";

export const TTS_SHORT_PAUSE_MS = 180;
export const TTS_MEDIUM_PAUSE_MS = 380;
export const TTS_LONG_PAUSE_MS = 650;
export const TTS_MAX_SENTENCE_LENGTH = 180;

export interface SpeechSegment {
  text: string;
  pauseAfterMs: number;
  start: number;
  end: number;
}

export interface SpeechSegmentationOptions {
  baseOffset?: number;
  lang?: string;
  maxSentenceLength?: number;
}

interface MappedChar {
  ch: string;
  start: number;
  end: number;
}

function syntheticChars(str: string): MappedChar[] {
  const out: MappedChar[] = [];
  for (let i = 0; i < str.length; i++) {
    out.push({ ch: str[i], start: -1, end: -1 });
  }
  return out;
}

function mappedToString(chars: readonly MappedChar[]): string {
  let out = "";
  for (let i = 0; i < chars.length; i++) {
    out += chars[i].ch;
  }
  return out;
}

function mappedReplace(
  chars: readonly MappedChar[],
  regex: RegExp,
  replacer: (match: RegExpExecArray, matchedChars: MappedChar[]) => MappedChar[]
): MappedChar[] {
  const flags = regex.flags.includes("g") ? regex.flags : `${regex.flags}g`;
  const globalRegex = new RegExp(regex.source, flags);
  const text = mappedToString(chars);
  const out: MappedChar[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = globalRegex.exec(text)) !== null) {
    if (match[0].length === 0) {
      globalRegex.lastIndex++;
      continue;
    }
    for (let i = lastIndex; i < match.index; i++) {
      out.push(chars[i]);
    }
    const matchedSlice = chars.slice(match.index, match.index + match[0].length);
    const replacement = replacer(match, matchedSlice);
    for (let i = 0; i < replacement.length; i++) {
      out.push(replacement[i]);
    }
    lastIndex = match.index + match[0].length;
  }

  for (let i = lastIndex; i < chars.length; i++) {
    out.push(chars[i]);
  }
  return out;
}

function trimMapped(chars: readonly MappedChar[]): MappedChar[] {
  let start = 0;
  while (start < chars.length && /\s/.test(chars[start].ch)) {
    start++;
  }
  let end = chars.length;
  while (end > start && /\s/.test(chars[end - 1].ch)) {
    end--;
  }
  return chars.slice(start, end);
}

function splitMappedLines(chars: readonly MappedChar[]): MappedChar[][] {
  const lines: MappedChar[][] = [];
  let current: MappedChar[] = [];
  for (let i = 0; i < chars.length; i++) {
    if (chars[i].ch === "\n") {
      lines.push(current);
      current = [];
    } else {
      current.push(chars[i]);
    }
  }
  lines.push(current);
  return lines;
}

function isSpanishLang(lang?: string): boolean {
  if (!lang) return true;
  return lang.trim().toLowerCase().startsWith("es");
}

function hasClosingPunctuation(text: string): boolean {
  return /[.?!…:]$/.test(text);
}

function normalizeParentheticals(chars: readonly MappedChar[]): MappedChar[] {
  let next = mappedReplace(chars, /\(([^()\n]+)\)/g, (_m, slice) => {
    const inner = trimMapped(slice.slice(1, slice.length - 1));
    if (inner.length === 0) return [];
    return [...syntheticChars(", "), ...inner, ...syntheticChars(", ")];
  });

  next = mappedReplace(next, /—\s*([^—\n]+?)\s*—/g, (m, slice) => {
    const rawStr = mappedToString(slice);
    const innerStart = rawStr.indexOf(m[1]);
    if (innerStart === -1) return slice;
    const inner = trimMapped(slice.slice(innerStart, innerStart + m[1].length));
    if (inner.length === 0) return [];
    return [...syntheticChars(", "), ...inner, ...syntheticChars(", ")];
  });

  // Limpia colisiones de comas y puntuación tras expandir paréntesis o incisos
  next = mappedReplace(next, /,\s*,+/g, () => syntheticChars(","));
  next = mappedReplace(next, /\s+([,;:.!?…])/g, (_m, slice) => [slice[slice.length - 1]]);
  next = mappedReplace(next, /,\s*([.!?;:…])/g, (_m, slice) => [slice[slice.length - 1]]);
  next = mappedReplace(next, /([¿¡])\s*,\s*/g, (_m, slice) => [slice[0]]);
  next = mappedReplace(next, /^\s*,\s*/g, () => []);
  return next;
}

function ensureSpanishOpeningMarks(sentence: readonly MappedChar[]): MappedChar[] {
  const text = mappedToString(sentence).trim();
  if (!text) return [...sentence];

  const endsQuestion = /\?+$/.test(text) || /\?!+$/.test(text);
  const endsExclamation = /!+$/.test(text) && !endsQuestion;

  const prefix: MappedChar[] = [];
  if (endsQuestion && !text.includes("¿")) {
    prefix.push({ ch: "¿", start: -1, end: -1 });
  }
  if (endsExclamation && !text.includes("¡")) {
    prefix.push({ ch: "¡", start: -1, end: -1 });
  }

  return prefix.length > 0 ? [...prefix, ...sentence] : [...sentence];
}

function buildMappedSpeechChars(rawText: string, lang?: string): MappedChar[] {
  if (!rawText) return [];

  // 0. Normaliza CRLF/CR a LF conservando rango original
  let chars: MappedChar[] = [];
  for (let i = 0; i < rawText.length; i++) {
    const ch = rawText[i];
    if (ch === "\r") {
      if (rawText[i + 1] === "\n") {
        chars.push({ ch: "\n", start: i, end: i + 2 });
        i++;
      } else {
        chars.push({ ch: "\n", start: i, end: i + 1 });
      }
    } else {
      chars.push({ ch, start: i, end: i + 1 });
    }
  }

  // 1. Cercas de bloques de código: conserva el contenido interno sin las marcas ```
  chars = mappedReplace(chars, /```[^\n]*\n?([\s\S]*?)```/g, (m, slice) => {
    const full = mappedToString(slice);
    const firstNewline = full.indexOf("\n");
    const contentStart = firstNewline !== -1 ? firstNewline + 1 : 3;
    const contentEnd = slice.length - 3;
    if (contentEnd <= contentStart) return [];
    const expected = m[1];
    const candidate = slice.slice(contentStart, contentEnd);
    if (mappedToString(candidate) === expected) {
      return candidate;
    }
    const idx = full.indexOf(expected, 3);
    return idx !== -1 ? slice.slice(idx, idx + expected.length) : candidate;
  });

  // 2. Imágenes Markdown ![alt](url) -> alt
  chars = mappedReplace(chars, /!\[([^\]]*)\]\([^)]*\)/g, (m, slice) => {
    return slice.slice(2, 2 + m[1].length);
  });

  // 3. Enlaces Markdown [texto](url) -> texto, y enlaces de referencia [texto][ref] -> texto
  chars = mappedReplace(chars, /\[([^\]]+)\]\([^)]*\)/g, (m, slice) => {
    return slice.slice(1, 1 + m[1].length);
  });
  chars = mappedReplace(chars, /\[([^\]]+)\]\[[^\]]*\]/g, (m, slice) => {
    return slice.slice(1, 1 + m[1].length);
  });

  // 4. Enlaces wiki [[Carpeta/Nota|Alias]] -> Alias, [[Carpeta/Nota]] -> Nota
  chars = mappedReplace(chars, /\[\[([^\]]+)\]\]/g, (m, slice) => {
    const inner = m[1];
    const trimmed = inner.trim();
    if (!trimmed) return [];

    const innerSlice = slice.slice(2, 2 + inner.length);
    const pipeIndex = inner.indexOf("|");
    if (pipeIndex !== -1) {
      const afterPipe = inner.slice(pipeIndex + 1);
      const aliasTrimmed = afterPipe.trim();
      if (aliasTrimmed) {
        const leadingSpaces = afterPipe.length - afterPipe.trimStart().length;
        const start = pipeIndex + 1 + leadingSpaces;
        return innerSlice.slice(start, start + aliasTrimmed.length);
      }
      const beforePipe = inner.slice(0, pipeIndex);
      const targetTrimmed = beforePipe.trim();
      const lastSlash = targetTrimmed.lastIndexOf("/");
      const noteName = lastSlash !== -1 ? targetTrimmed.slice(lastSlash + 1).trim() : targetTrimmed;
      const idx = beforePipe.lastIndexOf(noteName);
      return idx !== -1 ? innerSlice.slice(idx, idx + noteName.length) : [];
    }

    const parts = trimmed.split("/").filter(Boolean);
    const noteName = parts.length > 0 ? parts[parts.length - 1] : trimmed;
    const idx = inner.lastIndexOf(noteName);
    return idx !== -1 ? innerSlice.slice(idx, idx + noteName.length) : innerSlice;
  });

  // 5. Código en línea `codigo` -> codigo
  chars = mappedReplace(chars, /`([^`\n]+)`/g, (m, slice) => {
    return slice.slice(1, 1 + m[1].length);
  });

  // 6. Reglas por línea (encabezados, citas, listas, checkboxes, separadores)
  const rawLines = splitMappedLines(chars);
  const processedLines: { chars: MappedChar[]; isBlockBoundary: boolean }[] = rawLines.map(line => {
    const lineStr = mappedToString(line);
    if (/^\s{0,3}(?:[-*_]\s*){3,}$/.test(lineStr)) {
      return { chars: [], isBlockBoundary: false };
    }

    let current = [...line];
    let isBlockBoundary = false;

    const headingMatch = /^\s{0,3}#{1,6}\s+/.exec(mappedToString(current));
    if (headingMatch) {
      current = current.slice(headingMatch[0].length);
      isBlockBoundary = true;
    }

    const quoteMatch = /^\s{0,3}>\s?/.exec(mappedToString(current));
    if (quoteMatch) {
      current = current.slice(quoteMatch[0].length);
      isBlockBoundary = true;
    }

    const taskMatch = /^\s*[-*+]\s+\[[ xX]\]\s+/.exec(mappedToString(current));
    if (taskMatch) {
      current = current.slice(taskMatch[0].length);
      isBlockBoundary = true;
    } else {
      const bulletMatch = /^\s*[-*+]\s+/.exec(mappedToString(current));
      if (bulletMatch) {
        current = current.slice(bulletMatch[0].length);
        isBlockBoundary = true;
      }
    }

    // Casillas sueltas dentro de la línea
    current = mappedReplace(current, /\[[ xX]\]\s+/g, () => []);

    // 7. Énfasis y tachado
    current = mappedReplace(current, /\*\*\*([^*\n]+)\*\*\*/g, (m, s) => s.slice(3, 3 + m[1].length));
    current = mappedReplace(current, /___([^_\n]+)___/g, (m, s) => s.slice(3, 3 + m[1].length));
    current = mappedReplace(current, /\*\*([^*\n]+)\*\*/g, (m, s) => s.slice(2, 2 + m[1].length));
    current = mappedReplace(current, /__([^_\n]+)__/g, (m, s) => s.slice(2, 2 + m[1].length));
    current = mappedReplace(current, /~~([^~\n]+)~~/g, (m, s) => s.slice(2, 2 + m[1].length));
    current = mappedReplace(current, /\*([^*\n]+)\*/g, (m, s) => s.slice(1, 1 + m[1].length));
    current = mappedReplace(current, /(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, (m, s) => {
      const prefixLen = m[1].length;
      return [...s.slice(0, prefixLen), ...s.slice(prefixLen + 1, prefixLen + 1 + m[2].length)];
    });

    // Incisos y paréntesis en pausas suaves con comas
    current = normalizeParentheticals(current);

    // Normaliza espacios múltiples y recorta extremos
    current = mappedReplace(current, /[ \t]{2,}/g, () => syntheticChars(" "));
    current = trimMapped(current);

    if (current.length > 0 && isBlockBoundary && !hasClosingPunctuation(mappedToString(current))) {
      current.push({ ch: ".", start: -1, end: -1 });
    }

    return { chars: current, isBlockBoundary };
  });

  // Reconstruye párrafos asegurando \n\n en encabezados, ítems de lista y citas
  const joined: MappedChar[] = [];
  for (let i = 0; i < processedLines.length; i++) {
    const line = processedLines[i];
    if (line.chars.length === 0) {
      if (joined.length > 0 && joined[joined.length - 1].ch !== "\n") {
        joined.push({ ch: "\n", start: -1, end: -1 });
      }
      if (
        joined.length > 0 &&
        !(joined.length >= 2 && joined[joined.length - 1].ch === "\n" && joined[joined.length - 2].ch === "\n")
      ) {
        joined.push({ ch: "\n", start: -1, end: -1 });
      }
      continue;
    }

    if (joined.length > 0) {
      if (line.isBlockBoundary) {
        while (joined.length > 0 && joined[joined.length - 1].ch === "\n") {
          joined.pop();
        }
        joined.push({ ch: "\n", start: -1, end: -1 }, { ch: "\n", start: -1, end: -1 });
      } else if (joined[joined.length - 1].ch !== "\n") {
        joined.push({ ch: "\n", start: -1, end: -1 });
      }
    }

    for (let j = 0; j < line.chars.length; j++) {
      joined.push(line.chars[j]);
    }

    if (line.isBlockBoundary && i < processedLines.length - 1) {
      joined.push({ ch: "\n", start: -1, end: -1 }, { ch: "\n", start: -1, end: -1 });
    }
  }

  // Colapsa 3+ saltos de línea a \n\n
  let normalized = mappedReplace(joined, /\n{3,}/g, () => syntheticChars("\n\n"));
  normalized = trimMapped(normalized);

  // Refuerzo de signos de apertura ¿ / ¡ en español por oración
  if (isSpanishLang(lang)) {
    const paragraphs = splitMappedParagraphs(normalized);
    const finalChars: MappedChar[] = [];
    for (let pIdx = 0; pIdx < paragraphs.length; pIdx++) {
      const para = paragraphs[pIdx];
      const paraLines = splitMappedLines(para.chars);
      for (let lIdx = 0; lIdx < paraLines.length; lIdx++) {
        const sentences = splitMappedSentences(paraLines[lIdx]);
        for (let sIdx = 0; sIdx < sentences.length; sIdx++) {
          const updated = ensureSpanishOpeningMarks(sentences[sIdx]);
          if (sIdx > 0) finalChars.push({ ch: " ", start: -1, end: -1 });
          for (let k = 0; k < updated.length; k++) finalChars.push(updated[k]);
        }
        if (lIdx < paraLines.length - 1) {
          finalChars.push({ ch: "\n", start: -1, end: -1 });
        }
      }
      if (pIdx < paragraphs.length - 1) {
        finalChars.push({ ch: "\n", start: -1, end: -1 }, { ch: "\n", start: -1, end: -1 });
      }
    }
    return finalChars;
  }

  return normalized;
}

function splitMappedParagraphs(chars: readonly MappedChar[]): { chars: MappedChar[] }[] {
  const text = mappedToString(chars);
  const out: { chars: MappedChar[] }[] = [];
  const regex = /\n{2,}/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    const slice = trimMapped(chars.slice(lastIndex, match.index));
    if (slice.length > 0) {
      out.push({ chars: slice });
    }
    lastIndex = match.index + match[0].length;
  }
  const tail = trimMapped(chars.slice(lastIndex));
  if (tail.length > 0) {
    out.push({ chars: tail });
  }
  return out;
}

function splitMappedByRegex(chars: readonly MappedChar[], separator: RegExp): MappedChar[][] {
  const flags = separator.flags.includes("g") ? separator.flags : `${separator.flags}g`;
  const regex = new RegExp(separator.source, flags);
  const text = mappedToString(chars);
  const parts: MappedChar[][] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    if (match[0].length === 0) {
      regex.lastIndex++;
      continue;
    }
    const slice = trimMapped(chars.slice(lastIndex, match.index));
    if (slice.length > 0) {
      parts.push(slice);
    }
    lastIndex = match.index + match[0].length;
  }

  const tail = trimMapped(chars.slice(lastIndex));
  if (tail.length > 0) {
    parts.push(tail);
  }
  return parts;
}

function splitMappedSentences(chars: readonly MappedChar[]): MappedChar[][] {
  return splitMappedByRegex(chars, /(?<=[.!?…])\s+/g);
}

function splitMappedSentenceClauses(
  sentence: readonly MappedChar[],
  maxLength: number
): MappedChar[][] {
  const result: MappedChar[][] = [];
  const clauses = splitMappedByRegex(sentence, /(?<=[,;:])\s+/g);

  for (const clause of clauses) {
    if (clause.length <= maxLength) {
      result.push(clause);
      continue;
    }

    const words = splitMappedByRegex(clause, /\s+/g);
    let current: MappedChar[] = [];
    for (const word of words) {
      if (word.length > maxLength) {
        if (current.length > 0) {
          result.push(current);
          current = [];
        }
        for (let i = 0; i < word.length; i += maxLength) {
          result.push(word.slice(i, i + maxLength));
        }
        continue;
      }
      if (current.length === 0) {
        current = [...word];
      } else if (current.length + 1 + word.length <= maxLength) {
        current = [...current, { ch: " ", start: -1, end: -1 }, ...word];
      } else {
        result.push(current);
        current = [...word];
      }
    }
    if (current.length > 0) result.push(current);
  }

  return result;
}

function extractOriginalRange(
  chars: readonly MappedChar[],
  baseOffset: number
): { start: number; end: number } {
  let minStart = Number.POSITIVE_INFINITY;
  let maxEnd = -1;
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (c.start >= 0 && c.end >= c.start) {
      if (c.start < minStart) minStart = c.start;
      if (c.end > maxEnd) maxEnd = c.end;
    }
  }
  if (!Number.isFinite(minStart) || maxEnd < 0) {
    return { start: baseOffset, end: baseOffset };
  }
  return {
    start: baseOffset + minStart,
    end: baseOffset + maxEnd,
  };
}

/**
 * Convierte enlaces wiki, sintaxis Markdown y marcadores visuales en texto limpio
 * apto para lectura en voz alta, preservando puntuación, prosodia y saltos de párrafo.
 */
export function prepareTextForSpeech(rawText: string, lang = "es"): string {
  const mapped = buildMappedSpeechChars(rawText, lang);
  return mappedToString(mapped).trim();
}

/**
 * Segmenta el texto original en oraciones individuales (o cláusulas si superan `maxSentenceLength`)
 * con pausas prosódicas diferenciadas y coordenadas exactas en el texto fuente.
 */
export function buildSpeechSegmentsWithOffsets(
  rawText: string,
  options: SpeechSegmentationOptions = {}
): SpeechSegment[] {
  if (!rawText || !rawText.trim()) return [];

  const baseOffset = options.baseOffset ?? 0;
  const lang = options.lang ?? "es";
  const limit = Math.max(40, Math.floor(options.maxSentenceLength ?? TTS_MAX_SENTENCE_LENGTH));

  const mapped = buildMappedSpeechChars(rawText, lang);
  if (mapped.length === 0) return [];

  const paragraphs = splitMappedParagraphs(mapped);
  const segments: SpeechSegment[] = [];

  for (const paragraph of paragraphs) {
    const lines = splitMappedLines(paragraph.chars);
    for (let lIdx = 0; lIdx < lines.length; lIdx++) {
      const lineChars = trimMapped(lines[lIdx]);
      if (lineChars.length === 0) continue;

      const isParagraphEnd = lIdx === lines.length - 1;
      const sentences = splitMappedSentences(lineChars);

      for (let sIdx = 0; sIdx < sentences.length; sIdx++) {
        const sentence = trimMapped(sentences[sIdx]);
        if (sentence.length === 0) continue;

        const isLastSentenceInBlock = isParagraphEnd && sIdx === sentences.length - 1;
        const endPauseMs = isLastSentenceInBlock ? TTS_LONG_PAUSE_MS : TTS_MEDIUM_PAUSE_MS;

        const subChunks = splitMappedSentenceClauses(sentence, limit);
        for (let k = 0; k < subChunks.length; k++) {
          const sub = trimMapped(subChunks[k]);
          const text = mappedToString(sub).trim();
          if (!text) continue;
          const range = extractOriginalRange(sub, baseOffset);
          const isLastSub = k === subChunks.length - 1;
          segments.push({
            text,
            pauseAfterMs: isLastSub ? endPauseMs : TTS_SHORT_PAUSE_MS,
            start: range.start,
            end: range.end,
          });
        }
      }
    }
  }

  return segments;
}

/**
 * Divide texto limpio en fragmentos por oración sin exceder `maxChunkLength`,
 * evitando cortes de buffer en motores TTS nativos.
 */
export function splitSpeechChunks(cleanText: string, maxChunkLength = 400): string[] {
  const trimmed = cleanText.trim();
  if (!trimmed) return [];

  const limit = Math.max(40, Math.floor(maxChunkLength));
  const paragraphs = trimmed.split(/\n+/).map(p => p.trim()).filter(Boolean);
  const chunks: string[] = [];

  for (const paragraph of paragraphs) {
    const sentences = paragraph.split(/(?<=[.!?…])\s+/).map(s => s.trim()).filter(Boolean);

    for (const sentence of sentences) {
      if (sentence.length <= limit) {
        chunks.push(sentence);
        continue;
      }

      const subChars = splitMappedSentenceClauses(syntheticChars(sentence), limit);
      for (const sub of subChars) {
        const text = mappedToString(sub).trim();
        if (text) chunks.push(text);
      }
    }
  }

  return chunks;
}
