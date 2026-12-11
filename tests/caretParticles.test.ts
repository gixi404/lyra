import assert from "node:assert/strict";
import test from "node:test";
import { clearCaretParticles, spawnCaretParticles } from "../src/utils/caretParticles.ts";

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
