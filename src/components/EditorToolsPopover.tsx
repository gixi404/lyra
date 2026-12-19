import { animated, useTransition } from "@react-spring/web";
import { Eye, Mic, MicOff, Pencil, Settings, SlidersHorizontal, Square, Volume2 } from "lucide-react";
import { useEffect, useRef } from "react";
import { twMerge } from "tailwind-merge";
import TtsPlaybackBar from "./TtsPlaybackBar.tsx";
import type {
  TtsModelStatus,
  TtsStatus,
} from "../hooks/useTextToSpeech.ts";
import { useTranslation } from "../i18n/index.ts";
import type {
  VoiceDictationState,
  VoiceLang,
  VoiceModelProgress,
  VoiceModelStatus,
} from "../utils/voiceDictation.ts";

interface EditorToolsPopoverProps {
  isDay: boolean;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onRestoreFocus: () => void;
  // Vista Markdown
  isMarkdown: boolean;
  viewMode: "text" | "preview";
  onViewModeChange: (mode: "text" | "preview") => void;
  // Dictado por voz
  showVoiceSection: boolean;
  lang: VoiceLang;
  onChangeLang: (lang: VoiceLang) => void;
  models: VoiceModelStatus[];
  loadingModels: boolean;
  dictationState: VoiceDictationState;
  downloadProgress: Partial<Record<VoiceLang, VoiceModelProgress>>;
  onToggleDictation: () => Promise<void>;
  onStartDictation: (lang?: VoiceLang) => Promise<boolean>;
  onStopDictation: () => Promise<void>;
  // Lectura en voz alta (TTS)
  showTtsSection: boolean;
  ttsStatus: TtsStatus;
  ttsRate: number;
  ttsLang: VoiceLang;
  onChangeTtsLang: (lang: VoiceLang) => Promise<void> | void;
  ttsModels: TtsModelStatus[];
  ttsLoadingModels: boolean;
  onReadAloud: () => Promise<void>;
  onPauseTts: () => Promise<void>;
  onResumeTts: () => Promise<void>;
  onStopTts: () => Promise<void>;
  onChangeTtsRate: (rate: number) => void;
  onGoToTtsSettings: () => void;
}

const LANGS: readonly VoiceLang[] = ["es", "en"];

export default function EditorToolsPopover({
  isDay,
  isOpen,
  onOpenChange,
  onRestoreFocus,
  isMarkdown,
  viewMode,
  onViewModeChange,
  showVoiceSection,
  lang,
  onChangeLang,
  models,
  loadingModels,
  dictationState,
  downloadProgress,
  onToggleDictation,
  onStartDictation,
  onStopDictation,
  showTtsSection,
  ttsStatus,
  ttsRate,
  ttsLang,
  onChangeTtsLang,
  ttsModels,
  ttsLoadingModels,
  onReadAloud,
  onPauseTts,
  onResumeTts,
  onStopTts,
  onChangeTtsRate,
  onGoToTtsSettings,
}: EditorToolsPopoverProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);

  const isListening = dictationState === "listening";
  const currentModel = models.find(m => m.lang === lang);
  const isDownloadingAny =
    Object.keys(downloadProgress).length > 0 || models.some(m => m.downloading);

  const transitions = useTransition(isOpen, {
    from: { opacity: 0, transform: "scale(0.96) translateY(6px)" },
    enter: { opacity: 1, transform: "scale(1) translateY(0px)" },
    leave: { opacity: 0, transform: "scale(0.96) translateY(6px)" },
    config: { duration: 150 },
  });

  // Cerrar al tocar/hacer clic fuera o pulsar Escape (restaurando el foco al editor).
  useEffect(() => {
    if (!isOpen) return;

    const handleClickOutside = (e: MouseEvent | TouchEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        onOpenChange(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onOpenChange(false);
        onRestoreFocus();
      }
    };

    window.addEventListener("mousedown", handleClickOutside);
    window.addEventListener("touchstart", handleClickOutside);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", handleClickOutside);
      window.removeEventListener("touchstart", handleClickOutside);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [isOpen, onOpenChange, onRestoreFocus]);

  if (!isMarkdown && !showVoiceSection && !showTtsSection) {
    return null;
  }

  const handleSelectLang = async (nextLang: VoiceLang) => {
    if (nextLang === lang) return;
    const wasListening = isListening;
    if (wasListening) {
      await onStopDictation();
    }
    onChangeLang(nextLang);
    if (wasListening) {
      const targetModel = models.find(m => m.lang === nextLang);
      if (targetModel?.installed) {
        await onStartDictation(nextLang);
      }
    }
  };

  const isTtsActive = ttsStatus !== "idle";
  const isTtsInstalled = ttsModels.some(
    m => m.installed && m.id.startsWith(`${ttsLang}-`)
  );
  const keepVisible =
    isOpen || isListening || isDownloadingAny;

  return (
    <>
      <div
        ref={containerRef}
        className={twMerge(
          "fixed top-4 right-4 sm:right-6 z-[55] no-print flex flex-col items-end",
          !keepVisible && "auto-hide-ui"
        )}
      >
        {/* Botón disparador alineado exactamente a la altura y diseño del botón de volver en DefaultHeader */}
        <div className="h-[36px] flex items-center">
          <button
            type="button"
            onClick={() => onOpenChange(!isOpen)}
            aria-label={t("editor.toolsButton")}
            aria-expanded={isOpen}
            title={isListening ? t("voice.micStop") : t("editor.toolsButton")}
            className={twMerge(
              "relative p-2 rounded-xl transition-all duration-150 active:scale-95 shadow-sm border cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-accent flex items-center justify-center gap-x-1.5",
              isDay
                ? "bg-white/90 border-neutral-200 text-neutral-600 hover:text-neutral-900 hover:bg-neutral-100"
                : "bg-zinc-900/90 border-zinc-800 text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800",
              isListening && (isDay ? "border-danger/60" : "border-danger/70")
            )}
          >
            {isListening ? <Mic size={18} /> : <SlidersHorizontal size={18} />}
            {(isListening || isDownloadingAny) && (
              <span
                aria-hidden="true"
                className={twMerge(
                  "h-2 w-2 rounded-full animate-pulse",
                  isListening ? "bg-danger" : "bg-accent"
                )}
              />
            )}
          </button>
        </div>

      {/* Popover unificado con la misma transición que SearchReplaceModal */}
      {transitions(
        (style, item) =>
          item && (
            <animated.div
              role="dialog"
              aria-label={t("editor.toolsButton")}
              style={style}
              className={twMerge(
                "mt-2 w-[min(296px,calc(100vw-2.5rem))] origin-top-right rounded-xl border p-3 shadow-xl",
                isDay
                  ? "bg-white border-gray-300 text-neutral-800"
                  : "bg-zinc-900 border-zinc-700 text-zinc-100"
              )}
            >
              <div className="flex flex-col gap-y-3">
          {/* Sección 1: Vista Markdown */}
          {isMarkdown && (
            <div className="flex flex-col gap-y-1.5">
              <span
                className={twMerge(
                  "text-xs font-medium",
                  isDay ? "text-neutral-500" : "text-zinc-400"
                )}
              >
                {t("editor.viewSection")}
              </span>
              <div
                role="tablist"
                aria-label={t("editor.markdownViewModeAria")}
                className={twMerge(
                  "grid grid-cols-2 gap-1 rounded-lg p-0.5 text-xs",
                  isDay ? "bg-gray-100" : "bg-zinc-800"
                )}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewMode === "text"}
                  onClick={() => onViewModeChange("text")}
                  className={twMerge(
                    "h-7 rounded-md font-medium flex items-center justify-center gap-x-1.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent cursor-pointer",
                    viewMode === "text"
                      ? isDay
                        ? "bg-white text-neutral-900 shadow-sm"
                        : "bg-zinc-700 text-white shadow-sm"
                      : isDay
                      ? "text-neutral-600 hover:text-neutral-900"
                      : "text-zinc-400 hover:text-zinc-100"
                  )}
                >
                  <Pencil size={12} />
                  <span>{t("editor.editMode")}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewMode === "preview"}
                  onClick={() => onViewModeChange("preview")}
                  className={twMerge(
                    "h-7 rounded-md font-medium flex items-center justify-center gap-x-1.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent cursor-pointer",
                    viewMode === "preview"
                      ? isDay
                        ? "bg-white text-neutral-900 shadow-sm"
                        : "bg-zinc-700 text-white shadow-sm"
                      : isDay
                      ? "text-neutral-600 hover:text-neutral-900"
                      : "text-zinc-400 hover:text-zinc-100"
                  )}
                >
                  <Eye size={12} />
                  <span>{t("editor.previewMode")}</span>
                </button>
              </div>
            </div>
          )}

          {/* Separador si la vista Markdown y alguna sección de voz/lectura están activas */}
          {isMarkdown && (showVoiceSection || showTtsSection) && (
            <div className={twMerge("h-px w-full", isDay ? "bg-gray-200" : "bg-zinc-800")} />
          )}

          {/* Sección 2: Dictado por voz */}
          {showVoiceSection && (
            <div className="flex flex-col gap-y-2">
              <div className="flex items-center justify-between gap-x-2">
                <span
                  className={twMerge(
                    "text-xs font-medium",
                    isDay ? "text-neutral-500" : "text-zinc-400"
                  )}
                >
                  {t("voice.title")}
                </span>

                <div
                  role="group"
                  aria-label={t("voice.languageLabel")}
                  className={twMerge(
                    "inline-flex items-center rounded-md p-0.5 text-xs font-medium",
                    isDay ? "bg-gray-100" : "bg-zinc-800"
                  )}
                >
                  {LANGS.map(option => {
                    const active = lang === option;
                    const installed = models.find(m => m.lang === option)?.installed;
                    return (
                      <button
                        key={option}
                        type="button"
                        onClick={() => void handleSelectLang(option)}
                        aria-pressed={active}
                        title={t(`voice.languages.${option}`)}
                        className={twMerge(
                          "px-2 py-0.5 rounded transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent cursor-pointer",
                          active
                            ? isDay
                              ? "bg-white text-neutral-900 shadow-sm"
                              : "bg-zinc-700 text-white"
                            : isDay
                            ? "text-neutral-500 hover:text-neutral-800"
                            : "text-zinc-400 hover:text-zinc-200",
                          !installed && !active && "opacity-70"
                        )}
                      >
                        {t(`voice.languages.${option}Short`)}
                      </button>
                    );
                  })}
                </div>
              </div>

              {currentModel?.installed ? (
                <button
                  type="button"
                  disabled={loadingModels}
                  onClick={() => void onToggleDictation()}
                  className={twMerge(
                    "h-8 w-full rounded-lg border px-3 text-xs font-medium flex items-center justify-center gap-x-2 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed",
                    isListening
                      ? isDay
                        ? "bg-danger-subtle-light border-danger/50 text-danger-text hover:bg-danger/20"
                        : "bg-danger/15 border-danger/50 text-danger-hover hover:bg-danger/25"
                      : isDay
                      ? "bg-white border-gray-300 text-neutral-800 hover:bg-gray-100"
                      : "bg-zinc-800 border-zinc-700 text-zinc-100 hover:bg-zinc-700"
                  )}
                >
                  {isListening ? <MicOff size={14} /> : <Mic size={14} />}
                  <span>
                    {isListening ? t("voice.micStop") : t("voice.micStart")}
                  </span>
                </button>
              ) : (
                <div
                  className={twMerge(
                    "rounded-lg border p-2.5 flex flex-col gap-y-2",
                    isDay
                      ? "bg-gray-50 border-gray-200 text-neutral-700"
                      : "bg-zinc-800/60 border-zinc-700 text-zinc-200"
                  )}
                >
                  <p className="text-xs leading-relaxed">
                    {t("voice.prompt.description", {
                      lang: t(`voice.prompt.langNames.${lang}`),
                    })}
                  </p>

                  <button
                    type="button"
                    disabled={loadingModels}
                    onClick={() => {
                      onOpenChange(false);
                      onGoToTtsSettings();
                    }}
                    className={twMerge(
                      "h-7 px-2.5 rounded-md text-xs font-medium flex items-center justify-center gap-x-1.5 outline-none focus-visible:ring-2 focus-visible:ring-accent cursor-pointer disabled:opacity-40",
                      isDay
                        ? "bg-accent-text text-white hover:opacity-90"
                        : "bg-accent text-ink hover:bg-accent-hover"
                    )}
                  >
                    <Settings size={12} />
                    <span>{t("voice.prompt.downloadModel")}</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {showVoiceSection && showTtsSection && (
            <div className={twMerge("h-px w-full", isDay ? "bg-gray-200" : "bg-zinc-800")} />
          )}

          {/* Lectura en voz alta (TTS) */}
          {showTtsSection && (
            <div className="flex flex-col gap-y-2">
              <div className="flex items-center justify-between gap-x-2">
                <span
                  className={twMerge(
                    "text-xs font-medium",
                    isDay ? "text-neutral-500" : "text-zinc-400"
                  )}
                >
                  {t("tts.title")}
                </span>

                <div
                  role="group"
                  aria-label={t("voice.languageLabel")}
                  className={twMerge(
                    "inline-flex items-center rounded-md p-0.5 text-xs font-medium",
                    isDay ? "bg-gray-100" : "bg-zinc-800"
                  )}
                >
                  {LANGS.map(option => {
                    const active = ttsLang === option;
                    const installed = ttsModels.some(
                      m => m.installed && m.id.startsWith(`${option}-`)
                    );
                    return (
                      <button
                        key={option}
                        type="button"
                        onClick={() => void onChangeTtsLang(option)}
                        aria-pressed={active}
                        title={t(`voice.languages.${option}`)}
                        className={twMerge(
                          "px-2 py-0.5 rounded transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent cursor-pointer",
                          active
                            ? isDay
                              ? "bg-white text-neutral-900 shadow-sm"
                              : "bg-zinc-700 text-white"
                            : isDay
                            ? "text-neutral-500 hover:text-neutral-800"
                            : "text-zinc-400 hover:text-zinc-200",
                          !installed && !active && "opacity-70"
                        )}
                      >
                        {t(`voice.languages.${option}Short`)}
                      </button>
                    );
                  })}
                </div>
              </div>

              {isTtsInstalled || isTtsActive ? (
                <button
                  type="button"
                  disabled={ttsLoadingModels}
                  onClick={() => {
                    if (isTtsActive) {
                      void onStopTts();
                    } else {
                      onOpenChange(false);
                      void onReadAloud();
                    }
                  }}
                  className={twMerge(
                    "h-8 w-full rounded-lg border px-3 text-xs font-medium flex items-center justify-center gap-x-2 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed",
                    isTtsActive
                      ? isDay
                        ? "bg-danger-subtle-light border-danger/50 text-danger-text hover:bg-danger/20"
                        : "bg-danger/15 border-danger/50 text-danger-hover hover:bg-danger/25"
                      : isDay
                      ? "bg-white border-gray-300 text-neutral-800 hover:bg-gray-100"
                      : "bg-zinc-800 border-zinc-700 text-zinc-100 hover:bg-zinc-700"
                  )}
                >
                  {isTtsActive ? <Square size={13} /> : <Volume2 size={14} />}
                  <span>{isTtsActive ? t("tts.stopVoice") : t("tts.readAloud")}</span>
                </button>
              ) : (
                <div
                  className={twMerge(
                    "rounded-lg border p-2.5 flex flex-col gap-y-2",
                    isDay
                      ? "bg-gray-50 border-gray-200 text-neutral-700"
                      : "bg-zinc-800/60 border-zinc-700 text-zinc-200"
                  )}
                >
                  <p className="text-xs leading-relaxed">
                    {t("tts.models.notInstalledGoToSettings")}
                  </p>

                  <button
                    type="button"
                    disabled={ttsLoadingModels}
                    onClick={() => {
                      onOpenChange(false);
                      onGoToTtsSettings();
                    }}
                    className={twMerge(
                      "h-7 px-2.5 rounded-md text-xs font-medium flex items-center justify-center gap-x-1.5 outline-none focus-visible:ring-2 focus-visible:ring-accent cursor-pointer disabled:opacity-40",
                      isDay
                        ? "bg-accent-text text-white hover:opacity-90"
                        : "bg-accent text-ink hover:bg-accent-hover"
                    )}
                  >
                    <Settings size={12} />
                    <span>{t("tts.models.goToSettings")}</span>
                  </button>
                </div>
              )}
            </div>
          )}
              </div>
            </animated.div>
          )
      )}
      </div>

      {showTtsSection && isTtsActive && !isOpen && (
        <TtsPlaybackBar
          isDay={isDay}
          status={ttsStatus}
          rate={ttsRate}
          onPause={onPauseTts}
          onResume={onResumeTts}
          onStop={onStopTts}
          onChangeRate={onChangeTtsRate}
        />
      )}
    </>
  );
}
