import { invoke } from "@tauri-apps/api/core";
import {
  disable as pluginDisable,
  enable as pluginEnable,
  isEnabled as pluginIsEnabled,
} from "@tauri-apps/plugin-autostart";

export interface AutostartAdapter {
  isEnabled: () => Promise<boolean>;
  enable: () => Promise<void>;
  disable: () => Promise<void>;
}

export interface AutostartOptions {
  isDev?: boolean;
}

const defaultAdapter: AutostartAdapter = {
  isEnabled: pluginIsEnabled,
  enable: pluginEnable,
  disable: pluginDisable,
};

/**
 * Determines whether the app is running in development or a debug binary,
 * where OS startup registration must remain disabled.
 */
export async function isAutostartRestrictedInDev(
  overrideDev?: boolean,
  invokeDebug: () => Promise<boolean> = () => invoke<boolean>("is_debug_build")
): Promise<boolean> {
  const viteDev =
    overrideDev ??
    Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV);
  if (viteDev) return true;
  try {
    return Boolean(await invokeDebug());
  } catch {
    return false;
  }
}

/**
 * Queries the OS autostart state safely so web/test environments without
 * Tauri IPC resolve to `false` instead of throwing.
 */
export async function readAutostartEnabled(
  adapter: Pick<AutostartAdapter, "isEnabled"> = defaultAdapter,
  options: AutostartOptions = {}
): Promise<boolean> {
  if (options.isDev) {
    return false;
  }
  try {
    return await adapter.isEnabled();
  } catch {
    return false;
  }
}

/**
 * Enables or disables OS autostart and re-reads the actual state when possible.
 */
export async function setAutostartEnabled(
  nextEnabled: boolean,
  adapter: AutostartAdapter = defaultAdapter,
  options: AutostartOptions = {}
): Promise<{ ok: boolean; enabled: boolean }> {
  if (options.isDev) {
    return { ok: false, enabled: false };
  }
  try {
    if (nextEnabled) {
      await adapter.enable();
    } else {
      await adapter.disable();
    }
    try {
      const actual = await adapter.isEnabled();
      return { ok: true, enabled: actual };
    } catch {
      return { ok: true, enabled: nextEnabled };
    }
  } catch {
    const current = await readAutostartEnabled(adapter);
    return { ok: false, enabled: current };
  }
}
