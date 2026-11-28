import { test } from "node:test";
import assert from "node:assert/strict";
import { getExplorerRowKey, remapExplorerKeys } from "../src/utils/explorerKeys.ts";

test("un movimiento de carpeta conserva la identidad de la fila aunque ya existiera una clave en destino", () => {
  const sourceKey = getExplorerRowKey("folder", "A");
  // La proyección optimista crea una clave temporal para la ruta destino.
  const temporaryKey = getExplorerRowKey("folder", "B/A");
  assert.notEqual(sourceKey, temporaryKey);

  remapExplorerKeys([{ oldPath: "A", newPath: "B/A" }], { oldPath: "A", newPath: "B/A" });

  assert.equal(getExplorerRowKey("folder", "B/A"), sourceKey,
    "la fila movida debe conservar su identidad, no la clave optimista temporal");
});
