import { isAbortError } from './abortError.ts';

export interface UploadPreflightManifestFile {
  relativePath: string;
  name: string;
  size: number;
}

export type UploadPreflightStatus = 'approved' | 'declined' | 'expired' | 'failed' | 'cancelled';

export type UploadPreflightOutcome =
  | { status: 'approved'; transferToken?: string; skippedPaths: Set<string>; error?: undefined }
  | { status: 'declined' | 'expired' | 'failed'; transferToken?: undefined; skippedPaths: Set<string>; error: string }
  | { status: 'cancelled'; transferToken?: undefined; skippedPaths: Set<string>; error?: undefined };

export interface RunUploadPreflightParams {
  files: UploadPreflightManifestFile[];
  sender: string;
  preflightUrl: string;
  preflightStatusUrl: (sessionId: string) => string;
  getAuthHeaders: (extra?: Record<string, string>) => Record<string, string>;
  fetchImpl?: typeof fetch;
  translateError?: (errorCode: string | undefined, fallback: string) => string;
  onPending?: (sessionId: string) => void;
  signal?: AbortSignal;
}

function parseSkippedPaths(conflictActions: unknown): Set<string> {
  const skippedPaths = new Set<string>();
  if (conflictActions && typeof conflictActions === 'object') {
    for (const [relPath, action] of Object.entries(conflictActions)) {
      if (action === 'skip') skippedPaths.add(relPath);
    }
  }
  return skippedPaths;
}

async function readJsonObject(res: Response): Promise<Record<string, unknown>> {
  const parsed: unknown = await res.json().catch(() => ({}));
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
}

export async function runUploadPreflight(
  params: RunUploadPreflightParams
): Promise<UploadPreflightOutcome> {
  const fetchFn = params.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!fetchFn || params.files.length === 0) {
    return { status: 'approved', skippedPaths: new Set() };
  }

  const { signal } = params;
  if (signal?.aborted) {
    return { status: 'cancelled', skippedPaths: new Set() };
  }

  const formatError = (code: unknown, fallback: string): string => {
    const errorCode = typeof code === 'string' ? code : undefined;
    return params.translateError ? params.translateError(errorCode, fallback) : fallback;
  };
  const readError = (obj: Record<string, unknown>, fallback: string): string =>
    typeof obj.error === 'string' && obj.error.length > 0 ? obj.error : fallback;

  try {
    const res = await fetchFn(params.preflightUrl, {
      method: 'POST',
      headers: params.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ sender: params.sender, files: params.files }),
      signal,
    });
    if (res.status === 404 || res.status === 501) {
      return { status: 'approved', skippedPaths: new Set() };
    }

    const data = await readJsonObject(res);
    if (!res.ok) {
      return {
        status: 'failed',
        skippedPaths: new Set(),
        error: formatError(data.errorCode, readError(data, `Upload preflight failed (HTTP ${res.status})`)),
      };
    }

    if (data.status === 'approved') {
      return {
        status: 'approved',
        transferToken: typeof data.transferToken === 'string' ? data.transferToken : undefined,
        skippedPaths: new Set(),
      };
    }

    if (data.status === 'pending' && typeof data.sessionId === 'string') {
      const sessionId = data.sessionId;
      params.onPending?.(sessionId);

      while (!signal?.aborted) {
        const statusRes = await fetchFn(params.preflightStatusUrl(sessionId), {
          method: 'GET',
          headers: params.getAuthHeaders(),
          signal,
        });
        const statusData = await readJsonObject(statusRes);
        if (!statusRes.ok) {
          return {
            status: 'failed',
            skippedPaths: new Set(),
            error: formatError(statusData.errorCode, readError(statusData, 'Failed to check host transfer approval')),
          };
        }

        if (statusData.status === 'approved') {
          return {
            status: 'approved',
            transferToken: typeof statusData.transferToken === 'string' ? statusData.transferToken : undefined,
            skippedPaths: parseSkippedPaths(statusData.conflictActions),
          };
        }

        if (statusData.status === 'declined') {
          return {
            status: 'declined',
            skippedPaths: new Set(),
            error: formatError(
              typeof statusData.errorCode === 'string' ? statusData.errorCode : 'PREFLIGHT_TRANSFER_DECLINED',
              readError(statusData, 'Transfer declined by host')
            ),
          };
        }

        if (statusData.status === 'expired') {
          return {
            status: 'expired',
            skippedPaths: new Set(),
            error: formatError(
              typeof statusData.errorCode === 'string' ? statusData.errorCode : 'PREFLIGHT_TRANSFER_TIMED_OUT',
              readError(statusData, 'Host did not respond before the transfer review timed out')
            ),
          };
        }
      }

      return { status: 'cancelled', skippedPaths: new Set() };
    }

    return { status: 'approved', skippedPaths: new Set() };
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) {
      return { status: 'cancelled', skippedPaths: new Set() };
    }
    return {
      status: 'failed',
      skippedPaths: new Set(),
      error: err instanceof Error ? err.message : 'Upload preflight failed',
    };
  }
}
