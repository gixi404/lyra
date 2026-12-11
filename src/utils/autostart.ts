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

const defaultAdapter: AutostartAdapter = {
  isEnabled: pluginIsEnabled,
  enable: pluginEnable,
  disable: pluginDisable,
};

/**
 * Queries the OS autostart state safely so web/test environments without
 * Tauri IPC resolve to `false` instead of throwing.
 */
export async function readAutostartEnabled(
  adapter: Pick<AutostartAdapter, "isEnabled"> = defaultAdapter
): Promise<boolean> {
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
  adapter: AutostartAdapter = defaultAdapter
): Promise<{ ok: boolean; enabled: boolean }> {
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
