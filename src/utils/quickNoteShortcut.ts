export const DEFAULT_QUICK_NOTE_SHORTCUT = "Ctrl+Alt+N";
export const QUICK_NOTE_SHORTCUT_STORAGE_KEY = "lyra-quick-note-shortcut";

export interface ParsedShortcut {
  modifiers: {
    ctrl: boolean;
    alt: boolean;
    shift: boolean;
    super: boolean;
  };
  key: string;
}

const SPECIAL_KEY_ALIASES: Record<string, string> = {
  " ": "Space",
  space: "Space",
  spacebar: "Space",
  enter: "Enter",
  return: "Enter",
  tab: "Tab",
  backspace: "Backspace",
  delete: "Delete",
  del: "Delete",
  insert: "Insert",
  ins: "Insert",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  up: "Up",
  arrowup: "Up",
  down: "Down",
  arrowdown: "Down",
  left: "Left",
  arrowleft: "Left",
  right: "Right",
  arrowright: "Right",
};

const GNOME_SPECIAL_KEYS: Record<string, string> = {
  Space: "space",
  Enter: "Return",
  Tab: "Tab",
  Backspace: "BackSpace",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "Page_Up",
  PageDown: "Page_Down",
  Up: "Up",
  Down: "Down",
  Left: "Left",
  Right: "Right",
};

const XDG_SPECIAL_KEYS: Record<string, string> = {
  Space: "space",
  Enter: "Return",
  Tab: "Tab",
  Backspace: "BackSpace",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "Page_Up",
  PageDown: "Page_Down",
  Up: "Up",
  Down: "Down",
  Left: "Left",
  Right: "Right",
};

function normalizeMainKey(token: string): string | null {
  const trimmed = token.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();

  // Reject modifiers or Escape as the main key
  if (
    lower === "ctrl" ||
    lower === "control" ||
    lower === "alt" ||
    lower === "option" ||
    lower === "shift" ||
    lower === "super" ||
    lower === "meta" ||
    lower === "cmd" ||
    lower === "command" ||
    lower === "win" ||
    lower === "esc" ||
    lower === "escape"
  ) {
    return null;
  }

  if (lower in SPECIAL_KEY_ALIASES) {
    return SPECIAL_KEY_ALIASES[lower];
  }

  if (/^[a-z]$/i.test(trimmed)) {
    return trimmed.toUpperCase();
  }

  if (/^[0-9]$/.test(trimmed)) {
    return trimmed;
  }

  const fnMatch = /^f([1-9]|1[0-2])$/i.exec(trimmed);
  if (fnMatch) {
    return `F${fnMatch[1]}`;
  }

  return null;
}

/**
 * Parsea y valida una combinación de teclas. Exige al menos un modificador
 * (Ctrl, Alt, Shift o Super) y una tecla principal válida.
 */
export function parseShortcut(raw: string): ParsedShortcut | null {
  if (!raw || typeof raw !== "string") return null;
  const parts = raw
    .split("+")
    .map(part => part.trim())
    .filter(Boolean);
  if (parts.length < 2) return null;

  const modifiers = {
    ctrl: false,
    alt: false,
    shift: false,
    super: false,
  };
  let mainKey: string | null = null;

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === "ctrl" || lower === "control") {
      modifiers.ctrl = true;
    } else if (lower === "alt" || lower === "option") {
      modifiers.alt = true;
    } else if (lower === "shift") {
      modifiers.shift = true;
    } else if (
      lower === "super" ||
      lower === "meta" ||
      lower === "cmd" ||
      lower === "command" ||
      lower === "win"
    ) {
      modifiers.super = true;
    } else {
      if (mainKey !== null) return null;
      const normalized = normalizeMainKey(part);
      if (!normalized) return null;
      mainKey = normalized;
    }
  }

  const hasModifier = modifiers.ctrl || modifiers.alt || modifiers.shift || modifiers.super;
  if (!hasModifier || !mainKey) return null;

  return { modifiers, key: mainKey };
}

export function isValidShortcut(raw: string): boolean {
  return parseShortcut(raw) !== null;
}

export function formatShortcutCanonical(parsed: ParsedShortcut): string {
  const tokens: string[] = [];
  if (parsed.modifiers.ctrl) tokens.push("Ctrl");
  if (parsed.modifiers.alt) tokens.push("Alt");
  if (parsed.modifiers.shift) tokens.push("Shift");
  if (parsed.modifiers.super) tokens.push("Super");
  tokens.push(parsed.key);
  return tokens.join("+");
}

export function formatShortcutForDisplay(raw: string): string {
  const parsed = parseShortcut(raw);
  if (!parsed) return formatShortcutForDisplay(DEFAULT_QUICK_NOTE_SHORTCUT);
  const tokens: string[] = [];
  if (parsed.modifiers.ctrl) tokens.push("Ctrl");
  if (parsed.modifiers.alt) tokens.push("Alt");
  if (parsed.modifiers.shift) tokens.push("Shift");
  if (parsed.modifiers.super) tokens.push("Super");
  tokens.push(parsed.key);
  return tokens.join(" + ");
}

export function formatShortcutForGlobalShortcut(raw: string): string | null {
  const parsed = parseShortcut(raw);
  if (!parsed) return null;
  const tokens: string[] = [];
  if (parsed.modifiers.ctrl) tokens.push("Control");
  if (parsed.modifiers.alt) tokens.push("Alt");
  if (parsed.modifiers.shift) tokens.push("Shift");
  if (parsed.modifiers.super) tokens.push("Super");
  tokens.push(parsed.key);
  return tokens.join("+");
}

export function formatShortcutForXdgPortal(raw: string): string | null {
  const parsed = parseShortcut(raw);
  if (!parsed) return null;
  const tokens: string[] = [];
  if (parsed.modifiers.ctrl) tokens.push("CTRL");
  if (parsed.modifiers.alt) tokens.push("ALT");
  if (parsed.modifiers.shift) tokens.push("SHIFT");
  if (parsed.modifiers.super) tokens.push("LOGO");
  if (parsed.key in XDG_SPECIAL_KEYS) {
    tokens.push(XDG_SPECIAL_KEYS[parsed.key]);
  } else if (/^[A-Z]$/.test(parsed.key)) {
    tokens.push(parsed.key.toLowerCase());
  } else {
    tokens.push(parsed.key);
  }
  return tokens.join("+");
}

export function formatShortcutForGnome(raw: string): string | null {
  const parsed = parseShortcut(raw);
  if (!parsed) return null;
  let prefix = "";
  if (parsed.modifiers.ctrl) prefix += "<Control>";
  if (parsed.modifiers.alt) prefix += "<Alt>";
  if (parsed.modifiers.shift) prefix += "<Shift>";
  if (parsed.modifiers.super) prefix += "<Super>";

  let keyPart = parsed.key;
  if (parsed.key in GNOME_SPECIAL_KEYS) {
    keyPart = GNOME_SPECIAL_KEYS[parsed.key];
  } else if (/^[A-Z]$/.test(parsed.key)) {
    keyPart = parsed.key.toLowerCase();
  }
  return `${prefix}${keyPart}`;
}

export interface ShortcutKeyboardEventLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}

/**
 * Convierte un evento `keydown` en una combinación canónica válida o devuelve `null`
 * si solo se presionaron modificadores o falta un modificador.
 */
export function shortcutFromKeyboardEvent(e: ShortcutKeyboardEventLike): string | null {
  if (!e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
    return null;
  }

  let rawKey = e.key;
  if (rawKey === " " || e.code === "Space") {
    rawKey = "Space";
  } else if (e.code && /^Key([A-Z])$/.test(e.code)) {
    rawKey = e.code.slice(3);
  } else if (e.code && /^Digit([0-9])$/.test(e.code)) {
    rawKey = e.code.slice(5);
  }

  const normalizedKey = normalizeMainKey(rawKey);
  if (!normalizedKey) return null;

  return formatShortcutCanonical({
    modifiers: {
      ctrl: e.ctrlKey,
      alt: e.altKey,
      shift: e.shiftKey,
      super: e.metaKey,
    },
    key: normalizedKey,
  });
}

export function getStoredQuickNoteShortcut(): string {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const saved = window.localStorage.getItem(QUICK_NOTE_SHORTCUT_STORAGE_KEY);
      if (saved) {
        const parsed = parseShortcut(saved);
        if (parsed) return formatShortcutCanonical(parsed);
      }
    }
  } catch {
    // Fallback to default if storage is inaccessible.
  }
  return DEFAULT_QUICK_NOTE_SHORTCUT;
}

export function setStoredQuickNoteShortcut(shortcut: string): string {
  const parsed = parseShortcut(shortcut);
  const canonical = parsed ? formatShortcutCanonical(parsed) : DEFAULT_QUICK_NOTE_SHORTCUT;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(QUICK_NOTE_SHORTCUT_STORAGE_KEY, canonical);
    }
  } catch {
    // Non-fatal in restricted storage environments.
  }
  return canonical;
}

export function resetStoredQuickNoteShortcut(): string {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.removeItem(QUICK_NOTE_SHORTCUT_STORAGE_KEY);
    }
  } catch {
    // Non-fatal in restricted storage environments.
  }
  return DEFAULT_QUICK_NOTE_SHORTCUT;
}
