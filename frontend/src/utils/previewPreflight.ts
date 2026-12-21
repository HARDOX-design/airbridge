import { getAuthHeaders } from './device.ts';

export interface PreviewPreflightResult {
  ok: boolean;
  status: number;
  error?: string;
}

export interface PreviewPreflightOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
}

export function appendRetryNonce(url: string, retryNonce: number): string {
  if (!url || retryNonce <= 0) return url;
  const hashIdx = url.indexOf('#');
  const base = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : '';
  const separator = base.includes('?') ? '&' : '?';
  return `${base}${separator}_retry=${retryNonce}${hash}`;
}

export function formatHttpPreviewError(status: number, serverMessage?: string): string {
  const trimmed = typeof serverMessage === 'string' ? serverMessage.trim() : '';
  if (trimmed) {
    return status > 0 ? `${trimmed} (HTTP ${status})` : trimmed;
  }
  if (status === 401) return 'Authentication required to view this file (HTTP 401)';
  if (status === 403) return 'Access denied to this file (HTTP 403)';
  if (status === 404) return 'File is no longer available (HTTP 404)';
  if (status >= 500) return `Host server error while loading preview (HTTP ${status})`;
  if (status > 0) return `Unable to load preview (HTTP ${status})`;
  return 'Network error while loading preview';
}

function isEmptyFileRangeResponse(status: number, contentRange: string | null): boolean {
  return status === 416 && /^bytes\s+\*\/0$/i.test((contentRange || '').trim());
}

async function readOptionalJsonError(res: Response): Promise<string | undefined> {
  try {
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) return undefined;
    const data = await res.json().catch(() => null);
    if (data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string') {
      const msg = (data as { error: string }).error.trim();
      if (msg) return msg;
    }
  } catch {
    // Ignore body parse errors on HEAD or malformed responses
  }
  return undefined;
}

export async function preflightPreviewUrl(
  url: string,
  options: PreviewPreflightOptions = {}
): Promise<PreviewPreflightResult> {
  const fetchFn = options.fetchImpl ?? fetch;
  const headers = options.headers ?? getAuthHeaders();

  try {
    const headRes = await fetchFn(url, {
      method: 'HEAD',
      headers,
      signal: options.signal,
    });

    if (headRes.ok) {
      return { ok: true, status: headRes.status };
    }

    // Fallback to a 1-byte Range GET if an intermediary rejects HEAD with 405
    if (headRes.status === 405) {
      const rangeRes = await fetchFn(url, {
        method: 'GET',
        headers: {
          ...headers,
          Range: 'bytes=0-0',
        },
        signal: options.signal,
      });

      if (rangeRes.ok || isEmptyFileRangeResponse(rangeRes.status, rangeRes.headers.get('content-range'))) {
        return { ok: true, status: rangeRes.status };
      }

      const rangeErr = await readOptionalJsonError(rangeRes);
      return {
        ok: false,
        status: rangeRes.status,
        error: formatHttpPreviewError(rangeRes.status, rangeErr),
      };
    }

    const headErr = await readOptionalJsonError(headRes);
    return {
      ok: false,
      status: headRes.status,
      error: formatHttpPreviewError(headRes.status, headErr),
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw err;
    }
    const detail = err instanceof Error && err.message ? err.message : undefined;
    return {
      ok: false,
      status: 0,
      error: detail || formatHttpPreviewError(0),
    };
  }
}
