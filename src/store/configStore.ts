import { create } from "zustand";
import { fileStore } from "./fileStore.ts";

export type SpellcheckMode = "off" | "es" | "en" | "es+en";
export type AppLanguage = "es" | "en";

export function normalizeAppLanguage(raw: unknown): AppLanguage {
  return raw === "en" ? "en" : "es";
}

function getInitialLanguage(): AppLanguage {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return normalizeAppLanguage(window.localStorage.getItem("app-language"));
    }
  } catch {}
  return "es";
}

export function applyDocumentLanguage(lang: AppLanguage): void {
  try {
    if (typeof document !== "undefined" && document.documentElement) {
      document.documentElement.lang = lang;
    }
  } catch {}
}

export interface ConfigState {
  paperIsOpen: boolean;
  setPaperIsOpen: (isOpen?: boolean) => void;
  spellCheck: boolean;
  setSpellCheck: (newState: boolean) => void;
  spellcheckMode: SpellcheckMode;
  setSpellcheckMode: (mode: SpellcheckMode) => void;
  spellcheckTick: number;
  bumpSpellcheckTick: () => void;
  language: AppLanguage;
  setLanguage: (lang: AppLanguage) => void;
  showHeader: boolean;
  setShowHeader: (newState: boolean) => void;
  themeTick: number;
  toggleThemeTick: () => void;
  prefTick: number;
  bumpPrefTick: () => void;
}

export const configStore = create<ConfigState>(set => ({
  paperIsOpen: false,
  setPaperIsOpen: (isOpen?: boolean) => {
    fileStore.getState().flushPendingExits();
    set(state => ({ paperIsOpen: typeof isOpen === "boolean" ? isOpen : !state.paperIsOpen }));
  },
  spellCheck: false,
  setSpellCheck: (newState: boolean) => set(() => ({ spellCheck: newState })),
  spellcheckMode: "es",
  setSpellcheckMode: (mode: SpellcheckMode) => set(() => ({ spellcheckMode: mode })),
  spellcheckTick: 0,
  bumpSpellcheckTick: () =>
    set(state => ({ spellcheckTick: state.spellcheckTick + 1 })),
  language: getInitialLanguage(),
  setLanguage: (lang: AppLanguage) => {
    const next = normalizeAppLanguage(lang);
    applyDocumentLanguage(next);
    set(() => ({ language: next }));
  },
  showHeader: true,
  setShowHeader: (newState: boolean) => set(() => ({ showHeader: newState })),
  themeTick: 0,
  toggleThemeTick: () =>
    set(state => ({ themeTick: state.themeTick + 1 })),
  prefTick: 0,
  bumpPrefTick: () =>
    set(state => ({ prefTick: state.prefTick + 1 })),
}));
