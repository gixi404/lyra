import assert from "node:assert/strict";
import test from "node:test";
import { en, es } from "../src/i18n/index.ts";
import {
  buildSpeechSegmentsWithOffsets,
  prepareTextForSpeech,
  splitSpeechChunks,
  TTS_LONG_PAUSE_MS,
  TTS_MEDIUM_PAUSE_MS,
  TTS_SHORT_PAUSE_MS,
} from "../src/utils/ttsText.ts";

test("prepareTextForSpeech strips wiki links, markdown links, and formatting while preserving punctuation and paragraph boundaries", () => {
  const raw = [
    "# Título principal",
    "",
    "Visita [[Carpeta/Nota Ejemplo]] y [[Otra Nota]] o [[Docs/Guia|la guía]].",
    "También revisa [este enlace](https://example.com) y **texto en negrita** con __subrayado__ y `codigo_interno`.",
    "",
    "- [ ] Tarea pendiente",
    "- *Elemento* de lista",
    "* Otro elemento con _cursiva_",
    "> Cita importante.",
  ].join("\n");

  const cleaned = prepareTextForSpeech(raw);

  assert.equal(
    cleaned,
    [
      "Título principal.",
      "",
      "Visita Nota Ejemplo y Otra Nota o la guía.",
      "También revisa este enlace y texto en negrita con subrayado y codigo_interno.",
      "",
      "Tarea pendiente.",
      "",
      "Elemento de lista.",
      "",
      "Otro elemento con cursiva.",
      "",
      "Cita importante.",
    ].join("\n")
  );
});

test("prepareTextForSpeech preserves snake_case identifiers and handles code blocks", () => {
  const raw = "Usa `my_var_name` o my_other_var.\n```ts\nconst x = 1;\n```";
  const cleaned = prepareTextForSpeech(raw);
  assert.equal(cleaned, "Usa my_var_name o my_other_var.\nconst x = 1;");
});

test("prepareTextForSpeech preserves prosody marks, converts parentheticals, and inserts missing Spanish opening marks", () => {
  const raw = "Cómo estás? Qué alegría! El sistema (en su versión local) funciona —sin duda— muy bien...";
  const cleanedEs = prepareTextForSpeech(raw, "es");
  assert.equal(
    cleanedEs,
    "¿Cómo estás? ¡Qué alegría! El sistema, en su versión local, funciona, sin duda, muy bien..."
  );

  const alreadyMarked = "¿Vienes hoy? ¡Genial!";
  assert.equal(prepareTextForSpeech(alreadyMarked, "es"), alreadyMarked);

  const english = "Are you ready? Great!";
  assert.equal(prepareTextForSpeech(english, "en"), "Are you ready? Great!");
});

test("buildSpeechSegmentsWithOffsets keeps individual sentences separate and assigns differentiated pauses", () => {
  const raw = [
    "# Encabezado",
    "",
    "Primera oración. Segunda pregunta? Tercera exclamación!",
    "",
    "Esto es una cláusula inicial bastante larga para superar el límite, seguida de una segunda cláusula también extensa con detalles adicionales sobre la lectura; y finalmente una tercera cláusula que cierra la oración completa.",
  ].join("\n");

  const segments = buildSpeechSegmentsWithOffsets(raw, { lang: "es" });

  // Encabezado -> pausa larga (650 ms)
  assert.equal(segments[0].text, "Encabezado.");
  assert.equal(segments[0].pauseAfterMs, TTS_LONG_PAUSE_MS);

  // Tres oraciones en el mismo párrafo: nunca se fusionan
  assert.equal(segments[1].text, "Primera oración.");
  assert.equal(segments[1].pauseAfterMs, TTS_MEDIUM_PAUSE_MS);

  assert.equal(segments[2].text, "¿Segunda pregunta?");
  assert.equal(segments[2].pauseAfterMs, TTS_MEDIUM_PAUSE_MS);

  assert.equal(segments[3].text, "¡Tercera exclamación!");
  assert.equal(segments[3].pauseAfterMs, TTS_LONG_PAUSE_MS);

  // Oración larga (> 180 chars) dividida en cláusulas con pausa breve (180 ms)
  const clauseSegments = segments.slice(4);
  assert.ok(clauseSegments.length >= 2);
  for (let i = 0; i < clauseSegments.length - 1; i++) {
    assert.equal(clauseSegments[i].pauseAfterMs, TTS_SHORT_PAUSE_MS);
  }
  assert.equal(clauseSegments[clauseSegments.length - 1].pauseAfterMs, TTS_LONG_PAUSE_MS);
});

test("buildSpeechSegmentsWithOffsets splits short sentences on commas, semicolons, and colons for real PCM pauses", () => {
  const raw = "Hola, mundo; esto funciona: claro. Siguiente frase.";
  const segments = buildSpeechSegmentsWithOffsets(raw, { lang: "es" });

  assert.equal(segments.length, 5);
  assert.deepEqual(
    segments.map(s => ({ text: s.text, pauseAfterMs: s.pauseAfterMs })),
    [
      { text: "Hola,", pauseAfterMs: TTS_SHORT_PAUSE_MS },
      { text: "mundo;", pauseAfterMs: TTS_SHORT_PAUSE_MS },
      { text: "esto funciona:", pauseAfterMs: TTS_SHORT_PAUSE_MS },
      { text: "claro.", pauseAfterMs: TTS_MEDIUM_PAUSE_MS },
      { text: "Siguiente frase.", pauseAfterMs: TTS_LONG_PAUSE_MS },
    ]
  );
  assert.equal(raw.slice(segments[0].start, segments[0].end), "Hola,");
  assert.equal(raw.slice(segments[1].start, segments[1].end), "mundo;");
});

test("buildSpeechSegmentsWithOffsets computes exact original offsets across Markdown syntax and baseOffset", () => {
  const prefix = "Texto previo ignorado.\n\n";
  const selection =
    "# Título\n\nVisita [[Carpeta/Nota|la guía]] y **sonríe**? Segunda frase.";
  const baseOffset = prefix.length;

  const segments = buildSpeechSegmentsWithOffsets(selection, { baseOffset, lang: "es" });
  assert.equal(segments.length, 3);

  const fullDoc = prefix + selection;

  assert.equal(segments[0].text, "Título.");
  assert.equal(fullDoc.slice(segments[0].start, segments[0].end), "Título");

  assert.equal(segments[1].text, "¿Visita la guía y sonríe?");
  assert.equal(
    fullDoc.slice(segments[1].start, segments[1].end),
    "Visita [[Carpeta/Nota|la guía]] y **sonríe**?"
  );

  assert.equal(segments[2].text, "Segunda frase.");
  assert.equal(fullDoc.slice(segments[2].start, segments[2].end), "Segunda frase.");
});

test("splitSpeechChunks returns empty array for blank text and splits long text by sentence", () => {
  assert.deepEqual(splitSpeechChunks("   \n\t "), []);

  const text = [
    "Primera oración corta. Segunda oración corta. Tercera oración un poco más larga para probar.",
    "Cuarta oración en otro párrafo. Quinta oración final.",
  ].join("\n\n");

  const chunks = splitSpeechChunks(text, 75);
  assert.ok(chunks.length >= 3);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 75, `Chunk exceeded limit: ${chunk.length}`);
    assert.ok(chunk.length > 0);
  }
  assert.ok(chunks[0].includes("Primera oración corta."));
});

test("splitSpeechChunks handles oversized single sentence without dropping words", () => {
  const longSentence = Array.from({ length: 20 }, (_, i) => `palabra${i}`).join(" ") + ".";
  const chunks = splitSpeechChunks(longSentence, 50);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 50);
  }
  assert.equal(chunks.join(" "), longSentence);
});

test("es and en dictionaries have exact parity for tts keys", () => {
  const esTtsKeys = Object.keys(es.tts).sort();
  const enTtsKeys = Object.keys(en.tts).sort();
  assert.deepEqual(enTtsKeys, esTtsKeys);

  for (const key of esTtsKeys) {
    const esVal = es.tts[key as keyof typeof es.tts];
    const enVal = en.tts[key as keyof typeof en.tts];
    if (typeof esVal === "string" && typeof enVal === "string") {
      assert.ok(esVal.trim().length > 0, `es.tts.${key} must not be empty`);
      assert.ok(enVal.trim().length > 0, `en.tts.${key} must not be empty`);
    } else if (typeof esVal === "object" && typeof enVal === "object" && esVal && enVal) {
      assert.deepEqual(Object.keys(enVal).sort(), Object.keys(esVal).sort());
    } else {
      assert.fail(`Mismatched type for tts.${key}`);
    }
  }

  assert.ok(es.preferences.tabs.voice.trim().length > 0);
  assert.ok(en.preferences.tabs.voice.trim().length > 0);
});
