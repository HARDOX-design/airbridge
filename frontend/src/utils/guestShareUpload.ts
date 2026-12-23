import { chunkFileArray, partitionHiddenFiles, type TraversedFile } from './folderUpload';

export const MAX_GUEST_UPLOAD_FILES = 200;

export type GuestUploadItemStatus = 'staged' | 'queued' | 'uploading' | 'completed' | 'canceled';

export interface GuestUploadProgress {
  loaded: number;
  total: number;
  percent: number;
  speedBytesPerSec: number | null;
  remainingSeconds: number | null;
  batchIndex?: number;
  totalBatches?: number;
}

export interface GuestUploadSelectionSummary {
  fileCount: number;
  folderCount: number;
  commonRootFolder: string | null;
  totalBytes: number;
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
  | { status: 'aborted'; uploadedCount?: number }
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

export interface UploadGuestFilesBatchedXhrParams {
  url: string;
  items: TraversedFile[];
  accessToken?: string;
  approvalToken?: string;
  resolveApprovalToken?: (batch: TraversedFile[], batchIndex: number, totalBatches: number) => Promise<string | null>;
  batchSize?: number;
  onProgress?: (progress: GuestUploadProgress) => void;
  onItemStatuses?: (statuses: GuestUploadItemStatus[]) => void;
  now?: () => number;
}

/**
 * Summarizes staged files with folder count, optional shared root folder name,
 * and total byte count for the staging queue and progress header.
 */
export function summarizeGuestUploadSelection(items: TraversedFile[]): GuestUploadSelectionSummary {
  let totalBytes = 0;
  const folderPaths = new Set<string>();
  const topLevelFolders = new Set<string>();

  for (const item of items) {
    totalBytes += item.file.size;
    const normalized = (item.relativePath || item.file.name || '').replace(/\\/g, '/');
    const lastSlash = normalized.lastIndexOf('/');
    if (lastSlash > 0) {
      folderPaths.add(normalized.slice(0, lastSlash));
    }
    const firstSlash = normalized.indexOf('/');
    topLevelFolders.add(firstSlash > 0 ? normalized.slice(0, firstSlash) : '');
  }

  let commonRootFolder: string | null = null;
  if (items.length > 0 && topLevelFolders.size === 1 && !topLevelFolders.has('')) {
    commonRootFolder = [...topLevelFolders][0] || null;
  }

  return {
    fileCount: items.length,
    folderCount: folderPaths.size,
    commonRootFolder,
    totalBytes,
  };
}

/**
 * Derives per-item transfer statuses across chunked batches based on
 * completed batches and the active batch's uploaded byte offset.
 */
export function deriveGuestUploadItemStatuses(
  items: TraversedFile[],
  activeBatchIndex: number,
  batchSize: number,
  batchLoadedBytes: number,
  batchTotalBytes: number
): GuestUploadItemStatus[] {
  const safeBatchSize = Math.max(1, batchSize);
  const activeStart = activeBatchIndex * safeBatchSize;
  const activeEnd = Math.min(items.length, activeStart + safeBatchSize);
  const statuses: GuestUploadItemStatus[] = new Array(items.length).fill('queued');

  for (let i = 0; i < Math.min(activeStart, items.length); i++) {
    statuses[i] = 'completed';
  }

  if (activeStart >= items.length) {
    return statuses;
  }

  let activeFilesTotal = 0;
  for (let i = activeStart; i < activeEnd; i++) {
    activeFilesTotal += items[i].file.size;
  }

  const effectiveLoaded =
    batchTotalBytes > 0 && activeFilesTotal > 0
      ? Math.min(activeFilesTotal, (Math.max(0, batchLoadedBytes) / batchTotalBytes) * activeFilesTotal)
      : Math.max(0, batchLoadedBytes);

  let cumulative = 0;
  let uploadingAssigned = false;

  for (let i = activeStart; i < activeEnd; i++) {
    const fileSize = items[i].file.size;
    const isLastInBatch = i === activeEnd - 1;

    if (!uploadingAssigned) {
      if (fileSize > 0 && effectiveLoaded >= cumulative + fileSize && !isLastInBatch) {
        statuses[i] = 'completed';
      } else {
        statuses[i] = 'uploading';
        uploadingAssigned = true;
      }
    } else {
      statuses[i] = 'queued';
    }
    cumulative += fileSize;
  }

  return statuses;
}

/**
 * Stages incoming files/folders for guest receive-link uploads:
 * - Filters out dot-prefixed hidden entries via partitionHiddenFiles so the server
 *   does not reject the batch with HTTP 403.
 * - Optionally enforces a maxFiles cap (default 200 for single-use links; pass Infinity for multi-use).
 */
export function stageGuestUploadFiles(
  existing: TraversedFile[],
  incoming: TraversedFile[],
  maxFiles: number = MAX_GUEST_UPLOAD_FILES
): GuestStageResult {
  const { shareable, skippedHidden } = partitionHiddenFiles(incoming);
  const attemptedTotal = existing.length + shareable.length;

  if (Number.isFinite(maxFiles) && attemptedTotal > maxFiles) {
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
 * Computes smoothed transfer speed using an exponential moving average (EMA)
 * while matching exact average speed on the first qualifying sample.
 */
function computeSmoothedSpeedBytesPerSec(
  prevSpeed: number | null,
  deltaBytes: number,
  deltaMs: number,
  totalLoaded: number,
  totalElapsedMs: number
): number | null {
  if (prevSpeed === null) {
    if (Number.isFinite(totalElapsedMs) && totalElapsedMs >= 100 && totalLoaded > 0) {
      const avg = totalLoaded / (totalElapsedMs / 1000);
      return Number.isFinite(avg) && avg > 0 ? avg : null;
    }
    return null;
  }

  if (Number.isFinite(deltaMs) && deltaMs >= 100 && deltaBytes > 0) {
    const instant = deltaBytes / (deltaMs / 1000);
    if (Number.isFinite(instant) && instant > 0) {
      return 0.35 * instant + 0.65 * prevSpeed;
    }
  }

  return prevSpeed;
}

/**
 * Computes overall upload percentage, throughput, and estimated remaining time.
 */
export function computeGuestUploadProgress(
  loaded: number,
  total: number,
  elapsedMs: number,
  smoothedSpeedOverride?: number | null
): GuestUploadProgress {
  const safeLoaded = Number.isFinite(loaded) && loaded > 0 ? loaded : 0;
  const safeTotal = Number.isFinite(total) && total > 0 ? total : 0;
  const percent = safeTotal > 0 ? Math.min(100, Math.max(0, Math.round((safeLoaded / safeTotal) * 100))) : 0;

  let speedBytesPerSec: number | null = null;
  let remainingSeconds: number | null = null;

  if (typeof smoothedSpeedOverride === 'number' && Number.isFinite(smoothedSpeedOverride) && smoothedSpeedOverride > 0) {
    speedBytesPerSec = smoothedSpeedOverride;
  } else if (Number.isFinite(elapsedMs) && elapsedMs >= 100 && safeLoaded > 0) {
    const rate = safeLoaded / (elapsedMs / 1000);
    if (Number.isFinite(rate) && rate > 0) {
      speedBytesPerSec = rate;
    }
  }

  if (speedBytesPerSec !== null && safeTotal > 0) {
    const remainingBytes = Math.max(0, safeTotal - safeLoaded);
    remainingSeconds = remainingBytes > 0 ? remainingBytes / speedBytesPerSec : 0;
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
  let smoothedSpeed: number | null = null;
  let lastSampleLoaded = 0;
  let lastSampleTime = startedAt;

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
        const currentTime = now();
        const effectiveTotal = event.lengthComputable && event.total > 0 ? event.total : totalBytes;
        const deltaBytes = event.loaded - lastSampleLoaded;
        const deltaMs = currentTime - lastSampleTime;
        const nextSpeed = computeSmoothedSpeedBytesPerSec(
          smoothedSpeed,
          deltaBytes,
          deltaMs,
          event.loaded,
          currentTime - startedAt
        );
        if (nextSpeed !== null) {
          smoothedSpeed = nextSpeed;
        }
        if (deltaMs >= 100 && deltaBytes > 0) {
          lastSampleLoaded = event.loaded;
          lastSampleTime = currentTime;
        }
        const progress = computeGuestUploadProgress(
          event.loaded,
          effectiveTotal,
          currentTime - startedAt,
          smoothedSpeed
        );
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

/**
 * Uploads staged guest files across 200-file batches via chunkFileArray while
 * aggregating byte progress, smoothed transfer speed, ETA, and per-item status
 * under one unified progress bar and single abort handle.
 */
export function uploadGuestFilesBatchedXhr({
  url,
  items,
  accessToken,
  approvalToken,
  resolveApprovalToken,
  batchSize = MAX_GUEST_UPLOAD_FILES,
  onProgress,
  onItemStatuses,
  now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
}: UploadGuestFilesBatchedXhrParams): GuestUploadXhrHandle {
  const safeBatchSize = Math.max(1, batchSize);
  const batches = chunkFileArray(items, safeBatchSize);
  const totalBytes = items.reduce((sum, item) => sum + item.file.size, 0);
  const startedAt = now();

  let aborted = false;
  let activeAbort: (() => void) | null = null;
  let completedBytes = 0;
  let totalUploadedCount = 0;
  let smoothedSpeed: number | null = null;
  let lastSampleLoaded = 0;
  let lastSampleTime = startedAt;

  const promise = (async (): Promise<GuestUploadOutcome> => {
    if (batches.length === 0) {
      return { status: 'ok', uploadedCount: 0 };
    }

    for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
      if (aborted) {
        return { status: 'aborted', uploadedCount: totalUploadedCount };
      }

      const batch = batches[batchIndex];
      const batchBytes = batch.reduce((sum, item) => sum + item.file.size, 0);

      let activeApprovalToken = approvalToken;
      if (resolveApprovalToken) {
        const resolved = await resolveApprovalToken(batch, batchIndex, batches.length);
        if (aborted) {
          return { status: 'aborted', uploadedCount: totalUploadedCount };
        }
        if (resolved === null) {
          return { status: 'aborted', uploadedCount: totalUploadedCount };
        }
        activeApprovalToken = resolved;
      }

      onItemStatuses?.(deriveGuestUploadItemStatuses(items, batchIndex, safeBatchSize, 0, batchBytes));

      const handle = uploadGuestFilesXhr({
        url,
        items: batch,
        accessToken,
        approvalToken: activeApprovalToken,
        now,
        onProgress: (batchProgress) => {
          if (aborted) return;
          const currentTime = now();
          const scaledBatchLoaded =
            batchProgress.total > 0 && batchBytes > 0
              ? Math.min(batchBytes, (batchProgress.loaded / batchProgress.total) * batchBytes)
              : Math.min(batchBytes, batchProgress.loaded);
          const aggregateLoaded = Math.min(totalBytes, completedBytes + scaledBatchLoaded);

          const deltaBytes = aggregateLoaded - lastSampleLoaded;
          const deltaMs = currentTime - lastSampleTime;
          const nextSpeed = computeSmoothedSpeedBytesPerSec(
            smoothedSpeed,
            deltaBytes,
            deltaMs,
            aggregateLoaded,
            currentTime - startedAt
          );
          if (nextSpeed !== null) {
            smoothedSpeed = nextSpeed;
          }
          if (deltaMs >= 100 && deltaBytes > 0) {
            lastSampleLoaded = aggregateLoaded;
            lastSampleTime = currentTime;
          }

          const aggregateProgress = computeGuestUploadProgress(
            aggregateLoaded,
            totalBytes,
            currentTime - startedAt,
            smoothedSpeed
          );

          onProgress?.({
            ...aggregateProgress,
            batchIndex,
            totalBatches: batches.length,
          });
          onItemStatuses?.(
            deriveGuestUploadItemStatuses(
              items,
              batchIndex,
              safeBatchSize,
              batchProgress.loaded,
              batchProgress.total
            )
          );
        },
      });

      activeAbort = handle.abort;
      const outcome = await handle.promise;
      if (activeAbort === handle.abort) {
        activeAbort = null;
      }

      if (outcome.status === 'aborted' || aborted) {
        return { status: 'aborted', uploadedCount: totalUploadedCount };
      }
      if (outcome.status !== 'ok') {
        return outcome;
      }

      totalUploadedCount += outcome.uploadedCount;
      completedBytes = Math.min(totalBytes, completedBytes + batchBytes);

      const currentTime = now();
      const aggregateProgress = computeGuestUploadProgress(
        completedBytes,
        totalBytes,
        currentTime - startedAt,
        smoothedSpeed
      );
      onProgress?.({
        ...aggregateProgress,
        batchIndex,
        totalBatches: batches.length,
      });

      const completedStatuses = deriveGuestUploadItemStatuses(
        items,
        batchIndex + 1,
        safeBatchSize,
        0,
        0
      );
      onItemStatuses?.(completedStatuses);
    }

    return { status: 'ok', uploadedCount: totalUploadedCount };
  })();

  return {
    promise,
    abort: () => {
      aborted = true;
      activeAbort?.();
    },
  };
}
