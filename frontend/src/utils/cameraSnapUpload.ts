import { isAbortError } from './abortError.ts';
import { runUploadPreflight } from './uploadPreflight.ts';

export type CameraSnapUploadResult =
  | { status: 'uploaded' }
  | { status: 'cancelled' }
  | { status: 'failed'; error: string };

export interface UploadCameraSnapWithPreflightParams {
  blob: Blob;
  filename: string;
  sender: string;
  note?: string;
  preflightUrl: string;
  preflightStatusUrl: (sessionId: string) => string;
  uploadUrl: string;
  getAuthHeaders: (extra?: Record<string, string>) => Record<string, string>;
  translatePreflightError?: (errorCode: string | undefined, fallback: string) => string;
  fallbackUploadError: string;
  onPending?: (sessionId: string) => void;
  onUploading?: () => void;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

async function readJsonObject(res: Response): Promise<Record<string, unknown>> {
  const parsed: unknown = await res.json().catch(() => ({}));
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
}

/**
 * Runs /api/upload-preflight for a single captured photo and posts the multipart
 * payload to /api/upload-snap with X-Airbridge-Preflight-Token when approved.
 */
export async function uploadCameraSnapWithPreflight(
  params: UploadCameraSnapWithPreflightParams
): Promise<CameraSnapUploadResult> {
  const fetchFn = params.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!fetchFn) {
    return { status: 'failed', error: params.fallbackUploadError };
  }

  const { signal } = params;
  if (signal?.aborted) {
    return { status: 'cancelled' };
  }

  const formatError = (errorCode: unknown, fallback: string): string => {
    const code = typeof errorCode === 'string' && errorCode.length > 0 ? errorCode : undefined;
    if (code && params.translatePreflightError) {
      return params.translatePreflightError(code, fallback);
    }
    return fallback;
  };

  try {
    const preflight = await runUploadPreflight({
      files: [
        {
          relativePath: params.filename,
          name: params.filename,
          size: params.blob.size || 0,
        },
      ],
      sender: params.sender,
      preflightUrl: params.preflightUrl,
      preflightStatusUrl: params.preflightStatusUrl,
      getAuthHeaders: params.getAuthHeaders,
      fetchImpl: fetchFn,
      translateError: params.translatePreflightError,
      onPending: params.onPending,
      signal,
    });

    if (preflight.status === 'cancelled' || signal?.aborted) {
      return { status: 'cancelled' };
    }

    if (preflight.status !== 'approved') {
      return {
        status: 'failed',
        error: preflight.error || params.fallbackUploadError,
      };
    }

    if (preflight.skippedPaths.has(params.filename)) {
      return {
        status: 'failed',
        error: formatError('PREFLIGHT_TRANSFER_DECLINED', params.fallbackUploadError),
      };
    }

    params.onUploading?.();

    const formData = new FormData();
    formData.append('file', params.blob, params.filename);
    formData.append('sender', params.sender);
    if (params.note) {
      formData.append('note', params.note);
    }

    const headers = params.getAuthHeaders(
      preflight.transferToken
        ? { 'X-Airbridge-Preflight-Token': preflight.transferToken }
        : undefined
    );

    const res = await fetchFn(params.uploadUrl, {
      method: 'POST',
      headers,
      body: formData,
      signal,
    });

    if (res.ok) {
      return { status: 'uploaded' };
    }

    const data = await readJsonObject(res);
    const serverMessage =
      typeof data.error === 'string' && data.error.trim().length > 0
        ? data.error.trim()
        : params.fallbackUploadError;

    return {
      status: 'failed',
      error: formatError(data.errorCode, serverMessage),
    };
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) {
      return { status: 'cancelled' };
    }
    const message =
      err instanceof Error && err.message.trim().length > 0
        ? err.message
        : params.fallbackUploadError;
    return { status: 'failed', error: message };
  }
}
