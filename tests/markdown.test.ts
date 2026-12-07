import test from "node:test";
import assert from "node:assert/strict";
import { jsPDF } from "jspdf";
import { parseMarkdown, parseInlines, sanitizeMarkdownUrl } from "../src/utils/markdown.ts";
import { exportMarkdownToPdf } from "../src/utils/markdownPdf.ts";
import { isMarkdownFile } from "../src/utils/noteName.ts";
import { displayFolderName, displayNoteName } from "../src/utils/visibleNames.ts";

test("isMarkdownFile identifies .md files only", () => {
  assert.equal(isMarkdownFile("nota.md"), true);
  assert.equal(isMarkdownFile("carpeta/SUBNOTA.MD"), true);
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

test("exportMarkdownToPdf renders formatted Markdown and handles long multi-page documents", () => {
  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const longSection = Array.from(
    { length: 60 },
    (_, idx) => `Párrafo ${idx + 1} con **texto en negrita**, *cursiva* y \`código\`.`
  ).join("\n\n");

  const md = [
    "# Documento extenso",
    "",
    "| Columna A | Columna B |",
    "| --- | --- |",
    "| Valor 1 | Valor 2 |",
    "",
    "```js",
    "console.log('hola');",
    "```",
    "",
    longSection,
  ].join("\n");

  exportMarkdownToPdf(doc, md);
  assert.ok(doc.getNumberOfPages() >= 2, "Expected multi-page PDF output for long Markdown");
  const output = doc.output("arraybuffer");
  assert.ok(output.byteLength > 1000, "Expected non-empty PDF binary");
});

test("exportMarkdownToPdf renders '# Mi título' exactly once and adds no title when absent", () => {
  const docWithHeading = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const printedWithHeading: string[] = [];
  const origText1 = docWithHeading.text.bind(docWithHeading);
  docWithHeading.text = ((text: string | string[], x: number, y: number, options?: unknown) => {
    printedWithHeading.push(Array.isArray(text) ? text.join(" ") : text);
    return origText1(text, x, y, options as never);
  }) as typeof docWithHeading.text;

  exportMarkdownToPdf(docWithHeading, "# Mi título\n\nContenido del documento.");
  const titleOccurrences = printedWithHeading.filter(t => t.includes("Mi título"));
  assert.equal(titleOccurrences.length, 1);

  const docWithoutHeading = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const printedWithoutHeading: string[] = [];
  const origText2 = docWithoutHeading.text.bind(docWithoutHeading);
  docWithoutHeading.text = ((text: string | string[], x: number, y: number, options?: unknown) => {
    printedWithoutHeading.push(Array.isArray(text) ? text.join(" ") : text);
    return origText2(text, x, y, options as never);
  }) as typeof docWithoutHeading.text;

  exportMarkdownToPdf(docWithoutHeading, "Solo un párrafo.");
  assert.deepEqual(
    printedWithoutHeading.map(t => t.trim()).filter(Boolean),
    ["Solo un párrafo."]
  );
});

test("exportMarkdownToPdf places heading underlines immediately below text baseline", () => {
  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const textYs: Array<{ text: string; y: number }> = [];
  const lineYs: number[] = [];

  const origText = doc.text.bind(doc);
  doc.text = ((text: string | string[], x: number, y: number, options?: unknown) => {
    const str = Array.isArray(text) ? text.join(" ") : text;
    textYs.push({ text: str, y });
    return origText(text, x, y, options as never);
  }) as typeof doc.text;

  const origLine = doc.line.bind(doc);
  doc.line = ((x1: number, y1: number, x2: number, y2: number) => {
    if (y1 === y2) lineYs.push(y1);
    return origLine(x1, y1, x2, y2);
  }) as typeof doc.line;

  exportMarkdownToPdf(doc, "# Título H1\n\n## Subtítulo H2\n\n### Sección H3\n\nPárrafo.");

  const h1 = textYs.find(t => t.text.includes("Título H1"));
  const h2 = textYs.find(t => t.text.includes("Subtítulo H2"));
  assert.ok(h1 && h2, "Expected H1 and H2 to be rendered");
  assert.equal(lineYs.length, 2, "Expected underlines only for H1 and H2");

  const h1Gap = lineYs[0] - h1.y;
  const h2Gap = lineYs[1] - h2.y;
  assert.ok(h1Gap > 1.5 && h1Gap < 3.0, `H1 underline gap should be ~2.2mm, got ${h1Gap}`);
  assert.ok(h2Gap > 1.5 && h2Gap < 3.0, `H2 underline gap should be ~2.2mm, got ${h2Gap}`);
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
