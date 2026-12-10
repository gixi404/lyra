import test from "node:test";
import assert from "node:assert/strict";
import { isSpellcheckableFile } from "../src/utils/noteName.ts";
import {
  adjustSpellErrorsForTextChange,
  buildParagraphSegments,
  extractContextSnippet,
  findSpellErrorAtOffset,
  replaceAllExactWordOccurrences,
  type SpellError,
} from "../src/utils/spellcheck.ts";

test("isSpellcheckableFile enables prose extensions and disables code/config extensions", () => {
  assert.equal(isSpellcheckableFile("nota.txt"), true);
  assert.equal(isSpellcheckableFile("apuntes.md"), true);
  assert.equal(isSpellcheckableFile("readme.MARKDOWN"), true);
  assert.equal(isSpellcheckableFile("main.rs"), false);
  assert.equal(isSpellcheckableFile("app.ts"), false);
  assert.equal(isSpellcheckableFile("config.json"), false);
  assert.equal(isSpellcheckableFile("settings.toml"), false);
  assert.equal(isSpellcheckableFile("script.py"), false);
  assert.equal(isSpellcheckableFile(null), false);
});

test("findSpellErrorAtOffset locates error containing caret or right-click offset", () => {
  const errors: SpellError[] = [
    { start: 5, end: 11, word: "palbra" },
    { start: 20, end: 24, word: "wrld" },
  ];

  assert.equal(findSpellErrorAtOffset(errors, 4), null);
  assert.deepEqual(findSpellErrorAtOffset(errors, 5), errors[0]);
  assert.deepEqual(findSpellErrorAtOffset(errors, 8), errors[0]);
  assert.deepEqual(findSpellErrorAtOffset(errors, 11), errors[0]);
  assert.equal(findSpellErrorAtOffset(errors, 12), null);
  assert.deepEqual(findSpellErrorAtOffset(errors, 22), errors[1]);
});

test("buildParagraphSegments merges overlapping search highlights and spell errors cleanly", () => {
  const paragraph = "Hola palbra mundo";
  const paraStart = 10;
  const spellErrors: SpellError[] = [{ start: 15, end: 21, word: "palbra" }];
  const search = {
    queryLength: 3,
    matchIndices: [17], // "lbr" inside "palbra"
    currentIndex: 0,
  };

  const segments = buildParagraphSegments(paragraph, paraStart, search, spellErrors);
  assert.ok(segments !== null);
  assert.equal(
    segments.map(s => s.text).join(""),
    paragraph
  );

  assert.deepEqual(segments, [
    { text: "Hola ", search: null, spellError: null },
    { text: "pa", search: null, spellError: spellErrors[0] },
    { text: "lbr", search: "active", spellError: spellErrors[0] },
    { text: "a", search: null, spellError: spellErrors[0] },
    { text: " mundo", search: null, spellError: null },
  ]);
});

test("adjustSpellErrorsForTextChange shifts errors after insertion and deletion before debounce", () => {
  const prevText = "Hola palbra wrld";
  const prevErrors: SpellError[] = [
    { start: 5, end: 11, word: "palbra" },
    { start: 12, end: 16, word: "wrld" },
  ];

  // Inserción antes del primer error ("Hola " -> "Hola muy ")
  const afterInsert = "Hola muy palbra wrld";
  const shiftedInsert = adjustSpellErrorsForTextChange(prevText, afterInsert, prevErrors);
  assert.deepEqual(shiftedInsert, [
    { start: 9, end: 15, word: "palbra" },
    { start: 16, end: 20, word: "wrld" },
  ]);
  assert.equal(afterInsert.slice(shiftedInsert[0].start, shiftedInsert[0].end), "palbra");
  assert.equal(afterInsert.slice(shiftedInsert[1].start, shiftedInsert[1].end), "wrld");

  // Borrado antes del primer error ("Hola " -> "Ho ")
  const afterDelete = "Ho palbra wrld";
  const shiftedDelete = adjustSpellErrorsForTextChange(prevText, afterDelete, prevErrors);
  assert.deepEqual(shiftedDelete, [
    { start: 3, end: 9, word: "palbra" },
    { start: 10, end: 14, word: "wrld" },
  ]);

  // Edición sobre el primer error lo descarta y desplaza solo el segundo
  const afterWordEdit = "Hola palabra wrld";
  const afterEdit = adjustSpellErrorsForTextChange(prevText, afterWordEdit, prevErrors);
  assert.deepEqual(afterEdit, [
    { start: 13, end: 17, word: "wrld" },
  ]);
});

test("replaceAllExactWordOccurrences replaces only whole-word exact matches", () => {
  const input = "palbra, otra palbra y palbras no se toca, palbra.";
  const { nextText, count } = replaceAllExactWordOccurrences(input, "palbra", "palabra");
  assert.equal(count, 3);
  assert.equal(nextText, "palabra, otra palabra y palbras no se toca, palabra.");
});

test("extractContextSnippet trims and adds ellipses around match", () => {
  const text = "Este es un texto suficientemente largo para probar el snippet de palbra en medio de una oración completa.";
  const idx = text.indexOf("palbra");
  const snippet = extractContextSnippet(text, idx, idx + 6, 12);
  assert.ok(snippet.startsWith("…"));
  assert.ok(snippet.endsWith("…"));
  assert.ok(snippet.includes("palbra"));
});

test("countExactWordOccurrences counts whole-word matches only", async () => {
  const { countExactWordOccurrences } = await import("../src/utils/spellcheck.ts");
  assert.equal(countExactWordOccurrences("hola hola, holas ahola hola", "hola"), 3);
  assert.equal(countExactWordOccurrences("una sola vez", "sola"), 1);
  assert.equal(countExactWordOccurrences("nada", "otra"), 0);
});

test("LruCache: hit, promotion, eviction of oldest and invalidation", async () => {
  const { LruCache, suggestionCacheKey } = await import("../src/utils/suggestionCache.ts");
  const cache = new LruCache<string[]>(3);
  cache.set("a", ["1"]);
  cache.set("b", ["2"]);
  cache.set("c", ["3"]);
  assert.deepEqual(cache.get("a"), ["1"]);
  assert.deepEqual(cache.keys(), ["b", "c", "a"]);
  cache.set("d", ["4"]);
  assert.equal(cache.get("b"), undefined);
  assert.deepEqual(cache.keys(), ["c", "a", "d"]);
  assert.equal(cache.size, 3);
  cache.clear();
  assert.equal(cache.size, 0);
  assert.equal(suggestionCacheKey("es", "  Hola "), "es:hola");
});
