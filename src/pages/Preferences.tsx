import { animated, useSpring } from "@react-spring/web";
import InfoTooltip from "../components/InfoTooltip.tsx";
import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { documentDir, join } from "@tauri-apps/api/path";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  AlignLeft as AlignIcon,
  AppWindow,
  CaseSensitive as FontIcon,
  Cloud,
  Command,
  FileText,
  Folder as FolderIcon,
  Focus as FocusIcon,
  Languages,
  Mic,
  Mouse,
  Power,
  RefreshCw as RefreshCwIcon,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  SpellCheck,
  SunMoon,
} from "lucide-react";
import { twMerge } from "tailwind-merge";
import MainContainer from "../components/MainContainer.tsx";
import Modal from "../components/Modal.tsx";
import DefaultAppModal from "../components/DefaultAppModal.tsx";
import DriveBackupSection from "../components/DriveBackupSection.tsx";
import VoiceModelsSection from "../components/VoiceModelsSection.tsx";
import TextToSpeechSection from "../components/TextToSpeechSection.tsx";
import { DictionaryManager } from "../components/IgnoredWordsModal.tsx";
import CustomSelect from "../components/CustomSelect.tsx";
import usePreferences from "../hooks/usePreferences.ts";
import useScrollSpeed from "../hooks/useScrollSpeed.ts";
import useStorage from "../hooks/useStorage.ts";
import { PAGES, THEMES } from "../utils/consts.ts";
import { getActiveWorkspaceFolder } from "../store/workspaceStore.ts";
import { useTranslation } from "../i18n/index.ts";
import { navigation, themes } from "../utils/helpers.ts";
import {
  configureDefaultApp,
  getEffectiveOs,
  checkDefaultAppStatus,
  type DefaultAppAssociationStatus,
} from "../utils/defaultApp.ts";
import {
  isAutostartRestrictedInDev,
  readAutostartEnabled,
  setAutostartEnabled,
} from "../utils/autostart.ts";
import {
  DEFAULT_QUICK_NOTE_SHORTCUT,
  formatShortcutForDisplay,
  getStoredQuickNoteShortcut,
  resetStoredQuickNoteShortcut,
  setStoredQuickNoteShortcut,
  shortcutFromKeyboardEvent,
} from "../utils/quickNoteShortcut.ts";
import { useToastStore } from "../store/toastStore.ts";
import {
  checkAndApplyUpdate,
  getPendingRestartVersion,
  restartInstalledUpdate,
} from "../utils/updater.ts";
import type { Component } from "../utils/types.ts";
import packageJson from "../../package.json";
import { type AppLanguage, configStore, normalizeAppLanguage, type SpellcheckMode } from "../store/configStore.ts";
import {
  formatScrollSpeed,
  MIN_SCROLL_SPEED,
  MAX_SCROLL_SPEED,
  SCROLL_SPEED_STEP,
  normalizeScrollSpeed,
} from "../utils/scrollSpeed.ts";
import { logger } from "../utils/logger.ts";
import { compareVersions } from "../utils/updaterVersion.ts";

const CHANGELOG_VERSION = "2.1.3";

const fontsOptions: Options[] = [
  { value: "font-duo", label: "iA Writer Duo" },
  { value: "font-inter", label: "Inter" },
  { value: "font-fira", label: "Fira Code" },
  { value: "font-jetbrains", label: "JetBrains Mono" },
  { value: "font-roboto", label: "Roboto" },
  { value: "font-lora", label: "Lora" },
  { value: "font-merriweather", label: "Merriweather" },
  { value: "font-opensans", label: "Open Sans" },
  { value: "font-poppins", label: "Poppins" },
  { value: "font-montserrat", label: "Montserrat" },
  { value: "font-sourcecode", label: "Source Code Pro" },
  { value: "font-spacemono", label: "Space Mono" },
  { value: "font-playfair", label: "Playfair Display" },
  { value: "font-nunito", label: "Nunito" },
  { value: "font-cinzel", label: "Cinzel" },
] as const;

function parseChangelog(raw: string | null): string[] | null {
  if (!raw) return null;
  const parsed = raw
    .split("\n")
    .map(line => line.trim())
    .filter(line => line.startsWith("- ") || line.startsWith("* "))
    .map(line => line.replace(/^[-*]\s+/, ""));
  return parsed.length > 0 ? parsed : null;
}

function Preferences(): Component {
  const { t, language, setLanguage } = useTranslation(),
    { goTo } = navigation(),
    { isDay } = themes(),
    {
      myFontValue,
      myAlign,
      myParagraphFocus,
      myShowFileExtension,
      myCaretParticles,
      myScrollSpeed,
      mySpellcheckMode,
    } = usePreferences(),
    { getItem, setItem } = useStorage(),
    toggleThemeTick = configStore(state => state.toggleThemeTick),
    paragraphFocus = myParagraphFocus(),
    showFileExtension = myShowFileExtension(),
    caretParticles = myCaretParticles(),
    currentScrollSpeed = myScrollSpeed(),
    spellcheckMode = mySpellcheckMode(),
    savedTheme = getItem("theme", THEMES.auto),
    currentTheme =
      savedTheme === THEMES.Day || savedTheme === "Day"
        ? THEMES.Day
        : savedTheme === THEMES.clearNigth || savedTheme === "dark-nigth"
        ? THEMES.clearNigth
        : THEMES.auto,
    alignsOptions: Options[] = [
      { value: "start", label: t("preferences.alignmentOptions.start") },
      { value: "center", label: t("preferences.alignmentOptions.center") },
      { value: "end", label: t("preferences.alignmentOptions.end") },
    ],
    themesOptions: Options[] = [
      { value: THEMES.auto, label: t("preferences.themeOptions.auto") },
      { value: THEMES.clearNigth, label: t("preferences.themeOptions.dark") },
      { value: THEMES.Day, label: t("preferences.themeOptions.light") },
    ],
    spellcheckOptions: readonly { value: SpellcheckMode; label: string; selectedLabel?: string }[] = [
      { value: "off", label: t("preferences.spellcheckOptions.off") },
      { value: "es", label: t("preferences.spellcheckOptions.es") },
      { value: "en", label: t("preferences.spellcheckOptions.en") },
      { value: "es+en", label: t("preferences.spellcheckOptions.esEn"), selectedLabel: "ES + EN" },
    ],
    languageOptions: readonly { value: AppLanguage; label: string }[] = [
      { value: "es", label: t("languages.es") },
      { value: "en", label: t("languages.en") },
    ],
    shortcutsList = [
      {
        keys: "",
        label: t("preferences.shortcuts.quickNote"),
        tooltip: t("preferences.shortcuts.quickNoteTooltip"),
        isQuickNote: true,
      },
      { keys: "F11", label: t("preferences.shortcuts.fullscreen") },
      { keys: "Ctrl + Z", label: t("preferences.shortcuts.undo") },
      { keys: "Ctrl + Y", label: t("preferences.shortcuts.redo") },
      { keys: "Esc", label: t("preferences.shortcuts.escape") },
      { keys: "Ctrl + F", label: t("preferences.shortcuts.findReplace") },
      { keys: "Ctrl + +", label: t("preferences.shortcuts.increaseFont") },
      { keys: "Ctrl + -", label: t("preferences.shortcuts.decreaseFont") },
      { keys: `/  ${t("preferences.shortcuts.or")}  Ctrl + F`, label: t("preferences.shortcuts.searchList") },
      { keys: "Ctrl + Shift + F", label: t("preferences.shortcuts.globalSearch") },
      { keys: "Enter", label: t("preferences.shortcuts.openSingleMatch") },
      { keys: "Ctrl + M", label: t("preferences.shortcuts.voiceDictation") },
    ] as readonly { keys: string; label: string; tooltip?: string; isQuickNote?: boolean }[],
    // NOTA: Al agregar funcionalidades en esta lista o en notas de versión, NO usar formato
    // markdown (**negrita**, cursiva, enlaces, etc.). Cada elemento se muestra como texto plano directo.
    defaultChangelog = [
      t("preferences.defaultChangelog.item1"),
      t("preferences.defaultChangelog.item2"),
      t("preferences.defaultChangelog.item3"),
      t("preferences.defaultChangelog.item4"),
      t("preferences.defaultChangelog.item5"),
      t("preferences.defaultChangelog.item6"),
      t("preferences.defaultChangelog.item7"),
      t("preferences.defaultChangelog.item8"),
      t("preferences.defaultChangelog.item9"),
      t("preferences.defaultChangelog.item10"),
      t("preferences.defaultChangelog.item11"),
    ],
    [currentVersion, setCurrentVersion] = useState<string>(packageJson.version),
    [checkingUpdate, setCheckingUpdate] = useState<boolean>(false),
    [customReleaseNotes, setCustomReleaseNotes] = useState<{ version: string; items: readonly string[] } | null>(() => {
      try {
        const storedVersion = window.localStorage.getItem("lyra_release_version");
        const raw = window.localStorage.getItem("lyra_release_notes");
        const parsed = parseChangelog(raw);
        if (storedVersion && compareVersions(storedVersion, CHANGELOG_VERSION) > 0 && parsed) {
          return { version: storedVersion, items: parsed };
        }
      } catch {}
      return null;
    }),
    releaseNotes = customReleaseNotes ?? { version: CHANGELOG_VERSION, items: defaultChangelog },
    [showDefaultAppModal, setShowDefaultAppModal] = useState<boolean>(false),
    [currentOs, setCurrentOs] = useState<string>("linux"),
    [configuringDefaultApp, setConfiguringDefaultApp] = useState<boolean>(false),
    [associationStatus, setAssociationStatus] = useState<DefaultAppAssociationStatus | null>(null),
    [autostartEnabled, setAutostartEnabledState] = useState<boolean>(false),
    [autostartDevRestricted, setAutostartDevRestricted] = useState<boolean>(false),
    [togglingAutostart, setTogglingAutostart] = useState<boolean>(false),
    [showResetIntegrationModal, setShowResetIntegrationModal] = useState<boolean>(false),
    [resettingOsIntegration, setResettingOsIntegration] = useState<boolean>(false),
    [activeTab, setActiveTab] = useState<PreferencesTab>(() => {
      try {
        if (window.sessionStorage.getItem("preferences_initial_tab") === "dictation") {
          return "dictation";
        }
        if (window.sessionStorage.getItem("scroll_to_novedades") === "true") {
          return "novedades";
        }
      } catch {}
      return "general";
    });

  useScrollSpeed();

  useEffect(() => {
    let isMounted = true;
    const queryStatus = async () => {
      try {
        const res = await checkDefaultAppStatus();
        if (isMounted) {
          setAssociationStatus(res.status);
          setCurrentOs(res.os);
        }
      } catch {
        if (isMounted) {
          setAssociationStatus({ status: "unknown", reason: t("preferences.statusQueryError") });
        }
      }
    };

    void queryStatus();

    window.addEventListener("focus", queryStatus);
    return () => {
      isMounted = false;
      window.removeEventListener("focus", queryStatus);
    };
  }, [t]);

  useEffect(() => {
    const handleEscape = (e: KeyboardEvent): void => {
      if (e.key !== "Escape") return;
      const activeEl = document.activeElement;
      if (
        activeEl &&
        (activeEl.tagName === "INPUT" ||
          activeEl.tagName === "TEXTAREA" ||
          activeEl.tagName === "SELECT")
      ) {
        return;
      }
      if (document.querySelector("#modal-root > div, [role='dialog']")) return;
      goTo(PAGES.list);
    };
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [goTo]);

  useEffect(() => {
    void getVersion().then(setCurrentVersion).catch(() => {});
  }, []);

  const [quickNoteShortcut, setQuickNoteShortcutState] = useState<string>(() =>
    getStoredQuickNoteShortcut()
  );
  const [recordingQuickNoteShortcut, setRecordingQuickNoteShortcut] = useState<boolean>(false);
  const [quickNoteConflict, setQuickNoteConflict] = useState<boolean>(false);
  const [quickNoteShortcutStatus, setQuickNoteShortcutStatus] = useState<{
    ok?: boolean;
    registered: boolean;
    conflict?: boolean;
    mechanism: string;
    shortcut?: string;
    error?: string | null;
  } | null>(null);
  const [retryingQuickNoteShortcut, setRetryingQuickNoteShortcut] = useState<boolean>(false);

  useEffect(() => {
    const isTauri = typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
    if (!isTauri) return;
    let isMounted = true;
    void invoke<{
      ok?: boolean;
      registered: boolean;
      conflict?: boolean;
      mechanism: string;
      shortcut?: string;
      error?: string | null;
    }>("get_quick_note_shortcut_status")
      .then(status => {
        if (!isMounted) return;
        setQuickNoteShortcutStatus(status);
        if (status.shortcut) {
          setQuickNoteShortcutState(status.shortcut);
          setStoredQuickNoteShortcut(status.shortcut);
        }
      })
      .catch(() => undefined);
    return () => {
      isMounted = false;
    };
  }, []);

  useEffect(() => {
    document.documentElement.classList.add("in-preferences");
    return () => {
      document.documentElement.classList.remove("in-preferences");
    };
  }, []);

  const applyQuickNoteShortcut = async (nextCanonical: string) => {
    setQuickNoteConflict(false);
    const isTauri = typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
    if (!isTauri) {
      setQuickNoteShortcutState(nextCanonical);
      setStoredQuickNoteShortcut(nextCanonical);
      return;
    }
    try {
      const status = await invoke<{
        ok?: boolean;
        registered: boolean;
        conflict?: boolean;
        mechanism: string;
        shortcut?: string;
        error?: string | null;
      }>("set_quick_note_shortcut", { shortcut: nextCanonical });
      setQuickNoteShortcutStatus(status);
      if (status.conflict) {
        setQuickNoteConflict(true);
        if (status.shortcut) {
          setQuickNoteShortcutState(status.shortcut);
          setStoredQuickNoteShortcut(status.shortcut);
        }
      } else {
        setQuickNoteConflict(false);
        const applied = status.shortcut ?? nextCanonical;
        setQuickNoteShortcutState(applied);
        setStoredQuickNoteShortcut(applied);
      }
    } catch {
      // Keep current shortcut if IPC fails.
    }
  };

  useEffect(() => {
    if (!recordingQuickNoteShortcut) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setRecordingQuickNoteShortcut(false);
        return;
      }
      const next = shortcutFromKeyboardEvent(e);
      if (!next) return;
      setRecordingQuickNoteShortcut(false);
      void applyQuickNoteShortcut(next);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recordingQuickNoteShortcut]);

  const handleRetryQuickNoteShortcut = async () => {
    if (retryingQuickNoteShortcut) return;
    setRetryingQuickNoteShortcut(true);
    try {
      const status = await invoke<{
        ok?: boolean;
        registered: boolean;
        conflict?: boolean;
        mechanism: string;
        shortcut?: string;
        error?: string | null;
      }>("retry_quick_note_shortcut_registration");
      setQuickNoteShortcutStatus(status);
      setQuickNoteConflict(Boolean(status.conflict));
    } catch {
      // Keep current failed state if invoke fails.
    } finally {
      setRetryingQuickNoteShortcut(false);
    }
  };

  useEffect(() => {
    let isMounted = true;
    void (async () => {
      const restricted = await isAutostartRestrictedInDev();
      if (!isMounted) return;
      setAutostartDevRestricted(restricted);
      if (restricted) {
        setAutostartEnabledState(false);
        return;
      }
      const enabled = await readAutostartEnabled();
      if (isMounted) {
        setAutostartEnabledState(enabled);
      }
    })();
    return () => {
      isMounted = false;
    };
  }, []);

  useLayoutEffect(() => {
    let shouldOpenNovedades = false;
    let shouldOpenDictation = false;
    try {
      shouldOpenDictation = window.sessionStorage.getItem("preferences_initial_tab") === "dictation";
      window.sessionStorage.removeItem("preferences_initial_tab");
      shouldOpenNovedades = window.sessionStorage.getItem("scroll_to_novedades") === "true";
      window.sessionStorage.removeItem("scroll_to_novedades");
    } catch {}

    if (shouldOpenDictation) {
      setActiveTab("dictation");
    } else if (shouldOpenNovedades) {
      setActiveTab("novedades");
    }
    window.scrollTo({ top: 0, left: 0, behavior: "instant" });
    contentRef.current?.scrollTo({ top: 0, left: 0, behavior: "instant" });
  }, []);

  useEffect(() => {
    const handleOpenNovedades = () => {
      setActiveTab("novedades");
      window.scrollTo({ top: 0, left: 0, behavior: "instant" });
      contentRef.current?.scrollTo({ top: 0, left: 0, behavior: "instant" });
    };
    window.addEventListener("lyra:open-novedades", handleOpenNovedades);
    return () => window.removeEventListener("lyra:open-novedades", handleOpenNovedades);
  }, []);

  const pendingVersion = getPendingRestartVersion();

  async function handleOpenRelease(version: string): Promise<void> {
    const clean = version.trim().replace(/^v/i, "");
    try {
      await invoke("open_github_release", { version: clean });
    } catch (error) {
      if (typeof window !== "undefined" && !("__TAURI_INTERNALS__" in window)) {
        window.open(`https://github.com/gixi404/lyra/releases/tag/v${clean}`, "_blank", "noopener,noreferrer");
        return;
      }
      logger.error("No se pudo abrir el release en GitHub:", error);
      useToastStore.getState().addToast("error", t("preferences.githubOpenError"));
    }
  }

  async function handleCheckUpdate(): Promise<void> {
    const pending = getPendingRestartVersion();
    if (pending) {
      await restartInstalledUpdate();
      return;
    }

    if (checkingUpdate) return;
    setCheckingUpdate(true);
    try {
      await checkAndApplyUpdate(true);
      const raw = window.localStorage.getItem("lyra_release_notes");
      const parsed = parseChangelog(raw);
      const version = window.localStorage.getItem("lyra_release_version");
      if (parsed && version && compareVersions(version, CHANGELOG_VERSION) > 0) {
        setCustomReleaseNotes({ version, items: parsed });
      }
    } catch {
    } finally {
      setCheckingUpdate(false);
    }
  }

  function changeFont(value: string): void {
    setItem("font", value);
  }

  function changeAlign(val: string): void {
    setItem("align-text", val);
  }

  function toggleParagraphFocus(): void {
    setItem("paragraph-focus", JSON.stringify(!paragraphFocus));
  }

  function toggleShowFileExtension(): void {
    setItem("show-file-extension", JSON.stringify(!showFileExtension));
  }

  function toggleCaretParticles(): void {
    setItem("caret-particles", JSON.stringify(!caretParticles));
  }

  function changeSpellcheckMode(val: string): void {
    const mode: SpellcheckMode =
      val === "off" || val === "es" || val === "en" || val === "es+en" ? val : "es";
    setItem("spellcheck-mode", mode);
    configStore.getState().setSpellcheckMode(mode);
  }

  function changeTheme(val: string): void {
    setItem("theme", val);
    toggleThemeTick();
  }

  function changeLanguage(val: string): void {
    const next = normalizeAppLanguage(val);
    setItem("app-language", next);
    setLanguage(next);
  }

  function handleScrollSpeedChange(newSpeed: number): void {
    const normalized = normalizeScrollSpeed(newSpeed);
    setItem("scroll-speed", String(normalized));
    configStore.getState().bumpPrefTick();
  }

  async function openFolder(): Promise<void> {
    try {
      const docPath: string = await documentDir();
      const path: string = await join(docPath, getActiveWorkspaceFolder());
      await invoke("open_folder", { path });
    } catch (err) {
      logger.error(`catch 'openFolder' ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const isDefaultAppButtonDisabled =
    configuringDefaultApp || associationStatus?.status === "all_default";

  async function handleConfigureDefaultApp(): Promise<void> {
    if (isDefaultAppButtonDisabled) return;
    setConfiguringDefaultApp(true);
    try {
      const result = await configureDefaultApp();
      setCurrentOs(result.os);

      switch (result.outcome.type) {
        case "already_default":
          useToastStore.getState().addToast("info", t("preferences.defaultAppOutcomes.alreadyDefault"));
          break;
        case "configured_automatically":
          useToastStore.getState().addToast("success", t("preferences.defaultAppOutcomes.configuredAutomatically"));
          break;
        case "partially_configured":
          useToastStore.getState().addToast("info", t("preferences.defaultAppOutcomes.partiallyConfigured"));
          setShowDefaultAppModal(true);
          break;
        case "manual_settings_opened":
          useToastStore.getState().addToast("success", t("preferences.defaultAppOutcomes.manualSettingsOpened"));
          break;
        case "instructions_needed":
          setShowDefaultAppModal(true);
          break;
        case "error":
          useToastStore.getState().addToast("error", t("preferences.defaultAppOutcomes.error"));
          setShowDefaultAppModal(true);
          break;
      }

      // Volver a consultar el estado de las asociaciones en el SO
      try {
        const statusRes = await checkDefaultAppStatus();
        setAssociationStatus(statusRes.status);
      } catch {
        // En caso de fallo en la consulta no bloquear la interfaz
      }
    } catch {
      const fallbackOs = await getEffectiveOs();
      setCurrentOs(fallbackOs);
      setShowDefaultAppModal(true);
    } finally {
      setConfiguringDefaultApp(false);
    }
  }

  async function handleToggleAutostart(): Promise<void> {
    if (togglingAutostart || autostartDevRestricted) return;
    setTogglingAutostart(true);
    try {
      const result = await setAutostartEnabled(!autostartEnabled, undefined, {
        isDev: autostartDevRestricted,
      });
      setAutostartEnabledState(result.enabled);
      if (!result.ok) {
        useToastStore.getState().addToast("error", t("preferences.launchAtStartupError"));
      }
    } finally {
      setTogglingAutostart(false);
    }
  }

  async function handleConfirmResetOsIntegration(): Promise<void> {
    if (resettingOsIntegration) return;
    setResettingOsIntegration(true);
    setShowResetIntegrationModal(false);
    try {
      const report = await invoke<{ devRestricted?: boolean; warnings?: string[] }>("reset_os_integration_cmd");
      if (report.devRestricted) {
        useToastStore.getState().addToast("info", t("preferences.resetOsIntegrationDevRestricted"));
      } else {
        setAutostartEnabledState(false);
        useToastStore.getState().addToast("success", t("preferences.resetOsIntegrationSuccess"));
      }
      try {
        const statusRes = await checkDefaultAppStatus();
        setAssociationStatus(statusRes.status);
      } catch {
        // Non-fatal status refresh failure
      }
    } catch {
      useToastStore.getState().addToast("error", t("preferences.resetOsIntegrationError"));
    } finally {
      setResettingOsIntegration(false);
    }
  }

  const controlBaseClass =
    "w-[144px] sm:w-[160px] shrink-0 h-10 rounded-md border text-xs sm:text-sm font-medium shadow-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-accent";
  const controlSurfaceClass = isDay
    ? "bg-white text-gray-900 border-gray-300 enabled:hover:bg-gray-50"
    : "bg-[#1A1A1A] text-zinc-100 border-zinc-700 enabled:hover:bg-[#303030]";
  const selectSurfaceClass = isDay
    ? "bg-white text-gray-900 border-gray-300 hover:bg-gray-50"
    : "bg-[#1A1A1A] text-zinc-100 border-zinc-700 hover:bg-[#303030]";

  const navItems: readonly {
    id: PreferencesTab;
    label: string;
    icon: (props: { size?: number; className?: string }) => Component;
  }[] = [
    { id: "general", label: t("preferences.tabs.general"), icon: AppWindow },
    { id: "backup", label: "Respaldo", icon: Cloud },
    { id: "editor", label: t("preferences.tabs.editor"), icon: SlidersHorizontal },
    { id: "dictionary", label: t("preferences.tabs.dictionary"), icon: SpellCheck },
    { id: "dictation", label: t("preferences.tabs.voice"), icon: Mic },
    { id: "shortcuts", label: t("preferences.tabs.shortcuts"), icon: Command },
    { id: "novedades", label: t("preferences.tabs.changelog"), icon: Sparkles },
  ];

  const contentRef = useRef<HTMLDivElement>(null);
  const prevTabRef = useRef<PreferencesTab>(activeTab);
  const [tabStyles, tabApi] = useSpring(() => ({
    from: { opacity: 1 },
    to: { opacity: 1 },
    config: { duration: 200 },
  }));

  useEffect(() => {
    contentRef.current?.scrollTo({ top: 0, left: 0, behavior: "instant" });
    if (prevTabRef.current !== activeTab) {
      prevTabRef.current = activeTab;
      tabApi.start({
        from: { opacity: 0 },
        to: { opacity: 1 },
        config: { duration: 200 },
      });
    }
  }, [activeTab, tabApi]);

  return (
    <MainContainer>
      <div className="flex flex-col items-center justify-start w-full h-screen overflow-hidden pt-14 sm:pt-20 px-6">
        <div className="w-full max-w-[820px] flex-1 min-h-0 flex flex-row items-stretch gap-x-10 pt-2">
          {/* Sidebar de categorías */}
          <nav
            aria-label={t("preferences.categoriesAria")}
            className="w-[196px] shrink-0 flex flex-col gap-y-1 select-none"
          >
            {navItems.map(item => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  aria-current={isActive ? "page" : undefined}
                  className={twMerge(
                    "w-full px-3 py-2 rounded-lg flex items-center gap-x-2.5 text-sm text-left transition-colors cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-accent",
                    isActive
                      ? isDay
                        ? "bg-accent-subtle text-accent-text font-semibold"
                        : "bg-accent/15 text-accent font-semibold"
                      : isDay
                        ? "text-neutral-600 font-medium hover:text-neutral-900 hover:bg-neutral-100"
                        : "text-zinc-400 font-medium hover:text-zinc-100 hover:bg-zinc-800/70"
                  )}
                >
                  <Icon size={16} className="shrink-0" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          {/* Panel derecho de contenido */}
          <animated.div
            ref={contentRef}
            style={tabStyles}
            className="flex-1 min-w-0 max-w-[560px] h-full overflow-y-auto pb-12 pr-2 flex flex-col gap-y-5"
          >
            {activeTab === "editor" && (
              <>
                {/* Fuente */}
            <div className="flex justify-between items-center w-full gap-x-2">
              <div className="flex justify-center items-center gap-x-2 sm:gap-x-3">
                <FontIcon size={30} className="sm:w-[38px] sm:h-[38px]" />
                <p className={`text-sm sm:text-md font-medium ${isDay ? "text-neutral-900" : "text-zinc-100"}`}>{t("preferences.font")}</p>
              </div>
              <CustomSelect
                ariaLabel={t("preferences.font")}
                value={myFontValue()}
                options={fontsOptions}
                onChange={changeFont}
                isDay={isDay}
                className={twMerge(controlBaseClass, selectSurfaceClass)}
              />
            </div>

            {/* Enfoque en párrafo */}
            <div className="flex justify-between items-center w-full gap-x-2">
              <div className="flex justify-center items-center gap-x-2 sm:gap-x-3">
                <FocusIcon size={22} className="sm:w-[25px] sm:h-[25px]" />
                <p className={`text-sm sm:text-md font-medium ${isDay ? "text-neutral-900" : "text-zinc-100"}`}>{t("preferences.paragraphFocus")}</p>
                <InfoTooltip text={t("preferences.tooltips.paragraphFocus")} />
              </div>
              <div className="relative">
                <button
                  type="button"
                  onClick={toggleParagraphFocus}
                  className={twMerge(
                    "cursor-pointer px-3 flex items-center justify-center gap-x-2",
                    controlBaseClass,
                    paragraphFocus
                      ? isDay
                        ? "bg-accent-subtle text-accent-text border-accent/30 font-semibold"
                        : "bg-accent/15 text-accent border-accent/40 font-semibold"
                      : controlSurfaceClass
                  )}
                >
                  {paragraphFocus ? t("common.enabled") : t("common.disabled")}
                </button>
              </div>
            </div>

            {/* Extensión de archivo */}
            <div className="flex justify-between items-center w-full gap-x-2">
              <div className="flex justify-center items-center gap-x-2 sm:gap-x-3">
                <FileText size={22} className="sm:w-[25px] sm:h-[25px]" />
                <p className={`text-sm sm:text-md font-medium ${isDay ? "text-neutral-900" : "text-zinc-100"}`}>{t("preferences.fileExtension")}</p>
                <InfoTooltip text={t("preferences.tooltips.fileExtension")} />
              </div>
              <div className="relative">
                <button
                  type="button"
                  onClick={toggleShowFileExtension}
                  className={twMerge(
                    "cursor-pointer px-3 flex items-center justify-center gap-x-2",
                    controlBaseClass,
                    showFileExtension
                      ? isDay
                        ? "bg-accent-subtle text-accent-text border-accent/30 font-semibold"
                        : "bg-accent/15 text-accent border-accent/40 font-semibold"
                      : controlSurfaceClass
                  )}
                >
                  {showFileExtension ? t("common.visible") : t("common.hidden")}
                </button>
              </div>
            </div>

            {/* Partículas al escribir */}
            <div className="flex justify-between items-center w-full gap-x-2">
              <div className="flex justify-center items-center gap-x-2 sm:gap-x-3">
                <Sparkles size={22} className="sm:w-[25px] sm:h-[25px]" />
                <p className={`text-sm sm:text-md font-medium ${isDay ? "text-neutral-900" : "text-zinc-100"}`}>{t("preferences.caretParticles")}</p>
              </div>
              <div className="relative">
                <button
                  type="button"
                  onClick={toggleCaretParticles}
                  className={twMerge(
                    "cursor-pointer px-3 flex items-center justify-center gap-x-2",
                    controlBaseClass,
                    caretParticles
                      ? isDay
                        ? "bg-accent-subtle text-accent-text border-accent/30 font-semibold"
                        : "bg-accent/15 text-accent border-accent/40 font-semibold"
                      : controlSurfaceClass
                  )}
                >
                  {caretParticles ? t("common.enabled") : t("common.disabled")}
                </button>
              </div>
            </div>

            {/* Alineación */}
            <div className="flex justify-between items-center w-full gap-x-2">
              <div className="flex justify-center items-center gap-x-2 sm:gap-x-3">
                <AlignIcon size={22} className="sm:w-[25px] sm:h-[25px]" />
                <p className={`text-sm sm:text-md font-medium ${isDay ? "text-neutral-900" : "text-zinc-100"}`}>{t("preferences.alignment")}</p>
              </div>
              <CustomSelect
                ariaLabel={t("preferences.alignment")}
                value={myAlign()}
                options={alignsOptions}
                onChange={changeAlign}
                isDay={isDay}
                className={twMerge(controlBaseClass, selectSurfaceClass)}
              />
            </div>

            {/* Tema */}
            <div className="flex justify-between items-center w-full gap-x-2">
              <div className="flex justify-center items-center gap-x-2 sm:gap-x-3">
                <SunMoon size={22} className="sm:w-[25px] sm:h-[25px]" />
                <p className={`text-sm sm:text-md font-medium ${isDay ? "text-neutral-900" : "text-zinc-100"}`}>{t("preferences.theme")}</p>
              </div>
              <CustomSelect
                ariaLabel={t("preferences.theme")}
                value={currentTheme}
                options={themesOptions}
                onChange={changeTheme}
                isDay={isDay}
                className={twMerge(controlBaseClass, selectSurfaceClass)}
              />
            </div>

            {/* Velocidad de desplazamiento */}
            <div className="flex justify-between items-center w-full gap-x-2">
              <div className="flex justify-center items-center gap-x-2 sm:gap-x-3">
                <Mouse size={22} className="sm:w-[25px] sm:h-[25px]" />
                <p className={`text-sm sm:text-md font-medium ${isDay ? "text-neutral-900" : "text-zinc-100"}`}>
                  {t("preferences.scrollSpeed")}
                </p>
                <InfoTooltip text={t("preferences.tooltips.scrollSpeed")} />
              </div>
              <div className="flex items-center justify-between w-[144px] sm:w-[160px] shrink-0 h-10 gap-x-2">
                <input
                  type="range"
                  min={MIN_SCROLL_SPEED}
                  max={MAX_SCROLL_SPEED}
                  step={SCROLL_SPEED_STEP}
                  value={currentScrollSpeed}
                  onChange={e => handleScrollSpeedChange(Number(e.target.value))}
                  aria-label={t("preferences.scrollSpeed")}
                  className={twMerge(
                    "w-full cursor-pointer h-1.5 rounded-lg outline-none transition-colors focus-visible:ring-2 focus-visible:ring-accent",
                    isDay
                      ? "bg-neutral-200 accent-accent-text"
                      : "bg-zinc-700 accent-accent"
                  )}
                />
                <span
                  className={twMerge(
                    "text-sm font-semibold tabular-nums shrink-0 text-right w-11 select-none",
                    isDay ? "text-neutral-800" : "text-zinc-200"
                  )}
                >
                  {formatScrollSpeed(currentScrollSpeed)}
                </span>
              </div>
            </div>
              </>
            )}

            {activeTab === "general" && (
              <>
                {/* Actualizaciones */}
                <div className="flex justify-between items-center w-full gap-x-2">
                  <div className="flex justify-center items-center gap-x-2 sm:gap-x-3">
                    <RefreshCwIcon size={24} className="sm:w-[28px] sm:h-[28px]" />
                    <div>
                      <p className={`text-sm sm:text-md font-medium ${isDay ? "text-neutral-900" : "text-zinc-100"}`}>{t("preferences.updates")}</p>
                      <p className={`text-xs ${isDay ? "text-neutral-600" : "text-zinc-400"}`}>
                        {pendingVersion
                          ? t("preferences.versionReady", { version: currentVersion, pending: pendingVersion })
                          : t("preferences.version", { version: currentVersion })}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handleCheckUpdate}
                    disabled={checkingUpdate}
                    className={twMerge(
                      "cursor-pointer px-3 flex items-center justify-center gap-x-2 disabled:opacity-40 disabled:cursor-not-allowed",
                      controlBaseClass,
                      controlSurfaceClass
                    )}
                  >
                    {checkingUpdate && (
                      <RefreshCwIcon size={14} className="animate-spin shrink-0" />
                    )}
                    <span>
                      {pendingVersion
                        ? t("preferences.restart")
                        : checkingUpdate
                        ? t("preferences.checking")
                        : t("preferences.check")}
                    </span>
                  </button>
                </div>

                {/* Idioma */}
                <div className="flex justify-between items-center w-full gap-x-2">
                  <div className="flex justify-center items-center gap-x-2 sm:gap-x-3">
                    <Languages size={24} className="sm:w-[28px] sm:h-[28px]" />
                    <p className={`text-sm sm:text-md font-medium ${isDay ? "text-neutral-900" : "text-zinc-100"}`}>
                      {t("preferences.language")}
                    </p>
                  </div>
                  <CustomSelect
                    ariaLabel={t("preferences.language")}
                    value={language}
                    options={languageOptions}
                    onChange={changeLanguage}
                    isDay={isDay}
                    className={twMerge(controlBaseClass, selectSurfaceClass)}
                  />
                </div>

                {/* Mis archivos */}
                <div className="flex justify-between items-center w-full gap-x-2">
                  <div className="flex justify-center items-center gap-x-2 sm:gap-x-3">
                    <FolderIcon size={24} className="sm:w-[28px] sm:h-[28px]" />
                    <p className={`text-sm sm:text-md font-medium ${isDay ? "text-neutral-900" : "text-zinc-100"}`}>{t("preferences.myFiles")}</p>
                  </div>
                  <button
                    type="button"
                    onClick={openFolder}
                    className={twMerge(
                      "cursor-pointer px-3 flex items-center justify-center gap-x-2",
                      controlBaseClass,
                      controlSurfaceClass
                    )}
                  >
                    <span>{t("common.open")}</span>
                  </button>
                </div>

                {/* Editor predeterminado */}
                <div className="flex justify-between items-center w-full gap-x-2">
                  <div className="flex justify-center items-center gap-x-2 sm:gap-x-3">
                    <AppWindow size={24} className="sm:w-[28px] sm:h-[28px]" />
                    <p className={`text-sm sm:text-md font-medium ${isDay ? "text-neutral-900" : "text-zinc-100"}`}>
                      {t("preferences.defaultEditor")}
                    </p>
                    <InfoTooltip text={t("preferences.tooltips.defaultEditor")} />
                  </div>
                  <button
                    type="button"
                    onClick={handleConfigureDefaultApp}
                    disabled={isDefaultAppButtonDisabled}
                    className={twMerge(
                      "cursor-pointer px-3 flex items-center justify-center gap-x-2 disabled:opacity-40 disabled:cursor-not-allowed",
                      controlBaseClass,
                      controlSurfaceClass
                    )}
                  >
                    {configuringDefaultApp && (
                      <RefreshCwIcon size={14} className="animate-spin shrink-0" />
                    )}
                    <span>
                      {/* "Configurar" */}
                      {configuringDefaultApp ? t("preferences.configuring") : t("preferences.configure")}
                    </span>
                  </button>
                </div>

                {/* Abrir al iniciar el equipo */}
                <div className="flex flex-col gap-y-1 w-full">
                  <div className="flex justify-between items-center w-full gap-x-2">
                    <div className="flex items-center gap-x-2 sm:gap-x-3 min-w-0">
                      <Power size={24} className="shrink-0 sm:w-[28px] sm:h-[28px]" />
                      <p className={`text-sm sm:text-md font-medium ${isDay ? "text-neutral-900" : "text-zinc-100"}`}>
                        {t("preferences.launchAtStartup")}
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={autostartDevRestricted ? false : autostartEnabled}
                      aria-label={t("preferences.launchAtStartup")}
                      disabled={togglingAutostart || autostartDevRestricted}
                      onClick={() => void handleToggleAutostart()}
                      className={twMerge(
                        "cursor-pointer px-3 flex items-center justify-center gap-x-2 disabled:opacity-40 disabled:cursor-not-allowed",
                        controlBaseClass,
                        !autostartDevRestricted && autostartEnabled
                          ? isDay
                            ? "bg-accent-subtle text-accent-text border-accent/30 font-semibold"
                            : "bg-accent/15 text-accent border-accent/40 font-semibold"
                          : controlSurfaceClass
                      )}
                    >
                      {!autostartDevRestricted && autostartEnabled ? t("common.enabled") : t("common.disabled")}
                    </button>
                  </div>
                </div>

                {/* Restablecer integración con el SO */}
                <div className="flex flex-col gap-y-1.5 w-full">
                  <div className="flex justify-between items-center w-full gap-x-2">
                    <div className="flex items-center gap-x-2 sm:gap-x-3 min-w-0">
                      <RotateCcw size={22} className="shrink-0 sm:w-[26px] sm:h-[26px]" />
                      <p className={`text-sm sm:text-md font-medium ${isDay ? "text-neutral-900" : "text-zinc-100"}`}>
                        {t("preferences.resetOsIntegration")}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={resettingOsIntegration || autostartDevRestricted}
                      onClick={() => setShowResetIntegrationModal(true)}
                      className={twMerge(
                        "cursor-pointer px-3 flex items-center justify-center gap-x-2 disabled:opacity-40 disabled:cursor-not-allowed",
                        controlBaseClass,
                        controlSurfaceClass
                      )}
                    >
                      <span>{t("preferences.resetOsIntegrationAction")}</span>
                    </button>
                  </div>
                  {currentOs === "linux" && (
                    <p className={`text-xs leading-relaxed pl-8 sm:pl-10 ${isDay ? "text-neutral-500" : "text-zinc-500"}`}>
                      {t("preferences.uninstallHintLinux")}
                    </p>
                  )}
                </div>
              </>
            )}

            {activeTab === "dictation" && (
              <>
                <VoiceModelsSection isDay={isDay} />
                <TextToSpeechSection isDay={isDay} />
              </>
            )}

            {activeTab === "backup" && (
              <>
                <DriveBackupSection isDay={isDay} />
              </>
            )}

            {activeTab === "dictionary" && (
              <>
                {/* Corrector ortográfico */}
                <div className="flex justify-between items-center w-full gap-x-2">
                  <div className="flex items-center gap-x-2 sm:gap-x-3 min-w-0">
                    <SpellCheck size={22} className="shrink-0 sm:w-[25px] sm:h-[25px]" />
                    <p className={`text-sm sm:text-md font-medium ${isDay ? "text-neutral-900" : "text-zinc-100"}`}>
                      {t("preferences.spellcheck")}
                    </p>
                  </div>
                  <div className="shrink-0">
                    <CustomSelect
                      ariaLabel={t("preferences.spellcheck")}
                      value={spellcheckMode}
                      options={spellcheckOptions}
                      onChange={changeSpellcheckMode}
                      isDay={isDay}
                      className={twMerge(controlBaseClass, selectSurfaceClass)}
                    />
                  </div>
                </div>

                {/* Diccionario personal y palabras ignoradas */}
                <DictionaryManager isDay={isDay} />
              </>
            )}

            {/* Bloque inferior: Novedades y Atajos */}
            {activeTab === "novedades" && (
              <div id="novedades-section" className="w-full flex flex-col gap-y-4">
                <p className={twMerge("text-sm font-semibold", isDay ? "text-neutral-900" : "text-zinc-100")}>
                  {t("preferences.changelogTitle")}{" "}
                  <button
                    type="button"
                    onClick={() => void handleOpenRelease(releaseNotes.version)}
                    title={t("preferences.viewReleaseTitle", { version: releaseNotes.version.replace(/^v/i, "") })}
                    className={twMerge(
                      "inline cursor-pointer underline-offset-4 hover:underline outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:rounded-sm transition-colors",
                      isDay
                        ? "text-accent-text hover:text-accent-text/80"
                        : "text-accent hover:text-accent-hover"
                    )}
                  >
                    {releaseNotes.version}
                  </button>
                </p>
                <ul className={twMerge("flex flex-col gap-y-2 text-xs sm:text-sm pl-4 list-disc", isDay ? "text-neutral-700" : "text-zinc-200")}>
                  {releaseNotes.items.map((item, idx) => (
                    <li key={idx} className="leading-relaxed">
                      {item}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {activeTab === "shortcuts" && (
              <div className="w-full flex flex-col gap-y-3">
                <div className="flex flex-col gap-y-3 pt-1">
                  {shortcutsList.map(sc => (
                    <div key={sc.label} className="flex flex-col gap-y-1.5">
                      <div className="flex items-center justify-between text-xs sm:text-sm gap-x-4">
                        <div className="flex items-center gap-x-1.5 min-w-0">
                          <span className={isDay ? "text-neutral-800 font-medium" : "text-zinc-200 font-medium"}>{sc.label}</span>
                          {sc.tooltip && <InfoTooltip text={sc.tooltip} />}
                        </div>
                        {sc.isQuickNote ? (
                          <div className="flex items-center gap-2 shrink-0">
                            {quickNoteShortcut !== DEFAULT_QUICK_NOTE_SHORTCUT && !recordingQuickNoteShortcut && (
                              <button
                                type="button"
                                onClick={() => {
                                  resetStoredQuickNoteShortcut();
                                  void applyQuickNoteShortcut(DEFAULT_QUICK_NOTE_SHORTCUT);
                                }}
                                className={twMerge(
                                  "px-2 py-1 rounded text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent",
                                  isDay
                                    ? "text-neutral-600 hover:text-neutral-900 hover:bg-neutral-100"
                                    : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800"
                                )}
                              >
                                {t("preferences.shortcuts.resetQuickNote")}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                setQuickNoteConflict(false);
                                setRecordingQuickNoteShortcut(prev => !prev);
                              }}
                              title={t("preferences.shortcuts.changeQuickNoteShortcut")}
                              aria-label={t("preferences.shortcuts.changeQuickNoteShortcut")}
                              className={twMerge(
                                "px-2 py-1 rounded font-mono text-xs font-semibold shadow-sm border shrink-0 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent cursor-pointer",
                                recordingQuickNoteShortcut
                                  ? isDay
                                    ? "bg-accent-subtle text-accent-text border-accent ring-2 ring-accent"
                                    : "bg-accent/15 text-accent border-accent ring-2 ring-accent"
                                  : isDay
                                    ? "bg-white text-neutral-900 border-neutral-300 hover:bg-neutral-50"
                                    : "bg-zinc-800 text-white border-zinc-700 hover:bg-zinc-700"
                              )}
                            >
                              {recordingQuickNoteShortcut
                                ? t("preferences.shortcuts.recordingShort")
                                : formatShortcutForDisplay(quickNoteShortcut)}
                            </button>
                          </div>
                        ) : (
                          <kbd
                            className={twMerge(
                              "px-2 py-1 rounded font-mono text-xs font-semibold shadow-sm border shrink-0",
                              isDay
                                ? "bg-white text-neutral-900 border-neutral-300"
                                : "bg-zinc-800 text-white border-zinc-700"
                            )}
                          >
                            {sc.keys}
                          </kbd>
                        )}
                      </div>
                      {sc.isQuickNote && recordingQuickNoteShortcut && (
                        <p className={twMerge("text-xs", isDay ? "text-accent-text" : "text-accent")}>
                          {t("preferences.shortcuts.recordingPrompt")}
                        </p>
                      )}
                      {sc.isQuickNote && quickNoteConflict && (
                        <p
                          role="alert"
                          className={twMerge("text-xs", isDay ? "text-danger-text" : "text-danger")}
                        >
                          {t("preferences.shortcuts.quickNoteConflict")}
                        </p>
                      )}
                      {sc.isQuickNote && quickNoteShortcutStatus?.mechanism === "failed" && (
                        <div
                          className={twMerge(
                            "flex flex-wrap items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-xs border",
                            isDay
                              ? "bg-neutral-50 border-neutral-200 text-neutral-600"
                              : "bg-zinc-900/60 border-zinc-800 text-zinc-400"
                          )}
                        >
                          <span>{t("preferences.shortcuts.quickNoteRegistrationFailed")}</span>
                          <button
                            type="button"
                            disabled={retryingQuickNoteShortcut}
                            onClick={() => void handleRetryQuickNoteShortcut()}
                            className={twMerge(
                              "inline-flex items-center px-2.5 py-1 rounded text-xs font-medium transition-colors shadow-sm border outline-none focus-visible:ring-2 focus-visible:ring-accent shrink-0",
                              isDay
                                ? "bg-white text-neutral-800 border-neutral-300 hover:bg-neutral-100"
                                : "bg-zinc-800 text-zinc-200 border-zinc-700 hover:bg-zinc-700",
                              retryingQuickNoteShortcut ? "opacity-60 cursor-wait" : ""
                            )}
                          >
                            {retryingQuickNoteShortcut
                              ? t("preferences.shortcuts.retryingQuickNoteRegistration")
                              : t("preferences.shortcuts.retryQuickNoteRegistration")}
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </animated.div>
        </div>
      </div>
      <DefaultAppModal
        isOpen={showDefaultAppModal}
        onClose={() => setShowDefaultAppModal(false)}
        os={currentOs}
      />
      <Modal
        isOpen={showResetIntegrationModal}
        onClose={() => setShowResetIntegrationModal(false)}
        onConfirm={() => void handleConfirmResetOsIntegration()}
        title={t("preferences.resetOsIntegrationConfirmTitle")}
        description={t("preferences.resetOsIntegrationConfirmMessage")}
        confirmText={t("preferences.resetOsIntegrationConfirmButton")}
        variant="danger"
      />
    </MainContainer>
  );
}

export default Preferences;

type PreferencesTab = "general" | "backup" | "editor" | "dictionary" | "dictation" | "shortcuts" | "novedades";

type Options = {
  readonly value: string;
  readonly label: string;
};
