import { partitionHiddenFiles, type TraversedFile } from './folderUpload';

export const MAX_GUEST_UPLOAD_FILES = 200;

export interface GuestUploadProgress {
  loaded: number;
  total: number;
  percent: number;
  speedBytesPerSec: number | null;
  remainingSeconds: number | null;
}

export interface GuestStageResult {
  nextFiles: TraversedFile[];
  addedCount: number;
  skippedHiddenCount: number;
  limitExceeded: boolean;
  attemptedTotal: number;
}

export type GuestUploadOutcome =
  | { status: 'ok'; uploadedCount: number }
  | { status: 'aborted' }
  | { status: 'gone'; errorStatus: 'not_found' | 'revoked' | 'expired' | 'exhausted' | 'unavailable' | 'error'; message: string }
  | { status: 'error'; message: string };

export interface GuestUploadXhrHandle {
  promise: Promise<GuestUploadOutcome>;
  abort: () => void;
}

export interface UploadGuestFilesXhrParams {
  url: string;
  items: TraversedFile[];
  accessToken?: string;
  approvalToken?: string;
  onProgress?: (progress: GuestUploadProgress) => void;
  now?: () => number;
}

/**
 * Stages incoming files/folders for guest receive-link uploads:
 * - Filters out dot-prefixed hidden entries via partitionHiddenFiles so the server
 *   does not reject the batch with HTTP 403.
 * - Enforces the 200-file single-batch limit client-side before upload starts.
 */
export function stageGuestUploadFiles(
  existing: TraversedFile[],
  incoming: TraversedFile[],
  maxFiles: number = MAX_GUEST_UPLOAD_FILES
): GuestStageResult {
  const { shareable, skippedHidden } = partitionHiddenFiles(incoming);
  const attemptedTotal = existing.length + shareable.length;

  if (attemptedTotal > maxFiles) {
    return {
      nextFiles: existing,
      addedCount: 0,
      skippedHiddenCount: skippedHidden.length,
      limitExceeded: true,
      attemptedTotal,
    };
  }

  return {
    nextFiles: shareable.length > 0 ? [...existing, ...shareable] : existing,
    addedCount: shareable.length,
    skippedHiddenCount: skippedHidden.length,
    limitExceeded: false,
    attemptedTotal,
  };
}

/**
 * Computes overall upload percentage, average throughput, and estimated remaining time.
 */
export function computeGuestUploadProgress(
  loaded: number,
  total: number,
  elapsedMs: number
): GuestUploadProgress {
  const safeLoaded = Number.isFinite(loaded) && loaded > 0 ? loaded : 0;
  const safeTotal = Number.isFinite(total) && total > 0 ? total : 0;
  const percent = safeTotal > 0 ? Math.min(100, Math.max(0, Math.round((safeLoaded / safeTotal) * 100))) : 0;

  let speedBytesPerSec: number | null = null;
  let remainingSeconds: number | null = null;

  if (Number.isFinite(elapsedMs) && elapsedMs >= 100 && safeLoaded > 0) {
    const rate = safeLoaded / (elapsedMs / 1000);
    if (Number.isFinite(rate) && rate > 0) {
      speedBytesPerSec = rate;
      if (safeTotal > 0) {
        const remainingBytes = Math.max(0, safeTotal - safeLoaded);
        remainingSeconds = remainingBytes > 0 ? remainingBytes / rate : 0;
      }
    }
  }

  return {
    loaded: safeLoaded,
    total: safeTotal,
    percent,
    speedBytesPerSec,
    remainingSeconds,
  };
}

/**
 * Formats estimated remaining seconds into compact guest-friendly copy (e.g. "4s left", "1m 12s left").
 */
export function formatGuestUploadEta(remainingSeconds: number | null): string {
  if (remainingSeconds === null || !Number.isFinite(remainingSeconds) || remainingSeconds < 0) {
    return '';
  }
  if (remainingSeconds === 0) {
    return '0s left';
  }
  if (remainingSeconds < 1) {
    return '<1s left';
  }
  const rounded = Math.ceil(remainingSeconds);
  if (rounded < 60) {
    return `${rounded}s left`;
  }
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  if (mins < 60) {
    return secs > 0 ? `${mins}m ${secs}s left` : `${mins}m left`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m left` : `${hours}h left`;
}

/**
 * Uploads staged guest files in a single multipart XMLHttpRequest to /api/share/:token/upload.
 * Appends JSON-encoded relative paths before files so multer's shareDropStorage preserves nested folders.
 */
export function uploadGuestFilesXhr({
  url,
  items,
  accessToken,
  approvalToken,
  onProgress,
  now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
}: UploadGuestFilesXhrParams): GuestUploadXhrHandle {
  const xhr = new XMLHttpRequest();
  const totalBytes = items.reduce((sum, item) => sum + item.file.size, 0);
  const startedAt = now();

  const promise = new Promise<GuestUploadOutcome>((resolve) => {
    let settled = false;
    const finish = (outcome: GuestUploadOutcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };

    xhr.open('POST', url, true);
    xhr.setRequestHeader('Accept', 'application/json');
    if (accessToken) {
      xhr.setRequestHeader('x-airbridge-share-access', accessToken);
    }
    if (approvalToken) {
      xhr.setRequestHeader('x-airbridge-share-approval', approvalToken);
    }

    if (xhr.upload) {
      xhr.upload.onprogress = (event) => {
        if (settled || !onProgress) return;
        const effectiveTotal = event.lengthComputable && event.total > 0 ? event.total : totalBytes;
        const progress = computeGuestUploadProgress(event.loaded, effectiveTotal, now() - startedAt);
        onProgress(progress);
      };
    }

    xhr.onload = () => {
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(xhr.responseText || '{}') as Record<string, unknown>;
      } catch {
        data = {};
      }

      if (xhr.status === 410 || xhr.status === 404) {
        const rawStatus = typeof data.status === 'string' ? data.status : undefined;
        const errorStatus =
          rawStatus === 'not_found' ||
          rawStatus === 'revoked' ||
          rawStatus === 'expired' ||
          rawStatus === 'exhausted' ||
          rawStatus === 'unavailable' ||
          rawStatus === 'error'
            ? rawStatus
            : xhr.status === 404
              ? 'not_found'
              : 'expired';
        finish({
          status: 'gone',
          errorStatus,
          message: typeof data.error === 'string' && data.error ? data.error : 'This share link is no longer active',
        });
        return;
      }

      if (xhr.status < 200 || xhr.status >= 300) {
        finish({
          status: 'error',
          message: typeof data.error === 'string' && data.error ? data.error : 'Upload failed',
        });
        return;
      }

      const uploadedCount = Number(data.uploadedCount) || items.length;
      finish({ status: 'ok', uploadedCount });
    };

    xhr.onerror = () => {
      finish({ status: 'error', message: 'Upload failed. Check your connection and try again.' });
    };

    xhr.onabort = () => {
      finish({ status: 'aborted' });
    };

    const formData = new FormData();
    const paths = items.map((item) => item.relativePath);
    // Append paths before files so multer's shareDropStorage sees req.body.paths on the first file.
    formData.append('paths', JSON.stringify(paths));
    for (const item of items) {
      formData.append('files', item.file, item.relativePath);
    }

    xhr.send(formData);
  });

  return {
    promise,
    abort: () => {
      xhr.abort();
    },
  };
}
