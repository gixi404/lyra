import assert from "node:assert/strict";
import test from "node:test";
import { clearCaretParticles, spawnCaretParticles } from "../src/utils/caretParticles.ts";
import {
  computeCaretParticleCoords,
  createCaretMeasureCache,
  invalidateCaretMeasureCache,
  measureCaretIncremental,
} from "../src/utils/caretMeasure.ts";

interface MockParticleNode {
  style: Record<string, string>;
  removed: boolean;
  cancelledCount: number;
  animate: () => { onfinish: (() => void) | null; oncancel: (() => void) | null; cancel: () => void };
  getAnimations: () => Array<{ cancel: () => void }>;
  remove: () => void;
}

function createMockContainer() {
  const children: MockParticleNode[] = [];
  const container = {
    get childElementCount() {
      return children.length;
    },
    get firstElementChild() {
      return (children[0] ?? null) as unknown as Element | null;
    },
    appendChild(node: MockParticleNode) {
      children.push(node);
      return node;
    },
  };
  return { container: container as unknown as HTMLElement, children };
}

function installMockDocument(childrenRef: MockParticleNode[]) {
  Object.defineProperty(globalThis, "document", {
    value: {
      createElement: () => {
        let oncancel: (() => void) | null = null;
        const node: MockParticleNode = {
          style: {},
          removed: false,
          cancelledCount: 0,
          animate: () => ({
            onfinish: null,
            set oncancel(fn: (() => void) | null) {
              oncancel = fn;
            },
            get oncancel() {
              return oncancel;
            },
            cancel: () => {
              node.cancelledCount += 1;
              oncancel?.();
            },
          }),
          getAnimations: () => [
            {
              cancel: () => {
                node.cancelledCount += 1;
                oncancel?.();
              },
            },
          ],
          remove: () => {
            node.removed = true;
            const idx = childrenRef.indexOf(node);
            if (idx !== -1) childrenRef.splice(idx, 1);
          },
        };
        return node;
      },
    },
    configurable: true,
    writable: true,
  });
}

test("spawnCaretParticles caps active nodes and clearCaretParticles cancels animations", () => {
  const { container, children } = createMockContainer();
  installMockDocument(children);

  // Spawn repeatedly (20 bursts * 3-4 particles = 60-80 attempts)
  for (let i = 0; i < 20; i++) {
    spawnCaretParticles(container, 100 + i, 200, false);
  }

  // Must never exceed MAX_ACTIVE_PARTICLES (36) + up to 3 from final burst before cap check
  assert.ok(children.length <= 39, `Expected capped particles, got ${children.length}`);
  assert.ok(children.length > 0);

  const snapshot = [...children];
  clearCaretParticles(container);

  assert.equal(children.length, 0);
  for (const node of snapshot) {
    assert.equal(node.removed, true);
    assert.ok(node.cancelledCount >= 1);
  }
});

test("computeCaretParticleCoords centers on caret height without double-counting leading", () => {
  const coords = computeCaretParticleCoords(
    {
      caretTop: 2476.6,
      caretLeft: 412,
      caretHeight: 21,
      lineHeight: 34.2,
    },
    2100
  );

  assert.equal(coords.x, 412);
  // 2476.6 - 2100 + 21 * 0.5 = 387.1 (centered on caret, not + lineHeight * 0.45)
  assert.ok(Math.abs(coords.y - 387.1) < 0.001);

  const fallbackCoords = computeCaretParticleCoords(
    {
      caretTop: 100,
      caretLeft: 50,
      caretHeight: 0,
      lineHeight: 30,
    },
    20
  );
  assert.equal(fallbackCoords.x, 50);
  assert.equal(fallbackCoords.y, 95);
});

test("measureCaretIncremental caches styles and measures only current paragraph on typing", () => {
  const LINE_HEIGHT = 34;
  const PADDING_TOP = 70;
  const CARET_HEIGHT = 21;

  let computedStyleCalls = 0;
  const assignedTexts: string[] = [];

  const mockMirror = {
    style: {} as Record<string, string>,
    _text: "",
    _children: [] as Array<{ textContent: string; offsetTop: number; offsetLeft: number; offsetHeight: number }>,
    set textContent(val: string) {
      this._text = val;
      this._children = [];
      assignedTexts.push(val);
    },
    get textContent() {
      return this._text;
    },
    appendChild(child: { textContent: string; offsetTop: number; offsetLeft: number; offsetHeight: number }) {
      const lines = this._text.split("\n");
      const completedLines = lines.length - 1;
      const lastLineLen = lines[lines.length - 1].length;
      child.offsetTop = completedLines * LINE_HEIGHT;
      child.offsetLeft = 320 + lastLineLen * 9;
      child.offsetHeight = CARET_HEIGHT;
      this._children.push(child);
      return child;
    },
  };

  Object.defineProperty(globalThis, "document", {
    value: {
      body: { appendChild: () => {} },
      createElement: (tag: string) => {
        if (tag === "div") return mockMirror;
        return { textContent: "", offsetTop: 0, offsetLeft: 0, offsetHeight: 0 };
      },
    },
    configurable: true,
    writable: true,
  });

  Object.defineProperty(globalThis, "window", {
    value: {
      getComputedStyle: () => {
        computedStyleCalls += 1;
        return {
          paddingTop: `${PADDING_TOP}px`,
          paddingLeft: "320px",
          paddingRight: "320px",
          lineHeight: `${LINE_HEIGHT}px`,
          fontSize: "18px",
          fontFamily: "monospace",
          fontWeight: "400",
          fontStyle: "normal",
          letterSpacing: "normal",
          wordSpacing: "0px",
          tabSize: "8",
          textAlign: "left",
          textIndent: "0px",
        };
      },
    },
    configurable: true,
    writable: true,
  });

  const prefixLines = Array.from({ length: 100 }, (_, i) => `Paragraph ${i + 1} content`).join("\n");
  const initialDoc = `${prefixLines}\nab`;
  const textarea = {
    value: initialDoc,
    clientWidth: 1000,
  } as unknown as HTMLTextAreaElement;

  const mirrorRef = { current: null as HTMLDivElement | null };
  const cache = createCaretMeasureCache();
  const layoutKey = "1000|18px|font-duo|left|0|1";

  // 1. Cold measurement at end of long document
  const m1 = measureCaretIncremental(textarea, initialDoc.length, layoutKey, mirrorRef, cache);
  assert.equal(computedStyleCalls, 1);
  assert.equal(m1.caretTop, PADDING_TOP + 100 * LINE_HEIGHT);
  assert.equal(m1.caretLeft, 320 + 2 * 9);

  // 2. Typing within the same paragraph must NOT re-read computedStyle or measure prefix
  assignedTexts.length = 0;
  textarea.value = `${prefixLines}\nabc`;
  const m2 = measureCaretIncremental(textarea, textarea.value.length, layoutKey, mirrorRef, cache);
  assert.equal(computedStyleCalls, 1);
  assert.deepEqual(assignedTexts, ["abc"]);
  assert.equal(m2.caretTop, PADDING_TOP + 100 * LINE_HEIGHT);
  assert.equal(m2.caretLeft, 320 + 3 * 9);

  // 3. Pressing Enter advances prefixHeight by 1 paragraph without measuring the whole doc
  assignedTexts.length = 0;
  textarea.value = `${prefixLines}\nabc\nd`;
  const m3 = measureCaretIncremental(textarea, textarea.value.length, layoutKey, mirrorRef, cache);
  assert.equal(computedStyleCalls, 1);
  assert.deepEqual(assignedTexts, ["abc\n", "d"]);
  assert.equal(m3.caretTop, PADDING_TOP + 101 * LINE_HEIGHT);
  assert.equal(m3.caretLeft, 320 + 1 * 9);

  // 4. Moving cursor up one line (without text length change) subtracts 1 paragraph incrementally
  assignedTexts.length = 0;
  const prevLinePos = textarea.value.length - 2; // end of "abc" line
  const m4 = measureCaretIncremental(textarea, prevLinePos, layoutKey, mirrorRef, cache);
  assert.equal(computedStyleCalls, 1);
  assert.deepEqual(assignedTexts, ["abc\n", "abc"]);
  assert.equal(m4.caretTop, PADDING_TOP + 100 * LINE_HEIGHT);

  // 5. Backspace across newline (text length shrinks) recomputes prefix cleanly
  assignedTexts.length = 0;
  textarea.value = `${prefixLines}\nabc`;
  const m5a = measureCaretIncremental(textarea, textarea.value.length, layoutKey, mirrorRef, cache);
  assert.equal(m5a.caretTop, PADDING_TOP + 100 * LINE_HEIGHT);

  // 6. Cache invalidation forces a clean prefix re-measure on next call
  invalidateCaretMeasureCache(cache);
  assignedTexts.length = 0;
  const m5 = measureCaretIncremental(textarea, textarea.value.length, layoutKey, mirrorRef, cache);
  assert.equal(computedStyleCalls, 1);
  assert.equal(assignedTexts.length, 2);
  assert.equal(m5.caretTop, PADDING_TOP + 100 * LINE_HEIGHT);
});
