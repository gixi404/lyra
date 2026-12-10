import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { configStore } from "../src/store/configStore.ts";
import {
  getFolderDividerColor,
  getFolderDividerColors,
  getFolderIconColor,
  getFolderTextColor,
  remapFolderAppearance,
  resolveDividerColor,
  resolveFolderColor,
  setFolderDividerColor,
  setFolderIconColor,
  setFolderTextColor,
} from "../src/utils/folderAppearance.ts";

function setupWindow() {
  const local = new Map<string, string>();
  (globalThis as unknown as { window: unknown }).window = {
    localStorage: {
      getItem: (k: string) => (local.has(k) ? local.get(k)! : null),
      setItem: (k: string, v: string) => { local.set(k, String(v)); },
      removeItem: (k: string) => { local.delete(k); },
      clear: () => { local.clear(); },
      get length() { return local.size; },
      key: (i: number) => Array.from(local.keys())[i] ?? null,
    },
    matchMedia: () => ({ matches: false, media: "", addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, onchange: null, dispatchEvent: () => false }),
    __TAURI_INTERNALS__: { invoke: async () => undefined },
    __LYRA_METADATA_TEST_BYPASS__: true,
  };
  configStore.setState({ prefTick: 0 } as never);
  return local;
}

function read(relativePath: string): string {
  return readFileSync(new URL(`../${relativePath}`, import.meta.url), "utf-8");
}

test("el color del divisor es independiente del color de texto y del icono, y se puede quitar", () => {
  setupWindow();
  setFolderTextColor("Trabajo", "blue");
  setFolderIconColor("Trabajo", "red");
  setFolderDividerColor("Trabajo", "green");

  assert.equal(getFolderDividerColor("Trabajo"), "green");
  assert.equal(getFolderTextColor("Trabajo"), "blue");
  assert.equal(getFolderIconColor("Trabajo"), "red");
  assert.ok(resolveFolderColor("green", true));

  setFolderDividerColor("Trabajo", undefined);
  assert.equal(getFolderDividerColors()["Trabajo"], undefined);
  assert.equal(getFolderTextColor("Trabajo"), "blue");
  assert.equal(getFolderIconColor("Trabajo"), "red");
});

test("todos los colores del divisor son suaves y translúcidos en ambos temas", () => {
  setupWindow();
  for (const key of ["slate", "red", "amber", "mint", "plum"] as const) {
    for (const isDay of [true, false]) {
      const base = resolveFolderColor(key, isDay)!;
      assert.match(base, /^#[0-9a-f]{6}$/i);
      const divider = resolveDividerColor(key, isDay)!;
      assert.equal(divider, `${base}33`, `${key} debe conservar el tono con 20% de opacidad`);
    }
  }
  assert.equal(resolveDividerColor("default", true), undefined);
});

test("el color del divisor se remapea al mover o renombrar la carpeta", () => {
  setupWindow();
  setFolderDividerColor("A", "mint");
  setFolderDividerColor("A/B", "amber");
  remapFolderAppearance("A", "Ren/A");
  assert.deepEqual(getFolderDividerColors(), { "Ren/A": "mint", "Ren/A/B": "amber" });
});

test("el color del divisor se persiste y se limpia junto al resto de la apariencia", () => {
  const prefs = read("src/utils/persistentPreferences.ts");
  assert.ok(prefs.includes('"folderDividerColors"'), "debe registrarse en PERSISTENT_KEYS");
  assert.ok(prefs.includes("folderDividerColors?: string"), "debe declararse en PreferencesData");

  for (const file of [
    "src/utils/metadataIdentity.ts",
    "src/utils/pathOperations.ts",
    "src/utils/deletedPathCleanup.ts",
    "src/pages/List.tsx",
  ]) {
    assert.ok(read(file).toLowerCase().includes("folderdividercolor"), `${file} debe gestionar el color del divisor`);
  }
});

test("el diálogo muestra 'Color' una sola vez junto al switch y aplica el color al borde de cada archivo", () => {
  const dialog = read("src/components/FolderAppearanceDialog.tsx");
  const es = read("src/i18n/es.ts");
  assert.ok(dialog.includes('<p className={sectionTitleClass}>{t("explorer.appearanceDialog.colorTitle")}</p>'), "debe mostrar 'Color' una sola vez");
  assert.ok(es.includes('colorTitle: "Color"'));
  assert.ok(dialog.includes('t("explorer.appearanceDialog.targetFolder")') && es.includes('targetFolder: "Carpeta"'), "el switch debe ofrecer Carpeta");
  assert.ok(dialog.includes('t("explorer.appearanceDialog.targetTitle")') && es.includes('targetTitle: "Titulo"'), "el switch debe ofrecer Titulo");
  assert.ok(dialog.includes('t("explorer.appearanceDialog.targetDivider")') && es.includes('targetDivider: "Divisor"'), "el switch debe ofrecer Divisor");
  assert.ok(!dialog.includes('label: "Color '), "las opciones del switch no deben repetir la palabra Color");
  assert.ok(dialog.includes("setFolderDividerColor(folderPath, value)"), "la pestaña debe guardar el color elegido");

  const item = read("src/components/ItemFile.tsx");
  assert.ok(item.includes("resolveDividerColor(getFolderDividerColor(getFileDirectory(fileName)), isDay)"), "debe resolver el color suave del divisor");
  assert.ok(item.includes("borderColor: dividerColor"), "debe teñir la línea divisoria del archivo");
  assert.ok(item.includes("dividerColor && !isExiting"), "la salida animada debe conservar el borde transparente");
});
