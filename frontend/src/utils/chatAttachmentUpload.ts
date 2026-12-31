import { createAbortError, isAbortError } from './abortError.ts';
import {
  sanitizeChatAttachments,
  type ChatAttachment,
  type ChatAttachmentUploadProgress,
  type ChatAttachmentUploadResult,
} from './chatAttachments.ts';
import { runUploadPreflight } from './uploadPreflight.ts';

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

  const preflight = await runUploadPreflight({
    files: items.map((item) => ({
      relativePath: item.relativePath,
      name: item.file.name,
      size: item.file.size || 0,
    })),
    sender: params.sender,
    preflightUrl: params.preflightUrl,
    preflightStatusUrl: params.preflightStatusUrl,
    getAuthHeaders: params.getAuthHeaders,
    fetchImpl: params.fetchImpl,
    translateError: params.translatePreflightError,
    signal,
  });
  if (preflight.status === 'cancelled' || signal?.aborted) {
    return { status: 'cancelled' };
  }
  if (preflight.status !== 'approved') {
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
  formData.append(
    'mtimes',
    JSON.stringify(
      activeItems.map(({ file: { lastModified: t } }) =>
        Number.isFinite(t) && t >= 0 && t <= 8.64e15 ? Math.trunc(t) : null
      )
    )
  );
  for (const item of activeItems) {
    formData.append('files', item.file, item.file.name);
  }

  const xhrFactory = params.createXhr ?? (() => new XMLHttpRequest());

  try {
    const responseData = await new Promise<{ status: number; data: Record<string, unknown> | null }>((resolve, reject) => {
      if (signal?.aborted) {
        reject(createAbortError('Upload cancelled'));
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
        finish(() => reject(createAbortError('Upload cancelled')));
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
          finish(() => reject(createAbortError('Upload cancelled')));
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

      xhr.onabort = () => finish(() => reject(createAbortError('Upload cancelled')));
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
    if (isAbortError(err) || signal?.aborted) {
      return { status: 'cancelled' };
    }
    return {
      status: 'failed',
      error: err instanceof Error ? err.message : 'Network error while uploading attachments',
    };
  }
}
