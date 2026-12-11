export type MarkdownAlign = "left" | "center" | "right" | null;

export type MarkdownInline =
  | { type: "text"; value: string }
  | { type: "bold"; children: MarkdownInline[] }
  | { type: "italic"; children: MarkdownInline[] }
  | { type: "bold_italic"; children: MarkdownInline[] }
  | { type: "strikethrough"; children: MarkdownInline[] }
  | { type: "code"; value: string }
  | { type: "link"; label: MarkdownInline[]; url: string }
  | { type: "wiki_link"; target: string; label: string };

export interface MarkdownListItem {
  inlines: MarkdownInline[];
  children?: MarkdownBlock[];
}

export type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; inlines: MarkdownInline[] }
  | { type: "paragraph"; inlines: MarkdownInline[] }
  | { type: "code_block"; language: string; code: string }
  | { type: "blockquote"; blocks: MarkdownBlock[] }
  | { type: "list"; ordered: boolean; start: number; items: MarkdownListItem[] }
  | {
      type: "table";
      headers: MarkdownInline[][];
      alignments: MarkdownAlign[];
      rows: MarkdownInline[][][];
    }
  | { type: "hr" };

const SAFE_URL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/**
 * Sanitizes a Markdown link URL, allowing only safe external protocols
 * (`http:`, `https:`, `mailto:`). Rejects `javascript:`, `data:`, `vbscript:`, etc.
 */
export function sanitizeMarkdownUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // Reject control characters or whitespace-obfuscated schemes
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return null;

  try {
    const parsed = new URL(trimmed);
    if (!SAFE_URL_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function isHorizontalRule(line: string): boolean {
  const trimmed = line.trim();
  return /^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed);
}

function matchHeading(line: string): { level: 1 | 2 | 3 | 4 | 5 | 6; text: string } | null {
  const match = line.match(/^(#{1,6})[ \t]+(.+?)[ \t]*#*$/);
  if (!match) return null;
  return {
    level: match[1].length as 1 | 2 | 3 | 4 | 5 | 6,
    text: match[2].trim(),
  };
}

function matchFenceStart(line: string): { fence: string; language: string } | null {
  const match = line.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)/);
  if (!match) return null;
  return { fence: match[1], language: match[2] ?? "" };
}

function isFenceEnd(line: string, fenceChar: string, fenceLen: number): boolean {
  const trimmed = line.trim();
  const re = new RegExp(`^${fenceChar}{${fenceLen},}$`);
  return re.test(trimmed);
}

function matchListItem(line: string): {
  indent: number;
  ordered: boolean;
  number: number;
  text: string;
} | null {
  const unordered = line.match(/^([ \t]*)[-*+][ \t]+(.*)$/);
  if (unordered) {
    return {
      indent: unordered[1].replace(/\t/g, "  ").length,
      ordered: false,
      number: 1,
      text: unordered[2],
    };
  }
  const ordered = line.match(/^([ \t]*)(\d+)[.)][ \t]+(.*)$/);
  if (ordered) {
    return {
      indent: ordered[1].replace(/\t/g, "  ").length,
      ordered: true,
      number: Number.parseInt(ordered[2], 10),
      text: ordered[3],
    };
  }
  return null;
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\" && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
      current += "|";
      i++;
    } else if (ch === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseTableSeparator(line: string): MarkdownAlign[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes("|") && !trimmed.includes("-")) return null;
  const cells = splitTableRow(trimmed);
  if (cells.length === 0) return null;

  const alignments: MarkdownAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) alignments.push("center");
    else if (right) alignments.push("right");
    else if (left) alignments.push("left");
    else alignments.push(null);
  }
  return alignments;
}

/**
 * Parses inline Markdown syntax (code, links, bold+italic, bold, italic, strikethrough, autolinks).
 * Raw HTML is kept as plain text so it is never executed.
 */
export function parseInlines(text: string): MarkdownInline[] {
  const result: MarkdownInline[] = [];
  let i = 0;

  const pushText = (val: string) => {
    if (!val) return;
    const prev = result[result.length - 1];
    if (prev && prev.type === "text") {
      prev.value += val;
    } else {
      result.push({ type: "text", value: val });
    }
  };

  while (i < text.length) {
    // Escaped character
    if (text[i] === "\\" && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!|>~]/.test(text[i + 1])) {
      pushText(text[i + 1]);
      i += 2;
      continue;
    }

    // Inline code
    if (text[i] === "`") {
      const end = text.indexOf("`", i + 1);
      if (end !== -1) {
        result.push({ type: "code", value: text.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // WikiLink: [[target]] or [[target|alias]]
    if (text.startsWith("[[", i)) {
      const closeDouble = text.indexOf("]]", i + 2);
      if (closeDouble !== -1) {
        const inner = text.slice(i + 2, closeDouble);
        if (!inner.includes("\n") && !inner.includes("\r")) {
          const pipeIdx = inner.indexOf("|");
          const target = (pipeIdx !== -1 ? inner.slice(0, pipeIdx) : inner).trim();
          const alias = pipeIdx !== -1 ? inner.slice(pipeIdx + 1).trim() : "";
          if (target.length > 0 && !target.includes("[")) {
            result.push({
              type: "wiki_link",
              target,
              label: alias || target,
            });
            i = closeDouble + 2;
            continue;
          }
        }
      }
    }

    // Link: [label](url)
    if (text[i] === "[") {
      const closeBracket = text.indexOf("]", i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = text.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          const labelText = text.slice(i + 1, closeBracket);
          const urlText = text.slice(closeBracket + 2, closeParen).trim();
          const safeUrl = sanitizeMarkdownUrl(urlText);
          if (safeUrl) {
            result.push({
              type: "link",
              label: parseInlines(labelText),
              url: safeUrl,
            });
          } else {
            // Unsafe or relative URL: render label as plain text without clickable link
            pushText(labelText || urlText);
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Bold + Italic: ***text*** or ___text___
    if (text.startsWith("***", i) || text.startsWith("___", i)) {
      const marker = text.slice(i, i + 3);
      const end = text.indexOf(marker, i + 3);
      if (end !== -1 && end > i + 3) {
        result.push({
          type: "bold_italic",
          children: parseInlines(text.slice(i + 3, end)),
        });
        i = end + 3;
        continue;
      }
    }

    // Bold: **text** or __text__
    if (text.startsWith("**", i) || text.startsWith("__", i)) {
      const marker = text.slice(i, i + 2);
      const end = text.indexOf(marker, i + 2);
      if (end !== -1 && end > i + 2) {
        result.push({
          type: "bold",
          children: parseInlines(text.slice(i + 2, end)),
        });
        i = end + 2;
        continue;
      }
    }

    // Strikethrough: ~~text~~
    if (text.startsWith("~~", i)) {
      const end = text.indexOf("~~", i + 2);
      if (end !== -1 && end > i + 2) {
        result.push({
          type: "strikethrough",
          children: parseInlines(text.slice(i + 2, end)),
        });
        i = end + 2;
        continue;
      }
    }

    // Italic: *text* or _text_
    if ((text[i] === "*" || text[i] === "_") && text[i + 1] !== " ") {
      const marker = text[i];
      const end = text.indexOf(marker, i + 1);
      if (end !== -1 && end > i + 1 && text[end - 1] !== " ") {
        result.push({
          type: "italic",
          children: parseInlines(text.slice(i + 1, end)),
        });
        i = end + 1;
        continue;
      }
    }

    // Bare autolink: https://... or http://...
    if (text.startsWith("http://", i) || text.startsWith("https://", i)) {
      const rest = text.slice(i);
      const match = rest.match(/^https?:\/\/[^\s<>()]+/);
      if (match) {
        const rawUrl = match[0].replace(/[.,;:!?]+$/, "");
        const safeUrl = sanitizeMarkdownUrl(rawUrl);
        if (safeUrl) {
          result.push({
            type: "link",
            label: [{ type: "text", value: rawUrl }],
            url: safeUrl,
          });
          i += rawUrl.length;
          continue;
        }
      }
    }

    pushText(text[i]);
    i++;
  }

  return result;
}

/**
 * Parses a Markdown string into a structured block AST.
 * Both the editor preview and PDF exporter consume this AST for consistent rendering.
 */
export function parseMarkdown(markdown: string): MarkdownBlock[] {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Skip blank lines
    if (line.trim() === "") {
      i++;
      continue;
    }

    // Fenced code block
    const fence = matchFenceStart(line);
    if (fence) {
      const fenceChar = fence.fence[0];
      const fenceLen = fence.fence.length;
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !isFenceEnd(lines[i], fenceChar, fenceLen)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++; // consume closing fence
      blocks.push({
        type: "code_block",
        language: fence.language,
        code: codeLines.join("\n"),
      });
      continue;
    }

    // Horizontal rule
    if (isHorizontalRule(line)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    // Heading
    const heading = matchHeading(line);
    if (heading) {
      blocks.push({
        type: "heading",
        level: heading.level,
        inlines: parseInlines(heading.text),
      });
      i++;
      continue;
    }

    // Blockquote
    if (/^[ \t]*>/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^[ \t]*>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^[ \t]*>[ \t]?/, ""));
        i++;
      }
      blocks.push({
        type: "blockquote",
        blocks: parseMarkdown(quoteLines.join("\n")),
      });
      continue;
    }

    // Table (header row + separator row)
    if (i + 1 < lines.length && line.includes("|")) {
      const alignments = parseTableSeparator(lines[i + 1]);
      if (alignments) {
        const headers = splitTableRow(line).map(cell => parseInlines(cell));
        i += 2;
        const rows: MarkdownInline[][][] = [];
        while (i < lines.length && lines[i].trim() !== "" && lines[i].includes("|")) {
          const rowCells = splitTableRow(lines[i]).map(cell => parseInlines(cell));
          rows.push(rowCells);
          i++;
        }
        blocks.push({
          type: "table",
          headers,
          alignments,
          rows,
        });
        continue;
      }
    }

    // List (ordered or unordered)
    const firstItem = matchListItem(line);
    if (firstItem) {
      const ordered = firstItem.ordered;
      const start = firstItem.number;
      const baseIndent = firstItem.indent;
      const items: MarkdownListItem[] = [];

      while (i < lines.length) {
        const item = matchListItem(lines[i]);
        if (!item) break;
        if (item.indent < baseIndent) break;
        if (item.indent === baseIndent && item.ordered !== ordered) break;

        if (item.indent > baseIndent) {
          // Collect nested list lines
          const nestedLines: string[] = [];
          while (i < lines.length) {
            const sub = matchListItem(lines[i]);
            if (!sub || sub.indent <= baseIndent) break;
            nestedLines.push(lines[i]);
            i++;
          }
          const lastItem = items[items.length - 1];
          if (lastItem) {
            lastItem.children = parseMarkdown(nestedLines.join("\n"));
          }
          continue;
        }

        items.push({ inlines: parseInlines(item.text) });
        i++;
      }

      blocks.push({
        type: "list",
        ordered,
        start,
        items,
      });
      continue;
    }

    // Paragraph (collect consecutive non-block lines)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (cur.trim() === "") break;
      if (
        matchFenceStart(cur) ||
        isHorizontalRule(cur) ||
        matchHeading(cur) ||
        /^[ \t]*>/.test(cur) ||
        matchListItem(cur)
      ) {
        break;
      }
      if (i + 1 < lines.length && cur.includes("|") && parseTableSeparator(lines[i + 1])) {
        break;
      }
      paraLines.push(cur);
      i++;
    }

    if (paraLines.length > 0) {
      blocks.push({
        type: "paragraph",
        inlines: parseInlines(paraLines.join(" ")),
      });
    }
  }

  return blocks;
}
