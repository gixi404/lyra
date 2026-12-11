import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  GLOBAL_PERSISTENT_KEYS,
  PERSISTENT_KEYS,
  WORKSPACE_PERSISTENT_KEYS,
} from "../src/utils/persistentPreferences.ts";
import {
  isAutostartRestrictedInDev,
  readAutostartEnabled,
  setAutostartEnabled,
  type AutostartAdapter,
} from "../src/utils/autostart.ts";

test("PERSISTENT_KEYS no contiene claves de autoarranque (aislamiento de máquina)", () => {
  const allKeys = [
    ...PERSISTENT_KEYS,
    ...GLOBAL_PERSISTENT_KEYS,
    ...WORKSPACE_PERSISTENT_KEYS,
  ];
  for (const key of allKeys) {
    assert.ok(
      !/autostart|auto[-_]?start|startup|launch/i.test(key),
      `Clave de autoarranque inesperada en PERSISTENT_KEYS: ${key}`
    );
  }
});

test("readAutostartEnabled devuelve el estado real cuando isEnabled responde", async () => {
  assert.equal(await readAutostartEnabled({ isEnabled: async () => true }), true);
  assert.equal(await readAutostartEnabled({ isEnabled: async () => false }), false);
});

test("readAutostartEnabled resuelve false sin lanzar error cuando isEnabled rechaza", async () => {
  const result = await readAutostartEnabled({
    isEnabled: async () => {
      throw new Error("Tauri IPC unavailable");
    },
  });
  assert.equal(result, false);
});

test("setAutostartEnabled activa y desactiva correctamente el adaptador", async () => {
  let state = false;
  let enableCalls = 0;
  let disableCalls = 0;

  const adapter: AutostartAdapter = {
    isEnabled: async () => state,
    enable: async () => {
      enableCalls += 1;
      state = true;
    },
    disable: async () => {
      disableCalls += 1;
      state = false;
    },
  };

  const enabledRes = await setAutostartEnabled(true, adapter);
  assert.deepEqual(enabledRes, { ok: true, enabled: true });
  assert.equal(enableCalls, 1);

  const disabledRes = await setAutostartEnabled(false, adapter);
  assert.deepEqual(disabledRes, { ok: true, enabled: false });
  assert.equal(disableCalls, 1);
});

test("setAutostartEnabled maneja rechazos sin lanzar y preserva el estado real", async () => {
  const adapter: AutostartAdapter = {
    isEnabled: async () => true,
    enable: async () => {
      throw new Error("permission denied");
    },
    disable: async () => {
      throw new Error("permission denied");
    },
  };

  const res = await setAutostartEnabled(false, adapter);
  assert.deepEqual(res, { ok: false, enabled: true });
});

test("Preferences ubica el toggle de autoarranque debajo de Editor predeterminado y usa el helper seguro", () => {
  const preferencesPath = new URL("../src/pages/Preferences.tsx", import.meta.url);
  const code = fs.readFileSync(preferencesPath, "utf-8");

  const defaultEditorIdx = code.indexOf("{/* Editor predeterminado */}");
  const autostartIdx = code.indexOf("{/* Abrir al iniciar el equipo */}");
  const dictationTabIdx = code.indexOf('activeTab === "dictation"');

  assert.ok(defaultEditorIdx !== -1, "Debe existir la sección Editor predeterminado");
  assert.ok(autostartIdx !== -1, "Debe existir la sección Abrir al iniciar el equipo");
  assert.ok(dictationTabIdx !== -1, "Debe existir la pestaña dictation");
  assert.ok(
    autostartIdx > defaultEditorIdx && autostartIdx < dictationTabIdx,
    "Abrir al iniciar el equipo debe ubicarse justo debajo de Editor predeterminado en General"
  );
  assert.ok(code.includes("readAutostartEnabled"));
  assert.ok(code.includes("setAutostartEnabled"));
  assert.ok(code.includes("isAutostartRestrictedInDev"));
  assert.ok(code.includes("autostartDevRestricted"));
  assert.ok(code.includes('role="switch"'));
});

test("en modo desarrollo/debug el autoarranque se reporta deshabilitado y nunca invoca enable()", async () => {
  let enableCalls = 0;
  let disableCalls = 0;

  const adapter: AutostartAdapter = {
    isEnabled: async () => true,
    enable: async () => {
      enableCalls += 1;
    },
    disable: async () => {
      disableCalls += 1;
    },
  };

  assert.equal(await isAutostartRestrictedInDev(true, async () => false), true);
  assert.equal(await isAutostartRestrictedInDev(false, async () => true), true);
  assert.equal(await isAutostartRestrictedInDev(false, async () => false), false);

  assert.equal(await readAutostartEnabled(adapter, { isDev: true }), false);

  const res = await setAutostartEnabled(true, adapter, { isDev: true });
  assert.deepEqual(res, { ok: false, enabled: false });
  assert.equal(enableCalls, 0);
  assert.equal(disableCalls, 0);
});

test("migrated.json incluye permisos de autostart", () => {
  const capPath = new URL("../src-tauri/capabilities/migrated.json", import.meta.url);
  const cap = JSON.parse(fs.readFileSync(capPath, "utf-8")) as { permissions: unknown[] };
  for (const perm of ["autostart:allow-enable", "autostart:allow-disable", "autostart:allow-is-enabled"]) {
    assert.ok(cap.permissions.includes(perm), `Falta permiso ${perm} en migrated.json`);
  }
});
