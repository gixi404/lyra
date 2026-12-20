import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import console from "node:console";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";

const site = process.env.LYRA_DND_TEST_SITE ?? "http://127.0.0.1:1420";
const driver = process.env.LYRA_DND_TEST_DRIVER ?? "http://127.0.0.1:9519";
const browser = process.env.LYRA_DND_TEST_BROWSER ?? "/usr/libexec/webkit2gtk-4.1/MiniBrowser";
const children = [];
const only = process.env.LYRA_DND_TEST_ONLY;
const directory = path => path.slice(0, Math.max(0, path.lastIndexOf("/")));

async function ready(url) {
  for (let attempt = 0; attempt < 60; attempt++) {
    try { if ((await globalThis.fetch(url)).ok) return; } catch { /* Service is starting. */ }
    await sleep(100);
  }
  throw new Error(`Service did not start: ${url}`);
}

async function request(path, method = "GET", data) {
  const response = await globalThis.fetch(`${driver}${path}`, {
    method,
    ...(data === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(data) }),
  });
  const result = await response.json();
  if (result.value?.error) throw new Error(`${result.value.error}: ${result.value.message}`);
  return result.value;
}

async function scenario(name, spec, source, target, options = {}) {
  if (only && !name.includes(only)) return;
  const sourceKind = options.sourceKind ?? "file";
  const virtualSource = sourceKind === "folder" && source === "";
  spec = { ...spec, id: `${Date.now()}-${Math.random()}` };
  const session = await request("/session", "POST", { capabilities: { alwaysMatch: {
    "webkitgtk:browserOptions": { binary: browser, args: ["--automation"] },
  } } });
  const path = `/session/${session.sessionId}`;
  const execute = script => request(`${path}/execute/sync`, "POST", { script, args: [] });
  const actions = steps => request(`${path}/actions`, "POST", { actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions: steps }] });
  const pickUp = async (origin, moveWithinRow = false) => {
    await actions([{ type: "pointerMove", duration: 0, ...origin }, { type: "pointerDown", button: 0 },
      { type: "pause", duration: 175 }]);
    if (moveWithinRow) {
      // WebKitWebDriver can emit only the endpoint of a pointer move. Separate
      // entry into the target from dnd-kit's initial sortable measurements.
      await actions([{ type: "pointerMove", duration: 0, x: origin.x + 16, y: origin.y },
        { type: "pause", duration: 100 }]);
    }
  };
  const point = async (kind, value, requireFullHeading = false) => execute(`return (() => {
    const element = [...document.querySelectorAll(${JSON.stringify(kind === "folder" ? "[data-folder-path]" : "[data-fixture-file]")})]
      .find(node => node.getAttribute(${JSON.stringify(kind === "folder" ? "data-folder-path" : "data-fixture-file")}) === ${JSON.stringify(value)});
    if (!element) return null;
    const bounds = element.getBoundingClientRect();
    let target = bounds;
    if (${requireFullHeading}) {
      const heading = element.querySelector("[data-folder-drag-handle]")?.getBoundingClientRect();
      if (!heading || Math.abs(heading.height - bounds.height) > 1 || Math.abs(heading.top - bounds.top) > 1) return null;
      target = heading;
    }
    return { x: Math.round(target.x + 130), y: Math.round(target.y + target.height / 2) };
  })()`);
  const snapshot = () => execute(`return {
    errors: window.fixtureErrors,
    moves: window.fixtureMoves,
    identityCalls: window.fixtureIdentityCalls,
    disk: window.fixtureDisk,
    folders: window.fixtureDiskFolders,
    folderOrder: localStorage.getItem("folderOrder"),
    folderExpanded: localStorage.getItem("folderExpanded"),
    rootExpanded: document.querySelector('[data-folder-path=""] [data-folder-drag-handle]')?.getAttribute("aria-expanded"),
    sortOption: document.querySelector("[data-fixture-sort-option]")?.getAttribute("data-fixture-sort-option") ?? null,
    files: [...document.querySelectorAll("[data-fixture-file]")].map(node => node.getAttribute("data-fixture-file")),
    rows: [...document.querySelectorAll("[data-explorer-row-id]")].map(node => node.getAttribute("data-explorer-path")),
  }`);
  const folderAppearance = fromOverlay => execute(`const row = ${fromOverlay
    ? 'document.querySelector("[data-dnd-overlay]")?.firstElementChild'
    : `[...document.querySelectorAll("[data-folder-path]")].find(node => node.dataset.folderPath === ${JSON.stringify(source)})`};
    const heading = row?.querySelector("[data-folder-drag-handle]");
    if (!heading) return null;
    const label = heading.querySelector("[data-explorer-name]");
    const { fontFamily, fontSize, fontWeight, color } = getComputedStyle(label);
    return { label: label.textContent, fontFamily, fontSize, fontWeight, color,
      icons: [...heading.querySelectorAll("svg")].map(icon => ({
        drawing: icon.innerHTML, color: getComputedStyle(icon).color,
        width: icon.getAttribute("width"),
      })) };
  `);
  const visibleTree = () => execute(`return [...document.querySelectorAll("[data-explorer-row-id][data-open='1']")].map(node => ({
    id: node.dataset.explorerRowId, path: node.dataset.explorerPath, kind: node.dataset.explorerRowKind,
    depth: parseFloat((node.querySelector("[data-folder-drag-handle], [data-fixture-file]"))?.style.paddingLeft ?? "0") / 20,
  }))`);
  const destinationOrder = (files, draggedPath) => files.filter(file =>
    file === draggedPath || directory(file) === directory(options.destination));
  try {
    await request(`${path}/url`, "POST", { url: `${site}/tests/fixtures/dnd-reparent.html?spec=${encodeURIComponent(JSON.stringify(spec))}` });
    for (let i = 0; i < 50; i++) {
      const ready = await execute(`const list = document.querySelector("[data-explorer-scroll] [role=list]");
        return Boolean(document.querySelector("[data-list-view] [data-note-name]") ||
          (list?.querySelector("[data-fixture-file]") && list.getAnimations().every(animation => animation.playState !== "running")))`);
      if (ready) break;
      await sleep(100);
    }
    const before = await snapshot();
    assert.deepEqual(before.errors, [], `${name}: fixture must load without errors`);
    if (options.archiveSubtree) {
      const waitFor = async (script, description) => {
        for (let i = 0; i < 40; i++) {
          if (await execute(script)) return;
          await sleep(50);
        }
        assert.fail(`${name}: ${description}`);
      };
      const openFolderAction = async (folder, action) => {
        await execute(`[...document.querySelectorAll('[data-explorer-row-kind="folder"]')]
          .find(row => row.dataset.explorerPath === ${JSON.stringify(folder)})
          .querySelector('[aria-haspopup="menu"]').click();`);
        await waitFor(`const item = [...document.querySelectorAll('[role="menu"]:not([aria-hidden="true"]) [role="menuitem"]')]
          .find(button => button.textContent.trim() === ${JSON.stringify(action)});
          if (!item) return false; item.click(); return true;`, `${folder} offers ${action}`);
      };
      const openView = async (label, view) => {
        await execute(`document.querySelector(${JSON.stringify(`[aria-label="${label}"]`)}).click();`);
        await waitFor(`return !!document.querySelector('[data-list-view="${view}"]');`, `${view} view opens`);
        await sleep(160);
      };
      const confirm = (title, label) => waitFor(`const heading = [...document.querySelectorAll('h3')]
        .find(node => node.textContent === ${JSON.stringify(title)});
        const button = [...(heading?.parentElement.querySelectorAll('button') ?? [])]
          .find(node => node.textContent.trim() === ${JSON.stringify(label)});
        if (!button || button.disabled) return false; button.click(); return true;`, `${title} allows confirmation`);
      const projection = () => execute(`return {
        folders: [...document.querySelectorAll('[data-explorer-row-kind="folder"]')].map(row => row.dataset.explorerPath).filter(Boolean).sort(),
        notes: [...document.querySelectorAll('[data-note-name]')].map(row => row.dataset.noteName).sort(),
      };`);
      const subtree = path => path === source || path.startsWith(`${source}/`);
      const previouslyArchived = path => spec.archivedFolders.some(folder => path === folder || path.startsWith(`${folder}/`));
      const expected = predicate => ({ folders: spec.folders.filter(predicate).sort(), notes: spec.files.filter(predicate).sort() });
      const watchSubtreeExit = () => execute(`
        window.fixtureSubtreeExit = false;
        const source = ${JSON.stringify(source)};
        const find = () => [...document.querySelectorAll('[data-explorer-row-kind="folder"]')]
          .find(row => row.dataset.explorerPath === source);
        const check = () => {
          const heading = find()?.querySelector('[data-folder-drag-handle]')?.parentElement;
          const note = [...document.querySelectorAll('[data-note-name]')].find(row => row.dataset.noteName.startsWith(source + '/'));
          if (heading?.classList.contains('opacity-0') && note?.classList.contains('opacity-0')) {
            window.fixtureSubtreeExit = true;
            observer.disconnect();
            return true;
          }
          return Boolean(heading);
        };
        const observer = new MutationObserver(() => { check(); });
        observer.observe(document.body, { attributes: true, attributeFilter: ['class'], subtree: true, childList: true });
        function sample() {
          if (check() && !window.fixtureSubtreeExit) requestAnimationFrame(sample);
        }
        requestAnimationFrame(sample);
      `);
      await openFolderAction(source, "Archivar");
      await watchSubtreeExit();
      await confirm("¿Quieres archivar esta carpeta?", "Confirmar");
      await waitFor(`return window.fixtureArchivedFolders.includes(${JSON.stringify(source)})
        && ![...document.querySelectorAll('[data-explorer-row-kind="folder"]')].some(row => row.dataset.explorerPath === ${JSON.stringify(source)});`,
      "archiving removes the subtree from the active view");
      assert.ok(await execute("return window.fixtureSubtreeExit;"), `${name}: folder and notes animate before leaving Documentos`);
      assert.deepEqual(await projection(), expected(path => !subtree(path) && !previouslyArchived(path)));
      await openView("Archivados", "paper");
      assert.deepEqual(await projection(), expected(path => subtree(path) || previouslyArchived(path)),
        `${name}: archived trees contain all descendants and no active ancestor shells`);
      await openFolderAction(source, "Recuperar");
      await watchSubtreeExit();
      await confirm("Recuperar Proyecto en Trabajo", "Recuperar");
      await waitFor(`return !window.fixtureArchivedFolders.includes(${JSON.stringify(source)})
        && ![...document.querySelectorAll('[data-explorer-row-kind="folder"]')].some(row => row.dataset.explorerPath === ${JSON.stringify(source)});`,
      "recovering returns the subtree to its original location");
      assert.ok(await execute("return window.fixtureSubtreeExit;"), `${name}: folder and notes animate before leaving Archivados`);
      assert.deepEqual(await projection(), expected(previouslyArchived));
      await openView("Ver documentos", "active");
      assert.deepEqual(await projection(), expected(path => !previouslyArchived(path)));
      const after = await snapshot();
      assert.deepEqual(after.disk, before.disk, `${name}: archiving and recovering preserve physical note paths`);
      assert.deepEqual(after.folders, before.folders, `${name}: archiving and recovering preserve physical folder paths`);
      console.log(`PASS ${name}`);
      return;
    }
    if (options.recoveryPicker) {
      await execute(`document.querySelector('[aria-label="Archivados"]').click();`);
      for (let i = 0; i < 30 && !await execute(`return !!document.querySelector('[data-list-view="paper"]');`); i++) await sleep(40);
      for (const [selector, title, expectedOptions] of [
        ['[data-note-name="Recuperable.md"]', "Recuperar Recuperable en Lyra", ["Lyra", "Destino"]],
        ['[data-explorer-row-kind="folder"][data-explorer-path="Guardada"]', "Recuperar Guardada en Lyra", ["Lyra", "Destino"]],
        ['[data-explorer-row-kind="folder"][data-explorer-path="Guardada/Subcarpeta"]', "Recuperar Subcarpeta en Lyra", ["Lyra", "Destino"]],
      ]) {
        await execute(`document.querySelector(${JSON.stringify(`${selector} [aria-haspopup="menu"]`)}).click();`);
        let clicked = false;
        for (let i = 0; i < 30 && !clicked; i++) {
          clicked = await execute(`const item = [...document.querySelectorAll('[role="menu"]:not([aria-hidden="true"]) [role="menuitem"]')].find(button => button.textContent.trim() === "Recuperar");
            if (!item) return false; item.click(); return true;`);
          if (!clicked) await sleep(40);
        }
        assert.ok(clicked, `${name}: the archived entry offers recovery`);
        const dialogSelector = `[role="dialog"][aria-label="${title}"]`;
        let enabled = false;
        for (let i = 0; i < 75 && !enabled; i++) {
          enabled = await execute(`return document.querySelector(${JSON.stringify(dialogSelector)})?.querySelector('button[type=submit]')?.disabled === false;`);
          if (!enabled) await sleep(40);
        }
        assert.ok(enabled, `${name}: ${title} opens with the original location available`);
        await execute(`document.querySelector(${JSON.stringify(dialogSelector)}).querySelector('form button[type=button]').click();`);
        let destinations = [];
        for (let i = 0; i < 75 && destinations.length === 0; i++) {
          destinations = await execute(`const boxes = [...document.querySelectorAll('[role="listbox"]')]; const last = boxes.at(-1); return last ? [...last.querySelectorAll('button')].map(button => button.textContent.trim()) : [];`);
          if (!destinations.length) await sleep(40);
        }
        assert.deepEqual(destinations, ["Nueva carpeta", ...expectedOptions], `${name}: the picker lists valid destinations`);
        await execute(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));`);
        for (let i = 0; i < 40; i++) {
          const remaining = await execute(`return document.querySelectorAll(${JSON.stringify(dialogSelector)}).length;`);
          if (remaining === 0) break;
          await sleep(40);
        }
        await sleep(80);
      }
      assert.deepEqual((await snapshot()).disk, before.disk, `${name}: opening and cancelling recovery does not modify files`);
      console.log(`PASS ${name}`);
      return;
    }
    if (options.contextMenuPlacement) {
      for (const [view, anchors] of [
        ["active", ['[data-note-name="B/C/Activa.md"]', '[data-folder-path="B"]', '[data-folder-path="B/C"]', '[data-folder-path=""]']],
        ["paper", ['[data-note-name="Archivada.md"]', '[data-explorer-row-kind="folder"][data-explorer-path="Archivo"]']],
      ]) {
        if (view === "paper") {
          await execute(`document.querySelector('[aria-label="Archivados"]').click();`);
          for (let i = 0; i < 30; i++) {
            if (await execute(`return !!document.querySelector('[data-list-view="paper"] [data-note-name]');`)) break;
            await sleep(40);
          }
        }
        await sleep(250);
        for (const selector of anchors) {
          for (const [side, fraction] of [["bottom", 0.44], ["top", 0.56]]) {
            const trigger = `${selector} [aria-haspopup="menu"]`;
            assert.equal(await execute(`
              const button = document.querySelector(${JSON.stringify(trigger)});
              if (!button) return false;
              button.style.translate = '';
              const rect = button.getBoundingClientRect();
              button.style.translate = '0 ' + (innerHeight * ${fraction} - rect.top - rect.height / 2) + 'px';
              window.menuFrames = [];
              window.recordMenuFrames = true;
              function sample() {
                const bounds = button.getBoundingClientRect();
                const visible = [...document.querySelectorAll('[role="menu"]')].flatMap(panel => {
                  const style = getComputedStyle(panel);
                  if (style.visibility !== 'visible' || Number(style.opacity) <= 0.01) return [];
                  const panelTop = parseFloat(style.top);
                  if (panelTop >= bounds.bottom - 1) return ['bottom'];
                  if (panelTop + panel.offsetHeight <= bounds.top + 1) return ['top'];
                  return ['overlap'];
                });
                window.menuFrames.push(visible);
                if (window.recordMenuFrames) requestAnimationFrame(sample);
              }
              requestAnimationFrame(sample);
              button.click();
              return true;
            `), true, `${name}: ${selector} has a menu trigger`);
            await sleep(250);
            const frames = await execute(`
              window.recordMenuFrames = false;
              const button = document.querySelector(${JSON.stringify(trigger)});
              button.click();
              button.style.translate = '';
              return window.menuFrames;
            `);
            const firstVisible = frames.findIndex(frame => frame.length > 0);
            assert.ok(firstVisible >= 0, `${name}: ${selector} opens visibly`);
            assert.ok(frames.slice(firstVisible).every(frame => frame.length === 1 && frame[0] === side),
              `${name}: ${selector} opens once on the ${side} from its first visible frame (${JSON.stringify(frames)})`);
            await sleep(180);
          }
        }
        if (view === "active") {
          await execute(`document.querySelector('[data-note-name="B/C/Activa.md"] [aria-haspopup="menu"]').click();`);
          await sleep(200);
          await execute(`document.querySelector('[data-folder-path="B"] [aria-haspopup="menu"]').click();`);
          assert.equal(await execute(`
            const previous = document.querySelector('[role="menu"][aria-label="Opciones"]');
            return !previous || getComputedStyle(previous).visibility === "hidden";
          `), true, `${name}: opening another menu immediately hides the previous panel`);
          await execute(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));`);
          await sleep(180);
        }
      }
      console.log(`PASS ${name}`);
      return;
    }
    if (options.archiveViews) {
      await sleep(300);
      for (const [from, to, button, expected] of [
        ["active", "paper", "Archivados", "Archivada.md"],
        ["paper", "active", "Ver documentos", "Activa.md"],
      ]) {
        const exiting = await execute(`const view = document.querySelector('[data-list-view=${from}]');
          document.querySelector(${JSON.stringify(`[aria-label="${button}"]`)}).click();
          return view.getAnimations().some(animation => animation.effect.getTiming().duration === 120);`);
        assert.equal(exiting, true, `${name}: ${from} animates before it is replaced`);
        let entered;
        for (let attempt = 0; attempt < 25 && !entered; attempt++) {
          entered = await execute(`const view = document.querySelector('[data-list-view=${to}]');
            return view ? { animation: getComputedStyle(view).animationName, notes: [...view.querySelectorAll('[data-note-name]')].map(row => row.dataset.noteName) } : null;`);
          if (!entered) await sleep(40);
        }
        assert.deepEqual(entered, { animation: "listSwitchFade", notes: [expected] }, `${name}: ${to} enters as one panel (${JSON.stringify(await snapshot())})`);
        await sleep(260);
      }
      console.log(`PASS ${name}`);
      return;
    }
    if (options.createUnderLyra) {
      await execute(`document.querySelector('[data-folder-path=""] [aria-haspopup="menu"]').click(); return true;`);
      let opened = false;
      for (let attempt = 0; attempt < 25 && !opened; attempt++) {
        opened = await execute(`const item = [...document.querySelectorAll('[role="menuitem"]')].find(row => row.textContent.trim() === 'Nueva subcarpeta');
          if (!item) return false; item.click(); return true;`);
        if (!opened) await sleep(40);
      }
      assert.ok(opened, `${name}: the context menu has the creation action`);
      await sleep(280);
      const creationForm = `const form = [...document.querySelectorAll('h3')].find(title =>
        title.textContent.startsWith('Nueva subcarpeta en '))?.parentElement.querySelector('form');`;
      assert.ok(await execute(`${creationForm}
        if (!form) return false;
        const input = form.querySelector('input');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Nueva');
        input.dispatchEvent(new Event('input', { bubbles: true })); return true;`));
      await execute(`${creationForm} form.requestSubmit(); return true;`);
      for (let attempt = 0; attempt < 30; attempt++) {
        if ((await visibleTree()).some(row => row.path === "Nueva" && row.depth === 2)) break;
        await sleep(50);
      }
      assert.deepEqual((await visibleTree()).map(row => [row.path, row.depth]),
        [["B", 0], ["", 1], ["Nueva", 2], ["Root.md", 2]], `${name}: creation reveals the visual child under the nested virtual folder`);
      assert.deepEqual((await snapshot()).folders, ["B", "Nueva"], `${name}: the real folder is at workspace root`);
      const savedChild = () => execute(`const saved = JSON.parse(sessionStorage.getItem(${JSON.stringify(`fixturePreferences:${spec.id}`)}) ?? '{}');
        return JSON.parse(saved.folderOrder ?? '{}')['root:lyra']?.includes('Nueva') ?? false;`);
      for (let attempt = 0; attempt < 40 && !await savedChild(); attempt++) await sleep(50);
      assert.equal(await savedChild(), true, `${name}: the visual parent is persisted before reload`);
      await request(`${path}/refresh`, "POST", {});
      for (let attempt = 0; attempt < 30 && !(await visibleTree()).length; attempt++) await sleep(50);
      assert.equal((await visibleTree()).find(row => row.path === "Nueva")?.depth, 2, `${name}: the visual parent survives reload`);
      console.log(`PASS ${name}`);
      return;
    }
    if (options.rowHover) {
      const style = selector => execute(`const row = document.querySelector(${JSON.stringify(selector)});
        return { background: getComputedStyle(row).backgroundColor, color: getComputedStyle(row.querySelector('[data-explorer-name]')).color };`);
      const note = await point("file", source);
      await actions([{ type: "pointerMove", duration: 0, ...note }, { type: "pause", duration: 300 }]);
      const noteHover = await style("[data-note-name]");
      assert.notEqual(noteHover.background, "rgba(0, 0, 0, 0)", `${name}: the note hover is active`);
      for (const folderPath of ["B", "B/C"]) {
        const selector = `[data-folder-path=${JSON.stringify(folderPath)}]`;
        const beforeHover = await style(selector);
        const folder = await point("folder", folderPath);
        await actions([{ type: "pointerMove", duration: 0, ...folder }, { type: "pause", duration: 300 }]);
        const hovered = await style(selector);
        assert.equal(hovered.color, beforeHover.color, `${name}: ${folderPath} keeps its text color`);
        assert.equal(hovered.background, noteHover.background, `${name}: ${folderPath} uses the same hover background as the note`);
      }
      console.log(`PASS ${name}`);
      return;
    }
    if (options.moveThroughMenu) {
      const moveVirtualViaMenu = async label => {
        assert.equal(await execute(`const trigger = document.querySelector('[data-folder-path=""] [aria-haspopup="menu"]');
          trigger.click(); return true;`), true);
        let entries = [];
        for (let attempt = 0; attempt < 25 && !entries.length; attempt++) {
          entries = await execute(`return [...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent.trim());`);
          if (!entries.length) await sleep(50);
        }
        assert.ok(entries.includes("Mover a…"), `${name}: the virtual folder has the regular move action`);
        assert.ok(!entries.includes("Archivar") && !entries.includes("Eliminar"), `${name}: the virtual folder stays protected`);
        assert.ok(await execute(`const item = [...document.querySelectorAll('[role="menuitem"]')]
          .find(item => item.textContent.trim() === "Mover a…"); item.click(); return true;`));
        let moved = false;
        for (let attempt = 0; attempt < 25 && !moved; attempt++) {
          moved = await execute(`const dialog = [...document.querySelectorAll('[role="dialog"]')]
            .find(node => node.getAttribute('aria-label') === ${JSON.stringify(label)});
            const confirm = dialog?.querySelector('button[type="submit"]');
            if (!confirm || confirm.disabled) return false;
            confirm.click(); return true;`);
          if (!moved) await sleep(50);
        }
        assert.ok(moved, `${name}: the selected destination can be confirmed`);
        await sleep(320);
      };

      await moveVirtualViaMenu("Mover Lyra a B");
      assert.deepEqual((await visibleTree()).map(row => [row.path, row.depth]),
        [["B", 0], ["B/Nivel", 1], ["", 1], ["Root.md", 2]], `${name}: the menu nests the virtual folder`);
      await moveVirtualViaMenu("Mover Lyra a Primer nivel");
      assert.deepEqual((await visibleTree()).map(row => [row.path, row.depth]),
        [["B", 0], ["B/Nivel", 1], ["", 0], ["Root.md", 1]], `${name}: the menu can return it to the first level`);
      const after = await snapshot();
      assert.deepEqual(after.moves, [], `${name}: the visual move performs no disk move`);
      assert.deepEqual(after.errors, [], `${name}: no webview errors`);
      assert.deepEqual(after.disk, before.disk, `${name}: note paths are unchanged`);
      console.log(`PASS ${name}`);
      return;
    }
    if (options.scrollStart !== undefined) {
      await execute(`document.querySelector("[data-explorer-scroll]").scrollTo({ top: ${options.scrollStart}, behavior: "instant" });`);
      for (let i = 0; i < 20; i++) {
        if (await execute(`return Math.abs(document.querySelector("[data-explorer-scroll]").scrollTop - ${options.scrollStart}) <= 1;`)) break;
        await sleep(25);
      }
    }
    const sourceId = await execute(`return [...document.querySelectorAll(${JSON.stringify(`[data-explorer-row-kind=${sourceKind}]`)})]
      .find(node => node.getAttribute("data-explorer-path") === ${JSON.stringify(source)})?.getAttribute("data-explorer-row-id")`);
    if (options.fail) await execute("window.fixtureFailMove = true");
    if (options.delayMove) await execute(`window.fixtureDelayMoveMs = ${options.delayMove}`);
    const beforeTree = sourceKind === "folder" ? await visibleTree() : null;
    const from = await point(sourceKind, source);
    assert.ok(from, `${name}: source visible (${JSON.stringify(before)})`);
    const overlay = () => execute(`const element = document.querySelector("[data-dnd-overlay]");
      const rect = element.getBoundingClientRect();
      return { y: rect.y, pointerEvents: getComputedStyle(element).pointerEvents };`);
    if (options.visual) await execute(`window.fixtureTrace = []; window.fixtureTraceRunning = true;
      window.fixtureDropScroll = null;
      const overlayObserverTarget = document.querySelector('[data-dnd-overlay]');
      if (overlayObserverTarget) new MutationObserver(() => {
        if (window.fixtureDropScroll === null && overlayObserverTarget.hasAttribute('data-dnd-dropping'))
          window.fixtureDropScroll = document.querySelector('[data-explorer-scroll]').scrollTop;
      }).observe(overlayObserverTarget, { attributes: true, attributeFilter: ['data-dnd-dropping'] });
      (function record() {
        const container = document.querySelector('[data-explorer-scroll]');
        const row = [...document.querySelectorAll('[data-explorer-row-kind=file]')]
          .find(node => node.getAttribute('data-explorer-row-id') === ${JSON.stringify(sourceId)});
        const overlay = document.querySelector('[data-dnd-overlay]');
        const rect = node => { if (!node) return null; const r = node.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height }; };
        const textRect = node => { const text = node?.querySelector('[data-fixture-file]');
          if (!text) return null; const range = document.createRange(); range.selectNodeContents(text); return rect(range); };
        const probeFolder = ${JSON.stringify(options.probeFolder ?? null)} == null ? null
          : [...document.querySelectorAll('[data-explorer-row-kind=folder]')]
            .find(node => node.getAttribute('data-explorer-path') === ${JSON.stringify(options.probeFolder ?? null)});
        const probeFile = ${JSON.stringify(options.probeFile ?? null)} == null ? null
          : [...document.querySelectorAll('[data-explorer-row-kind=file]')]
            .find(node => node.getAttribute('data-explorer-path') === ${JSON.stringify(options.probeFile ?? null)});
        const paths = [${JSON.stringify(source)}, ${JSON.stringify(options.destination ?? null)}];
        const moved = [...document.querySelectorAll('[data-explorer-row-kind=file]')]
          .filter(node => paths.includes(node.getAttribute('data-explorer-path')))
          .map(node => ({ id: node.getAttribute('data-explorer-row-id'), path: node.getAttribute('data-explorer-path'),
            ...rect(node) }));
        window.fixtureTrace.push({ t: performance.now(),
          orderSaveDone: window.fixtureOrderSaveDone === true,
          dndState: JSON.parse(JSON.stringify(window.__lyraDndState ?? null)),
          scrollTop: container.scrollTop,
          list: rect(document.querySelector('[data-explorer-row-id]')?.parentElement),
          rows: [...document.querySelectorAll('[data-explorer-row-id]')].map(node => node.getAttribute('data-explorer-path')),
          probeFolder: rect(probeFolder), probeFile: rect(probeFile),
          moved,
          rowId: row?.getAttribute('data-explorer-row-id') ?? null,
          rowPath: row?.getAttribute('data-explorer-path') ?? null,
          row: rect(row), rowText: textRect(row), overlay: rect(overlay),
          overlayChild: rect(overlay?.firstElementChild), overlayText: textRect(overlay),
          dropping: overlay?.hasAttribute('data-dnd-dropping') ?? false });
        if (window.fixtureTraceRunning) requestAnimationFrame(record);
      })()`);
    const sourceAppearance = options.matchFolderAppearance ? await folderAppearance(false) : null;
    await pickUp(from, Boolean(options.crossSortable || sourceKind === "folder" || (options.visual && options.scrollStart !== undefined)));
    if (sourceKind === "folder") {
      // Wait for the dragged folder's own collapse animation to settle before measuring targets.
      await sleep(350);
    }
    if (sourceKind === "folder" && source !== ""
      && beforeTree?.some(row => row.path === source)) {
      const collapsed = await execute(`return [...document.querySelectorAll('[data-folder-path]')]
        .find(node => node.dataset.folderPath === ${JSON.stringify(source)})
        ?.querySelector('[data-folder-drag-handle]')?.getAttribute('aria-expanded') === 'false'`);
      assert.equal(collapsed, true, `${name}: the dragged expanded folder collapses on pickup`);
      await sleep(180);
      const remainsCollapsed = await execute(`return [...document.querySelectorAll('[data-folder-path]')]
        .find(node => node.dataset.folderPath === ${JSON.stringify(source)})
        ?.querySelector('[data-folder-drag-handle]')?.getAttribute('aria-expanded') === 'false'`);
      assert.equal(remainsCollapsed, true, `${name}: the dragged folder must not auto-expand itself during the hover delay`);
      if (options.assertSourceOnlyCollapsed) {
        const expandedPaths = await execute(`return [...document.querySelectorAll('[data-folder-path]')]
          .filter(node => node.querySelector('[data-folder-drag-handle]')?.getAttribute('aria-expanded') === 'true')
          .map(node => node.dataset.folderPath)`);
        assert.equal(expandedPaths.includes(source), false, `${name}: dragged folder stays collapsed`);
        for (const expectedOpen of options.expectedExpandedDuringDrag ?? []) {
          assert.equal(expandedPaths.includes(expectedOpen), true, `${name}: ${expectedOpen} must stay expanded during folder drag`);
        }
      }
    }
    if (options.matchFolderAppearance) {
      assert.ok(sourceAppearance && sourceAppearance.label === "Custom title");
      assert.deepEqual(await folderAppearance(true), sourceAppearance,
        `${name}: picking up the folder preserves its name, typography, icon and colors`);
      assert.deepEqual(await execute(`const preview = document.querySelector("[data-dnd-overlay]")?.firstElementChild;
        const style = getComputedStyle(preview);
        return { surface: style.backgroundColor, shadow: style.boxShadow, inert: preview.inert };`),
      { surface: "rgb(39, 39, 42)", shadow: "none", inert: true }, `${name}: gray drag background and inactive controls`);
    }
    const heldOverlay = spec.productionStylePolicy ? await overlay() : null;
    if (heldOverlay) {
      assert.equal(heldOverlay.pointerEvents, "none", `${name}: WebKit must apply the drag overlay CSS`);
    }
    if (options.expectManualOnDrag) {
      const during = await snapshot();
      assert.equal(during.sortOption, "manual", `${name}: automatic sort must switch to Manual at drag activation`);
      assert.deepEqual(during.rows, before.rows, `${name}: switching to Manual must not reorder rows`);
    }
    if (options.folderAutoScroll) {
      const scroller = await execute(`const element = document.querySelector("[data-explorer-scroll]");
        return { top: element.scrollTop, bottom: element.getBoundingClientRect().bottom };`);
      await actions([{ type: "pointerMove", duration: 100, x: from.x, y: Math.round(scroller.bottom - 20) },
        { type: "pause", duration: 450 }]);
      const getScroll = () => execute(`const element = document.querySelector("[data-explorer-scroll]");
        return { top: element.scrollTop, max: element.scrollHeight - element.clientHeight };`);
      let current = await getScroll();
      for (let attempt = 0; attempt < 40 && current.top < current.max - 1; attempt++) {
        await sleep(50);
        current = await getScroll();
      }
      assert.ok(current.top > scroller.top && current.top >= current.max - 1,
        `${name}: dnd-kit auto-scroll reaches the end while dragging a folder`);
      // Let the last scroll-driven preview finish before measuring the revealed heading.
      await sleep(250);
    }
    let centerRows = before.rows;
    if (options.centerFromEdge) {
      const heading = await point("folder", target.path, true);
      await actions([{ type: "pointerMove", duration: 0, x: heading.x, y: heading.y - 18 },
        { type: "pause", duration: 300 }]);
      const shifted = await point("folder", target.path);
      assert.ok(shifted.y > heading.y + 10, `${name}: the edge preview reorders before the destination`);
      centerRows = (await snapshot()).rows;
    }
    let destination = await point(target.kind, target.path, options.requireTargetHeading ?? false);
    assert.ok(destination, `${name}: destination visible`);
    destination.y += options.targetOffsetY ?? 0;
    if (options.autoScroll) {
      const bottom = await execute(`return document.querySelector('[data-explorer-scroll]').getBoundingClientRect().bottom`);
      destination = { ...destination, y: Math.round(bottom - 20) };
    }
    await actions([{ type: "pointerMove", duration: options.folderAutoScroll || options.centerHover ? 0 : options.autoScroll ? 80 : 400, ...destination },
      { type: "pause", duration: options.hoverMs ?? (options.autoScroll ? 30 : options.expand ? 650 : 250) }]);
    if (options.assertOnlyHoverExpanded) {
      const expandedPaths = await execute(`return [...document.querySelectorAll('[data-folder-path]')]
        .filter(node => node.querySelector('[data-folder-drag-handle]')?.getAttribute('aria-expanded') === 'true')
        .map(node => node.dataset.folderPath)`);
      assert.equal(expandedPaths.includes(target.path), true, `${name}: hovered destination is expanded during folder drag`);
      assert.equal(expandedPaths.includes("C"), true, `${name}: already-expanded unrelated folder stays expanded`);
      const sourceExpanded = await execute(`return [...document.querySelectorAll('[data-folder-path]')]
        .find(node => node.dataset.folderPath === ${JSON.stringify(source)})
        ?.querySelector('[data-folder-drag-handle]')?.getAttribute('aria-expanded') === 'true'`);
      assert.equal(sourceExpanded, false, `${name}: the dragged folder stays folded while its target opens`);
    }
    if (options.followMovingTarget) {
      const settledTarget = await point("folder", target.path, true);
      assert.ok(settledTarget, `${name}: destination heading remains measurable after source collapse`);
      await actions([{ type: "pointerMove", duration: 0, ...settledTarget },
        { type: "pause", duration: options.followTargetMs ?? 550 }]);
    }
    if (options.centerHover) {
      const heading = await point("folder", target.path, true);
      if (!options.skipCenterStability) {
        assert.ok(heading && Math.abs(heading.y - destination.y) <= 1,
          `${name}: the destination header stays in place while it expands (${JSON.stringify({ heading, destination })})`);
        assert.deepEqual((await snapshot()).rows, centerRows,
          `${name}: hovering over the center does not sort the rows`);
      }
      const expanded = await execute(`return [...document.querySelectorAll("[data-folder-path]")]
        .find(node => node.dataset.folderPath === ${JSON.stringify(target.path)})
        ?.querySelector("[data-folder-drag-handle]")?.getAttribute("aria-expanded")`);
      assert.equal(expanded, "true", `${name}: the destination must open while still hovering`);
    }
    if (options.nestedHover) {
      let nested = await point("folder", options.nestedHover, true);
      // The clipped row's midpoint can become an edge as the heading finishes opening.
      for (let attempt = 0; !nested && attempt < 25; attempt++) {
        await sleep(40);
        nested = await point("folder", options.nestedHover, true);
      }
      assert.ok(nested, `${name}: the parent reveals the full subfolder heading`);
      if (options.nestedThroughEdges) {
        const entryRows = (await snapshot()).rows;
        const parent = await point("folder", target.path);
        let previousHeading = parent;
        for (const path of [...options.nestedThroughEdges, options.nestedHover]) {
          const heading = await point("folder", path, true);
          assert.ok(heading, `${name}: ${path} is visible`);
          for (const edge of [{ ...previousHeading, y: previousHeading.y + 17 }, { ...heading, y: heading.y - 17 }]) {
            await actions([{ type: "pointerMove", duration: 0, ...edge }, { type: "pause", duration: 200 }]);
            assert.deepEqual((await snapshot()).rows, entryRows,
              `${name}: passing down toward ${path} does not reorder the parent or the dragged subtree`);
            assert.deepEqual(await point("folder", target.path), parent,
              `${name}: the parent heading stays in place on the way to the subfolder`);
          }
          if (path !== options.nestedHover) {
            await actions([{ type: "pointerMove", duration: 0, ...heading }, { type: "pause", duration: 100 }]);
          }
          previousHeading = heading;
        }
      }
      await actions([{ type: "pointerMove", duration: 160, ...nested }, { type: "pause", duration: 850 }]);
      const open = await execute(`return [...document.querySelectorAll("[data-folder-path]")]
        .find(node => node.dataset.folderPath === ${JSON.stringify(options.nestedHover)})
        ?.querySelector("[data-folder-drag-handle]")?.getAttribute("aria-expanded")`);
      assert.equal(open, "true", `${name}: the subfolder must open while dragging`);
      const heading = await point("folder", options.nestedHover);
      await actions([{ type: "pointerMove", duration: 0, ...heading }, { type: "pause", duration: 200 }]);
    }
    if (options.highlightCenter) {
      const highlighted = await execute(`const row = document.querySelector('[data-folder-drop-zone="inside"]');
        return row?.dataset.folderPath === ${JSON.stringify(target.path)}
          && getComputedStyle(row).backgroundColor !== "rgba(0, 0, 0, 0)";`);
      assert.equal(highlighted, true, `${name}: the center uses the destination highlight`);
    }
    if (options.stableExpansionCheck) {
      await execute(`
        window.fixtureExpansionChanges = [];
        const target = document.querySelector(${JSON.stringify(`[data-folder-path="${target.path}"] [data-folder-drag-handle]`)});
        window.fixtureExpansionObserver = new MutationObserver(() => {
          window.fixtureExpansionChanges.push(target.getAttribute("aria-expanded"));
        });
        if (target) window.fixtureExpansionObserver.observe(target, { attributes: true, attributeFilter: ["aria-expanded"] });
      `);
      await sleep(1100);
      const changes = await execute(`window.fixtureExpansionObserver?.disconnect(); return window.fixtureExpansionChanges`);
      assert.deepEqual(changes, [], `${name}: staying on expanded folder must not cause repetitive open/close flicker (${JSON.stringify(changes)})`);
    }
    if (options.repeatedHoverCycle) {
      const expansion = path => execute(`return [...document.querySelectorAll("[data-folder-path]")]
        .find(node => node.dataset.folderPath === ${JSON.stringify(path)})
        ?.querySelector("[data-folder-drag-handle]")?.getAttribute("aria-expanded")`);
      for (const step of options.repeatedHoverCycle) {
        const pt = await point("folder", step.path, true);
        assert.ok(pt, `${name}: hover cycle target ${step.path} is visible`);
        await actions([{ type: "pointerMove", duration: 0, ...pt }, { type: "pause", duration: step.waitMs }]);
        for (const [folderPath, expectedOpen] of Object.entries(step.expect)) {
          assert.equal(await expansion(folderPath), String(expectedOpen),
            `${name}: after hovering ${step.path} for ${step.waitMs}ms, ${folderPath} expanded=${expectedOpen}`);
        }
      }
    }
    if (options.leaveHover) {
      const expansion = path => execute(`return [...document.querySelectorAll("[data-folder-path]")]
        .find(node => node.dataset.folderPath === ${JSON.stringify(path)})
        ?.querySelector("[data-folder-drag-handle]")?.getAttribute("aria-expanded")`);
      const through = await point("file", options.leaveHover.through);
      assert.ok(through, `${name}: the temporary expansion reveals the note`);
      await actions([{ type: "pointerMove", duration: 0, ...through }, { type: "pause", duration: 380 }]);
      assert.equal(await expansion(target.path), "true", `${name}: entering the subtree keeps the folder open`);
      const outside = await point("folder", options.leaveHover.outside);
      assert.ok(outside);
      await actions([{ type: "pointerMove", duration: 0, ...outside }, { type: "pause", duration: 380 }]);
      assert.equal(await expansion(target.path), "false", `${name}: leaving the subtree closes the hover-opened folder`);
      assert.equal(await expansion(options.leaveHover.outside), "true", `${name}: the previously open folder remains open`);
    }
    if (options.matchFolderAppearance) {
      assert.deepEqual(await folderAppearance(true), sourceAppearance,
        `${name}: moving the folder keeps its personalized appearance`);
    }
    if (heldOverlay) {
      const movedOverlay = await overlay();
      assert.ok(Math.abs(movedOverlay.y - heldOverlay.y - (destination.y - from.y)) < 2,
        `${name}: preview must follow the pointer under the production style policy`);
    }
    if (options.expand) {
      destination = await point("file", options.expand);
      assert.ok(destination, `${name}: expanded target visible`);
      await actions([{ type: "pointerMove", duration: 200, ...destination }, { type: "pause", duration: 150 }]);
    }
    if (options.crossSortable) {
      let during = await snapshot();
      for (let attempt = 0; attempt < 6 && during.rows.indexOf(source) <= during.rows.indexOf(options.crossSortable); attempt++) {
        destination = await point(target.kind, target.path);
        assert.ok(destination, `${name}: destination stays visible during drag`);
        await actions([{ type: "pointerMove", duration: 80, ...destination }, { type: "pause", duration: 80 }]);
        during = await snapshot();
      }
      const sourceIndex = during.rows.indexOf(source);
      const folderIndex = during.rows.indexOf(options.crossSortable);
      assert.ok(sourceIndex > folderIndex, `${name}: optimistic sorting must reparent the source before drop (${JSON.stringify(during)})`);
    }
    const preview = sourceKind === "folder" ? await visibleTree() : null;
    if (options.folderSlot) {
      const slot = await execute(`const row = document.querySelector("[data-folder-drop-zone]");
        const upper = [...document.querySelectorAll("[data-folder-path]")]
          .find(node => node.dataset.folderPath === ${JSON.stringify(options.folderSlot.upper)});
        return { anchor: row?.dataset.folderPath, zone: row?.dataset.folderDropZone,
          shadow: row && getComputedStyle(row).boxShadow,
          expanded: upper?.querySelector("[data-folder-drag-handle]")?.getAttribute("aria-expanded") };`);
      assert.deepEqual(slot, { anchor: target.path, zone: "before", shadow: "none", expanded: options.folderSlot.expanded ?? "true" },
        `${name}: the space above the target selects its slot without a line or expanding the folder above`);
    }
    if (preview) {
      assert.deepEqual((await snapshot()).moves, [], `${name}: preview must not write to disk`);
      if (options.previewPaths) {
        assert.deepEqual(preview.map(row => row.path), options.previewPaths, `${name}: complete preview subtree`);
      }
    }
    if (options.folderVisual) await execute(`
      window.fixtureFolderVisualFrames = [];
      window.fixtureFolderVisualRunning = true;
      function sampleFolderVisual() {
        const overlay = document.querySelector("[data-dnd-overlay]");
        const or = overlay?.getBoundingClientRect();
        const rows = [...document.querySelectorAll("[data-explorer-row-id]")].map(node => {
          const r = node.getBoundingClientRect();
          const padEl = node.querySelector("[data-folder-drag-handle], [data-fixture-file]");
          return {
            id: node.dataset.explorerRowId,
            path: node.dataset.explorerPath,
            kind: node.dataset.explorerRowKind,
            open: node.dataset.open,
            y: r.y,
            h: r.height,
            tx: getComputedStyle(node).transform,
            opacity: getComputedStyle(node).opacity,
            pad: padEl ? parseFloat(getComputedStyle(padEl).paddingLeft) : 0,
            expanded: node.querySelector("[data-folder-drag-handle]")?.getAttribute("aria-expanded") ?? null,
          };
        });
        window.fixtureFolderVisualFrames.push({
          t: performance.now(),
          dropping: overlay?.hasAttribute("data-dnd-dropping") ?? false,
          overlay: or ? { x: or.x, y: or.y, width: or.width, height: or.height } : null,
          rows,
        });
        if (window.fixtureFolderVisualRunning) requestAnimationFrame(sampleFolderVisual);
      }
      window.addEventListener("pointerup", () => requestAnimationFrame(sampleFolderVisual), { once: true, capture: true });
    `);
    if (options.delayMove && preview) await execute(`window.fixtureFolderFrames = [];
      window.fixtureFolderTraceRunning = true;
      function record() {
        window.fixtureFolderFrames.push([...document.querySelectorAll("[data-explorer-row-id][data-open='1']")]
          .map(row => [row.dataset.explorerRowId, row.dataset.explorerPath]));
        if (window.fixtureFolderTraceRunning) requestAnimationFrame(record);
      }
      window.addEventListener("pointerup", () => requestAnimationFrame(record), { once: true, capture: true });`);
    if (options.disappearingSource) await execute(`window.fixtureRemoveFile(${JSON.stringify(source)})`);
    if (options.cancel) {
      await request(`${path}/actions`, "POST", { actions: [{ type: "key", id: "keyboard", actions: [
        { type: "keyDown", value: "\uE00C" }, { type: "keyUp", value: "\uE00C" },
      ] }] });
    }
    if (options.delaySave) await execute(`window.fixtureDelaySaveMs = ${options.delaySave}`);
    if (options.removeBeforeRelease) {
      const beforeRefresh = (await snapshot()).rows;
      assert.equal(beforeRefresh[beforeRefresh.indexOf(source) - 1], options.removeBeforeRelease,
        `${name}: the removed file must precede the dragged row in the destination`);
      await execute(`window.fixtureRemoveFile(${JSON.stringify(options.removeBeforeRelease)})`);
    }
    if (options.verifySlot !== undefined) await execute(`window.addEventListener("pointerup", () => {
      window.fixtureReleaseRows = [...document.querySelectorAll("[data-explorer-row-id][data-open='1']")].map(node => ({
        path: node.dataset.explorerPath, kind: node.dataset.explorerRowKind,
      }));
    }, { capture: true, once: true })`);
    await actions([{ type: "pointerUp", button: 0 }]);
    if (options.disappearingSource) {
      const preview = () => execute(`const overlay = document.querySelector('[data-dnd-overlay]:popover-open');
        return overlay ? overlay.textContent.trim() : null;`);
      for (let attempt = 0; attempt < 20 && await preview(); attempt++) await sleep(50);
      assert.equal(await preview(), null, `${name}: the missing row cannot keep the old preview open`);
      assert.deepEqual((await snapshot()).moves, [], `${name}: a removed source must not reach the filesystem`);
      const remaining = await point("file", "B/Existing.md");
      await actions([{ type: "pointerMove", duration: 0, ...remaining }, { type: "pointerDown", button: 0 }, { type: "pause", duration: 350 }]);
      assert.equal(await preview(), "B/Existing.md", `${name}: the next drag must activate`);
      await actions([{ type: "pointerUp", button: 0 }]);
      console.log(`PASS ${name}`);
      return;
    }
    let selectedOrder;
    if (options.verifySlot !== undefined) {
      const rows = await execute("return window.fixtureReleaseRows");
      const index = rows.findIndex(row => row.path === source);
      assert.ok([rows[index - 1], rows[index + 1]].some(row =>
        row?.kind === "file" && directory(row.path) === directory(options.destination)),
      `${name}: the dragged row must be beside a destination file at release`);
      const order = destinationOrder(rows.filter(row => row.kind === "file").map(row => row.path), source);
      if (Number.isInteger(options.verifySlot)) {
        assert.equal(order[options.verifySlot], source, `${name}: fixture must select slot ${options.verifySlot} (${order})`);
      }
      selectedOrder = order.map(file => file === source ? options.destination : file);
    }
    if (options.delaySave) {
      // Con la corrección la escritura definitiva termina y ordena la fila; con
      // el código defectuoso no llega a producirse. En ambos casos se observa la
      // ventana completa antes de comprobar la proyección.
      for (let i = 0; i < 40; i++) {
        if (await execute(`return window.fixtureOrderSaveDone === true`)) break;
        await sleep(50);
      }
    }
    for (let i = 0; i < (options.reorder ? 3 : 30); i++) {
      const current = await snapshot();
      if (options.cancel || options.reorder || virtualSource || current.moves.length || current.errors.length) break;
      await sleep(100);
    }
    await sleep(250);
    if (options.delayMove) await sleep(options.delayMove);
    const after = await snapshot();
    if (options.rootExpanded !== undefined) {
      assert.equal(after.rootExpanded, String(options.rootExpanded), `${name}: the virtual root keeps its expansion state`);
    }
    if (selectedOrder) {
      let persisted = null;
      for (let i = 0; i < 40; i++) {
        persisted = await execute(`const preferences = JSON.parse(sessionStorage.getItem(${JSON.stringify(`fixturePreferences:${spec.id}`)}));
          return JSON.parse(preferences?.fileOrder ?? "{}")[${JSON.stringify(directory(options.destination))}] ?? null;`);
        if (persisted !== null) break;
        await sleep(50);
      }
      assert.deepEqual({ rendered: destinationOrder(after.rows.filter(row => after.files.includes(row))), persisted }, {
        rendered: selectedOrder, persisted: selectedOrder,
      }, `${name}: confirmed visual slot must match persistence and reconciliation`);
    }
    if (options.expectNoMissingBinding) {
      assert.ok(after.identityCalls.some(call => call.path === source), `${name}: existing file was bound`);
      assert.ok(after.identityCalls.every(call => call.path !== options.expectNoMissingBinding),
        `${name}: missing file must not be rebound (${JSON.stringify(after.identityCalls)})`);
    }
    if (options.folderVisual) {
      await sleep(200);
      const frames = await execute(`window.fixtureFolderVisualRunning = false; return window.fixtureFolderVisualFrames`);
      assert.ok(frames.length >= 10, `${name}: folder visual trace captured frames`);
      const droppingFrames = frames.filter(frame => frame.dropping);
      assert.ok(droppingFrames.length >= 3, `${name}: folder drop animation has measured frames`);
      const targetPath = options.cancel || options.fail || options.reorder || options.invalid ? source : options.destination;
      assert.ok(droppingFrames.every(frame => {
        const row = frame.rows.find(candidate => candidate.path === targetPath);
        return row && parseFloat(row.opacity) === 0;
      }), `${name}: underlying row stays hidden while drop overlay animates`);
      const lastDropIdx = frames.findLastIndex(frame => frame.dropping);
      const postDrop = frames.slice(lastDropIdx + 1);
      assert.ok(postDrop.length >= 3, `${name}: post-drop frames captured`);
      const finalTargetY = postDrop.at(-1)?.rows.find(r => r.path === targetPath)?.y;
      const firstPostY = postDrop[0]?.rows.find(r => r.path === targetPath)?.y;
      assert.ok(finalTargetY !== undefined && firstPostY !== undefined && Math.abs(finalTargetY - firstPostY) <= 5,
        `${name}: target row does not jump after overlay closes (${firstPostY} -> ${finalTargetY})`);
      for (let i = 1; i < postDrop.length; i++) {
        const prevY = postDrop[i - 1]?.rows.find(r => r.path === targetPath)?.y;
        const currY = postDrop[i]?.rows.find(r => r.path === targetPath)?.y;
        if (prevY !== undefined && currY !== undefined) {
          assert.ok(Math.abs(currY - prevY) <= 5,
            `${name}: no abrupt post-drop jump between frames (${prevY} -> ${currY})`);
        }
      }
      for (const keepOpen of options.preserveExpanded ?? []) {
        assert.ok(frames.every(frame => frame.rows.find(r => r.path === keepOpen)?.expanded === "true"),
          `${name}: ${keepOpen} never collapses unexpectedly during or after drop`);
      }
    }
    if (options.visual) {
      const trace = await execute(`window.fixtureTraceRunning = false; return window.fixtureTrace`);
      const dropping = trace.filter(frame => frame.dropping);
      let dropScroll = dropping[0]?.scrollTop ?? 0;
      let last = null;
      if (!options.delaySave && dropping.some(frame => frame.overlay)) {
        assert.ok(dropping.length >= 3, `${name}: native drop animation has measured frames`);
        assert.ok(dropping.every(frame => frame.overlayChild && frame.overlayText),
          `${name}: overlay content stays mounted through native placement`);
        const visiblePlacement = dropping.filter(frame => frame.overlay && frame.overlay.width > 0);
        assert.ok(visiblePlacement.length >= 3, `${name}: visible placement has measured intermediate frames`);
        assert.ok(visiblePlacement.every(frame => Math.abs(frame.overlay.x - frame.list.x) < 1
          && Math.abs(frame.overlay.width - frame.list.width) < 1),
        `${name}: every visible overlay frame keeps the explorer's absolute x and width (${JSON.stringify(visiblePlacement.map(frame => ({ overlay: frame.overlay, list: frame.list })))})`);
        const aligned = dropping.filter(frame => frame.overlayChild && frame.row && frame.rowText && frame.overlayText);
        assert.ok(aligned.length >= 1, `${name}: overlay and row have measurable bounds during placement`);
        assert.ok(aligned.every(frame => Math.abs(frame.overlayChild.x - frame.row.x) < 1),
          `${name}: overlay and final row share horizontal bounds`);
        last = aligned.at(-1);
        assert.ok(Math.abs(last.overlayText.x - last.rowText.x) <= 1.5,
          `${name}: overlay text reaches final indentation (${last.overlayText.x}, ${last.rowText.x})`);
        const xSteps = aligned.slice(1).map((frame, index) => Math.abs(frame.overlayText.x - aligned[index].overlayText.x));
        assert.ok(xSteps.every(step => step <= 15), `${name}: no abrupt horizontal indentation change (${xSteps})`);
        const releaseScroll = await execute(`return window.fixtureDropScroll`);
        assert.equal(dropScroll, releaseScroll, `${name}: first placement frame preserves release scrollTop`);
        assert.ok(dropping.every(frame => frame.scrollTop === dropScroll),
          `${name}: scrollTop stays fixed during placement (${dropping.map(frame => frame.scrollTop)})`);
        assert.equal(trace.at(-1).scrollTop, dropScroll, `${name}: scrollTop stays fixed after placement`);
      }
      if (options.autoScroll) {
        const beforeDrop = trace.filter(frame => !frame.dropping).map(frame => frame.scrollTop);
        assert.ok(Math.max(...beforeDrop) > Math.min(...beforeDrop), `${name}: native auto-scroll worked during drag`);
      }
      if (options.delaySave) {
        const placementFrames = trace.filter(frame => frame.moved.some(item => item.path === options.destination));
        assert.ok(placementFrames.length >= 3, `${name}: delayed persistence has observed placement frames`);
        const projectionStarted = placementFrames.findIndex(frame => frame.dndState?.optimisticMove);
        assert.ok(projectionStarted >= 0, `${name}: optimistic projection was installed at drop`);
        const pendingFrames = placementFrames.slice(projectionStarted).filter(frame => !frame.orderSaveDone);
        assert.ok(pendingFrames.length >= 3, `${name}: definitive order persistence has observed placement frames`);
        assert.ok(pendingFrames.every(frame => frame.dndState?.optimisticMove),
          `${name}: optimistic projection must stay active until the definitive order is persisted (${JSON.stringify(pendingFrames.map(frame => frame.dndState && { optimistic: frame.dndState.optimisticMove, pending: frame.dndState.pending }))})`);
        assert.ok(pendingFrames.every(frame => frame.moved.every(item => item.path !== source)),
          `${name}: the source must not reappear while persistence is pending (${JSON.stringify(pendingFrames.map(frame => frame.moved))})`);
      }
      if (options.probeFolder) {
        const samples = trace.filter(frame => frame.probeFolder);
        assert.ok(samples.length >= 10, `${name}: folder row has measured frames`);
        // La fila de carpeta puede desplazarse una sola vez por una razón legítima
        // (p. ej. la nota sale de una carpeta situada encima de ella), pero no
        // debe oscilar ni volver a moverse durante el drop.
        let shifts = 0;
        for (let index = 1; index < samples.length; index++) {
          if (Math.abs(samples[index].probeFolder.y - samples[index - 1].probeFolder.y) > 1) shifts++;
        }
        assert.ok(shifts <= 1, `${name}: folder "${options.probeFolder}" must not jump back and forth (${shifts} shifts)`);
        const firstDropIndex = trace.findIndex(frame => frame.dropping);
        // Center hover keeps the source in place until release. Removing it
        // above the destination can shift the heading once on the drop frame.
        const settledIndex = Math.max(0, firstDropIndex - (options.centerHover ? 0 : 1));
        const settled = trace[settledIndex]?.probeFolder?.y;
        assert.ok(trace.slice(firstDropIndex).every(frame => !frame.probeFolder || Math.abs(frame.probeFolder.y - settled) <= 1),
          `${name}: folder "${options.probeFolder}" moves during/after the drop (${JSON.stringify(trace.slice(firstDropIndex).map(frame => frame.probeFolder?.y))})`);
        const folderIndex = samples[0].rows.indexOf(options.probeFolder);
        assert.ok(folderIndex >= 0, `${name}: probe folder is present in the DOM`);
        let crossed = false;
        for (const frame of samples) {
          const sourceIndex = frame.rows.indexOf(source);
          if (sourceIndex === -1) continue;
          if (sourceIndex > folderIndex) crossed = true;
          else if (crossed) assert.fail(`${name}: the moved file returned above "${options.probeFolder}" before settling (${JSON.stringify(frame.rows)})`);
        }
      }
      if (options.probeFile) {
        const samples = trace.filter(frame => frame.probeFile);
        assert.ok(samples.length >= 10, `${name}: file row has measured frames`);
        const firstDropIndex = trace.findIndex(frame => frame.dropping);
        const settled = trace[Math.max(0, firstDropIndex - 1)]?.probeFile?.y;
        // Tras el drop, el archivo que cierra/abre espacio debe quedar fijo, sin
        // volver a moverse (la posición definitiva es la optimista).
        assert.ok(trace.slice(firstDropIndex).every(frame => !frame.probeFile || Math.abs(frame.probeFile.y - settled) <= 1),
          `${name}: file "${options.probeFile}" moves during/after the drop (${JSON.stringify(trace.slice(firstDropIndex).map(frame => frame.probeFile?.y))})`);
        // Sin saltos abruptos entre fotogramas consecutivos: el desplazamiento debe ser continuo.
        let maxStep = 0;
        for (let index = 1; index < samples.length; index++) {
          maxStep = Math.max(maxStep, Math.abs(samples[index].probeFile.y - samples[index - 1].probeFile.y));
        }
        assert.ok(maxStep <= 40, `${name}: file "${options.probeFile}" moved abruptly between frames (max ${maxStep}px)`);
      }
      const beforeDrop = trace.slice(0, Math.max(0, trace.indexOf(dropping[0]))).at(-1);
      const pointText = point => point ? `(${point.x.toFixed(1)},${point.y.toFixed(1)})` : "(n/a)";
      console.log(`TRACE ${name}: before overlay=${pointText(beforeDrop?.overlay)} `
        + `row=${pointText(beforeDrop?.row)} scrollTop=${beforeDrop?.scrollTop}; `
        + `placing text x=${dropping[0]?.overlayText?.x.toFixed(1) ?? "n/a"}→${last?.overlayText?.x.toFixed(1) ?? "n/a"} `
        + `overlay y=${dropping[0]?.overlay?.y.toFixed(1) ?? "n/a"}→${last?.overlay?.y.toFixed(1) ?? "n/a"} scrollTop=${dropScroll}; `
        + `after row=${pointText(trace.at(-1).row)} scrollTop=${trace.at(-1).scrollTop}`);
    }
    assert.deepEqual(after.errors, [], `${name}: React must not throw during commit`);
    if (options.occupied) {
      assert.deepEqual(after.disk, before.disk, `${name}: both paths remain on disk`);
      assert.deepEqual(after.rows, before.rows, `${name}: the source and destination remain in their original slots`);
      assert.equal(await execute(`return Boolean(document.querySelector("[data-dnd-overlay]:popover-open"))`), false,
        `${name}: the rejected drop finishes its animation`);
    }
    if (options.expectManualOnDrag) {
      assert.equal(after.sortOption, "manual", `${name}: the drag must finish with Manual still selected`);
    }
    assert.equal(after.moves.length, options.cancel || options.reorder || options.invalid || virtualSource ? 0 : 1, `${name}: physical move count (${JSON.stringify(after)})`);
    if (options.folderMove && !options.cancel && !options.fail) {
      assert.equal(after.moves[0]?.command, "move_folder_local", `${name}: folder must use the physical folder move`);
      assert.equal(after.moves[0]?.sourcePath, source, `${name}: folder source`);
      assert.equal(after.moves[0]?.destinationPath, options.destination, `${name}: folder destination`);
    }
    const expected = options.cancel || options.fail || options.reorder || options.invalid ? source : options.destination;
    const disk = sourceKind === "folder" ? after.folders : after.disk;
    const visual = sourceKind === "folder" ? after.rows : after.files;
    if (virtualSource) {
      assert.deepEqual(after.folders, before.folders, `${name}: virtual root reorder does not change folders on disk`);
      assert.deepEqual(after.disk, before.disk, `${name}: root notes remain at their physical paths`);
    } else {
      assert.equal(disk.includes(expected), true, `${name}: disk model (${JSON.stringify(after)})`);
    }
    assert.equal(visual.includes(expected), true, `${name}: visual model`);
    if (!options.reorder && !options.invalid && !virtualSource) assert.equal(visual.includes(options.cancel || options.fail ? options.destination : source), false, `${name}: no stale duplicate`);
    if (options.reorder && !options.expectAfter) assert.ok(after.rows.indexOf(source) < after.rows.indexOf(target.path),
      `${name}: manual order changed (${JSON.stringify(after.rows)})`);
    if (options.expectAfter) {
      const destinationIndex = after.rows.indexOf(options.destination);
      const anchorIndex = after.rows.indexOf(options.expectAfter);
      assert.ok(destinationIndex >= 0 && anchorIndex >= 0, `${name}: drop slot is present in the final DOM (${JSON.stringify(after.rows)})`);
      assert.equal(destinationIndex, anchorIndex + 1,
        `${name}: definitive order must keep the drop slot after "${options.expectAfter}" (${JSON.stringify(after.rows)})`);
    }
    if (options.expectBefore) {
      const destinationIndex = after.rows.indexOf(options.destination);
      const anchorIndex = after.rows.indexOf(options.expectBefore);
      assert.ok(destinationIndex >= 0 && anchorIndex >= 0, `${name}: drop slot is present in the final DOM (${JSON.stringify(after.rows)})`);
      assert.equal(destinationIndex, anchorIndex - 1,
        `${name}: definitive order must keep the drop slot before "${options.expectBefore}" (${JSON.stringify(after.rows)})`);
    }
    if (!options.cancel && !options.fail && !options.reorder && !options.invalid) {
      const afterId = await execute(`return [...document.querySelectorAll(${JSON.stringify(`[data-explorer-row-kind=${sourceKind}]`)})]
        .find(node => node.getAttribute("data-explorer-path") === ${JSON.stringify(options.destination)})?.getAttribute("data-explorer-row-id")`);
      assert.equal(afterId, sourceId, `${name}: stable ${sourceKind} identity`);
    }
    if (sourceKind === "folder") {
      const confirmedTree = await visibleTree();
      if (options.cancel || options.fail || options.invalid) {
        assert.deepEqual(confirmedTree, beforeTree, `${name}: restored hierarchy and row identities`);
        assert.equal(after.folderOrder, before.folderOrder, `${name}: unchanged persisted order`);
        assert.equal(after.folderExpanded, before.folderExpanded, `${name}: restored expansion state without persisting drag collapse`);
      }
      if (options.previewPaths && !options.cancel && !options.fail) {
        assert.deepEqual(confirmedTree, preview, `${name}: drop keeps the same hierarchy, depth, order and identity as preview`);
      }
      if (options.virtualDepth !== undefined) {
        assert.equal(confirmedTree.find(row => row.path === "")?.depth, options.virtualDepth, `${name}: virtual folder depth`);
        assert.equal(confirmedTree.find(row => row.path === "Root.md")?.depth, options.virtualDepth + 1,
          `${name}: unfiled notes remain children of the virtual folder`);
      }
      if (options.settledPaths) {
        assert.deepEqual(confirmedTree.map(row => row.path), options.settledPaths, `${name}: final subtree and slot`);
      }
      if (options.delayMove) {
        const frames = await execute("window.fixtureFolderTraceRunning = false; return window.fixtureFolderFrames");
        assert.ok(frames.length >= 3, `${name}: enough frames to check reconciliation`);
        const finalRows = confirmedTree.map(row => [row.id, row.path]);
        for (const frame of frames) {
          const frameIds = new Set(frame.map(([id]) => id));
          const expectedFrame = finalRows.filter(([id]) => frameIds.has(id));
          assert.deepEqual(frame, expectedFrame,
            `${name}: no intermediate move back, duplicate or remount while the released tree unfolds`);
        }
      }
      if (options.preservedPaths) {
        for (const row of beforeTree.filter(row => row.path === source || row.path.startsWith(`${source}/`))) {
          const destination = options.destination + row.path.slice(source.length);
          assert.ok(options.preservedPaths.includes(destination));
          assert.equal(confirmedTree.find(candidate => candidate.path === destination)?.id, row.id, `${name}: preserved identity for ${destination}`);
          assert.equal((row.kind === "file" ? after.disk : after.folders).includes(destination), true, `${name}: preserved physical entry ${destination}`);
        }
      }
    }
    if (options.consecutive) {
      const nextSource = options.occupied ? source : options.destination;
      const moved = await point(sourceKind, nextSource, sourceKind === "folder");
      const { file, folder, destination: explicitNext } = options.consecutive;
      const nextDestination = explicitNext ?? (options.occupied ? `${folder}/${source.split("/").at(-1)}` : source);
      const moveCount = after.moves.length + 1;
      const back = await point(file ? "file" : "folder", file ?? folder, !file);
      assert.ok(moved && back, `${name}: second drag targets visible`);
      if (file) back.y -= 10;
      await pickUp(moved, Boolean(file || sourceKind === "folder"));
      if (sourceKind === "folder") await sleep(350);
      const settledBack = sourceKind === "folder" ? await point("folder", folder, true) : back;
      await actions([{ type: "pointerMove", duration: file ? 120 : 400, ...settledBack },
        { type: "pause", duration: file ? 90 : 250 }, { type: "pointerUp", button: 0 }]);
      for (let i = 0; i < 30; i++) {
        if ((await snapshot()).moves.length === moveCount) break;
        await sleep(100);
      }
      await sleep(250);
      const second = await snapshot();
      assert.deepEqual(second.errors, [], `${name}: second React commit`);
      assert.equal(second.moves.length, moveCount, `${name}: the second drag commits one physical move`);
      const secondDisk = sourceKind === "folder" ? second.folders : second.disk;
      const secondVisual = sourceKind === "folder" ? second.rows : second.files;
      assert.equal(secondDisk.includes(nextDestination), true, `${name}: second disk destination`);
      assert.equal(secondVisual.includes(nextDestination), true, `${name}: second visual destination`);
      assert.equal(secondDisk.includes(nextSource), false, `${name}: no duplicate disk item`);
      if (file) assert.equal(second.rows.indexOf(source) + 1, second.rows.indexOf(file),
        `${name}: the second move must keep its insertion slot (${second.rows})`);
    }
    if (options.restart) {
      const beforeReload = sourceKind === "folder" ? await visibleTree() : null;
      await request(`${path}/refresh`, "POST", {});
      if (sourceKind === "folder") {
        // The reload uses the simulated disk and the saved preferences, not the
        // current React state. Row IDs are session-local and may be regenerated.
        for (let i = 0; i < 30 && !(await visibleTree()).length; i++) await sleep(100);
        assert.deepEqual((await visibleTree()).map(row => row.path), beforeReload.map(row => row.path),
          `${name}: reload keeps the confirmed hierarchy and order`);
      } else {
        for (let i = 0; i < 30; i++) {
          if ((await snapshot()).files.includes(options.destination)) break;
          await sleep(100);
        }
        const restarted = await snapshot();
        if (selectedOrder) assert.deepEqual(destinationOrder(restarted.rows.filter(row => restarted.files.includes(row))),
          selectedOrder, `${name}: reload keeps the confirmed slot`);
        assert.deepEqual(restarted.errors, [], `${name}: reload errors`);
        assert.equal(restarted.files.includes(options.destination), true, `${name}: reload visual state`);
        assert.equal(restarted.disk.includes(options.destination), true, `${name}: reload disk state`);
      }
    }
    console.log(`PASS ${name}`);
  } finally {
    await request(path, "DELETE").catch(() => undefined);
  }
}

try {
  if (!process.env.LYRA_DND_TEST_SITE) {
    children.push(spawn("pnpm", ["run", "dev", "--host", "127.0.0.1"], { stdio: "ignore" }));
  }
  if (!process.env.LYRA_DND_TEST_DRIVER) {
    children.push(spawn("WebKitWebDriver", ["--port=9519"], { stdio: "ignore" }));
  }
  await ready(`${site}/tests/fixtures/dnd-reparent.html`);
  await ready(`${driver}/status`);
  await scenario("archive views animate the outgoing and incoming panels", {
    folders: [], files: ["Activa.md", "Archivada.md"], archivedNotes: ["Archivada.md"], archiveViews: true,
  }, "Activa.md", { kind: "folder", path: "" }, { archiveViews: true });
  await scenario("archiving a nested folder moves its full subtree between views", {
    folders: ["Trabajo", "Trabajo/Proyecto", "Trabajo/Proyecto/Rama", "Trabajo/Proyecto/Rama/Profunda",
      "Trabajo/Proyecto/Vacia", "Trabajo/Proyecto/Anterior", "Trabajo/Proyectos", "Otros", "Otros/Archivada"],
    files: ["Trabajo/Arriba.md", "Trabajo/Proyecto/Hoja.md", "Trabajo/Proyecto/Rama/Profunda/Nota.md",
      "Trabajo/Proyecto/Anterior/Previa.md", "Trabajo/Proyectos/Hermana.md", "Otros/Fuera.md", "Otros/Archivada/Previa.md"],
    archivedFolders: ["Trabajo/Proyecto/Anterior", "Otros/Archivada"], archivedNotes: [], archiveViews: true,
  }, "Trabajo/Proyecto", { kind: "folder", path: "Trabajo" }, { archiveSubtree: true });
  await scenario("recovery always asks for a destination", {
    folders: ["Destino", "Guardada", "Guardada/Subcarpeta"], files: ["Recuperable.md", "Destino/Activa.md", "Guardada/Subcarpeta/Interna.md"],
    archivedFolders: ["Guardada"], archivedNotes: ["Recuperable.md"], archiveViews: true,
  }, "Recuperable.md", { kind: "folder", path: "Destino" }, { recoveryPicker: true });
  await scenario("context menus open once on the side with the most space", {
    folders: ["B", "B/C", "Archivo"], files: ["B/C/Activa.md", "Archivada.md"],
    archivedFolders: ["Archivo"], archivedNotes: ["Archivada.md"], archiveViews: true,
  }, "B/C/Activa.md", { kind: "folder", path: "B/C" }, { contextMenuPlacement: true });
  await scenario("preview follows the pointer with the production style policy",
    { folders: ["A", "B"], files: ["A/Archivo.md", "B/Existing.md"], productionStylePolicy: true },
    "A/Archivo.md", { kind: "file", path: "B/Existing.md" }, { destination: "B/Archivo.md" });
  await scenario("A to B/C over existing file", { folders: ["A", "B", "B/C"], files: ["A/Archivo.md", "B/C/Existing.md"] },
    "A/Archivo.md", { kind: "file", path: "B/C/Existing.md" },
    { destination: "B/C/Archivo.md", crossSortable: "B/C", restart: true });
  await scenario("B/C to A", { folders: ["A", "B", "B/C"], files: ["A/Existing.md", "B/C/Archivo.md"] },
    "B/C/Archivo.md", { kind: "file", path: "A/Existing.md" },
    { destination: "A/Archivo.md", crossSortable: "A" });
  await scenario("sibling subfolders", { folders: ["A", "A/D", "B", "B/C"], files: ["A/D/Archivo.md", "B/C/Existing.md"] },
    "A/D/Archivo.md", { kind: "file", path: "B/C/Existing.md" },
    { destination: "B/C/Archivo.md", crossSortable: "B/C" });
  await scenario("different depth", { folders: ["A", "B", "B/C", "B/C/D"], files: ["A/Archivo.md", "B/C/D/Existing.md"] },
    "A/Archivo.md", { kind: "file", path: "B/C/D/Existing.md" },
    { destination: "B/C/D/Archivo.md", crossSortable: "B/C/D", verifySlot: true });
  await scenario("empty destination", { folders: ["A", "B", "B/C"], files: ["A/Archivo.md"] },
    "A/Archivo.md", { kind: "folder", path: "B/C" }, { destination: "B/C/Archivo.md" });
  await scenario("folder row stays stable while dropping between its files",
    { folders: ["A", "B"], files: ["A/Archivo1.md", "B/Archivo2.md", "B/Archivo3.md"], sortOption: "manual" },
    "A/Archivo1.md", { kind: "file", path: "B/Archivo3.md" },
    { destination: "B/Archivo1.md", visual: true, probeFolder: "B", expectAfter: "B/Archivo2.md" });
  await scenario("consecutive moves of the same file", { folders: ["A", "B", "B/C"], files: ["A/Archivo.md", "B/C/Existing.md"] },
    "A/Archivo.md", { kind: "file", path: "B/C/Existing.md" },
    { destination: "B/C/Archivo.md", crossSortable: "B/C", consecutive: { folder: "A" } });
  await scenario("file: center hover opens the destination in place", {
    folders: ["A", "B"], files: ["A/Archivo.md", "B/Existing.md"], expanded: { B: false },
  }, "A/Archivo.md", { kind: "folder", path: "B" }, {
    destination: "B/Archivo.md", hoverMs: 850, centerHover: true,
  });
  await scenario("file: leaving a temporary expansion closes only that folder", {
    folders: ["A", "B", "C"], files: ["A/Source.md", "B/Existing.md", "C/Open.md"], expanded: { B: false, C: true },
  }, "A/Source.md", { kind: "folder", path: "B" }, {
    destination: "B/Source.md", centerHover: true, hoverMs: 850, cancel: true,
    leaveHover: { through: "B/Existing.md", outside: "C" },
  });
  const sameParent = { folders: ["P", "P/S"], files: ["P/Archivo.md", "P/S/Existing.md"], expanded: { "P/S": false } };
  await scenario("same-parent: center hover expands a folded subfolder", sameParent,
    "P/Archivo.md", { kind: "folder", path: "P/S" }, {
      destination: "P/S/Archivo.md", hoverMs: 850, centerHover: true,
    });
  for (const offset of [-9, 9]) {
    await scenario(`same-parent: hovering ${offset < 0 ? "above" : "below"} the row center still expands and exposes the notes`, sameParent,
      "P/Archivo.md", { kind: "folder", path: "P/S" }, {
        destination: "P/S/Archivo.md", targetOffsetY: offset, hoverMs: 850, expand: "P/S/Existing.md",
      });
  }
  await scenario("collapsed destination", { folders: ["A", "B", "B/C"], files: ["A/Archivo.md", "B/C/Existing.md"], expanded: { "B/C": false } },
    "A/Archivo.md", { kind: "folder", path: "B/C" },
    { destination: "B/C/Archivo.md", expand: "B/C/Existing.md" });
  {
    const source = "A/Archivo.md";
    await scenario("file: nested hover opens a subfolder reached through a folded parent", {
      folders: ["A", "B", "B/C"], files: ["A/Archivo.md", "B/C/Existing.md"], expanded: { B: false, "B/C": false },
    }, source, { kind: "folder", path: "B" }, {
      destination: "B/C/Archivo.md", centerHover: true, hoverMs: 575, nestedHover: "B/C",
    });
  }
  for (const theme of ["Day", "Night"]) {
    await scenario(`folder row hover matches notes in ${theme}`, {
      folders: ["B", "B/C"], files: ["B/Existing.md"], theme, realFileRows: true,
    }, "B/Existing.md", { kind: "folder", path: "B/C" }, { rowHover: true });
  }
  await scenario("physical failure", { folders: ["A", "B", "B/C"], files: ["A/Archivo.md", "B/C/Existing.md"] },
    "A/Archivo.md", { kind: "file", path: "B/C/Existing.md" },
    { destination: "B/C/Archivo.md", crossSortable: "B/C", fail: true });
  const occupiedDestination = { folders: ["A", "B", "C"], files: ["A/Archivo.md", "B/Archivo.md", "B/Existing.md"] };
  await scenario("file: occupied destination on a folder heading", occupiedDestination,
    "A/Archivo.md", { kind: "folder", path: "B" },
    { destination: "B/Archivo.md", invalid: true, occupied: true });
  await scenario("file: occupied destination between other notes", occupiedDestination,
    "A/Archivo.md", { kind: "file", path: "B/Existing.md" },
    { destination: "B/Archivo.md", invalid: true, occupied: true, crossSortable: "B", consecutive: { folder: "C" } });
  await scenario("Escape cancellation", { folders: ["A", "B", "B/C"], files: ["A/Archivo.md", "B/C/Existing.md"] },
    "A/Archivo.md", { kind: "file", path: "B/C/Existing.md" },
    { destination: "B/C/Archivo.md", crossSortable: "B/C", cancel: true });
  for (const cancel of [true, false]) {
    await scenario(`file: disappearing source ${cancel ? "on Escape" : "on release"}`, {
      folders: ["A", "B"], files: ["A/Archivo.md", "B/Existing.md"],
    }, "A/Archivo.md", { kind: "folder", path: "B" }, {
      disappearingSource: true, cancel, destination: "B/Archivo.md",
    });
  }
  const rootFillers = Array.from({ length: 12 }, (_, index) => `root-${index}.md`);
  const siblingFillers = Array.from({ length: 12 }, (_, index) => `B/tail-${index}.md`);
  const destinationFillers = Array.from({ length: 12 }, (_, index) => `B/C/tail-${index}.md`);
  await scenario("visual placement between open sibling folders",
    { folders: ["A", "B"], files: [...rootFillers, "A/Archivo.md", "B/Existing.md", ...siblingFillers] },
    "A/Archivo.md", { kind: "file", path: "B/Existing.md" },
    { destination: "B/Archivo.md", scrollStart: 500, visual: true });
  await scenario("visual placement into deeper subfolder",
    { folders: ["A", "B", "B/C"], files: [...rootFillers, "A/Archivo.md", "B/C/Existing.md", ...destinationFillers] },
    "A/Archivo.md", { kind: "file", path: "B/C/Existing.md" },
    { destination: "B/C/Archivo.md", scrollStart: 500, visual: true });
  await scenario("native auto-scroll stops on drop",
    { folders: ["A", "B", "B/C"], files: [...rootFillers, "A/Archivo.md", "B/C/Existing.md", ...destinationFillers] },
    "A/Archivo.md", { kind: "file", path: "B/C/Existing.md" },
    { destination: "B/C/Archivo.md", scrollStart: 500, autoScroll: true, visual: true });
  for (const theme of ["Day", "Night"]) {
    await scenario(`folder appearance during drag in ${theme}`, {
      folders: ["A", "B", "B/Nivel"], files: ["A/Nota.md"], theme,
      folderVisibleNames: { A: "Custom title" }, folderTextColors: { A: "violet" },
      folderIconColors: { A: "mint" }, folderIcons: { A: "folder-heart" },
    }, "A", { kind: "folder", path: "B" }, {
      sourceKind: "folder", folderMove: true, destination: "B/A", matchFolderAppearance: true,
      assertSourceOnlyCollapsed: true, expectedExpandedDuringDrag: ["B"],
    });
  }
  await scenario("folder as drag source drops inside an expanded folder without collapsing it",
    { folders: ["A", "A/Sub", "B", "B/Sub"], files: ["A/Sub/Archivo.md", "B/Sub/Existing.md"],
      expanded: { A: true, "A/Sub": true, B: true, "B/Sub": true } },
    "A", { kind: "folder", path: "B" },
    { sourceKind: "folder", folderMove: true, destination: "B/A",
      assertSourceOnlyCollapsed: true, expectedExpandedDuringDrag: ["B", "B/Sub"],
      folderVisual: true, preserveExpanded: ["B", "B/Sub"],
      requireTargetHeading: true, hoverMs: 650, restart: true });
  await scenario("folder drag expands hovered destination and keeps source folded while preserving open siblings",
    { folders: ["A", "A/Sub", "B", "B/Sub", "C"], files: ["A/Sub/Archivo.md", "B/Sub/Otra.md"],
      expanded: { A: true, B: false, C: true } },
    "A", { kind: "folder", path: "B" },
    { sourceKind: "folder", folderMove: true, destination: "B/A", requireTargetHeading: true,
      hoverMs: 650, assertOnlyHoverExpanded: true });
  await scenario("folder drag folds only source and restores it after cancellation",
    { folders: ["A", "A/Sub", "B", "B/Sub"], files: ["A/Sub/Nota.md", "B/Sub/Otra.md"],
      expanded: { A: true, "A/Sub": true, B: true, "B/Sub": true } },
    "A", { kind: "folder", path: "" },
    { sourceKind: "folder", cancel: true, assertSourceOnlyCollapsed: true, expectedExpandedDuringDrag: ["B", "B/Sub"],
      folderVisual: true, preserveExpanded: ["B", "B/Sub"], requireTargetHeading: true });
  await scenario("folder as drag source reorders among siblings",
    { folders: ["A", "B"], files: ["A/Archivo.md", "B/Otro.md"] },
    "B", { kind: "folder", path: "A" },
    { sourceKind: "folder", reorder: true, targetOffsetY: -20, restart: true });
  await scenario("folder: reordering top-level folders keeps virtual Lyra closed", {
    folders: ["A", "B"], files: ["Root.md", "A/One.md", "B/Two.md"], expanded: { "root:lyra": false },
  }, "B", { kind: "folder", path: "A" }, {
    sourceKind: "folder", reorder: true, targetOffsetY: -17, rootExpanded: false, restart: true,
  });
  await scenario("folder: virtual Lyra reorders with its notes and keeps its slot", {
    folders: ["A", "B", "Lyra"], files: ["Root.md", "A/One.md", "B/Two.md", "Lyra/Physical.md"],
  }, "", { kind: "folder", path: "B" }, {
    sourceKind: "folder", reorder: true, targetOffsetY: -31, rootExpanded: true, restart: true,
    folderSlot: { upper: "A" },
  });
  await scenario("folder: nesting virtual Lyra in a visible folded folder preserves its unfiled notes", {
    folders: ["B", "B/Nivel", "C", "Lyra"], files: ["Root.md", "B/Nivel/Existing.md", "C/Open.md", "Lyra/Physical.md"],
    expanded: { "B/Nivel": false },
  }, "", { kind: "folder", path: "B" }, {
    sourceKind: "folder", destination: "", assertSourceOnlyCollapsed: true, expectedExpandedDuringDrag: ["B", "C"],
    restart: true, virtualDepth: 1,
    settledPaths: ["B", "", "Root.md", "B/Nivel", "C", "C/Open.md", "Lyra", "Lyra/Physical.md"],
  });
  await scenario("folder: unnesting virtual Lyra returns its notes to the top-level slot", {
    folders: ["A", "B", "B/Nivel"], files: ["Root.md", "B/Nivel/Existing.md"], folderOrder: { "B/Nivel": [""] },
  }, "", { kind: "folder", path: "A" }, {
    sourceKind: "folder", reorder: true, targetOffsetY: -17, restart: true, virtualDepth: 0,
  });
  await scenario("folder: moving the physical host carries virtual Lyra in the explorer", {
    folders: ["A", "B", "B/Antes", "C"], files: ["Root.md", "B/Antes/Existing.md"], folderOrder: { B: ["B/Antes", ""] },
  }, "B", { kind: "folder", path: "C" }, {
    sourceKind: "folder", folderMove: true, destination: "C/B", restart: true, virtualDepth: 2,
    settledPaths: ["A", "C", "C/B", "C/B/Antes", "C/B/Antes/Existing.md", "", "Root.md"],
  });
  await scenario("folder: virtual Lyra can be nested and restored through the move menu", {
    folders: ["B", "B/Nivel"], files: ["Root.md"],
  }, "", { kind: "folder", path: "B" }, { sourceKind: "folder", moveThroughMenu: true });
  await scenario("file: nested virtual Lyra receives unfiled notes", {
    folders: ["A", "B"], files: ["A/Source.md", "Root.md"], folderOrder: { B: [""] }, expanded: { "root:lyra": false },
  }, "A/Source.md", { kind: "folder", path: "" }, {
    destination: "Source.md", centerHover: true, hoverMs: 850, restart: true,
  });
  await scenario("folder: an expanded physical folder can go before closed virtual Lyra", {
    folders: ["A", "B"], files: ["Root.md", "A/One.md"], expanded: { "root:lyra": false },
  }, "A", { kind: "folder", path: "" }, {
    sourceKind: "folder", reorder: true, targetOffsetY: -17, rootExpanded: false, restart: true,
  });
  await scenario("folder: drop into folded virtual Lyra auto-expands on hover and settles open", {
    folders: ["B", "B/A"], files: ["Root.md", "B/A/Note.md"], expanded: { "root:lyra": false },
  }, "B/A", { kind: "folder", path: "" }, {
    sourceKind: "folder", folderMove: true, destination: "A", rootExpanded: true, hoverMs: 850,
    assertSourceOnlyCollapsed: true, expectedExpandedDuringDrag: ["B"],
    settledPaths: ["", "A", "A/Note.md", "Root.md", "B"],
  });
  await scenario("nested folder as drag source moves to Lyra root",
    { folders: ["B", "B/A"], files: ["B/A/Archivo.md"] },
    "B/A", { kind: "folder", path: "" },
    { sourceKind: "folder", folderMove: true, destination: "A" });
  await scenario("folder: physical Lyra receives the entire subtree, never Relatos", {
    folders: ["Lyra", "Relatos", "Relatos/Archivo", "Relatos/Archivo/Sub", "Relatos/Archivo/Sub/Deep"],
    files: ["Relatos/Archivo/one.md", "Relatos/Archivo/Sub/two.md", "Relatos/Archivo/Sub/Deep/three.md"],
  }, "Relatos/Archivo", { kind: "folder", path: "Lyra" }, {
    sourceKind: "folder", folderMove: true, destination: "Lyra/Archivo", delayMove: 450, delaySave: 450, restart: true,
    preservedPaths: ["Lyra/Archivo", "Lyra/Archivo/Sub", "Lyra/Archivo/Sub/Deep", "Lyra/Archivo/Sub/Deep/three.md",
      "Lyra/Archivo/Sub/two.md", "Lyra/Archivo/one.md"],
    settledPaths: ["", "Lyra", "Lyra/Archivo", "Lyra/Archivo/Sub", "Lyra/Archivo/Sub/Deep", "Lyra/Archivo/Sub/Deep/three.md",
      "Lyra/Archivo/Sub/two.md", "Lyra/Archivo/one.md", "Relatos"],
  });
  await scenario("folder: drag physical Lyra inside an expanded parent", {
    folders: ["Lyra", "Relatos", "Relatos/Nivel", "Relatos/Nivel/Ancla", "Relatos/Nivel/Otra"],
    files: ["Lyra/one.md", "Relatos/Nivel/Ancla/two.md"],
  }, "Lyra", { kind: "folder", path: "Relatos" }, {
    sourceKind: "folder", folderMove: true, destination: "Relatos/Lyra", restart: true,
    assertSourceOnlyCollapsed: true, expectedExpandedDuringDrag: ["Relatos", "Relatos/Nivel"],
    folderVisual: true, preserveExpanded: ["Relatos", "Relatos/Nivel"],
  });
  await scenario("folder: drop just above uses the next folder slot", {
    folders: ["A", "B", "Z"],
    files: ["A/Nota.md", "Z/Nota.md"],
    expanded: { A: false },
  }, "Z", { kind: "folder", path: "B" }, {
    sourceKind: "folder", reorder: true, targetOffsetY: -29, hoverMs: 850,
    folderSlot: { upper: "A", expanded: "false" }, assertSourceOnlyCollapsed: true, expectedExpandedDuringDrag: ["B"],
  });
  await scenario("folder: center hover opens the destination in place", {
    folders: ["Lyra", "Relatos", "Relatos/Antes"], files: ["Lyra/one.md"], expanded: { Relatos: false },
  }, "Lyra", { kind: "folder", path: "Relatos" }, {
    sourceKind: "folder", folderMove: true, destination: "Relatos/Lyra", hoverMs: 950,
    assertSourceOnlyCollapsed: true,
    centerHover: true, skipCenterStability: true, followMovingTarget: true, followTargetMs: 100,
    folderVisual: true,
    settledPaths: ["", "Relatos", "Relatos/Lyra", "Relatos/Lyra/one.md", "Relatos/Antes"],
  });
  await scenario("folder: hovering across a collapsed folder preserves open siblings and restores on Escape", {
    folders: ["A", "B", "C"], files: ["A/Source.md", "B/Existing.md", "C/Open.md"], expanded: { B: false, C: true },
  }, "A", { kind: "folder", path: "B" }, {
    sourceKind: "folder", destination: "B/A", hoverMs: 850, cancel: true,
    assertSourceOnlyCollapsed: true, expectedExpandedDuringDrag: ["C"],
    preserveExpanded: ["C"],
  });
  await scenario("folder: leaving a temporary expansion of virtual Lyra closes its direct notes", {
    folders: ["A", "C"], files: ["Root.md", "A/Source.md", "C/Open.md"], expanded: { "root:lyra": false, C: true },
  }, "A", { kind: "folder", path: "" }, {
    sourceKind: "folder", hoverMs: 850, cancel: true, rootExpanded: false,
    assertSourceOnlyCollapsed: true, expectedExpandedDuringDrag: ["C"],
  });
  await scenario("folder: auto-scroll reveals a destination", {
    folders: ["A", ...Array.from({ length: 16 }, (_, i) => `B${String(i).padStart(2, "0")}`)],
    files: ["A/one.md"],
  }, "A", { kind: "folder", path: "B14" }, {
    sourceKind: "folder", folderMove: true, destination: "B14/A", folderAutoScroll: true,
  });
  const guardedFolder = { folders: ["Lyra", "Lyra/Sub", "Relatos"], files: ["Lyra/Sub/note.md"], folderOrder: { $top: ["", "Lyra", "Relatos"] } };
  for (const [name, target] of [["itself", "Lyra"], ["a descendant", "Lyra/Sub"]]) {
    await scenario(`folder: rejects drop into ${name}`, guardedFolder, "Lyra", { kind: "folder", path: target }, {
      sourceKind: "folder", invalid: true,
    });
  }
  await scenario("folder: Escape rolls back the preview", guardedFolder, "Lyra", { kind: "folder", path: "Relatos" }, {
    sourceKind: "folder", cancel: true, destination: "Relatos/Lyra",
  });
  await scenario("folder: failed physical move rolls back the subtree", guardedFolder, "Lyra", { kind: "folder", path: "Relatos" }, {
    sourceKind: "folder", fail: true, destination: "Relatos/Lyra",
  });
  await scenario("folder to Lyra root", { folders: ["A"], files: ["A/Archivo.md", "RootExisting.md"] },
    "A/Archivo.md", { kind: "file", path: "RootExisting.md" }, { destination: "Archivo.md", visual: true, verifySlot: true });
  await scenario("Lyra root to folder", { folders: ["A"], files: ["Archivo.md", "A/Existing.md"] },
    "Archivo.md", { kind: "file", path: "A/Existing.md" }, { destination: "A/Archivo.md", visual: true, verifySlot: true });
  await scenario("manual file reorder in relocated virtual Lyra", {
    folders: ["A", "B"], files: ["A/Note.md", "Alpha.md", "Zeta.md"], folderOrder: { $top: ["A", "", "B"] },
  }, "Zeta.md", { kind: "file", path: "Alpha.md" }, { destination: "Zeta.md", reorder: true });
  await scenario("manual reorder within a folder", { folders: ["A"], files: ["A/Alpha.md", "A/Zeta.md"] },
    "A/Zeta.md", { kind: "file", path: "A/Alpha.md" }, { destination: "A/Zeta.md", reorder: true, visual: true });
  await scenario("manual reorder ignores obsolete order binding", {
    folders: ["A"], files: ["A/Alpha.md", "A/Zeta.md"],
    fileOrder: { A: ["A/Stale.md", "A/Alpha.md", "A/Zeta.md"] }, trackIdentity: true,
  }, "A/Zeta.md", { kind: "file", path: "A/Alpha.md" },
  { destination: "A/Zeta.md", reorder: true, expectNoMissingBinding: "A/Stale.md" });
  await scenario("automatic order switches to Manual without reordering", {
    folders: ["A"], files: ["A/Alpha.md", "A/Zeta.md"],
    sortOption: "mtime", fileOrder: { A: ["A/Zeta.md", "A/Alpha.md"] },
  }, "A/Zeta.md", { kind: "file", path: "A/Alpha.md" },
  { destination: "A/Zeta.md", reorder: true, expectManualOnDrag: true });
  await scenario("automatic drag cancelled keeps Manual selected", {
    folders: ["A", "B", "B/C"], files: ["A/Archivo.md", "B/C/Existing.md"], sortOption: "az",
  }, "A/Archivo.md", { kind: "file", path: "B/C/Existing.md" },
  { destination: "B/C/Archivo.md", cancel: true, expectManualOnDrag: true });

  // Regresión: la posición elegida debe ser definitiva incluso cuando el archivo
  // arrastrado no tiene un vínculo de identidad (el caso habitual). El filtro de
  // orden no debe descartar archivos sin vínculo, o el estado final de React
  // divergiría del orden optimista de dnd-kit.
  await scenario("identity-tracked second position of 3 keeps its slot", {
    folders: ["A", "B"], files: ["A/Archivo.md", "B/one.md", "B/two.md", "B/three.md"], trackIdentity: true,
  }, "A/Archivo.md", { kind: "file", path: "B/two.md" },
  { destination: "B/Archivo.md", expectAfter: "B/one.md", probeFile: "B/two.md", visual: true, verifySlot: 1, restart: true });

  await scenario("identity-tracked beginning of 3", {
    folders: ["A", "B"], files: ["A/Archivo.md", "B/one.md", "B/two.md", "B/three.md"], trackIdentity: true,
  }, "A/Archivo.md", { kind: "file", path: "B/one.md" },
  { destination: "B/Archivo.md", expectBefore: "B/one.md", visual: true, verifySlot: 0 });

  await scenario("identity-tracked end of 3", {
    folders: ["A", "B"], files: ["A/Archivo.md", "B/one.md", "B/two.md", "B/three.md"], trackIdentity: true,
  }, "A/Archivo.md", { kind: "file", path: "B/three.md" },
  { destination: "B/Archivo.md", visual: true, verifySlot: 3, targetOffsetY: 14 });

  await scenario("listing refresh keeps the visible drop slot", {
    folders: ["A", "B"], files: ["A/Archivo.md", "B/one.md", "B/two.md", "B/three.md"],
  }, "A/Archivo.md", { kind: "file", path: "B/two.md" }, {
    destination: "B/Archivo.md", removeBeforeRelease: "B/one.md", verifySlot: 0, restart: true,
  });

  await scenario("quick release keeps the visible slot during sorting", {
    folders: ["A", "B"], files: ["A/Archivo.md", "B/one.md", "B/two.md", "B/three.md"],
  }, "A/Archivo.md", { kind: "file", path: "B/two.md" }, {
    destination: "B/Archivo.md", hoverMs: 35, verifySlot: 1,
  });

  await scenario("identity-tracked consecutive moves keep their slot", {
    folders: ["A", "B", "B/C"], files: ["A/Archivo.md", "A/one.md", "A/two.md", "B/C/one.md", "B/C/two.md", "B/C/three.md"], trackIdentity: true,
  }, "A/Archivo.md", { kind: "file", path: "B/C/two.md" },
  { destination: "B/C/Archivo.md", expectAfter: "B/C/one.md", consecutive: { file: "A/two.md" }, visual: true });

  await scenario("manual reorder first to last in same folder",
    { folders: ["B", "C"], files: ["B/Archivo1.md", "B/Archivo2.md", "B/Archivo3.md", "C/Other.md"] },
    "B/Archivo1.md", { kind: "file", path: "B/Archivo3.md" },
    { destination: "B/Archivo1.md", reorder: true, targetOffsetY: 16, expectAfter: "B/Archivo3.md", restart: true });

  // Regresión del parpadeo: mientras la escritura definitiva del orden está en
  // curso, la proyección optimista debe seguir vigente. Si se retira antes, la
  // fila del archivo cambia de identidad y puede reaparecer en la carpeta de
  // origen, desplazando las filas de carpeta durante el drop.
  await scenario("delayed persistence keeps the moved row stable until definitive order",
    { folders: ["A", "B"], files: ["A/Archivo1.md", "A/Archivo2.md", "B/Archivo3.md", "B/Archivo4.md"] },
    "A/Archivo1.md", { kind: "folder", path: "B" },
    { destination: "B/Archivo1.md", visual: true, probeFolder: "B", delaySave: 500, centerHover: true, expectBefore: "B/Archivo3.md" });

  // Nuevas pruebas WebKitGTK de carpetas: estabilidad de expansión, transiciones y profundidad.
  await scenario("folder: staying over auto-expanded folder causes zero repetitive flicker", {
    folders: ["A", "B", "B/Sub", "C"], files: ["A/a.md", "B/Sub/b.md", "C/c.md"],
    expanded: { A: true, B: false, C: true },
  }, "A", { kind: "folder", path: "B" }, {
    sourceKind: "folder", folderMove: true, destination: "B/A",
    centerHover: true, hoverMs: 850, stableExpansionCheck: true,
    folderVisual: true, preserveExpanded: ["C"], restart: true,
  });

  await scenario("folder: repeatedly entering and leaving different folders keeps expansion coherent", {
    folders: ["A", "B", "B/Sub", "C", "C/Sub", "D", "D/Sub"],
    files: ["A/a.md", "B/Sub/b.md", "C/Sub/c.md", "D/Sub/d.md"],
    expanded: { A: true, B: false, C: false, D: true },
  }, "A", { kind: "folder", path: "B" }, {
    sourceKind: "folder", folderMove: true, destination: "B/A",
    hoverMs: 850, centerHover: true,
    repeatedHoverCycle: [
      { path: "C", waitMs: 120, expect: { B: false, C: false, D: true } },
      { path: "B", waitMs: 850, expect: { B: true, C: false, D: true } },
      { path: "D", waitMs: 120, expect: { B: false, C: false, D: true } },
      { path: "B", waitMs: 850, expect: { B: true, C: false, D: true } },
    ],
    folderVisual: true, preserveExpanded: ["D"], restart: true,
  });

  await scenario("folder: moving across different depths (0 -> 2) animates smoothly and persists", {
    folders: ["A", "A/Inner", "B", "B/C", "B/C/Leaf"],
    files: ["A/Inner/a.md", "B/C/Leaf/leaf.md"],
    expanded: { A: true, "A/Inner": true, B: true, "B/C": true },
  }, "A", { kind: "folder", path: "B/C" }, {
    sourceKind: "folder", folderMove: true, destination: "B/C/A",
    folderVisual: true, preserveExpanded: ["B", "B/C"], restart: true,
  });

  await scenario("folder: moving nested folder back to depth 0 animates smoothly and persists", {
    folders: ["A", "B", "B/C", "B/C/Deep"],
    files: ["B/C/Deep/note.md"],
    expanded: { A: true, B: true, "B/C": true, "B/C/Deep": true },
  }, "B/C", { kind: "folder", path: "" }, {
    sourceKind: "folder", folderMove: true, destination: "C",
    folderVisual: true, preserveExpanded: ["A", "B"], restart: true,
  });

  await scenario("folder: consecutive folder moves persist cleanly", {
    folders: ["A", "B", "C"],
    files: ["A/a.md", "B/b.md", "C/c.md"],
    expanded: { A: true, B: true, C: true },
  }, "A", { kind: "folder", path: "B" }, {
    sourceKind: "folder", folderMove: true, destination: "B/A",
    folderVisual: true, preserveExpanded: ["B", "C"],
    consecutive: { folder: "C", destination: "C/A" },
  });
} finally {
  for (const child of children) child.kill("SIGTERM");
}
