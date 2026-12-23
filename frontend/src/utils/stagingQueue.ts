import type { TraversedFile } from './folderUpload.ts';
import { getPreviewKind, type PreviewKind } from './filePreview.ts';

export interface StagedItem {
  id: string;
  file: File;
  relativePath: string;
  name: string;
  folderPath: string;
  size: number;
  mimeType: string;
  kind: PreviewKind;
  thumbnailUrl?: string;
  textSnippet?: string;
}

export interface MergeStagedResult {
  items: StagedItem[];
  addedItems: StagedItem[];
  addedCount: number;
  duplicateCount: number;
}

export interface StagedSummary {
  fileCount: number;
  totalBytes: number;
}

export interface StagedFolderGroup {
  key: string;
  label: string;
  isFolder: boolean;
  items: StagedItem[];
  totalBytes: number;
}

export const LARGE_BATCH_GROUP_THRESHOLD = 200;
export const NEAR_CAPACITY_THRESHOLD = 0.85;

export type StagingCapacityStatus = 'unknown' | 'normal' | 'near' | 'over';

export interface StagingCapacityState {
  status: StagingCapacityStatus;
  isOverCapacity: boolean;
  isNearCapacity: boolean;
  percentUsed: number;
  shortfallBytes: number;
  remainingBytes: number;
  availableUploadBytes: number | null;
}

export interface StagingEncryptionState {
  encryptionActive: boolean;
  encryptionBlockedOnHttp: boolean;
  canSend: boolean;
  httpsSwitchUrl: string | null;
}

export interface EvaluateStagingEncryptionParams {
  encryptEnabled: boolean;
  webCryptoReady: boolean;
  httpsSwitchUrl?: string | null;
  uploadsDisabled?: boolean;
  isSending?: boolean;
  fileCount?: number;
  isOverCapacity?: boolean;
}

export function evaluateStagingEncryptionState({
  encryptEnabled,
  webCryptoReady,
  httpsSwitchUrl = null,
  uploadsDisabled = false,
  isSending = false,
  fileCount = 1,
  isOverCapacity = false,
}: EvaluateStagingEncryptionParams): StagingEncryptionState {
  const encryptionActive = Boolean(encryptEnabled && webCryptoReady);
  const encryptionBlockedOnHttp = Boolean(encryptEnabled && !webCryptoReady);
  const normalizedSwitchUrl =
    typeof httpsSwitchUrl === 'string' && httpsSwitchUrl.trim().length > 0
      ? httpsSwitchUrl.trim()
      : null;
  const canSend =
    !uploadsDisabled &&
    !isSending &&
    fileCount > 0 &&
    !isOverCapacity &&
    !encryptionBlockedOnHttp;

  return {
    encryptionActive,
    encryptionBlockedOnHttp,
    canSend,
    httpsSwitchUrl: normalizedSwitchUrl,
  };
}

export function evaluateStagingCapacity(
  totalBytes: number,
  availableUploadBytes?: number | null,
): StagingCapacityState {
  if (
    availableUploadBytes === null ||
    availableUploadBytes === undefined ||
    !Number.isFinite(availableUploadBytes) ||
    availableUploadBytes < 0
  ) {
    return {
      status: 'unknown',
      isOverCapacity: false,
      isNearCapacity: false,
      percentUsed: 0,
      shortfallBytes: 0,
      remainingBytes: 0,
      availableUploadBytes: null,
    };
  }

  const safeTotal = Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : 0;
  const safeAvailable = availableUploadBytes;

  if (safeTotal > safeAvailable) {
    return {
      status: 'over',
      isOverCapacity: true,
      isNearCapacity: false,
      percentUsed: 100,
      shortfallBytes: safeTotal - safeAvailable,
      remainingBytes: 0,
      availableUploadBytes: safeAvailable,
    };
  }

  const ratio = safeAvailable > 0 ? safeTotal / safeAvailable : 0;
  const percentUsed = Math.min(100, Math.max(0, ratio * 100));
  const isNearCapacity = safeAvailable > 0 && ratio >= NEAR_CAPACITY_THRESHOLD;

  return {
    status: isNearCapacity ? 'near' : 'normal',
    isOverCapacity: false,
    isNearCapacity,
    percentUsed,
    shortfallBytes: 0,
    remainingBytes: Math.max(0, safeAvailable - safeTotal),
    availableUploadBytes: safeAvailable,
  };
}

let stagedSeq = 0;

function generateStagedId(): string {
  stagedSeq += 1;
  return `staged_${Date.now()}_${stagedSeq}`;
}

/**
 * Normalizes path separators to forward slashes and strips leading/trailing slashes
 * using linear index scanning (avoiding regex backtracking).
 */
export function normalizeStagedPath(relativePath: string | undefined, fallbackName: string): string {
  const raw = (relativePath || fallbackName || 'file').replace(/\\/g, '/');
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charCodeAt(start) === 47) start += 1; // '/'
  while (end > start && raw.charCodeAt(end - 1) === 47) end -= 1;
  const cleaned = raw.slice(start, end);
  return cleaned || fallbackName || 'file';
}

function splitStagedPath(normalizedPath: string): { name: string; folderPath: string } {
  const lastSlash = normalizedPath.lastIndexOf('/');
  if (lastSlash === -1) {
    return { name: normalizedPath, folderPath: '' };
  }
  return {
    name: normalizedPath.slice(lastSlash + 1) || normalizedPath,
    folderPath: normalizedPath.slice(0, lastSlash),
  };
}

function getStagedDedupeKey(relativePath: string, size: number): string {
  return `${relativePath}::${size}`;
}

function detectStagedKind(name: string, mimeType: string): PreviewKind {
  const byExt = getPreviewKind(name);
  if (byExt !== 'unknown') return byExt;
  const lowerMime = (mimeType || '').toLowerCase();
  if (lowerMime.startsWith('image/')) return 'image';
  if (lowerMime.startsWith('video/')) return 'video';
  if (lowerMime.startsWith('audio/')) return 'audio';
  if (lowerMime === 'application/pdf') return 'pdf';
  if (lowerMime.startsWith('text/')) return 'code';
  return 'unknown';
}

export function mergeStagedItems(
  existing: StagedItem[],
  incoming: TraversedFile[],
): MergeStagedResult {
  if (!incoming || incoming.length === 0) {
    return {
      items: existing,
      addedItems: [],
      addedCount: 0,
      duplicateCount: 0,
    };
  }

  const seen = new Set<string>();
  for (const item of existing) {
    seen.add(getStagedDedupeKey(item.relativePath, item.size));
  }

  const addedItems: StagedItem[] = [];
  let duplicateCount = 0;

  for (const entry of incoming) {
    const file = entry.file;
    if (!file) continue;
    const normalizedPath = normalizeStagedPath(entry.relativePath, file.name);
    const size = typeof file.size === 'number' ? file.size : 0;
    const dedupeKey = getStagedDedupeKey(normalizedPath, size);

    if (seen.has(dedupeKey)) {
      duplicateCount += 1;
      continue;
    }

    seen.add(dedupeKey);
    const { name, folderPath } = splitStagedPath(normalizedPath);
    const mimeType = file.type || '';
    addedItems.push({
      id: generateStagedId(),
      file,
      relativePath: normalizedPath,
      name,
      folderPath,
      size,
      mimeType,
      kind: detectStagedKind(name, mimeType),
    });
  }

  return {
    items: addedItems.length > 0 ? [...existing, ...addedItems] : existing,
    addedItems,
    addedCount: addedItems.length,
    duplicateCount,
  };
}

export function summarizeStagedItems(items: StagedItem[]): StagedSummary {
  let totalBytes = 0;
  for (const item of items) {
    totalBytes += item.size;
  }
  return {
    fileCount: items.length,
    totalBytes,
  };
}

/**
 * Groups staged items by top-level folder so large batches (>200 files)
 * stay compact and smooth to scroll while preserving per-folder and per-file removal.
 */
export function groupStagedItems(items: StagedItem[]): StagedFolderGroup[] {
  const groups = new Map<string, StagedFolderGroup>();

  for (const item of items) {
    const slashIdx = item.relativePath.indexOf('/');
    const isFolder = slashIdx !== -1;
    const topFolder = isFolder ? item.relativePath.slice(0, slashIdx) : '';
    const key = isFolder ? `folder:${topFolder}` : 'flat:__root__';
    const label = isFolder ? topFolder : 'Individual files';

    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        label,
        isFolder,
        items: [],
        totalBytes: 0,
      };
      groups.set(key, group);
    }
    group.items.push(item);
    group.totalBytes += item.size;
  }

  return Array.from(groups.values());
}

let textSnippetSeq = 0;

function formatTextSnippetStamp(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/**
 * Builds a staged text snippet item backed by a UTF-8 .txt File so it flows
 * seamlessly through targeted peer delivery and E2EE staging pipelines.
 */
export function buildStagedTextItem(
  text: string,
  options?: { existingId?: string; existingName?: string; now?: Date },
): StagedItem {
  const now = options?.now ?? new Date();
  let filename = options?.existingName?.trim() || '';
  if (!filename) {
    textSnippetSeq += 1;
    const suffix = textSnippetSeq > 1 ? `-${textSnippetSeq}` : '';
    filename = `snippet-${formatTextSnippetStamp(now)}${suffix}.txt`;
  }
  const file = new File([text], filename, {
    type: 'text/plain;charset=utf-8',
    lastModified: now.getTime(),
  });
  return {
    id: options?.existingId || generateStagedId(),
    file,
    relativePath: filename,
    name: filename,
    folderPath: '',
    size: file.size,
    mimeType: file.type,
    kind: 'code',
    textSnippet: text,
  };
}

export function formatRecipientSummary(
  selectedTargetIds: string[],
  otherDevices: Array<{ id: string; name: string }>,
): string {
  if (!selectedTargetIds || selectedTargetIds.length === 0) {
    return 'Everyone in room';
  }

  const deviceById = new Map<string, string>();
  for (const dev of otherDevices) {
    deviceById.set(dev.id, dev.name);
  }

  const matchedNames: string[] = [];
  for (const id of selectedTargetIds) {
    const name = deviceById.get(id);
    if (name && !matchedNames.includes(name)) {
      matchedNames.push(name);
    }
  }

  if (matchedNames.length === 0) {
    return 'Everyone in room';
  }
  if (matchedNames.length === 1) {
    return matchedNames[0];
  }
  if (matchedNames.length === 2) {
    return `${matchedNames[0]}, ${matchedNames[1]}`;
  }
  return `${matchedNames[0]}, ${matchedNames[1]} +${matchedNames.length - 2} more`;
}
