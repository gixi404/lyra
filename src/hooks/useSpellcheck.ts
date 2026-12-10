import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { configStore, type SpellcheckMode } from "../store/configStore.ts";
import { LruCache, suggestionCacheKey } from "../utils/suggestionCache.ts";
import { isSpellcheckableFile } from "../utils/noteName.ts";
import {
  adjustSpellErrorsForTextChange,
  extractContextSnippet,
  type IgnoredOccurrence,
  type SpellError,
} from "../utils/spellcheck.ts";

const SPELLCHECK_DEBOUNCE_MS = 380;
const SUGGESTION_CACHE_MAX_ENTRIES = 128;

/** Caché LRU a nivel de módulo: evita cruzar el IPC de Tauri para palabras ya consultadas. */
const suggestionCache = new LruCache<string[]>(SUGGESTION_CACHE_MAX_ENTRIES);

interface UseSpellcheckOptions {
  content: string;
  fileName?: string;
  mode: SpellcheckMode;
  disabled?: boolean;
}

export function useSpellcheck({
  content,
  fileName,
  mode,
  disabled = false,
}: UseSpellcheckOptions) {
  const spellcheckTick = configStore(state => state.spellcheckTick);
  const isEnabled = !disabled && mode !== "off" && isSpellcheckableFile(fileName);
  const [errorsState, setErrorsState] = useState<{
    text: string;
    errors: SpellError[];
  }>({ text: content, errors: [] });
  const requestIdRef = useRef(0);

  // Diccionarios/preferencias cambiaron: las sugerencias cacheadas pueden estar obsoletas.
  useEffect(() => {
    suggestionCache.clear();
  }, [spellcheckTick]);
  const latestContentRef = useRef(content);
  latestContentRef.current = content;

  // Reajuste síncrono en el mismo render para evitar saltos visuales antes del debounce
  const currentErrors =
    !isEnabled
      ? []
      : errorsState.text === content
        ? errorsState.errors
        : adjustSpellErrorsForTextChange(
            errorsState.text,
            content,
            errorsState.errors
          );

  useEffect(() => {
    setErrorsState({ text: latestContentRef.current, errors: [] });
  }, [fileName]);

  const runCheck = useCallback(
    async (textToCheck: string, activeMode: SpellcheckMode, notePath?: string) => {
      const reqId = ++requestIdRef.current;
      try {
        const result = await invoke<SpellError[]>("check_text", {
          text: textToCheck,
          mode: activeMode,
          sessionIgnored: [],
          notePath: notePath ?? null,
        });
        if (
          reqId === requestIdRef.current &&
          textToCheck === latestContentRef.current
        ) {
          setErrorsState({ text: textToCheck, errors: result });
        }
      } catch {
        if (
          reqId === requestIdRef.current &&
          textToCheck === latestContentRef.current
        ) {
          setErrorsState({ text: textToCheck, errors: [] });
        }
      }
    },
    []
  );

  useEffect(() => {
    if (!isEnabled) {
      requestIdRef.current += 1;
      setErrorsState({ text: content, errors: [] });
      return;
    }

    const timer = setTimeout(() => {
      void runCheck(content, mode, fileName);
    }, SPELLCHECK_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
    };
  }, [content, mode, fileName, isEnabled, spellcheckTick, runCheck]);

  const ignoreThisOccurrence = useCallback(
    async (error: SpellError) => {
      const notePath = fileName?.trim();
      if (!notePath) return;
      const occurrenceIndex = error.occurrenceIndex ?? 0;
      const context = extractContextSnippet(
        latestContentRef.current,
        error.start,
        error.end
      );
      try {
        await invoke<IgnoredOccurrence>("add_ignored_occurrence", {
          notePath,
          word: error.word,
          occurrenceIndex,
          context,
        });
        setErrorsState(prev => ({
          text: prev.text,
          errors: prev.errors.filter(
            err => !(err.start === error.start && err.end === error.end)
          ),
        }));
      } catch {
        // Silencioso si falla el guardado en disco
      }
    },
    [fileName]
  );

  const addToPersonalDictionary = useCallback(async (word: string) => {
    const normalized = word.trim().toLowerCase();
    if (!normalized) return;
    try {
      await invoke("add_to_personal_dict", { word: normalized });
      setErrorsState(prev => ({
        text: prev.text,
        errors: prev.errors.filter(err => err.word.toLowerCase() !== normalized),
      }));
    } catch {
      // Silencioso si falla el guardado en disco
    }
  }, []);

  const ignoreAllOccurrences = useCallback(async (word: string) => {
    const normalized = word.trim().toLowerCase();
    if (!normalized) return;
    try {
      await invoke("add_to_ignored_words", { word: normalized });
      setErrorsState(prev => ({
        text: prev.text,
        errors: prev.errors.filter(err => err.word.toLowerCase() !== normalized),
      }));
    } catch {
      // Silencioso si falla el guardado en disco
    }
  }, []);

  const getSuggestions = useCallback(
    async (word: string): Promise<string[]> => {
      if (!isEnabled || !word.trim()) return [];
      const key = suggestionCacheKey(mode, word);
      const cached = suggestionCache.get(key);
      if (cached) return cached;
      try {
        const result = await invoke<string[]>("suggest_word", { word, mode });
        suggestionCache.set(key, result);
        return result;
      } catch {
        return [];
      }
    },
    [isEnabled, mode]
  );

  return {
    isSpellcheckActive: isEnabled,
    spellErrors: currentErrors,
    addToPersonalDictionary,
    ignoreThisOccurrence,
    ignoreAllOccurrences,
    getSuggestions,
  };
}
