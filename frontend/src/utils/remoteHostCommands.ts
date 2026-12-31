import { requestHostAction, type HostActionResult } from './hostActions.ts';

export type RemoteHostCommandPresetId = 'lock' | 'sleep' | 'display_off';

export interface RemoteHostCommandPresetFlags {
  lock: boolean;
  sleep: boolean;
  displayOff: boolean;
}

export const DEFAULT_REMOTE_HOST_COMMAND_PRESETS: Readonly<RemoteHostCommandPresetFlags> =
  Object.freeze({
    lock: false,
    sleep: false,
    displayOff: false,
  });

export const ALL_REMOTE_HOST_COMMAND_PRESETS: readonly RemoteHostCommandPresetId[] =
  Object.freeze(['lock', 'sleep', 'display_off']);

export interface RemoteHostCommandPresetMeta {
  id: RemoteHostCommandPresetId;
  settingKey: keyof RemoteHostCommandPresetFlags;
  isDestructive: boolean;
}

export const REMOTE_HOST_COMMAND_PRESET_META: readonly RemoteHostCommandPresetMeta[] =
  Object.freeze([
    { id: 'lock', settingKey: 'lock', isDestructive: false },
    { id: 'sleep', settingKey: 'sleep', isDestructive: true },
    { id: 'display_off', settingKey: 'displayOff', isDestructive: true },
  ]);

export function normalizeRemoteHostCommandPresets(
  raw?: Partial<RemoteHostCommandPresetFlags> | null
): RemoteHostCommandPresetFlags {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_REMOTE_HOST_COMMAND_PRESETS };
  }
  return {
    lock: raw.lock === true,
    sleep: raw.sleep === true,
    displayOff: raw.displayOff === true,
  };
}

export function normalizeSupportedHostCommandPresets(
  raw?: unknown
): RemoteHostCommandPresetId[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const allowed = new Set<string>(ALL_REMOTE_HOST_COMMAND_PRESETS);
  const out: RemoteHostCommandPresetId[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && allowed.has(item)) {
      const id = item as RemoteHostCommandPresetId;
      if (!out.includes(id)) {
        out.push(id);
      }
    }
  }
  return out;
}

export function isPresetEnabled(
  flags: RemoteHostCommandPresetFlags,
  preset: RemoteHostCommandPresetId
): boolean {
  switch (preset) {
    case 'lock':
      return flags.lock === true;
    case 'sleep':
      return flags.sleep === true;
    case 'display_off':
      return flags.displayOff === true;
  }
}

export function getEnabledSupportedPresets(
  flags: RemoteHostCommandPresetFlags,
  supportedPresets: readonly RemoteHostCommandPresetId[]
): RemoteHostCommandPresetId[] {
  const supportedSet = new Set(supportedPresets);
  return ALL_REMOTE_HOST_COMMAND_PRESETS.filter(
    (preset) => supportedSet.has(preset) && isPresetEnabled(flags, preset)
  );
}

export interface TriggerRemoteHostCommandOptions {
  fallbackError: string;
  forbiddenError: string;
  networkError: string;
  unavailableError: string;
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
}

export interface TriggerRemoteHostCommandResponse {
  success?: boolean;
  preset?: RemoteHostCommandPresetId;
  executedAt?: number;
  code?: string;
  retryAfterMs?: number;
}

export function triggerRemoteHostCommandPreset(
  preset: RemoteHostCommandPresetId,
  options: TriggerRemoteHostCommandOptions
): Promise<HostActionResult<TriggerRemoteHostCommandResponse>> {
  return requestHostAction<TriggerRemoteHostCommandResponse>(
    '/api/remote-commands/preset',
    { preset },
    {
      fallbackError: options.fallbackError,
      forbiddenError: options.forbiddenError,
      networkError: options.networkError,
      unavailableError: options.unavailableError,
      fetchImpl: options.fetchImpl,
      headers: options.headers,
    }
  );
}
