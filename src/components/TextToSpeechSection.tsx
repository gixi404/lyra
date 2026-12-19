import { Check, Download, Play, Square, Trash2, Volume2 } from "lucide-react";
import { useState } from "react";
import { twMerge } from "tailwind-merge";
import InfoTooltip from "./InfoTooltip.tsx";
import { useTextToSpeech, type TtsModelProgress } from "../hooks/useTextToSpeech.ts";
import { useTranslation } from "../i18n/index.ts";
import { configStore } from "../store/configStore.ts";
import { useToastStore } from "../store/toastStore.ts";
import { formatModelSizeMb } from "../utils/voiceDictation.ts";

interface TextToSpeechSectionProps {
  isDay: boolean;
}

const ORDERED_VOICE_IDS = ["es-male", "es-female", "en-male", "en-female"] as const;

const VOICE_I18N_KEYS = {
  "es-male": "tts.voices.esMale",
  "es-female": "tts.voices.esFemale",
  "en-male": "tts.voices.enMale",
  "en-female": "tts.voices.enFemale",
} as const;

function calcTtsPercent(progress?: TtsModelProgress): number {
  if (!progress || progress.totalBytes <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((progress.downloadedBytes / progress.totalBytes) * 100)));
}

export default function TextToSpeechSection({ isDay }: TextToSpeechSectionProps) {
  const { t } = useTranslation();
  const appLang = configStore(state => state.language);
  const addToast = useToastStore(state => state.addToast);
  const {
    isAvailable,
    loading,
    models,
    loadingModels,
    downloadProgress,
    selectedVoiceId,
    setSelectedVoiceId,
    status,
    previewVoice,
    stop,
    downloadModel,
    deleteModel,
  } = useTextToSpeech();
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);

  if (!loading && !isAvailable) {
    return null;
  }

  const isPlaying = status !== "idle";
  const isAnyDownloading =
    Object.keys(downloadProgress).length > 0 || models.some(m => m.downloading);
  const isAnyBusy = isAnyDownloading || deletingId !== null || loadingModels;

  const getProgressLabel = (progress: TtsModelProgress): string => {
    if (progress.phase === "extracting") return t("tts.models.extracting");
    return t("tts.models.downloading", {
      percent: calcTtsPercent(progress),
    });
  };

  const handleDownload = async (id: (typeof ORDERED_VOICE_IDS)[number]) => {
    const label = t(VOICE_I18N_KEYS[id]);
    const res = await downloadModel(id);
    if (res.ok) {
      setSelectedVoiceId(id);
      addToast("success", t("tts.models.downloadSuccess", { name: label }));
    } else if (res.cancelled) {
      addToast("info", t("tts.models.downloadCancelled"));
    } else {
      addToast(
        "error",
        res.error
          ? `${t("tts.models.downloadError", { name: label })}: ${res.error}`
          : t("tts.models.downloadError", { name: label })
      );
    }
  };

  const handleDelete = async (id: (typeof ORDERED_VOICE_IDS)[number]) => {
    const label = t(VOICE_I18N_KEYS[id]);
    setDeletingId(id);
    try {
      const ok = await deleteModel(id);
      if (ok) {
        addToast("success", t("tts.models.deleteSuccess", { name: label }));
      } else {
        addToast("error", t("tts.models.deleteError", { name: label }));
      }
    } finally {
      setDeletingId(null);
    }
  };

  const actionButtonClass = twMerge(
    "h-[30px] text-xs font-medium rounded-md border px-2.5 flex items-center gap-x-1.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed",
    isDay
      ? "bg-white border-gray-300 text-neutral-800 hover:bg-gray-100"
      : "bg-zinc-900 border-zinc-700 text-zinc-200 hover:bg-zinc-800"
  );

  const deleteButtonClass = twMerge(
    "h-[30px] text-xs font-medium rounded-md border px-2.5 flex items-center gap-x-1.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed",
    isDay
      ? "bg-white border-gray-300 text-danger-text hover:bg-danger-subtle-light hover:border-danger/40"
      : "bg-zinc-900 border-zinc-700 text-zinc-300 hover:text-danger-hover hover:bg-danger/10 hover:border-danger/40"
  );

  return (
    <div className="w-full flex flex-col gap-y-3">
      <div className="flex items-center gap-x-2 sm:gap-x-3">
        <Volume2 size={20} className="shrink-0 sm:w-[22px] sm:h-[22px]" />
        <div className="flex items-center gap-x-2 min-w-0">
          <p className={twMerge("text-sm font-medium", isDay ? "text-neutral-900" : "text-zinc-100")}>
            {t("tts.title")}
          </p>
          <InfoTooltip text={t("tts.subtitle")} />
        </div>
      </div>

      <div className="flex flex-col gap-y-2.5 pl-7">
        {/* Lista de las 4 voces en el orden exacto */}
        {ORDERED_VOICE_IDS.map(id => {
          const model = models.find(m => m.id === id);
          const progress = downloadProgress[id];
          const isDownloading = Boolean(progress) || Boolean(model?.downloading);
          const isDeleting = deletingId === id;
          const installed = Boolean(model?.installed);
          const isActive = selectedVoiceId === id;
          const isTestingThis = isPlaying && testingId === id;
          const approxLabel = formatModelSizeMb(model?.approxDownloadSize ?? 67_200_000);
          const diskLabel = formatModelSizeMb(model?.sizeOnDisk ?? 0);
          const percent = calcTtsPercent(progress);

          return (
            <div
              key={id}
              className={twMerge(
                "flex items-center justify-between gap-x-3 rounded-lg border px-3 py-2",
                isDay ? "border-gray-200 bg-gray-50/70" : "border-zinc-800 bg-zinc-900/60"
              )}
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span
                    className={twMerge(
                      "text-xs sm:text-sm font-medium",
                      isDay ? "text-neutral-900" : "text-zinc-100"
                    )}
                  >
                    {t(VOICE_I18N_KEYS[id])}
                  </span>
                  <span
                    className={twMerge(
                      "text-xs",
                      installed
                        ? isDay
                          ? "text-accent-text"
                          : "text-accent"
                        : isDay
                        ? "text-neutral-500"
                        : "text-zinc-400"
                    )}
                  >
                    {isDownloading && progress
                      ? getProgressLabel(progress)
                      : installed
                      ? t("tts.models.installed", { size: diskLabel })
                      : t("tts.models.notInstalled")}
                  </span>
                </div>

                {isDownloading && progress && (
                  <div
                    className={twMerge(
                      "mt-1.5 h-1.5 w-full rounded-full overflow-hidden",
                      isDay ? "bg-gray-200" : "bg-zinc-800"
                    )}
                  >
                    <div
                      className="h-full bg-accent transition-all duration-150"
                      style={{ width: `${percent}%` }}
                    />
                  </div>
                )}
              </div>

              <div className="flex items-center gap-x-1.5 shrink-0">
                {isDownloading ? null : installed ? (
                  <>
                    <button
                      type="button"
                      onClick={() => setSelectedVoiceId(id)}
                      aria-pressed={isActive}
                      className={twMerge(
                        actionButtonClass,
                        isActive &&
                          (isDay
                            ? "bg-accent-subtle border-accent/40 text-accent-text font-semibold"
                            : "bg-accent/15 border-accent/40 text-accent font-semibold")
                      )}
                    >
                      {isActive && <Check size={12} />}
                      <span>{isActive ? t("tts.models.active") : t("tts.models.useVoice")}</span>
                    </button>

                    <button
                      type="button"
                      disabled={isDeleting}
                      onClick={() => {
                        if (isTestingThis) {
                          setTestingId(null);
                          void stop();
                        } else {
                          setTestingId(id);
                          void previewVoice(appLang, id);
                        }
                      }}
                      className={actionButtonClass}
                    >
                      {isTestingThis ? <Square size={12} /> : <Play size={12} />}
                      <span>{isTestingThis ? t("tts.stopVoice") : t("tts.testVoice")}</span>
                    </button>

                    <button
                      type="button"
                      disabled={isAnyBusy}
                      onClick={() => void handleDelete(id)}
                      aria-label={`${t("tts.models.delete")} ${t(VOICE_I18N_KEYS[id])}`}
                      className={deleteButtonClass}
                    >
                      <Trash2 size={13} />
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={isAnyBusy}
                    onClick={() => void handleDownload(id)}
                    className={actionButtonClass}
                  >
                    <Download size={13} />
                    <span>
                      {t("tts.models.download")} ({approxLabel})
                    </span>
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
