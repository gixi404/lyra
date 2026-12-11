import test from "node:test";
import assert from "node:assert/strict";
import {
  adjustWikiLinksForEdit,
  buildActiveWikiLinkDisplaySpans,
  buildWikiLinkDisplaySpans,
  detectOpenWikiLink,
  extractWikiLinks,
  filterVisibleNoteFiles,
  findActiveWikiLinkAtOffset,
  findWikiLinkAtOffset,
  formatWikiLinkInsertion,
  isHiddenInternalFile,
  parseMarkdownWithWikiLinks,
  resolveWikiLinkTarget,
  searchWikiLinkCandidates,
  serializeWikiLinks,
} from "../src/utils/wikiLinks.ts";
import { buildParagraphSegments } from "../src/utils/spellcheck.ts";
import { parseInlines } from "../src/utils/markdown.ts";

test("detectOpenWikiLink detects active [[query on current line only", () => {
  assert.deepEqual(detectOpenWikiLink("Ver [[", 6), {
    start: 4,
    end: 6,
    query: "",
  });

  assert.deepEqual(detectOpenWikiLink("Ver [[Hoja de r", 15), {
    start: 4,
    end: 15,
    query: "Hoja de r",
  });

  assert.deepEqual(detectOpenWikiLink("[[Uno]] y [[Dos", 15), {
    start: 10,
    end: 15,
    query: "Dos",
  });

  assert.equal(detectOpenWikiLink("Ver [[Cerrada]]", 15), null);
  assert.equal(detectOpenWikiLink("Ver [[Primera\nSegunda", 21), null);
  assert.equal(detectOpenWikiLink("Ver [[Nota|Alias", 16), null);
  assert.equal(detectOpenWikiLink("Ver [[Nota", 2), null);
});

test("extractWikiLinks and findWikiLinkAtOffset parse target and optional alias", () => {
  const text = "Inicio [[Ideas]] medio [[Proyectos/Ruta|Mi Ruta]] fin [[]] [[ |x]]";
  const links = extractWikiLinks(text);

  assert.equal(links.length, 2);
  assert.deepEqual(links[0], {
    start: 7,
    end: 16,
    raw: "[[Ideas]]",
    target: "Ideas",
    alias: null,
  });
  assert.deepEqual(links[1], {
    start: 23,
    end: 49,
    raw: "[[Proyectos/Ruta|Mi Ruta]]",
    target: "Proyectos/Ruta",
    alias: "Mi Ruta",
  });

  assert.equal(findWikiLinkAtOffset(text, 7)?.target, "Ideas");
  assert.equal(findWikiLinkAtOffset(text, 12)?.target, "Ideas");
  assert.equal(findWikiLinkAtOffset(text, 16)?.target, "Ideas");
  assert.equal(findWikiLinkAtOffset(text, 17), null);
  assert.equal(findWikiLinkAtOffset(text, 30)?.alias, "Mi Ruta");
});

test("filterVisibleNoteFiles excludes internal hidden files", () => {
  const files = [
    "Ideas.md",
    ".gdrive_manifest_123.json",
    ".lyra_preferences.json",
    ".preferences.json",
    "Trabajo/.lyra_archive_state.json",
    "Trabajo/Plan.txt",
  ];

  assert.equal(isHiddenInternalFile(".gdrive_manifest_123.json"), true);
  assert.equal(isHiddenInternalFile("Trabajo/.hidden.md"), true);
  assert.equal(isHiddenInternalFile("Trabajo/Plan.txt"), false);

  assert.deepEqual(filterVisibleNoteFiles(files), ["Ideas.md", "Trabajo/Plan.txt"]);
});

test("searchWikiLinkCandidates ranks exact, prefix, and substring and disambiguates duplicates", () => {
  const files = [
    ".lyra_preferences.json",
    "Subnota.md",
    "Nota.md",
    "Notario.txt",
    "Trabajo/Diario.md",
    "Personal/Diario.txt",
  ];

  const ranked = searchWikiLinkCandidates("nota", files);
  assert.deepEqual(
    ranked.map(c => [c.title, c.matchKind]),
    [
      ["Nota", "exact"],
      ["Notario", "prefix"],
      ["Subnota", "substring"],
    ]
  );
  assert.equal(formatWikiLinkInsertion(ranked[0]), "[[Nota]]");

  const dupes = searchWikiLinkCandidates("diario", files);
  assert.equal(dupes.length, 2);
  assert.deepEqual(
    dupes.map(c => c.insertTarget).sort(),
    ["Personal/Diario", "Trabajo/Diario"]
  );
});

test("resolveWikiLinkTarget handles extensions, case-insensitivity, folders, and ambiguity", () => {
  const files = [
    "Ideas.md",
    "Notas.txt",
    "Trabajo/Resumen.md",
    "Personal/Resumen.txt",
    "config.json",
  ];

  assert.equal(resolveWikiLinkTarget("ideas", files).file, "Ideas.md");
  assert.equal(resolveWikiLinkTarget("IDEAS.MD", files).file, "Ideas.md");
  assert.equal(resolveWikiLinkTarget("notas", files).file, "Notas.txt");
  assert.equal(resolveWikiLinkTarget("config.json", files).file, "config.json");
  assert.equal(resolveWikiLinkTarget("Personal/Resumen", files).file, "Personal/Resumen.txt");
  assert.equal(
    resolveWikiLinkTarget("Resumen", files, "Trabajo/Otra.md").file,
    "Trabajo/Resumen.md"
  );
  assert.equal(resolveWikiLinkTarget("Inexistente", files).file, null);
});

test("parseInlines parses [[target]] and [[target|alias]] alongside standard links", () => {
  const nodes = parseInlines("Ver [[Ideas]] y [[Proyectos/Plan|El Plan]] o [web](https://example.com).");
  assert.deepEqual(nodes, [
    { type: "text", value: "Ver " },
    { type: "wiki_link", target: "Ideas", label: "Ideas" },
    { type: "text", value: " y " },
    { type: "wiki_link", target: "Proyectos/Plan", label: "El Plan" },
    { type: "text", value: " o " },
    { type: "link", label: [{ type: "text", value: "web" }], url: "https://example.com/" },
    { type: "text", value: "." },
  ]);
});

test("buildWikiLinkDisplaySpans and buildParagraphSegments align 1:1 with delimiters and labels", () => {
  const text = "Ver [[Ideas]] y [[Carpeta/Plan|El Plan]] hoy.";
  const links = extractWikiLinks(text);

  // Caret outside links (at offset 0): delimiters are not editing
  const restingSpans = buildWikiLinkDisplaySpans(links, 0, 0);
  const restingSegs = buildParagraphSegments(text, 0, null, [], restingSpans);
  assert.ok(restingSegs !== null);
  assert.equal(restingSegs.map(s => s.text).join(""), text);
  assert.deepEqual(
    restingSegs.filter(s => s.wikiLink).map(s => [s.text, s.wikiLink?.role, s.wikiLink?.isEditing]),
    [
      ["[[", "delimiter", false],
      ["Ideas", "label", false],
      ["]]", "delimiter", false],
      ["[[Carpeta/Plan|", "delimiter", false],
      ["El Plan", "label", false],
      ["]]", "delimiter", false],
    ]
  );

  // Caret inside first link (at offset 7): first link is editing, second is resting
  const editingSpans = buildWikiLinkDisplaySpans(links, 7, 7);
  const editingSegs = buildParagraphSegments(text, 0, null, [], editingSpans);
  assert.ok(editingSegs !== null);
  assert.deepEqual(
    editingSegs.filter(s => s.wikiLink).map(s => [s.text, s.wikiLink?.isEditing]),
    [
      ["[[", true],
      ["Ideas", true],
      ["]]", true],
      ["[[Carpeta/Plan|", false],
      ["El Plan", false],
      ["]]", false],
    ]
  );
});

test("parseMarkdownWithWikiLinks and serializeWikiLinks round-trip cleanly", () => {
  const raw = "Ver [[Ideas]] y [[Proyectos/Hoja de ruta|Hoja de ruta]] hoy.";
  const parsed = parseMarkdownWithWikiLinks(raw);

  assert.equal(parsed.cleanText, "Ver Ideas y Hoja de ruta hoy.");
  assert.deepEqual(parsed.links, [
    { start: 4, end: 9, target: "Ideas", label: "Ideas" },
    { start: 12, end: 24, target: "Proyectos/Hoja de ruta", label: "Hoja de ruta" },
  ]);

  assert.equal(serializeWikiLinks(parsed.cleanText, parsed.links), raw);
  assert.equal(findActiveWikiLinkAtOffset(parsed.links, 6)?.target, "Ideas");
  assert.equal(findActiveWikiLinkAtOffset(parsed.links, 9, false), null);
  assert.equal(findActiveWikiLinkAtOffset(parsed.links, 9, true)?.target, "Ideas");

  const spans = buildActiveWikiLinkDisplaySpans(parsed.links);
  assert.equal(spans.length, 2);
  assert.equal(spans[0].role, "label");
});

import { setVisibleNameForPath } from "../src/utils/visibleNames.ts";

function installMockLocalStorageForWikiLinks(): void {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "window", {
    value: {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, String(v)); },
        removeItem: (k: string) => { store.delete(k); },
      },
    },
    configurable: true,
    writable: true,
  });
}

test("adjustWikiLinksForEdit shifts, preserves, and drops ranges cleanly", () => {
  const parsed = parseMarkdownWithWikiLinks("Ver [[Ideas]] y [[Plan]] hoy.");
  // cleanText: "Ver Ideas y Plan hoy."
  // links: Ideas [4, 9), Plan [12, 16)

  // Insert 4 chars ("Por ") before first link -> both shift by +4
  const afterPrefix = "Por Ver Ideas y Plan hoy.";
  const shifted = adjustWikiLinksForEdit(parsed.cleanText, afterPrefix, parsed.links);
  assert.deepEqual(shifted, [
    { start: 8, end: 13, target: "Ideas", label: "Ideas" },
    { start: 16, end: 20, target: "Plan", label: "Plan" },
  ]);
  assert.equal(serializeWikiLinks(afterPrefix, shifted), "Por Ver [[Ideas]] y [[Plan]] hoy.");

  // Edit after first link and before second link (" y " -> " con ") -> only second shifts (+2)
  const afterMiddle = "Ver Ideas con Plan hoy.";
  const middleAdjusted = adjustWikiLinksForEdit(parsed.cleanText, afterMiddle, parsed.links);
  assert.deepEqual(middleAdjusted, [
    { start: 4, end: 9, target: "Ideas", label: "Ideas" },
    { start: 14, end: 18, target: "Plan", label: "Plan" },
  ]);

  // Delete last char inside "Ideas" ("Ideas" -> "Idea") -> drops first link, shifts second (-1)
  const afterDeleteInside = "Ver Idea y Plan hoy.";
  const droppedFirst = adjustWikiLinksForEdit(parsed.cleanText, afterDeleteInside, parsed.links);
  assert.deepEqual(droppedFirst, [
    { start: 11, end: 15, target: "Plan", label: "Plan" },
  ]);
  assert.equal(serializeWikiLinks(afterDeleteInside, droppedFirst), "Ver Idea y [[Plan]] hoy.");
});

test("wikiLinks resolve visible names (noteVisibleNames), special chars, Windows separators and accents", () => {
  installMockLocalStorageForWikiLinks();
  setVisibleNameForPath("Proyectos/Reunion_1000.md", "file", "Reunión: 10/00.md");

  const files = ["Proyectos/Reunion_1000.md", "Diseño.md"];

  const candidates = searchWikiLinkCandidates("reunion: 10/00", files);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].filePath, "Proyectos/Reunion_1000.md");
  assert.equal(candidates[0].title, "Reunión: 10/00");

  assert.equal(resolveWikiLinkTarget("Reunión: 10/00", files).file, "Proyectos/Reunion_1000.md");
  assert.equal(resolveWikiLinkTarget("reunion: 10/00", files).file, "Proyectos/Reunion_1000.md");
  assert.equal(resolveWikiLinkTarget("Proyectos\\Reunion_1000", files).file, "Proyectos/Reunion_1000.md");
  assert.equal(resolveWikiLinkTarget("diseno", files).file, "Diseño.md");
});
