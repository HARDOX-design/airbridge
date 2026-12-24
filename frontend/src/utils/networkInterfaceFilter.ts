import { getFallbackTranslationLocale, translate } from '../i18n/locale.ts';
import type { TranslationKey, TranslationParams } from '../i18n/types.ts';

export type NetworkSettingsTranslator = (
  key: TranslationKey,
  params?: TranslationParams
) => string;

const defaultTranslator: NetworkSettingsTranslator = (key, params) =>
  translate(getFallbackTranslationLocale(), key, params);

export type InterfaceFilterMode = 'none' | 'allowlist' | 'blocklist';
export type TransferSpeedPresetId = 'unlimited' | '2' | '10' | '25' | 'custom';

export const BYTES_PER_MB = 1024 * 1024;
export const MAX_TRANSFER_RATE_LIMIT_BYTES_PER_SEC = 10 * 1024 * 1024 * 1024; // 10 GiB/s
export const TRANSFER_SPEED_PRESETS_MBS = [2, 10, 25] as const;

export interface NetworkSettings {
  httpPort: number;
  httpsEnabled: boolean;
  httpsPort: number;
  interfaceFilterMode: InterfaceFilterMode;
  interfacePatterns: string[];
  transferRateLimitBytesPerSec: number;
}

export interface NetworkRuntimeInfo {
  httpPort: number;
  httpsPort: number | null;
  httpsEnabled: boolean;
}

export interface NetworkAdapterEntry {
  interface: string;
  address: string;
  isWifi?: boolean;
  isEthernet?: boolean;
  isHotspot?: boolean;
  isVirtual?: boolean;
  isVpn?: boolean;
  ignored?: boolean;
}

export interface AdapterPreviewResult {
  primaryIp: string;
  allIgnored: boolean;
  adapters: Array<NetworkAdapterEntry & { ignored: boolean; isPrimary: boolean }>;
}

const MIN_NETWORK_PORT = 1024;
const MAX_NETWORK_PORT = 65535;
const MAX_INTERFACE_PATTERNS = 64;
const MAX_PATTERN_LENGTH = 64;
const ALLOWED_PATTERN_REGEX = /^[a-zA-Z0-9.*:_\-\s]+$/;

export function isValidNetworkPort(value: number | string): boolean {
  const str = String(value).trim();
  if (!str || !/^\d+$/.test(str)) return false;
  const num = Number(str);
  return Number.isInteger(num) && num >= MIN_NETWORK_PORT && num <= MAX_NETWORK_PORT;
}

export function isValidInterfacePattern(pattern: string): boolean {
  if (typeof pattern !== 'string') return false;
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > MAX_PATTERN_LENGTH) return false;
  if (!ALLOWED_PATTERN_REGEX.test(trimmed)) return false;
  if (!/[a-zA-Z0-9]/.test(trimmed)) return false;
  if (trimmed.includes('**')) return false;
  return true;
}

export function matchWildcard(text: string, pattern: string): boolean {
  const s = String(text || '').toLowerCase();
  const p = String(pattern || '').trim().toLowerCase();
  if (!p) return false;

  let si = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (si < s.length) {
    if (pi < p.length && p[pi] === s[si]) {
      si++;
      pi++;
    } else if (pi < p.length && p[pi] === '*') {
      starIdx = pi;
      matchIdx = si;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      si = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < p.length && p[pi] === '*') {
    pi++;
  }

  return pi === p.length;
}

function matchesAnyInterfacePattern(
  entry: Pick<NetworkAdapterEntry, 'interface' | 'address'>,
  patterns: readonly string[]
): boolean {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim();
    if (!pattern) continue;
    if (matchWildcard(entry.address, pattern) || matchWildcard(entry.interface, pattern)) {
      return true;
    }
  }
  return false;
}

export function evaluateAdapterPreview(
  adapters: readonly NetworkAdapterEntry[],
  mode: InterfaceFilterMode,
  patterns: readonly string[]
): AdapterPreviewResult {
  const list = Array.isArray(adapters) ? adapters : [];
  const hasActiveFilter = (mode === 'allowlist' || mode === 'blocklist') && patterns.length > 0;

  const evaluated = list.map((entry) => {
    let ignored = false;
    if (hasActiveFilter) {
      const matched = matchesAnyInterfacePattern(entry, patterns);
      ignored = mode === 'blocklist' ? matched : !matched;
    }
    return {
      ...entry,
      ignored,
      isPrimary: false,
    };
  });

  const active = evaluated.filter((entry) => !entry.ignored);
  const allIgnored = evaluated.length > 0 && active.length === 0;

  const primaryEntry = active.length > 0
    ? (active.find((entry) => !entry.isVirtual) || active[0])
    : (evaluated.find((entry) => !entry.isVirtual) || evaluated[0]);

  const primaryIp = primaryEntry?.address || 'localhost';

  return {
    primaryIp,
    allIgnored,
    adapters: evaluated.map((entry) => ({
      ...entry,
      isPrimary: Boolean(primaryEntry && entry.interface === primaryEntry.interface && entry.address === primaryEntry.address),
    })),
  };
}

export function flushPendingInterfacePattern(
  patterns: readonly string[],
  pendingInput: string,
  t: NetworkSettingsTranslator = defaultTranslator
): { ok: true; patterns: string[]; flushed: boolean } | { ok: false; error: string } {
  const trimmed = pendingInput.trim();
  if (!trimmed) {
    return { ok: true, patterns: [...patterns], flushed: false };
  }
  if (!isValidInterfacePattern(trimmed)) {
    return { ok: false, error: t('networkSettings.invalidPatternHint') };
  }
  const lower = trimmed.toLowerCase();
  if (patterns.some((p) => p.toLowerCase() === lower)) {
    return { ok: true, patterns: [...patterns], flushed: true };
  }
  return { ok: true, patterns: [...patterns, trimmed], flushed: true };
}

export function isValidTransferRateLimitBytes(value: unknown): boolean {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') {
    return false;
  }
  const num = Number(value);
  return Number.isInteger(num) && num >= 0 && num <= MAX_TRANSFER_RATE_LIMIT_BYTES_PER_SEC;
}

export function resolveTransferSpeedPreset(bytesPerSec: number): TransferSpeedPresetId {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return 'unlimited';
  }
  for (const presetMBs of TRANSFER_SPEED_PRESETS_MBS) {
    if (bytesPerSec === presetMBs * BYTES_PER_MB) {
      return String(presetMBs) as TransferSpeedPresetId;
    }
  }
  return 'custom';
}

export function formatTransferSpeedMBs(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return '';
  }
  const mbs = bytesPerSec / BYTES_PER_MB;
  if (Number.isInteger(mbs)) {
    return String(mbs);
  }
  return Number(mbs.toFixed(2)).toString();
}

export interface NetworkDraftSnapshot {
  httpPort: string;
  httpsEnabled: boolean;
  httpsPort: string;
  interfaceFilterMode: InterfaceFilterMode;
  interfacePatterns: string[];
  transferRateLimitBytesPerSec: number;
}

export function isNetworkDraftDirty(
  current: NetworkDraftSnapshot & { pendingPatternInput?: string },
  baseline: NetworkDraftSnapshot | null
): boolean {
  if (!baseline) return false;
  if (current.httpPort.trim() !== baseline.httpPort.trim()) return true;
  if (current.httpsEnabled !== baseline.httpsEnabled) return true;
  if (current.httpsPort.trim() !== baseline.httpsPort.trim()) return true;
  if (current.interfaceFilterMode !== baseline.interfaceFilterMode) return true;
  if (current.transferRateLimitBytesPerSec !== baseline.transferRateLimitBytesPerSec) return true;
  if ((current.pendingPatternInput ?? '').trim().length > 0) return true;
  if (current.interfacePatterns.length !== baseline.interfacePatterns.length) return true;
  return current.interfacePatterns.some((pattern, idx) => pattern !== baseline.interfacePatterns[idx]);
}

export function parseCustomTransferSpeedMBs(raw: string): number | null {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return null;
  if (num === 0) return 0;
  const bytesPerSec = Math.round(num * BYTES_PER_MB);
  if (!isValidTransferRateLimitBytes(bytesPerSec) || bytesPerSec <= 0) return null;
  return bytesPerSec;
}

export function validateNetworkSettingsDraft(
  draft: {
    httpPort: string | number;
    httpsEnabled: boolean;
    httpsPort: string | number;
    interfaceFilterMode: InterfaceFilterMode;
    interfacePatterns: readonly string[];
    transferRateLimitBytesPerSec?: number | string;
  },
  t: NetworkSettingsTranslator = defaultTranslator
): { ok: true; settings: NetworkSettings } | { ok: false; error: string } {
  if (!isValidNetworkPort(draft.httpPort)) {
    return {
      ok: false,
      error: t('networkSettings.errorHttpPortRange', {
        min: MIN_NETWORK_PORT,
        max: MAX_NETWORK_PORT,
      }),
    };
  }
  if (!isValidNetworkPort(draft.httpsPort)) {
    return {
      ok: false,
      error: t('networkSettings.errorHttpsPortRange', {
        min: MIN_NETWORK_PORT,
        max: MAX_NETWORK_PORT,
      }),
    };
  }
  const httpPort = Number(String(draft.httpPort).trim());
  const httpsPort = Number(String(draft.httpsPort).trim());
  if (httpPort === httpsPort) {
    return { ok: false, error: t('networkSettings.errorSamePorts') };
  }
  if (draft.interfacePatterns.length > MAX_INTERFACE_PATTERNS) {
    return {
      ok: false,
      error: t('networkSettings.errorMaxPatterns', {
        max: MAX_INTERFACE_PATTERNS,
      }),
    };
  }
  for (const pattern of draft.interfacePatterns) {
    if (!isValidInterfacePattern(pattern)) {
      return {
        ok: false,
        error: t('networkSettings.errorInvalidPattern', { pattern }),
      };
    }
  }
  const rawRateLimit = draft.transferRateLimitBytesPerSec ?? 0;
  if (!isValidTransferRateLimitBytes(rawRateLimit)) {
    return {
      ok: false,
      error: t('networkSettings.errorTransferRateLimit'),
    };
  }
  return {
    ok: true,
    settings: {
      httpPort,
      httpsEnabled: Boolean(draft.httpsEnabled),
      httpsPort,
      interfaceFilterMode: draft.interfaceFilterMode,
      interfacePatterns: draft.interfacePatterns.map((p) => p.trim()),
      transferRateLimitBytesPerSec: Number(rawRateLimit),
    },
  };
}

export function isPortRestartRequired(
  pending: Pick<NetworkSettings, 'httpPort' | 'httpsEnabled' | 'httpsPort'>,
  activeRuntime: NetworkRuntimeInfo | null
): boolean {
  if (!activeRuntime) return false;
  if (pending.httpPort !== activeRuntime.httpPort) return true;
  if (pending.httpsEnabled !== activeRuntime.httpsEnabled) return true;
  if (pending.httpsEnabled && pending.httpsPort !== activeRuntime.httpsPort) return true;
  return false;
}

export function formatRestartSummary(
  pending: Pick<NetworkSettings, 'httpPort' | 'httpsEnabled' | 'httpsPort'>,
  activeRuntime: NetworkRuntimeInfo | null,
  primaryIp: string,
  t: NetworkSettingsTranslator = defaultTranslator
): string {
  const host = primaryIp || 'localhost';
  const url = `http://${host}:${pending.httpPort}`;
  const parts: string[] = [];
  if (activeRuntime) {
    parts.push(
      activeRuntime.httpsPort
        ? t('networkSettings.restartActiveWithHttps', {
            httpPort: activeRuntime.httpPort,
            httpsPort: activeRuntime.httpsPort,
          })
        : t('networkSettings.restartActiveHttpsOff', {
            httpPort: activeRuntime.httpPort,
          })
    );
  }
  parts.push(
    pending.httpsEnabled
      ? t('networkSettings.restartNextWithHttps', {
          httpPort: pending.httpPort,
          url,
          httpsPort: pending.httpsPort,
        })
      : t('networkSettings.restartNextHttpsDisabled', {
          httpPort: pending.httpPort,
          url,
        })
  );
  parts.push(t('networkSettings.restartFiltersImmediate'));
  return parts.join(' ');
}
