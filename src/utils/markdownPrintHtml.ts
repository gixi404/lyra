import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { twMerge } from "tailwind-merge";
import { MarkdownContent } from "./markdownRender.ts";
import { parseMarkdown } from "./markdown.ts";

export interface MarkdownPrintOptions {
  fontClass: string;
  fontSize: string;
  letterSpacing: number;
}

export interface MarkdownPrintPayload {
  headHtml: string;
  bodyHtml: string;
}

export const MARKDOWN_PRINT_CSS = `
@page {
  size: A4;
  margin: 16mm 16mm;
}
html, body {
  background: #ffffff !important;
  background-color: #ffffff !important;
  color: #1f2937 !important;
  width: 100% !important;
  height: auto !important;
  min-height: 0 !important;
  margin: 0 !important;
  padding: 0 !important;
  display: block !important;
  overflow: visible !important;
  scrollbar-gutter: auto !important;
  -webkit-print-color-adjust: exact !important;
  print-color-adjust: exact !important;
}
#lyra-export-print-container {
  display: block !important;
  width: 100%;
  background: #ffffff;
}
#lyra-export-print-container > div > *:first-child {
  margin-top: 0 !important;
}
h1, h2, h3, h4, h5, h6 {
  break-after: avoid;
  page-break-after: avoid;
}
tr, thead, pre, blockquote {
  break-inside: avoid;
  page-break-inside: avoid;
}
thead {
  display: table-header-group;
}
p, li {
  orphans: 3;
  widows: 3;
}
pre {
  white-space: pre-wrap !important;
  overflow-wrap: break-word !important;
  overflow-x: visible !important;
}
table {
  page-break-inside: auto;
}
#lyra-export-print-container div:has(> table) {
  overflow-x: visible !important;
}
@media print {
  html, body {
    background: #ffffff !important;
  }
}
`.trim();

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function collectActiveStylesHtml(): string {
  if (typeof document === "undefined") {
    return "";
  }

  const parts: string[] = [];
  const nodes = document.head.querySelectorAll('link[rel="stylesheet"], style');

  for (const node of nodes) {
    if (node.id === "lyra-bootstrap-style") continue;

    if (node.tagName === "LINK") {
      const href = node.getAttribute("href");
      if (href) {
        parts.push(`<link rel="stylesheet" href="${escapeHtmlAttr(href)}" />`);
      }
    } else if (node.tagName === "STYLE") {
      const cssText = node.textContent ?? "";
      if (cssText.trim()) {
        parts.push(`<style>${cssText.replace(/<\/style/gi, "<\\/style")}</style>`);
      }
    }
  }

  return parts.join("\n");
}

/**
 * Builds an isolated HTML/CSS print payload reusing the exact Markdown AST
 * and `MarkdownContent` React components used by `MarkdownPreview`.
 */
export function buildMarkdownPrintPayload(
  content: string,
  options: MarkdownPrintOptions
): MarkdownPrintPayload {
  const blocks = parseMarkdown(content);
  const letterSpacingValue = options.letterSpacing === 0 ? "normal" : `${options.letterSpacing}px`;

  const bodyHtml = renderToStaticMarkup(
    createElement(
      "div",
      {
        className: twMerge("w-full text-gray-800", options.fontClass),
        style: {
          boxSizing: "border-box",
          fontSize: options.fontSize,
          letterSpacing: letterSpacingValue,
        },
      },
      createElement(MarkdownContent, {
        blocks,
        isDay: true,
        emptyFallback: null,
      })
    )
  );

  const activeStyles = collectActiveStylesHtml();
  const headHtml = `${activeStyles}\n<style id="lyra-print-rules">${MARKDOWN_PRINT_CSS}</style>`;

  return { headHtml, bodyHtml };
}
