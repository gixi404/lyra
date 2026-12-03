import { test } from "node:test";
import assert from "node:assert/strict";
import { isPointerInside, isValidFileDropScope } from "../src/dnd-explorer/dropScope.ts";

const bounds = { left: 0, right: 300, top: 0, bottom: 600 };
const folders = ["A", "A/B"];

test("soltar dentro de una carpeta válida (o la raíz) es destino válido", () => {
  assert.equal(isValidFileDropScope({ containerKey: "A/B", folders, pointerInside: isPointerInside(bounds, 100, 100) }), true);
  assert.equal(isValidFileDropScope({ containerKey: "", folders, pointerInside: true }), true);
});

test("soltar fuera del explorador se cancela", () => {
  assert.equal(isPointerInside(bounds, 500, 100), false);
  assert.equal(isValidFileDropScope({ containerKey: "A", folders, pointerInside: false }), false);
});

test("un contenedor inexistente o indefinido se cancela", () => {
  assert.equal(isValidFileDropScope({ containerKey: "Z", folders, pointerInside: true }), false);
  assert.equal(isValidFileDropScope({ containerKey: undefined, folders, pointerInside: true }), false);
});
