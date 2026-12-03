import { test } from "node:test";
import assert from "node:assert/strict";
import { placeFolder, applyFolderPlacement } from "../src/dnd-explorer/folderPlacement.ts";
import { isFileDropBlockedByFolderRow } from "../src/dnd-explorer/dropScope.ts";
import { flattenVisible } from "../src/utils/flattenExplorer.ts";
import { buildFolderTree } from "../src/utils/folderTree.ts";

const folders = ["P", "P/A", "P/B", "P/C", "Q"];
const files = ["P/f1.md", "P/f2.md"];
const rows = () => flattenVisible(buildFolderTree(folders, files), {}, false);
const row = (path: string) => rows().find(r => r.path === path)!;

test("los archivos siempre quedan debajo de todas las subcarpetas de su padre", () => {
  const paths = rows().map(r => r.path);
  const lastFolder = Math.max(...["P/A", "P/B", "P/C"].map(p => paths.indexOf(p)));
  assert.ok(paths.indexOf("P/f1.md") > lastFolder);
  assert.ok(paths.indexOf("P/f2.md") > paths.indexOf("P/f1.md"));
});

test("un archivo no puede soltarse sobre bordes de subcarpetas, solo en su centro", () => {
  assert.equal(isFileDropBlockedByFolderRow("folder", "before"), true);
  assert.equal(isFileDropBlockedByFolderRow("folder", "after"), true);
  assert.equal(isFileDropBlockedByFolderRow("folder", "inside"), false);
  assert.equal(isFileDropBlockedByFolderRow("file", "before"), false);
});

test("las subcarpetas hermanas se reordenan libremente", () => {
  const p = placeFolder(rows(), row("P/A"), row("P/C"), "after");
  assert.deepEqual(p?.siblings, ["P/B", "P/C", "P/A"]);
  const q = placeFolder(rows(), row("P/C"), row("P/A"), "before");
  assert.deepEqual(q?.siblings, ["P/C", "P/A", "P/B"]);
});

test("las subcarpetas pueden moverse dentro de otra carpeta, pero no mezclarse con archivos", () => {
  assert.equal(placeFolder(rows(), row("P/A"), row("P/B"), "inside")?.newPath, "P/B/A");
  assert.equal(placeFolder(rows(), row("P/A"), row("Q"), "before")?.newPath, "A");
  assert.equal(placeFolder(rows(), row("P/A"), row("P/f1.md"), "after"), null);
});

test("el nuevo orden de hermanas se persiste sin tocar el orden de otros padres", () => {
  const p = placeFolder(rows(), row("P/A"), row("P/C"), "after")!;
  const next = applyFolderPlacement({ Q: ["x"] }, p);
  assert.deepEqual(next.P, ["P/B", "P/C", "P/A"]);
  assert.deepEqual(next.Q, ["x"]);
});
