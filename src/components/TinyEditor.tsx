import { useRef, useEffect, useLayoutEffect, useCallback, useState, useMemo, memo } from "react";
import type {
  CSSProperties,
  ChangeEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { readText as readClipboardText, writeText as writeClipboardText } from "@tauri-apps/plugin-clipboard-manager";
import { twMerge } from "tailwind-merge";
import usePreferences from "../hooks/usePreferences.ts";
import useFile from "../hooks/useFile.ts";
import { useSpellcheck } from "../hooks/useSpellcheck.ts";
import { useTextToSpeech } from "../hooks/useTextToSpeech.ts";
import { useVoiceDictation } from "../hooks/useVoiceDictation.ts";
import useStorage from "../hooks/useStorage.ts";
import SearchReplaceModal, { type SearchState } from "./SearchReplaceModal.tsx";
import SpellcheckPopover, { type SpellcheckPopoverState } from "./SpellcheckPopover.tsx";
import WikiLinkPopover, { type WikiLinkPopoverState } from "./WikiLinkPopover.tsx";
import Modal from "./Modal.tsx";
import EditorToolsPopover from "./EditorToolsPopover.tsx";
import { fileStore } from "../store/fileStore.ts";
import { getActiveWorkspaceEpoch } from "../store/workspaceStore.ts";
import { flushActiveEditors } from "../utils/editorPersistence.ts";
import { useToastStore } from "../store/toastStore.ts";
import { configStore } from "../store/configStore.ts";
import {
  computeDictationRangeReplacement,
  getVoiceErrorI18nKey,
  isVoiceToggleShortcut,
  type DictationAnchor,
} from "../utils/voiceDictation.ts";
import { editorDebug } from "../utils/editorDebug.ts";
import { navigation, notification, themes } from "../utils/helpers.ts";
import { getFileDirectory, isMarkdownFile, noteTitle } from "../utils/noteName.ts";
import {
  commitVisibleName,
  resolveNewNotePhysicalPath,
  validateVisibleEntryName,
} from "../utils/visibleNameOps.ts";
import { displayNoteLabel } from "../utils/visibleNames.ts";
import { computeLineAndMatchRange } from "../utils/globalSearch.ts";
import {
  adjustWikiLinksForEdit,
  buildActiveWikiLinkDisplaySpans,
  detectOpenWikiLink,
  extractWikiLinks,
  findActiveWikiLinkAtOffset,
  parseMarkdownWithWikiLinks,
  resolveWikiLinkTarget,
  searchWikiLinkCandidates,
  serializeWikiLinks,
  type ActiveWikiLink,
  type WikiLinkCandidate,
} from "../utils/wikiLinks.ts";
import {
  buildParagraphSegments,
  findSpellErrorAtOffset,
  replaceAllExactWordOccurrences,
  countExactWordOccurrences,
  type SpellError,
} from "../utils/spellcheck.ts";
import { PAGES } from "../utils/consts.ts";
import { scrollDebug, snapshotScrollState } from "../utils/scrollDebug.ts";
import { clearCaretParticles, isTextInsertionChange, prefersReducedMotion, spawnCaretParticles } from "../utils/caretParticles.ts";
import {
  computeCaretParticleCoords,
  createCaretMeasureCache,
  invalidateCaretMeasureCache,
  measureCaretIncremental,
} from "../utils/caretMeasure.ts";
import MarkdownPreview from "./MarkdownPreview.tsx";
import { useTranslation } from "../i18n/index.ts";
import type { Component } from "../utils/types.ts";

async function writeSystemClipboard(text: string): Promise<void> {
  try {
    await writeClipboardText(text);
    return;
  } catch {}
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text).catch(() => {});
  }
}

async function readSystemClipboard(): Promise<string> {
  try {
    return await readClipboardText();
  } catch {}
  if (navigator.clipboard?.readText) {
    return await navigator.clipboard.readText().catch(() => "");
  }
  return "";
}

interface TinyEditorProps {
  content: string;
  onContentChange: (content: string) => void;
  initialCaretPos?: number;
  initialCaretEnd?: number;
  readOnly?: boolean;
  fileName?: string;
}

function scrollTextareaToOffset(textarea: HTMLTextAreaElement, offset: number): void {
  const style = window.getComputedStyle(textarea);
  const mirror = document.createElement("div");
  mirror.style.position = "absolute";
  mirror.style.top = "-9999px";
  mirror.style.left = "-9999px";
  mirror.style.visibility = "hidden";
  mirror.style.pointerEvents = "none";
  mirror.style.whiteSpace = "pre-wrap";
  mirror.style.wordWrap = "break-word";
  mirror.style.overflowWrap = "break-word";
  mirror.style.boxSizing = "border-box";
  mirror.style.width = `${textarea.clientWidth}px`;
  mirror.style.fontFamily = style.fontFamily;
  mirror.style.fontSize = style.fontSize;
  mirror.style.lineHeight = style.lineHeight;
  mirror.style.letterSpacing = style.letterSpacing;
  mirror.style.paddingLeft = style.paddingLeft;
  mirror.style.paddingRight = style.paddingRight;
  mirror.style.paddingTop = style.paddingTop;
  mirror.textContent = textarea.value.slice(0, Math.max(0, offset));

  const marker = document.createElement("span");
  marker.textContent = "|";
  mirror.appendChild(marker);
  document.body.appendChild(mirror);
  const topOffset = marker.offsetTop;
  mirror.remove();

  const targetScroll = Math.max(0, topOffset - textarea.clientHeight / 3);
  textarea.scrollTop = targetScroll;
  textarea.dispatchEvent(new Event("scroll"));
}

function getParagraphRange(
  text: string,
  selStart: number,
  selEnd: number
): { startIdx: number; endIdx: number } {
  if (!text) return { startIdx: 0, endIdx: 0 };

  const selMin = Math.min(selStart, selEnd);
  const selMax = Math.max(selStart, selEnd);
  const selEndChar = selMax > selMin ? selMax - 1 : selMin;

  let sIdx = 0;
  let eIdx = 0;
  let paraIdx = 0;
  let lineStart = 0;

  while (true) {
    const nlIdx = text.indexOf("\n", lineStart);
    const isLast = nlIdx === -1;
    const lineEnd = isLast ? text.length : nlIdx;

    if (
      selMin >= lineStart &&
      (isLast ? selMin <= lineEnd : selMin <= lineEnd)
    ) {
      sIdx = paraIdx;
    }
    if (
      selEndChar >= lineStart &&
      (isLast ? selEndChar <= lineEnd : selEndChar <= lineEnd)
    ) {
      eIdx = paraIdx;
    }

    if (isLast) break;
    lineStart = nlIdx + 1;
    paraIdx += 1;
  }

  return {
    startIdx: Math.max(0, Math.min(sIdx, paraIdx)),
    endIdx: Math.max(0, Math.min(eIdx, paraIdx)),
  };
}

function TinyEditor({
  content: rawContent,
  onContentChange,
  initialCaretPos,
  initialCaretEnd,
  readOnly = false,
  fileName,
}: TinyEditorProps): Component {
  const { t } = useTranslation();
  const isMarkdown = isMarkdownFile(fileName);
  const [viewMode, setViewMode] = useState<"text" | "preview">("text");
  const isPreview = isMarkdown && viewMode === "preview";
  const previewRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null),
    displayRef = useRef<HTMLDivElement>(null),
    mirrorRef = useRef<HTMLDivElement | null>(null),
    caretMirrorRef = useRef<HTMLDivElement | null>(null),
    caretMeasureCacheRef = useRef(createCaretMeasureCache()),
    particlesLayerRef = useRef<HTMLDivElement | null>(null),
    pendingParticlesRef = useRef<boolean>(false),
    savedTextStateRef = useRef<{
      selectionStart: number;
      selectionEnd: number;
      selectionDirection: "forward" | "backward" | "none";
      scrollTop: number;
    } | null>(null),
    previewInitialScrollRef = useRef<number>(0),
    caretHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null),
    keepCaretVisibleRef = useRef<boolean>(false),
    contentRef = useRef<string>(rawContent),
    rafIdRef = useRef<number | null>(null),
    caretRafRef = useRef<number | null>(null),
    suppressKeepCaretCenteredRef = useRef<boolean>(false),
    spellPopoverRequestRef = useRef<number>(0),
    scrollThumbRef = useRef<HTMLDivElement | null>(null),
    scrollTrackRef = useRef<HTMLDivElement | null>(null),
    targetScrollTopRef = useRef<number>(0),
    smoothScrollRafRef = useRef<number | null>(null),
    isDraggingThumbRef = useRef<boolean>(false),
    dragStartYRef = useRef<number>(0),
    dragStartScrollTopRef = useRef<number>(0),
    { goTo } = navigation(),
    { isDay } = themes(),
    { myFontSize, myAlign, mySpacing, myParagraphFocus, myFontValue, myScrollSpeed, myCaretParticles, mySpellcheckMode } = usePreferences(),
    [fontSizeOverride, setFontSizeOverride] = useState<string | null>(null),
    fontSize: string = fontSizeOverride ?? myFontSize(),
    fontClass: string = myFontValue(),
    textAlign: string = myAlign(),
    letterSpacing: number = mySpacing(),
    isParagraphFocus: boolean = myParagraphFocus(),
    isCaretParticlesEnabled: boolean = myCaretParticles(),
    scrollSpeed: number = myScrollSpeed(),
    spellcheckMode = mySpellcheckMode(),
    [{ startIdx, endIdx }, setActiveParaRange] = useState<{
      startIdx: number;
      endIdx: number;
    }>({ startIdx: 0, endIdx: 0 }),
    [isSearchOpen, setIsSearchOpen] = useState<boolean>(false),
    [searchState, setSearchState] = useState<SearchState | null>(null),
    [spellcheckPopover, setSpellcheckPopover] = useState<SpellcheckPopoverState | null>(null),
    [wikiLinkPopover, setWikiLinkPopover] = useState<WikiLinkPopoverState | null>(null),
    [wikiLinkActiveIndex, setWikiLinkActiveIndex] = useState<number>(0),
    [pendingCreateLinkTarget, setPendingCreateLinkTarget] = useState<string | null>(null),
    [isCreatingLinkedNote, setIsCreatingLinkedNote] = useState<boolean>(false),
    [docState, setDocState] = useState<{ cleanText: string; links: ActiveWikiLink[] }>(() =>
      parseMarkdownWithWikiLinks(rawContent)
    ),
    [isCaretHiddenWhileTyping, setIsCaretHiddenWhileTyping] = useState<boolean>(false);

  const content = docState.cleanText;
  const docStateRef = useRef(docState);
  docStateRef.current = docState;
  const lastEmittedRawRef = useRef<string>(rawContent);
  const pendingWikiInsertRef = useRef<ActiveWikiLink | null>(null);
  const mouseDownPointRef = useRef<{ x: number; y: number } | null>(null);

  const workspaceFiles = fileStore(state => state.files);
  const setSelectedFile = fileStore(state => state.setSelectedFile);
  const { readFile, createFile } = useFile();
  const updateWikiLinkPopoverRef = useRef<(text: string, start: number, end?: number) => void>(() => {});

  const stopTtsRef = useRef<() => Promise<void>>(async () => {});
  const ttsStatusForEditRef = useRef<string>("idle");

  const emitCleanState = useCallback(
    (nextCleanText: string, nextLinks: ActiveWikiLink[]) => {
      if (ttsStatusForEditRef.current !== "idle") {
        void stopTtsRef.current();
      }
      const nextState = { cleanText: nextCleanText, links: nextLinks };
      docStateRef.current = nextState;
      setDocState(nextState);
      const nextRaw = serializeWikiLinks(nextCleanText, nextLinks);
      lastEmittedRawRef.current = nextRaw;
      onContentChange(nextRaw);
    },
    [onContentChange]
  );

  const {
    isSpellcheckActive,
    spellErrors,
    addToPersonalDictionary,
    ignoreThisOccurrence,
    ignoreAllOccurrences,
    getSuggestions,
  } = useSpellcheck({
    content: docState.cleanText,
    fileName,
    mode: spellcheckMode,
    disabled: readOnly || isPreview,
  });

  const {
    isAvailable: ttsAvailable,
    models: ttsModels,
    loadingModels: ttsLoadingModels,
    selectedVoiceId: ttsSelectedVoiceId,
    setSelectedVoiceId: setTtsSelectedVoiceId,
    rate: ttsRate,
    setRate: setTtsRate,
    status: ttsStatus,
    activeRange: ttsActiveRange,
    speak: speakTts,
    pause: pauseTts,
    resume: resumeTts,
    stop: stopTts,
  } = useTextToSpeech();

  const ttsStatusRef = useRef(ttsStatus);
  useEffect(() => {
    ttsStatusRef.current = ttsStatus;
    ttsStatusForEditRef.current = ttsStatus;
  }, [ttsStatus]);

  useEffect(() => {
    stopTtsRef.current = stopTts;
  }, [stopTts]);

  contentRef.current = docState.cleanText;

  const stopSmoothScroll = useCallback(() => {
    if (smoothScrollRafRef.current !== null) {
      cancelAnimationFrame(smoothScrollRafRef.current);
      smoothScrollRafRef.current = null;
    }
  }, []);

  useEffect(() => {
    const particlesLayer = particlesLayerRef.current;
    const caretCache = caretMeasureCacheRef.current;
    return () => {
      if (wordTimerRef.current) {
        clearTimeout(wordTimerRef.current);
        wordTimerRef.current = null;
      }
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      if (caretRafRef.current !== null) {
        cancelAnimationFrame(caretRafRef.current);
        caretRafRef.current = null;
      }
      if (smoothScrollRafRef.current !== null) {
        cancelAnimationFrame(smoothScrollRafRef.current);
        smoothScrollRafRef.current = null;
      }
      if (mirrorRef.current) {
        mirrorRef.current.remove();
        mirrorRef.current = null;
      }
      if (caretMirrorRef.current) {
        caretMirrorRef.current.remove();
        caretMirrorRef.current = null;
      }
      invalidateCaretMeasureCache(caretCache);
      pendingParticlesRef.current = false;
      if (caretHideTimerRef.current !== null) {
        clearTimeout(caretHideTimerRef.current);
        caretHideTimerRef.current = null;
      }
      if (particlesLayer) {
        clearCaretParticles(particlesLayer);
      }
      document.body.classList.remove("is-typing");
    };
  }, []);

  useEffect(() => {
    if (!isCaretParticlesEnabled) {
      pendingParticlesRef.current = false;
      clearCaretParticles(particlesLayerRef.current);
    }
  }, [isCaretParticlesEnabled]);

  const isSearchActive = searchState !== null && searchState.query.trim().length > 0;
  const needsDisplayLayer =
    isParagraphFocus ||
    isSearchActive ||
    isSpellcheckActive ||
    docState.links.length > 0 ||
    ttsActiveRange !== null;

  const paragraphs = useMemo(
    () => (needsDisplayLayer ? docState.cleanText.split("\n") : []),
    [needsDisplayLayer, docState.cleanText]
  );

  const paragraphStartIndices = useMemo(() => {
    if (!needsDisplayLayer) return [];
    const indices: number[] = [];
    let charCounter = 0;
    for (let i = 0; i < paragraphs.length; i++) {
      indices.push(charCounter);
      charCounter += paragraphs[i].length + 1;
    }
    return indices;
  }, [needsDisplayLayer, paragraphs]);

  const wikiLinkDisplaySpans = useMemo(
    () => buildActiveWikiLinkDisplaySpans(docState.links),
    [docState.links]
  );

  const renderParagraphContent = useCallback(
    (p: string, paraStartChar: number) => {
      if (!p) return "";

      const searchInput =
        searchState && searchState.query && searchState.matchIndices.length > 0
          ? {
              queryLength: searchState.query.length,
              matchIndices: searchState.matchIndices,
              currentIndex: searchState.currentIndex,
            }
          : null;

      const segments = buildParagraphSegments(
        p,
        paraStartChar,
        searchInput,
        isSpellcheckActive ? spellErrors : [],
        wikiLinkDisplaySpans,
        ttsActiveRange
      );

      if (!segments) return p;

      return segments.map((seg, idx) => {
        if (!seg.search && !seg.spellError && !seg.wikiLink && !seg.ttsActive) {
          return seg.text;
        }

        const searchClass =
          seg.search === "active"
            ? "bg-accent text-ink rounded-sm"
            : seg.search === "inactive"
              ? isDay
                ? "bg-accent-subtle text-accent-text rounded-sm"
                : "bg-accent/25 text-accent rounded-sm"
              : "";

        const ttsClass =
          seg.ttsActive && !seg.search
            ? isDay
              ? "bg-accent-subtle text-text-primary rounded-sm"
              : "bg-accent/20 rounded-sm"
            : "";

        const spellClass = seg.spellError ? "editor-spell-error" : "";

        const wikiClass = seg.wikiLink
          ? isDay
            ? "text-accent-text underline decoration-accent-text/45 underline-offset-4 cursor-pointer"
            : "text-accent underline decoration-accent/50 underline-offset-4 cursor-pointer"
          : "";

        const wikiAttrs = seg.wikiLink
          ? { "data-wikilink-target": seg.wikiLink.target }
          : {};
        const ttsAttrs = seg.ttsActive ? { "data-tts-active": "true" } : {};

        if (seg.search) {
          return (
            <mark
              key={idx}
              {...wikiAttrs}
              {...ttsAttrs}
              className={twMerge(searchClass, spellClass, wikiClass, "inline")}
            >
              {seg.text}
            </mark>
          );
        }

        return (
          <span
            key={idx}
            {...wikiAttrs}
            {...ttsAttrs}
            className={twMerge(ttsClass, spellClass, wikiClass)}
          >
            {seg.text}
          </span>
        );
      });
    },
    [isDay, searchState, isSpellcheckActive, spellErrors, wikiLinkDisplaySpans, ttsActiveRange]
  );

  const updateScrollThumb = useCallback(() => {
    const textarea = textareaRef.current;
    const thumb = scrollThumbRef.current;
    if (!textarea || !thumb) return;

    const clientH = textarea.clientHeight;
    const scrollH = textarea.scrollHeight;

    if (scrollH <= clientH + 2) {
      thumb.style.opacity = "0";
      thumb.style.pointerEvents = "none";
      return;
    }

    thumb.style.opacity = "";
    thumb.style.pointerEvents = "auto";
    const rawHeight = (clientH / scrollH) * clientH;
    const thumbHeight = Math.max(36, Math.min(clientH - 20, rawHeight));
    const maxScroll = scrollH - clientH;
    const ratio = maxScroll > 0 ? textarea.scrollTop / maxScroll : 0;
    const clampedRatio = Math.max(0, Math.min(1, ratio));
    const maxThumbTop = clientH - thumbHeight - 8;
    const thumbTop = 4 + clampedRatio * maxThumbTop;

    thumb.style.height = `${thumbHeight}px`;
    thumb.style.transform = `translate3d(0, ${thumbTop}px, 0)`;
  }, []);

  const syncScrollPos = useCallback(() => {
    const textarea = textareaRef.current;
    const display = displayRef.current;
    if (!textarea || !display) return;
    if (textarea.scrollLeft !== 0) {
      textarea.scrollLeft = 0;
    }
    if (display.scrollLeft !== textarea.scrollLeft) {
      display.scrollLeft = textarea.scrollLeft;
    }
    if (display.scrollTop !== textarea.scrollTop) {
      display.scrollTop = textarea.scrollTop;
    }
    updateScrollThumb();
  }, [updateScrollThumb]);

  useLayoutEffect(() => {
    if (isPreview) return;
    syncScrollPos();
  }, [content, fontSize, fontClass, textAlign, letterSpacing, isSpellcheckActive, isPreview, syncScrollPos]);

  useEffect(() => {
    updateScrollThumb();
    window.addEventListener("resize", updateScrollThumb);
    return () => window.removeEventListener("resize", updateScrollThumb);
  }, [updateScrollThumb, content]);

  const handleThumbPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    stopSmoothScroll();
    const textarea = textareaRef.current;
    if (!textarea) return;

    isDraggingThumbRef.current = true;
    dragStartYRef.current = e.clientY;
    dragStartScrollTopRef.current = textarea.scrollTop;
    e.currentTarget.setPointerCapture(e.pointerId);
  }, [stopSmoothScroll]);

  const handleThumbPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDraggingThumbRef.current) return;
    const textarea = textareaRef.current;
    if (!textarea) return;

    const clientH = textarea.clientHeight;
    const scrollH = textarea.scrollHeight;
    const maxScroll = scrollH - clientH;
    if (maxScroll <= 0) return;

    const rawHeight = (clientH / scrollH) * clientH;
    const thumbHeight = Math.max(36, Math.min(clientH - 20, rawHeight));
    const maxThumbTop = clientH - thumbHeight - 8;
    if (maxThumbTop <= 0) return;

    const deltaY = e.clientY - dragStartYRef.current;
    const scrollDelta = deltaY * (maxScroll / maxThumbTop);
    textarea.scrollTop = Math.max(0, Math.min(maxScroll, dragStartScrollTopRef.current + scrollDelta));
    syncScrollPos();
  }, [syncScrollPos]);

  const handleThumbPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (isDraggingThumbRef.current) {
      isDraggingThumbRef.current = false;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    }
  }, []);

  const handleTrackClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target === scrollThumbRef.current) return;
    stopSmoothScroll();
    const textarea = textareaRef.current;
    const track = scrollTrackRef.current;
    if (!textarea || !track) return;

    const rect = track.getBoundingClientRect();
    const clickY = e.clientY - rect.top;
    const clientH = textarea.clientHeight;
    const scrollH = textarea.scrollHeight;
    const maxScroll = scrollH - clientH;
    if (maxScroll <= 0) return;

    const rawHeight = (clientH / scrollH) * clientH;
    const thumbHeight = Math.max(36, Math.min(clientH - 20, rawHeight));
    const targetTop = clickY - thumbHeight / 2;
    const maxThumbTop = clientH - thumbHeight - 8;
    const ratio = Math.max(0, Math.min(1, targetTop / maxThumbTop));

    textarea.scrollTop = ratio * maxScroll;
    syncScrollPos();
  }, [stopSmoothScroll, syncScrollPos]);

  const updateCaretState = useCallback(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    if (isParagraphFocus) {
      const nextRange = getParagraphRange(
        textarea.value,
        textarea.selectionStart,
        textarea.selectionEnd
      );
      editorDebug.log("STATE", "updateCaretState", {
        selStart: textarea.selectionStart,
        selEnd: textarea.selectionEnd,
        nextRange,
      });
      setActiveParaRange((prev) =>
        prev.startIdx === nextRange.startIdx && prev.endIdx === nextRange.endIdx
          ? prev
          : nextRange
      );
    }
    syncScrollPos();
  }, [isParagraphFocus, syncScrollPos]);

  const handleViewModeChange = useCallback(
    (nextMode: "text" | "preview") => {
      if (nextMode === viewMode) return;

      if (nextMode === "preview") {
        const textarea = textareaRef.current;
        if (textarea) {
          savedTextStateRef.current = {
            selectionStart: textarea.selectionStart,
            selectionEnd: textarea.selectionEnd,
            selectionDirection: textarea.selectionDirection ?? "none",
            scrollTop: textarea.scrollTop,
          };
        }
        if (isSearchOpen) {
          setIsSearchOpen(false);
        }
      }

      const sourceEl = viewMode === "text" ? textareaRef.current : previewRef.current;
      const maxSourceScroll = sourceEl
        ? Math.max(0, sourceEl.scrollHeight - sourceEl.clientHeight)
        : 0;
      const scrollRatio =
        sourceEl && maxSourceScroll > 0 ? sourceEl.scrollTop / maxSourceScroll : 0;
      const previewScrolled =
        nextMode === "text" &&
        previewRef.current !== null &&
        Math.abs(previewRef.current.scrollTop - previewInitialScrollRef.current) > 2;

      setViewMode(nextMode);

      requestAnimationFrame(() => {
        const targetEl = nextMode === "text" ? textareaRef.current : previewRef.current;
        if (!targetEl) return;

        if (nextMode === "preview") {
          const maxTargetScroll = Math.max(0, targetEl.scrollHeight - targetEl.clientHeight);
          targetEl.scrollTop = Math.round(scrollRatio * maxTargetScroll);
          previewInitialScrollRef.current = targetEl.scrollTop;
          return;
        }

        const textarea = targetEl as HTMLTextAreaElement;
        const saved = savedTextStateRef.current;
        const maxTargetScroll = Math.max(0, textarea.scrollHeight - textarea.clientHeight);
        textarea.scrollTop =
          !previewScrolled && saved
            ? Math.min(maxTargetScroll, saved.scrollTop)
            : Math.round(scrollRatio * maxTargetScroll);
        targetScrollTopRef.current = textarea.scrollTop;
        syncScrollPos();
        textarea.focus({ preventScroll: true });
        if (saved) {
          const maxIdx = textarea.value.length;
          textarea.setSelectionRange(
            Math.min(saved.selectionStart, maxIdx),
            Math.min(saved.selectionEnd, maxIdx),
            saved.selectionDirection
          );
        }
        updateCaretState();
      });
    },
    [viewMode, isSearchOpen, syncScrollPos, updateCaretState]
  );

  const keepCaretCentered = useCallback(() => {
    if (suppressKeepCaretCenteredRef.current) {
      return;
    }
    if (caretRafRef.current !== null) {
      cancelAnimationFrame(caretRafRef.current);
    }

    caretRafRef.current = requestAnimationFrame(() => {
      caretRafRef.current = null;
      const textarea = textareaRef.current;
      if (!textarea) return;

      const position =
        textarea.selectionDirection === "backward"
          ? textarea.selectionStart
          : textarea.selectionEnd;
      const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
      const layoutKey = `${textarea.clientWidth}|${fontSize}|${fontClass}|${textAlign}|${letterSpacing}|${dpr}`;

      const measurement = measureCaretIncremental(
        textarea,
        position,
        layoutKey,
        caretMirrorRef,
        caretMeasureCacheRef.current
      );

      const targetCenterY = (textarea.clientHeight - measurement.lineHeight) / 2;
      const targetScrollTop = Math.max(
        0,
        Math.round(measurement.caretTop - targetCenterY)
      );

      if (Math.abs(textarea.scrollTop - targetScrollTop) > 1) {
        stopSmoothScroll();
        targetScrollTopRef.current = targetScrollTop;
        textarea.scrollTop = targetScrollTop;
      }

      syncScrollPos();

      if (pendingParticlesRef.current) {
        pendingParticlesRef.current = false;
        const layer = particlesLayerRef.current;
        if (layer && !prefersReducedMotion()) {
          const { x, y } = computeCaretParticleCoords(measurement, textarea.scrollTop);
          if (y >= 0 && y <= textarea.clientHeight) {
            spawnCaretParticles(layer, x, y, isDay);
          }
        }
      }
    });
  }, [syncScrollPos, stopSmoothScroll, isDay, fontSize, fontClass, textAlign, letterSpacing]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;

    const handleScroll = () => {
      if (displayRef.current && displayRef.current.scrollTop !== el.scrollTop) {
        displayRef.current.scrollTop = el.scrollTop;
      }
    };

    el.addEventListener("scroll", handleScroll, { passive: true });
    window.addEventListener("resize", handleScroll, { passive: true });
    handleScroll();

    return () => {
      el.removeEventListener("scroll", handleScroll);
      window.removeEventListener("resize", handleScroll);
    };
  }, []);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;

    targetScrollTopRef.current = el.scrollTop;

    const handleWheel = (e: WheelEvent) => {
      // No interferir con zoom (Ctrl+rueda), eventos no cancelables o
      // desplazamiento puramente horizontal.
      if (e.ctrlKey) return;
      if (typeof e.cancelable === "boolean" && !e.cancelable) return;
      if (e.deltaY === 0) return;
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;

      const maxScroll = el.scrollHeight - el.clientHeight;
      if (maxScroll <= 0) return;

      let delta = e.deltaY;
      if (e.deltaMode === 1) {
        delta *= 65; // Modo líneas: ~2 líneas de texto por muesca
      } else if (e.deltaMode === 2) {
        delta *= el.clientHeight * 0.8;
      } else {
        delta *= 2.0; // Modo píxeles: ritmo ágil y estándar de navegación
      }

      delta *= scrollSpeed;

      // Si ya está en los topes y se gira en esa dirección, permitir comportamiento nativo
      if ((el.scrollTop <= 0 && delta < 0) || (el.scrollTop >= maxScroll && delta > 0)) {
        return;
      }

      e.preventDefault();

      // Sincronizar si hubo saltos externos
      if (Math.abs(targetScrollTopRef.current - el.scrollTop) > 80) {
        targetScrollTopRef.current = el.scrollTop;
      }

      targetScrollTopRef.current = Math.max(0, Math.min(maxScroll, targetScrollTopRef.current + delta));

      if (smoothScrollRafRef.current === null) {
        const step = () => {
          const textarea = textareaRef.current;
          if (!textarea) {
            smoothScrollRafRef.current = null;
            return;
          }

          const diff = targetScrollTopRef.current - textarea.scrollTop;

          if (Math.abs(diff) < 0.5) {
            textarea.scrollTop = targetScrollTopRef.current;
            syncScrollPos();
            smoothScrollRafRef.current = null;
            return;
          }

          // Interpolación suave y más ágil (lerp factor 0.22)
          textarea.scrollTop += diff * 0.22;
          syncScrollPos();

          smoothScrollRafRef.current = requestAnimationFrame(step);
        };

        smoothScrollRafRef.current = requestAnimationFrame(step);
      }
    };

    el.addEventListener("wheel", handleWheel, { passive: false });

    return () => {
      el.removeEventListener("wheel", handleWheel);
      if (smoothScrollRafRef.current !== null) {
        cancelAnimationFrame(smoothScrollRafRef.current);
        smoothScrollRafRef.current = null;
      }
    };
  }, [syncScrollPos, scrollSpeed]);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const display = displayRef.current;
    if (!display) return;

    const onTransRun = (e: TransitionEvent) => {
      editorDebug.log("TRANSITION", `run: ${(e.target as HTMLElement)?.className?.slice(0, 25)}`, {
        prop: e.propertyName,
        elapsed: e.elapsedTime,
      });
    };
    const onTransStart = (e: TransitionEvent) => {
      editorDebug.log("TRANSITION", `start: ${(e.target as HTMLElement)?.className?.slice(0, 25)}`, {
        prop: e.propertyName,
      });
    };
    const onTransCancel = (e: TransitionEvent) => {
      editorDebug.log("TRANSITION", `CANCEL: ${(e.target as HTMLElement)?.className?.slice(0, 25)}`, {
        prop: e.propertyName,
        elapsed: e.elapsedTime,
      });
    };
    const onTransEnd = (e: TransitionEvent) => {
      editorDebug.log("TRANSITION", `end: ${(e.target as HTMLElement)?.className?.slice(0, 25)}`, {
        prop: e.propertyName,
      });
    };

    display.addEventListener("transitionrun", onTransRun);
    display.addEventListener("transitionstart", onTransStart);
    display.addEventListener("transitioncancel", onTransCancel);
    display.addEventListener("transitionend", onTransEnd);

    return () => {
      display.removeEventListener("transitionrun", onTransRun);
      display.removeEventListener("transitionstart", onTransStart);
      display.removeEventListener("transitioncancel", onTransCancel);
      display.removeEventListener("transitionend", onTransEnd);
    };
  }, []);

  const dictationAnchorRef = useRef<DictationAnchor | null>(null);
  const isDictationMutatingRef = useRef<boolean>(false);
  const handleToggleDictationRef = useRef<() => Promise<void> | void>(() => {});

  const handleInteraction = useCallback(() => {
    if (!isDictationMutatingRef.current && dictationAnchorRef.current !== null) {
      if (textareaRef.current) {
        lastSnapshotRef.current.content = textareaRef.current.value;
      }
      dictationAnchorRef.current = null;
    }
    updateCaretState();
    if (!isTypingWordRef.current && textareaRef.current) {
      lastSnapshotRef.current.caretPos = textareaRef.current.selectionStart;
      lastSnapshotRef.current.scrollTop = textareaRef.current.scrollTop;
    }
    if (textareaRef.current) {
      updateWikiLinkPopoverRef.current(
        textareaRef.current.value,
        textareaRef.current.selectionStart ?? 0,
        textareaRef.current.selectionEnd ?? 0
      );
    }
  }, [updateCaretState]);

  const handleInteractionWithDebug = useCallback(
    (e: React.SyntheticEvent) => {
      editorDebug.log("EVENT", e.type, {
        selStart: textareaRef.current?.selectionStart,
        selEnd: textareaRef.current?.selectionEnd,
      });
      handleInteraction();
    },
    [handleInteraction]
  );

  const markTyping = useCallback(() => {
    window.__lastTypingTime = Date.now();
    if (!document.body.classList.contains("is-typing")) {
      document.body.classList.add("is-typing");
    }
  }, []);

  const handleKeyDown = useCallback(() => {
    markTyping();
  }, [markTyping]);

  const handleKeyUp = useCallback((e?: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    markTyping();
    updateCaretState();
    if (e && (e.ctrlKey || e.metaKey)) {
      return;
    }
    keepCaretCentered();
  }, [markTyping, updateCaretState, keepCaretCentered]);

  const { setItem } = useStorage();

  interface HistorySnapshot {
    content: string;
    links: ActiveWikiLink[];
    caretPos: number;
    scrollTop: number;
  }

  const undoStackRef = useRef<HistorySnapshot[]>([]);
  const redoStackRef = useRef<HistorySnapshot[]>([]);
  const lastSnapshotRef = useRef<HistorySnapshot>({
    content: docState.cleanText,
    links: docState.links,
    caretPos: typeof initialCaretPos === "number" ? initialCaretPos : 0,
    scrollTop: 0,
  });

  useEffect(() => {
    if (rawContent === lastEmittedRawRef.current) return;
    invalidateCaretMeasureCache(caretMeasureCacheRef.current);
    lastEmittedRawRef.current = rawContent;
    const parsed = parseMarkdownWithWikiLinks(rawContent);
    docStateRef.current = parsed;
    setDocState(parsed);
    lastSnapshotRef.current = {
      content: parsed.cleanText,
      links: parsed.links,
      caretPos: Math.min(lastSnapshotRef.current.caretPos, parsed.cleanText.length),
      scrollTop: lastSnapshotRef.current.scrollTop,
    };
  }, [rawContent]);
  const isTypingWordRef = useRef<boolean>(false);
  const wordTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const hasAppliedInitialCaret = useRef(false);

  useEffect(() => {
    if (hasAppliedInitialCaret.current) return;
    if (typeof initialCaretPos === "number") {
      hasAppliedInitialCaret.current = true;
      const applyCaret = () => {
        const textarea = textareaRef.current;
        if (!textarea) return;
        const maxLen = textarea.value.length;
        const start = Math.max(0, Math.min(initialCaretPos, maxLen));
        const end = typeof initialCaretEnd === "number"
          ? Math.max(start, Math.min(initialCaretEnd, maxLen))
          : start;
        textarea.focus({ preventScroll: true });
        textarea.setSelectionRange(start, end);
        scrollTextareaToOffset(textarea, start);
        targetScrollTopRef.current = textarea.scrollTop;
        updateCaretState();
        if (lastSnapshotRef.current) {
          lastSnapshotRef.current.caretPos = start;
          lastSnapshotRef.current.scrollTop = textarea.scrollTop;
        }
      };
      applyCaret();
      const raf = requestAnimationFrame(applyCaret);
      return () => cancelAnimationFrame(raf);
    }
  }, [initialCaretPos, initialCaretEnd, updateCaretState]);

  useEffect(() => {
    const handleJumpToLine = (event: Event) => {
      const detail = (event as CustomEvent<{ fileName: string; lineNumber: number; query: string }>).detail;
      if (!detail || detail.fileName !== fileName) return;
      if (isPreview) setViewMode("text");
      requestAnimationFrame(() => {
        const textarea = textareaRef.current;
        if (!textarea) return;
        const { start, end } = computeLineAndMatchRange(textarea.value, detail.lineNumber, detail.query);
        textarea.focus({ preventScroll: true });
        textarea.setSelectionRange(start, end);
        scrollTextareaToOffset(textarea, start);
        targetScrollTopRef.current = textarea.scrollTop;
        updateCaretState();
        if (lastSnapshotRef.current) {
          lastSnapshotRef.current.caretPos = start;
          lastSnapshotRef.current.scrollTop = textarea.scrollTop;
        }
      });
    };
    window.addEventListener("lyra:jump-to-line", handleJumpToLine);
    return () => window.removeEventListener("lyra:jump-to-line", handleJumpToLine);
  }, [fileName, isPreview, updateCaretState]);

  const handleUndo = useCallback(() => {
    if (wordTimerRef.current) {
      clearTimeout(wordTimerRef.current);
      wordTimerRef.current = null;
    }

    if (undoStackRef.current.length === 0) return;

    const currentState = docStateRef.current;
    const currentContent = currentState.cleanText;
    const textarea = textareaRef.current;
    const currentCaret = textarea ? textarea.selectionStart : currentContent.length;
    const currentScrollTop = textarea ? textarea.scrollTop : 0;

    redoStackRef.current.push({
      content: currentContent,
      links: currentState.links,
      caretPos: currentCaret,
      scrollTop: currentScrollTop,
    });
    if (redoStackRef.current.length > 100) {
      redoStackRef.current.shift();
    }

    const targetSnapshot = undoStackRef.current.pop()!;
    lastSnapshotRef.current = targetSnapshot;
    isTypingWordRef.current = false;

    invalidateCaretMeasureCache(caretMeasureCacheRef.current);
    emitCleanState(targetSnapshot.content, targetSnapshot.links);

    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
    }
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null;
      const el = textareaRef.current;
      if (!el) return;
      const targetCaret = Math.min(targetSnapshot.caretPos, targetSnapshot.content.length);
      el.setSelectionRange(targetCaret, targetCaret);
      if (targetSnapshot.scrollTop > 0) {
        stopSmoothScroll();
        targetScrollTopRef.current = targetSnapshot.scrollTop;
        el.scrollTop = targetSnapshot.scrollTop;
      }
      syncScrollPos();
      keepCaretCentered();
      setActiveParaRange(getParagraphRange(targetSnapshot.content, targetCaret, targetCaret));
    });
  }, [emitCleanState, syncScrollPos, keepCaretCentered, stopSmoothScroll]);

  const handleRedo = useCallback(() => {
    if (wordTimerRef.current) {
      clearTimeout(wordTimerRef.current);
      wordTimerRef.current = null;
    }

    if (redoStackRef.current.length === 0) return;

    const currentState = docStateRef.current;
    const currentContent = currentState.cleanText;
    const textarea = textareaRef.current;
    const currentCaret = textarea ? textarea.selectionStart : currentContent.length;
    const currentScrollTop = textarea ? textarea.scrollTop : 0;

    undoStackRef.current.push({
      content: currentContent,
      links: currentState.links,
      caretPos: currentCaret,
      scrollTop: currentScrollTop,
    });
    if (undoStackRef.current.length > 100) {
      undoStackRef.current.shift();
    }

    const targetSnapshot = redoStackRef.current.pop()!;
    lastSnapshotRef.current = targetSnapshot;
    isTypingWordRef.current = false;

    invalidateCaretMeasureCache(caretMeasureCacheRef.current);
    emitCleanState(targetSnapshot.content, targetSnapshot.links);

    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
    }
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null;
      const el = textareaRef.current;
      if (!el) return;
      const targetCaret = Math.min(targetSnapshot.caretPos, targetSnapshot.content.length);
      el.setSelectionRange(targetCaret, targetCaret);
      if (targetSnapshot.scrollTop > 0) {
        stopSmoothScroll();
        targetScrollTopRef.current = targetSnapshot.scrollTop;
        el.scrollTop = targetSnapshot.scrollTop;
      }
      syncScrollPos();
      keepCaretCentered();
      setActiveParaRange(getParagraphRange(targetSnapshot.content, targetCaret, targetCaret));
    });
  }, [emitCleanState, syncScrollPos, keepCaretCentered, stopSmoothScroll]);

  const getCaretScreenCoords = useCallback((position: number): { x: number; y: number } => {
    const textarea = textareaRef.current;
    if (!textarea) return { x: 40, y: 80 };

    const rect = textarea.getBoundingClientRect();
    const style = window.getComputedStyle(textarea);
    const lineHeight =
      parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.9;

    let mirror = mirrorRef.current;
    if (!mirror) {
      mirror = document.createElement("div");
      mirror.style.position = "absolute";
      mirror.style.top = "-9999px";
      mirror.style.left = "-9999px";
      mirror.style.visibility = "hidden";
      mirror.style.pointerEvents = "none";
      document.body.appendChild(mirror);
      mirrorRef.current = mirror;
    }

    mirror.style.whiteSpace = "pre-wrap";
    mirror.style.wordBreak = "break-word";
    mirror.style.overflowWrap = "break-word";
    mirror.style.fontVariantLigatures = "none";
    mirror.style.fontFeatureSettings = '"liga" 0, "clig" 0, "calt" 0';
    mirror.style.boxSizing = "border-box";
    mirror.style.width = `${textarea.clientWidth}px`;
    mirror.style.fontFamily = style.fontFamily;
    mirror.style.fontSize = style.fontSize;
    mirror.style.lineHeight = style.lineHeight;
    mirror.style.letterSpacing = style.letterSpacing;
    mirror.style.textAlign = style.textAlign;
    mirror.style.paddingLeft = style.paddingLeft;
    mirror.style.paddingRight = style.paddingRight;
    mirror.style.paddingTop = style.paddingTop;
    mirror.style.paddingBottom = style.paddingBottom;

    mirror.textContent = textarea.value.substring(0, position);
    const span = document.createElement("span");
    span.textContent = "\u200B";
    mirror.appendChild(span);

    const x = rect.left + span.offsetLeft - textarea.scrollLeft;
    const y = rect.top + span.offsetTop - textarea.scrollTop + lineHeight + 4;
    return { x, y };
  }, []);

  const preserveScrollAfterPaste = useCallback(
    (savedScrollTop: number, savedScrollLeft: number) => {
      invalidateCaretMeasureCache(caretMeasureCacheRef.current);
      requestAnimationFrame(() => {
        const textarea = textareaRef.current;
        if (!textarea) {
          suppressKeepCaretCenteredRef.current = false;
          return;
        }

        const position = textarea.selectionEnd ?? textarea.selectionStart ?? 0;
        const style = window.getComputedStyle(textarea);
        const lineHeight =
          parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.9;

        let mirror = mirrorRef.current;
        if (!mirror) {
          mirror = document.createElement("div");
          mirror.style.position = "absolute";
          mirror.style.top = "-9999px";
          mirror.style.left = "-9999px";
          mirror.style.visibility = "hidden";
          mirror.style.pointerEvents = "none";
          document.body.appendChild(mirror);
          mirrorRef.current = mirror;
        }

        mirror.style.whiteSpace = "pre-wrap";
        mirror.style.wordBreak = "break-word";
        mirror.style.overflowWrap = "break-word";
        mirror.style.fontVariantLigatures = "none";
        mirror.style.fontFeatureSettings = '"liga" 0, "clig" 0, "calt" 0';
        mirror.style.boxSizing = "border-box";
        mirror.style.width = `${textarea.clientWidth}px`;
        mirror.style.fontFamily = style.fontFamily;
        mirror.style.fontSize = style.fontSize;
        mirror.style.lineHeight = style.lineHeight;
        mirror.style.letterSpacing = style.letterSpacing;
        mirror.style.textAlign = style.textAlign;
        mirror.style.paddingLeft = style.paddingLeft;
        mirror.style.paddingRight = style.paddingRight;
        mirror.style.paddingTop = style.paddingTop;
        mirror.style.paddingBottom = style.paddingBottom;

        mirror.textContent = textarea.value.substring(0, position);
        const caretSpan = document.createElement("span");
        caretSpan.textContent = "|";
        mirror.appendChild(caretSpan);

        const caretTop = caretSpan.offsetTop;
        const viewportTop = savedScrollTop;
        const viewportBottom = savedScrollTop + textarea.clientHeight;
        const isInsideViewport =
          caretTop >= viewportTop && caretTop + lineHeight <= viewportBottom;

        let nextScrollTop = savedScrollTop;
        if (!isInsideViewport) {
          if (caretTop < viewportTop) {
            nextScrollTop = Math.max(0, caretTop - 16);
          } else {
            nextScrollTop = Math.max(
              0,
              caretTop + lineHeight - textarea.clientHeight + 16
            );
          }
        }

        stopSmoothScroll();
        targetScrollTopRef.current = nextScrollTop;
        textarea.scrollTop = nextScrollTop;
        textarea.scrollLeft = savedScrollLeft;
        syncScrollPos();
        suppressKeepCaretCenteredRef.current = false;
      });
    },
    [stopSmoothScroll, syncScrollPos]
  );

  /** Restaura exactamente el scroll tras una mutación programática (sin recentrar el cursor). */
  const restoreScrollExact = useCallback(
    (savedScrollTop: number, savedScrollLeft: number) => {
      invalidateCaretMeasureCache(caretMeasureCacheRef.current);
      const restore = (): void => {
        const textarea = textareaRef.current;
        if (!textarea) return;
        stopSmoothScroll();
        targetScrollTopRef.current = savedScrollTop;
        textarea.scrollTop = savedScrollTop;
        textarea.scrollLeft = savedScrollLeft;
        syncScrollPos();
        if (displayRef.current) displayRef.current.scrollTop = savedScrollTop;
      };
      restore();
      requestAnimationFrame(() => {
        restore();
        requestAnimationFrame(() => {
          restore();
          suppressKeepCaretCenteredRef.current = false;
        });
      });
    },
    [stopSmoothScroll, syncScrollPos]
  );

  const updateWikiLinkPopover = useCallback(
    (text: string, selectionStart: number, selectionEnd?: number) => {
      if (readOnly || isPreview || (selectionEnd !== undefined && selectionEnd !== selectionStart)) {
        setWikiLinkPopover(null);
        return;
      }
      const openMatch = detectOpenWikiLink(text, selectionStart);
      if (!openMatch) {
        setWikiLinkPopover(null);
        return;
      }
      const candidates = searchWikiLinkCandidates(openMatch.query, workspaceFiles, {
        currentFileName: fileName,
        limit: 10,
      });
      const coords = getCaretScreenCoords(openMatch.start);
      setWikiLinkPopover(prev => {
        if (!prev || prev.query !== openMatch.query) {
          setWikiLinkActiveIndex(0);
        } else {
          setWikiLinkActiveIndex(idx => (candidates.length === 0 ? 0 : Math.min(idx, candidates.length - 1)));
        }
        return {
          x: coords.x,
          y: coords.y,
          start: openMatch.start,
          end: openMatch.end,
          query: openMatch.query,
          candidates,
        };
      });
    },
    [readOnly, isPreview, workspaceFiles, fileName, getCaretScreenCoords]
  );

  updateWikiLinkPopoverRef.current = updateWikiLinkPopover;

  const handleCloseWikiLinkPopover = useCallback(() => {
    setWikiLinkPopover(null);
    requestAnimationFrame(() => {
      textareaRef.current?.focus({ preventScroll: true });
    });
  }, []);

  const handleSelectWikiLinkCandidate = useCallback(
    (candidate: WikiLinkCandidate) => {
      const textarea = textareaRef.current;
      if (!textarea || !wikiLinkPopover) return;

      const currentVal = textarea.value;
      const { start, end } = wikiLinkPopover;
      if (start < 0 || end > currentVal.length || start > end) {
        setWikiLinkPopover(null);
        return;
      }

      const label = candidate.title;
      const target = candidate.insertTarget;
      const savedScrollTop = textarea.scrollTop;
      const savedScrollLeft = textarea.scrollLeft;
      suppressKeepCaretCenteredRef.current = true;
      pendingWikiInsertRef.current = {
        start,
        end: start + label.length,
        target,
        label,
      };
      textarea.focus({ preventScroll: true });
      textarea.setSelectionRange(start, end);

      let inserted: boolean;
      try {
        inserted = document.execCommand("insertText", false, label);
      } catch {
        inserted = false;
      }

      if (!inserted || textarea.value.slice(start, start + label.length) !== label) {
        pendingWikiInsertRef.current = null;
        const nextVal = currentVal.slice(0, start) + label + currentVal.slice(end);
        const newCaret = start + label.length;
        const prevState = docStateRef.current;
        const adjusted = adjustWikiLinksForEdit(prevState.cleanText, nextVal, prevState.links);
        const nextLinks = [
          ...adjusted,
          { start, end: newCaret, target, label },
        ].sort((a, b) => a.start - b.start);

        undoStackRef.current.push({
          content: currentVal,
          links: prevState.links,
          caretPos: end,
          scrollTop: savedScrollTop,
        });
        if (undoStackRef.current.length > 100) undoStackRef.current.shift();
        redoStackRef.current = [];
        lastSnapshotRef.current = {
          content: nextVal,
          links: nextLinks,
          caretPos: newCaret,
          scrollTop: savedScrollTop,
        };
        emitCleanState(nextVal, nextLinks);
        requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (!el) return;
          el.focus({ preventScroll: true });
          el.setSelectionRange(newCaret, newCaret);
        });
      }

      setWikiLinkPopover(null);
      restoreScrollExact(savedScrollTop, savedScrollLeft);
    },
    [wikiLinkPopover, emitCleanState, restoreScrollExact]
  );

  const handleOpenWikiLink = useCallback(
    async (rawTarget: string) => {
      const target = rawTarget.trim();
      if (!target) return;

      const latestFiles = fileStore.getState().files;
      const resolution = resolveWikiLinkTarget(target, latestFiles, fileName);

      if (resolution.file) {
        if (resolution.file === fileName) return;
        try {
          await flushActiveEditors();
          const targetContent = await readFile(resolution.file);
          setSelectedFile({ name: resolution.file, content: targetContent });
        } catch {
          notification("error", t("explorer.cannotOpenNote", { name: displayNoteLabel(resolution.file) }));
        }
        return;
      }

      if (readOnly) {
        notification("info", t("editor.wikiLinkNotFound", { name: target }));
        return;
      }

      setPendingCreateLinkTarget(target);
    },
    [fileName, readFile, setSelectedFile, readOnly, t]
  );

  const handleConfirmCreateLinkedNote = useCallback(async () => {
    if (!pendingCreateLinkTarget || isCreatingLinkedNote) return;
    const rawTarget = pendingCreateLinkTarget.trim().replace(/\\/g, "/");
    const lastSlash = rawTarget.lastIndexOf("/");
    const targetFolder = lastSlash !== -1 ? rawTarget.slice(0, lastSlash).trim() : getFileDirectory(fileName ?? "");
    const noteInput = lastSlash !== -1 ? rawTarget.slice(lastSlash + 1).trim() : rawTarget;

    const validation = validateVisibleEntryName(noteInput, "file");
    if (!validation.ok) {
      notification("error", validation.reason ?? t("editor.wikiLinkInvalidTarget", { name: rawTarget }));
      setPendingCreateLinkTarget(null);
      return;
    }

    setIsCreatingLinkedNote(true);
    try {
      if (targetFolder) {
        const existingFolders = fileStore.getState().folders;
        const segments = targetFolder.split("/").filter(Boolean);
        let built = "";
        for (const seg of segments) {
          if (seg === "." || seg === "..") {
            notification("error", t("editor.wikiLinkInvalidTarget", { name: rawTarget }));
            setPendingCreateLinkTarget(null);
            return;
          }
          const segValidation = validateVisibleEntryName(seg, "folder");
          if (!segValidation.ok) {
            notification("error", segValidation.reason ?? t("editor.wikiLinkInvalidTarget", { name: rawTarget }));
            setPendingCreateLinkTarget(null);
            return;
          }
          built = built ? `${built}/${seg}` : seg;
          if (!existingFolders.includes(built)) {
            await invoke("create_folder", {
              relativePath: built,
              expectedWorkspaceEpoch: getActiveWorkspaceEpoch(),
            });
            fileStore.getState().setFolders([...fileStore.getState().folders, built]);
            commitVisibleName(built, "folder", seg);
          }
        }
      }

      const { physicalPath, visibleSegment } = resolveNewNotePhysicalPath(noteInput, targetFolder);
      const heading = noteTitle(visibleSegment);
      const initialContent = `# ${heading}\n\n`;
      const displayName = await createFile(physicalPath, initialContent);
      commitVisibleName(displayName, "file", visibleSegment);
      fileStore.getState().updateListFiles(displayName);
      setPendingCreateLinkTarget(null);
      setSelectedFile({
        name: displayName,
        content: initialContent,
        initialCaretPos: initialContent.length,
      });
    } catch {
      notification("error", t("explorer.cannotCreateNote", { name: rawTarget }));
      setPendingCreateLinkTarget(null);
    } finally {
      setIsCreatingLinkedNote(false);
    }
  }, [pendingCreateLinkTarget, isCreatingLinkedNote, fileName, createFile, setSelectedFile, t]);

  const applyFullTextWithUndo = useCallback(
    (nextVal: string, targetCaret: number) => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      const currentVal = textarea.value;
      const safeCaret = Math.max(0, Math.min(targetCaret, nextVal.length));
      const savedScrollTop = textarea.scrollTop;
      const savedScrollLeft = textarea.scrollLeft;
      suppressKeepCaretCenteredRef.current = true;

      textarea.focus({ preventScroll: true });
      textarea.setSelectionRange(0, currentVal.length);

      let inserted: boolean;
      try {
        inserted = document.execCommand("insertText", false, nextVal);
      } catch {
        inserted = false;
      }

      if (!inserted || textarea.value !== nextVal) {
        const prevState = docStateRef.current;
        const nextLinks = adjustWikiLinksForEdit(prevState.cleanText, nextVal, prevState.links);
        undoStackRef.current.push({
          content: currentVal,
          links: prevState.links,
          caretPos: textarea.selectionStart,
          scrollTop: textarea.scrollTop,
        });
        if (undoStackRef.current.length > 100) undoStackRef.current.shift();
        redoStackRef.current = [];
        lastSnapshotRef.current = {
          content: nextVal,
          links: nextLinks,
          caretPos: safeCaret,
          scrollTop: textarea.scrollTop,
        };
        emitCleanState(nextVal, nextLinks);
      }

      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus({ preventScroll: true });
        el.setSelectionRange(safeCaret, safeCaret);
      });
      restoreScrollExact(savedScrollTop, savedScrollLeft);
    },
    [emitCleanState, restoreScrollExact]
  );

  const getActiveClipboardRange = useCallback((): { start: number; end: number } | null => {
    const textarea = textareaRef.current;
    if (!textarea) return null;
    const selStart = textarea.selectionStart ?? 0;
    const selEnd = textarea.selectionEnd ?? 0;
    if (selStart !== selEnd) {
      return { start: selStart, end: selEnd };
    }
    const err = spellcheckPopover?.error;
    if (err && textarea.value.slice(err.start, err.end) === err.word) {
      return { start: err.start, end: err.end };
    }
    return null;
  }, [spellcheckPopover]);

  const handleClipboardCopy = useCallback(() => {
    const textarea = textareaRef.current;
    const range = getActiveClipboardRange();
    if (!textarea || !range) return;
    const selected = textarea.value.slice(range.start, range.end);
    void writeSystemClipboard(selected);
  }, [getActiveClipboardRange]);

  const handleClipboardCut = useCallback(() => {
    const textarea = textareaRef.current;
    const range = getActiveClipboardRange();
    if (!textarea || readOnly || !range) return;

    const selected = textarea.value.slice(range.start, range.end);
    void writeSystemClipboard(selected);

    const savedScrollTop = textarea.scrollTop;
    const savedScrollLeft = textarea.scrollLeft;
    suppressKeepCaretCenteredRef.current = true;
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(range.start, range.end);

    let cutOk: boolean;
    try {
      cutOk = document.execCommand("insertText", false, "");
    } catch {
      cutOk = false;
    }
    if (!cutOk) {
      const currentVal = textarea.value;
      const nextVal = currentVal.slice(0, range.start) + currentVal.slice(range.end);
      applyFullTextWithUndo(nextVal, range.start);
    }
    preserveScrollAfterPaste(savedScrollTop, savedScrollLeft);
  }, [readOnly, getActiveClipboardRange, applyFullTextWithUndo, preserveScrollAfterPaste]);

  const handleClipboardPaste = useCallback(() => {
    const textarea = textareaRef.current;
    if (!textarea || readOnly) return;

    const savedScrollTop = textarea.scrollTop;
    const savedScrollLeft = textarea.scrollLeft;

    void readSystemClipboard().then(clipText => {
      if (!clipText) return;
      const el = textareaRef.current;
      if (!el) return;
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? 0;

      suppressKeepCaretCenteredRef.current = true;
      el.focus({ preventScroll: true });
      el.setSelectionRange(start, end);

      let pasted: boolean;
      try {
        pasted = document.execCommand("insertText", false, clipText);
      } catch {
        pasted = false;
      }
      if (!pasted) {
        const currentVal = el.value;
        const nextVal = currentVal.slice(0, start) + clipText + currentVal.slice(end);
        applyFullTextWithUndo(nextVal, start + clipText.length);
      }
      preserveScrollAfterPaste(savedScrollTop, savedScrollLeft);
    });
  }, [readOnly, applyFullTextWithUndo, preserveScrollAfterPaste]);

  const openSpellcheckPopover = useCallback(
    (
      matchedError: SpellError | null,
      x: number,
      y: number,
      openedViaKeyboard = false
    ) => {
      const textarea = textareaRef.current;
      const hasSelection = Boolean(
        textarea && textarea.selectionStart !== textarea.selectionEnd
      );
      const occurrenceCount =
        matchedError && textarea
          ? countExactWordOccurrences(textarea.value, matchedError.word)
          : 0;
      const requestId = ++spellPopoverRequestRef.current;
      const show = (suggestions: string[]): void => {
        setSpellcheckPopover({
          error: matchedError,
          x,
          y,
          suggestions,
          loading: false,
          occurrenceCount,
          hasSelection,
          openedViaKeyboard,
        });
      };

      if (!matchedError) {
        show([]);
        return;
      }

      // Se monta una sola vez con la lista definitiva de sugerencias (sin saltos verticales).
      void getSuggestions(matchedError.word).then(suggestions => {
        if (requestId !== spellPopoverRequestRef.current) return;
        show(suggestions);
      });
    },
    [getSuggestions]
  );

  useEffect(() => {
    const handleShortcutsKeyDown = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          (target.tagName === "TEXTAREA" && target !== textareaRef.current))
      ) {
        return;
      }

      if (e.key === "Escape") {
        if (wikiLinkPopover) {
          e.preventDefault();
          setWikiLinkPopover(null);
          requestAnimationFrame(() => {
            textareaRef.current?.focus({ preventScroll: true });
          });
          return;
        }
        if (spellcheckPopover) {
          e.preventDefault();
          setSpellcheckPopover(null);
          requestAnimationFrame(() => {
            textareaRef.current?.focus({ preventScroll: true });
          });
          return;
        }
        if (isSearchOpen) {
          setIsSearchOpen(false);
          return;
        }
        const hasOpenModal = document.querySelector(
          ".search-replace-modal, #modal-root > div, [role='dialog']"
        );
        if (hasOpenModal) {
          return;
        }
        e.preventDefault();
        scrollDebug("TinyEditor.escapeToList");
        snapshotScrollState("TinyEditor.escapeToList");
        goTo(PAGES.list);
        return;
      }

      const isSpellShortcut =
        (e.altKey && !e.ctrlKey && !e.metaKey && e.key === "Enter") ||
        ((e.ctrlKey || e.metaKey) && !e.altKey && e.key === ".");
      if (isSpellShortcut && isSpellcheckActive && !readOnly && !isPreview) {
        const textarea = textareaRef.current;
        if (!textarea) return;
        const offset = textarea.selectionStart ?? 0;
        const matchedError = findSpellErrorAtOffset(spellErrors, offset);
        if (!matchedError) return;
        e.preventDefault();
        const coords = getCaretScreenCoords(matchedError.start);
        openSpellcheckPopover(matchedError, coords.x, coords.y, true);
        return;
      }

      const isCmdOrCtrl = e.ctrlKey || e.metaKey;
      if (!isCmdOrCtrl) return;

      if (!e.altKey && e.key === "Enter" && !isPreview && target === textareaRef.current) {
        const textarea = textareaRef.current;
        if (textarea) {
          const offset = textarea.selectionStart ?? 0;
          const link = findActiveWikiLinkAtOffset(docStateRef.current.links, offset, true);
          if (link) {
            e.preventDefault();
            setWikiLinkPopover(null);
            void handleOpenWikiLink(link.target);
            return;
          }
        }
      }

      if (!readOnly && !isPreview && isVoiceToggleShortcut(e)) {
        e.preventDefault();
        void handleToggleDictationRef.current();
        return;
      }

      const keyLower = e.key.toLowerCase();
      if (!e.altKey && !isPreview && target === textareaRef.current) {
        if (keyLower === "c" || e.code === "KeyC") {
          const textarea = textareaRef.current;
          if (textarea && textarea.selectionStart !== textarea.selectionEnd) {
            e.preventDefault();
            handleClipboardCopy();
          }
          return;
        }
        if ((keyLower === "x" || e.code === "KeyX") && !readOnly) {
          const textarea = textareaRef.current;
          if (textarea && textarea.selectionStart !== textarea.selectionEnd) {
            e.preventDefault();
            handleClipboardCut();
          }
          return;
        }
        if ((keyLower === "v" || e.code === "KeyV") && !readOnly) {
          e.preventDefault();
          handleClipboardPaste();
          return;
        }
      }

      if (e.key === "z" || e.key === "Z") {
        if (e.shiftKey) {
          e.preventDefault();
          handleRedo();
        } else {
          e.preventDefault();
          handleUndo();
        }
        return;
      }

      if (e.key === "y" || e.key === "Y") {
        e.preventDefault();
        handleRedo();
        return;
      }

      if (!e.shiftKey && (e.key === "f" || e.key === "F")) {
        e.preventDefault();
        if (!isPreview) {
          setIsSearchOpen(prev => !prev);
        }
        return;
      }

      const isZoomIn = e.key === "+" || e.key === "=" || e.code === "Equal" || e.code === "NumpadAdd";
      const isZoomOut = e.key === "-" || e.code === "Minus" || e.code === "NumpadSubtract";

      if (isZoomIn) {
        e.preventDefault();
        const currentSizeNum = parseInt(fontSize, 10) || 18;
        const newSize = `${Math.min(48, currentSizeNum + 2)}px`;
        setFontSizeOverride(newSize);
        setItem("font-size", newSize);
      } else if (isZoomOut) {
        e.preventDefault();
        const currentSizeNum = parseInt(fontSize, 10) || 18;
        const newSize = `${Math.max(12, currentSizeNum - 2)}px`;
        setFontSizeOverride(newSize);
        setItem("font-size", newSize);
      }
    };

    window.addEventListener("keydown", handleShortcutsKeyDown);
    return () => {
      window.removeEventListener("keydown", handleShortcutsKeyDown);
    };
  }, [
    fontSize,
    setItem,
    handleUndo,
    handleRedo,
    isSearchOpen,
    isPreview,
    goTo,
    spellcheckPopover,
    wikiLinkPopover,
    handleOpenWikiLink,
    isSpellcheckActive,
    readOnly,
    spellErrors,
    getCaretScreenCoords,
    openSpellcheckPopover,
    handleClipboardCopy,
    handleClipboardCut,
    handleClipboardPaste,
  ]);

  const handleChange = useCallback(
    (e: ChangeEvent<HTMLTextAreaElement>): void => {
      if (!isDictationMutatingRef.current && dictationAnchorRef.current !== null) {
        dictationAnchorRef.current = null;
      }
      const rawNewVal = e.target.value;
      const textarea = e.target;
      let caretPos = textarea.selectionStart || 0;
      const scrollTop = textarea.scrollTop || 0;
      const prevState = docStateRef.current;
      const oldVal = prevState.cleanText;

      if (rawNewVal === oldVal) return;

      let newVal = rawNewVal;
      let nextLinks = adjustWikiLinksForEdit(oldVal, newVal, prevState.links);

      const pendingInsert = pendingWikiInsertRef.current;
      if (pendingInsert) {
        pendingWikiInsertRef.current = null;
        nextLinks = [...nextLinks, pendingInsert].sort((a, b) => a.start - b.start);
      } else {
        const literalLinks = extractWikiLinks(newVal);
        if (literalLinks.length > 0) {
          const lit = literalLinks[0];
          const label = lit.alias ?? lit.target;
          const collapsed = newVal.slice(0, lit.start) + label + newVal.slice(lit.end);
          nextLinks = adjustWikiLinksForEdit(newVal, collapsed, nextLinks);
          nextLinks = [
            ...nextLinks,
            { start: lit.start, end: lit.start + label.length, target: lit.target, label },
          ].sort((a, b) => a.start - b.start);
          if (caretPos >= lit.end) {
            caretPos -= lit.raw.length - label.length;
          } else if (caretPos > lit.start) {
            caretPos = lit.start + label.length;
          }
          newVal = collapsed;
          requestAnimationFrame(() => {
            const el = textareaRef.current;
            if (!el) return;
            el.setSelectionRange(caretPos, caretPos);
          });
        }
      }

      const lenDiff = Math.abs(newVal.length - oldVal.length);
      const isBulkEdit = lenDiff > 2 || pendingInsert !== null;
      const lastCharTyped =
        newVal.length > oldVal.length && caretPos > 0
          ? newVal[caretPos - 1]
          : "";
      const isSpaceOrNewline =
        lastCharTyped === " " ||
        lastCharTyped === "\n" ||
        lastCharTyped === "\t";

      if (isBulkEdit) {
        invalidateCaretMeasureCache(caretMeasureCacheRef.current);
        if (wordTimerRef.current) {
          clearTimeout(wordTimerRef.current);
          wordTimerRef.current = null;
        }
        undoStackRef.current.push(lastSnapshotRef.current);
        if (undoStackRef.current.length > 100) undoStackRef.current.shift();
        redoStackRef.current = [];
        lastSnapshotRef.current = { content: newVal, links: nextLinks, caretPos, scrollTop };
        isTypingWordRef.current = false;
      } else if (isSpaceOrNewline) {
        if (wordTimerRef.current) {
          clearTimeout(wordTimerRef.current);
          wordTimerRef.current = null;
        }
        lastSnapshotRef.current = { content: newVal, links: nextLinks, caretPos, scrollTop };
        redoStackRef.current = [];
        isTypingWordRef.current = false;
      } else {
        if (!isTypingWordRef.current) {
          undoStackRef.current.push(lastSnapshotRef.current);
          if (undoStackRef.current.length > 100) undoStackRef.current.shift();
          isTypingWordRef.current = true;
        }

        redoStackRef.current = [];

        if (wordTimerRef.current) {
          clearTimeout(wordTimerRef.current);
        }

        wordTimerRef.current = setTimeout(() => {
          isTypingWordRef.current = false;
          lastSnapshotRef.current = { content: newVal, links: nextLinks, caretPos, scrollTop };
          wordTimerRef.current = null;
        }, 800);
      }

      emitCleanState(newVal, nextLinks);
      markTyping();
      if (keepCaretVisibleRef.current) {
        keepCaretVisibleRef.current = false;
        if (caretHideTimerRef.current !== null) {
          clearTimeout(caretHideTimerRef.current);
          caretHideTimerRef.current = null;
        }
        setIsCaretHiddenWhileTyping(false);
      } else {
        setIsCaretHiddenWhileTyping(true);
        if (caretHideTimerRef.current !== null) {
          clearTimeout(caretHideTimerRef.current);
        }
        caretHideTimerRef.current = setTimeout(() => {
          setIsCaretHiddenWhileTyping(false);
          caretHideTimerRef.current = null;
        }, 1200);
      }
      const inputType = (e.nativeEvent as InputEvent | undefined)?.inputType;
      if (
        isCaretParticlesEnabled &&
        !prefersReducedMotion() &&
        isTextInsertionChange(oldVal, newVal, inputType)
      ) {
        pendingParticlesRef.current = true;
      }
      updateCaretState();
      updateWikiLinkPopover(newVal, caretPos, caretPos);
      if (!suppressKeepCaretCenteredRef.current) {
        keepCaretCentered();
      }
    },
    [emitCleanState, markTyping, isCaretParticlesEnabled, updateCaretState, updateWikiLinkPopover, keepCaretCentered]
  );

  const getWikiLinkFromDisplayPoint = useCallback((clientX: number, clientY: number): string | null => {
    const textarea = textareaRef.current;
    const display = displayRef.current;
    if (!textarea || !display || docStateRef.current.links.length === 0) return null;

    const prevTextareaPE = textarea.style.pointerEvents;
    const prevDisplayPE = display.style.pointerEvents;
    textarea.style.pointerEvents = "none";
    display.style.pointerEvents = "auto";
    try {
      const hit = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>("[data-wikilink-target]");
      return hit?.dataset.wikilinkTarget ?? null;
    } finally {
      textarea.style.pointerEvents = prevTextareaPE;
      display.style.pointerEvents = prevDisplayPE;
    }
  }, []);

  const getOffsetFromDisplayPoint = useCallback((clientX: number, clientY: number): number | null => {
    const textarea = textareaRef.current;
    const display = displayRef.current;
    if (!textarea || !display) return null;

    const prevTextareaPE = textarea.style.pointerEvents;
    const prevDisplayPE = display.style.pointerEvents;
    textarea.style.pointerEvents = "none";
    display.style.pointerEvents = "auto";

    let targetNode: Node | null = null;
    let targetOffset = 0;

    try {
      const docWithCaret = document as Document & {
        caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
      };
      if (typeof docWithCaret.caretPositionFromPoint === "function") {
        const pos = docWithCaret.caretPositionFromPoint(clientX, clientY);
        if (pos) {
          targetNode = pos.offsetNode;
          targetOffset = pos.offset;
        }
      } else if (typeof document.caretRangeFromPoint === "function") {
        const range = document.caretRangeFromPoint(clientX, clientY);
        if (range) {
          targetNode = range.startContainer;
          targetOffset = range.startOffset;
        }
      }
    } finally {
      textarea.style.pointerEvents = prevTextareaPE;
      display.style.pointerEvents = prevDisplayPE;
    }

    if (!targetNode || !display.contains(targetNode)) return null;

    let charCount = 0;
    const walker = document.createTreeWalker(display, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const textVal = node.textContent ?? "";
      const cleanLen = textVal.replace(/\u200B/g, "").length;
      if (node === targetNode) {
        const prefixClean = textVal.slice(0, targetOffset).replace(/\u200B/g, "").length;
        return charCount + prefixClean;
      }
      charCount += cleanLen;
      node = walker.nextNode();
    }

    return null;
  }, []);

  const handleCloseSpellcheckPopover = useCallback(() => {
    spellPopoverRequestRef.current += 1;
    setSpellcheckPopover(null);
    requestAnimationFrame(() => {
      textareaRef.current?.focus({ preventScroll: true });
    });
  }, []);

  const handleTextareaContextMenu = useCallback(
    (e: ReactMouseEvent<HTMLTextAreaElement>) => {
      if (isPreview) return;
      e.preventDefault();

      const textarea = textareaRef.current;
      const pointOffset = getOffsetFromDisplayPoint(e.clientX, e.clientY);
      const offset = pointOffset ?? textarea?.selectionStart ?? 0;
      const matchedError =
        isSpellcheckActive && !readOnly && spellErrors.length > 0
          ? findSpellErrorAtOffset(spellErrors, offset)
          : null;

      openSpellcheckPopover(matchedError, e.clientX, e.clientY, false);
    },
    [
      isPreview,
      isSpellcheckActive,
      readOnly,
      spellErrors,
      getOffsetFromDisplayPoint,
      openSpellcheckPopover,
    ]
  );

  const handleSelectSpellSuggestion = useCallback(
    (error: SpellError, suggestion: string) => {
      const textarea = textareaRef.current;
      if (!textarea) return;

      const currentVal = textarea.value;
      if (currentVal.slice(error.start, error.end) !== error.word) {
        return;
      }

      const savedScrollTop = textarea.scrollTop;
      const savedScrollLeft = textarea.scrollLeft;
      suppressKeepCaretCenteredRef.current = true;
      textarea.focus({ preventScroll: true });
      textarea.setSelectionRange(error.start, error.end);

      let inserted: boolean;
      try {
        inserted = document.execCommand("insertText", false, suggestion);
      } catch {
        inserted = false;
      }

      if (!inserted || textarea.value.slice(error.start, error.start + suggestion.length) !== suggestion) {
        const nextVal =
          currentVal.slice(0, error.start) + suggestion + currentVal.slice(error.end);
        const newCaret = error.start + suggestion.length;
        const prevState = docStateRef.current;
        const nextLinks = adjustWikiLinksForEdit(prevState.cleanText, nextVal, prevState.links);
        undoStackRef.current.push({
          content: currentVal,
          links: prevState.links,
          caretPos: textarea.selectionStart,
          scrollTop: textarea.scrollTop,
        });
        if (undoStackRef.current.length > 100) undoStackRef.current.shift();
        redoStackRef.current = [];
        lastSnapshotRef.current = {
          content: nextVal,
          links: nextLinks,
          caretPos: newCaret,
          scrollTop: textarea.scrollTop,
        };
        emitCleanState(nextVal, nextLinks);
        requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (!el) return;
          el.focus({ preventScroll: true });
          el.setSelectionRange(newCaret, newCaret);
        });
      }
      restoreScrollExact(savedScrollTop, savedScrollLeft);
    },
    [emitCleanState, restoreScrollExact]
  );

  const handleReplaceAllSpellOccurrences = useCallback(
    (error: SpellError, suggestion: string) => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      const prevCaret = textarea.selectionStart ?? error.start;
      const { nextText, count } = replaceAllExactWordOccurrences(
        textarea.value,
        error.word,
        suggestion
      );
      if (count === 0) return;
      applyFullTextWithUndo(nextText, prevCaret);
    },
    [applyFullTextWithUndo]
  );

  const handleVoicePartialText = useCallback(
    (rawText: string) => {
      const textarea = textareaRef.current;
      if (!textarea || readOnly) return;

      const currentVal = textarea.value;
      const selStart = textarea.selectionStart ?? currentVal.length;
      const selEnd = textarea.selectionEnd ?? selStart;
      const edit = computeDictationRangeReplacement(
        currentVal,
        dictationAnchorRef.current,
        selStart,
        selEnd,
        rawText
      );
      if (!edit) return;
      setIsToolsPopoverOpen(false);

      const savedScrollTop = textarea.scrollTop;
      const savedScrollLeft = textarea.scrollLeft;
      suppressKeepCaretCenteredRef.current = true;
      isDictationMutatingRef.current = true;
      dictationAnchorRef.current = edit.nextAnchor;

      const prevState = docStateRef.current;
      const nextLinks = adjustWikiLinksForEdit(prevState.cleanText, edit.nextText, prevState.links);
      emitCleanState(edit.nextText, nextLinks);

      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus({ preventScroll: true });
          el.setSelectionRange(edit.caretPos, edit.caretPos);
          updateCaretState();
        }
        isDictationMutatingRef.current = false;
      });
      preserveScrollAfterPaste(savedScrollTop, savedScrollLeft);
    },
    [emitCleanState, preserveScrollAfterPaste, readOnly, updateCaretState]
  );

  const handleVoiceFinalText = useCallback(
    (rawText: string) => {
      const textarea = textareaRef.current;
      if (!textarea || readOnly) return;

      const currentVal = textarea.value;
      const selStart = textarea.selectionStart ?? currentVal.length;
      const selEnd = textarea.selectionEnd ?? selStart;
      const anchor = dictationAnchorRef.current;
      const edit = computeDictationRangeReplacement(
        currentVal,
        anchor,
        selStart,
        selEnd,
        rawText
      );
      dictationAnchorRef.current = null;
      if (!edit) return;
      setIsToolsPopoverOpen(false);

      const savedScrollTop = textarea.scrollTop;
      const savedScrollLeft = textarea.scrollLeft;
      suppressKeepCaretCenteredRef.current = true;
      isDictationMutatingRef.current = true;
      textarea.focus({ preventScroll: true });
      textarea.setSelectionRange(edit.replaceStart, edit.replaceEnd);

      let inserted: boolean;
      try {
        inserted = document.execCommand("insertText", false, edit.insertedText);
      } catch {
        inserted = false;
      }

      if (
        !inserted ||
        textarea.value.slice(edit.replaceStart, edit.caretPos) !== edit.insertedText
      ) {
        const preDictationVal = anchor
          ? currentVal.slice(0, anchor.start) + currentVal.slice(anchor.end)
          : currentVal;
        const prevState = docStateRef.current;
        const nextLinks = adjustWikiLinksForEdit(prevState.cleanText, edit.nextText, prevState.links);
        undoStackRef.current.push({
          content: preDictationVal,
          links: prevState.links,
          caretPos: edit.replaceStart,
          scrollTop: savedScrollTop,
        });
        if (undoStackRef.current.length > 100) undoStackRef.current.shift();
        redoStackRef.current = [];
        lastSnapshotRef.current = {
          content: edit.nextText,
          links: nextLinks,
          caretPos: edit.caretPos,
          scrollTop: savedScrollTop,
        };
        emitCleanState(edit.nextText, nextLinks);
        requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (!el) return;
          el.focus({ preventScroll: true });
          el.setSelectionRange(edit.caretPos, edit.caretPos);
          updateCaretState();
        });
      }
      isDictationMutatingRef.current = false;
      preserveScrollAfterPaste(savedScrollTop, savedScrollLeft);
    },
    [emitCleanState, preserveScrollAfterPaste, readOnly, updateCaretState]
  );

  const handleVoiceError = useCallback(
    (code: string | null) => {
      dictationAnchorRef.current = null;
      useToastStore.getState().addToast("error", t(getVoiceErrorI18nKey(code)));
    },
    [t]
  );

  const {
    lang: voiceLang,
    setLang: setVoiceLang,
    models: voiceModels,
    loadingModels: loadingVoiceModels,
    dictationState,
    downloadProgress: voiceDownloadProgress,
    startDictation,
    stopDictation,
  } = useVoiceDictation({
    onPartialText: handleVoicePartialText,
    onFinalText: handleVoiceFinalText,
    onError: handleVoiceError,
  });

  const [isToolsPopoverOpen, setIsToolsPopoverOpen] = useState<boolean>(false);

  const handleStopDictation = useCallback(async () => {
    if (dictationAnchorRef.current !== null && textareaRef.current) {
      lastSnapshotRef.current.content = textareaRef.current.value;
    }
    dictationAnchorRef.current = null;
    await stopDictation();
  }, [stopDictation]);

  const handleStartDictation = useCallback(
    async (targetLang?: typeof voiceLang) => {
      if (ttsStatusRef.current !== "idle") {
        await stopTts();
      }
      return startDictation(targetLang);
    },
    [startDictation, stopTts]
  );

  const handleToggleDictation = useCallback(async () => {
    if (readOnly || isPreview || loadingVoiceModels || voiceModels.length === 0) {
      return;
    }
    if (dictationState === "listening") {
      await handleStopDictation();
      return;
    }
    const currentModel = voiceModels.find(m => m.lang === voiceLang);
    if (!currentModel?.installed) {
      setIsToolsPopoverOpen(true);
      return;
    }
    await handleStartDictation(voiceLang);
  }, [
    dictationState,
    handleStartDictation,
    handleStopDictation,
    isPreview,
    loadingVoiceModels,
    readOnly,
    voiceLang,
    voiceModels,
  ]);

  const appLanguage = configStore(state => state.language);

  const handleReadAloud = useCallback(async () => {
    if (!ttsAvailable) return;
    if (dictationStateRef.current === "listening") {
      await handleStopDictation();
    }
    let textToRead: string;
    let baseOffset = 0;
    let trackOffsets = false;
    const textarea = textareaRef.current;
    if (!isPreview && textarea) {
      const start = textarea.selectionStart ?? 0;
      const end = textarea.selectionEnd ?? start;
      baseOffset = start;
      trackOffsets = true;
      textToRead =
        end > start ? textarea.value.slice(start, end) : textarea.value.slice(start);
      if (end > start) {
        textarea.setSelectionRange(start, start);
      }
    } else {
      textToRead = docStateRef.current.cleanText;
    }
    if (!textToRead.trim()) return;
    await speakTts(textToRead, appLanguage, { baseOffset, trackOffsets });
  }, [appLanguage, handleStopDictation, isPreview, speakTts, ttsAvailable]);

  const hasInstalledTtsModel = ttsModels.some(m => m.installed);
  const ttsLang = ttsSelectedVoiceId.startsWith("en-") ? "en" : "es";

  const handleChangeTtsLang = useCallback(
    async (nextLang: "es" | "en") => {
      if (ttsStatusRef.current !== "idle") {
        await stopTts();
      }
      const installedMatch = ttsModels.find(
        m => m.installed && m.id.startsWith(`${nextLang}-`)
      );
      setTtsSelectedVoiceId(installedMatch?.id ?? `${nextLang}-male`);
    },
    [setTtsSelectedVoiceId, stopTts, ttsModels]
  );

  const handleGoToTtsSettings = useCallback(() => {
    try {
      window.sessionStorage.setItem("preferences_initial_tab", "dictation");
    } catch {
      // Ignorar errores de sessionStorage
    }
    setIsToolsPopoverOpen(false);
    goTo(PAGES.preferences);
  }, [goTo]);

  const handleReadAloudSelection = useCallback(async () => {
    if (!ttsAvailable || isPreview) return;
    const textarea = textareaRef.current;
    if (!textarea) return;
    const start = textarea.selectionStart ?? 0;
    const end = textarea.selectionEnd ?? start;
    if (end <= start) return;
    const selectedText = textarea.value.slice(start, end);
    if (!selectedText.trim()) return;

    if (!hasInstalledTtsModel) {
      setIsToolsPopoverOpen(true);
      return;
    }

    textarea.setSelectionRange(start, start);

    if (dictationStateRef.current === "listening") {
      await handleStopDictation();
    }
    await speakTts(selectedText, appLanguage, {
      baseOffset: start,
      trackOffsets: true,
    });
  }, [
    appLanguage,
    handleStopDictation,
    hasInstalledTtsModel,
    isPreview,
    speakTts,
    ttsAvailable,
  ]);

  useEffect(() => {
    if (!ttsActiveRange || isPreview) return;
    const rafId = requestAnimationFrame(() => {
      const activeEl = displayRef.current?.querySelector<HTMLElement>(
        '[data-tts-active="true"]'
      );
      const textarea = textareaRef.current;
      if (!activeEl || !textarea) return;

      const elRect = activeEl.getBoundingClientRect();
      const areaRect = textarea.getBoundingClientRect();
      const margin = 64;
      if (elRect.top < areaRect.top + margin || elRect.bottom > areaRect.bottom - margin) {
        const offsetInContent = elRect.top - areaRect.top + textarea.scrollTop;
        const targetTop = Math.max(0, offsetInContent - textarea.clientHeight * 0.35);
        targetScrollTopRef.current = targetTop;
        textarea.scrollTo({ top: targetTop, behavior: "smooth" });
      }
    });
    return () => cancelAnimationFrame(rafId);
  }, [ttsActiveRange, isPreview]);

  const handleRestoreEditorFocus = useCallback(() => {
    if (!isPreview) {
      requestAnimationFrame(() => {
        textareaRef.current?.focus({ preventScroll: true });
      });
    }
  }, [isPreview]);

  useEffect(() => {
    handleToggleDictationRef.current = handleToggleDictation;
  }, [handleToggleDictation]);

  const dictationStateRef = useRef(dictationState);
  useEffect(() => {
    dictationStateRef.current = dictationState;
  }, [dictationState]);

  // Detener dictado y lectura en voz alta si el usuario cambia de nota, entra en solo lectura o desmonta el editor.
  useEffect(() => {
    return () => {
      dictationAnchorRef.current = null;
      if (dictationStateRef.current === "listening") {
        void stopDictation();
      }
      if (ttsStatusRef.current !== "idle") {
        void stopTts();
      }
    };
  }, [fileName, readOnly, stopDictation, stopTts]);

  const editorStyles = useMemo(
    () => `
      .editor-display-layer,
      .editor-textarea,
      .editor-para {
        -webkit-font-smoothing: antialiased !important;
        -moz-osx-font-smoothing: grayscale !important;
      }

      .editor-display-layer,
      .editor-textarea {
        overflow-y: scroll !important;
        scrollbar-width: none !important;
        -ms-overflow-style: none !important;
      }
      .editor-display-layer::-webkit-scrollbar,
      .editor-textarea::-webkit-scrollbar {
        width: 0 !important;
        height: 0 !important;
        display: none !important;
        background: transparent !important;
      }
      .editor-display-layer::-webkit-scrollbar-track,
      .editor-textarea::-webkit-scrollbar-track {
        background: transparent !important;
        border: none !important;
      }
      .editor-display-layer::-webkit-scrollbar-thumb,
      .editor-textarea::-webkit-scrollbar-thumb {
        background-color: transparent !important;
        border: none !important;
      }

      .editor-para {
        transition: color 220ms ease-out;
      }
      .editor-para-active {
        color: ${isDay ? "rgba(31, 41, 55, 1) !important" : "rgba(229, 231, 235, 1) !important"};
      }
      .editor-para-inactive {
        color: ${isDay ? "rgba(31, 41, 55, 0.28) !important" : "rgba(229, 231, 235, 0.28) !important"};
      }
      .editor-spell-error {
        text-decoration-line: underline;
        text-decoration-style: wavy;
        text-decoration-color: ${isDay ? "rgba(225, 29, 72, 0.72)" : "rgba(251, 113, 133, 0.75)"};
        text-decoration-thickness: 1.25px;
        text-underline-offset: 3px;
      }

      .editor-textarea {
        -webkit-appearance: none !important;
        appearance: none !important;
        caret-color: #00a8ff !important;
        color: ${needsDisplayLayer ? "transparent !important" : isDay ? "#1f2937 !important" : "#e5e7eb !important"};
        -webkit-text-fill-color: ${needsDisplayLayer ? "transparent !important" : isDay ? "#1f2937 !important" : "#e5e7eb !important"};
      }

      .editor-textarea.editor-caret-hidden {
        caret-color: transparent !important;
      }
      .editor-textarea::selection {
        background: ${isDay ? "rgba(112, 201, 244, 0.35)" : "rgba(56, 189, 248, 0.3)"} !important;
        color: ${needsDisplayLayer ? "transparent" : isDay ? "#1f2937" : "#e5e7eb"} !important;
        -webkit-text-fill-color: ${needsDisplayLayer ? "transparent" : isDay ? "#1f2937" : "#e5e7eb"} !important;
      }
      .editor-textarea::-moz-selection {
        background: ${isDay ? "rgba(112, 201, 244, 0.35)" : "rgba(56, 189, 248, 0.3)"} !important;
        color: ${needsDisplayLayer ? "transparent" : isDay ? "#1f2937" : "#e5e7eb"} !important;
        -webkit-text-fill-color: ${needsDisplayLayer ? "transparent" : isDay ? "#1f2937" : "#e5e7eb"} !important;
      }
    `,
    [isDay, needsDisplayLayer]
  );

  const effectiveStart = Math.min(startIdx, Math.max(0, paragraphs.length - 1));
  const effectiveEnd = Math.min(endIdx, Math.max(0, paragraphs.length - 1));

  return (
    <div className={twMerge("relative w-full h-screen overflow-hidden", fontClass)}>
      <style>{editorStyles}</style>

      <SearchReplaceModal
        isOpen={isSearchOpen}
        onClose={() => setIsSearchOpen(false)}
        content={docState.cleanText}
        onContentChange={nextClean => {
          invalidateCaretMeasureCache(caretMeasureCacheRef.current);
          const prevState = docStateRef.current;
          const nextLinks = adjustWikiLinksForEdit(prevState.cleanText, nextClean, prevState.links);
          emitCleanState(nextClean, nextLinks);
        }}
        textareaRef={textareaRef}
        onSearchStateChange={setSearchState}
      />

      <SpellcheckPopover
        state={spellcheckPopover}
        isDay={isDay}
        onClose={handleCloseSpellcheckPopover}
        onSelectSuggestion={handleSelectSpellSuggestion}
        onReplaceAllOccurrences={handleReplaceAllSpellOccurrences}
        onAddToDictionary={word => {
          void addToPersonalDictionary(word);
        }}
        onIgnoreThisOccurrence={error => {
          void ignoreThisOccurrence(error);
        }}
        onIgnoreAllOccurrences={word => {
          void ignoreAllOccurrences(word);
        }}
        onCut={handleClipboardCut}
        onCopy={handleClipboardCopy}
        onPaste={handleClipboardPaste}
        showReadAloud={ttsAvailable}
        onReadAloud={() => {
          void handleReadAloudSelection();
        }}
      />

      <WikiLinkPopover
        state={wikiLinkPopover}
        activeIndex={wikiLinkActiveIndex}
        isDay={isDay}
        onActiveIndexChange={setWikiLinkActiveIndex}
        onSelect={handleSelectWikiLinkCandidate}
        onClose={handleCloseWikiLinkPopover}
      />

      <Modal
        isOpen={pendingCreateLinkTarget !== null}
        onClose={() => {
          if (!isCreatingLinkedNote) setPendingCreateLinkTarget(null);
        }}
        onConfirm={() => {
          void handleConfirmCreateLinkedNote();
        }}
        title={t("editor.wikiLinkMissingTitle")}
        description={t("editor.wikiLinkMissingDescription", { name: pendingCreateLinkTarget ?? "" })}
        confirmText={t("editor.wikiLinkCreateConfirm")}
        busy={isCreatingLinkedNote}
      />

      {/* Capa de fondo para el modo foco por párrafo o búsqueda (Réplica continua 1:1) */}
      <div
        ref={displayRef}
        aria-hidden="true"
        className={twMerge(
          "editor-display-layer pointer-events-none absolute left-0 right-0 top-0 z-0 no-print select-none",
          fontClass
        )}
        style={{
          display: isPreview ? "none" : undefined,
          boxSizing: "border-box",
          height: "100vh",
          maxHeight: "100vh",
          fontSize,
          textAlign: textAlign as CSSProperties["textAlign"],
          letterSpacing: letterSpacing === 0 ? "normal" : `${letterSpacing}px`,
          paddingTop: "70px",
          paddingBottom: "50vh",
          paddingLeft: "clamp(1.5rem, calc(50% - 374px), 50%)",
          paddingRight: "clamp(1.5rem, calc(50% - 374px), 50%)",
          width: "100%",
          maxWidth: "100%",
          margin: "0",
          fontFamily: "inherit",
          lineHeight: 1.9,
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          overflowWrap: "break-word",
          overflowX: "hidden",
          overflowY: "scroll",
          fontVariantLigatures: "none",
          fontFeatureSettings: '"liga" 0, "clig" 0, "calt" 0',
          opacity: needsDisplayLayer ? 1 : 0,
          visibility: needsDisplayLayer ? "visible" : "hidden",
        }}
      >
        {needsDisplayLayer && paragraphs.map((p, i) => {
          const isActive = isSearchActive
            ? true
            : isParagraphFocus
            ? i >= effectiveStart && i <= effectiveEnd
            : true;
          const renderedContent = renderParagraphContent(p, paragraphStartIndices[i] || 0);
          const isLast = i === paragraphs.length - 1;

          // Si el párrafo está vacío, usamos \u200B (espacio de ancho cero)
          // para garantizar que WebKit nunca colapse la altura de la línea (line-height)
          const safeContent = p.length === 0 ? "\u200B" : renderedContent;

          const activeColor = isDay ? "rgba(31, 41, 55, 1)" : "rgba(229, 231, 235, 1)";
          const inactiveColor = isDay ? "rgba(31, 41, 55, 0.28)" : "rgba(229, 231, 235, 0.28)";

          return (
            <span
              key={i}
              className={`editor-para ${
                isActive ? "editor-para-active" : "editor-para-inactive"
              }`}
              style={{
                color: isActive ? activeColor : inactiveColor,
                transition: "color 220ms ease-out",
              }}
            >
              {safeContent}
              {!isLast && "\n"}
            </span>
          );
        })}
        {needsDisplayLayer && content.endsWith("\n") && <br aria-hidden="true" />}
      </div>

      <textarea
        ref={textareaRef}
        value={content}
        readOnly={readOnly}
        onChange={handleChange}
        onInput={markTyping}
        onKeyDown={(e) => {
          if (wikiLinkPopover) {
            if (e.key === "ArrowDown" && wikiLinkPopover.candidates.length > 0) {
              e.preventDefault();
              setWikiLinkActiveIndex(prev => (prev + 1) % wikiLinkPopover.candidates.length);
              return;
            }
            if (e.key === "ArrowUp" && wikiLinkPopover.candidates.length > 0) {
              e.preventDefault();
              setWikiLinkActiveIndex(prev => (prev - 1 + wikiLinkPopover.candidates.length) % wikiLinkPopover.candidates.length);
              return;
            }
            if ((e.key === "Enter" || e.key === "Tab") && !e.ctrlKey && !e.metaKey && !e.altKey && wikiLinkPopover.candidates.length > 0) {
              e.preventDefault();
              const chosen = wikiLinkPopover.candidates[wikiLinkActiveIndex] ?? wikiLinkPopover.candidates[0];
              if (chosen) handleSelectWikiLinkCandidate(chosen);
              return;
            }
          }
          const el = textareaRef.current;
          if (
            !wikiLinkPopover &&
            !isPreview &&
            e.key === "Enter" &&
            !e.ctrlKey &&
            !e.metaKey &&
            !e.altKey &&
            !e.shiftKey &&
            el &&
            el.selectionStart === el.selectionEnd
          ) {
            const offset = el.selectionStart ?? 0;
            const activeLink = findActiveWikiLinkAtOffset(docStateRef.current.links, offset, false);
            if (activeLink && offset > activeLink.start && offset < activeLink.end) {
              e.preventDefault();
              void handleOpenWikiLink(activeLink.target);
              return;
            }
          }
          const isSpaceInMiddle =
            !isCaretHiddenWhileTyping &&
            e.key === " " &&
            el !== null &&
            el.selectionStart < el.value.length &&
            el.value[el.selectionStart] !== "\n";
          const isShowCaretKey =
            e.key === "ArrowLeft" ||
            e.key === "ArrowRight" ||
            e.key === "ArrowUp" ||
            e.key === "ArrowDown" ||
            e.key === "Backspace" ||
            e.key === "Enter" ||
            isSpaceInMiddle;
          if (isShowCaretKey) {
            keepCaretVisibleRef.current =
              e.key === "Backspace" || e.key === "Enter" || isSpaceInMiddle;
            if (caretHideTimerRef.current !== null) {
              clearTimeout(caretHideTimerRef.current);
              caretHideTimerRef.current = null;
            }
            setIsCaretHiddenWhileTyping(false);
          } else {
            keepCaretVisibleRef.current = false;
            const isEditingKey =
              (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key.length === 1 || e.key === "Delete" || e.key === "Tab")) ||
              ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v");
            if (isEditingKey) {
              setIsCaretHiddenWhileTyping(true);
              if (caretHideTimerRef.current !== null) {
                clearTimeout(caretHideTimerRef.current);
              }
              caretHideTimerRef.current = setTimeout(() => {
                setIsCaretHiddenWhileTyping(false);
                caretHideTimerRef.current = null;
              }, 1200);
            }
          }
          handleKeyDown();
        }}
        onKeyUp={handleKeyUp}
        onMouseDown={(e) => {
          mouseDownPointRef.current = { x: e.clientX, y: e.clientY };
          if (caretHideTimerRef.current !== null) {
            clearTimeout(caretHideTimerRef.current);
            caretHideTimerRef.current = null;
          }
          setIsCaretHiddenWhileTyping(false);
          editorDebug.log("EVENT", "mousedown", {
            target: (e.target as HTMLElement)?.tagName,
            selStart: textareaRef.current?.selectionStart,
            selEnd: textareaRef.current?.selectionEnd,
          });
        }}
        onMouseUp={(e) => {
          editorDebug.log("EVENT", "mouseup", {
            target: (e.target as HTMLElement)?.tagName,
            selStart: textareaRef.current?.selectionStart,
            selEnd: textareaRef.current?.selectionEnd,
          });
          handleInteraction();
        }}
        onClick={(e) => {
          const textarea = textareaRef.current;
          const downPt = mouseDownPointRef.current;
          const isSmallClick =
            !downPt ||
            (Math.abs(e.clientX - downPt.x) < 5 && Math.abs(e.clientY - downPt.y) < 5);

          if (
            !isPreview &&
            textarea &&
            isSmallClick &&
            textarea.selectionStart === textarea.selectionEnd &&
            docStateRef.current.links.length > 0
          ) {
            const hitTarget = getWikiLinkFromDisplayPoint(e.clientX, e.clientY);
            const fallbackLink =
              !hitTarget && (e.ctrlKey || e.metaKey)
                ? findActiveWikiLinkAtOffset(
                    docStateRef.current.links,
                    getOffsetFromDisplayPoint(e.clientX, e.clientY) ?? textarea.selectionStart ?? 0,
                    true
                  )
                : null;
            const targetToOpen = hitTarget ?? fallbackLink?.target ?? null;
            if (targetToOpen) {
              e.preventDefault();
              setWikiLinkPopover(null);
              void handleOpenWikiLink(targetToOpen);
              return;
            }
          }
          handleInteractionWithDebug(e);
        }}
        onSelect={(e) => {
          const el = textareaRef.current;
          if (el && el.selectionStart !== el.selectionEnd) {
            if (caretHideTimerRef.current !== null) {
              clearTimeout(caretHideTimerRef.current);
              caretHideTimerRef.current = null;
            }
            setIsCaretHiddenWhileTyping(false);
          }
          handleInteractionWithDebug(e);
        }}
        onFocus={handleInteractionWithDebug}
        onScroll={syncScrollPos}
        onPaste={() => {
          const el = textareaRef.current;
          if (!el) return;
          suppressKeepCaretCenteredRef.current = true;
          preserveScrollAfterPaste(el.scrollTop, el.scrollLeft);
        }}
        onContextMenu={handleTextareaContextMenu}
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        className={twMerge(
          "editor-textarea block h-screen w-full resize-none bg-transparent focus:outline-none overflow-x-hidden overflow-y-scroll relative z-10",
          needsDisplayLayer && "editor-textarea-transparent",
          isCaretHiddenWhileTyping && "editor-caret-hidden",
          isMarkdown && viewMode === "preview" && "hidden",
          fontClass
        )}
        style={{
          display: isPreview ? "none" : undefined,
          boxSizing: "border-box",
          height: "100vh",
          maxHeight: "100vh",
          fontSize,
          textAlign: textAlign as CSSProperties["textAlign"],
          letterSpacing: letterSpacing === 0 ? "normal" : `${letterSpacing}px`,
          backgroundColor: "transparent",
          color: needsDisplayLayer ? "transparent" : (isDay ? "#1f2937" : "#e5e7eb"),
          WebkitTextFillColor: needsDisplayLayer ? "transparent" : (isDay ? "#1f2937" : "#e5e7eb"),
          caretColor: isCaretHiddenWhileTyping ? "transparent" : "#00a8ff",
          paddingTop: "70px",
          paddingBottom: "50vh",
          paddingLeft: "clamp(1.5rem, calc(50% - 374px), 50%)",
          paddingRight: "clamp(1.5rem, calc(50% - 374px), 50%)",
          width: "100%",
          maxWidth: "100%",
          margin: "0",
          fontFamily: "inherit",
          outline: "none",
          border: "none",
          lineHeight: 1.9,
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          overflowWrap: "break-word",
          overflowX: "hidden",
          overflowY: "scroll",
          fontVariantLigatures: "none",
          fontFeatureSettings: '"liga" 0, "clig" 0, "calt" 0',
        }}
      />

      <div
        ref={particlesLayerRef}
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-20 overflow-hidden"
      />

      {isPreview && (
        <MarkdownPreview
          content={rawContent}
          isDay={isDay}
          fontClass={fontClass}
          fontSize={fontSize}
          letterSpacing={letterSpacing}
          scrollRef={previewRef}
          onWikiLinkClick={target => {
            void handleOpenWikiLink(target);
          }}
        />
      )}

      {/* Barra de desplazamiento con transición de opacidad sutil en modo Zen */}
      {!isPreview && (
        <EditorScrollbar
          isDay={isDay}
          scrollTrackRef={scrollTrackRef}
          scrollThumbRef={scrollThumbRef}
          onTrackClick={handleTrackClick}
          onThumbPointerDown={handleThumbPointerDown}
          onThumbPointerMove={handleThumbPointerMove}
          onThumbPointerUp={handleThumbPointerUp}
        />
      )}

      <EditorToolsPopover
        isDay={isDay}
        isOpen={isToolsPopoverOpen}
        onOpenChange={setIsToolsPopoverOpen}
        onRestoreFocus={handleRestoreEditorFocus}
        isMarkdown={isMarkdown}
        viewMode={viewMode}
        onViewModeChange={handleViewModeChange}
        showVoiceSection={!readOnly && !isPreview && (loadingVoiceModels || voiceModels.length > 0)}
        lang={voiceLang}
        onChangeLang={setVoiceLang}
        models={voiceModels}
        loadingModels={loadingVoiceModels}
        dictationState={dictationState}
        downloadProgress={voiceDownloadProgress}
        onToggleDictation={handleToggleDictation}
        onStartDictation={handleStartDictation}
        onStopDictation={handleStopDictation}
        showTtsSection={ttsAvailable}
        ttsStatus={ttsStatus}
        ttsRate={ttsRate}
        ttsLang={ttsLang}
        onChangeTtsLang={handleChangeTtsLang}
        ttsModels={ttsModels}
        ttsLoadingModels={ttsLoadingModels}
        onReadAloud={handleReadAloud}
        onPauseTts={pauseTts}
        onResumeTts={resumeTts}
        onStopTts={stopTts}
        onChangeTtsRate={setTtsRate}
        onGoToTtsSettings={handleGoToTtsSettings}
      />
    </div>
  );
}

interface EditorScrollbarProps {
  isDay: boolean;
  scrollTrackRef: React.RefObject<HTMLDivElement>;
  scrollThumbRef: React.RefObject<HTMLDivElement>;
  onTrackClick: (e: React.MouseEvent<HTMLDivElement>) => void;
  onThumbPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
  onThumbPointerMove: (e: React.PointerEvent<HTMLDivElement>) => void;
  onThumbPointerUp: (e: React.PointerEvent<HTMLDivElement>) => void;
}

const EditorScrollbar = memo(function EditorScrollbar({
  isDay,
  scrollTrackRef,
  scrollThumbRef,
  onTrackClick,
  onThumbPointerDown,
  onThumbPointerMove,
  onThumbPointerUp,
}: EditorScrollbarProps) {
  return (
    <div
      ref={scrollTrackRef}
      onClick={onTrackClick}
      aria-hidden="true"
      className="auto-hide-ui absolute right-0 top-0 bottom-0 w-3 z-30 pointer-events-auto cursor-pointer select-none"
      style={{
        transform: "translateZ(0)",
        WebkitBackfaceVisibility: "hidden",
        backfaceVisibility: "hidden",
      }}
    >
      <div
        ref={scrollThumbRef}
        onPointerDown={onThumbPointerDown}
        onPointerMove={onThumbPointerMove}
        onPointerUp={onThumbPointerUp}
        onPointerCancel={onThumbPointerUp}
        className={twMerge(
          "absolute right-1 w-1.5 rounded-full touch-none select-none",
          isDay
            ? "bg-gray-400/60 hover:bg-gray-500/80 active:bg-gray-600/90"
            : "bg-zinc-500/50 hover:bg-zinc-400/80 active:bg-zinc-300/90"
        )}
        style={{
          top: 0,
          willChange: "transform",
          transform: "translateZ(0)",
          WebkitBackfaceVisibility: "hidden",
          backfaceVisibility: "hidden",
          transition: "background-color 150ms ease-out",
        }}
      />
    </div>
  );
});

export default TinyEditor;
