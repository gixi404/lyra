import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { computeMenuPosition, anchorHasMoved, isSameMenuPosition, MENU_OFFSET, MENU_PADDING } from "../src/utils/menuPosition.ts";
import {
  menuBackgroundColor,
  menuItemClass,
  menuPanelClass,
  menuSeparatorClass,
  menuTriggerClass,
} from "../src/utils/menuStyles.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative: string): string => readFileSync(join(root, relative), "utf8");

const anchor = { top: 100, left: 500, right: 520, bottom: 120, width: 20, height: 20 };
const viewport = { width: 1000, height: 800 };
const menu = { width: 176, height: 200 };

// ---------------------------------------------------------------------------
// Posicionamiento del menú flotante
// ---------------------------------------------------------------------------

test("menu position: the panel is placed under the anchor when there is room", () => {
  const result = computeMenuPosition({ anchor, menu, viewport });
  assert.equal(result.placement, "bottom");
  assert.equal(result.top, anchor.bottom + MENU_OFFSET);
  assert.equal(result.left, anchor.right - menu.width);
  assert.equal(result.shifted, false);
});

test("menu position: the panel flips above the anchor near the bottom edge", () => {
  const low = { top: 700, left: 500, right: 520, bottom: 720, width: 20, height: 20 };
  const result = computeMenuPosition({ anchor: low, menu, viewport });
  assert.equal(result.placement, "top");
  assert.equal(result.top, low.top - MENU_OFFSET - menu.height);
});

test("menu position: the opening side has the most space even when both sides fit", () => {
  const belowCenter = { ...anchor, top: 410, bottom: 430 };
  const result = computeMenuPosition({ anchor: belowCenter, menu, viewport });
  assert.equal(result.placement, "top");
  assert.equal(result.top, belowCenter.top - MENU_OFFSET - menu.height);
});

test("menu position: the panel shifts left when there is no room on the right", () => {
  const right = { top: 100, left: 980, right: 1000, bottom: 120, width: 20, height: 20 };
  const result = computeMenuPosition({ anchor: right, menu, viewport });
  assert.equal(result.shifted, true);
  assert.equal(result.left, viewport.width - menu.width - MENU_PADDING);
  assert.ok(result.left + menu.width <= viewport.width - MENU_PADDING);
});

test("menu position: the panel never leaves the viewport on the left edge", () => {
  const left = { top: 100, left: 0, right: 20, bottom: 120, width: 20, height: 20 };
  const result = computeMenuPosition({ anchor: left, menu, viewport, align: "start" });
  assert.equal(result.left, MENU_PADDING);
});

test("menu position: the panel is clamped inside a short viewport", () => {
  const short = { width: 1000, height: 260 };
  const result = computeMenuPosition({ anchor, menu, viewport: short });
  assert.ok(result.top >= MENU_PADDING, "the panel must not overflow the top");
  assert.ok(
    result.top + menu.height <= short.height - MENU_PADDING,
    "the panel must not overflow the bottom"
  );
});

test("menu position: a tall panel stays on its side of the anchor in a short window", () => {
  const centered = { ...anchor, top: 250, bottom: 274 };
  const result = computeMenuPosition({
    anchor: centered, menu: { ...menu, height: 280 }, viewport: { ...viewport, height: 450 }, fitToSide: true,
  });
  assert.equal(result.placement, "top");
  assert.equal(result.top, MENU_PADDING);
  assert.equal(result.top + result.maxHeight, centered.top - MENU_OFFSET);
});

test("menu position: the preferred placement is kept while the panel fits", () => {
  const roomAbove = { top: 600, left: 500, right: 520, bottom: 620, width: 20, height: 20 };
  const kept = computeMenuPosition({ anchor: roomAbove, menu, viewport, preferredPlacement: "top" });
  assert.equal(kept.placement, "top");

  const noRoomBelow = { top: 700, left: 500, right: 520, bottom: 720, width: 20, height: 20 };
  const flipped = computeMenuPosition({ anchor: noRoomBelow, menu, viewport, preferredPlacement: "bottom" });
  assert.equal(flipped.placement, "top", "the panel must flip when the preferred side does not fit");
});

test("menu follow: the anchor is only considered moved when it really changes", () => {
  const snapshot = { top: 100, bottom: 124, left: 500, right: 520 };
  assert.equal(anchorHasMoved(null, snapshot), true, "the first measurement counts as movement");
  assert.equal(anchorHasMoved(snapshot, { ...snapshot }), false);
  assert.equal(anchorHasMoved(snapshot, { ...snapshot, top: 90 }), true);
  assert.equal(anchorHasMoved(snapshot, { ...snapshot, left: 480 }), true);
});

test("menu follow: an unchanged position does not trigger a new render", () => {
  assert.equal(isSameMenuPosition(null, { top: 10, left: 20 }), false);
  assert.equal(isSameMenuPosition({ top: 10, left: 20 }, { top: 10, left: 20 }), true);
  assert.equal(isSameMenuPosition({ top: 10, left: 20 }, { top: 10, left: 21 }), false);
});

// ---------------------------------------------------------------------------
// Estilos compartidos
// ---------------------------------------------------------------------------

test("menu styles: files and folders share a single panel, item and separator style", () => {
  const dayPanel = menuPanelClass(true);
  const nightPanel = menuPanelClass(false);
  assert.ok(dayPanel.includes("w-44"));
  assert.ok(dayPanel.includes("rounded-xl"));
  assert.ok(dayPanel.includes("border-neutral-200"));
  assert.ok(nightPanel.includes("border-zinc-700"));
  assert.ok(dayPanel.includes("shadow-xl"));
  assert.ok(nightPanel.includes("shadow-2xl"));

  assert.ok(menuSeparatorClass(true).includes("border-neutral-100"));
  assert.ok(menuSeparatorClass(false).includes("border-zinc-800/80"));

  assert.equal(menuBackgroundColor(true), "#ffffff");
  assert.equal(menuBackgroundColor(false), "#18181b");
});

test("menu styles: the archive action keeps the red hover in both themes", () => {
  assert.ok(menuItemClass(true, "danger").includes("hover:bg-danger-subtle"));
  assert.ok(menuItemClass(true, "danger").includes("hover:text-danger-text"));
  assert.ok(menuItemClass(false, "danger").includes("hover:bg-rose-500/20"));
  assert.ok(menuItemClass(false, "danger").includes("hover:text-rose-400"));
});

test("menu styles: the file trigger is hidden until hover or focus", () => {
  const hidden = menuTriggerClass(false, { reveal: "hover" });
  assert.ok(hidden.includes("opacity-0"));
  assert.ok(hidden.includes("group-hover:opacity-100"));
  assert.ok(hidden.includes("group-focus-within:opacity-100"));
  assert.ok(hidden.includes("focus-visible:opacity-100"));
  assert.ok(!hidden.includes("display:none"), "hiding must not change the layout");
  assert.ok(!hidden.includes("hidden"), "hiding must not change the layout");

  const visible = menuTriggerClass(false, { reveal: "hover", open: true });
  assert.ok(visible.includes("opacity-100"));
  assert.ok(!visible.includes("opacity-0"), "the trigger stays visible while the menu is open");
});

test("menu styles: the folder trigger is always visible", () => {
  const always = menuTriggerClass(false, { reveal: "always" });
  assert.ok(!always.includes("opacity-0"));
  assert.ok(!always.includes("group-hover:opacity-100"));
  assert.ok(always.includes("rounded-md"), "the folder trigger keeps the shared trigger style");
});

// ---------------------------------------------------------------------------
// Estructura de los componentes
// ---------------------------------------------------------------------------

const menuSources = [
  "src/components/MenuFile.tsx",
  "src/components/MenuPaperFile.tsx",
  "src/components/FolderMenu.tsx",
];

test("context menu: files, archived files and folders render the same shared menu", () => {
  for (const source of menuSources) {
    const code = read(source);
    assert.ok(code.includes("ContextMenu"), `${source} must use the shared ContextMenu`);
    assert.ok(code.includes("MenuItem"), `${source} must use the shared MenuItem`);
    assert.ok(code.includes("MenuSeparator"), `${source} must use the shared MenuSeparator`);
    assert.ok(
      !code.includes("absolute right-0 w-44"),
      `${source} must not render the menu inline (it was clipped by the folder overflow)`
    );
    assert.ok(
      !/className=\{twMerge\(\s*"absolute/.test(code),
      `${source} must not position the menu absolutely inside the row`
    );
  }
});

test("context menu: the shared panel is portaled to the body with fixed positioning", () => {
  const code = read("src/components/ContextMenu.tsx");
  assert.ok(code.includes("createPortal"), "the panel must be rendered through a portal");
  assert.ok(code.includes("document.body"), "the portal target must be the document body");
  assert.ok(code.includes('"fixed'), "the panel must use fixed positioning");
  assert.ok(code.includes("z-[9990]"), "the panel must paint above the explorer list");
  assert.ok(code.includes("useTransition"), "the shared menu must keep the original animation");
  assert.ok(code.includes("duration: 150"), "the shared menu must keep the original timing");
});

test("context menu: the follow loop stops on its own and is cancelled on close", () => {
  const code = read("src/components/ContextMenu.tsx");
  assert.ok(code.includes("cancelAnimationFrame"), "the pending frame must be cancelled");
  assert.ok(code.includes("stopFollow"), "the follow loop must be stopped explicitly");
  assert.ok(code.includes("IDLE_FRAMES"), "the loop must stop when the anchor stays still");
  assert.ok(code.includes("stableFramesRef"), "the loop must track the stability of the anchor");
  assert.ok(code.includes("isSameMenuPosition"), "an unchanged position must not re-render");
  assert.ok(code.includes("ResizeObserver"), "layout changes must restart the measurement");
});

test("context menu: the file trigger is revealed on hover and the folder trigger stays visible", () => {
  assert.ok(read("src/components/MenuFile.tsx").includes('reveal="hover"'));
  assert.ok(read("src/components/MenuPaperFile.tsx").includes('reveal="hover"'));
  assert.ok(!read("src/components/FolderMenu.tsx").includes('reveal="hover"'));
});

test("context menu: Información is the first action in active file and folder menus", () => {
  const file = read("src/components/MenuFile.tsx");
  const fileItems = [...file.matchAll(/<MenuItem\b[\s\S]*?\/>/g)].map(match => match[0]);
  assert.equal(fileItems.length, 5, "the file menu must keep its five actions");
  assert.ok(/icon=\{Info\}[\s\S]*?label=\{t\("common\.info"\)\}/.test(fileItems[0]),
    "Información must be the first action (got " + fileItems[0] + ")");
  assert.ok(fileItems[0].includes("setIsInfoOpen(true)"), "the information action must keep its behavior");
  assert.equal(fileItems.filter(item => item.includes('label={t("common.info")}')).length, 1,
    "the file menu must show Información once");
  assert.ok(fileItems[1].includes('label={t("common.rename")}'));
  assert.ok(fileItems[2].includes('label={t("common.moveTo")}'));
  assert.ok(fileItems[3].includes('label={t("explorer.export")}'));
  assert.ok(fileItems[4].includes('label={t("common.archive")}'));

  const fileMenu = file.slice(file.indexOf("<ContextMenu"), file.indexOf("</ContextMenu>"));
  const betweenInfoAndEdit = fileMenu.slice(
    fileMenu.indexOf('label={t("common.info")}'),
    fileMenu.indexOf('label={t("common.rename")}')
  );
  assert.equal((betweenInfoAndEdit.match(/<MenuSeparator \/>/g) ?? []).length, 1,
    "exactly one separator between Información and the next action");
  assert.ok(!/\s*<MenuSeparator \/>\s*<\/ContextMenu>/.test(fileMenu),
    "the menu must not end with a dangling separator");

  const folderSource = read("src/components/FolderMenu.tsx");
  const infoIndex = folderSource.indexOf('<MenuItem icon={Info} label={t("common.info")}');
  assert.ok(infoIndex > folderSource.indexOf("<ContextMenu"), "Información must be inside the folder menu");
  assert.ok(infoIndex < folderSource.indexOf('label={t("common.rename")}'), "Información must precede the other folder actions");
  assert.equal((folderSource.match(/label=\{t\("common\.info"\)\}/g) ?? []).length, 1,
    "the folder menu must show Información once");
  assert.ok(folderSource.includes("onSelect={() => void showInfo()}"), "the folder action must keep its behavior");
  assert.ok(/<MenuItem icon=\{Info\} label=\{t\("common\.info"\)\}[\s\S]{0,200}\{hasActionsAfterInfo && <MenuSeparator \/>\}/.test(folderSource),
    "the separator after Información is only rendered when further actions exist");
  assert.ok(folderSource.includes("const showInfoAction = !archived && !structural"),
    "archived and structural folders must not gain the information action");

  const archived = read("src/components/MenuPaperFile.tsx");
  const archivedItems = [...archived.matchAll(/<MenuItem\b[\s\S]*?\/>/g)].map(match => match[0]);
  const archivedLabels = archivedItems.map(item => /label=\{t\("common\.([^"]+)"\)\}/.exec(item)?.[1] ?? "");
  assert.deepEqual(
    archivedLabels,
    ["recover", "delete"],
    `archived note menu must only show Recuperar and Eliminar (got ${archivedLabels.join(", ")})`
  );
  assert.ok(!archived.includes('t("explorer.export")'), "archived note menu must not show Exportar");
  assert.ok(!archived.includes('t("common.info")'), "archived note menu must not show Información");

  const folder = read("src/components/FolderMenu.tsx");
  assert.ok(folder.includes('label={t("common.recover")}'), "archived folder menu must include Recuperar");
  assert.ok(folder.includes('label={t("common.delete")}'), "archived folder menu must include Eliminar");
  assert.ok(folder.includes('label={t("common.info")}'), "folder menu must keep Información available");
});

test("context menu: every action keeps its icon, including Mover a…", () => {
  const sources = [
    "src/components/MenuFile.tsx",
    "src/components/MenuPaperFile.tsx",
    "src/components/FolderMenu.tsx",
  ];
  for (const source of sources) {
    const code = read(source);
    const items = [...code.matchAll(/<MenuItem\b[\s\S]*?\/>/g)].map(match => match[0]);
    for (const item of items) {
      const label = /label=\{([^}]+)\}/.exec(item)?.[1] ?? "";
      assert.ok(item.includes("icon={"), `${source}: «${label}» must keep its icon`);
    }
  }
  // El icono de «Mover a…» es el mismo en archivos y carpetas.
  assert.ok(/icon=\{MoveIcon\}[\s\S]*?label=\{t\("common\.moveTo"\)\}/.test(read("src/components/MenuFile.tsx")));
  assert.ok(/icon=\{MoveIcon\}[\s\S]*?label=\{t\("common\.moveTo"\)\}/.test(read("src/components/FolderMenu.tsx")));
});

test("context menu: the archive action of files keeps the danger style", () => {
  const code = read("src/components/MenuFile.tsx");
  assert.ok(/label=\{t\("common\.archive"\)\}/.test(code));
  assert.ok(/tone="danger"/.test(code));
});

// ---------------------------------------------------------------------------
// Confirmación de archivado de carpetas
// ---------------------------------------------------------------------------

test("folder menu: archiving a folder requires the shared confirmation dialog", () => {
  const code = read("src/components/FolderMenu.tsx");
  assert.ok(code.includes("<Modal"), "folders must reuse the shared dialog");
  assert.ok(code.includes('mode === "archive"'), "the archive action must open a confirmation step");
  assert.ok(code.includes('variant="danger"'), "the confirmation must use the danger variant");
  assert.ok(code.includes('t("explorer.archiveFolderQuestion")'), "the confirmation must adapt the title to folders");
  assert.ok(code.includes('t("explorer.archiveFolderDescription")'), "the confirmation must mention subfolders and notes");
  assert.ok(code.includes('t("common.confirm")') && code.includes('t("common.cancel")'), "the same buttons as the files");

  const archiveItem = code.slice(code.indexOf('label={t("common.archive")}'));
  assert.ok(
    archiveItem.includes('setMode("archive")'),
    "the archive entry must open the confirmation instead of archiving immediately"
  );
  assert.ok(
    !/label=\{t\("common\.archive"\)\}[\s\S]{0,400}setArchived\(true\)/.test(code),
    "the archive entry must not archive without confirmation"
  );
});

test("folder menu: archiving is only performed from the confirmation handler", () => {
  const code = read("src/components/FolderMenu.tsx");
  const invokeIndex = code.indexOf('invoke<string[]>("set_folder_archived"');
  assert.ok(invokeIndex > 0, "the archive command must still be used");
  const handlerIndex = code.indexOf("async function setArchived");
  assert.ok(handlerIndex > 0 && handlerIndex < invokeIndex, "the command must live inside the confirmation handler");
  assert.ok(code.includes('onConfirm={() => void setArchived(true)}'), "the confirmation must trigger the archive");
});

// ---------------------------------------------------------------------------
// Popups compartidos
// ---------------------------------------------------------------------------

test("folder menu: rename, move and information reuse the popups of the files", () => {
  const code = read("src/components/FolderMenu.tsx");
  assert.ok(code.includes("MoveItemDialog"), "the move dialog must be shared");
  assert.ok(code.includes("InfoModal"), "the information window must be shared");
  assert.ok(code.includes('mode === "rename"'), "renaming must go through a dialog");
  assert.ok(code.includes("hasInput"), "the rename dialog must reuse the shared input dialog");
});

test("create popup: the visible Crear archivo title is gone", () => {
  const code = read("src/components/CreateNoteDialog.tsx");
  assert.ok(!code.includes("Crear archivo</h3>"), "the Crear archivo title must be removed");
  assert.ok(!/<h2[^>]*>Crear archivo<\/h2>/.test(code), "the Crear archivo title must be removed");
  assert.ok(code.includes('t("explorer.createNoteDialog.newFileNameLabel")'), "the name field must be preserved");
  assert.ok(code.includes('t("explorer.createNoteDialog.placeholder")'), "the name placeholder must be preserved");
  assert.ok(code.includes("FolderPicker"), "the destination folder picker must be preserved");
  assert.ok(code.includes('t("common.cancel")') && code.includes('t("common.create")'), "the buttons must be preserved");
});

// ---------------------------------------------------------------------------
// Popups disponibles en tema claro y oscuro
// ---------------------------------------------------------------------------

test("shared popups: the move, create and folder picker dialogs honour the theme", () => {
  const dialogs = [
    "src/components/MoveItemDialog.tsx",
    "src/components/CreateNoteDialog.tsx",
    "src/components/FolderPicker.tsx",
  ];
  for (const source of dialogs) {
    const code = read(source);
    assert.ok(code.includes("themes()"), `${source} must read the active theme`);
    assert.ok(code.includes("isDay"), `${source} must adapt its colours to the theme`);
    assert.ok(code.includes("bg-white"), `${source} must define a light theme surface`);
    assert.ok(code.includes("bg-zinc-"), `${source} must keep the dark theme surface`);
  }
});

test("shared popups: the move dialog is the same component for files and folders", () => {
  const code = read("src/components/MoveItemDialog.tsx");
  assert.ok(code.includes('kind: "file" | "folder"'), "the dialog must serve both element types");
  assert.ok(code.includes("moveLocalPath(kind") || code.includes("recoverArchivedPathTo(kind"), "the same operation flow must be used");
  assert.ok(
    code.includes('t("explorer.moveDialog.moveTitle"') && code.includes('t("explorer.moveDialog.recoverTitle"'),
    "the dialog must include the element name in its title"
  );
  assert.ok(code.includes('{recovery ? t("common.recover") : t("common.move")}'), "the dialog must keep a move/recover action label");
});

// ---------------------------------------------------------------------------
// Reglas de negocio intactas
// ---------------------------------------------------------------------------

test("folder menu: virtual Lyra can move in the explorer and stays protected from archival", () => {
  const code = read("src/components/FolderMenu.tsx");
  assert.ok(code.includes('const isRoot = path === ""'), "the virtual root must be detected");
  assert.ok(code.includes("const canRename = !archived && !structural"), "the virtual root must be renameable");
  assert.ok(code.includes("const canPersonalize = !archived && !structural"), "the virtual root must be customizable");
  assert.ok(code.includes("const canMove = !archived && !structural"), "the virtual folder must expose the move menu");
  assert.ok(code.includes("const canArchive = !isRoot && !archived && !structural"), "the virtual root must not be archivable");

  assert.ok(code.includes('label={t("common.rename")}'), "the rename entry must exist");
  assert.ok(code.includes('label={t("explorer.personalize")}'), "the personalize entry must exist");
  assert.ok(code.includes('label={t("common.moveTo")}'), "the move entry must exist for manageable folders");
  assert.ok(code.includes('label={t("common.archive")}'), "the archive entry must exist for manageable folders");
  assert.ok(code.includes('label={t("common.recover")}'), "the recover entry must exist for archived folders");
  assert.ok(code.includes('label={t("common.delete")}'), "the delete entry must exist for archived folders");

  // Root rename must be visible-only (no physical move)
  const renameFn = code.slice(code.indexOf("function handleRenameConfirm"), code.indexOf("async function setArchived"));
  assert.ok(renameFn.includes("if (isRoot)"), "root rename must be handled as a special case");
  const rootBranch = renameFn.slice(renameFn.indexOf("if (isRoot)"), renameFn.indexOf("const { physicalPath: target"));
  assert.ok(rootBranch.includes('commitVisibleName(path, "folder"'), "root rename must update the visible name");
  assert.ok(rootBranch.includes("return;"), "root rename must return without a physical move");
  assert.ok(!rootBranch.includes("moveLocalPath"), "root rename must not perform a physical move");

  const infoBlock = code.slice(code.indexOf('title={t("explorer.folderInfoTitle")}'), code.indexOf("</InfoModal>"));
  assert.ok(infoBlock.includes("isRoot"), "the info window must mark the root as special");
  assert.ok(infoBlock.includes("name={isRoot ? undefined : folderName}"), "the root info window must not show the folder name line");
  assert.ok(infoBlock.includes('t("explorer.rootFolderProtected"'), "the root info window must explain why it cannot be deleted");
});
