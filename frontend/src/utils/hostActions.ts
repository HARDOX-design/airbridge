import { getAuthHeaders } from './device.ts';
import { serverUrl } from './serverUrl.ts';

export interface HostActionOptions {
  forbiddenError?: string;
  fallbackError: string;
  networkError: string;
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
}

export interface HostActionResult<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
}

export async function requestHostAction<T = Record<string, unknown>>(
  endpoint: string,
  payload: Record<string, unknown>,
  options: HostActionOptions
): Promise<HostActionResult<T>> {
  const fetchFn = options.fetchImpl ?? fetch;
  const headers = options.headers ?? getAuthHeaders({ 'Content-Type': 'application/json' });

  try {
    const res = await fetchFn(serverUrl(endpoint), {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });

    const data = await res.json().catch(() => null);

    if (res.ok) {
      return {
        ok: true,
        status: res.status,
        data: (data ?? undefined) as T | undefined,
      };
    }

    const serverError =
      data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string'
        ? (data as { error: string }).error.trim()
        : '';

    if (serverError) {
      return { ok: false, status: res.status, error: serverError };
    }

    if (res.status === 403 && options.forbiddenError) {
      return { ok: false, status: res.status, error: options.forbiddenError };
    }

    return { ok: false, status: res.status, error: options.fallbackError };
  } catch {
    return {
      ok: false,
      status: 0,
      error: options.networkError,
    };
  }
}
