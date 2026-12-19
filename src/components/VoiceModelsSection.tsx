import { Download, Mic, Trash2 } from "lucide-react";
import { useState } from "react";
import { twMerge } from "tailwind-merge";
import InfoTooltip from "./InfoTooltip.tsx";
import { useVoiceDictation } from "../hooks/useVoiceDictation.ts";
import { useTranslation } from "../i18n/index.ts";
import { useToastStore } from "../store/toastStore.ts";
import {
  computeDownloadPercent,
  formatModelSizeMb,
  type VoiceLang,
  type VoiceModelProgress,
} from "../utils/voiceDictation.ts";

interface VoiceModelsSectionProps {
  isDay: boolean;
}

const ORDERED_LANGS: readonly VoiceLang[] = ["es", "en"];

export default function VoiceModelsSection({ isDay }: VoiceModelsSectionProps) {
  const { t } = useTranslation();
  const { models, loadingModels, downloadProgress, downloadModel, deleteModel } =
    useVoiceDictation();
  const [deletingLang, setDeletingLang] = useState<VoiceLang | null>(null);
  const addToast = useToastStore(state => state.addToast);

  // Si el backend nativo no tiene soporte de voz (ej. fuera de Linux/Windows x64),
  // no mostramos controles inoperativos.
  if (!loadingModels && models.length === 0) {
    return null;
  }

  const getProgressLabel = (progress: VoiceModelProgress): string => {
    if (progress.phase === "verifying") return t("voice.models.verifying");
    if (progress.phase === "extracting") return t("voice.models.extracting");
    return t("voice.models.downloading", { percent: computeDownloadPercent(progress) });
  };

  const handleDownload = async (lang: VoiceLang) => {
    const langLabel = t(`voice.languages.${lang}`);
    const ok = await downloadModel(lang);
    if (ok) {
      addToast("success", t("voice.models.downloadSuccess", { lang: langLabel }));
    } else {
      addToast("info", t("voice.models.downloadCancelled"));
    }
  };

  const handleDelete = async (lang: VoiceLang) => {
    const langLabel = t(`voice.languages.${lang}`);
    setDeletingLang(lang);
    try {
      const ok = await deleteModel(lang);
      if (ok) {
        addToast("success", t("voice.models.deleteSuccess", { lang: langLabel }));
      } else {
        addToast("error", t("voice.models.deleteError", { lang: langLabel }));
      }
    } finally {
      setDeletingLang(null);
    }
  };

  const isAnyDownloading =
    Object.keys(downloadProgress).length > 0 || models.some(m => m.downloading);
  const isAnyBusy = isAnyDownloading || deletingLang !== null || loadingModels;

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
        <Mic size={20} className="shrink-0 sm:w-[22px] sm:h-[22px]" />
        <div className="flex items-center gap-x-2 min-w-0">
          <p className={twMerge("text-sm font-medium", isDay ? "text-neutral-900" : "text-zinc-100")}>
            {t("voice.title")}
          </p>
          <InfoTooltip text={t("voice.subtitle")} />
        </div>
      </div>

      <div className="flex flex-col gap-y-2 pl-7">
        {ORDERED_LANGS.map(lang => {
          const model = models.find(m => m.lang === lang);
          const progress = downloadProgress[lang];
          const isDownloading = Boolean(progress) || Boolean(model?.downloading);
          const isDeleting = deletingLang === lang;
          const installed = Boolean(model?.installed);
          const approxLabel = formatModelSizeMb(
            model?.approxDownloadSize ?? (lang === "es" ? 39_817_833 : 41_205_931)
          );
          const diskLabel = formatModelSizeMb(model?.sizeOnDisk ?? 0);
          const percent = computeDownloadPercent(progress);

          return (
            <div
              key={lang}
              className={twMerge(
                "flex items-center justify-between gap-x-3 rounded-lg border px-3 py-2",
                isDay ? "border-gray-200 bg-gray-50/70" : "border-zinc-800 bg-zinc-900/60"
              )}
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-x-2">
                  <span
                    className={twMerge(
                      "text-xs sm:text-sm font-medium",
                      isDay ? "text-neutral-900" : "text-zinc-100"
                    )}
                  >
                    {t(`voice.languages.${lang}`)}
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
                      ? t("voice.models.installed", { size: diskLabel })
                      : t("voice.models.notInstalled")}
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

              {!isDownloading && (
                <div className="shrink-0 flex items-center gap-x-1.5">
                  {installed ? (
                    <button
                      type="button"
                      disabled={isAnyBusy}
                      onClick={() => void handleDelete(lang)}
                      className={deleteButtonClass}
                    >
                      <Trash2 size={13} className="shrink-0" />
                      <span>
                        {isDeleting ? t("voice.models.deleting") : t("voice.models.delete")}
                      </span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={isAnyBusy}
                      onClick={() => void handleDownload(lang)}
                      className={actionButtonClass}
                    >
                      <Download size={13} className="shrink-0" />
                      <span>
                        {t("voice.models.download")} ({approxLabel})
                      </span>
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
