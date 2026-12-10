import test from "node:test";
import assert from "node:assert/strict";

function installWindow(initial: Record<string, string> = {}): Map<string, string> {
  const values = new Map<string, string>(Object.entries(initial));
  (globalThis as unknown as { window: unknown }).window = {
    addEventListener() {},
    removeEventListener() {},
    localStorage: {
      getItem: (k: string) => values.get(k) ?? null,
      setItem: (k: string, v: string) => { values.set(k, String(v)); },
      removeItem: (k: string) => { values.delete(k); },
    },
    navigator: { onLine: true },
  };
  return values;
}

test("close flush that finishes in time reports done and does not cancel the backend", async () => {
  const storage = installWindow();
  const { performCloseFlush, PENDING_BACKUP_MARKER_KEY } = await import("../src/store/syncStore.ts");
  let cancelled = 0;
  const outcome = await performCloseFlush({
    work: async () => {},
    cancelBackend: async () => { cancelled++; },
    timeoutMs: 200,
  });
  assert.equal(outcome, "done");
  assert.equal(cancelled, 0);
  assert.equal(storage.has(PENDING_BACKUP_MARKER_KEY), false);
});

test("close flush timeout aborts the work, cancels the backend once and persists the pending marker", async () => {
  const storage = installWindow();
  const { performCloseFlush, PENDING_BACKUP_MARKER_KEY, readPendingBackupMarker } = await import("../src/store/syncStore.ts");
  let cancelled = 0;
  let aborted = false;
  const started = Date.now();
  const outcome = await performCloseFlush({
    work: signal => new Promise<void>(() => { signal.addEventListener("abort", () => { aborted = true; }); }),
    cancelBackend: async () => { cancelled++; },
    timeoutMs: 50,
  });
  assert.equal(outcome, "timeout");
  assert.equal(aborted, true, "la señal de cancelación debe llegar al trabajo");
  assert.equal(cancelled, 1);
  assert.equal(storage.get(PENDING_BACKUP_MARKER_KEY), "1");
  assert.equal(readPendingBackupMarker(), true);
  assert.ok(Date.now() - started < 1_000, "un límite único: no hay esperas anidadas");
});

test("a backend cancel that hangs cannot block closing beyond the grace period", async () => {
  installWindow();
  const { performCloseFlush } = await import("../src/store/syncStore.ts");
  const started = Date.now();
  await performCloseFlush({
    work: () => new Promise<void>(() => {}),
    cancelBackend: () => new Promise<void>(() => {}),
    timeoutMs: 30,
    cancelGraceMs: 60,
  });
  assert.ok(Date.now() - started < 1_000);
});

test("pending marker round-trips and is not part of the synced preference keys", async () => {
  installWindow();
  const { readPendingBackupMarker, writePendingBackupMarker, PENDING_BACKUP_MARKER_KEY } = await import("../src/store/syncStore.ts");
  const { PERSISTENT_KEYS } = await import("../src/utils/persistentPreferences.ts");
  assert.equal(readPendingBackupMarker(), false);
  writePendingBackupMarker(true);
  assert.equal(readPendingBackupMarker(), true);
  writePendingBackupMarker(false);
  assert.equal(readPendingBackupMarker(), false);
  assert.equal((PERSISTENT_KEYS as readonly string[]).includes(PENDING_BACKUP_MARKER_KEY), false);
});
