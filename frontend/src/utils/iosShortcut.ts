import { getAuthHeaders } from './device.ts';
import { serverUrl } from './serverUrl.ts';
import {
  formatApiError,
  isCapabilitySupported,
  isFeatureUnavailableResponse,
  type ServerCapabilities,
} from './serverCapabilities.ts';

export const SHORTCUT_TOKEN_HEADER_NAME = 'X-AirBridge-Shortcut-Token';
export const SHORTCUT_UPLOAD_FIELD_NAME = 'files';

export interface MintShortcutTokenSuccess {
  ok: true;
  token: string;
  expiresInMs?: number;
}

export interface MintShortcutTokenFailure {
  ok: false;
  error: string;
  unavailable: boolean;
  status?: number;
}

export type MintShortcutTokenResult =
  | MintShortcutTokenSuccess
  | MintShortcutTokenFailure;

export interface MintShortcutTokenOptions {
  capabilities?: ServerCapabilities | null;
  fallbackError?: string;
  unavailableError?: string;
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
}

export function resolveShortcutEndpointUrl(customUrl?: string): string {
  if (customUrl && customUrl.trim()) {
    return customUrl.trim();
  }
  if (typeof window !== 'undefined' && window.location?.origin) {
    return new URL(serverUrl('/api/shortcut-share'), window.location.origin).toString();
  }
  return '/api/shortcut-share';
}

export async function mintShortcutToken(
  options: MintShortcutTokenOptions = {},
): Promise<MintShortcutTokenResult> {
  const fallback = options.fallbackError || 'Could not mint shortcut token.';
  const unavailableMessage =
    options.unavailableError || 'iOS Share Sheet shortcut is not available on this server.';

  if (!isCapabilitySupported(options.capabilities, 'iosShortcutShare')) {
    return {
      ok: false,
      error: unavailableMessage,
      unavailable: true,
      status: 501,
    };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const headers = options.headers ?? getAuthHeaders({ 'Content-Type': 'application/json' });

  try {
    const res = await fetchFn(serverUrl('/api/shortcut-token'), {
      method: 'POST',
      headers,
    });
    const data = await res.json().catch(() => null);

    if (!res.ok) {
      const unavailable = isFeatureUnavailableResponse(res.status, data);
      return {
        ok: false,
        error: formatApiError({
          status: res.status,
          data,
          fallback,
          unavailableMessage,
        }),
        unavailable,
        status: res.status,
      };
    }

    if (
      !data ||
      typeof data !== 'object' ||
      typeof (data as { token?: unknown }).token !== 'string' ||
      !(data as { token: string }).token.trim()
    ) {
      return {
        ok: false,
        error: fallback,
        unavailable: false,
        status: res.status,
      };
    }

    const rawExpires = (data as { expiresInMs?: unknown }).expiresInMs;
    return {
      ok: true,
      token: (data as { token: string }).token,
      expiresInMs: typeof rawExpires === 'number' ? rawExpires : undefined,
    };
  } catch {
    return {
      ok: false,
      error: fallback,
      unavailable: false,
    };
  }
}
