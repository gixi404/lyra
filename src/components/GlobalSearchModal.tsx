import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { animated, useTransition } from "@react-spring/web";
import { FileText, Folder, Search, X } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { join } from "@tauri-apps/api/path";
import { readTextFile } from "@tauri-apps/plugin-fs";
import { twMerge } from "tailwind-merge";
import { useTranslation } from "../i18n/index.ts";
import { configStore } from "../store/configStore.ts";
import { fileStore } from "../store/fileStore.ts";
import { getActiveWorkspaceEpoch, getActiveWorkspaceFolder } from "../store/workspaceStore.ts";
import { BASE_DIRECTORY, PAGES } from "../utils/consts.ts";
import { flushActiveEditors } from "../utils/editorPersistence.ts";
import { normalizeToLF, registerNoteEOL } from "../utils/eol.ts";
import {
  computeLineAndMatchRange,
  DEFAULT_GLOBAL_SEARCH_LIMIT,
  type GlobalSearchGroup,
  type SearchMatch,
  searchWorkspaceNotes,
  splitSnippetByCharOffsets,
} from "../utils/globalSearch.ts";
import { notification, pathIs, themes } from "../utils/helpers.ts";
import { logger } from "../utils/logger.ts";
import { navigateTo } from "../utils/navigation.ts";
import { rememberNoteIdentity } from "../utils/noteIdentity.ts";
import type { Component } from "../utils/types.ts";
import { clearVisibleName, displayNoteLabel } from "../utils/visibleNames.ts";

interface FlatMatchItem {
  group: GlobalSearchGroup;
  match: SearchMatch;
  flatIndex: number;
}

function getInitialEditorSelection(): string {
  if (typeof document === "undefined") return "";
  const active = document.activeElement;
  let selected = "";

  if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) {
    const start = active.selectionStart ?? 0;
    const end = active.selectionEnd ?? 0;
    if (end > start) {
      selected = active.value.slice(start, end);
    }
  } else if (typeof window !== "undefined") {
    selected = window.getSelection()?.toString() ?? "";
  }

  const singleLine = selected.split(/\r?\n/)[0]?.trim() ?? "";
  if (!singleLine || singleLine.length > 120) return "";
  return singleLine;
}

function GlobalSearchModal(): Component {
  const { t } = useTranslation();
  const { isDay } = themes();
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [groups, setGroups] = useState<GlobalSearchGroup[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const inputRef = useRef<HTMLInputElement>(null);
  const requestIdRef = useRef(0);
  const rowRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;

  const transitions = useTransition(isOpen, {
    from: { opacity: 0, transform: "scale(0.96) translateY(6px)" },
    enter: { opacity: 1, transform: "scale(1) translateY(0px)" },
    leave: { opacity: 0, transform: "scale(0.96) translateY(6px)" },
    config: { duration: 150 },
  });

  const openModal = useCallback(() => {
    const prefill = getInitialEditorSelection();
    setQuery(prefill);
    setGroups([]);
    setActiveIndex(0);
    setIsOpen(true);
  }, []);

  const closeModal = useCallback(() => {
    requestIdRef.current += 1;
    setIsOpen(false);
    setIsSearching(false);
  }, []);

  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      const isGlobalSearchShortcut =
        (e.ctrlKey || e.metaKey) &&
        e.shiftKey &&
        !e.altKey &&
        (e.key === "f" || e.key === "F" || e.code === "KeyF");

      if (isGlobalSearchShortcut) {
        e.preventDefault();
        e.stopPropagation();
        if (isOpenRef.current) {
          closeModal();
        } else {
          openModal();
        }
        return;
      }

      if (e.key === "Escape" && isOpenRef.current) {
        e.preventDefault();
        e.stopPropagation();
        closeModal();
      }
    };

    const handleOpenEvent = () => {
      openModal();
    };

    window.addEventListener("keydown", handleGlobalKeyDown, true);
    window.addEventListener("lyra:open-global-search", handleOpenEvent);
    return () => {
      window.removeEventListener("keydown", handleGlobalKeyDown, true);
      window.removeEventListener("lyra:open-global-search", handleOpenEvent);
    };
  }, [closeModal, openModal]);

  useEffect(() => {
    if (!isOpen) return;
    const raf = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      if (query) {
        inputRef.current?.select();
      }
    });
    return () => window.cancelAnimationFrame(raf);
    // Focus only when opening
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const trimmed = query.trim();
    if (!trimmed) {
      requestIdRef.current += 1;
      setGroups([]);
      setIsSearching(false);
      setActiveIndex(0);
      return;
    }

    const currentRequestId = ++requestIdRef.current;
    setIsSearching(true);

    const timer = window.setTimeout(() => {
      const searchEpoch = getActiveWorkspaceEpoch();
      const workspacePath = getActiveWorkspaceFolder();
      const activeFiles = fileStore.getState().files;
      void searchWorkspaceNotes(workspacePath, trimmed, DEFAULT_GLOBAL_SEARCH_LIMIT, activeFiles)
        .then(nextGroups => {
          if (requestIdRef.current !== currentRequestId || getActiveWorkspaceEpoch() !== searchEpoch) {
            return;
          }
          setGroups(nextGroups);
          setActiveIndex(0);
          setIsSearching(false);
        })
        .catch(() => {
          if (requestIdRef.current !== currentRequestId || getActiveWorkspaceEpoch() !== searchEpoch) {
            return;
          }
          setGroups([]);
          setIsSearching(false);
        });
    }, 80);

    return () => window.clearTimeout(timer);
  }, [isOpen, query]);

  const flatItems = useMemo<FlatMatchItem[]>(() => {
    const items: FlatMatchItem[] = [];
    for (const group of groups) {
      for (const match of group.matches) {
        items.push({
          group,
          match,
          flatIndex: items.length,
        });
      }
    }
    return items;
  }, [groups]);

  useEffect(() => {
    if (!isOpen || flatItems.length === 0) return;
    const activeEl = rowRefs.current[activeIndex];
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, flatItems.length, isOpen]);

  const handleSelectMatch = useCallback(
    async (match: SearchMatch) => {
      const currentQuery = query.trim();
      closeModal();

      const isAlreadyOpenInEditor =
        pathIs(PAGES.file) &&
        fileStore.getState().selectedFile.name.replace(/\\/g, "/") ===
          match.relativePath.replace(/\\/g, "/");

      if (isAlreadyOpenInEditor) {
        window.dispatchEvent(
          new CustomEvent("lyra:jump-to-line", {
            detail: {
              fileName: match.relativePath,
              lineNumber: match.lineNumber,
              query: currentQuery,
            },
          })
        );
        return;
      }

      if (pathIs(PAGES.file)) {
        const flushed = await flushActiveEditors();
        if (!flushed) return;
      }

      try {
        const isTauri = typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
        let rawContent: string;

        if (isTauri) {
          const openedEpoch = getActiveWorkspaceEpoch();
          const opened = await invoke<{
            identity: string;
            content: string;
            physicalHash: string;
            firstSeen: boolean;
            pathReused: boolean;
            saveUnavailable?: string;
          }>("open_note_identity", { fileName: match.relativePath });

          if (getActiveWorkspaceEpoch() !== openedEpoch) {
            return;
          }

          if (opened.pathReused) {
            try {
              clearVisibleName(match.relativePath, "file");
            } catch {
              /* metadatos corruptos: no bloquear apertura */
            }
          }
          rememberNoteIdentity(
            match.relativePath,
            opened.identity,
            opened.firstSeen,
            opened.pathReused,
            opened.physicalHash,
            openedEpoch
          );
          if (opened.saveUnavailable) {
            notification("error", t("editor.saveUnavailable", { reason: opened.saveUnavailable }));
          }

          const { metadata } = normalizeToLF(opened.content);
          registerNoteEOL(opened.identity, match.relativePath, metadata, opened.content);
          rawContent = opened.content;
        } else {
          const fullPath = await join(getActiveWorkspaceFolder(), match.relativePath);
          rawContent = await readTextFile(fullPath, BASE_DIRECTORY);
        }

        const normalizedContent = normalizeToLF(rawContent).text;
        const { start, end } = computeLineAndMatchRange(
          normalizedContent,
          match.lineNumber,
          currentQuery
        );

        fileStore.getState().setSelectedFile({
          name: match.relativePath,
          content: rawContent,
          initialCaretPos: start,
          initialCaretEnd: end,
        });

        if (configStore.getState().paperIsOpen) {
          configStore.getState().setPaperIsOpen(false);
        }

        navigateTo(PAGES.file);
      } catch (err) {
        logger.warn("Could not open note from global search:", err);
        notification("error", t("explorer.cannotOpenNote", { name: displayNoteLabel(match.relativePath) }));
      }
    },
    [closeModal, query, t]
  );

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (flatItems.length === 0) return;
      setActiveIndex(prev => (prev + 1) % flatItems.length);
      return;
    }

    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (flatItems.length === 0) return;
      setActiveIndex(prev => (prev - 1 + flatItems.length) % flatItems.length);
      return;
    }

    if (e.key === "Enter") {
      e.preventDefault();
      const target = flatItems[activeIndex];
      if (target) {
        void handleSelectMatch(target.match);
      }
      return;
    }

    if (e.key === "Escape") {
      e.preventDefault();
      closeModal();
    }
  };

  if (typeof document === "undefined") {
    return null;
  }

  return createPortal(
    transitions(
      (styles, item) =>
        item && (() => {
          let runningIndex = 0;
          return (
            <animated.div
              style={{ opacity: styles.opacity }}
              className="fixed inset-0 z-50 flex items-start justify-center pt-[11vh] px-4 bg-black/60 backdrop-blur-sm"
              role="dialog"
              aria-modal="true"
              aria-label={t("globalSearch.title")}
              onMouseDown={e => {
                if (e.target === e.currentTarget) {
                  closeModal();
                }
              }}
            >
              <animated.div
                style={{
                  opacity: styles.opacity,
                  transform: styles.transform,
                  transformOrigin: "top center",
                }}
                className={twMerge(
                  "w-full max-w-2xl rounded-2xl border shadow-2xl overflow-hidden flex flex-col",
                  isDay
                    ? "bg-white border-neutral-200 text-neutral-900"
                    : "bg-[#161618] border-zinc-800 text-zinc-100"
                )}
              >
        {/* Search Input Header */}
        <div
          className={twMerge(
            "flex items-center gap-3 px-4 py-3.5 border-b",
            isDay ? "border-neutral-200" : "border-zinc-800"
          )}
        >
          <Search
            size={18}
            className={twMerge("shrink-0", isDay ? "text-neutral-500" : "text-zinc-400")}
          />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder={t("globalSearch.placeholder")}
            aria-label={t("globalSearch.placeholder")}
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            className={twMerge(
              "w-full bg-transparent text-sm outline-none",
              isDay
                ? "text-neutral-900 placeholder:text-neutral-500"
                : "text-zinc-100 placeholder:text-zinc-500"
            )}
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              aria-label={t("globalSearch.clearSearch")}
              title={t("globalSearch.clearSearch")}
              className={twMerge(
                "p-1 rounded-md transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent",
                isDay
                  ? "text-neutral-500 hover:text-neutral-800 hover:bg-neutral-100"
                  : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800"
              )}
            >
              <X size={15} />
            </button>
          )}
          <kbd
            className={twMerge(
              "hidden sm:inline-flex items-center px-1.5 py-0.5 text-[11px] font-medium rounded border shrink-0",
              isDay
                ? "bg-neutral-100 border-neutral-200 text-neutral-600"
                : "bg-zinc-900 border-zinc-700 text-zinc-400"
            )}
          >
            Esc
          </kbd>
        </div>

        {/* Results Area */}
        <div className="max-h-[58vh] overflow-y-auto py-2">
          {!query.trim() ? (
            <div
              className={twMerge(
                "px-6 py-12 text-center text-sm",
                isDay ? "text-neutral-500" : "text-zinc-400"
              )}
            >
              {t("globalSearch.initialState")}
            </div>
          ) : isSearching && groups.length === 0 ? (
            <div
              className={twMerge(
                "px-6 py-12 text-center text-sm",
                isDay ? "text-neutral-500" : "text-zinc-400"
              )}
            >
              {t("globalSearch.searching")}
            </div>
          ) : groups.length === 0 ? (
            <div
              className={twMerge(
                "px-6 py-12 text-center text-sm",
                isDay ? "text-neutral-500" : "text-zinc-400"
              )}
            >
              {t("globalSearch.noResults")}
            </div>
          ) : (
            <div className="flex flex-col gap-y-2 px-2">
              {groups.map(group => {
                const extraCount = group.totalMatches - group.matches.length;
                return (
                  <div key={group.relativePath} className="flex flex-col">
                    {/* Group Header */}
                    <button
                      type="button"
                      onClick={() => {
                        if (group.matches[0]) {
                          void handleSelectMatch(group.matches[0]);
                        }
                      }}
                      className={twMerge(
                        "w-full flex items-center justify-between gap-2 px-2.5 pt-2 pb-1 text-left rounded-md transition-colors cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-accent",
                        isDay ? "hover:bg-neutral-100/70" : "hover:bg-zinc-800/40"
                      )}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <FileText
                          size={14}
                          className={twMerge(
                            "shrink-0",
                            isDay ? "text-accent-text" : "text-accent"
                          )}
                        />
                        <span className="text-xs font-semibold truncate">
                          {group.displayTitle}
                        </span>
                        {group.displayFolder && (
                          <span
                            className={twMerge(
                              "inline-flex items-center gap-1 text-[11px] truncate",
                              isDay ? "text-neutral-500" : "text-zinc-400"
                            )}
                          >
                            <Folder size={11} className="shrink-0" />
                            <span className="truncate">{group.displayFolder}</span>
                          </span>
                        )}
                      </div>
                      {extraCount > 0 && (
                        <span
                          className={twMerge(
                            "text-[11px] shrink-0",
                            isDay ? "text-neutral-500" : "text-zinc-400"
                          )}
                        >
                          {t("globalSearch.moreMatches", { count: extraCount })}
                        </span>
                      )}
                    </button>

                    {/* Group Matches */}
                    {group.matches.map(match => {
                      const itemIndex = runningIndex++;
                      const isActive = itemIndex === activeIndex;
                      const { before, match: highlighted, after } = splitSnippetByCharOffsets(
                        match.snippet,
                        match.matchStart,
                        match.matchEnd
                      );

                      return (
                        <button
                          key={`${match.relativePath}:${match.lineNumber}:${itemIndex}`}
                          ref={el => {
                            rowRefs.current[itemIndex] = el;
                          }}
                          type="button"
                          onMouseEnter={() => setActiveIndex(itemIndex)}
                          onClick={() => void handleSelectMatch(match)}
                          className={twMerge(
                            "w-full flex items-baseline gap-3 px-2.5 py-2 rounded-lg text-left transition-colors cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-accent",
                            isActive
                              ? isDay
                                ? "bg-accent-subtle text-neutral-900"
                                : "bg-accent/15 text-zinc-100"
                              : isDay
                                ? "text-neutral-700 hover:bg-neutral-100"
                                : "text-zinc-300 hover:bg-zinc-800/70"
                          )}
                        >
                          <span
                            className={twMerge(
                              "shrink-0 w-10 text-right font-mono text-[11px] tabular-nums",
                              isActive
                                ? isDay
                                  ? "text-accent-text font-semibold"
                                  : "text-accent font-semibold"
                                : isDay
                                  ? "text-neutral-500"
                                  : "text-zinc-500"
                            )}
                          >
                            {match.lineNumber === 0
                              ? t("globalSearch.titleMatch")
                              : `L${match.lineNumber}`}
                          </span>
                          <span className="text-xs sm:text-[13px] truncate min-w-0 leading-relaxed">
                            {before}
                            {highlighted ? (
                              <mark
                                className={twMerge(
                                  "rounded-[2px] px-0.5 font-semibold bg-transparent",
                                  isDay
                                    ? "bg-accent/25 text-accent-text"
                                    : "bg-accent/25 text-accent"
                                )}
                              >
                                {highlighted}
                              </mark>
                            ) : null}
                            {after}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer Hints */}
        <div
          className={twMerge(
            "flex items-center justify-end gap-4 px-4 py-2 border-t text-[11px]",
            isDay
              ? "border-neutral-200 bg-neutral-50 text-neutral-500"
              : "border-zinc-800 bg-zinc-900/50 text-zinc-400"
          )}
        >
          <span>{t("globalSearch.navigateHint")}</span>
          <span>{t("globalSearch.openHint")}</span>
          <span>{t("globalSearch.closeHint")}</span>
        </div>
              </animated.div>
            </animated.div>
          );
        })()
    ),
    document.body
  );
}

export default GlobalSearchModal;
