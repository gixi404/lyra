import { useState } from "react";
import { createPortal } from "react-dom";
import { twMerge } from "tailwind-merge";
import { AlertTriangle, CheckCircle2, Cloud, X } from "lucide-react";
import { useSyncStore } from "../store/syncStore.ts";
import { configStore } from "../store/configStore.ts";
import { themes } from "../utils/helpers.ts";
import { useTranslation } from "../i18n/index.ts";

export default function DriveConnectionModal() {
  const { t } = useTranslation();
  configStore(state => state.themeTick);
  const { isDay } = themes();

  const pendingAccountTransition = useSyncStore(state => state.pendingAccountTransition);
  const userEmail = useSyncStore(state => state.userEmail);
  const loginComplete = useSyncStore(state => state.loginComplete);
  const logout = useSyncStore(state => state.logout);
  const persistentNotifications = useSyncStore(state => state.persistentNotifications);
  const acknowledgeNotification = useSyncStore(state => state.acknowledgeNotification);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nextNotification = persistentNotifications.find(n => !n.acknowledged) ?? null;

  if (!pendingAccountTransition && !nextNotification) {
    return null;
  }

  async function handleCompleteLogin(copyLocalToAccount: boolean): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await loginComplete(copyLocalToAccount);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleCancelTransition(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      useSyncStore.setState({ pendingAccountTransition: false });
      await logout();
    } finally {
      setBusy(false);
    }
  }

  async function handleAcknowledge(notificationId: string): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await acknowledgeNotification(notificationId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const cardClass = twMerge(
    "w-full max-w-md rounded-xl border p-5 shadow-2xl flex flex-col gap-4",
    isDay
      ? "bg-white border-neutral-200 text-neutral-900"
      : "bg-zinc-900 border-zinc-800 text-zinc-100"
  );

  const subTextClass = isDay ? "text-neutral-600" : "text-zinc-400";
  const secondaryBtnClass = twMerge(
    "px-3.5 py-2 rounded-lg text-xs font-medium border transition-colors cursor-pointer disabled:opacity-50",
    isDay
      ? "bg-white border-neutral-300 text-neutral-800 hover:bg-neutral-50"
      : "bg-zinc-800 border-zinc-700 text-zinc-200 hover:bg-zinc-700"
  );

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
    >
      {pendingAccountTransition ? (
        <div className={cardClass}>
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <Cloud size={20} className="text-sky-500 shrink-0" />
              <h2 className="text-sm font-semibold">
                {t("sync.connectionModalTitle")}
              </h2>
            </div>
            <button
              type="button"
              onClick={() => void handleCancelTransition()}
              disabled={busy}
              aria-label={t("common.close")}
              className="p-1 rounded-md opacity-70 hover:opacity-100 cursor-pointer"
            >
              <X size={16} />
            </button>
          </div>

          <p className={twMerge("text-xs leading-relaxed", subTextClass)}>
            {t("sync.signedInAsPrefix")}
            <span className="font-medium">{userEmail ?? t("sync.yourGoogleAccount")}</span>.
            {" "}{t("sync.connectionModalBody")}
          </p>

          {error && (
            <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-400">
              {error}
            </div>
          )}

          <div className="flex flex-col gap-2 pt-1">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleCompleteLogin(false)}
              className="w-full px-3.5 py-2.5 rounded-lg text-xs font-medium bg-sky-600 hover:bg-sky-500 text-white transition-colors cursor-pointer disabled:opacity-50"
            >
              {t("sync.useCleanSpace")}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleCompleteLogin(true)}
              className={secondaryBtnClass}
            >
              {t("sync.copyLocalNotesToAccount")}
            </button>
          </div>
        </div>
      ) : nextNotification ? (
        <div className={cardClass}>
          <div className="flex items-center gap-2.5">
            <AlertTriangle size={18} className="text-amber-500 shrink-0" />
            <h2 className="text-sm font-semibold">{nextNotification.title}</h2>
          </div>
          <p className={twMerge("text-xs leading-relaxed", subTextClass)}>
            {nextNotification.message}
          </p>
          {error && (
            <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-400">
              {error}
            </div>
          )}
          <div className="flex justify-end pt-1">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleAcknowledge(nextNotification.notification_id)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-sky-600 hover:bg-sky-500 text-white transition-colors cursor-pointer disabled:opacity-50"
            >
              <CheckCircle2 size={14} />
              <span>{t("common.understood")}</span>
            </button>
          </div>
        </div>
      ) : null}
    </div>,
    document.body
  );
}
