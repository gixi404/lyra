import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { animated, useTransition } from "@react-spring/web";
import { twMerge } from "tailwind-merge";
import {
  menuBackgroundColor,
  menuItemClass,
  menuPanelClass,
} from "../utils/menuStyles.ts";
import type { WikiLinkCandidate } from "../utils/wikiLinks.ts";
import type { Component } from "../utils/types.ts";
import { useTranslation } from "../i18n/index.ts";

export interface WikiLinkPopoverState {
  x: number;
  y: number;
  start: number;
  end: number;
  query: string;
  candidates: WikiLinkCandidate[];
}

interface WikiLinkPopoverProps {
  state: WikiLinkPopoverState | null;
  activeIndex: number;
  isDay: boolean;
  onActiveIndexChange: (index: number) => void;
  onSelect: (candidate: WikiLinkCandidate) => void;
  onClose: () => void;
}

export default function WikiLinkPopover({
  state,
  activeIndex,
  isDay,
  onActiveIndexChange,
  onSelect,
  onClose,
}: WikiLinkPopoverProps): Component | null {
  const { t } = useTranslation();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [panelEl, setPanelEl] = useState<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null);
  const lastStateRef = useRef<WikiLinkPopoverState | null>(null);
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
    if (!state || !panelRef.current) return;
    const activeEl = panelRef.current.querySelector<HTMLElement>(
      `[data-wikilink-index="${activeIndex}"]`
    );
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [state, activeIndex]);

  useEffect(() => {
    if (!state) return;

    const handlePointerDown = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        onClose();
      }
    };

    const handleDismiss = () => onClose();

    window.addEventListener("mousedown", handlePointerDown, true);
    window.addEventListener("resize", handleDismiss);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown, true);
      window.removeEventListener("resize", handleDismiss);
    };
  }, [state, onClose]);

  if (!shown) return null;

  return createPortal(
    transitions(
      (styles, item) =>
        item && (
          <animated.div
            ref={setPanelRef}
            role="listbox"
            aria-label={t("editor.wikiLinkMenuAria")}
            className={twMerge(
              menuPanelClass(isDay),
              "fixed z-50 w-64 max-h-56 overflow-y-auto select-none"
            )}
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
            {shown.candidates.length > 0 ? (
              shown.candidates.map((candidate, idx) => {
                const isActive = idx === activeIndex;
                return (
                  <button
                    key={candidate.filePath}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    data-wikilink-index={idx}
                    onMouseDown={e => e.preventDefault()}
                    onMouseEnter={() => onActiveIndexChange(idx)}
                    onClick={() => onSelect(candidate)}
                    className={twMerge(
                      menuItemClass(isDay),
                      "justify-between gap-2 focus-visible:outline-none",
                      isActive &&
                        (isDay
                          ? "bg-neutral-100 text-accent-text"
                          : "bg-zinc-800 text-sky-400")
                    )}
                  >
                    <span className="truncate min-w-0">{candidate.title}</span>
                    {candidate.directory && (
                      <span
                        className={twMerge(
                          "text-[11px] truncate max-w-[92px] shrink-0",
                          isDay ? "text-neutral-400" : "text-zinc-500"
                        )}
                      >
                        {candidate.directory}
                      </span>
                    )}
                  </button>
                );
              })
            ) : (
              <div
                className={twMerge(
                  "px-3 py-2 text-xs",
                  isDay ? "text-neutral-400" : "text-zinc-500"
                )}
              >
                {t("editor.wikiLinkNoMatches")}
              </div>
            )}
          </animated.div>
        )
    ),
    document.body
  );
}
