import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { isPhysicallySafeSegment } from "../src/utils/visibleNames.ts";
import { readPaperList } from "../src/utils/archiveState.ts";
import { buildFolderTree, insertEntry } from "../src/utils/folderTree.ts";
import { flattenVisible } from "../src/utils/flattenExplorer.ts";

test("P0-2: isPhysicallySafeSegment is stateless across consecutive forbidden-char checks", () => {
  assert.equal(isPhysicallySafeSegment("a:b.txt", "file"), false);
  assert.equal(isPhysicallySafeSegment("a?.txt", "file"), false);
  assert.equal(isPhysicallySafeSegment("a*.txt", "file"), false);
  assert.equal(isPhysicallySafeSegment('a"b.txt', "file"), false);
  assert.equal(isPhysicallySafeSegment("a<b>.txt", "file"), false);
  assert.equal(isPhysicallySafeSegment("a|b.txt", "file"), false);
  assert.equal(isPhysicallySafeSegment("valid-note.txt", "file"), true);
});

test("P0-4: migrated.json restricts fs:scope from internal dotfiles while allowing preferences", () => {
  const capPath = path.resolve(process.cwd(), "src-tauri/capabilities/migrated.json");
  const cap = JSON.parse(fs.readFileSync(capPath, "utf8")) as {
    permissions: Array<string | { identifier: string; allow?: string[] }>;
  };
  const fsScope = cap.permissions.find(
    (p): p is { identifier: string; allow?: string[] } => typeof p === "object" && p.identifier === "fs:scope",
  );
  assert.ok(fsScope && Array.isArray(fsScope.allow));
  assert.equal(fsScope.allow.includes("$DOCUMENT/lyra/.*"), false);
  assert.equal(fsScope.allow.includes("$DOCUMENT/lyra/.*/*"), false);
  assert.equal(fsScope.allow.includes("$DOCUMENT/lyra/.preferences.json"), true);
  assert.equal(fsScope.allow.includes("$DOCUMENT/lyra/.preferences.json.bak"), true);
  assert.equal(fsScope.allow.includes("$DOCUMENT/lyra/.preferences.corrupt.json"), true);
});

test("P0-5: readPaperList safely handles valid, corrupt, non-array, and empty values", () => {
  assert.deepEqual(readPaperList('["a.md", "b.txt"]'), ["a.md", "b.txt"]);
  assert.deepEqual(readPaperList('["a.md", 123, null]'), ["a.md"]);
  assert.deepEqual(readPaperList("{corrupt-json"), []);
  assert.deepEqual(readPaperList('{"not":"array"}'), []);
  assert.deepEqual(readPaperList(""), []);
});

test("same-folder manual file reordering preserves first-to-last, last-to-first, intermediate, and consecutive moves", () => {
  const folders = ["B"];
  const files = ["B/Archivo1.md", "B/Archivo2.md", "B/Archivo3.md", "B/Archivo4.md"];
  const visibleInB = (order: Record<string, string[]>) =>
    flattenVisible(buildFolderTree(folders, files, {}, order), {}, true, {})
      .filter(r => r.kind === "file")
      .map(r => r.path);

  // 1. Move first file to end
  let order: Record<string, string[]> = { B: ["B/Archivo2.md", "B/Archivo3.md", "B/Archivo4.md", "B/Archivo1.md"] };
  assert.deepEqual(visibleInB(order), [
    "B/Archivo2.md",
    "B/Archivo3.md",
    "B/Archivo4.md",
    "B/Archivo1.md",
  ]);

  // 2. Move last file to beginning
  order = insertEntry(order, "B", "B/Archivo1.md", 0);
  assert.deepEqual(visibleInB(order), [
    "B/Archivo1.md",
    "B/Archivo2.md",
    "B/Archivo3.md",
    "B/Archivo4.md",
  ]);

  // 3. Intermediate & consecutive moves
  order = insertEntry(order, "B", "B/Archivo4.md", 1);
  order = insertEntry(order, "B", "B/Archivo2.md", 3);
  assert.deepEqual(visibleInB(order), [
    "B/Archivo1.md",
    "B/Archivo4.md",
    "B/Archivo3.md",
    "B/Archivo2.md",
  ]);
});
