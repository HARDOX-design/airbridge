import { isLoopbackServer, serverUrl } from './serverUrl';
import { getDeviceId, getAuthHeaders } from './device';
import { withTransferGuard } from './transferGuard';

function getStoredOfficePin(): string {
  try {
    return localStorage.getItem('airbridge_office_pin') || '';
  } catch (e) {
    return '';
  }
}

export interface DownloadProgressInfo {
  percent: number;
  speedMBs?: number;
  elapsedSecs?: number;
  etaSecs?: number;
}

export interface DownloadStats {
  durationMs: number;
  avgSpeedMBs?: number;
  mode: 'parallel' | 'disk' | 'native';
}

const isMobile =
  typeof navigator !== 'undefined' && /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent);

function getOptimalDownloadChunkSize(fileSize: number, mobileMode = isMobile): number {
  if (mobileMode) {
    if (fileSize >= 64 * 1024 * 1024) return 4 * 1024 * 1024; // 4MB slices
    if (fileSize >= 16 * 1024 * 1024) return 2 * 1024 * 1024; // 2MB slices
    return 1024 * 1024; // 1MB slices keep all 6 mobile sockets evenly loaded
  }
  if (fileSize >= 10 * 1024 * 1024 * 1024) return 32 * 1024 * 1024;
  if (fileSize >= 1024 * 1024 * 1024) return 16 * 1024 * 1024; // 16MB slices keep all 6 workers balanced
  if (fileSize >= 256 * 1024 * 1024) return 8 * 1024 * 1024;   // 8MB slices
  if (fileSize >= 64 * 1024 * 1024) return 4 * 1024 * 1024;    // 4MB slices
  return 2 * 1024 * 1024; // 2MB slices
}

const MAX_PARALLEL_RANGES = 6; // Exact HTTP/1.1 per-origin socket cap for Desktop & Mobile
const MOBILE_PARALLEL_MIN_SIZE = 2 * 1024 * 1024;   // 2MB threshold for full 6-channel mobile speed
const MOBILE_MAX_BLOB_SIZE = 256 * 1024 * 1024;     // 256MB incremental Blob cap on mobile
const DESKTOP_PARALLEL_MIN_SIZE = 4 * 1024 * 1024;  // 4MB threshold for desktop LAN acceleration
const DESKTOP_DISK_MIN_SIZE = 256 * 1024 * 1024;    // 256MB threshold for direct disk write when available
const DESKTOP_MAX_BLOB_SIZE = 768 * 1024 * 1024;    // 768MB incremental Blob cap when save picker unavailable

function toCompressedRangeUrl(url: string): string {
  const ranged = url.replace('/api/files/', '/api/files-ranged/');
  return ranged.includes('compress=')
    ? ranged
    : `${ranged}${ranged.includes('?') ? '&' : '?'}compress=1`;
}

function concatUint8Arrays(chunks: Uint8Array[], totalLength: number): ArrayBuffer {
  if (chunks.length === 1 && chunks[0].byteOffset === 0 && chunks[0].byteLength === chunks[0].buffer.byteLength) {
    return chunks[0].buffer as ArrayBuffer;
  }
  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

/**
 * Downloads a single byte-range as streamed Uint8Array chunks (using lossless HTTP compression when supported).
 */
async function fetchRangePartsStreamed(
  rangedUrl: string,
  start: number,
  end: number,
  authHeaders: Record<string, string>,
  onBytesLoaded?: (bytesInRange: number) => void
): Promise<{ parts: Uint8Array[]; totalLength: number }> {
  let attempts = 0;
  const maxAttempts = 3;

  while (true) {
    attempts++;
    try {
      const response = await fetch(rangedUrl, {
        headers: {
          ...authHeaders,
          Range: `bytes=${start}-${end}`,
        },
      });

      if (response.status !== 206) {
        throw new Error(`Range request failed with status ${response.status}`);
      }

      const contentRange = response.headers.get('Content-Range');
      const expectedRange = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange || '');
      if (!expectedRange || Number(expectedRange[1]) !== start || Number(expectedRange[2]) !== end) {
        throw new Error('Server returned an unexpected byte range');
      }

      // On mobile or <= 4MB slices, C++ response.arrayBuffer() avoids hundreds of JS reader microtasks
      const expectedLen = end - start + 1;
      if (!isMobile && expectedLen > 4 * 1024 * 1024 && response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        // Copy each received chunk directly into its destination, releasing
        // network buffers sooner and avoiding a later range-sized allocation.
        const buffer = new Uint8Array(expectedLen);
        let received = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            if (received + value.byteLength > expectedLen) throw new Error('Server returned too many bytes');
            buffer.set(value, received);
            received += value.byteLength;
            if (onBytesLoaded) onBytesLoaded(received);
          }
        }
        if (received !== expectedLen) throw new Error('Server returned an incomplete byte range');
        return { parts: [buffer], totalLength: received };
      }

      const buf = new Uint8Array(await response.arrayBuffer());
      if (buf.byteLength !== expectedLen) throw new Error('Server returned an incomplete byte range');
      if (onBytesLoaded) onBytesLoaded(buf.byteLength);
      return { parts: [buf], totalLength: buf.byteLength };
    } catch (err) {
      if (onBytesLoaded) onBytesLoaded(0);
      console.warn(`Range ${start}-${end} attempt ${attempts} failed:`, err);
      if (attempts >= maxAttempts) {
        throw new Error(`Failed to download range ${start}-${end} after ${maxAttempts} attempts`);
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

function createProgressReporter(
  rangeLoaded: Float64Array,
  fileSize: number,
  onProgress?: (info: DownloadProgressInfo) => void
) {
  const startTime = performance.now();
  let lastEmitAt = 0;
  let totalLoaded = 0;

  return (index: number, loaded: number, force = false) => {
    totalLoaded += loaded - rangeLoaded[index];
    rangeLoaded[index] = loaded;
    if (!onProgress) return;
    const now = performance.now();
    if (!force && now - lastEmitAt < 100) return;
    lastEmitAt = now;

    const percent = Math.min(99, Math.round((totalLoaded / fileSize) * 100));
    const elapsedSecs = (now - startTime) / 1000;
    const bytesPerSec = elapsedSecs > 0.05 ? totalLoaded / elapsedSecs : 0;
    const speedMBs =
      bytesPerSec > 0
        ? parseFloat((bytesPerSec / (1024 * 1024)).toFixed(1))
        : undefined;
    const etaSecs =
      bytesPerSec > 0 && fileSize > totalLoaded
        ? (fileSize - totalLoaded) / bytesPerSec
        : undefined;
    onProgress({ percent, speedMBs, elapsedSecs, etaSecs });
  };
}

function buildRanges(fileSize: number) {
  const chunkSize = getOptimalDownloadChunkSize(fileSize);
  const totalRanges = Math.ceil(fileSize / chunkSize);
  const ranges: Array<{ index: number; start: number; end: number }> = [];
  for (let i = 0; i < totalRanges; i++) {
    const start = i * chunkSize;
    const end = Math.min(fileSize - 1, start + chunkSize - 1);
    ranges.push({ index: i, start, end });
  }
  return ranges;
}

/**
 * Parallel 6-channel downloader streaming directly into a FileSystemWritableFileStream on disk.
 * Keeps peak JS heap bounded to ~6 active slices even for multi-10GB files.
 */
async function downloadParallelToDisk(
  url: string,
  handle: any,
  fileSize: number,
  onProgress?: (info: DownloadProgressInfo) => void
): Promise<boolean> {
  const authHeaders: Record<string, string> = getAuthHeaders({ Accept: '*/*' });
  const rangedUrl = toCompressedRangeUrl(url);
  const ranges = buildRanges(fileSize);
  const rangeLoaded = new Float64Array(ranges.length);
  const emitProgress = createProgressReporter(rangeLoaded, fileSize, onProgress);

  const writable = await handle.createWritable();
  let writeChain: Promise<void> = Promise.resolve();
  const queueDiskWrite = (position: number, data: ArrayBuffer) => {
    const view = new Uint8Array(data);
    writeChain = writeChain.then(() =>
      writable.write({ type: 'write', position, data: view })
    );
    return writeChain;
  };

  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const idx = cursor++;
      if (idx >= ranges.length) break;
      const range = ranges[idx];
      const { parts, totalLength } = await fetchRangePartsStreamed(
        rangedUrl,
        range.start,
        range.end,
        authHeaders,
        (loaded) => {
          emitProgress(range.index, loaded);
        }
      );
      emitProgress(range.index, range.end - range.start + 1);
      await queueDiskWrite(range.start, concatUint8Arrays(parts, totalLength));
    }
  };

  try {
    const workerCount = Math.min(MAX_PARALLEL_RANGES, ranges.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    await writeChain;
    await writable.close();
    if (onProgress) onProgress({ percent: 100 });
    return true;
  } catch (err) {
    try { await writable.abort?.(); } catch (_) {}
    throw err;
  }
}

/**
 * Downloads a file using 6 parallel HTTP Range sockets with lossless range compression
 * and incremental per-range Blob slicing (freeing raw Uint8Arrays immediately).
 */
async function downloadFileParallel(
  url: string,
  filename: string,
  fileSize: number,
  onProgress?: (info: DownloadProgressInfo) => void
): Promise<boolean> {
  const authHeaders: Record<string, string> = getAuthHeaders({ Accept: '*/*' });
  const rangedUrl = toCompressedRangeUrl(url);
  const ranges = buildRanges(fileSize);
  const rangeLoaded = new Float64Array(ranges.length);
  const emitProgress = createProgressReporter(rangeLoaded, fileSize, onProgress);

  const rangeBlobs: Blob[] = new Array(ranges.length);
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      const idx = cursor++;
      if (idx >= ranges.length) break;
      const range = ranges[idx];
      const { parts } = await fetchRangePartsStreamed(
        rangedUrl,
        range.start,
        range.end,
        authHeaders,
        (loaded) => {
          emitProgress(range.index, loaded);
        }
      );
      rangeBlobs[range.index] = new Blob(parts as unknown as BlobPart[]);
      emitProgress(range.index, range.end - range.start + 1);
    }
  };

  const workerCount = Math.min(MAX_PARALLEL_RANGES, ranges.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const blob = new Blob(rangeBlobs, { type: 'application/octet-stream' });
  const blobUrl = window.URL.createObjectURL(blob);

  const link = document.createElement('a');
  link.href = blobUrl;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();

  setTimeout(() => {
    try { document.body.removeChild(link); } catch (e) {}
    window.URL.revokeObjectURL(blobUrl);
  }, 4000);

  if (onProgress) onProgress({ percent: 100 });
  return true;
}

function triggerNativeDownload(fullOrRelUrl: string, filename: string): boolean {
  const link = document.createElement('a');
  link.href = fullOrRelUrl;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  setTimeout(() => {
    try { document.body.removeChild(link); } catch (e) {}
  }, 5000);
  return true;
}

/**
 * Resilient high-throughput multi-tier file downloader:
 * - Same-host loopback: native browser C++ streaming directly to OS storage (zero JS heap).
 * - Mobile (2MB-256MB): 6-channel parallel compressed range acceleration + incremental Blobs.
 * - Desktop LAN >= 256MB (with File System Access API): 6-channel parallel compressed range writes to disk.
 * - Desktop LAN (4MB-768MB): 6-channel parallel compressed range acceleration with live MB/s progress.
 * - Folders, ZIP archives & massive HTTP fallbacks: selective lossless DEFLATE ZIP / native stream.
 */
export async function downloadFileSafely(
  path: string,
  filename: string,
  fileSize?: number,
  onProgress?: (info: DownloadProgressInfo) => void,
  onComplete?: (stats: DownloadStats) => void
): Promise<boolean> {
  const startedAt = performance.now();
  const reportDone = (mode: DownloadStats['mode']) => {
    if (!onComplete) return;
    const durationMs = Math.max(1, performance.now() - startedAt);
    const secs = durationMs / 1000;
    const avgSpeedMBs =
      mode !== 'native' && fileSize && fileSize > 0
        ? parseFloat((fileSize / (1024 * 1024 * secs)).toFixed(1))
        : undefined;
    onComplete({ durationMs, avgSpeedMBs, mode });
  };

  const url = serverUrl(path);
  const pin = getStoredOfficePin();
  const devId = getDeviceId();
  let authedUrl = url;
  if (pin && !authedUrl.includes('pin=')) {
    authedUrl += (authedUrl.includes('?') ? '&' : '?') + `pin=${encodeURIComponent(pin)}`;
  }
  if (devId && !authedUrl.includes('deviceId=')) {
    authedUrl += (authedUrl.includes('?') ? '&' : '?') + `deviceId=${encodeURIComponent(devId)}`;
  }

  // On Same-Host Loopback: native browser C++ streaming runs directly at >1.3 GB/s without JS copies.
  if (isLoopbackServer()) {
    const ok = triggerNativeDownload(authedUrl, filename);
    if (ok) reportDone('native');
    return ok;
  }

  const isSingleFileUrl = url.includes('/api/files/');

  if (isMobile) {
    if (
      fileSize &&
      fileSize >= MOBILE_PARALLEL_MIN_SIZE &&
      fileSize <= MOBILE_MAX_BLOB_SIZE &&
      isSingleFileUrl
    ) {
      try {
        const result = await withTransferGuard(() =>
          downloadFileParallel(url, filename, fileSize, onProgress)
        );
        if (result) {
          reportDone('parallel');
          return true;
        }
      } catch (mobileParallelErr) {
        console.warn('Mobile parallel download failed, falling back to OS download manager:', mobileParallelErr);
      }
    }
    const ok = triggerNativeDownload(authedUrl, filename);
    if (ok) reportDone('native');
    return ok;
  }

  // Tier 1 (Desktop LAN >= 256MB): 6-channel parallel writes directly to disk via File System Access API
  if (
    typeof window !== 'undefined' &&
    'showSaveFilePicker' in window &&
    fileSize &&
    fileSize >= DESKTOP_DISK_MIN_SIZE &&
    isSingleFileUrl
  ) {
    try {
      const handle = await (window as any).showSaveFilePicker({
        suggestedName: filename,
      });
      const ok = await withTransferGuard(() =>
        downloadParallelToDisk(url, handle, fileSize, onProgress)
      );
      if (ok) {
        reportDone('disk');
        return true;
      }
    } catch (pickerErr: any) {
      if (pickerErr?.name === 'AbortError') return true;
      console.warn('Parallel disk write failed, falling back:', pickerErr);
    }
  }

  // Tier 2 (Desktop LAN 4MB - 768MB): 6-channel parallel range acceleration with incremental Blobs
  if (
    fileSize &&
    fileSize >= DESKTOP_PARALLEL_MIN_SIZE &&
    fileSize <= DESKTOP_MAX_BLOB_SIZE &&
    isSingleFileUrl
  ) {
    try {
      const result = await withTransferGuard(() =>
        downloadFileParallel(url, filename, fileSize, onProgress)
      );
      if (result) {
        reportDone('parallel');
        return true;
      }
    } catch (parallelErr) {
      console.warn('Parallel range download failed, falling back:', parallelErr);
    }
  }

  // Tier 3: Direct Native Browser Stream (ZIPs use multi-core lossless DEFLATE automatically on LAN/Mobile)
  try {
    const ok = triggerNativeDownload(authedUrl, filename);
    if (ok) reportDone('native');
    return ok;
  } catch (linkErr) {
    console.error('All download mechanisms failed:', linkErr);
    return false;
  }
}
