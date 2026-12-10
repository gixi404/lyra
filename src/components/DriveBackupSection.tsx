import { useState } from "react";
import { twMerge } from "tailwind-merge";
import { AlertTriangle, CheckCircle2, LogOut } from "lucide-react";
import { useSyncStore } from "../store/syncStore.ts";
import { GDRIVE_REMOTE_SYNC_ENABLED } from "../utils/gdriveRemote.ts";
import InfoTooltip from "./InfoTooltip.tsx";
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
  const healthStatus = useSyncStore(state => state.healthStatus);
  const login = useSyncStore(state => state.login);
  const logoutV3 = useSyncStore(state => state.logoutV3);

  const [showDisconnectModal, setShowDisconnectModal] = useState(false);

  if (!GDRIVE_REMOTE_SYNC_ENABLED) {
    return null;
  }

  const labelClass = isDay ? "text-neutral-900" : "text-white";
  const mutedClass = isDay ? "text-neutral-600" : "text-zinc-400";
  const connectBtnClass = twMerge(
    "cursor-pointer px-3 flex items-center justify-center gap-x-2 disabled:opacity-40 disabled:cursor-not-allowed",
    "w-[144px] sm:w-[160px] shrink-0 h-10 rounded-md border text-xs sm:text-sm font-medium shadow-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-accent",
    isDay
      ? "bg-white text-gray-900 border-gray-300 enabled:hover:bg-gray-50"
      : "bg-[#1A1A1A] text-zinc-100 border-zinc-700 enabled:hover:bg-[#303030]"
  );
  const btnClass = twMerge(
    "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer disabled:opacity-40",
    isDay
      ? "bg-white text-gray-900 border-gray-300 hover:bg-gray-50 shadow-sm"
      : "bg-[#1A1A1A] text-zinc-100 border-zinc-700 hover:bg-[#303030] shadow-sm"
  );

  const actionAlert =
    healthStatus === "QuotaExceeded"
      ? "Sin espacio disponible en Google Drive. Libera espacio para continuar respaldando."
      : healthStatus === "ProtocolUnsupported"
        ? "La copia en Drive fue creada por una versión más reciente de Lyra. Actualiza la aplicación."
        : healthStatus === "NeedsAttention" && lastError
          ? lastError
          : lastError;

  return (
    <div className="w-full flex flex-col gap-y-3">
      <div className="flex justify-between items-center w-full gap-x-2">
        <div className="flex items-center gap-x-2 sm:gap-x-3 min-w-0">
          <GoogleDriveIcon size={24} className="shrink-0 sm:w-[26px] sm:h-[26px]" />
          <p className={`text-sm sm:text-md font-medium ${isDay ? "text-neutral-900" : "text-zinc-100"}`}>
            Google Drive
          </p>
          <InfoTooltip text="Respalda tus carpetas, archivos y preferencias de Lyra en Google Drive" />
        </div>

        {!isConnected ? (
          <button
            type="button"
            disabled={isSyncing}
            onClick={() => void login()}
            className={connectBtnClass}
          >
            <span>{isSyncing ? "Conectando..." : "Conectar"}</span>
          </button>
        ) : (
          !actionAlert && (
            <span className="inline-flex items-center gap-1 text-xs text-emerald-500 font-medium shrink-0">
              <CheckCircle2 size={13} /> Respaldo automático activo
            </span>
          )
        )}
      </div>

      {isConnected && (
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-col">
              <span className={twMerge("text-xs font-medium", labelClass)}>
                {userEmail ?? "Cuenta conectada"}
              </span>
              <span className={twMerge("text-[11px]", mutedClass)}>
                {lastSyncTimestamp
                  ? `Última copia exitosa: ${new Date(lastSyncTimestamp).toLocaleString()}`
                  : "Sin copias registradas aún"}
              </span>
            </div>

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
      )}

      {actionAlert && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-500 flex items-center gap-2">
          <AlertTriangle size={14} className="shrink-0" />
          <span>{actionAlert}</span>
        </div>
      )}

      <Modal
        isOpen={showDisconnectModal}
        title="Desconectar Google Drive"
        description="Tus archivos permanecerán guardados en tu equipo y en Google Drive."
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

function GoogleDriveIcon({ size = 16, className = "" }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 87.3 78"
      aria-hidden="true"
      className={className}
    >
      <path d="m6.6 66.85 3.85 6.65c.8 1.4 1.95 2.5 3.3 3.3l13.75-23.8h-27.5c0 1.55.4 3.1 1.2 4.5z" fill="#0066da" />
      <path d="m43.65 25-13.75-23.8c-1.35.8-2.5 1.9-3.3 3.3l-25.4 44a9.06 9.06 0 0 0 -1.2 4.5h27.5z" fill="#00ac47" />
      <path d="m73.55 76.8c1.35-.8 2.5-1.9 3.3-3.3l1.6-2.75 7.65-13.25c.8-1.4 1.2-2.95 1.2-4.5h-27.502l5.852 11.5z" fill="#ea4335" />
      <path d="m43.65 25 13.75-23.8c-1.35-.8-2.9-1.2-4.5-1.2h-18.5c-1.6 0-3.15.45-4.5 1.2z" fill="#00832d" />
      <path d="m59.8 53h-32.3l-13.75 23.8c1.35.8 2.9 1.2 4.5 1.2h50.8c1.6 0 3.15-.45 4.5-1.2z" fill="#2684fc" />
      <path d="m73.4 26.5-12.7-22c-.8-1.4-1.95-2.5-3.3-3.3l-13.75 23.8 16.15 28h27.45c0-1.55-.4-3.1-1.2-4.5z" fill="#ffba00" />
    </svg>
  );
}
