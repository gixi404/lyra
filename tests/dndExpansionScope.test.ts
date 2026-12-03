import { test } from "node:test";
import assert from "node:assert/strict";
import { fileGroupContainer, fileGroupKey, isPointerInExpansionScope } from "../src/dnd-explorer/dropScope.ts";

const base = { headingTop: 100, contentBottom: 300, previousContentBottom: 300 };

test("la carpeta expandida permanece abierta al recorrer su fila y su contenido", () => {
  for (const y of [100, 120, 180, 299, 300]) assert.equal(isPointerInExpansionScope({ ...base, pointerY: y }), true);
});

test("sale del ámbito por debajo del contenido o por encima de la fila", () => {
  assert.equal(isPointerInExpansionScope({ ...base, pointerY: 301 }), false);
  assert.equal(isPointerInExpansionScope({ ...base, pointerY: 99 }), false);
});

test("mientras el contenido crece (animación) un puntero más abajo no cuenta como salida", () => {
  assert.equal(isPointerInExpansionScope({ pointerY: 250, headingTop: 100, contentBottom: 140, previousContentBottom: 120 }), true);
  assert.equal(isPointerInExpansionScope({ pointerY: 250, headingTop: 100, contentBottom: 140, previousContentBottom: 140 }), false);
  assert.equal(isPointerInExpansionScope({ pointerY: 250, headingTop: 100, contentBottom: 140, previousContentBottom: undefined }), false);
});

test("la fila arrastrada reposicionada dentro del grupo destino conserva el ámbito de la carpeta", () => {
  const activeGroup = fileGroupKey("P/S");
  assert.equal(fileGroupContainer(activeGroup), "P/S");
  // Al incluir la fila arrastrada (286..339) en contentBottom, el puntero en 330 sigue dentro de P/S.
  assert.equal(isPointerInExpansionScope({ pointerY: 330, headingTop: 188, contentBottom: 339, previousContentBottom: 286 }), true);
});
