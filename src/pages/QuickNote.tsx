import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { X } from "lucide-react";
import { twMerge } from "tailwind-merge";
import { useTranslation } from "../i18n/index.ts";
import usePreferences from "../hooks/usePreferences.ts";
import { themes } from "../utils/helpers.ts";
import { configStore, normalizeAppLanguage } from "../store/configStore.ts";
import { generateQuickNoteNames, openMainFromQuickNoteFlow, type QuickNoteExtension } from "../utils/quickNote.ts";
import { bindMetadata } from "../utils/metadataIdentity.ts";
import { commitVisibleName } from "../utils/visibleNameOps.ts";
import { logger } from "../utils/logger.ts";

const QUICK_NOTE_EXT_KEY = "quick-note-extension";
const QUICK_NOTE_DRAFT_KEY = "lyra-quick-note-draft";

function readStoredExtension(): QuickNoteExtension {
  try {
    return window.localStorage.getItem(QUICK_NOTE_EXT_KEY) === ".md" ? ".md" : ".txt";
  } catch {
    return ".txt";
  }
}

function readStoredDraft(): string {
  try {
    return window.localStorage.getItem(QUICK_NOTE_DRAFT_KEY) ?? "";
  } catch {
    return "";
  }
}

function writeStoredDraft(value: string): void {
  try {
    if (value) {
      window.localStorage.setItem(QUICK_NOTE_DRAFT_KEY, value);
    } else {
      window.localStorage.removeItem(QUICK_NOTE_DRAFT_KEY);
    }
  } catch {
    // Non-fatal in restricted storage environments.
  }
}

function syncRootThemeClasses(isDay: boolean): void {
  if (typeof document === "undefined") return;
  const bg = isDay ? "#F7F8FA" : "#101010";
  document.documentElement.classList.remove("in-quick-note");
  document.documentElement.style.backgroundColor = bg;
  document.body.style.backgroundColor = bg;
  if (isDay) {
    document.documentElement.classList.add("light");
    document.documentElement.classList.remove("dark");
  } else {
    document.documentElement.classList.add("dark");
    document.documentElement.classList.remove("light");
  }
}

function QuickNote() {
  const { t } = useTranslation();
  const { isDay } = themes();
  const { myFontValue } = usePreferences();

  const [content, setContent] = useState<string>(readStoredDraft);
  const [extension, setExtension] = useState<QuickNoteExtension>(readStoredExtension);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    syncRootThemeClasses(isDay);
  }, [isDay]);

  useEffect(() => {
    let cancelled = false;
    const rafId = requestAnimationFrame(() => {
      if (cancelled) return;
      void invoke("quick_note_ready").catch(err => {
        logger.warn("Could not signal quick_note_ready", err);
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
    };
  }, []);

  const syncFromStorageAndFocus = useCallback(() => {
    try {
      const lang = normalizeAppLanguage(window.localStorage.getItem("app-language"));
      if (configStore.getState().language !== lang) {
        configStore.getState().setLanguage(lang);
      }
      setExtension(readStoredExtension());
      configStore.getState().bumpPrefTick();
      configStore.getState().toggleThemeTick();
    } catch {
      // Ignore storage read errors in restricted environments.
    }
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  }, []);

  const hideQuickNote = useCallback(async () => {
    setErrorMsg(null);
    try {
      await getCurrentWebviewWindow().hide();
    } catch (err) {
      logger.warn("Could not hide quick-note window", err);
    }
  }, []);

  const persistQuickNote = useCallback(async () => {
    const ws = await invoke<{ epoch: number }>("workspace_get_active");
    const listing = await invoke<{ files: string[] }>("list_note_files_with_stats");
    const existingFiles = [...listing.files];
    let physicalFileName = "";
    let visibleFileName = "";
    let created = false;

    for (let attempt = 0; attempt < 10; attempt++) {
      const resolved = generateQuickNoteNames(content, existingFiles, {
        extension,
        fallbackPrefix: t("quickNote.defaultTitlePrefix"),
      });
      physicalFileName = resolved.physicalFileName;
      visibleFileName = resolved.visibleFileName;
      try {
        await invoke("create_note", {
          fileName: physicalFileName,
          content,
          expectedWorkspaceEpoch: ws.epoch,
        });
        created = true;
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt < 9 && /already exists|ya existe/i.test(msg)) {
          existingFiles.push(physicalFileName);
          continue;
        }
        throw err;
      }
    }

    if (!created) {
      throw new Error("Could not resolve a unique quick note filename");
    }

    await invoke("open_note_identity", { fileName: physicalFileName });
    try {
      commitVisibleName(physicalFileName, "file", visibleFileName, ws.epoch);
      await bindMetadata("file", physicalFileName, ws.epoch);
    } catch (visibleErr) {
      logger.warn("Could not commit visible name for quick note", visibleErr);
    }

    await emit("lyra://quick-note-created", { fileName: physicalFileName }).catch(() => undefined);
    setContent("");
    writeStoredDraft("");
  }, [content, extension, t]);

  const handleSave = useCallback(async () => {
    if (saving || content.trim().length === 0) return;
    setSaving(true);
    setErrorMsg(null);
    try {
      await persistQuickNote();
      await hideQuickNote();
    } catch (err) {
      logger.error("Failed to save quick note", err);
      setErrorMsg(t("quickNote.saveError"));
    } finally {
      setSaving(false);
    }
  }, [content, hideQuickNote, persistQuickNote, saving, t]);

  const handleOpenLyra = useCallback(async () => {
    if (saving) return;
    setSaving(true);
    setErrorMsg(null);
    try {
      await openMainFromQuickNoteFlow({
        content,
        saveQuickNote: persistQuickNote,
        openMainWindow: () => invoke("open_main_from_quick_note"),
      });
    } catch (err) {
      logger.error("Failed to open Lyra from quick note", err);
      setErrorMsg(t("quickNote.saveError"));
    } finally {
      setSaving(false);
    }
  }, [content, persistQuickNote, saving, t]);

  const toggleExtension = useCallback(() => {
    const next: QuickNoteExtension = extension === ".txt" ? ".md" : ".txt";
    setExtension(next);
    try {
      window.localStorage.setItem(QUICK_NOTE_EXT_KEY, next);
    } catch {
      // Non-fatal if storage is unavailable.
    }
    textareaRef.current?.focus();
  }, [extension]);

  useEffect(() => {
    let disposed = false;
    syncFromStorageAndFocus();

    let unlistenOpened: (() => void) | undefined;
    void listen("lyra://quick-note-opened", () => {
      syncFromStorageAndFocus();
    }).then(fn => {
      if (disposed) {
        fn();
      } else {
        unlistenOpened = fn;
      }
    });

    const onFocus = () => syncFromStorageAndFocus();
    const onStorage = () => syncFromStorageAndFocus();
    window.addEventListener("focus", onFocus);
    window.addEventListener("storage", onStorage);

    return () => {
      disposed = true;
      if (unlistenOpened) unlistenOpened();
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("storage", onStorage);
    };
  }, [syncFromStorageAndFocus]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        void hideQuickNote();
      } else if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSave, hideQuickNote]);

  const canSave = content.trim().length > 0 && !saving;

  return (
    <div
      className={twMerge(
        "h-screen w-screen flex flex-col overflow-hidden border select-none",
        isDay
          ? "bg-[#F7F8FA] text-neutral-900 border-neutral-200"
          : "bg-[#101010] text-zinc-100 border-zinc-800"
      )}
    >
      <header
        data-tauri-drag-region
        className={twMerge(
          "flex items-center justify-between px-3.5 py-2 border-b shrink-0 cursor-default",
          isDay ? "border-neutral-200/80 bg-white/70" : "border-zinc-800/80 bg-zinc-900/40"
        )}
      >
        <div data-tauri-drag-region className="flex items-center gap-2">
          <span
            data-tauri-drag-region
            className={twMerge(
              "text-xs font-medium tracking-tight",
              isDay ? "text-neutral-700" : "text-zinc-300"
            )}
          >
            {t("quickNote.title")}
          </span>
          <button
            type="button"
            onClick={toggleExtension}
            title={t("quickNote.extensionToggleTitle")}
            aria-label={t("quickNote.extensionToggleTitle")}
            className={twMerge(
              "px-1.5 py-0.5 rounded text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent",
              isDay
                ? "bg-neutral-100 text-neutral-600 hover:bg-neutral-200/80 border border-neutral-200"
                : "bg-zinc-800/80 text-zinc-400 hover:bg-zinc-700/80 border border-zinc-700/60"
            )}
          >
            {extension}
          </button>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void handleOpenLyra()}
            disabled={saving}
            title={t("quickNote.openLyra")}
            aria-label={t("quickNote.openLyra")}
            className={twMerge(
              "px-2 py-1 rounded-md text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer",
              isDay
                ? "text-neutral-600 hover:text-neutral-900 hover:bg-neutral-200/70"
                : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800"
            )}
          >
            {t("quickNote.openLyra")}
          </button>

          <button
            type="button"
            onClick={() => void hideQuickNote()}
            aria-label={t("quickNote.close")}
            title="Esc"
            className={twMerge(
              "p-1 rounded-md transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent",
              isDay
                ? "text-neutral-500 hover:text-neutral-800 hover:bg-neutral-200/70"
                : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800"
            )}
          >
            <X className="w-4 h-4" strokeWidth={1.75} />
          </button>
        </div>
      </header>

      <main className="flex-1 min-h-0 flex flex-col">
        <textarea
          ref={textareaRef}
          autoFocus
          value={content}
          onChange={e => {
            const nextValue = e.target.value;
            setContent(nextValue);
            writeStoredDraft(nextValue);
          }}
          placeholder={t("quickNote.placeholder")}
          aria-label={t("quickNote.title")}
          className={twMerge(
            "flex-1 w-full resize-none bg-transparent px-3.5 py-2.5 text-sm leading-relaxed outline-none select-text",
            myFontValue(),
            isDay
              ? "text-neutral-900 placeholder:text-neutral-400"
              : "text-zinc-100 placeholder:text-zinc-500"
          )}
        />
      </main>

      <footer
        className={twMerge(
          "flex items-center justify-between gap-3 px-3.5 py-2 border-t shrink-0",
          isDay ? "border-neutral-200/80 bg-white/70" : "border-zinc-800/80 bg-zinc-900/40"
        )}
      >
        <div className="min-w-0 flex-1">
          {errorMsg ? (
            <p
              role="alert"
              className={twMerge(
                "text-xs truncate",
                isDay ? "text-danger-text" : "text-danger"
              )}
            >
              {errorMsg}
            </p>
          ) : (
            <p
              className={twMerge(
                "text-xs truncate",
                isDay ? "text-neutral-500" : "text-zinc-500"
              )}
            >
              {t("quickNote.hintSave")} · {t("quickNote.hintCancel")}
            </p>
          )}
        </div>

        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={!canSave}
          className={twMerge(
            "px-3 py-1.5 rounded-md text-xs font-medium transition-colors shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-accent",
            canSave
              ? "bg-accent text-ink hover:bg-accent-hover cursor-pointer"
              : isDay
                ? "bg-neutral-200 text-neutral-400 cursor-not-allowed shadow-none"
                : "bg-zinc-800 text-zinc-500 cursor-not-allowed shadow-none"
          )}
        >
          {saving ? t("quickNote.saving") : t("quickNote.save")}
        </button>
      </footer>
    </div>
  );
}

export default QuickNote;
