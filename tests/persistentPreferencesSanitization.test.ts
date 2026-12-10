import test from "node:test";
import assert from "node:assert/strict";
import {
  PERSISTENT_KEYS,
  GLOBAL_PERSISTENT_KEYS,
  WORKSPACE_PERSISTENT_KEYS,
  canonicalizeSanitizedPreferences,
} from "../src/utils/persistentPreferences.ts";

const FORBIDDEN_KEY_PATTERNS = [
  /token/i,
  /refresh/i,
  /secret/i,
  /oauth/i,
  /credential/i,
  /password/i,
  /auth/i,
  /path/i,
  /dir$/i,
  /app_data/i,
  /home/i,
  /documents/i,
  /pending/i,
  /updated_at/i,
  /gdrive/i,
];

const EXPLICIT_LOCAL_ONLY_KEYS = [
  "lyra_drive_backup_pending",
  "lyra_preferences_updated_at",
  "access_token",
  "refresh_token",
  "id_token",
  "client_secret",
  "gdrive_token",
  "app_data_dir",
  "workspace_dir",
  "documents_path",
];

test("PERSISTENT_KEYS nunca incluye credenciales, tokens, rutas de máquina ni marcadores locales", () => {
  const allKeys = [...PERSISTENT_KEYS] as string[];
  const keySet = new Set<string>(allKeys);
  assert.deepEqual(
    allKeys,
    [...GLOBAL_PERSISTENT_KEYS, ...WORKSPACE_PERSISTENT_KEYS],
    "PERSISTENT_KEYS debe ser la unión exacta de claves globales y de workspace"
  );

  for (const forbidden of EXPLICIT_LOCAL_ONLY_KEYS) {
    assert.equal(
      keySet.has(forbidden),
      false,
      `La clave prohibida '${forbidden}' no puede estar en PERSISTENT_KEYS`
    );
  }

  for (const key of allKeys) {
    for (const pattern of FORBIDDEN_KEY_PATTERNS) {
      assert.equal(
        pattern.test(key),
        false,
        `La clave '${key}' coincide con el patrón sensible/local ${pattern}`
      );
    }
  }
});

test("canonicalizeSanitizedPreferences descarta claves sensibles, rutas locales y marcadores ajenos", () => {
  const dirtyRemote = JSON.stringify({
    schemaVersion: 1,
    preferences: {
      theme: "dark",
      "app-language": "es",
      access_token: "ya29.secret",
      refresh_token: "1//secret",
      id_token: "eyJ...",
      lyra_drive_backup_pending: "1",
      lyra_preferences_updated_at: "1700000000",
      workspace_dir: "/home/user/Documents/lyra",
      app_data_dir: "/home/user/.local/share/com.lyra.dev",
      client_secret: "GOCSPX-xxx",
    },
  });

  const sanitized = canonicalizeSanitizedPreferences(dirtyRemote);
  assert.ok(sanitized);
  assert.deepEqual(Object.keys(sanitized), ["app-language", "theme"]);
  assert.equal(sanitized["theme"], "dark");
  assert.equal(sanitized["app-language"], "es");
});
