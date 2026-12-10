import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Ban, BookOpen, EyeOff, RotateCcw, Trash2, X } from "lucide-react";
import { twMerge } from "tailwind-merge";
import { configStore } from "../store/configStore.ts";
import type { IgnoredOccurrence } from "../utils/spellcheck.ts";
import type { Component } from "../utils/types.ts";
import { useTranslation } from "../i18n/index.ts";

interface IgnoredWordsModalProps {
  isOpen: boolean;
  isDay: boolean;
  onClose: () => void;
}

export function DictionaryManager({
  isDay,
  active = true,
  compact = false,
}: {
  isDay: boolean;
  active?: boolean;
  compact?: boolean;
}): Component {
  const { t } = useTranslation();
  const [personalWords, setPersonalWords] = useState<string[]>([]);
  const [ignoredWords, setIgnoredWords] = useState<string[]>([]);
  const [occurrences, setOccurrences] = useState<IgnoredOccurrence[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    setLoading(true);

    void Promise.all([
      invoke<string[]>("get_personal_dict").catch(() => []),
      invoke<string[]>("get_ignored_words").catch(() => []),
      invoke<IgnoredOccurrence[]>("get_ignored_occurrences").catch(() => []),
    ]).then(([personal, ignored, occs]) => {
      if (cancelled) return;
      setPersonalWords(personal);
      setIgnoredWords(ignored);
      setOccurrences(occs);
      setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [active]);

  async function handleRemovePersonalWord(word: string): Promise<void> {
    try {
      await invoke("remove_from_personal_dict", { word });
      setPersonalWords(prev => prev.filter(w => w !== word));
      configStore.getState().bumpSpellcheckTick();
    } catch {}
  }

  async function handleRemoveIgnoredWord(word: string): Promise<void> {
    try {
      await invoke("remove_from_ignored_words", { word });
      setIgnoredWords(prev => prev.filter(w => w !== word));
      configStore.getState().bumpSpellcheckTick();
    } catch {}
  }

  async function handleRemoveOccurrence(id: string): Promise<void> {
    try {
      await invoke("remove_ignored_occurrence", { id });
      setOccurrences(prev => prev.filter(item => item.id !== id));
      configStore.getState().bumpSpellcheckTick();
    } catch {}
  }

  const sectionHeaderClass = twMerge(
    "flex items-center gap-x-2 text-sm font-medium",
    isDay ? "text-neutral-900" : "text-zinc-100"
  );
  const sectionDividerClass = twMerge(
    "w-full flex flex-col gap-y-3 pt-5 border-t",
    isDay ? "border-neutral-200" : "border-zinc-800/80"
  );

  const renderWordList = (
    words: string[],
    emptyText: string,
    onRemove: (word: string) => Promise<void>
  ) =>
    words.length === 0 ? (
      <p className={twMerge("text-xs sm:text-sm", isDay ? "text-neutral-600" : "text-zinc-400")}>
        {emptyText}
      </p>
    ) : (
      <ul className="flex flex-wrap gap-1.5">
        {words.map(word => (
          <li
            key={word}
            className={twMerge(
              "inline-flex items-center gap-1.5 pl-2.5 pr-1.5 py-1 rounded-md border text-xs sm:text-sm max-w-full",
              isDay
                ? "bg-white border-neutral-200 text-neutral-900"
                : "bg-[#1A1A1A] border-zinc-800 text-zinc-100"
            )}
          >
            <span className="font-medium truncate">{word}</span>
            <button
              type="button"
              onClick={() => void onRemove(word)}
              aria-label={t("spellcheck.removeWordAria", { word })}
              className={twMerge(
                "p-1 rounded transition-colors cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-accent shrink-0",
                isDay
                  ? "text-neutral-500 hover:text-danger-text hover:bg-danger-subtle"
                  : "text-zinc-400 hover:text-danger hover:bg-danger/15"
              )}
            >
              <Trash2 size={13} />
            </button>
          </li>
        ))}
      </ul>
    );

  if (loading) {
    return (
      <p className={twMerge("text-sm", compact ? "p-5" : "pt-2", isDay ? "text-neutral-600" : "text-zinc-400")}>
        {t("common.loading")}
      </p>
    );
  }

  return (
    <div className={twMerge("flex flex-col w-full gap-y-6", compact ? "flex-1 overflow-y-auto p-5" : "pt-1")}>
      {/* Diccionario personal */}
      <section className={sectionDividerClass}>
        <h3 className={sectionHeaderClass}>
          <BookOpen size={16} className="shrink-0" />
          <span>{t("spellcheck.tabPersonal", { count: personalWords.length })}</span>
        </h3>
        {renderWordList(
          personalWords,
          t("spellcheck.emptyPersonal"),
          handleRemovePersonalWord
        )}
      </section>

      {/* Palabras ignoradas */}
      <section className={sectionDividerClass}>
        <h3 className={sectionHeaderClass}>
          <Ban size={16} className="shrink-0" />
          <span>{t("spellcheck.tabIgnored", { count: ignoredWords.length })}</span>
        </h3>
        {renderWordList(
          ignoredWords,
          t("spellcheck.emptyIgnored"),
          handleRemoveIgnoredWord
        )}
      </section>

      {/* Ocurrencias ignoradas */}
      <section className={sectionDividerClass}>
        <h3 className={sectionHeaderClass}>
          <EyeOff size={16} className="shrink-0" />
          <span>{t("spellcheck.tabOccurrences", { count: occurrences.length })}</span>
        </h3>
        {occurrences.length === 0 ? (
          <p className={twMerge("text-xs sm:text-sm", isDay ? "text-neutral-600" : "text-zinc-400")}>
            {t("spellcheck.emptyOccurrences")}
          </p>
        ) : (
          <ul className="space-y-2">
            {occurrences.map(item => (
              <li
                key={item.id}
                className={twMerge(
                  "flex items-start justify-between gap-3 px-3 py-2.5 rounded-lg border text-sm",
                  isDay
                    ? "bg-white border-neutral-200 text-neutral-900"
                    : "bg-[#1A1A1A] border-zinc-800 text-zinc-100"
                )}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold">{item.word}</span>
                    <span
                      className={twMerge(
                        "text-xs truncate",
                        isDay ? "text-neutral-600" : "text-zinc-400"
                      )}
                    >
                      {item.notePath}
                    </span>
                  </div>
                  {item.context && (
                    <p
                      className={twMerge(
                        "mt-1 text-xs truncate",
                        isDay ? "text-neutral-600" : "text-zinc-400"
                      )}
                    >
                      {item.context}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => void handleRemoveOccurrence(item.id)}
                  aria-label={t("spellcheck.restoreWordAria", { word: item.word })}
                  title={t("spellcheck.restoreCheckTitle")}
                  className={twMerge(
                    "shrink-0 p-1.5 rounded-md transition-colors cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-accent",
                    isDay
                      ? "text-neutral-500 hover:text-accent-text hover:bg-accent-subtle"
                      : "text-zinc-400 hover:text-accent hover:bg-accent/15"
                  )}
                >
                  <RotateCcw size={14} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

export default function IgnoredWordsModal({
  isOpen,
  isDay,
  onClose,
}: IgnoredWordsModalProps): Component | null {
  const { t } = useTranslation();

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("spellcheck.modalAria")}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
      onMouseDown={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={twMerge(
          "w-full max-w-xl rounded-2xl border shadow-xl overflow-hidden flex flex-col max-h-[80vh]",
          isDay
            ? "bg-white border-neutral-200 text-neutral-900"
            : "bg-zinc-900 border-zinc-800 text-zinc-100"
        )}
      >
        <div
          className={twMerge(
            "flex items-center justify-between px-5 py-4 border-b",
            isDay ? "border-neutral-200" : "border-zinc-800"
          )}
        >
          <h2 className="text-base font-semibold">{t("spellcheck.modalTitle")}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.close")}
            className={twMerge(
              "p-1.5 rounded-lg transition-colors cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-accent",
              isDay
                ? "text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900"
                : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            )}
          >
            <X size={18} />
          </button>
        </div>

        <DictionaryManager isDay={isDay} active={isOpen} compact />
      </div>
    </div>,
    document.body
  );
}
