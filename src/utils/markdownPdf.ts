import { invoke } from "@tauri-apps/api/core";
import { buildMarkdownPrintPayload, type MarkdownPrintOptions } from "./markdownPrintHtml.ts";

export interface ExportMarkdownPdfOptions extends MarkdownPrintOptions {
  content: string;
  outputPath: string;
}

/**
 * Exports a Markdown document to PDF by rendering the shared preview AST/HTML/CSS
 * inside an isolated temporary WebView and invoking the native WebView print engine.
 */
export async function exportMarkdownToPdf(options: ExportMarkdownPdfOptions): Promise<void> {
  const { headHtml, bodyHtml } = buildMarkdownPrintPayload(options.content, {
    fontClass: options.fontClass,
    fontSize: options.fontSize,
    letterSpacing: options.letterSpacing,
  });

  await invoke("export_markdown_pdf", {
    headHtml,
    bodyHtml,
    outputPath: options.outputPath,
  });
}
