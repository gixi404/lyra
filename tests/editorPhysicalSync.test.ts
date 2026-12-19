import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { EditorSyncCoordinator } from "../src/utils/editorSyncCoordinator.ts";

test("autosave and flush persist the latest edited content to the physical file on disk", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lyra-physical-sync-"));
  const fileName = "nota.txt";
  const filePath = path.join(tmpDir, fileName);

  try {
    fs.writeFileSync(filePath, "contenido inicial", "utf8");

    const coordinator = new EditorSyncCoordinator({
      fileName,
      initialContent: "contenido inicial",
      autosaveDebounceMs: 25,
      draftDebounceMs: 10,
      saveFileContent: async (name, content) => {
        const target = path.join(tmpDir, name);
        const temp = path.join(tmpDir, `.tmp-${Date.now()}-${Math.random()}`);
        fs.writeFileSync(temp, content, "utf8");
        fs.renameSync(temp, target);
      },
      readFileContent: async (name) => fs.readFileSync(path.join(tmpDir, name), "utf8"),
    });

    coordinator.handleUserContentChange("primera edicion");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(fs.readFileSync(filePath, "utf8"), "primera edicion");
    assert.equal(coordinator.getIsDirty(), false);

    coordinator.handleUserContentChange("ultima edicion guardada");
    const flushed = await coordinator.flushAutosave();
    assert.equal(flushed, true);
    assert.equal(fs.readFileSync(filePath, "utf8"), "ultima edicion guardada");
    assert.equal(coordinator.getIsDirty(), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
