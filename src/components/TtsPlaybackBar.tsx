import { ChevronDown, ChevronUp, Pause, Play, Square } from "lucide-react";
import { twMerge } from "tailwind-merge";
import type { TtsStatus } from "../hooks/useTextToSpeech.ts";
import { useTranslation } from "../i18n/index.ts";
import { TTS_SPEED_OPTIONS } from "../utils/ttsText.ts";

interface TtsPlaybackBarProps {
  isDay: boolean;
  status: TtsStatus;
  rate: number;
  onPause: () => Promise<void>;
  onResume: () => Promise<void>;
  onStop: () => Promise<void>;
  onChangeRate: (rate: number) => void;
}

export default function TtsPlaybackBar({
  isDay,
  status,
  rate,
  onPause,
  onResume,
  onStop,
  onChangeRate,
}: TtsPlaybackBarProps) {
  const { t } = useTranslation();

  if (status === "idle") {
    return null;
  }

  const isPaused = status === "paused";
  const currentIndex = TTS_SPEED_OPTIONS.indexOf(
    rate as (typeof TTS_SPEED_OPTIONS)[number]
  );
  const safeIndex = currentIndex === -1 ? TTS_SPEED_OPTIONS.indexOf(1.0) : currentIndex;
  const canDecrease = safeIndex > 0;
  const canIncrease = safeIndex < TTS_SPEED_OPTIONS.length - 1;

  const stepButtonClass = twMerge(
    "h-5 w-7 rounded-md flex items-center justify-center transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed",
    isDay
      ? "text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900"
      : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
  );

  return (
    <div
      role="region"
      aria-label={t("tts.playbackControls")}
      className={twMerge(
        "fixed top-[60px] right-4 sm:right-6 z-[54] no-print w-[36px] flex flex-col items-center gap-y-1 rounded-xl border py-1.5 shadow-sm backdrop-blur-sm select-none",
        isDay
          ? "bg-white/90 border-neutral-200 text-neutral-800"
          : "bg-zinc-900/90 border-zinc-800 text-zinc-100"
      )}
    >
      <button
        type="button"
        onClick={() => void (isPaused ? onResume() : onPause())}
        aria-label={isPaused ? t("tts.resume") : t("tts.pause")}
        title={isPaused ? t("tts.resume") : t("tts.pause")}
        className={twMerge(
          "h-7 w-7 rounded-lg flex items-center justify-center transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent cursor-pointer",
          isDay
            ? "hover:bg-neutral-100 text-neutral-700 hover:text-neutral-900"
            : "hover:bg-zinc-800 text-zinc-200"
        )}
      >
        {isPaused ? <Play size={14} /> : <Pause size={14} />}
      </button>

      <button
        type="button"
        onClick={() => void onStop()}
        aria-label={t("tts.stop")}
        title={t("tts.stop")}
        className={twMerge(
          "h-7 w-7 rounded-lg flex items-center justify-center transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent cursor-pointer",
          isDay
            ? "hover:bg-danger-subtle-light text-danger-text"
            : "hover:bg-danger/15 text-danger-hover"
        )}
      >
        <Square size={13} />
      </button>

      <div
        aria-hidden="true"
        className={twMerge("h-px w-4 my-0.5", isDay ? "bg-neutral-200" : "bg-zinc-800")}
      />

      <div
        role="group"
        aria-label={t("tts.speedLabel")}
        className="flex flex-col items-center gap-y-0.5"
      >
        <button
          type="button"
          disabled={!canDecrease}
          onClick={() => {
            if (canDecrease) onChangeRate(TTS_SPEED_OPTIONS[safeIndex - 1]);
          }}
          aria-label={t("tts.decreaseSpeed")}
          title={t("tts.decreaseSpeed")}
          className={stepButtonClass}
        >
          <ChevronUp size={13} />
        </button>

        <span
          className={twMerge(
            "text-[10px] font-medium tabular-nums leading-none py-0.5",
            isDay ? "text-neutral-700" : "text-zinc-200"
          )}
        >
          {rate}×
        </span>

        <button
          type="button"
          disabled={!canIncrease}
          onClick={() => {
            if (canIncrease) onChangeRate(TTS_SPEED_OPTIONS[safeIndex + 1]);
          }}
          aria-label={t("tts.increaseSpeed")}
          title={t("tts.increaseSpeed")}
          className={stepButtonClass}
        >
          <ChevronDown size={13} />
        </button>
      </div>
    </div>
  );
}
