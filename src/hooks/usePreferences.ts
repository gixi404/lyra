import useStorage from "./useStorage.ts";
import { getCompatibleStorageKeys, normalizeStoredFileNames } from "../utils/helpers.ts";
import { TEXT_ALIGNS, TEXT_SIZES, THEMES } from "../utils/consts.ts";
import { type AppLanguage, configStore, normalizeAppLanguage, type SpellcheckMode } from "../store/configStore.ts";
import { DEFAULT_SCROLL_SPEED, normalizeScrollSpeed } from "../utils/scrollSpeed.ts";

function usePreferences(): Preferences {
  configStore(state => state.prefTick);
  const { getItem } = useStorage();
  const readBoolean = (key: string, fallback: string): boolean => {
    try {
      const val = getItem(key, fallback);
      if (val === "true" || val === "1") return true;
      if (val === "false" || val === "0") return false;
      return JSON.parse(val) as boolean;
    } catch {
      return fallback === "true";
    }
  };

  function myLastModified(): boolean {
    return readBoolean("last-modified", "true");
  }

  function myFontLabel(): string {
    const map: Record<string, string> = {
      "font-duo": "iA Writer Duo",
      "font-inter": "Inter",
      "font-fira": "Fira Code",
      "font-jetbrains": "JetBrains Mono",
      "font-roboto": "Roboto",
      "font-lora": "Lora",
      "font-merriweather": "Merriweather",
      "font-opensans": "Open Sans",
      "font-poppins": "Poppins",
      "font-montserrat": "Montserrat",
      "font-sourcecode": "Source Code Pro",
      "font-spacemono": "Space Mono",
      "font-playfair": "Playfair Display",
      "font-nunito": "Nunito",
      "font-cinzel": "Cinzel",
    };
    return map[myFontValue()] || "iA Writer Duo";
  }

  function myFontValue(): string {
    return getItem("font", "font-duo");
  }

  function myAlign(): string {
    return getItem("align-text", TEXT_ALIGNS.start);
  }

  function myWordCount(): boolean {
    return readBoolean("word-count", "true");
  }

  function mySpacing(): number {
    return Number(getItem("spacing", "0"));
  }

  function myFontSize(): string {
    return getItem("font-size", TEXT_SIZES.lg);
  }

  function myTheme(): string {
    const savedTheme = getItem("theme", THEMES.auto);
    return savedTheme;
  }

  function myParagraphFocus(): boolean {
    return readBoolean("paragraph-focus", "true");
  }

  function myShowFileExtension(): boolean {
    return readBoolean("show-file-extension", "false");
  }

  function myCaretParticles(): boolean {
    return readBoolean("caret-particles", "false");
  }

  function myPaper(files: string[] = []): string[] {
    const paper: string[] = JSON.parse(getItem("paper", "[]")) as string[];
    return files.length > 0 ? normalizeStoredFileNames(paper, files) : paper;
  }

  function myScroll(fileName: string): number {
    const scrollKeys: string[] = getCompatibleStorageKeys(fileName, "-scroll");
    const scrollValue: string | null = scrollKeys.reduce<string | null>((value, key) => {
      if (value !== null) return value;
      return window.localStorage.getItem(key);
    }, null);
    const scroll: number = Number(scrollValue ?? "0");
    return scroll;
  }

  function myScrollSpeed(): number {
    return normalizeScrollSpeed(getItem("scroll-speed", String(DEFAULT_SCROLL_SPEED)));
  }

  function mySpellcheckMode(): SpellcheckMode {
    const raw = getItem("spellcheck-mode", "es");
    if (raw === "off" || raw === "es" || raw === "en" || raw === "es+en") {
      return raw;
    }
    return "es";
  }

  function myLanguage(): AppLanguage {
    return normalizeAppLanguage(getItem("app-language", "es"));
  }

  return {
    myLastModified,
    myFontLabel,
    myFontValue,
    myAlign,
    myWordCount,
    mySpacing,
    myFontSize,
    myTheme,
    myParagraphFocus,
    myShowFileExtension,
    myCaretParticles,
    myPaper,
    myScroll,
    myScrollSpeed,
    mySpellcheckMode,
    myLanguage,
    scrollSpeed: 1,
  };
}

export default usePreferences;

interface Preferences {
  myLastModified: () => boolean;
  myFontLabel: () => string;
  myFontValue: () => string;
  myAlign: () => string;
  myWordCount: () => boolean;
  mySpacing: () => number;
  myFontSize: () => string;
  myTheme: () => string;
  myParagraphFocus: () => boolean;
  myShowFileExtension: () => boolean;
  myCaretParticles: () => boolean;
  myPaper: (files?: string[]) => string[];
  myScroll: (fileName: string) => number;
  myScrollSpeed: () => number;
  mySpellcheckMode: () => SpellcheckMode;
  myLanguage: () => AppLanguage;
  scrollSpeed: number;
}
