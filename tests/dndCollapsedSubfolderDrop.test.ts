import { test } from "node:test";
import assert from "node:assert/strict";
import { fileGroupContainer, fileGroupKey, insertFileFirst } from "../src/dnd-explorer/dropScope.ts";
import { folderOrderKey } from "../src/utils/folderOrderKey.ts";
import { flattenVisible } from "../src/utils/flattenExplorer.ts";
import { buildFolderTree } from "../src/utils/folderTree.ts";

test("archivos y subcarpetas del mismo padre no comparten grupo de ordenamiento", () => {
  assert.notEqual(fileGroupKey("P"), folderOrderKey("P"));
  assert.equal(fileGroupContainer(fileGroupKey("P/S")), "P/S");
  assert.equal(fileGroupContainer(fileGroupKey("")), "");
  assert.equal(fileGroupContainer(folderOrderKey("P")), undefined);
});

test("soltar sobre la carpeta como destino inserta en la primera posición conservando el orden", () => {
  assert.deepEqual(insertFileFirst(["P/S/a.md", "P/S/b.md"], "P/S/n.md", "P/n.md"), ["P/S/n.md", "P/S/a.md", "P/S/b.md"]);
  assert.deepEqual(insertFileFirst([], "P/S/n.md", "P/n.md"), ["P/S/n.md"]);
});

test("una subcarpeta plegada conserva sus archivos disponibles aunque sus filas estén cerradas", () => {
  const rows = flattenVisible(buildFolderTree(["P", "P/S"], ["P/n.md", "P/S/a.md", "P/S/b.md"]), { "P/S": false }, false);
  const inner = rows.filter(r => r.kind === "file" && r.path.startsWith("P/S/"));
  assert.deepEqual(inner.map(r => r.path), ["P/S/a.md", "P/S/b.md"]);
  assert.ok(inner.every(r => !r.open));
  assert.equal(rows.find(r => r.path === "P/S")?.open, true);
  assert.deepEqual(insertFileFirst(inner.map(r => r.path), "P/S/n.md", "P/n.md"), ["P/S/n.md", "P/S/a.md", "P/S/b.md"]);
});

test("una posición específica elegida entre archivos se respeta (no se fuerza al inicio)", () => {
  const list = ["P/S/a.md", "P/S/b.md"];
  const specific = [list[0], "P/S/n.md", list[1]];
  assert.notEqual(insertFileFirst(list, "P/S/n.md", "P/n.md")[0], specific[0]);
  assert.deepEqual(specific, ["P/S/a.md", "P/S/n.md", "P/S/b.md"]);
});
