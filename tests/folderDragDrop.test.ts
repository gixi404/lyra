import { test } from "node:test";
import assert from "node:assert/strict";
import { applyFolderPlacement, placeFolder } from "../src/dnd-explorer/folderPlacement.ts";
import { flattenVisible } from "../src/utils/flattenExplorer.ts";
import { buildFolderTree, remapPath } from "../src/utils/folderTree.ts";

test("folder center and edges resolve the parent and sibling slot from the anchor", () => {
  const folders = ["Lyra", "Relatos", "Relatos/Archivo", "Relatos/Archivo/Sub", "Lyra/Anterior", "Lyra/Posterior"];
  const files = ["Relatos/Archivo/Sub/Nota.md"];
  const rows = flattenVisible(buildFolderTree(folders, files), {});
  const source = rows.find(row => row.path === "Relatos/Archivo")!;
  const lyra = rows.find(row => row.path === "Lyra")!;
  const anchor = rows.find(row => row.path === "Lyra/Posterior")!;
  const placement = placeFolder(rows, source, anchor, "before")!;
  assert.equal(placement.parent, "Lyra");
  assert.deepEqual(placement.siblings, ["Lyra/Anterior", "Lyra/Archivo", "Lyra/Posterior"]);
  assert.deepEqual(placeFolder(rows, source, anchor, "after")?.siblings,
    ["Lyra/Anterior", "Lyra/Posterior", "Lyra/Archivo"]);
  assert.equal(placeFolder(rows, source, lyra, "inside")?.newPath, "Lyra/Archivo");
  assert.equal(placeFolder(rows, source, rows[0], "inside")?.newPath, "Archivo");

  const order = applyFolderPlacement({ Relatos: ["Relatos/Archivo"], "Relatos/Archivo": ["Relatos/Archivo/Sub"] }, placement);
  assert.deepEqual(order, { Relatos: [], "Lyra/Archivo": ["Lyra/Archivo/Sub"], Lyra: placement.siblings });
  const project = (path: string) => remapPath(path, placement.oldPath, placement.newPath);
  const tree = buildFolderTree(folders.map(project), files.map(project), order);
  const projected = flattenVisible(tree, {}, true, order);
  assert.deepEqual(projected.map(row => [row.path, row.depth]), [
    ["", 0], ["Lyra", 0], ["Lyra/Anterior", 1], ["Lyra/Archivo", 1], ["Lyra/Archivo/Sub", 2],
    ["Lyra/Archivo/Sub/Nota.md", 3], ["Lyra/Posterior", 1], ["Relatos", 0],
  ]);
});

test("folder can be dropped inside a collapsed destination", () => {
  const rows = flattenVisible(buildFolderTree(["A", "A/Sub", "B", "B/Sub"], []), {
    A: false,
    B: false,
  });
  const source = rows.find(row => row.path === "A")!;
  const collapsedDestination = rows.find(row => row.path === "B")!;
  assert.equal(rows.find(row => row.path === "B/Sub")?.open, false);
  assert.equal(placeFolder(rows, source, collapsedDestination, "inside")?.newPath, "B/A");
});

test("physical Lyra can be moved while cycles and occupied paths are rejected", () => {
  const rows = flattenVisible(buildFolderTree(["Lyra", "Lyra/Sub", "Relatos", "Relatos/Archivo"],
    ["Relatos/Lyra"]), {});
  const root = rows[0];
  const source = rows.find(row => row.path === "Lyra")!;
  const descendant = rows.find(row => row.path === "Lyra/Sub")!;
  const parent = rows.find(row => row.path === "Relatos")!;
  const child = rows.find(row => row.path === "Relatos/Archivo")!;
  assert.deepEqual(placeFolder(rows, root, parent, "inside")?.siblings, ["", "Relatos/Archivo"]);
  assert.deepEqual(placeFolder(rows, root, child, "before")?.siblings, ["", "Relatos/Archivo"]);
  assert.deepEqual(placeFolder(rows, root, parent, "after")?.siblings, ["Lyra", "Relatos", ""]);
  assert.deepEqual(placeFolder(rows, parent, root, "before")?.siblings, ["Relatos", "", "Lyra"]);
  assert.equal(placeFolder(rows, source, source, "inside"), null);
  assert.equal(placeFolder(rows, source, descendant, "before"), null);
  assert.equal(placeFolder(rows, source, descendant, "inside"), null);
  assert.equal(placeFolder(rows, source, parent, "inside"), null);
  assert.equal(placeFolder(rows, source, child, "inside")?.newPath, "Relatos/Archivo/Lyra");
});


test("virtual Lyra changes explorer parents without moving its notes", () => {
  const folders = ["A", "B", "B/Nivel", "B/Nivel/Una", "B/Nivel/Otra"];
  const files = ["Raiz.md", "B/Nivel/Nota.md"];
  const order = { $top: ["", "A", "B"], "B/Nivel": ["B/Nivel/Una", "B/Nivel/Otra"] };
  const rows = flattenVisible(buildFolderTree(folders, files, order), {}, true, order);
  const root = rows.find(row => row.isRoot)!;
  const host = rows.find(row => row.path === "B/Nivel")!;
  const placement = placeFolder(rows, root, host, "inside")!;
  assert.equal(placement.oldPath, "");
  assert.equal(placement.newPath, "");
  assert.equal(placement.parent, "B/Nivel");
  const next = applyFolderPlacement(order, placement);
  assert.deepEqual(next, { $top: ["A", "B"], "B/Nivel": ["", "B/Nivel/Una", "B/Nivel/Otra"] });

  const nested = flattenVisible(buildFolderTree(folders, files, next), {}, true, next);
  assert.deepEqual(nested.map(row => [row.path, row.depth]), [
    ["A", 0], ["B", 0], ["B/Nivel", 1], ["", 2], ["Raiz.md", 3], ["B/Nivel/Una", 2], ["B/Nivel/Otra", 2],
    ["B/Nivel/Nota.md", 2],
  ]);
  const nestedRoot = nested.find(row => row.isRoot)!;
  assert.equal(nestedRoot.id, root.id);
  const aside = placeFolder(nested, nested.find(row => row.path === "A")!, nestedRoot, "before")!;
  assert.equal(aside.newPath, "B/Nivel/A");
  assert.deepEqual(aside.siblings, ["B/Nivel/A", "", "B/Nivel/Una", "B/Nivel/Otra"]);
  assert.equal(placeFolder(nested, host, nestedRoot, "inside"), null);

  const moveHost = placeFolder(nested, host, nested.find(row => row.path === "A")!, "inside")!;
  const moved = applyFolderPlacement(next, moveHost);
  assert.deepEqual(moved["A/Nivel"], ["", "A/Nivel/Una", "A/Nivel/Otra"]);
});


test("a physical folder named $top can host virtual Lyra independently of the first-level order", () => {
  const folders = ["$top", "Otro"];
  const files = ["Raiz.md"];
  const order = { $top: ["", "$top", "Otro"] };
  const rows = flattenVisible(buildFolderTree(folders, files, order), {}, true, order);
  const placement = placeFolder(rows, rows[0], rows.find(row => row.path === "$top")!, "inside")!;
  const next = applyFolderPlacement(order, placement);
  assert.deepEqual(next, { $top: ["$top", "Otro"], "$top/": [""] });
  const nested = flattenVisible(buildFolderTree(folders, files, next), {}, true, next);
  assert.equal(nested.find(row => row.isRoot)?.parent, "$top");
});
