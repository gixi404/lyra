import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { EditorSyncCoordinator } from "../src/utils/editorSyncCoordinator.ts";
import {
  generateDraftRecoveryFileName,
  reconcileDraftState,
} from "../src/utils/draftRecovery.ts";
import {
  __resetDraftStoreForTests,
  clearDraft,
  flushDraftSync,
  readDraftLS,
  writeDraft,
} from "../src/utils/draftStore.ts";
import {
  clearOpenedNoteIdentities,
  getOpenedNotePhysicalHash,
  rememberNoteIdentity,
} from "../src/utils/noteIdentity.ts";
import { fileStore } from "../src/store/fileStore.ts";
import {
  __resetImportQueueForTests,
  handleExternalFileImport,
} from "../src/utils/fileImporter.ts";
import { registerEditorSession } from "../src/utils/editorPersistence.ts";
import { registerNavigator } from "../src/utils/navigation.ts";

test("external change reloads clean editor and avoids self-write reload loops", async () => {
  let diskContent = "v1 externa";
  const reloaded: string[] = [];
  let savedCount = 0;

  const coordinator = new EditorSyncCoordinator({
    fileName: "externo.txt",
    initialContent: diskContent,
    saveFileContent: async (_name, content) => {
      savedCount++;
      diskContent = content;
    },
    readFileContent: async () => diskContent,
    onContentReloaded: (next) => {
      reloaded.push(next);
    },
  });

  // Self-write echo (disk matches latestPersistedContent): no reload loop
  await coordinator.handleExternalFileChange();
  assert.equal(reloaded.length, 0);

  // External editor modifies disk
  diskContent = "v2 modificada fuera";
  await coordinator.handleExternalFileChange();
  assert.deepEqual(reloaded, ["v2 modificada fuera"]);
  assert.equal(coordinator.getIsDirty(), false);
  assert.equal(coordinator.getLatestContent(), "v2 modificada fuera");

  // Lyra edits and saves back to disk
  coordinator.handleUserContentChange("v3 editada en lyra");
  const ok = await coordinator.flushAutosave();
  assert.equal(ok, true);
  assert.equal(savedCount, 1);
  assert.equal(diskContent, "v3 editada en lyra");

  // Watcher echoes Lyra's own save: no reload
  await coordinator.handleExternalFileChange();
  assert.equal(reloaded.length, 1);
});

test("concurrent external edit while editor is dirty preserves both versions via conflict file", async () => {
  const files: Record<string, string> = {
    "nota.txt": "base",
  };
  const conflicts: Array<{ name: string; content: string }> = [];
  const reloaded: string[] = [];

  const coordinator = new EditorSyncCoordinator({
    fileName: "nota.txt",
    initialContent: "base",
    autosaveDebounceMs: 5000,
    saveFileContent: async (name, content) => {
      files[name] = content;
    },
    createConflictFile: async (name, content) => {
      files[name] = content;
    },
    readFileContent: async (name) => {
      if (!(name in files)) throw new Error("Not found");
      return files[name];
    },
    checkFileExists: async (name) => name in files,
    onConflictCreated: (name, content) => {
      conflicts.push({ name, content });
    },
    onContentReloaded: (next) => {
      reloaded.push(next);
    },
  });

  // User types in Lyra (dirty)
  coordinator.handleUserContentChange("edicion local en lyra");
  assert.equal(coordinator.getIsDirty(), true);

  // External editor simultaneously modifies nota.txt on disk
  files["nota.txt"] = "edicion externa simultanea";
  await coordinator.handleExternalFileChange();

  // Both versions are preserved: conflict file has Lyra edits, active editor has external content
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].content, "edicion local en lyra");
  assert.equal(files[conflicts[0].name], "edicion local en lyra");
  assert.equal(files["nota.txt"], "edicion externa simultanea");
  assert.deepEqual(reloaded, ["edicion externa simultanea"]);
  assert.equal(coordinator.getIsDirty(), false);
});

test("rapid overlapping external change checks coalesce to final disk content", async () => {
  let diskContent = "v1";
  const reloaded: string[] = [];

  const coordinator = new EditorSyncCoordinator({
    fileName: "rapido.txt",
    initialContent: diskContent,
    saveFileContent: async (_name, content) => {
      diskContent = content;
    },
    readFileContent: async () => {
      await new Promise(resolve => setTimeout(resolve, 15));
      return diskContent;
    },
    onContentReloaded: (next) => {
      reloaded.push(next);
    },
  });

  diskContent = "v2";
  const p1 = coordinator.handleExternalFileChange();
  diskContent = "v3";
  const p2 = coordinator.handleExternalFileChange();
  diskContent = "v4";
  const p3 = coordinator.handleExternalFileChange();

  await Promise.all([p1, p2, p3]);
  assert.equal(coordinator.getLatestContent(), "v4");
  assert.equal(reloaded[reloaded.length - 1], "v4");
});

test("pending draft never overwrites external modification on disk", async () => {
  const files: Record<string, string> = {
    "externo.txt": "modificado externamente",
  };
  let cleared = false;
  let conflictName: string | undefined;

  const result = await reconcileDraftState({
    fileName: "externo.txt",
    diskContent: files["externo.txt"],
    draft: null,
    diskDraft: {
      v: 1,
      noteName: "externo.txt",
      draftId: "draft-1",
      content: "borrador pendiente en lyra",
      revision: 2,
      baseHash: "stale-base-hash",
      lastSavedRevision: 0,
      lastSavedHash: "stale-base-hash",
      updatedAt: Date.now(),
    },
    diskMtime: Date.now(),
    saveFile: async (name, content) => {
      files[name] = content;
    },
    readFile: async (name) => files[name],
    fileExists: async (name) => name in files,
    clearDraft: () => {
      cleared = true;
    },
    onConflictCreated: (name) => {
      conflictName = name;
    },
    dateTag: "2026-12-22T12-00-00",
  });

  assert.equal(result.action, "conflict_created");
  assert.equal(result.contentToLoad, "modificado externamente");
  assert.equal(files["externo.txt"], "modificado externamente");
  assert.ok(conflictName);
  assert.equal(files[conflictName!], "borrador pendiente en lyra");
  assert.equal(cleared, true);
});

test("linked external ref (lyra-ext://) creates conflict copy with clean workspace filename", async () => {
  const extRef = "lyra-ext://0123456789abcdef0123456789abcdef/config.txt";
  const files: Record<string, string> = {
    [extRef]: "base externa",
  };
  const conflicts: string[] = [];

  const coordinator = new EditorSyncCoordinator({
    fileName: extRef,
    initialContent: "base externa",
    autosaveDebounceMs: 5000,
    saveFileContent: async (name, content) => {
      files[name] = content;
    },
    createConflictFile: async (name, content) => {
      files[name] = content;
    },
    readFileContent: async (name) => files[name],
    checkFileExists: async (name) => name in files,
    onConflictCreated: (name) => {
      conflicts.push(name);
    },
  });

  coordinator.handleUserContentChange("edicion local en lyra");
  files[extRef] = "edicion externa simultanea";
  await coordinator.handleExternalFileChange();

  assert.equal(conflicts.length, 1);
  assert.ok(!conflicts[0].startsWith("lyra-ext://"), "conflict file must use clean workspace filename");
  assert.ok(conflicts[0].startsWith("config (edición local "));
  assert.equal(files[conflicts[0]], "edicion local en lyra");
  assert.equal(files[extRef], "edicion externa simultanea");
});

function setupBrowserGlobals(): Map<string, string> {
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, String(v)); },
    removeItem: (k: string) => { storage.delete(k); },
    clear: () => { storage.clear(); },
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window = {
    localStorage,
    __TAURI_INTERNALS__: undefined,
  };
  return storage;
}

test("localStorage draft stores baseHash; mismatched or legacy draft never overwrites external disk changes", async () => {
  setupBrowserGlobals();
  __resetDraftStoreForTests();
  clearOpenedNoteIdentities();

  // Simular entorno Tauri con identidad y physicalHash inicial
  (globalThis as unknown as { window: { __TAURI_INTERNALS__: unknown } }).window.__TAURI_INTERNALS__ = {
    invoke: async () => null,
  };
  rememberNoteIdentity("prueba1.txt", "id-1", false, false, "sha256-v1", 1);

  // Guardar borrador en localStorage -> debe persistir baseHash === sha256-v1
  writeDraft("prueba1.txt", "borrador viejo en lyra");
  const stored = readDraftLS("prueba1.txt");
  assert.ok(stored);
  assert.equal(stored.baseHash, "sha256-v1");

  // 1. Si el disco cambió externamente (sha256-v2), el borrador NO se auto-aplica y el disco gana
  const files: Record<string, string> = { "prueba1.txt": "modificado por editor nativo" };
  let saveAtomicCalls = 0;
  const resMismatch = await reconcileDraftState({
    fileName: "prueba1.txt",
    diskContent: files["prueba1.txt"],
    draft: stored,
    diskPhysicalHash: "sha256-v2",
    diskMtime: Date.now(),
    saveFile: async (name, content) => {
      if (name === "prueba1.txt") saveAtomicCalls++;
      files[name] = content;
    },
    readFile: async (name) => files[name],
    fileExists: async (name) => name in files,
    clearDraft: () => clearDraft("prueba1.txt"),
    dateTag: "2026-12-22T18-00-00",
  });
  assert.equal(resMismatch.action, "conflict_created");
  assert.equal(resMismatch.contentToLoad, "modificado por editor nativo");
  assert.equal(saveAtomicCalls, 0, "never write back to original file during open");
  assert.equal(files["prueba1.txt"], "modificado por editor nativo");

  // 2. Borrador heredado sin baseHash cuyo contenido difiere del disco: disco gana aunque falle el rescate
  const resLegacyFail = await reconcileDraftState({
    fileName: "prueba1.txt",
    diskContent: "modificado por editor nativo",
    draft: { content: "borrador legacy sin baseHash", updatedAt: Date.now() + 50_000 },
    diskPhysicalHash: "sha256-v2",
    diskMtime: Date.now() - 10_000,
    saveFile: async () => { throw new Error("disk full"); },
    readFile: async () => "",
    fileExists: async () => false,
    clearDraft: () => {},
  });
  assert.equal(resLegacyFail.action, "conflict_failed");
  assert.equal(resLegacyFail.contentToLoad, "modificado por editor nativo");

  // 3. Si el disco NO cambió (baseHash === diskPhysicalHash), el borrador sí se restaura
  const resMatch = await reconcileDraftState({
    fileName: "prueba1.txt",
    diskContent: "contenido v1",
    draft: { content: "edicion pendiente sobre v1", updatedAt: Date.now(), baseHash: "sha256-v1" },
    diskPhysicalHash: "sha256-v1",
    diskMtime: Date.now(),
    saveFile: async () => {},
    readFile: async () => "",
    fileExists: async () => false,
    clearDraft: () => {},
  });
  assert.equal(resMatch.action, "use_draft");
  assert.equal(resMatch.contentToLoad, "edicion pendiente sobre v1");
});

test("clean editor lifecycle flush does not leave stale draft that clobbers external edits", async () => {
  const storage = setupBrowserGlobals();
  __resetDraftStoreForTests();
  clearOpenedNoteIdentities();

  rememberNoteIdentity("limpia.txt", "id-clean", false, false, "hash-v1", 1);

  const coordinator = new EditorSyncCoordinator({
    fileName: "limpia.txt",
    initialContent: "texto inicial",
    saveFileContent: async () => {},
    readFileContent: async () => "texto inicial",
  });

  // Simular handler de pagehide/beforeunload con editor limpio (misma lógica que FileContent.tsx)
  const simulateLifecycleFlush = () => {
    if (!coordinator.getIsDirty()) {
      clearDraft(coordinator.getFileName());
      return;
    }
    flushDraftSync(coordinator.getFileName(), coordinator.getLatestContent());
  };

  simulateLifecycleFlush();
  assert.equal(storage.has("lyra-draft:limpia.txt"), false, "clean editor must not write a draft on pagehide/beforeunload");
});

test("reopening same selectedFile via OS reloads fresh disk content and physicalHash (unmounted & mounted)", async () => {
  setupBrowserGlobals();
  __resetImportQueueForTests();
  clearOpenedNoteIdentities();

  let diskContent = "version externa actualizada";
  let diskHash = "hash-externo-v2";
  let openCalls = 0;
  let saveCalls = 0;
  let navigatedTo = "";
  registerNavigator(path => { navigatedTo = path; });

  const mockInvoke = async (cmd: string) => {
    if (cmd === "import_external_files") {
      return {
        imported: [{ original_path: "/home/user/Documents/lyra/workspaces/local/prueba1.txt", file_name: "prueba1.txt", size: diskContent.length, is_internal: true }],
        errors: [],
      };
    }
    if (cmd === "open_note_identity") {
      openCalls++;
      return { identity: "id-prueba1", content: diskContent, physicalHash: diskHash, firstSeen: false, pathReused: false };
    }
    if (cmd === "save_note_atomic") {
      saveCalls++;
      return { mtime: Date.now(), physicalHash: "hash-saved" };
    }
    return null;
  };
  (globalThis as unknown as { window: { __TAURI_INTERNALS__: unknown } }).window.__TAURI_INTERNALS__ = {
    invoke: mockInvoke,
  };

  // Caso 1: editor desmontado (usuario en la lista) con selectedFile cacheado viejo
  rememberNoteIdentity("prueba1.txt", "id-prueba1", false, false, "hash-viejo-v1", 1);
  fileStore.getState().setSelectedFile({ name: "prueba1.txt", content: "version vieja en cache" });

  const ok1 = await handleExternalFileImport(["/home/user/Documents/lyra/workspaces/local/prueba1.txt"]);
  assert.equal(ok1, true);
  assert.equal(openCalls, 1);
  assert.equal(saveCalls, 0, "opening a clean note via OS must never call save_note_atomic");
  assert.equal(fileStore.getState().selectedFile.content, "version externa actualizada");
  assert.equal(getOpenedNotePhysicalHash("prueba1.txt"), "hash-externo-v2");
  assert.equal(navigatedTo, "/file");

  // Caso 2: editor montado activamente -> recarga in-place via handleExternalFileChange sin remontar
  __resetImportQueueForTests();
  diskContent = "version externa v3";
  diskHash = "hash-externo-v3";
  const reloaded: string[] = [];
  const coordinator = new EditorSyncCoordinator({
    fileName: "prueba1.txt",
    initialContent: "version externa actualizada",
    saveFileContent: async () => { saveCalls++; },
    readFileContent: async () => {
      openCalls++;
      rememberNoteIdentity("prueba1.txt", "id-prueba1", false, false, diskHash, 1);
      return diskContent;
    },
    onContentReloaded: next => {
      reloaded.push(next);
      fileStore.getState().syncSelectedFileContent("prueba1.txt", next);
    },
  });
  const release = registerEditorSession(coordinator);
  const genBefore = fileStore.getState().selectionGeneration;
  try {
    const ok2 = await handleExternalFileImport(["/home/user/Documents/lyra/workspaces/local/prueba1.txt"]);
    assert.equal(ok2, true);
    assert.equal(fileStore.getState().selectionGeneration, genBefore, "mounted editor must reload in-place without remounting");
    assert.deepEqual(reloaded, ["version externa v3"]);
    assert.equal(fileStore.getState().selectedFile.content, "version externa v3");
    assert.equal(getOpenedNotePhysicalHash("prueba1.txt"), "hash-externo-v3");
    assert.equal(saveCalls, 0, "reloading clean note must never trigger save_note_atomic");
  } finally {
    release();
  }
});

test("atomic external edit followed by reload and Lyra edit saves to original file without creating conflict", async () => {
  let diskContent = "linea 1\nlinea 2";
  let diskHash = "hash-1";
  let currentHashInClient = "hash-1";
  const conflicts: Array<{ name: string; source?: string }> = [];

  const coordinator = new EditorSyncCoordinator({
    fileName: "prueba1.txt",
    initialContent: diskContent,
    readFileContent: async () => {
      // Simula open_note_identity refrescando physicalHash tras temp+rename externo
      currentHashInClient = diskHash;
      return diskContent;
    },
    saveFileContent: async (_name, nextContent) => {
      // Simula validación estricta de expectedPhysicalHash en save_note_atomic
      if (currentHashInClient !== diskHash) {
        throw new Error("Note content changed externally; save refused and draft retained");
      }
      diskContent = nextContent;
      diskHash = `hash-of-${nextContent.length}`;
      currentHashInClient = diskHash;
    },
    createConflictFile: async () => {
      throw new Error("must not create conflict file after clean reload");
    },
    onConflictCreated: (name, _edits, source) => {
      conflicts.push({ name, source });
    },
  });

  // 1. Editor externo hace guardado atómico (temp + rename)
  diskContent = "linea 1\nlinea 2 editada externamente";
  diskHash = "hash-2-atomic";

  // 2. Lyra detecta el cambio externo (watcher / focus / visibilitychange) y recarga
  await coordinator.handleExternalFileChange();
  assert.equal(coordinator.getLatestContent(), "linea 1\nlinea 2 editada externamente");
  assert.equal(coordinator.getIsDirty(), false);

  // 3. Usuario edita después en Lyra -> debe guardarse en el archivo original sin conflicto
  coordinator.handleUserContentChange("linea 1\nlinea 2 editada externamente\nlinea 3 desde lyra");
  const saved = await coordinator.flushAutosave();
  assert.equal(saved, true);
  assert.equal(diskContent, "linea 1\nlinea 2 editada externamente\nlinea 3 desde lyra");
  assert.equal(conflicts.length, 0);
});

test("onSaveSuccess and onContentReloaded with syncSelectedFileContent keep hasUnsyncedChanges and do not re-trigger initContent", async () => {
  setupBrowserGlobals();
  fileStore.getState().setSelectedFile({ name: "nota.txt", content: "v1" });
  const initialGen = fileStore.getState().selectionGeneration;

  let diskContent = "v1";
  const coordinator = new EditorSyncCoordinator({
    fileName: "nota.txt",
    initialContent: diskContent,
    saveFileContent: async (_name, next) => {
      diskContent = next;
    },
    readFileContent: async () => diskContent,
    onSaveSuccess: (name, _prev, current) => {
      fileStore.getState().syncSelectedFileContent(name, current);
    },
    onContentReloaded: (next) => {
      fileStore.getState().syncSelectedFileContent("nota.txt", next);
    },
  });

  // Simular guardado -> fileStore se actualiza sin cambiar selectionGeneration y hasUnsyncedChanges sigue true
  coordinator.handleUserContentChange("v2 editado");
  assert.equal(await coordinator.flushAutosave(), true);
  assert.equal(fileStore.getState().selectedFile.content, "v2 editado");
  assert.equal(fileStore.getState().selectionGeneration, initialGen);
  assert.equal(coordinator.getHasUnsyncedChanges(), true);

  // Simular recarga externa -> fileStore se actualiza sin cambiar selectionGeneration
  diskContent = "v3 externo";
  await coordinator.handleExternalFileChange();
  assert.equal(fileStore.getState().selectedFile.content, "v3 externo");
  assert.equal(fileStore.getState().selectionGeneration, initialGen);

  // Verificar estáticamente que initContent en FileContent.tsx NO depende de selectedFile.content
  // y captura el contenido inicial en un ref al montar.
  const fileContentSource = readFileSync(
    new URL("../src/pages/FileContent.tsx", import.meta.url),
    "utf8",
  );
  assert.match(fileContentSource, /initialDiskContentRef\s*=\s*useRef<string>\(selectedFile\.content\s*\?\?\s*""\)/);
  assert.doesNotMatch(
    fileContentSource,
    /\},\s*\[selectedFile\.name,\s*selectedFile\.content/,
  );
});

test("reconcileDraftState rescues both stale diskDraft and localStorage draft and loads diskContent", async () => {
  const files: Record<string, string> = { "nota.txt": "contenido externo actual" };
  const rescued: string[] = [];
  let cleared = false;

  const result = await reconcileDraftState({
    fileName: "nota.txt",
    diskContent: files["nota.txt"],
    draft: {
      content: "borrador localStorage obsoleto",
      updatedAt: 20_000,
      baseHash: "old-physical-hash-1",
    },
    diskDraft: {
      v: 1,
      noteName: "nota.txt",
      draftId: "draft-1",
      revision: 3,
      baseHash: "old-content-hash-2",
      content: "borrador diskDraft obsoleto",
      lastSavedRevision: 0,
      lastSavedHash: "old-content-hash-2",
      updatedAt: 15_000,
    },
    diskPhysicalHash: "current-physical-hash-v3",
    diskMtime: 25_000,
    saveFile: async (name, content) => {
      files[name] = content;
    },
    readFile: async (name) => files[name],
    fileExists: async (name) => name in files,
    clearDraft: () => {
      cleared = true;
    },
    onConflictCreated: (name) => {
      rescued.push(name);
    },
    dateTag: "2026-12-22T18-30-00",
  });

  assert.equal(result.action, "conflict_created");
  assert.equal(result.contentToLoad, "contenido externo actual");
  assert.equal(result.draftCleared, true);
  assert.equal(cleared, true);
  assert.equal(files["nota.txt"], "contenido externo actual");
  assert.equal(rescued.length, 2, "both stale drafts must be rescued");
  const rescuedContents = rescued.map((name) => files[name]).sort();
  assert.deepEqual(rescuedContents, [
    "borrador diskDraft obsoleto",
    "borrador localStorage obsoleto",
  ]);
});

test("generateDraftRecoveryFileName strips lyra-ext:// prefix for valid workspace filenames", () => {
  const extRef = "lyra-ext://0123456789abcdef0123456789abcdef/mi_nota.txt";
  const name = generateDraftRecoveryFileName(extRef, "2026-12-22T18-30-00");
  assert.equal(name, "mi_nota (borrador recuperado 2026-12-22T18-30-00).txt");
  assert.ok(!name.includes("lyra-ext://"));
  assert.ok(!name.includes("/"));
  assert.ok(!name.includes(":"));

  const counterName = generateDraftRecoveryFileName(extRef, "2026-12-22T18-30-00", 2);
  assert.equal(counterName, "mi_nota (borrador recuperado 2026-12-22T18-30-00) (2).txt");
});
