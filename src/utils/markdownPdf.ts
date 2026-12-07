import type { jsPDF } from "jspdf";
import {
  parseMarkdown,
  type MarkdownAlign,
  type MarkdownBlock,
  type MarkdownInline,
} from "./markdown.ts";

const MARGIN_X = 20;
const MARGIN_TOP = 20;
const MAX_Y = 277;
const CONTENT_WIDTH = 170;

export function sanitizePdfText(str: string): string {
  return str
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/\u2022/g, "*")
    .normalize("NFC");
}

interface StyledSegment {
  text: string;
  bold: boolean;
  italic: boolean;
  code: boolean;
  url?: string;
}

function flattenInlines(
  inlines: MarkdownInline[],
  style: { bold: boolean; italic: boolean; url?: string } = { bold: false, italic: false }
): StyledSegment[] {
  const segments: StyledSegment[] = [];
  for (const node of inlines) {
    switch (node.type) {
      case "text":
        if (node.value) {
          segments.push({ text: sanitizePdfText(node.value), ...style, code: false });
        }
        break;
      case "code":
        if (node.value) {
          segments.push({
            text: sanitizePdfText(node.value),
            bold: style.bold,
            italic: style.italic,
            code: true,
            url: style.url,
          });
        }
        break;
      case "bold":
        segments.push(...flattenInlines(node.children, { ...style, bold: true }));
        break;
      case "italic":
        segments.push(...flattenInlines(node.children, { ...style, italic: true }));
        break;
      case "bold_italic":
        segments.push(...flattenInlines(node.children, { ...style, bold: true, italic: true }));
        break;
      case "strikethrough":
        segments.push(...flattenInlines(node.children, style));
        break;
      case "link":
        segments.push(...flattenInlines(node.label, { ...style, url: node.url }));
        break;
    }
  }
  return segments;
}

function applySegmentFont(doc: jsPDF, seg: StyledSegment, fontSize: number, baseColor: [number, number, number]): void {
  doc.setFontSize(seg.code ? Math.max(8.5, fontSize - 1) : fontSize);
  const family = seg.code ? "courier" : "helvetica";
  let fontStyle: "normal" | "bold" | "italic" | "bolditalic" = "normal";
  if (seg.bold && seg.italic) fontStyle = "bolditalic";
  else if (seg.bold) fontStyle = "bold";
  else if (seg.italic) fontStyle = "italic";
  doc.setFont(family, fontStyle);

  if (seg.url) {
    doc.setTextColor(2, 132, 199); // sky-600
  } else {
    doc.setTextColor(baseColor[0], baseColor[1], baseColor[2]);
  }
}

function wrapSegments(
  doc: jsPDF,
  segments: StyledSegment[],
  maxWidth: number,
  fontSize: number,
  baseColor: [number, number, number]
): StyledSegment[][] {
  const lines: StyledSegment[][] = [[]];
  let currentWidth = 0;

  for (const seg of segments) {
    applySegmentFont(doc, seg, fontSize, baseColor);
    const tokens = seg.text.split(/(\s+)/);

    for (const token of tokens) {
      if (!token) continue;
      const tokenWidth = doc.getTextWidth(token);

      if (currentWidth + tokenWidth > maxWidth && currentWidth > 0 && token.trim() !== "") {
        lines.push([]);
        currentWidth = 0;
      }

      if (currentWidth === 0 && token.trim() === "") {
        continue;
      }

      const currentLine = lines[lines.length - 1];
      const prev = currentLine[currentLine.length - 1];
      if (
        prev &&
        prev.bold === seg.bold &&
        prev.italic === seg.italic &&
        prev.code === seg.code &&
        prev.url === seg.url
      ) {
        prev.text += token;
      } else {
        currentLine.push({ ...seg, text: token });
      }
      currentWidth += tokenWidth;
    }
  }

  return lines.filter((line, idx) => line.length > 0 || idx === 0);
}

class PdfCursor {
  doc: jsPDF;
  y: number;

  constructor(doc: jsPDF, startY: number) {
    this.doc = doc;
    this.y = startY;
  }

  ensureSpace(heightNeeded: number): void {
    if (this.y + heightNeeded > MAX_Y) {
      this.doc.addPage();
      this.y = MARGIN_TOP;
    }
  }

  renderWrappedInlines(
    inlines: MarkdownInline[],
    options: {
      x: number;
      maxWidth: number;
      fontSize: number;
      lineHeight: number;
      baseColor?: [number, number, number];
      forceBold?: boolean;
      forceItalic?: boolean;
    }
  ): void {
    const baseColor = options.baseColor ?? [31, 41, 55];
    const segments = flattenInlines(inlines, {
      bold: options.forceBold ?? false,
      italic: options.forceItalic ?? false,
    });
    const lines = wrapSegments(this.doc, segments, options.maxWidth, options.fontSize, baseColor);

    for (const line of lines) {
      this.ensureSpace(options.lineHeight);
      let cursorX = options.x;
      for (const seg of line) {
        applySegmentFont(this.doc, seg, options.fontSize, baseColor);
        const w = this.doc.getTextWidth(seg.text);
        this.doc.text(seg.text, cursorX, this.y);
        if (seg.url) {
          this.doc.link(cursorX, this.y - options.fontSize * 0.35, w, options.lineHeight, {
            url: seg.url,
          });
        }
        cursorX += w;
      }
      this.y += options.lineHeight;
    }
  }

  renderBlock(block: MarkdownBlock, indent = 0): void {
    const x = MARGIN_X + indent;
    const width = Math.max(40, CONTENT_WIDTH - indent);

    switch (block.type) {
      case "heading": {
        const sizes: Record<1 | 2 | 3 | 4 | 5 | 6, number> = {
          1: 16,
          2: 14,
          3: 12.5,
          4: 11.5,
          5: 11,
          6: 10.5,
        };
        const fontSize = sizes[block.level];
        const lineHeight = fontSize * 0.45 + 1.5;
        this.y += block.level <= 2 ? 2.5 : 1.5;
        this.ensureSpace(lineHeight + 6);
        this.renderWrappedInlines(block.inlines, {
          x,
          maxWidth: width,
          fontSize,
          lineHeight,
          forceBold: true,
          baseColor: [17, 24, 39],
        });
        const lastBaselineY = this.y - lineHeight;
        if (block.level <= 2) {
          const borderY = lastBaselineY + 2.2;
          this.doc.setDrawColor(229, 231, 235);
          this.doc.setLineWidth(0.3);
          this.doc.line(x, borderY, x + width, borderY);
          this.y = borderY + 4.5;
        } else {
          this.y = lastBaselineY + lineHeight * 0.7 + 2.5;
        }
        break;
      }

      case "paragraph": {
        this.renderWrappedInlines(block.inlines, {
          x,
          maxWidth: width,
          fontSize: 10.5,
          lineHeight: 5.5,
        });
        this.y += 2.5;
        break;
      }

      case "code_block": {
        const fontSize = 9;
        const lineHeight = 4.6;
        const padX = 3;
        const padY = 3;
        this.doc.setFont("courier", "normal");
        this.doc.setFontSize(fontSize);

        const rawLines = sanitizePdfText(block.code || "").split("\n");
        const wrapped: string[] = [];
        for (const rawLine of rawLines) {
          const parts = this.doc.splitTextToSize(rawLine || " ", width - padX * 2) as string[];
          wrapped.push(...parts);
        }

        const totalHeight = wrapped.length * lineHeight + padY * 2;
        if (totalHeight <= MAX_Y - MARGIN_TOP) {
          this.ensureSpace(totalHeight + 2);
        }

        let idx = 0;
        while (idx < wrapped.length) {
          const available = MAX_Y - this.y - padY * 2;
          const maxLinesHere = Math.max(1, Math.floor(available / lineHeight));
          const slice = wrapped.slice(idx, idx + maxLinesHere);
          const boxHeight = slice.length * lineHeight + padY * 2;

          this.doc.setFillColor(243, 244, 246);
          this.doc.setDrawColor(229, 231, 235);
          this.doc.setLineWidth(0.25);
          this.doc.roundedRect(x, this.y, width, boxHeight, 1.5, 1.5, "FD");

          this.doc.setFont("courier", "normal");
          this.doc.setFontSize(fontSize);
          this.doc.setTextColor(31, 41, 55);

          let lineY = this.y + padY + lineHeight * 0.75;
          for (const codeLine of slice) {
            this.doc.text(codeLine, x + padX, lineY);
            lineY += lineHeight;
          }

          this.y += boxHeight + 2;
          idx += slice.length;
          if (idx < wrapped.length) {
            this.doc.addPage();
            this.y = MARGIN_TOP;
          }
        }
        this.y += 1.5;
        break;
      }

      case "blockquote": {
        const startY = this.y;
        const startPage = this.doc.getNumberOfPages();
        for (const child of block.blocks) {
          this.renderBlock(child, indent + 5);
        }
        const endPage = this.doc.getNumberOfPages();
        if (startPage === endPage && this.y > startY) {
          this.doc.setDrawColor(156, 163, 175);
          this.doc.setLineWidth(0.8);
          this.doc.line(x + 1.5, startY - 1, x + 1.5, this.y - 2.5);
        }
        break;
      }

      case "list": {
        block.items.forEach((item, index) => {
          const marker = block.ordered ? `${block.start + index}.` : "-";
          this.ensureSpace(5.5);
          this.doc.setFont("helvetica", "normal");
          this.doc.setFontSize(10.5);
          this.doc.setTextColor(55, 65, 81);
          this.doc.text(marker, x + 1, this.y);

          this.renderWrappedInlines(item.inlines, {
            x: x + 6,
            maxWidth: Math.max(40, width - 6),
            fontSize: 10.5,
            lineHeight: 5.5,
          });

          if (item.children) {
            for (const child of item.children) {
              this.renderBlock(child, indent + 6);
            }
          }
        });
        this.y += 2;
        break;
      }

      case "table": {
        const colCount = Math.max(1, block.headers.length);
        const colWidth = width / colCount;
        const fontSize = 9.5;
        const lineHeight = 4.6;
        const cellPad = 2;

        const drawRow = (cells: MarkdownInline[][], isHeader: boolean, alignments: MarkdownAlign[]) => {
          const wrappedCells = cells.map(cell => {
            const text = flattenInlines(cell, { bold: isHeader, italic: false })
              .map(s => s.text)
              .join("");
            this.doc.setFont("helvetica", isHeader ? "bold" : "normal");
            this.doc.setFontSize(fontSize);
            return this.doc.splitTextToSize(text || " ", colWidth - cellPad * 2) as string[];
          });

          const maxLines = Math.max(1, ...wrappedCells.map(c => c.length));
          const rowHeight = maxLines * lineHeight + cellPad * 2;
          this.ensureSpace(rowHeight);

          for (let c = 0; c < colCount; c++) {
            const cellX = x + c * colWidth;
            if (isHeader) {
              this.doc.setFillColor(243, 244, 246);
              this.doc.setDrawColor(209, 213, 219);
              this.doc.rect(cellX, this.y, colWidth, rowHeight, "FD");
            } else {
              this.doc.setDrawColor(209, 213, 219);
              this.doc.rect(cellX, this.y, colWidth, rowHeight, "S");
            }

            this.doc.setFont("helvetica", isHeader ? "bold" : "normal");
            this.doc.setFontSize(fontSize);
            this.doc.setTextColor(31, 41, 55);

            const cellLines = wrappedCells[c] ?? [""];
            const align = alignments[c] ?? null;
            let textY = this.y + cellPad + lineHeight * 0.75;
            for (const line of cellLines) {
              let textX = cellX + cellPad;
              if (align === "center") {
                textX = cellX + (colWidth - this.doc.getTextWidth(line)) / 2;
              } else if (align === "right") {
                textX = cellX + colWidth - cellPad - this.doc.getTextWidth(line);
              }
              this.doc.text(line, textX, textY);
              textY += lineHeight;
            }
          }
          this.y += rowHeight;
        };

        drawRow(block.headers, true, block.alignments);
        for (const row of block.rows) {
          drawRow(row, false, block.alignments);
        }
        this.y += 3;
        break;
      }

      case "hr": {
        this.ensureSpace(6);
        this.y += 2;
        this.doc.setDrawColor(209, 213, 219);
        this.doc.setLineWidth(0.4);
        this.doc.line(x, this.y, x + width, this.y);
        this.y += 4;
        break;
      }
    }
  }
}

/**
 * Renders a Markdown document into an existing jsPDF instance with proper
 * typography, tables, code blocks, links, and pagination.
 * Renders exclusively the document content without adding an automatic title.
 */
export function exportMarkdownToPdf(doc: jsPDF, content: string): void {
  const cursor = new PdfCursor(doc, MARGIN_TOP);
  const blocks = parseMarkdown(content || "");

  for (const block of blocks) {
    cursor.renderBlock(block);
  }
}
