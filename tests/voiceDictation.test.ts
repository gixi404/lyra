import assert from "node:assert/strict";
import test from "node:test";
import { translate } from "../src/i18n/index.ts";
import {
  computeDictationRangeReplacement,
  computeDownloadPercent,
  extractVoiceErrorCode,
  formatDictationInsertion,
  formatModelSizeMb,
  getOtherVoiceLang,
  getVoiceErrorI18nKey,
  isVoiceToggleShortcut,
  resolveInitialVoiceLang,
} from "../src/utils/voiceDictation.ts";

test("formatDictationInsertion adds smart spacing around cursor", () => {
  assert.equal(formatDictationInsertion("", 0, 0, "  hola mundo "), "hola mundo");
  assert.equal(formatDictationInsertion("Hola", 4, 4, "mundo"), " mundo");
  assert.equal(formatDictationInsertion("Hola ", 5, 5, "mundo"), "mundo");
  assert.equal(formatDictationInsertion("Hola\n", 5, 5, "mundo"), "mundo");
  assert.equal(formatDictationInsertion("(hola)", 1, 1, "buenos"), "buenos ");
  assert.equal(formatDictationInsertion("Hola mundo.", 5, 5, "nuevo"), "nuevo ");
  assert.equal(formatDictationInsertion("Hola,mundo", 5, 5, "querido"), " querido ");
  assert.equal(formatDictationInsertion("Hola", 4, 4, "   "), "");
});

test("resolveInitialVoiceLang respects saved choice and falls back to app language", () => {
  assert.equal(resolveInitialVoiceLang("en", "es"), "en");
  assert.equal(resolveInitialVoiceLang("es", "en"), "es");
  assert.equal(resolveInitialVoiceLang("fr", "en-US"), "en");
  assert.equal(resolveInitialVoiceLang(null, "es-AR"), "es");
  assert.equal(resolveInitialVoiceLang(undefined, "en"), "en");
  assert.equal(getOtherVoiceLang("es"), "en");
  assert.equal(getOtherVoiceLang("en"), "es");
});

test("voice error codes map to valid es and en i18n keys", () => {
  const codes = [
    "model_not_installed",
    "no_microphone",
    "permission_denied",
    "audio_stream_error",
    "model_load_error",
    "recognition_error",
  ] as const;

  for (const code of codes) {
    const key = getVoiceErrorI18nKey(code);
    assert.equal(key, `voice.errors.${code}`);
    assert.ok(translate("es", key).length > 0);
    assert.ok(translate("en", key).length > 0);
    assert.equal(extractVoiceErrorCode(`${code}: detalle técnico`), code);
  }

  assert.equal(getVoiceErrorI18nKey("other"), "voice.errors.unknown");
  assert.equal(extractVoiceErrorCode("otro error"), null);
});

test("formatModelSizeMb and computeDownloadPercent handle edge cases", () => {
  assert.equal(formatModelSizeMb(0), "0 MB");
  assert.equal(formatModelSizeMb(39_817_833), "39.8 MB");
  assert.equal(formatModelSizeMb(41_205_931), "41.2 MB");

  assert.equal(computeDownloadPercent(undefined), 0);
  assert.equal(
    computeDownloadPercent({ lang: "es", downloaded: 50, total: 200, phase: "downloading" }),
    25
  );
  assert.equal(
    computeDownloadPercent({ lang: "es", downloaded: 300, total: 200, phase: "downloading" }),
    100
  );
});

test("computeDictationRangeReplacement updates partial range in place and finalizes cleanly", () => {
  // 1. Primer parcial después de "Hola" con cursor en 4 (antes de " fin", que ya tiene espacio)
  const p1 = computeDictationRangeReplacement("Hola fin", null, 4, 4, "buenos");
  assert.ok(p1);
  assert.equal(p1.replaceStart, 4);
  assert.equal(p1.replaceEnd, 4);
  assert.equal(p1.insertedText, " buenos");
  assert.equal(p1.nextText, "Hola buenos fin");
  assert.deepEqual(p1.nextAnchor, { start: 4, end: 11 });

  // 2. Segundo parcial reemplaza el rango [4, 11] manteniendo el resto del texto
  const p2 = computeDictationRangeReplacement(p1.nextText, p1.nextAnchor, 11, 11, "buenos días");
  assert.ok(p2);
  assert.equal(p2.replaceStart, 4);
  assert.equal(p2.replaceEnd, 11);
  assert.equal(p2.insertedText, " buenos días");
  assert.equal(p2.nextText, "Hola buenos días fin");
  assert.deepEqual(p2.nextAnchor, { start: 4, end: 16 });

  // 3. Final reemplaza el rango provisional [4, 16]
  const fin = computeDictationRangeReplacement(p2.nextText, p2.nextAnchor, 16, 16, "buenos días a todos");
  assert.ok(fin);
  assert.equal(fin.replaceStart, 4);
  assert.equal(fin.replaceEnd, 16);
  assert.equal(fin.nextText, "Hola buenos días a todos fin");

  // 4. Entrada vacía sin anchor devuelve null
  assert.equal(computeDictationRangeReplacement("Hola", null, 4, 4, "   "), null);
});

test("isVoiceToggleShortcut matches Ctrl+M / Cmd+M without Shift or Alt", () => {
  assert.equal(
    isVoiceToggleShortcut({ ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, key: "m" }),
    true
  );
  assert.equal(
    isVoiceToggleShortcut({ ctrlKey: false, metaKey: true, shiftKey: false, altKey: false, key: "M" }),
    true
  );
  assert.equal(
    isVoiceToggleShortcut({ ctrlKey: true, metaKey: false, shiftKey: true, altKey: false, key: "m" }),
    false
  );
  assert.equal(
    isVoiceToggleShortcut({ ctrlKey: true, metaKey: false, shiftKey: false, altKey: true, key: "m" }),
    false
  );
  assert.equal(
    isVoiceToggleShortcut({ ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, key: "f" }),
    false
  );
  assert.ok(translate("es", "voice.micStart").includes("Ctrl+M"));
  assert.ok(translate("en", "voice.micStart").includes("Ctrl+M"));
  assert.ok(translate("es", "preferences.shortcuts.voiceDictation").length > 0);
  assert.ok(translate("en", "preferences.shortcuts.voiceDictation").length > 0);
  assert.ok(translate("es", "editor.toolsButton").length > 0);
  assert.ok(translate("en", "editor.toolsButton").length > 0);
  assert.ok(translate("es", "editor.viewSection").length > 0);
  assert.ok(translate("en", "editor.viewSection").length > 0);
});
