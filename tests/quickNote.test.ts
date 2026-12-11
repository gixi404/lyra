import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  formatQuickNoteTimestamp,
  generateQuickNoteFileName,
  generateQuickNoteNames,
  openMainFromQuickNoteFlow,
  sanitizeQuickNoteTitle,
} from "../src/utils/quickNote.ts";
import { displayNoteName, setVisibleNameForPath } from "../src/utils/visibleNames.ts";
import {
  DEFAULT_QUICK_NOTE_SHORTCUT,
  QUICK_NOTE_SHORTCUT_STORAGE_KEY,
  formatShortcutForDisplay,
  formatShortcutForGlobalShortcut,
  formatShortcutForGnome,
  formatShortcutForXdgPortal,
  getStoredQuickNoteShortcut,
  isValidShortcut,
  resetStoredQuickNoteShortcut,
  setStoredQuickNoteShortcut,
  shortcutFromKeyboardEvent,
} from "../src/utils/quickNoteShortcut.ts";
import { PERSISTENT_KEYS } from "../src/utils/persistentPreferences.ts";
import { en, es } from "../src/i18n/index.ts";

function installMockStorage(): void {
  const store = new Map<string, string>();
  (globalThis as unknown as { window: unknown }).window = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); },
    },
  };
}

test("formatQuickNoteTimestamp formats local date as HH:MM DD/MM/AA (24h, 2-digit year)", () => {
  const sample = new Date(2026, 2, 11, 12, 5); // 2026-03-11 12:05
  assert.equal(formatQuickNoteTimestamp(sample), "12:05 11/03/26");

  const late = new Date(2026, 11, 5, 22, 35); // 2026-12-05 22:35
  assert.equal(formatQuickNoteTimestamp(late), "22:35 05/12/26");
});

test("sanitizeQuickNoteTitle extracts first 3 words, strips punctuation and forbidden chars", () => {
  assert.equal(
    sanitizeQuickNoteTitle("  ## ¡Comprar, leche; pan: huevos mañana! "),
    "Comprar leche pan"
  );
  assert.equal(
    sanitizeQuickNoteTitle("Ideas: proyecto/nuevo? *2026*\nMás texto debajo"),
    "Ideas proyecto nuevo"
  );
  assert.equal(sanitizeQuickNoteTitle("... ::: ???"), "");
  assert.equal(sanitizeQuickNoteTitle("CON"), "");
  assert.equal(sanitizeQuickNoteTitle("lpt1"), "");
});

test("generateQuickNoteNames produces <3 words> <HH:MM> <DD/MM/AA>.<ext> visible title without creating subfolders on disk", () => {
  installMockStorage();
  const now = new Date(2026, 2, 11, 12, 5); // 12:05 11/03/26

  const first = generateQuickNoteNames("Comprar, leche y pan: urgente", [], {
    extension: ".md",
    now,
  });
  assert.equal(first.visibleFileName, "Comprar leche y 12:05 11/03/26.md");
  assert.ok(!first.physicalFileName.includes("/") && !first.physicalFileName.includes("\\"), "must target workspace root without subfolders");
  assert.ok(!first.physicalFileName.includes(":"), "physical filename must remain safe on Windows/POSIX");
  assert.ok(first.physicalFileName.endsWith(".md"));

  setVisibleNameForPath(first.physicalFileName, "file", first.visibleFileName);
  assert.equal(displayNoteName(first.physicalFileName), "Comprar leche y 12:05 11/03/26");

  const collision = generateQuickNoteNames("Comprar leche y pan", [first.physicalFileName], {
    extension: ".md",
    now,
  });
  assert.notEqual(collision.physicalFileName, first.physicalFileName);
  assert.ok(!collision.physicalFileName.includes("/") && !collision.physicalFileName.includes("\\"));

  const fallback = generateQuickNoteFileName("///:::***", [], {
    extension: ".txt",
    now,
  });
  assert.ok(!fallback.includes("/") && !fallback.includes("\\"), "fallback must target workspace root");
  assert.ok(fallback.endsWith(".txt"));
});

test("quick-note window uses 360x156 compact dimensions in main.rs", () => {
  const mainRsPath = new URL("../src-tauri/src/main.rs", import.meta.url);
  const code = fs.readFileSync(mainRsPath, "utf8");
  assert.ok(code.includes("const QUICK_NOTE_WINDOW_WIDTH: f64 = 360.0;"));
  assert.ok(code.includes("const QUICK_NOTE_WINDOW_HEIGHT: f64 = 156.0;"));
});

test("Preferences lists Ctrl + Alt + N shortcut with recorder, automatic status retry, and preserves defaultApp marker", () => {
  const preferencesPath = new URL("../src/pages/Preferences.tsx", import.meta.url);
  const code = fs.readFileSync(preferencesPath, "utf8");
  assert.ok(code.includes('t("preferences.shortcuts.quickNote")'));
  assert.ok(code.includes("get_quick_note_shortcut_status"));
  assert.ok(code.includes("set_quick_note_shortcut"));
  assert.ok(code.includes("retry_quick_note_shortcut_registration"));
  assert.ok(code.includes("shortcutFromKeyboardEvent"));
  assert.ok(!code.includes("lyra --quick-note"), "Preferences must not ask users to copy CLI commands");
  assert.ok(code.includes("{/* Editor predeterminado */}"));
});

test("quickNoteShortcut validates, converts formats, and isolates per-device storage", () => {
  installMockStorage();
  assert.equal(getStoredQuickNoteShortcut(), DEFAULT_QUICK_NOTE_SHORTCUT);
  assert.equal((PERSISTENT_KEYS as readonly string[]).includes(QUICK_NOTE_SHORTCUT_STORAGE_KEY), false);

  assert.equal(isValidShortcut("Ctrl+Alt+N"), true);
  assert.equal(isValidShortcut("Ctrl+Shift+Space"), true);
  assert.equal(isValidShortcut("Super+Shift+F5"), true);
  assert.equal(isValidShortcut("Alt+9"), true);
  assert.equal(isValidShortcut("A"), false);
  assert.equal(isValidShortcut("Enter"), false);
  assert.equal(isValidShortcut("Ctrl+Alt"), false);
  assert.equal(isValidShortcut("Ctrl+Escape"), false);

  assert.equal(formatShortcutForDisplay("Ctrl+Shift+Space"), "Ctrl + Shift + Space");
  assert.equal(formatShortcutForGlobalShortcut("Ctrl+Shift+Space"), "Control+Shift+Space");
  assert.equal(formatShortcutForXdgPortal("Ctrl+Shift+Space"), "CTRL+SHIFT+space");
  assert.equal(formatShortcutForGnome("Ctrl+Shift+Space"), "<Control><Shift>space");
  assert.equal(formatShortcutForGnome("Ctrl+Alt+N"), "<Control><Alt>n");
  assert.equal(formatShortcutForGnome("Super+Shift+F5"), "<Shift><Super>F5");

  assert.equal(
    shortcutFromKeyboardEvent({ key: " ", code: "Space", ctrlKey: true, altKey: false, shiftKey: true, metaKey: false }),
    "Ctrl+Shift+Space"
  );
  assert.equal(
    shortcutFromKeyboardEvent({ key: "a", ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }),
    null
  );

  setStoredQuickNoteShortcut("Ctrl+Shift+Space");
  assert.equal(getStoredQuickNoteShortcut(), "Ctrl+Shift+Space");
  resetStoredQuickNoteShortcut();
  assert.equal(getStoredQuickNoteShortcut(), DEFAULT_QUICK_NOTE_SHORTCUT);
});

test("es and en include quickNote and preferences.shortcuts.quickNote + recorder/retry keys", () => {
  for (const key of [
    "quickNote",
    "recordingPrompt",
    "recordingShort",
    "changeQuickNoteShortcut",
    "resetQuickNote",
    "quickNoteConflict",
    "quickNoteRegistrationFailed",
    "retryQuickNoteRegistration",
    "retryingQuickNoteRegistration",
  ] as const) {
    assert.equal(typeof es.preferences.shortcuts[key], "string");
    assert.equal(typeof en.preferences.shortcuts[key], "string");
  }
  assert.deepEqual(Object.keys(es.quickNote).sort(), Object.keys(en.quickNote).sort());
  assert.equal(es.quickNote.openLyra, "Abrir Lyra");
  assert.equal(en.quickNote.openLyra, "Open Lyra");
});

test("openMainFromQuickNoteFlow skips saving empty/whitespace content and saves non-empty content before opening main", async () => {
  const emptyCalls: string[] = [];
  const emptyResult = await openMainFromQuickNoteFlow({
    content: "   \n\t ",
    saveQuickNote: async () => {
      emptyCalls.push("save");
    },
    openMainWindow: async () => {
      emptyCalls.push("open");
    },
  });
  assert.equal(emptyResult.saved, false);
  assert.deepEqual(emptyCalls, ["open"]);

  const nonEmptyCalls: string[] = [];
  const nonEmptyResult = await openMainFromQuickNoteFlow({
    content: "Idea importante",
    saveQuickNote: async () => {
      nonEmptyCalls.push("save");
    },
    openMainWindow: async () => {
      nonEmptyCalls.push("open");
    },
  });
  assert.equal(nonEmptyResult.saved, true);
  assert.deepEqual(nonEmptyCalls, ["save", "open"]);

  const failedCalls: string[] = [];
  await assert.rejects(
    openMainFromQuickNoteFlow({
      content: "No perder esto",
      saveQuickNote: async () => {
        failedCalls.push("save");
        throw new Error("disk full");
      },
      openMainWindow: async () => {
        failedCalls.push("open");
      },
    }),
    /disk full/
  );
  assert.deepEqual(failedCalls, ["save"]);
});

test("generateQuickNoteNames resolves same-minute collisions with incremental (2), (3) suffixes", () => {
  const now = new Date(2026, 11, 11, 15, 40, 0);
  const first = generateQuickNoteNames("Nota rápida de prueba", [], {
    extension: ".md",
    now,
  });
  assert.equal(first.visibleFileName, "Nota rápida de 15:40 11/12/26.md");
  assert.ok(!first.physicalFileName.includes(":"));
  assert.ok(!first.physicalFileName.includes("/"));

  const second = generateQuickNoteNames("Nota rápida de otro contenido", [first.physicalFileName], {
    extension: ".md",
    now,
  });
  assert.notEqual(second.physicalFileName, first.physicalFileName);
  assert.ok(second.physicalFileName.endsWith(" (2).md"));
  assert.equal(second.visibleFileName, "Nota rápida de 15:40 11/12/26.md");

  const third = generateQuickNoteNames(
    "Nota rápida de tercer intento",
    [first.physicalFileName, second.physicalFileName],
    { extension: ".md", now }
  );
  assert.notEqual(third.physicalFileName, first.physicalFileName);
  assert.notEqual(third.physicalFileName, second.physicalFileName);
  assert.ok(third.physicalFileName.endsWith(" (3).md"));
});
