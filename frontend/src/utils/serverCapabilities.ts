import type { RemoteHostCommandPresetId } from './remoteHostCommands.ts';

export interface RemoteInputCapability {
  pointer: boolean;
  keyboard: boolean;
  presenter: boolean;
  permissionRequired?: boolean;
  platform?: string;
  backend?: string;
}

export interface ServerCapabilities {
  qrJoinTickets?: boolean;
  pairingEvents?: boolean;
  roomSettings?: boolean;
  receiveReview?: boolean;
  vaultDestination?: boolean;
  updateApplyRestart?: boolean;
  networkSettings?: boolean;
  autostart?: boolean;
  hostDiagnostics?: boolean;
  openFirewall?: boolean;
  applyFirewallRule?: boolean;
  openInFinder?: boolean;
  folderPicker?: boolean;
  openUrl?: boolean;
  remoteMediaControl?: boolean;
  remoteHostCommands?: boolean;
  remoteHostCommandPresets?: RemoteHostCommandPresetId[];
  remoteInputControl?: boolean | RemoteInputCapability;
  iosShortcutShare?: boolean;
}

export type ServerCapabilityKey = Exclude<
  keyof ServerCapabilities,
  'remoteHostCommandPresets'
>;

export const FEATURE_UNAVAILABLE_CODE = 'FEATURE_UNAVAILABLE';

export const DEFAULT_FEATURE_UNAVAILABLE_MESSAGE =
  'This action is not available on this server.';

/**
 * Returns whether a server capability is supported.
 * Any omitted `capabilities` object or omitted flag defaults to `true`
 * so legacy backends without capability reporting keep full UI access.
 */
export function isCapabilitySupported(
  capabilities: ServerCapabilities | null | undefined,
  key: ServerCapabilityKey
): boolean {
  if (!capabilities || typeof capabilities !== 'object') {
    return true;
  }
  return capabilities[key] !== false;
}

/**
 * Returns true if an API response represents an unavailable/unimplemented feature
 * (HTTP 501 or structured `code: "FEATURE_UNAVAILABLE"`).
 */
export function isFeatureUnavailableResponse(
  status?: number | null,
  data?: unknown
): boolean {
  if (status === 501) {
    return true;
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const code = (data as { code?: unknown }).code;
    if (typeof code === 'string' && code.trim().toUpperCase() === FEATURE_UNAVAILABLE_CODE) {
      return true;
    }
  }
  return false;
}

const INTERNAL_DEVELOPER_ERROR_RE = /\b(not implemented yet|go server)\b/i;

export interface FormatApiErrorOptions {
  status?: number | null;
  data?: unknown;
  fallback: string;
  unavailableMessage?: string;
}

/**
 * Formats an API error response into a clean user-facing message.
 * Maps HTTP 501 or `FEATURE_UNAVAILABLE` responses (and raw internal developer
 * strings) to a localized user-facing fallback instead of rendering raw backend text.
 */
export function formatApiError({
  status,
  data,
  fallback,
  unavailableMessage,
}: FormatApiErrorOptions): string {
  if (isFeatureUnavailableResponse(status, data)) {
    const msg = unavailableMessage?.trim();
    return msg || DEFAULT_FEATURE_UNAVAILABLE_MESSAGE;
  }

  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const rawError = (data as { error?: unknown }).error;
    if (typeof rawError === 'string') {
      const trimmed = rawError.trim();
      if (trimmed.length > 0) {
        if (INTERNAL_DEVELOPER_ERROR_RE.test(trimmed)) {
          const msg = unavailableMessage?.trim();
          return msg || DEFAULT_FEATURE_UNAVAILABLE_MESSAGE;
        }
        return trimmed;
      }
    }
  }

  return fallback;
}
