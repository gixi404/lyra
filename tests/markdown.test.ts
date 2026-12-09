import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseMarkdown, parseInlines, sanitizeMarkdownUrl } from "../src/utils/markdown.ts";
import { buildMarkdownPrintPayload, MARKDOWN_PRINT_CSS } from "../src/utils/markdownPrintHtml.ts";
import { isMarkdownFile } from "../src/utils/noteName.ts";
import { displayFolderName, displayNoteName, exportPdfBaseName } from "../src/utils/visibleNames.ts";
import { isTextInsertionChange } from "../src/utils/caretParticles.ts";
import { PERSISTENT_KEYS } from "../src/utils/persistentPreferences.ts";

test("isMarkdownFile identifies .md and .markdown files", () => {
  assert.equal(isMarkdownFile("nota.md"), true);
  assert.equal(isMarkdownFile("carpeta/SUBNOTA.MD"), true);
  assert.equal(isMarkdownFile("doc.markdown"), true);
  assert.equal(isMarkdownFile("carpeta/guia.MARKDOWN"), true);
  assert.equal(isMarkdownFile("nota.txt"), false);
  assert.equal(isMarkdownFile("config.json"), false);
  assert.equal(isMarkdownFile(undefined), false);
  assert.equal(isMarkdownFile(""), false);
});

test("parseMarkdown parses headings, lists, blockquotes, code blocks, tables, and hr", () => {
  const md = [
    "# Título principal",
    "## Subtítulo",
    "",
    "Párrafo con **negrita**, *cursiva*, ***ambos*** y `código`.",
    "",
    "- Elemento 1",
    "- Elemento 2",
    "  1. Subelemento",
    "",
    "> Una cita importante",
    "",
    "```ts",
    "const x = 42;",
    "```",
    "",
    "| Nombre | Rol |",
    "| :--- | ---: |",
    "| Lyra | Editor |",
    "",
    "---",
  ].join("\n");

  const blocks = parseMarkdown(md);
  assert.equal(blocks[0].type, "heading");
  if (blocks[0].type === "heading") assert.equal(blocks[0].level, 1);

  assert.equal(blocks[1].type, "heading");
  if (blocks[1].type === "heading") assert.equal(blocks[1].level, 2);

  assert.equal(blocks[2].type, "paragraph");
  if (blocks[2].type === "paragraph") {
    const types = blocks[2].inlines.map(n => n.type);
    assert.ok(types.includes("bold"));
    assert.ok(types.includes("italic"));
    assert.ok(types.includes("bold_italic"));
    assert.ok(types.includes("code"));
  }

  assert.equal(blocks[3].type, "list");
  if (blocks[3].type === "list") {
    assert.equal(blocks[3].ordered, false);
    assert.equal(blocks[3].items.length, 2);
    assert.equal(blocks[3].items[1].children?.[0].type, "list");
  }

  assert.equal(blocks[4].type, "blockquote");
  assert.equal(blocks[5].type, "code_block");
  if (blocks[5].type === "code_block") {
    assert.equal(blocks[5].language, "ts");
    assert.equal(blocks[5].code, "const x = 42;");
  }

  assert.equal(blocks[6].type, "table");
  if (blocks[6].type === "table") {
    assert.equal(blocks[6].headers.length, 2);
    assert.deepEqual(blocks[6].alignments, ["left", "right"]);
    assert.equal(blocks[6].rows.length, 1);
  }

  assert.equal(blocks[7].type, "hr");
});

test("sanitizeMarkdownUrl and parseInlines block dangerous HTML and unsafe URLs", () => {
  assert.equal(sanitizeMarkdownUrl("https://example.com/docs"), "https://example.com/docs");
  assert.equal(sanitizeMarkdownUrl("mailto:test@example.com"), "mailto:test@example.com");
  assert.equal(sanitizeMarkdownUrl("javascript:alert(1)"), null);
  assert.equal(sanitizeMarkdownUrl("data:text/html,<script>alert(1)</script>"), null);
  assert.equal(sanitizeMarkdownUrl("vbscript:msgbox(1)"), null);

  const inlines = parseInlines(
    '<script>alert(1)</script> [click](javascript:alert(1)) [ok](https://lyra.app)'
  );
  const links = inlines.filter(n => n.type === "link");
  assert.equal(links.length, 1);
  if (links[0].type === "link") {
    assert.equal(links[0].url, "https://lyra.app/");
  }
  const textContent = inlines
    .filter(n => n.type === "text")
    .map(n => (n.type === "text" ? n.value : ""))
    .join("");
  assert.ok(textContent.includes("<script>alert(1)</script>"));
  assert.ok(textContent.includes("click"));
});

test("buildMarkdownPrintPayload renders shared Markdown HTML with preview classes, typography, and A4 print CSS", () => {
  const md = [
    "# Título principal ñ áéíóú 🚀",
    "## Subtítulo",
    "",
    "Párrafo con **negrita**, *cursiva*, ***ambos***, ~~tachado~~, `código` y [enlace](https://lyra.app).",
    "",
    "- Elemento 1",
    "- Elemento 2",
    "  1. Subelemento",
    "",
    "> Una cita importante",
    "",
    "```ts",
    "const x = 42;",
    "```",
    "",
    "| Nombre | Rol |",
    "| :--- | ---: |",
    "| Lyra | Editor |",
    "",
    "---",
  ].join("\n");

  const { headHtml, bodyHtml } = buildMarkdownPrintPayload(md, {
    fontClass: "font-inter",
    fontSize: "18px",
    letterSpacing: 1,
  });

  assert.ok(headHtml.includes("@page"), "Expected @page A4 rule in print head");
  assert.ok(MARKDOWN_PRINT_CSS.includes("size: A4"));
  assert.ok(MARKDOWN_PRINT_CSS.includes("break-after: avoid"));
  assert.ok(MARKDOWN_PRINT_CSS.includes("break-inside: avoid"));

  assert.ok(bodyHtml.includes("font-inter"));
  assert.ok(bodyHtml.includes("font-size:18px"));
  assert.ok(bodyHtml.includes("letter-spacing:1px"));
  assert.ok(bodyHtml.includes("text-gray-800"));

  assert.ok(bodyHtml.includes("<h1"));
  assert.ok(bodyHtml.includes("border-b border-gray-200 pb-1.5"));
  assert.ok(bodyHtml.includes("Título principal ñ áéíóú 🚀"));
  assert.ok(bodyHtml.includes("<strong"));
  assert.ok(bodyHtml.includes("<em"));
  assert.ok(bodyHtml.includes("<del"));
  assert.ok(bodyHtml.includes("<code"));
  assert.ok(bodyHtml.includes('href="https://lyra.app/"'));
  assert.ok(bodyHtml.includes("<blockquote"));
  assert.ok(bodyHtml.includes("<pre"));
  assert.ok(bodyHtml.includes("<table"));
  assert.ok(bodyHtml.includes("text-right"));
  assert.ok(bodyHtml.includes("<hr"));
});

test("buildMarkdownPrintPayload escapes dangerous HTML, blocks unsafe links, and adds no automatic title", () => {
  const { bodyHtml } = buildMarkdownPrintPayload(
    "# Mi título\n\n<script>alert(1)</script> [bad](javascript:alert(1))",
    { fontClass: "font-duo", fontSize: "16px", letterSpacing: 0 }
  );

  assert.equal(bodyHtml.match(/Mi título/g)?.length, 1);
  assert.ok(!bodyHtml.includes("<script>"));
  assert.ok(bodyHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(!bodyHtml.includes("javascript:alert(1)"));

  const emptyDoc = buildMarkdownPrintPayload("", {
    fontClass: "font-duo",
    fontSize: "16px",
    letterSpacing: 0,
  });
  assert.ok(!emptyDoc.bodyHtml.includes("Documento vacío"));
});

test("displayNoteName respects showExtensions toggle while displayFolderName stays unaffected", () => {
  assert.equal(displayNoteName("Notas.md", false), "Notas");
  assert.equal(displayNoteName("Notas.txt", false), "Notas");
  assert.equal(displayNoteName("config.json", false), "config.json");

  assert.equal(displayNoteName("Notas.md", true), "Notas.md");
  assert.equal(displayNoteName("Notas.txt", true), "Notas.txt");
  assert.equal(displayNoteName("config.json", true), "config.json");

  assert.equal(displayFolderName("Proyectos"), "Proyectos");
  assert.equal(displayFolderName(""), "Lyra");
});

test("exportPdfBaseName strips extension regardless of show-file-extension preference", () => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const makeWindow = (showExt: string) => ({
    localStorage: {
      getItem: (k: string) => (k === "show-file-extension" ? showExt : null),
    },
  });

  try {
    (globalThis as { window?: unknown }).window = makeWindow("false");
    assert.equal(exportPdfBaseName("Notas.md"), "Notas");
    assert.equal(exportPdfBaseName("Guia.markdown"), "Guia");
    assert.equal(exportPdfBaseName("Borrador.txt"), "Borrador");
    assert.equal(exportPdfBaseName("config.json"), "config");

    (globalThis as { window?: unknown }).window = makeWindow("true");
    assert.equal(exportPdfBaseName("Notas.md"), "Notas");
    assert.equal(exportPdfBaseName("Guia.markdown"), "Guia");
    assert.equal(exportPdfBaseName("Borrador.txt"), "Borrador");
    assert.equal(exportPdfBaseName("config.json"), "config");
  } finally {
    (globalThis as { window?: unknown }).window = prevWindow;
  }

  const menuCode = fs.readFileSync(new URL("../src/components/MenuFile.tsx", import.meta.url), "utf8");
  assert.ok(menuCode.includes("exportPdfBaseName(fileName)"), "MenuFile must use exportPdfBaseName for PDF output");
});

test("isTextInsertionChange triggers only for insertions and rejects deletions/cuts", () => {
  assert.equal(isTextInsertionChange("hola", "hola!", "insertText"), true);
  assert.equal(isTextInsertionChange("hola", "hola\n", "insertLineBreak"), true);
  assert.equal(isTextInsertionChange("hola", "hola mundo", "insertFromPaste"), true);
  assert.equal(isTextInsertionChange("hola", "á", "insertCompositionText"), true);
  assert.equal(isTextInsertionChange("seleccion larga", "x", "insertText"), true);

  assert.equal(isTextInsertionChange("hola", "hol", "deleteContentBackward"), false);
  assert.equal(isTextInsertionChange("hola", "ola", "deleteContentForward"), false);
  assert.equal(isTextInsertionChange("hola mundo", "hola", "deleteByCut"), false);
  assert.equal(isTextInsertionChange("hola", "hol"), false);
  assert.equal(isTextInsertionChange("hola", "hola", "insertText"), false);
});

test("show-file-extension and caret-particles are registered in persistentPreferences", () => {
  assert.ok(PERSISTENT_KEYS.includes("show-file-extension"));
  assert.ok(PERSISTENT_KEYS.includes("caret-particles"));

  const prefsCode = fs.readFileSync(
    new URL("../src/utils/persistentPreferences.ts", import.meta.url),
    "utf8"
  );
  assert.ok(prefsCode.includes('"show-file-extension"?: string | boolean'));
  assert.ok(prefsCode.includes('"caret-particles"?: string | boolean'));
});

test("MarkdownPreview applies useScrollSpeed to its scroll container", () => {
  const previewCode = fs.readFileSync(
    new URL("../src/components/MarkdownPreview.tsx", import.meta.url),
    "utf8"
  );
  assert.ok(previewCode.includes("useScrollSpeed(activeRef)"));
});
