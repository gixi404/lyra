import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import { configStore } from "../store/configStore.ts";
import { useToastStore } from "../store/toastStore.ts";
import {
  buildSpeechSegmentsWithOffsets,
  DEFAULT_TTS_RATE,
  TTS_RATE_STORAGE_KEY,
  TTS_SPEED_OPTIONS,
  TTS_VOICE_STORAGE_KEY,
  type SpeechSegment,
  type TtsSpeed,
} from "../utils/ttsText.ts";

export type TtsStatus = "idle" | "speaking" | "paused";

export interface TtsActiveRange {
  start: number;
  end: number;
}

export interface SpeakOptions {
  baseOffset?: number;
  trackOffsets?: boolean;
}

export interface TtsVoiceInfo {
  id: string;
  name: string;
  language: string;
  gender?: string;
}

export interface TtsModelStatus {
  id: string;
  name: string;
  language: string;
  gender: string;
  installed: boolean;
  downloading: boolean;
  sizeOnDisk: number;
  approxDownloadSize: number;
}

export interface TtsDownloadResult {
  ok: boolean;
  cancelled: boolean;
  error?: string;
}

export interface TtsModelProgress {
  id: string;
  downloadedBytes: number;
  totalBytes: number;
  phase: "downloading" | "extracting";
}

interface TtsStatePayload {
  status: TtsStatus;
}

const PREVIEW_VOICE_NAMES: Record<string, string> = {
  "es-male": "Español masculino",
  "es-female": "Español femenino",
  "en-male": "English Male",
  "en-female": "English Female",
};

function buildPreviewSample(sampleLang: "es" | "en", voiceId: string): string {
  const voiceName = PREVIEW_VOICE_NAMES[voiceId] ?? voiceId;
  if (sampleLang === "en") {
    return `Hello my little grasshopper, this is the ${voiceName} voice in Lyra`;
  }
  return `Hola mi pequeño saltamontes, esta es la voz ${voiceName} en Lyra`;
}

let cachedAvailability: boolean | null = null;
let cachedVoices: TtsVoiceInfo[] | null = null;
let cachedModels: TtsModelStatus[] | null = null;

function isValidTtsSpeed(value: number): value is TtsSpeed {
  return (TTS_SPEED_OPTIONS as readonly number[]).includes(value);
}

function readSavedRate(): TtsSpeed {
  try {
    const raw = window.localStorage.getItem(TTS_RATE_STORAGE_KEY);
    if (!raw) return DEFAULT_TTS_RATE;
    const parsed = Number(raw);
    return isValidTtsSpeed(parsed) ? parsed : DEFAULT_TTS_RATE;
  } catch {
    return DEFAULT_TTS_RATE;
  }
}

const CURATED_VOICE_IDS = ["es-male", "es-female", "en-male", "en-female"] as const;

function isCuratedVoiceId(id: string): boolean {
  return (CURATED_VOICE_IDS as readonly string[]).includes(id);
}

function defaultVoiceForAppLang(appLang: string): string {
  return appLang.toLowerCase().startsWith("en") ? "en-male" : "es-male";
}

function readSavedVoiceId(appLang: string): string {
  try {
    const raw = window.localStorage.getItem(TTS_VOICE_STORAGE_KEY)?.trim();
    if (raw && isCuratedVoiceId(raw)) {
      return raw;
    }
    return defaultVoiceForAppLang(appLang);
  } catch {
    return defaultVoiceForAppLang(appLang);
  }
}

function normalizeLangCode(lang: string): "es" | "en" {
  return lang.toLowerCase().startsWith("en") ? "en" : "es";
}

export function useTextToSpeech() {
  const appLang = configStore(state => state.language);
  const [isAvailable, setIsAvailable] = useState<boolean>(cachedAvailability ?? false);
  const [loading, setLoading] = useState<boolean>(cachedAvailability === null);
  const [voices, setVoices] = useState<TtsVoiceInfo[]>(cachedVoices ?? []);
  const [models, setModels] = useState<TtsModelStatus[]>(cachedModels ?? []);
  const [loadingModels, setLoadingModels] = useState<boolean>(cachedModels === null);
  const [downloadProgress, setDownloadProgress] = useState<
    Partial<Record<string, TtsModelProgress>>
  >({});
  const [selectedVoiceId, setSelectedVoiceIdState] = useState<string>(() =>
    readSavedVoiceId(appLang)
  );
  const [rate, setRateState] = useState<TtsSpeed>(readSavedRate);
  const [status, setStatus] = useState<TtsStatus>("idle");
  const [activeRange, setActiveRange] = useState<TtsActiveRange | null>(null);

  const segmentsRef = useRef<SpeechSegment[]>([]);
  const chunkIndexRef = useRef<number>(0);
  const trackOffsetsRef = useRef<boolean>(false);
  const activeLangRef = useRef<string>(appLang);
  const selectedVoiceIdRef = useRef<string>(selectedVoiceId);
  const rateRef = useRef<TtsSpeed>(rate);
  const statusRef = useRef<TtsStatus>("idle");
  const manualActionRef = useRef<"stop" | "pause" | "replace" | null>(null);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    selectedVoiceIdRef.current = selectedVoiceId;
  }, [selectedVoiceId]);

  useEffect(() => {
    rateRef.current = rate;
  }, [rate]);

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  const refreshModels = useCallback(async () => {
    try {
      const list = await invoke<TtsModelStatus[]>("tts_get_models_status");
      cachedModels = list;
      if (mountedRef.current) {
        setModels(list);
      }
      const currentId = selectedVoiceIdRef.current;
      const currentInstalled = list.some(m => m.id === currentId && m.installed);
      if (!currentInstalled) {
        const langPrefix = `${normalizeLangCode(activeLangRef.current)}-`;
        const fallback =
          list.find(m => m.installed && m.id.startsWith(langPrefix)) ??
          list.find(m => m.installed);
        if (fallback) {
          selectedVoiceIdRef.current = fallback.id;
          if (mountedRef.current) {
            setSelectedVoiceIdState(fallback.id);
          }
          try {
            window.localStorage.setItem(TTS_VOICE_STORAGE_KEY, fallback.id);
          } catch {
            // Ignorar errores de almacenamiento
          }
        }
      }
    } catch {
      cachedModels = [];
      if (mountedRef.current) {
        setModels([]);
      }
    } finally {
      if (mountedRef.current) {
        setLoadingModels(false);
      }
    }
  }, []);

  const refreshCapabilities = useCallback(async () => {
    try {
      const available = await invoke<boolean>("tts_is_available");
      cachedAvailability = available;
      if (!mountedRef.current) return;
      setIsAvailable(available);

      if (available) {
        const list = await invoke<TtsVoiceInfo[]>("tts_list_voices");
        cachedVoices = list;
        if (mountedRef.current) {
          setVoices(list);
        }
        await refreshModels();
      } else {
        cachedVoices = [];
        cachedModels = [];
        if (mountedRef.current) {
          setVoices([]);
          setModels([]);
          setLoadingModels(false);
        }
      }
    } catch {
      cachedAvailability = false;
      cachedVoices = [];
      cachedModels = [];
      if (mountedRef.current) {
        setIsAvailable(false);
        setVoices([]);
        setModels([]);
        setLoadingModels(false);
      }
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [refreshModels]);

  const speakChunkAt = useCallback(async (index: number, overrideRate?: TtsSpeed) => {
    const segment = segmentsRef.current[index];
    if (!segment) {
      segmentsRef.current = [];
      chunkIndexRef.current = 0;
      trackOffsetsRef.current = false;
      if (mountedRef.current) {
        setStatus("idle");
        setActiveRange(null);
      }
      return false;
    }

    manualActionRef.current = "replace";
    try {
      await invoke("tts_speak", {
        text: segment.text,
        lang: activeLangRef.current,
        voiceId: selectedVoiceIdRef.current,
        rate: overrideRate ?? rateRef.current,
        pauseAfterMs: segment.pauseAfterMs,
      });
      manualActionRef.current = null;
      if (mountedRef.current) {
        setStatus("speaking");
        setActiveRange(
          trackOffsetsRef.current ? { start: segment.start, end: segment.end } : null
        );
      }
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("[tts] speak failed:", message);
      useToastStore.getState().addToast("error", message);
      manualActionRef.current = null;
      segmentsRef.current = [];
      chunkIndexRef.current = 0;
      trackOffsetsRef.current = false;
      if (mountedRef.current) {
        setStatus("idle");
        setActiveRange(null);
      }
      return false;
    }
  }, []);

  const setSelectedVoiceId = useCallback((nextId: string) => {
    const normalized = isCuratedVoiceId(nextId.trim()) ? nextId.trim() : "es-male";
    selectedVoiceIdRef.current = normalized;
    setSelectedVoiceIdState(normalized);
    try {
      window.localStorage.setItem(TTS_VOICE_STORAGE_KEY, normalized);
    } catch {
      // Ignorar errores de almacenamiento
    }
  }, []);

  const setRate = useCallback((nextRate: number) => {
    if (!isValidTtsSpeed(nextRate)) return;
    rateRef.current = nextRate;
    setRateState(nextRate);
    try {
      window.localStorage.setItem(TTS_RATE_STORAGE_KEY, String(nextRate));
    } catch {
      // Ignorar errores de almacenamiento
    }
  }, []);

  const speak = useCallback(
    async (
      rawText: string,
      lang: string = appLang,
      options?: SpeakOptions
    ): Promise<boolean> => {
      const segments = buildSpeechSegmentsWithOffsets(rawText, {
        baseOffset: options?.baseOffset ?? 0,
        lang,
      });
      if (segments.length === 0) {
        return false;
      }

      segmentsRef.current = segments;
      chunkIndexRef.current = 0;
      activeLangRef.current = lang;
      trackOffsetsRef.current = Boolean(options?.trackOffsets);
      return speakChunkAt(0);
    },
    [appLang, speakChunkAt]
  );

  const previewVoice = useCallback(
    async (lang: string = appLang, overrideVoiceId?: string): Promise<boolean> => {
      const targetVoice = overrideVoiceId ?? selectedVoiceIdRef.current;
      if (overrideVoiceId) {
        setSelectedVoiceId(overrideVoiceId);
      }
      const sampleLang: "es" | "en" = targetVoice.startsWith("en-")
        ? "en"
        : targetVoice.startsWith("es-")
        ? "es"
        : normalizeLangCode(lang);
      return speak(buildPreviewSample(sampleLang, targetVoice), sampleLang, {
        trackOffsets: false,
      });
    },
    [appLang, setSelectedVoiceId, speak]
  );

  const pause = useCallback(async () => {
    if (statusRef.current !== "speaking") return;
    manualActionRef.current = "pause";
    try {
      await invoke("tts_pause");
      if (mountedRef.current) {
        setStatus("paused");
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("[tts] pause failed:", message);
      manualActionRef.current = null;
    }
  }, []);

  const resume = useCallback(async () => {
    if (statusRef.current !== "paused") return;
    manualActionRef.current = null;
    try {
      await invoke("tts_resume");
      if (mountedRef.current) {
        setStatus("speaking");
      }
    } catch {
      await speakChunkAt(chunkIndexRef.current);
    }
  }, [speakChunkAt]);

  const stop = useCallback(async () => {
    manualActionRef.current = "stop";
    segmentsRef.current = [];
    chunkIndexRef.current = 0;
    trackOffsetsRef.current = false;
    if (mountedRef.current) {
      setActiveRange(null);
    }
    try {
      await invoke("tts_stop");
    } catch {
      // Ignorar si no hay motor TTS disponible o fuera de Tauri
    } finally {
      if (mountedRef.current) {
        setStatus("idle");
        setActiveRange(null);
      }
    }
  }, []);

  const downloadModel = useCallback(
    async (id: string): Promise<TtsDownloadResult> => {
      console.info("[tts] starting download:", id);
      try {
        const ok = await invoke<boolean>("tts_download_model", { id });
        console.info("[tts] download finished:", id, { ok });
        return ok ? { ok: true, cancelled: false } : { ok: false, cancelled: true };
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        console.error("[tts] download failed:", id, error);
        return { ok: false, cancelled: false, error };
      } finally {
        if (mountedRef.current) {
          setDownloadProgress(prev => {
            const next = { ...prev };
            delete next[id];
            return next;
          });
        }
        await refreshModels();
      }
    },
    [refreshModels]
  );

  const cancelDownload = useCallback(async (id: string): Promise<void> => {
    try {
      await invoke("tts_cancel_model_download", { id });
    } catch {
      // Ignorar
    }
  }, []);

  const deleteModel = useCallback(
    async (id: string): Promise<boolean> => {
      try {
        await invoke("tts_delete_model", { id });
        await refreshModels();
        return true;
      } catch {
        return false;
      }
    },
    [refreshModels]
  );

  useEffect(() => {
    mountedRef.current = true;
    void refreshCapabilities();

    let disposed = false;
    const unlisteners: UnlistenFn[] = [];

    const setup = async () => {
      try {
        const uState = await listen<TtsStatePayload>("lyra://tts-state", event => {
          if (disposed || !mountedRef.current) return;
          const nextStatus = event.payload.status;

          if (nextStatus === "speaking") {
            manualActionRef.current = null;
            setStatus("speaking");
            return;
          }

          if (nextStatus === "paused") {
            setStatus("paused");
            return;
          }

          const action = manualActionRef.current;
          if (action === "stop" || action === "pause" || action === "replace") {
            if (action === "stop") {
              manualActionRef.current = null;
              setStatus("idle");
              setActiveRange(null);
            }
            return;
          }

          const nextIndex = chunkIndexRef.current + 1;
          if (nextIndex < segmentsRef.current.length) {
            chunkIndexRef.current = nextIndex;
            void speakChunkAt(nextIndex);
            return;
          }

          segmentsRef.current = [];
          chunkIndexRef.current = 0;
          trackOffsetsRef.current = false;
          setStatus("idle");
          setActiveRange(null);
        });

        const uProgress = await listen<TtsModelProgress>("lyra://tts-model-progress", event => {
          if (disposed || !mountedRef.current) return;
          const payload = event.payload;
          setDownloadProgress(prev => ({
            ...prev,
            [payload.id]: payload,
          }));
        });

        if (disposed) {
          uState();
          uProgress();
          return;
        }
        unlisteners.push(uState, uProgress);
      } catch {
        // Fuera de Tauri
      }
    };

    void setup();

    return () => {
      disposed = true;
      mountedRef.current = false;
      for (const unlisten of unlisteners) {
        unlisten();
      }
      segmentsRef.current = [];
      chunkIndexRef.current = 0;
      trackOffsetsRef.current = false;
      void invoke("tts_stop").catch(() => {});
    };
  }, [refreshCapabilities, speakChunkAt]);

  return {
    isAvailable,
    loading,
    voices,
    models,
    loadingModels,
    downloadProgress,
    selectedVoiceId,
    setSelectedVoiceId,
    rate,
    setRate,
    status,
    activeRange,
    speak,
    previewVoice,
    pause,
    resume,
    stop,
    downloadModel,
    cancelDownload,
    deleteModel,
  };
}
