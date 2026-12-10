import assert from "node:assert/strict";
import test from "node:test";
import { en, es, formatTranslation, getLocale, t, translate } from "../src/i18n/index.ts";
import { configStore } from "../src/store/configStore.ts";
import { formatDisplayDateTime } from "../src/utils/formatDate.ts";

function collectLeafPaths(obj: Record<string, unknown>, prefix = ""): string[] {
  const paths: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      paths.push(next);
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      paths.push(...collectLeafPaths(value as Record<string, unknown>, next));
    }
  }
  return paths.sort();
}

function getAtPath(obj: Record<string, unknown>, path: string): unknown {
  return path.split(".").reduce<unknown>((acc, part) => {
    if (acc && typeof acc === "object" && part in acc) {
      return (acc as Record<string, unknown>)[part];
    }
    return undefined;
  }, obj);
}

test("es and en dictionaries have identical non-empty leaf keys", () => {
  const esKeys = collectLeafPaths(es as unknown as Record<string, unknown>);
  const enKeys = collectLeafPaths(en as unknown as Record<string, unknown>);

  assert.deepEqual(enKeys, esKeys, "en.ts and es.ts must have exact key parity");

  for (const key of esKeys) {
    const esVal = getAtPath(es as unknown as Record<string, unknown>, key);
    const enVal = getAtPath(en as unknown as Record<string, unknown>, key);
    assert.equal(typeof esVal, "string", `es.${key} must be a string`);
    assert.equal(typeof enVal, "string", `en.${key} must be a string`);
    assert.ok((esVal as string).trim().length > 0, `es.${key} must not be empty`);
    assert.ok((enVal as string).trim().length > 0, `en.${key} must not be empty`);
  }
});

test("interpolation and pluralization work for both es and en", () => {
  assert.equal(
    translate("es", "preferences.versionReady", { version: "2.1.2", pending: "2.1.3" }),
    "Versión 2.1.2 (v2.1.3 lista)"
  );
  assert.equal(
    translate("en", "preferences.versionReady", { version: "2.1.2", pending: "2.1.3" }),
    "Version 2.1.2 (v2.1.3 ready)"
  );

  assert.equal(translate("es", "editor.wordsCount", { count: 1 }), "1 palabra");
  assert.equal(translate("es", "editor.wordsCount", { count: 5 }), "5 palabras");
  assert.equal(translate("en", "editor.wordsCount", { count: 1 }), "1 word");
  assert.equal(translate("en", "editor.wordsCount", { count: 5 }), "5 words");

  assert.equal(
    formatTranslation("{{count}} [[item|items]] for {{name}}", { count: 0, name: "Lyra" }),
    "0 items for Lyra"
  );
});

test("configStore language defaults to es and switches reactively with locale & date format", () => {
  const originalLang = configStore.getState().language;
  try {
    assert.equal(originalLang, "es");
    assert.equal(getLocale("es"), "es");
    assert.equal(getLocale("en"), "en-US");
    assert.equal(es.languages.es, "Español");
    assert.equal(es.languages.en, "English");
    assert.equal(en.languages.es, "Español");
    assert.equal(en.languages.en, "English");

    const sampleDate = new Date(2026, 11, 5, 9, 7); // Dec 05, 2026 09:07
    configStore.getState().setLanguage("es");
    assert.equal(t("common.save"), "Guardar");
    assert.equal(formatDisplayDateTime(sampleDate), "05/12/26 09:07");

    configStore.getState().setLanguage("en");
    assert.equal(configStore.getState().language, "en");
    assert.equal(t("common.save"), "Save");
    assert.equal(formatDisplayDateTime(sampleDate), "12/05/26 09:07");
  } finally {
    configStore.getState().setLanguage(originalLang);
  }
});

test("preferences tooltips exist in es and en for the four documented options", () => {
  for (const key of ["defaultEditor", "paragraphFocus", "fileExtension", "scrollSpeed"]) {
    for (const dict of [es, en]) {
      const value = getAtPath(dict as unknown as Record<string, unknown>, `preferences.tooltips.${key}`);
      assert.equal(typeof value, "string");
      assert.ok((value as string).length > 10);
    }
  }
});

test("spellcheck replace-all labels are translated", () => {
  assert.equal(es.spellcheck.replaceAllButton, "Corregir todas");
  assert.equal(en.spellcheck.replaceAllButton, "Correct all");
  assert.equal(
    formatTranslation(es.spellcheck.replaceAllCount, { count: 3 }),
    "Corregir las 3 apariciones en esta nota",
  );
  assert.equal(
    formatTranslation(en.spellcheck.replaceAllCount, { count: 3 }),
    "Correct all 3 occurrences in this note",
  );
});
