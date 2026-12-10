import { invoke } from "@tauri-apps/api/core";
import { t } from "../i18n/index.ts";

export type DefaultAppOutcome =
  | { type: "already_default"; message: string }
  | { type: "configured_automatically"; configured_mimes: string[]; message: string }
  | { type: "partially_configured"; configured_mimes: string[]; failed_mimes: string[]; message: string }
  | { type: "manual_settings_opened"; message: string }
  | { type: "instructions_needed"; reason: string }
  | { type: "error"; message: string };

export interface DefaultAppSettingsResult {
  os: "windows" | "linux" | "macos" | string;
  outcome: DefaultAppOutcome;
}

export type DefaultAppAssociationStatus =
  | { status: "all_default" }
  | { status: "partial"; txt_default: boolean; md_default: boolean }
  | { status: "none" }
  | { status: "unknown"; reason: string };

export interface DefaultAppStatusResult {
  os: "windows" | "linux" | "macos" | string;
  status: DefaultAppAssociationStatus;
}

export interface DefaultAppInstructions {
  title: string;
  steps: string[];
}

/**
 * Consulta el estado real de las asociaciones de archivos en el sistema operativo
 * para determinar si Lyra es la aplicación predeterminada para .txt y .md.
 */
export async function checkDefaultAppStatus(): Promise<DefaultAppStatusResult> {
  try {
    return await invoke<DefaultAppStatusResult>("get_default_app_status");
  } catch (err) {
    const os = await getEffectiveOs();
    return {
      os,
      status: {
        status: "unknown",
        reason: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

/**
 * Detecta el sistema operativo del cliente actual a través del backend Tauri
 * o mediante el entorno del navegador/Node como fallback seguro.
 */
export async function getEffectiveOs(): Promise<"windows" | "linux" | "macos" | string> {
  try {
    const os = await invoke<string>("get_platform_os");
    if (os) return os.toLowerCase();
  } catch {
    // Entorno de prueba o sin IPC activo
  }
  return detectFallbackOs();
}

export function detectFallbackOs(userAgent?: string, platform?: string): "windows" | "linux" | "macos" {
  const ua = (userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : "")).toLowerCase();
  const plat = (platform ?? (typeof navigator !== "undefined" ? (navigator as unknown as { platform?: string }).platform : "") ?? "").toLowerCase();

  if (plat.includes("win") || ua.includes("windows")) {
    return "windows";
  }
  if (plat.includes("mac") || ua.includes("macintosh") || ua.includes("mac os")) {
    return "macos";
  }
  return "linux";
}

/**
 * Invoca el backend de Tauri para abrir la configuración del sistema operativo.
 */
export async function configureDefaultApp(): Promise<DefaultAppSettingsResult> {
  try {
    return await invoke<DefaultAppSettingsResult>("open_default_apps_settings");
  } catch (err) {
    const os = await getEffectiveOs();
    return {
      os,
      outcome: {
        type: "instructions_needed",
        reason: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

/**
 * Devuelve las instrucciones estructuradas para el sistema operativo especificado.
 */
export function getDefaultAppInstructions(os: string): DefaultAppInstructions {
  const normalized = os.toLowerCase();

  if (normalized === "macos") {
    return {
      title: t("preferences.defaultAppInstructions.title"),
      steps: [
        t("preferences.defaultAppInstructions.macosStep1"),
        t("preferences.defaultAppInstructions.macosStep2"),
        t("preferences.defaultAppInstructions.macosStep3"),
        t("preferences.defaultAppInstructions.macosStep4"),
      ],
    };
  }

  if (normalized === "linux") {
    return {
      title: t("preferences.defaultAppInstructions.title"),
      steps: [
        t("preferences.defaultAppInstructions.linuxStep1"),
        t("preferences.defaultAppInstructions.linuxStep2"),
        t("preferences.defaultAppInstructions.linuxStep3"),
        t("preferences.defaultAppInstructions.linuxStep4"),
      ],
    };
  }

  // Windows
  return {
    title: t("preferences.defaultAppInstructions.title"),
    steps: [
      t("preferences.defaultAppInstructions.windowsStep1"),
      t("preferences.defaultAppInstructions.windowsStep2"),
      t("preferences.defaultAppInstructions.windowsStep3"),
      t("preferences.defaultAppInstructions.windowsStep4"),
    ],
  };
}
