import assert from "node:assert/strict";
import test from "node:test";
import { en, es } from "../src/i18n/index.ts";
import {
  computeLineAndMatchRange,
  groupSearchMatches,
  resolveVisibleFolderPath,
  splitSnippetByCharOffsets,
  type SearchMatch,
} from "../src/utils/globalSearch.ts";
import { setVisibleNameForPath } from "../src/utils/visibleNames.ts";

function installMockLocalStorage(): void {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(globalThis, "window", {
    value: { localStorage: mockStorage },
    configurable: true,
    writable: true,
  });
}

test("resolves noteVisibleNames and folderVisibleNames including special chars (: and /)", () => {
  installMockLocalStorage();

  setVisibleNameForPath("Proyectos", "folder", "Proyectos: 2026");
  setVisibleNameForPath("Proyectos/Ideas", "folder", "Ideas / Borradores");
  setVisibleNameForPath("Proyectos/Ideas/Reunion_ 10_00.md", "file", "Reunión: 10/00.md");

  assert.equal(
    resolveVisibleFolderPath("Proyectos/Ideas/Reunion_ 10_00.md"),
    "Proyectos: 2026 / Ideas / Borradores"
  );

  const rawMatches: SearchMatch[] = [
    {
      relativePath: "Proyectos/Ideas/Reunion_ 10_00.md",
      fileName: "Reunion_ 10_00.md",
      lineNumber: 3,
      matchStart: 10,
      matchEnd: 17,
      snippet: "Notas del proyecto",
    },
  ];

  // Search term "10/00" only exists in visible title, not physical filename
  const groups = groupSearchMatches(
    rawMatches,
    "10/00",
    ["Proyectos/Ideas/Reunion_ 10_00.md"]
  );

  assert.equal(groups.length, 1);
  assert.equal(groups[0].displayTitle, "Reunión: 10/00");
  assert.equal(groups[0].displayFolder, "Proyectos: 2026 / Ideas / Borradores");
  assert.equal(groups[0].matches[0].lineNumber, 0);
  assert.equal(groups[0].matches[0].snippet, "Reunión: 10/00");
  assert.equal(groups[0].matches.length, 2);
});

test("groups matches by note and caps visible matches per note", () => {
  installMockLocalStorage();

  const rawMatches: SearchMatch[] = [
    { relativePath: "a.md", fileName: "a.md", lineNumber: 1, matchStart: 0, matchEnd: 4, snippet: "hola uno" },
    { relativePath: "b.md", fileName: "b.md", lineNumber: 2, matchStart: 0, matchEnd: 4, snippet: "hola dos" },
    { relativePath: "a.md", fileName: "a.md", lineNumber: 4, matchStart: 0, matchEnd: 4, snippet: "hola tres" },
    { relativePath: "a.md", fileName: "a.md", lineNumber: 7, matchStart: 0, matchEnd: 4, snippet: "hola cuatro" },
    { relativePath: "a.md", fileName: "a.md", lineNumber: 9, matchStart: 0, matchEnd: 4, snippet: "hola cinco" },
    { relativePath: "a.md", fileName: "a.md", lineNumber: 12, matchStart: 0, matchEnd: 4, snippet: "hola seis" },
  ];

  const groups = groupSearchMatches(rawMatches, "hola", [], 3);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].relativePath, "a.md");
  assert.equal(groups[0].matches.length, 3);
  assert.equal(groups[0].totalMatches, 5);
  assert.equal(groups[1].relativePath, "b.md");
  assert.equal(groups[1].matches.length, 1);
  assert.equal(groups[1].totalMatches, 1);
});

test("splitSnippetByCharOffsets and computeLineAndMatchRange handle UTF-8 and line offsets", () => {
  const parts = splitSnippetByCharOffsets("🚀 Programación en Lyra", 2, 14);
  assert.equal(parts.before, "🚀 ");
  assert.equal(parts.match, "Programación");
  assert.equal(parts.after, " en Lyra");

  const doc = "Línea uno\nSegunda línea con Arquitectura\nTercera";
  const range = computeLineAndMatchRange(doc, 2, "arquitectura");
  assert.equal(doc.slice(range.start, range.end), "Arquitectura");
});

test("globalSearch and shortcuts.globalSearch i18n keys match between es and en", () => {
  const esGlobalKeys = Object.keys(es.globalSearch).sort();
  const enGlobalKeys = Object.keys(en.globalSearch).sort();
  assert.deepEqual(enGlobalKeys, esGlobalKeys);

  for (const key of esGlobalKeys) {
    const esVal = es.globalSearch[key as keyof typeof es.globalSearch];
    const enVal = en.globalSearch[key as keyof typeof en.globalSearch];
    assert.ok(esVal.trim().length > 0, `es.globalSearch.${key} must not be empty`);
    assert.ok(enVal.trim().length > 0, `en.globalSearch.${key} must not be empty`);
  }

  assert.ok(es.preferences.shortcuts.globalSearch.trim().length > 0);
  assert.ok(en.preferences.shortcuts.globalSearch.trim().length > 0);
});

test("computeLineAndMatchRange and groupSearchMatches handle Windows CRLF and backslashes", () => {
  installMockLocalStorage();

  const crlfDoc = "Primera línea\r\nSegunda línea con Objetivo\r\nTercera línea";
  const range = computeLineAndMatchRange(crlfDoc, 2, "objetivo");
  assert.equal(crlfDoc.slice(range.start, range.end), "Objetivo");

  const rawMatches: SearchMatch[] = [
    {
      relativePath: "Proyectos/Nota.md",
      fileName: "Nota.md",
      lineNumber: 2,
      matchStart: 18,
      matchEnd: 26,
      snippet: "Segunda línea con Objetivo",
    },
  ];

  // activeFiles with Windows backslash must merge cleanly with slash relativePath
  const groups = groupSearchMatches(rawMatches, "nota", ["Proyectos\\Nota.md"]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].relativePath, "Proyectos/Nota.md");
  assert.equal(groups[0].matches.length, 2);
});
