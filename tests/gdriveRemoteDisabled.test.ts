import test from "node:test";
import assert from "node:assert/strict";

test("Google Drive remote sync is enabled centrally and the store starts disconnected", async () => {
  const { GDRIVE_REMOTE_SYNC_ENABLED } = await import("../src/utils/gdriveRemote.ts");
  assert.equal(GDRIVE_REMOTE_SYNC_ENABLED, true, "flag frontend debe estar habilitado");

  // Entorno mínimo para importar el store sin Tauri real.
  const g = globalThis as unknown as { window?: unknown; document?: unknown };
  const prevWindow = g.window;
  const prevDocument = g.document;
  try {
    g.window = {
      addEventListener() {},
      removeEventListener() {},
      localStorage: { getItem: () => null, setItem() {}, removeItem() {}, clear() {}, key: () => null, length: 0 },
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }),
      navigator: { onLine: true },
      dispatchEvent() {},
      setTimeout,
      clearTimeout,
    };
    g.document = { addEventListener() {}, removeEventListener() {}, visibilityState: "visible", hidden: false };

    const mod = await import("../src/store/syncStore.ts");
    const s = mod.useSyncStore.getState();
    assert.equal(s.isConnected, false);
    assert.equal(s.isSyncing, false);
    assert.equal(s.pendingAuthorization, null);
    assert.equal(s.userEmail, null);
  } finally {
    g.window = prevWindow;
    g.document = prevDocument;
  }
});
