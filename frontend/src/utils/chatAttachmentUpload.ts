import {
  sanitizeChatAttachments,
  type ChatAttachment,
  type ChatAttachmentUploadProgress,
  type ChatAttachmentUploadResult,
} from './chatAttachments.ts';

export interface ChatAttachmentUploadItem {
  file: File;
  relativePath: string;
}

export interface ChatUploadXhrLike {
  upload: {
    onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null;
  };
  onload: (() => void) | null;
  onabort: (() => void) | null;
  onerror: (() => void) | null;
  ontimeout: (() => void) | null;
  status: number;
  responseText: string;
  open: (method: string, url: string, async?: boolean) => void;
  setRequestHeader: (name: string, value: string) => void;
  send: (body?: Document | XMLHttpRequestBodyInit | null) => void;
  abort: () => void;
}

export interface UploadChatAttachmentsTransportParams {
  items: ChatAttachmentUploadItem[];
  sender: string;
  recipients?: string[] | null;
  preflightUrl: string;
  preflightStatusUrl: (sessionId: string) => string;
  uploadUrl: string;
  getAuthHeaders: (extra?: Record<string, string>) => Record<string, string>;
  translatePreflightError?: (errorCode: string | undefined, fallback: string) => string;
  signal?: AbortSignal;
  onProgress?: (progress: ChatAttachmentUploadProgress) => void;
  fetchImpl?: typeof fetch;
  createXhr?: () => ChatUploadXhrLike;
}

function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { name?: string };
  return candidate.name === 'AbortError';
}

function createUploadAbortError(): Error {
  const err = new Error('Upload cancelled');
  err.name = 'AbortError';
  return err;
}

interface ChatPreflightOutcome {
  proceed: boolean;
  cancelled?: boolean;
  transferToken?: string;
  skippedPaths: Set<string>;
  error?: string;
}

async function runChatUploadPreflight(
  params: UploadChatAttachmentsTransportParams
): Promise<ChatPreflightOutcome> {
  const fetchFn = params.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!fetchFn || params.items.length === 0) {
    return { proceed: true, skippedPaths: new Set() };
  }
  const { signal } = params;
  if (signal?.aborted) {
    return { proceed: false, cancelled: true, skippedPaths: new Set() };
  }

  const formatError = (code: unknown, fallback: string) => {
    const errorCode = typeof code === 'string' ? code : undefined;
    return params.translatePreflightError
      ? params.translatePreflightError(errorCode, fallback)
      : fallback;
  };

  const manifestFiles = params.items.map((item) => ({
    relativePath: item.relativePath,
    name: item.file.name,
    size: item.file.size || 0,
  }));

  try {
    const res = await fetchFn(params.preflightUrl, {
      method: 'POST',
      headers: params.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ sender: params.sender, files: manifestFiles }),
      signal,
    });
    if (res.status === 404 || res.status === 501) {
      return { proceed: true, skippedPaths: new Set() };
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        proceed: false,
        skippedPaths: new Set(),
        error: formatError(data?.errorCode, data?.error || `Upload preflight failed (HTTP ${res.status})`),
      };
    }

    if (data?.status === 'approved') {
      return {
        proceed: true,
        transferToken: typeof data.transferToken === 'string' ? data.transferToken : undefined,
        skippedPaths: new Set(),
      };
    }

    if (data?.status === 'pending' && typeof data.sessionId === 'string') {
      const sessionId = data.sessionId;
      while (!signal?.aborted) {
        const statusRes = await fetchFn(params.preflightStatusUrl(sessionId), {
          method: 'GET',
          headers: params.getAuthHeaders(),
          signal,
        });
        const statusData = await statusRes.json().catch(() => ({}));
        if (!statusRes.ok) {
          return {
            proceed: false,
            skippedPaths: new Set(),
            error: formatError(statusData?.errorCode, statusData?.error || 'Failed to check host transfer approval'),
          };
        }

        if (statusData?.status === 'approved') {
          const skippedPaths = new Set<string>();
          if (statusData.conflictActions && typeof statusData.conflictActions === 'object') {
            for (const [relPath, action] of Object.entries(statusData.conflictActions)) {
              if (action === 'skip') {
                skippedPaths.add(relPath);
              }
            }
          }
          return {
            proceed: true,
            transferToken: typeof statusData.transferToken === 'string' ? statusData.transferToken : undefined,
            skippedPaths,
          };
        }

        if (statusData?.status === 'declined') {
          return {
            proceed: false,
            skippedPaths: new Set(),
            error: formatError(
              statusData.errorCode ?? 'PREFLIGHT_TRANSFER_DECLINED',
              statusData.error || 'Transfer declined by host'
            ),
          };
        }

        if (statusData?.status === 'expired') {
          return {
            proceed: false,
            skippedPaths: new Set(),
            error: formatError(
              statusData.errorCode ?? 'PREFLIGHT_TRANSFER_TIMED_OUT',
              statusData.error || 'Host did not respond before the transfer review timed out'
            ),
          };
        }
      }
      return { proceed: false, cancelled: true, skippedPaths: new Set() };
    }

    return { proceed: true, skippedPaths: new Set() };
  } catch (err) {
    if (isAbortLikeError(err) || signal?.aborted) {
      return { proceed: false, cancelled: true, skippedPaths: new Set() };
    }
    return {
      proceed: false,
      skippedPaths: new Set(),
      error: err instanceof Error ? err.message : 'Upload preflight failed',
    };
  }
}

/**
 * Uploads chat attachments after running /api/upload-preflight, streaming live byte progress
 * over XMLHttpRequest and supporting clean cancellation via AbortSignal.
 */
export async function uploadChatAttachmentsWithPreflight(
  params: UploadChatAttachmentsTransportParams
): Promise<ChatAttachmentUploadResult> {
  const { items, signal, onProgress } = params;
  if (items.length === 0) {
    return { status: 'failed', error: 'No files were uploaded' };
  }
  if (signal?.aborted) {
    return { status: 'cancelled' };
  }

  const initialTotalBytes = items.reduce((sum, item) => sum + (item.file.size || 0), 0);
  onProgress?.({
    loadedBytes: 0,
    totalBytes: initialTotalBytes,
    percent: 0,
    fileCount: items.length,
    phase: 'preflight',
  });

  const preflight = await runChatUploadPreflight(params);
  if (preflight.cancelled || signal?.aborted) {
    return { status: 'cancelled' };
  }
  if (!preflight.proceed) {
    return {
      status: 'failed',
      error: preflight.error || 'Upload preflight failed',
    };
  }

  const activeItems =
    preflight.skippedPaths.size > 0
      ? items.filter((item) => !preflight.skippedPaths.has(item.relativePath))
      : items;
  if (activeItems.length === 0) {
    return { status: 'failed', error: 'No files were uploaded' };
  }

  const totalBytes = activeItems.reduce((sum, item) => sum + (item.file.size || 0), 0);
  onProgress?.({
    loadedBytes: 0,
    totalBytes,
    percent: 0,
    fileCount: activeItems.length,
    phase: 'uploading',
  });

  const formData = new FormData();
  formData.append('sender', params.sender || 'Unknown Device');
  if (Array.isArray(params.recipients) && params.recipients.length > 0) {
    formData.append('recipients', JSON.stringify(params.recipients));
  }
  formData.append('paths', JSON.stringify(activeItems.map((item) => item.relativePath)));
  for (const item of activeItems) {
    formData.append('files', item.file, item.file.name);
  }

  const xhrFactory = params.createXhr ?? (() => new XMLHttpRequest());

  try {
    const responseData = await new Promise<{ status: number; data: Record<string, unknown> | null }>((resolve, reject) => {
      if (signal?.aborted) {
        reject(createUploadAbortError());
        return;
      }

      const xhr = xhrFactory();
      let settled = false;

      const finish = (cb: () => void) => {
        if (settled) return;
        settled = true;
        if (signal) {
          signal.removeEventListener('abort', handleAbort);
        }
        cb();
      };

      const handleAbort = () => {
        try {
          xhr.abort();
        } catch {
          // Ignore XHR abort errors if already closed
        }
        finish(() => reject(createUploadAbortError()));
      };

      if (signal) {
        signal.addEventListener('abort', handleAbort, { once: true });
      }

      xhr.open('POST', params.uploadUrl, true);
      const authHeaders = params.getAuthHeaders();
      for (const [key, value] of Object.entries(authHeaders)) {
        xhr.setRequestHeader(key, value);
      }
      if (preflight.transferToken) {
        xhr.setRequestHeader('X-Airbridge-Preflight-Token', preflight.transferToken);
      }

      xhr.upload.onprogress = (e: { lengthComputable: boolean; loaded: number; total: number }) => {
        if (settled || signal?.aborted) return;
        const effectiveTotal = e.lengthComputable && e.total > 0 ? e.total : totalBytes;
        const clampedLoaded = effectiveTotal > 0 ? Math.min(effectiveTotal, Math.max(0, e.loaded)) : Math.max(0, e.loaded);
        const percent =
          effectiveTotal > 0 ? Math.min(100, Math.round((clampedLoaded / effectiveTotal) * 100)) : 0;
        onProgress?.({
          loadedBytes: clampedLoaded,
          totalBytes: effectiveTotal,
          percent,
          fileCount: activeItems.length,
          phase: 'uploading',
        });
      };

      xhr.onload = () => {
        if (signal?.aborted) {
          finish(() => reject(createUploadAbortError()));
          return;
        }
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = xhr.responseText ? (JSON.parse(xhr.responseText) as Record<string, unknown>) : null;
        } catch {
          parsed = null;
        }
        finish(() => resolve({ status: xhr.status, data: parsed }));
      };

      xhr.onabort = () => finish(() => reject(createUploadAbortError()));
      xhr.onerror = () => finish(() => reject(new Error('Network error while uploading attachments')));
      xhr.ontimeout = () => finish(() => reject(new Error('Network error while uploading attachments')));

      xhr.send(formData);
    });

    if (responseData.status < 200 || responseData.status >= 300) {
      const serverError =
        typeof responseData.data?.error === 'string' && responseData.data.error.trim().length > 0
          ? responseData.data.error
          : 'Failed to upload chat attachments';
      return { status: 'failed', error: serverError };
    }

    const uploaded: ChatAttachment[] = sanitizeChatAttachments(responseData.data?.files);
    if (uploaded.length === 0) {
      return { status: 'failed', error: 'No files were uploaded' };
    }

    onProgress?.({
      loadedBytes: totalBytes,
      totalBytes,
      percent: 100,
      fileCount: activeItems.length,
      phase: 'uploading',
    });

    return { status: 'uploaded', attachments: uploaded };
  } catch (err) {
    if (isAbortLikeError(err) || signal?.aborted) {
      return { status: 'cancelled' };
    }
    return {
      status: 'failed',
      error: err instanceof Error ? err.message : 'Network error while uploading attachments',
    };
  }
}
