import test from "node:test";
import assert from "node:assert/strict";
import { EditorSyncCoordinator } from "../src/utils/editorSyncCoordinator.ts";
import { reconcileDraftState } from "../src/utils/draftRecovery.ts";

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
