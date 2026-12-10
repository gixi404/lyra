import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  getActiveWorkspaceEpoch,
  getActiveWorkspaceFolder,
  runWorkspaceTransition,
  workspaceStore,
} from "../src/store/workspaceStore.ts";
import {
  initPersistentPreferences,
  reloadWorkspacePreferences,
  savePersistentPreferencesNow,
} from "../src/utils/persistentPreferences.ts";
import { AUTO_BACKUP_DEBOUNCE_MS, AUTO_BACKUP_MAX_WAIT_MS, CLOSE_FLUSH_TIMEOUT_MS, useSyncStore } from "../src/store/syncStore.ts";
import { GDRIVE_REMOTE_SYNC_ENABLED } from "../src/utils/gdriveRemote.ts";
import { registerEditorSession } from "../src/utils/editorPersistence.ts";
import type { EditorSyncCoordinator } from "../src/utils/editorSyncCoordinator.ts";
import {
  clearOpenedNoteIdentities,
  getOpenedNoteIdentity,
  getOpenedNoteWorkspaceEpoch,
  rememberNoteIdentity,
} from "../src/utils/noteIdentity.ts";
import { bindMetadata } from "../src/utils/metadataIdentity.ts";

function setupEnv(initialDisk: Record<string, string> = {}) {
  const local = new Map<string, string>();
  const disk = new Map<string, string>(Object.entries(initialDisk));
  let activeWorkspace = {
    workspaceId: "local",
    workspaceRel: "lyra/workspaces/local",
    accountSub: null as string | null,
    epoch: 1,
  };

  (globalThis as unknown as { window: unknown }).window = {
    localStorage: {
      getItem: (k: string) => local.get(k) ?? null,
      setItem: (k: string, v: string) => { local.set(k, String(v)); },
      removeItem: (k: string) => { local.delete(k); },
      clear: () => { local.clear(); },
    },
    matchMedia: () => ({
      matches: false,
      media: "",
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      onchange: null,
      dispatchEvent: () => false,
    }),
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: unknown, options?: { headers?: Record<string, string> }) => {
        switch (cmd) {
          case "workspace_get_active":
            return activeWorkspace;
          case "archive_get_projection":
            return { archivedNames: [], conflictNames: [], revision: 1 };
          case "plugin:path|join":
            return (args as { paths: string[] }).paths.join("/");
          case "plugin:fs|exists":
            return disk.has((args as { path: string }).path);
          case "plugin:fs|mkdir":
            return undefined;
          case "plugin:fs|read_text_file": {
            const content = disk.get((args as { path: string }).path);
            if (content === undefined) throw new Error("not found");
            return new TextEncoder().encode(content);
          }
          case "plugin:fs|write_text_file": {
            const bytes = args as Uint8Array;
            const path = decodeURIComponent(options?.headers?.path ?? "");
            disk.set(path, new TextDecoder().decode(bytes));
            return undefined;
          }
          default:
            return undefined;
        }
      },
    },
  };

  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: (globalThis as unknown as { window: { localStorage: unknown } }).window.localStorage,
  });

  return {
    local,
    disk,
    setActiveWorkspaceResponse: (next: typeof activeWorkspace) => {
      activeWorkspace = next;
    },
  };
}

test("Phase 5: global vs workspace preferences remain isolated across reloadWorkspacePreferences", async () => {
  const env = setupEnv({
    "lyra/.global_preferences.json": JSON.stringify({ schema_version: 1, theme: "dark", lyra_theme_migrated_v2: true, updatedAt: 10 }),
    "lyra/workspaces/local/.preferences.json": JSON.stringify({ sortOption: "az", paper: ["a.md"], updatedAt: 10 }),
    "lyra/workspaces/gdrive_acc1/.preferences.json": JSON.stringify({ sortOption: "mtime", paper: [], updatedAt: 20 }),
  });

  await initPersistentPreferences();
  assert.equal(getActiveWorkspaceFolder(), "lyra/workspaces/local");
  assert.equal(getActiveWorkspaceEpoch(), 1);
  assert.equal(env.local.get("theme"), "dark");
  assert.equal(env.local.get("sortOption"), "az");

  env.local.set("theme", "light");
  env.local.set("fileOrder", JSON.stringify({ "": ["a.md"] }));
  await savePersistentPreferencesNow();

  const savedGlobal = JSON.parse(env.disk.get("lyra/.global_preferences.json") ?? "{}") as { theme?: string; fileOrder?: string };
  const savedLocalWs = JSON.parse(env.disk.get("lyra/workspaces/local/.preferences.json") ?? "{}") as { theme?: string; fileOrder?: string };
  assert.equal(savedGlobal.theme, "light");
  assert.equal(savedGlobal.fileOrder, undefined);
  assert.equal(savedLocalWs.theme, undefined);
  assert.ok(savedLocalWs.fileOrder);

  env.setActiveWorkspaceResponse({
    workspaceId: "gdrive_acc1",
    workspaceRel: "lyra/workspaces/gdrive_acc1",
    accountSub: "sub_acc1",
    epoch: 2,
  });
  await reloadWorkspacePreferences();
  assert.equal(getActiveWorkspaceFolder(), "lyra/workspaces/gdrive_acc1");
  assert.equal(getActiveWorkspaceEpoch(), 2);
  assert.equal(env.local.get("theme"), "light");
  assert.equal(env.local.get("sortOption"), "mtime");
  assert.equal(env.local.get("fileOrder"), undefined);
});

test("Phase 5: runWorkspaceTransition flushes editor, updates workspace epoch and drains queued files", async () => {
  const env = setupEnv({
    "lyra/workspaces/gdrive_acc2/.preferences.json": JSON.stringify({ sortOption: "az", paper: [], updatedAt: 5 }),
  });
  let editorFlushed = false;
  const unregister = registerEditorSession({
    getIsDirty: () => true,
    getFileName: () => "nota.md",
    flushDraft: () => {},
    flushAutosave: async () => {
      editorFlushed = true;
      return true;
    },
  } as unknown as EditorSyncCoordinator);

  try {
    workspaceStore.getState().setActiveWorkspace({
      workspaceId: "local",
      workspaceRel: "lyra/workspaces/local",
      accountSub: null,
      epoch: 1,
    });
    workspaceStore.getState().enqueueExternalFiles(["/tmp/externo.txt"]);

    const nextInfo = {
      workspaceId: "gdrive_acc2",
      workspaceRel: "lyra/workspaces/gdrive_acc2",
      accountSub: "sub_acc2",
      epoch: 7,
    };
    env.setActiveWorkspaceResponse(nextInfo);

    const result = await runWorkspaceTransition(async expectedEpoch => {
      assert.equal(expectedEpoch, 1);
      assert.equal(workspaceStore.getState().isTransitioning, true);
      return nextInfo;
    });

    assert.equal(editorFlushed, true);
    assert.equal(result.epoch, 7);
    assert.equal(getActiveWorkspaceEpoch(), 7);
    assert.equal(workspaceStore.getState().isTransitioning, false);
    assert.deepEqual(workspaceStore.getState().pendingExternalFiles, []);
    await new Promise(resolve => setTimeout(resolve, 25));
  } finally {
    unregister();
  }
});

test("Phase 5: 2 min auto-backup debounce, 10 min cap, 5 s close flush, no focus sync trigger", () => {
  assert.equal(GDRIVE_REMOTE_SYNC_ENABLED, true);
  assert.equal(AUTO_BACKUP_DEBOUNCE_MS, 120_000);
  assert.equal(AUTO_BACKUP_MAX_WAIT_MS, 600_000);
  assert.equal(CLOSE_FLUSH_TIMEOUT_MS, 5_000);

  // Sin conexión a Drive el planificador no debe dejar temporizadores vivos.
  useSyncStore.getState().scheduleAutoBackup();
  useSyncStore.getState().cancelAutoBackup();

  const mainTsx = fs.readFileSync(new URL("../src/main.tsx", import.meta.url), "utf-8");
  assert.equal(mainTsx.includes("FOCUS_SYNC_THROTTLE_MS"), false);
});

test("Entrega 1: opened note epoch is captured at open, cleared on workspace transition, and metadataIdentity sends epoch", async () => {
  const capturedCalls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  setupEnv();
  const prevInvoke = (globalThis as unknown as { window: { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>, options?: unknown) => Promise<unknown> } } }).window.__TAURI_INTERNALS__.invoke;
  (globalThis as unknown as { window: { __TAURI_INTERNALS__: { invoke: unknown } } }).window.__TAURI_INTERNALS__.invoke = async (
    cmd: string,
    args: Record<string, unknown>,
    options?: unknown,
  ) => {
    capturedCalls.push({ cmd, args: args ?? {} });
    if (cmd === "metadata_identity") return "id-meta-1";
    return prevInvoke(cmd, args, options);
  };

  workspaceStore.getState().setActiveWorkspace({
    workspaceId: "local",
    workspaceRel: "lyra/workspaces/local",
    accountSub: null,
    epoch: 3,
  });

  rememberNoteIdentity("nota.md", "id-1", false, false, "hash-1", getActiveWorkspaceEpoch());
  assert.equal(getOpenedNoteWorkspaceEpoch("nota.md"), 3);

  await bindMetadata("file", "nota.md");
  const metaCall = capturedCalls.find(c => c.cmd === "metadata_identity");
  assert.equal(metaCall?.args.expectedWorkspaceEpoch, 3);

  // Al transicionar de workspace, el epoch capturado previo se limpia para que un editor viejo no escriba en el nuevo workspace
  await runWorkspaceTransition(async expectedEpoch => {
    assert.equal(expectedEpoch, 3);
    return {
      workspaceId: "gdrive_acc1",
      workspaceRel: "lyra/workspaces/gdrive_acc1",
      accountSub: "sub_acc1",
      epoch: 4,
    };
  });
  assert.equal(getOpenedNoteIdentity("nota.md"), undefined);
  assert.equal(getOpenedNoteWorkspaceEpoch("nota.md"), undefined);
  clearOpenedNoteIdentities();
});
