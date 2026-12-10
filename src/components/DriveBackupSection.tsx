import { useState } from "react";
import { twMerge } from "tailwind-merge";
import { AlertTriangle, CheckCircle2, Cloud, LogOut, RefreshCw } from "lucide-react";
import {
  useSyncStore,
  type ConflictRecordView,
  type ConflictResolutionAction,
} from "../store/syncStore.ts";
import { GDRIVE_REMOTE_SYNC_ENABLED } from "../utils/gdriveRemote.ts";
import Modal from "./Modal.tsx";
import { useTranslation } from "../i18n/index.ts";

interface DriveBackupSectionProps {
  isDay: boolean;
}

export default function DriveBackupSection({ isDay }: DriveBackupSectionProps) {
  const { t, locale } = useTranslation();
  const isConnected = useSyncStore(state => state.isConnected);
  const isSyncing = useSyncStore(state => state.isSyncing);
  const userEmail = useSyncStore(state => state.userEmail);
  const lastSyncTimestamp = useSyncStore(state => state.lastSyncTimestamp);
  const lastError = useSyncStore(state => state.lastError);
  const autoBackupEnabled = useSyncStore(state => state.autoBackupEnabled);
  const healthStatus = useSyncStore(state => state.healthStatus);
  const skippedItems = useSyncStore(state => state.skippedItems);
  const unresolvedConflicts = useSyncStore(state => state.unresolvedConflicts);
  const login = useSyncStore(state => state.login);
  const logoutV3 = useSyncStore(state => state.logoutV3);
  const syncNow = useSyncStore(state => state.syncNow);
  const setAutoBackupEnabled = useSyncStore(state => state.setAutoBackupEnabled);
  const resolveConflict = useSyncStore(state => state.resolveConflict);

  const [showDisconnectModal, setShowDisconnectModal] = useState(false);
  const [resolvingId, setResolvingId] = useState<string | null>(null);

  if (!GDRIVE_REMOTE_SYNC_ENABLED) {
    return null;
  }

  const labelClass = isDay ? "text-neutral-900" : "text-white";
  const mutedClass = isDay ? "text-neutral-600" : "text-zinc-400";
  const borderClass = isDay ? "border-neutral-300" : "border-zinc-800";
  const dangerTextClass = isDay ? "text-danger-text" : "text-danger";
  const btnClass = twMerge(
    "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-40 disabled:cursor-not-allowed",
    isDay
      ? "bg-white text-gray-900 border-gray-300 enabled:hover:bg-gray-50 shadow-sm"
      : "bg-[#1A1A1A] text-zinc-100 border-zinc-700 enabled:hover:bg-[#303030] shadow-sm"
  );

  async function handleResolve(conflict: ConflictRecordView, resolution: ConflictResolutionAction): Promise<void> {
    if (resolvingId) return;
    setResolvingId(conflict.conflict_id);
    try {
      await resolveConflict(conflict.conflict_id, resolution, conflict.local_sha256);
    } finally {
      setResolvingId(null);
    }
  }

  function renderHealthBadge() {
    switch (healthStatus) {
      case "Healthy":
        return (
          <span className="inline-flex items-center gap-1 text-xs text-emerald-500 font-medium">
            <CheckCircle2 size={13} /> {t("sync.healthHealthy")}
          </span>
        );
      case "PartialWithSkipped":
        return (
          <span className="inline-flex items-center gap-1 text-xs text-amber-500 font-medium">
            <AlertTriangle size={13} /> {t("sync.healthPartial", { count: skippedItems.length })}
          </span>
        );
      case "QuotaExceeded":
        return (
          <span className={twMerge("inline-flex items-center gap-1 text-xs font-medium", dangerTextClass)}>
            <AlertTriangle size={13} /> {t("sync.healthQuota")}
          </span>
        );
      case "ProtocolUnsupported":
        return (
          <span className={twMerge("inline-flex items-center gap-1 text-xs font-medium", dangerTextClass)}>
            <AlertTriangle size={13} /> {t("sync.healthProtocol")}
          </span>
        );
      case "HasConflicts":
        return (
          <span className={twMerge("inline-flex items-center gap-1 text-xs font-medium", isDay ? "text-amber-700" : "text-amber-400")}>
            <AlertTriangle size={13} /> {t("sync.healthConflicts", { count: unresolvedConflicts.length })}
          </span>
        );
      case "NeedsAttention":
      default:
        return (
          <span className={twMerge("inline-flex items-center gap-1 text-xs font-medium", dangerTextClass)}>
            <AlertTriangle size={13} /> {t("sync.healthNeedsAttention")}
          </span>
        );
    }
  }

  return (
    <div className={twMerge("w-full flex flex-col gap-y-3 pt-4 border-t", borderClass)}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-x-2">
          <Cloud size={16} className={isDay ? "text-accent-text" : "text-accent"} />
          <h3 className={twMerge("text-xs sm:text-sm font-semibold", labelClass)}>
            {t("sync.googleDriveBackup")}
          </h3>
        </div>
        {isConnected && renderHealthBadge()}
      </div>

      {!isConnected ? (
        <div className="flex items-center justify-between gap-3">
          <p className={twMerge("text-xs leading-relaxed", mutedClass)}>
            {t("sync.backupIntro")}
          </p>
          <button
            type="button"
            disabled={isSyncing}
            onClick={() => void login()}
            className={btnClass}
          >
            <Cloud size={14} />
            <span>{isSyncing ? t("sync.connecting") : t("sync.connectAccount")}</span>
          </button>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-col">
              <span className={twMerge("text-xs font-medium", labelClass)}>
                {userEmail ?? t("sync.connectedAccountFallback")}
              </span>
              <span className={twMerge("text-[11px]", mutedClass)}>
                {lastSyncTimestamp
                  ? t("sync.lastBackup", { date: new Date(lastSyncTimestamp).toLocaleString(locale) })
                  : t("sync.noBackupsYet")}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={isSyncing}
                onClick={() => void syncNow(false, true)}
                className={btnClass}
              >
                <RefreshCw size={13} className={isSyncing ? "animate-spin" : ""} />
                <span>{isSyncing ? t("sync.backingUp") : t("sync.backupNow")}</span>
              </button>
              <button
                type="button"
                disabled={isSyncing}
                onClick={() => setShowDisconnectModal(true)}
                className={btnClass}
              >
                <LogOut size={13} />
                <span>{t("sync.disconnect")}</span>
              </button>
            </div>
          </div>

          <label className="flex items-center justify-between gap-2 cursor-pointer">
            <span className={twMerge("text-xs", labelClass)}>
              {t("sync.autoBackupLabel")}
            </span>
            <input
              type="checkbox"
              checked={autoBackupEnabled}
              onChange={e => setAutoBackupEnabled(e.target.checked)}
              className={twMerge(
                "cursor-pointer",
                isDay ? "accent-accent-text" : "accent-accent"
              )}
            />
          </label>

          <p className={twMerge("text-[11px] leading-relaxed", mutedClass)}>
            {t("sync.localTruthNotice")}
          </p>

          {lastError && (
            <div
              className={twMerge(
                "rounded-lg border px-3 py-2 text-xs",
                isDay
                  ? "border-danger/40 bg-danger-subtle text-danger-text"
                  : "border-danger/40 bg-danger/10 text-danger"
              )}
            >
              {lastError}
            </div>
          )}

          {skippedItems.length > 0 && (
            <div
              className={twMerge(
                "rounded-lg border px-3 py-2 flex flex-col gap-1",
                isDay
                  ? "border-amber-300 bg-amber-50 text-amber-900"
                  : "border-amber-500/40 bg-amber-500/10 text-amber-400"
              )}
            >
              <span className={twMerge("text-xs font-medium", isDay ? "text-amber-800" : "text-amber-400")}>
                {t("sync.skippedItemsTitle", { count: skippedItems.length })}
              </span>
              <ul className={twMerge("text-[11px] list-disc pl-4", isDay ? "text-amber-800" : "text-amber-300/90")}>
                {skippedItems.map(item => (
                  <li key={item.rel_path}>
                    {item.rel_path} — {item.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {unresolvedConflicts.length > 0 && (
            <div className="flex flex-col gap-2">
              {unresolvedConflicts.map(conflict => (
                <div
                  key={conflict.conflict_id}
                  className={twMerge(
                    "rounded-lg border p-3 flex flex-col gap-2",
                    isDay ? "border-amber-300 bg-amber-50" : "border-amber-500/40 bg-amber-500/10"
                  )}
                >
                  <div className="text-xs font-medium">
                    {t("sync.conflictIn", { path: conflict.rel_path })}
                  </div>
                  <div className={twMerge("text-[11px]", mutedClass)}>
                    {t("sync.backupCopyLabel", { path: conflict.conflict_copy_path })}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {conflict.kind === "DualVersion" ? (
                      <>
                        <button
                          type="button"
                          disabled={resolvingId === conflict.conflict_id}
                          onClick={() => void handleResolve(conflict, { type: "dual_version", action: "KeepLocal" })}
                          className={btnClass}
                        >
                          {t("sync.keepLocal")}
                        </button>
                        <button
                          type="button"
                          disabled={resolvingId === conflict.conflict_id}
                          onClick={() => void handleResolve(conflict, { type: "dual_version", action: "KeepRemote" })}
                          className={btnClass}
                        >
                          {t("sync.keepRemote")}
                        </button>
                        <button
                          type="button"
                          disabled={resolvingId === conflict.conflict_id}
                          onClick={() => void handleResolve(conflict, { type: "dual_version", action: "KeepBoth" })}
                          className={btnClass}
                        >
                          {t("sync.keepBoth")}
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={resolvingId === conflict.conflict_id}
                          onClick={() => void handleResolve(conflict, { type: "remote_deleted", action: "KeepLocal" })}
                          className={btnClass}
                        >
                          {t("sync.keepLocalAsNew")}
                        </button>
                        <button
                          type="button"
                          disabled={resolvingId === conflict.conflict_id}
                          onClick={() => void handleResolve(conflict, { type: "remote_deleted", action: "DiscardLocal" })}
                          className={btnClass}
                        >
                          {t("sync.discardLocalEdit")}
                        </button>
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <Modal
        isOpen={showDisconnectModal}
        title={t("sync.disconnectTitle")}
        description={t("sync.disconnectDescription")}
        confirmText={t("sync.disconnect")}
        cancelText={t("common.cancel")}
        onConfirm={() => {
          setShowDisconnectModal(false);
          void logoutV3(false);
        }}
        onClose={() => setShowDisconnectModal(false)}
      />
    </div>
  );
}
