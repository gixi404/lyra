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

interface DriveBackupSectionProps {
  isDay: boolean;
}

export default function DriveBackupSection({ isDay }: DriveBackupSectionProps) {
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
  const btnClass = twMerge(
    "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer disabled:opacity-40",
    isDay
      ? "bg-white text-gray-900 border-gray-300 hover:bg-gray-50 shadow-sm"
      : "bg-[#1A1A1A] text-zinc-100 border-zinc-700 hover:bg-[#303030] shadow-sm"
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
            <CheckCircle2 size={13} /> Respaldo al día
          </span>
        );
      case "PartialWithSkipped":
        return (
          <span className="inline-flex items-center gap-1 text-xs text-amber-500 font-medium">
            <AlertTriangle size={13} /> Respaldo parcial ({skippedItems.length} omitidos)
          </span>
        );
      case "QuotaExceeded":
        return (
          <span className="inline-flex items-center gap-1 text-xs text-red-500 font-medium">
            <AlertTriangle size={13} /> Sin espacio en Google Drive
          </span>
        );
      case "ProtocolUnsupported":
        return (
          <span className="inline-flex items-center gap-1 text-xs text-red-500 font-medium">
            <AlertTriangle size={13} /> Versión de respaldo incompatible (actualiza Lyra)
          </span>
        );
      case "HasConflicts":
        return (
          <span className="inline-flex items-center gap-1 text-xs text-amber-500 font-medium">
            <AlertTriangle size={13} /> {unresolvedConflicts.length} conflicto(s) pendiente(s)
          </span>
        );
      case "NeedsAttention":
      default:
        return (
          <span className="inline-flex items-center gap-1 text-xs text-red-500 font-medium">
            <AlertTriangle size={13} /> Requiere atención
          </span>
        );
    }
  }

  return (
    <div className={twMerge("w-full flex flex-col gap-y-3 pt-4 border-t", borderClass)}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-x-2">
          <Cloud size={16} className="text-sky-500" />
          <h3 className={twMerge("text-xs sm:text-sm font-semibold", labelClass)}>
            Copia de seguridad (Google Drive)
          </h3>
        </div>
        {isConnected && renderHealthBadge()}
      </div>

      {!isConnected ? (
        <div className="flex items-center justify-between gap-3">
          <p className={twMerge("text-xs leading-relaxed", mutedClass)}>
            Respalda tus notas, carpetas y estilos en una carpeta privada de tu Google Drive.
          </p>
          <button
            type="button"
            disabled={isSyncing}
            onClick={() => void login()}
            className={btnClass}
          >
            <Cloud size={14} />
            <span>{isSyncing ? "Conectando..." : "Conectar cuenta"}</span>
          </button>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-col">
              <span className={twMerge("text-xs font-medium", labelClass)}>
                {userEmail ?? "Cuenta conectada"}
              </span>
              <span className={twMerge("text-[11px]", mutedClass)}>
                {lastSyncTimestamp
                  ? `Último respaldo: ${new Date(lastSyncTimestamp).toLocaleString()}`
                  : "Sin respaldos completados aún"}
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
                <span>{isSyncing ? "Respaldando..." : "Respaldar ahora"}</span>
              </button>
              <button
                type="button"
                disabled={isSyncing}
                onClick={() => setShowDisconnectModal(true)}
                className={btnClass}
              >
                <LogOut size={13} />
                <span>Desconectar</span>
              </button>
            </div>
          </div>

          <label className="flex items-center justify-between gap-2 cursor-pointer">
            <span className={twMerge("text-xs", labelClass)}>
              Respaldo automático (20 s tras editar)
            </span>
            <input
              type="checkbox"
              checked={autoBackupEnabled}
              onChange={e => setAutoBackupEnabled(e.target.checked)}
              className="accent-sky-500 cursor-pointer"
            />
          </label>

          <p className={twMerge("text-[11px] leading-relaxed", mutedClass)}>
            Tus notas locales son la fuente principal de verdad. Lyra solo accede a los
            archivos creados por la aplicación en tu Drive.
          </p>

          {lastError && (
            <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-400">
              {lastError}
            </div>
          )}

          {skippedItems.length > 0 && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 flex flex-col gap-1">
              <span className="text-xs font-medium text-amber-500">
                Elementos omitidos del respaldo ({skippedItems.length})
              </span>
              <ul className="text-[11px] list-disc pl-4 text-amber-400/90">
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
                    Conflicto en {conflict.rel_path}
                  </div>
                  <div className={twMerge("text-[11px]", mutedClass)}>
                    Copia de respaldo: {conflict.conflict_copy_path}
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
                          Conservar local
                        </button>
                        <button
                          type="button"
                          disabled={resolvingId === conflict.conflict_id}
                          onClick={() => void handleResolve(conflict, { type: "dual_version", action: "KeepRemote" })}
                          className={btnClass}
                        >
                          Conservar Drive
                        </button>
                        <button
                          type="button"
                          disabled={resolvingId === conflict.conflict_id}
                          onClick={() => void handleResolve(conflict, { type: "dual_version", action: "KeepBoth" })}
                          className={btnClass}
                        >
                          Conservar ambas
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
                          Conservar local como nota nueva
                        </button>
                        <button
                          type="button"
                          disabled={resolvingId === conflict.conflict_id}
                          onClick={() => void handleResolve(conflict, { type: "remote_deleted", action: "DiscardLocal" })}
                          className={btnClass}
                        >
                          Descartar edición local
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
        title="Desconectar Google Drive"
        description="Tus notas en esta cuenta permanecerán guardadas en tu equipo y en Google Drive. ¿Quieres volver a tu espacio local?"
        confirmText="Desconectar"
        cancelText="Cancelar"
        onConfirm={() => {
          setShowDisconnectModal(false);
          void logoutV3(false);
        }}
        onClose={() => setShowDisconnectModal(false)}
      />
    </div>
  );
}
