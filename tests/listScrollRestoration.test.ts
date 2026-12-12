import assert from "node:assert/strict";
import test from "node:test";
import {
  applyListScroll,
  captureListScroll,
  freezeListScrollCapture,
  getListScroll,
  resetAllListScroll,
  setListScroll,
  unfreezeListScrollCapture,
} from "../src/utils/listScroll.ts";
import { workspaceStore } from "../src/store/workspaceStore.ts";

function setupMockDom(initialScrollHeight = 1200, clientHeight = 400) {
  const classes = new Set<string>(["in-list-scroll"]);
  const container = {
    id: "lyra-list-scroll-container",
    scrollTop: 0,
    scrollHeight: initialScrollHeight,
    clientHeight,
  };
  const sessionMap = new Map<string, string>();
  const mockSessionStorage = {
    getItem: (k: string) => sessionMap.get(k) ?? null,
    setItem: (k: string, v: string) => { sessionMap.set(k, v); },
    removeItem: (k: string) => { sessionMap.delete(k); },
  };

  (globalThis as Record<string, unknown>).document = {
    documentElement: {
      classList: {
        add: (c: string) => classes.add(c),
        remove: (c: string) => classes.delete(c),
        contains: (c: string) => classes.has(c),
      },
      scrollTop: 0,
      scrollHeight: initialScrollHeight,
      clientHeight,
    },
    body: { scrollTop: 0, scrollHeight: initialScrollHeight, clientHeight },
    getElementById: (id: string) => (id === "lyra-list-scroll-container" ? container : null),
  };
  (globalThis as Record<string, unknown>).window = {
    sessionStorage: mockSessionStorage,
    scrollY: 0,
    innerHeight: clientHeight,
    scrollTo: () => {},
  };

  return { container, classes };
}

test("scroll restoration preserves 420 across editor navigation and async list load", () => {
  const { container, classes } = setupMockDom(1200, 400);
  unfreezeListScrollCapture();
  resetAllListScroll();

  // 1. User scrolls list to 420
  container.scrollTop = 420;
  setListScroll(container.scrollTop, "active");
  assert.equal(getListScroll("active"), 420);

  // 2. User opens a note -> freeze capture & enter editor, container unmounts (scrollTop=0)
  captureListScroll("active");
  freezeListScrollCapture();
  classes.add("in-editor");
  container.scrollTop = 0;
  setListScroll(0, "active");
  assert.equal(getListScroll("active"), 420, "unmount/editor transition must not overwrite 420 with 0");

  // 3. User returns to list -> initially empty (scrollHeight === clientHeight)
  classes.delete("in-editor");
  unfreezeListScrollCapture();
  container.scrollHeight = 400; // maxScroll === 0 while loading
  assert.equal(getListScroll("active"), 420);

  // 4. Files finish loading asynchronously -> scrollHeight becomes 1200, applyListScroll restores 420
  container.scrollHeight = 1200;
  const applied = applyListScroll(getListScroll("active"));
  assert.equal(applied, 420);
  assert.equal(container.scrollTop, 420);
});

test("scroll positions are isolated per folder/view and cleared on workspace epoch change", () => {
  setupMockDom(1200, 400);
  unfreezeListScrollCapture();
  resetAllListScroll();

  setListScroll(420, "active", "");
  setListScroll(180, "active", "Proyectos");
  setListScroll(90, "paper", "");

  assert.equal(getListScroll("active", ""), 420);
  assert.equal(getListScroll("active", "Proyectos"), 180);
  assert.equal(getListScroll("paper", ""), 90);

  // Changing workspace epoch clears stored positions
  const prevEpoch = workspaceStore.getState().epoch;
  workspaceStore.setState({ epoch: prevEpoch + 1 });
  assert.equal(getListScroll("active", "Proyectos"), 0);
});
