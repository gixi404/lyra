import assert from "node:assert/strict";
import test from "node:test";
import { readNoteSortNames, remapNoteSortNames, sortNotePaths } from "../src/utils/noteSort.ts";
import { buildFileOrderFromPaths, remapManualFileOrder } from "../src/utils/manualOrder.ts";
import { buildFolderTree } from "../src/utils/folderTree.ts";

const original = ["Folder/Alpha.txt", "Folder/Middle.txt", "Folder/Omega.txt"];
const oldPath = original[1];
const newPath = "Folder/Zulu.txt";
const refreshed = [original[0], original[2], newPath];
const namesAfterRename = { [newPath]: oldPath };
const stats = Object.fromEntries([...original, newPath].map(path => [path, { mtime: 10, birthtime: 10 }]));

for (const option of ["mtime", "recent", "oldest", "random"] as const) {
  test(`rename keeps the slot in ${option} after a fresh disk listing`, () => {
    const previous = sortNotePaths([...original], option, stats, {});
    const expected = previous.map(path => path === oldPath ? newPath : path);
    assert.deepEqual(sortNotePaths([...refreshed], option, stats, namesAfterRename), expected);
  });
}

test("manual rename keeps the position of a note without a saved slot", () => {
  const order = remapManualFileOrder({}, { oldPath, newPath }, original, true);
  assert.deepEqual(buildFolderTree(["Folder"], refreshed, {}, order).folders[0].files,
    [original[0], newPath, original[2]]);
});

test("manual rename retains the assigned slot and removes an obsolete destination entry", () => {
  const order = remapManualFileOrder({ Folder: [newPath, original[2], oldPath, original[0]] },
    { oldPath, newPath }, original, false);
  assert.deepEqual(order.Folder, [original[2], newPath, original[0]]);
});

test("alphabetical modes sort by the new name", () => {
  assert.deepEqual(sortNotePaths([...refreshed], "az", stats, namesAfterRename), refreshed);
  assert.deepEqual(sortNotePaths([...refreshed], "za", stats, namesAfterRename), [...refreshed].reverse());
});

test("the real rename remap freezes the slot in every non-alphabetical mode", () => {
  const local = new Map<string, string>();
  (globalThis as unknown as { window: unknown }).window = {
    localStorage: {
      getItem: (key: string) => local.get(key) ?? null,
      setItem: (key: string, value: string) => { local.set(key, String(value)); },
      removeItem: (key: string) => { local.delete(key); },
      clear: () => local.clear(),
    },
  };

  remapNoteSortNames([{ oldPath, newPath }], true);
  const names = readNoteSortNames();
  assert.equal(names[newPath], oldPath);

  for (const option of ["mtime", "recent", "oldest", "random"] as const) {
    const before = sortNotePaths([...original], option, stats, {});
    const after = sortNotePaths([...refreshed], option, stats, names);
    assert.deepEqual(after, before.map(path => path === oldPath ? newPath : path), `slot changed in ${option}`);
  }
  assert.deepEqual(sortNotePaths([...refreshed], "az", stats, names), refreshed);
});

test("the real manual remap preserves the visible slot of an unpositioned note", () => {
  const visualOrder = ["Folder/Omega.txt", "Folder/Middle.txt", "Folder/Alpha.txt"];
  const savedOrder = buildFileOrderFromPaths(visualOrder);
  const nextOrder = remapManualFileOrder(savedOrder, { oldPath, newPath }, original, true);
  assert.deepEqual(buildFolderTree(["Folder"], refreshed, {}, nextOrder).folders[0].files,
    ["Folder/Omega.txt", newPath, "Folder/Alpha.txt"]);
});
