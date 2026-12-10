import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import { configStore } from "../store/configStore.ts";
import {
  extractVoiceErrorCode,
  isVoiceLang,
  resolveInitialVoiceLang,
  VOICE_LANG_STORAGE_KEY,
  type VoiceDictationState,
  type VoiceLang,
  type VoiceModelProgress,
  type VoiceModelStatus,
  type VoiceStatePayload,
  type VoiceTranscriptPayload,
} from "../utils/voiceDictation.ts";

interface UseVoiceDictationOptions {
  onPartialText?: (text: string, lang: VoiceLang) => void;
  onFinalText?: (text: string, lang: VoiceLang) => void;
  onError?: (code: string | null) => void;
}

function readSavedVoiceLang(appLang: string): VoiceLang {
  try {
    const saved = window.localStorage.getItem(VOICE_LANG_STORAGE_KEY);
    return resolveInitialVoiceLang(saved, appLang);
  } catch {
    return resolveInitialVoiceLang(null, appLang);
  }
}

export function useVoiceDictation(options: UseVoiceDictationOptions = {}) {
  const appLang = configStore(state => state.language);
  const [lang, setLangState] = useState<VoiceLang>(() => readSavedVoiceLang(appLang));
  const [models, setModels] = useState<VoiceModelStatus[]>([]);
  const [loadingModels, setLoadingModels] = useState<boolean>(true);
  const [dictationState, setDictationState] = useState<VoiceDictationState>("idle");
  const [partialText, setPartialText] = useState<string>("");
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<
    Partial<Record<VoiceLang, VoiceModelProgress>>
  >({});

  const onPartialTextRef = useRef(options.onPartialText);
  const onFinalTextRef = useRef(options.onFinalText);
  const onErrorRef = useRef(options.onError);

  useEffect(() => {
    onPartialTextRef.current = options.onPartialText;
  }, [options.onPartialText]);

  useEffect(() => {
    onFinalTextRef.current = options.onFinalText;
  }, [options.onFinalText]);

  useEffect(() => {
    onErrorRef.current = options.onError;
  }, [options.onError]);

  const refreshModels = useCallback(async () => {
    try {
      const list = await invoke<VoiceModelStatus[]>("get_voice_models_status");
      setModels(list);
    } catch {
      // Fuera de Tauri o en targets sin soporte de voz nativo
      setModels([]);
    } finally {
      setLoadingModels(false);
    }
  }, []);

  const setLang = useCallback((nextLang: VoiceLang) => {
    setLangState(nextLang);
    try {
      window.localStorage.setItem(VOICE_LANG_STORAGE_KEY, nextLang);
    } catch {
      // Ignorar errores de cuota de almacenamiento
    }
  }, []);

  useEffect(() => {
    void refreshModels();

    let active = true;
    const unlisteners: UnlistenFn[] = [];

    const setupListeners = async () => {
      try {
        const uPartial = await listen<VoiceTranscriptPayload>("lyra://voice-partial", event => {
          if (!active) return;
          setPartialText(event.payload.text);
          if (event.payload.text && isVoiceLang(event.payload.lang)) {
            onPartialTextRef.current?.(event.payload.text, event.payload.lang);
          }
        });
        const uFinal = await listen<VoiceTranscriptPayload>("lyra://voice-final", event => {
          if (!active) return;
          setPartialText("");
          if (event.payload.text && isVoiceLang(event.payload.lang)) {
            onFinalTextRef.current?.(event.payload.text, event.payload.lang);
          }
        });
        const uState = await listen<VoiceStatePayload>("lyra://voice-state", event => {
          if (!active) return;
          setDictationState(event.payload.state);
          if (event.payload.state === "idle") {
            setPartialText("");
            setErrorCode(null);
          } else if (event.payload.state === "listening") {
            setErrorCode(null);
          } else if (event.payload.state === "error") {
            setPartialText("");
            setErrorCode(event.payload.code ?? "unknown");
            onErrorRef.current?.(event.payload.code ?? "unknown");
          }
        });
        const uProgress = await listen<VoiceModelProgress>(
          "lyra://voice-model-progress",
          event => {
            if (!active) return;
            const payload = event.payload;
            if (!isVoiceLang(payload.lang)) return;
            const targetLang = payload.lang;
            if (
              payload.phase === "ready" ||
              payload.phase === "cancelled" ||
              payload.phase === "error"
            ) {
              setDownloadProgress(prev => {
                const next = { ...prev };
                delete next[targetLang];
                return next;
              });
              void refreshModels();
            } else {
              setDownloadProgress(prev => ({
                ...prev,
                [targetLang]: payload,
              }));
            }
          }
        );

        if (!active) {
          uPartial();
          uFinal();
          uState();
          uProgress();
          return;
        }
        unlisteners.push(uPartial, uFinal, uState, uProgress);
      } catch {
        // Fuera de Tauri
      }
    };

    void setupListeners();

    return () => {
      active = false;
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, [refreshModels]);

  const startDictation = useCallback(
    async (targetLang?: VoiceLang): Promise<boolean> => {
      const selected = targetLang ?? lang;
      setErrorCode(null);
      try {
        await invoke("start_dictation", { lang: selected });
        return true;
      } catch (err) {
        const code = extractVoiceErrorCode(err) ?? "unknown";
        setErrorCode(code);
        setDictationState("error");
        onErrorRef.current?.(code);
        return false;
      }
    },
    [lang]
  );

  const stopDictation = useCallback(async (): Promise<void> => {
    try {
      await invoke("stop_dictation");
    } catch {
      // Ignorar si ya estaba detenido
    }
    setPartialText("");
    setDictationState("idle");
  }, []);

  const downloadModel = useCallback(
    async (targetLang: VoiceLang): Promise<boolean> => {
      try {
        await invoke<VoiceModelStatus>("download_voice_model", { lang: targetLang });
        await refreshModels();
        return true;
      } catch {
        await refreshModels();
        return false;
      }
    },
    [refreshModels]
  );

  const cancelDownload = useCallback(async (targetLang: VoiceLang): Promise<void> => {
    try {
      await invoke<boolean>("cancel_voice_model_download", { lang: targetLang });
    } catch {
      // Ignorar
    }
  }, []);

  const deleteModel = useCallback(
    async (targetLang: VoiceLang): Promise<boolean> => {
      try {
        await invoke("delete_voice_model", { lang: targetLang });
        await refreshModels();
        return true;
      } catch {
        await refreshModels();
        return false;
      }
    },
    [refreshModels]
  );

  return {
    lang,
    setLang,
    models,
    loadingModels,
    dictationState,
    partialText,
    errorCode,
    downloadProgress,
    refreshModels,
    startDictation,
    stopDictation,
    downloadModel,
    cancelDownload,
    deleteModel,
  };
}
