import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { animated, useTransition } from "@react-spring/web";
import { Ban, BookPlus, ClipboardPaste, Copy, EyeOff, Scissors, Volume2 } from "lucide-react";
import { twMerge } from "tailwind-merge";
import {
  menuBackgroundColor,
  menuItemClass,
  menuPanelClass,
  menuSeparatorClass,
} from "../utils/menuStyles.ts";
import type { SpellError } from "../utils/spellcheck.ts";
import type { Component } from "../utils/types.ts";
import { useTranslation } from "../i18n/index.ts";

export interface SpellcheckPopoverState {
  error: SpellError | null;
  x: number;
  y: number;
  suggestions: string[];
  loading: boolean;
  /** Apariciones exactas de la palabra mal escrita en la nota. */
  occurrenceCount: number;
  hasSelection: boolean;
  openedViaKeyboard?: boolean;
}

interface SpellcheckPopoverProps {
  state: SpellcheckPopoverState | null;
  isDay: boolean;
  onClose: () => void;
  onSelectSuggestion: (error: SpellError, suggestion: string) => void;
  onReplaceAllOccurrences: (error: SpellError, suggestion: string) => void;
  onAddToDictionary: (word: string) => void;
  onIgnoreThisOccurrence: (error: SpellError) => void;
  onIgnoreAllOccurrences: (word: string) => void;
  onCut: () => void;
  onCopy: () => void;
  onPaste: () => void;
  showReadAloud?: boolean;
  onReadAloud?: () => void;
}

export default function SpellcheckPopover({
  state,
  isDay,
  onClose,
  onSelectSuggestion,
  onReplaceAllOccurrences,
  onAddToDictionary,
  onIgnoreThisOccurrence,
  onIgnoreAllOccurrences,
  onCut,
  onCopy,
  onPaste,
  showReadAloud = false,
  onReadAloud,
}: SpellcheckPopoverProps): Component | null {
  const { t } = useTranslation();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [panelEl, setPanelEl] = useState<HTMLDivElement | null>(null);
  // null hasta medir: el panel permanece oculto (visibility) y no hay salto de posición.
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null);
  // Conserva el último estado abierto para renderizar el contenido durante la animación de salida.
  const lastStateRef = useRef<SpellcheckPopoverState | null>(null);
  if (state) lastStateRef.current = state;
  const shown = state ?? lastStateRef.current;

  const transitions = useTransition(Boolean(state), {
    from: { opacity: 0, transform: "scale(0.96) translateY(6px)" },
    enter: { opacity: 1, transform: "scale(1) translateY(0px)" },
    leave: { opacity: 0, transform: "scale(0.96) translateY(6px)" },
    config: { duration: 150 },
  });

  const setPanelRef = useCallback((node: HTMLDivElement | null) => {
    panelRef.current = node;
    setPanelEl(node);
    if (!node) setCoords(null);
  }, []);

  useLayoutEffect(() => {
    if (!state || !panelEl) return;
    const margin = 8;
    const width = panelEl.offsetWidth;
    const height = panelEl.offsetHeight;
    const left = Math.max(margin, Math.min(state.x, window.innerWidth - width - margin));
    const top = Math.max(margin, Math.min(state.y, window.innerHeight - height - margin));
    setCoords(prev => (prev && prev.left === left && prev.top === top ? prev : { left, top }));
  }, [state, panelEl]);

  useEffect(() => {
    if (!state || !state.openedViaKeyboard || state.loading) return;
    const timer = requestAnimationFrame(() => {
      const firstBtn = panelRef.current?.querySelector<HTMLButtonElement>(
        'button[data-menu-item="true"]:not(:disabled)'
      );
      firstBtn?.focus();
    });
    return () => cancelAnimationFrame(timer);
  }, [state]);

  useEffect(() => {
    if (!state) return;

    const handlePointerDown = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        onClose();
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }

      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const items = Array.from(
          panelRef.current?.querySelectorAll<HTMLButtonElement>(
            'button[data-menu-item="true"]:not(:disabled)'
          ) ?? []
        );
        if (items.length === 0) return;
        e.preventDefault();
        e.stopPropagation();

        const active = document.activeElement as HTMLButtonElement | null;
        const currentIdx = active ? items.indexOf(active) : -1;
        let nextIdx: number;
        if (e.key === "ArrowDown") {
          nextIdx = currentIdx < items.length - 1 ? currentIdx + 1 : 0;
        } else {
          nextIdx = currentIdx > 0 ? currentIdx - 1 : items.length - 1;
        }
        items[nextIdx]?.focus();
        return;
      }

      if (e.key === "Enter") {
        const active = document.activeElement as HTMLElement | null;
        if (active && panelRef.current?.contains(active) && active.tagName === "BUTTON") {
          e.preventDefault();
          e.stopPropagation();
          (active as HTMLButtonElement).click();
        }
      }
    };

    const handleDismiss = () => onClose();

    window.addEventListener("mousedown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", handleDismiss);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", handleDismiss);
    };
  }, [state, onClose]);

  if (!shown) return null;

  const { error, suggestions, loading, hasSelection } = shown;
  const canCutOrCopy = hasSelection || Boolean(error);
  const replaceAllLabel = t("spellcheck.replaceAllCount", { count: shown.occurrenceCount });

  return createPortal(
    transitions(
      (styles, item) =>
        item && (
    <animated.div
      ref={setPanelRef}
      role="menu"
      aria-label={error ? t("spellcheck.suggestionsFor", { word: error.word }) : t("spellcheck.editorContextMenu")}
      onContextMenu={e => e.preventDefault()}
      className={twMerge(menuPanelClass(isDay), "fixed z-50 w-60 select-none")}
      style={{
        left: `${coords?.left ?? shown.x}px`,
        top: `${coords?.top ?? shown.y}px`,
        visibility: coords ? "visible" : "hidden",
        pointerEvents: state ? undefined : "none",
        opacity: styles.opacity,
        transform: styles.transform,
        transformOrigin: "top left",
        backgroundColor: menuBackgroundColor(isDay),
      }}
    >
      {error && (
        <>
          {loading ? (
            <div
              className={twMerge(
                "px-3 py-1.5 text-xs",
                isDay ? "text-neutral-400" : "text-zinc-500"
              )}
            >
              {t("spellcheck.loadingSuggestions")}
            </div>
          ) : suggestions.length > 0 ? (
            suggestions.slice(0, 5).map(suggestion => (
              <div
                key={suggestion}
                className="flex items-center justify-between gap-1 pr-1.5"
              >
                <button
                  type="button"
                  role="menuitem"
                  data-menu-item="true"
                  onClick={() => {
                    onSelectSuggestion(error, suggestion);
                    onClose();
                  }}
                  className={twMerge(
                    menuItemClass(isDay),
                    "font-semibold flex-1 min-w-0 focus-visible:outline-none",
                    isDay
                      ? "focus-visible:bg-neutral-100 focus-visible:text-accent-text"
                      : "focus-visible:bg-zinc-800 focus-visible:text-sky-400"
                  )}
                >
                  <span className="truncate">{suggestion}</span>
                </button>
                {shown.occurrenceCount > 1 && (
                  <button
                    type="button"
                    role="menuitem"
                    data-menu-item="true"
                    title={replaceAllLabel}
                    aria-label={replaceAllLabel}
                    onClick={() => {
                      onReplaceAllOccurrences(error, suggestion);
                      onClose();
                    }}
                    className={twMerge(
                      "shrink-0 px-2 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-1",
                      isDay
                        ? "text-neutral-500 hover:bg-neutral-100 hover:text-accent-text focus-visible:ring-neutral-400"
                        : "text-zinc-400 hover:bg-zinc-800 hover:text-sky-400 focus-visible:ring-zinc-600"
                    )}
                  >
                    {t("spellcheck.replaceAllButton")}
                  </button>
                )}
              </div>
            ))
          ) : (
            <div
              className={twMerge(
                "px-3 py-1.5 text-xs",
                isDay ? "text-neutral-400" : "text-zinc-500"
              )}
            >
              {t("spellcheck.noSuggestions")}
            </div>
          )}

          <div className={menuSeparatorClass(isDay)} />

          <button
            type="button"
            role="menuitem"
            data-menu-item="true"
            onClick={() => {
              onAddToDictionary(error.word);
              onClose();
            }}
            className={twMerge(
              menuItemClass(isDay),
              "focus-visible:outline-none",
              isDay
                ? "focus-visible:bg-neutral-100 focus-visible:text-accent-text"
                : "focus-visible:bg-zinc-800 focus-visible:text-sky-400"
            )}
          >
            <BookPlus size={14} className="shrink-0 opacity-75" />
            <span>{t("spellcheck.addToDictionary")}</span>
          </button>

          <button
            type="button"
            role="menuitem"
            data-menu-item="true"
            onClick={() => {
              onIgnoreThisOccurrence(error);
              onClose();
            }}
            className={twMerge(
              menuItemClass(isDay),
              "focus-visible:outline-none",
              isDay
                ? "focus-visible:bg-neutral-100 focus-visible:text-accent-text"
                : "focus-visible:bg-zinc-800 focus-visible:text-sky-400"
            )}
          >
            <EyeOff size={14} className="shrink-0 opacity-75" />
            <span>{t("spellcheck.ignoreOnce")}</span>
          </button>

          <button
            type="button"
            role="menuitem"
            data-menu-item="true"
            onClick={() => {
              onIgnoreAllOccurrences(error.word);
              onClose();
            }}
            className={twMerge(
              menuItemClass(isDay),
              "focus-visible:outline-none",
              isDay
                ? "focus-visible:bg-neutral-100 focus-visible:text-accent-text"
                : "focus-visible:bg-zinc-800 focus-visible:text-sky-400"
            )}
          >
            <Ban size={14} className="shrink-0 opacity-75" />
            <span>{t("spellcheck.ignoreAll")}</span>
          </button>

          <div className={menuSeparatorClass(isDay)} />
        </>
      )}

      <button
        type="button"
        role="menuitem"
        data-menu-item="true"
        disabled={!canCutOrCopy}
        onClick={() => {
          onCut();
          onClose();
        }}
        className={twMerge(
          menuItemClass(isDay),
          "focus-visible:outline-none disabled:opacity-40 disabled:cursor-not-allowed",
          isDay
            ? "focus-visible:bg-neutral-100 focus-visible:text-accent-text"
            : "focus-visible:bg-zinc-800 focus-visible:text-sky-400"
        )}
      >
        <Scissors size={14} className="shrink-0 opacity-75" />
        <span>{t("spellcheck.cut")}</span>
      </button>

      <button
        type="button"
        role="menuitem"
        data-menu-item="true"
        disabled={!canCutOrCopy}
        onClick={() => {
          onCopy();
          onClose();
        }}
        className={twMerge(
          menuItemClass(isDay),
          "focus-visible:outline-none disabled:opacity-40 disabled:cursor-not-allowed",
          isDay
            ? "focus-visible:bg-neutral-100 focus-visible:text-accent-text"
            : "focus-visible:bg-zinc-800 focus-visible:text-sky-400"
        )}
      >
        <Copy size={14} className="shrink-0 opacity-75" />
        <span>{t("spellcheck.copy")}</span>
      </button>

      <button
        type="button"
        role="menuitem"
        data-menu-item="true"
        onClick={() => {
          onPaste();
          onClose();
        }}
        className={twMerge(
          menuItemClass(isDay),
          "focus-visible:outline-none",
          isDay
            ? "focus-visible:bg-neutral-100 focus-visible:text-accent-text"
            : "focus-visible:bg-zinc-800 focus-visible:text-sky-400"
        )}
      >
        <ClipboardPaste size={14} className="shrink-0 opacity-75" />
        <span>{t("spellcheck.paste")}</span>
      </button>

      {hasSelection && showReadAloud && onReadAloud && (
        <>
          <div className={menuSeparatorClass(isDay)} />
          <button
            type="button"
            role="menuitem"
            data-menu-item="true"
            onClick={() => {
              onReadAloud();
              onClose();
            }}
            className={twMerge(
              menuItemClass(isDay),
              "focus-visible:outline-none",
              isDay
                ? "focus-visible:bg-neutral-100 focus-visible:text-accent-text"
                : "focus-visible:bg-zinc-800 focus-visible:text-sky-400"
            )}
          >
            <Volume2 size={14} className="shrink-0 opacity-75" />
            <span>{t("tts.readAloud")}</span>
          </button>
        </>
      )}
    </animated.div>
        ),
    ),
    document.body
  );
}
