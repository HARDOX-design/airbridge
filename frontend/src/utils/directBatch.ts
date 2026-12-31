import { applyThumbnailBatchBudget } from './directThumbnail.ts';

export type DirectBatchFileStatus =
  | 'ready'
  | 'queued'
  | 'sending'
  | 'receiving'
  | 'paused'
  | 'done'
  | 'failed'
  | 'skipped';

export type DirectDeliveryMode = 'direct' | 'vault';

export interface DirectBatchManifestItem {
  fileId: string;
  name: string;
  relativePath: string;
  size: number;
  mime: string;
  thumbnailDataUrl?: string;
}

export interface DirectBatchRow extends DirectBatchManifestItem {
  file?: File;
  selected: boolean;
  status: DirectBatchFileStatus;
  transferred: number;
  resumeOffset?: number;
  error?: string;
  errorLang?: string;
}

export interface DirectBatchComposerItem {
  file: File;
  relativePath: string;
}

export interface DirectBatchComposerRequest {
  peerId: string;
  peerName: string;
  items: DirectBatchComposerItem[];
  initialPicker?: 'files' | 'folder';
  nonce: number;
}

export interface DirectBatchSelectionSummary {
  selectedCount: number;
  totalCount: number;
  selectedBytes: number;
  totalBytes: number;
  allSelected: boolean;
}

export interface DirectBatchProgressSummary {
  doneCount: number;
  failedCount: number;
  skippedCount: number;
  queuedCount: number;
  activeCount: number;
  activeTotalCount: number;
  transferredBytes: number;
  expectedBytes: number;
}

function stripControlChars(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) continue;
    out += raw[i];
  }
  return out;
}

export function sanitizeRelativeDisplayPath(raw: string | null | undefined, fallbackName = 'file'): string {
  const cleaned = stripControlChars(String(raw || ''))
    .replace(/\\/g, '/')
    .trim()
    .replace(/^[a-zA-Z]:/, '');
  const segments = cleaned
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg !== '' && seg !== '.' && seg !== '..');
  if (segments.length === 0) {
    if (fallbackName === '') {
      return '';
    }
    const fallbackCleaned = stripControlChars(String(fallbackName || ''))
      .replace(/\\/g, '/')
      .trim()
      .replace(/^[a-zA-Z]:/, '');
    const fallbackSegments = fallbackCleaned
      .split('/')
      .map((seg) => seg.trim())
      .filter((seg) => seg !== '' && seg !== '.' && seg !== '..');
    return fallbackSegments.length > 0 ? fallbackSegments[fallbackSegments.length - 1] : 'file';
  }
  return segments.join('/');
}

export function isFolderOrMultiFileBatch(rows: readonly Pick<DirectBatchRow, 'relativePath'>[]): boolean {
  if (rows.length > 1) return true;
  if (rows.length === 1) {
    const clean = sanitizeRelativeDisplayPath(rows[0].relativePath, '');
    return clean.includes('/');
  }
  return false;
}

export function detectCommonRootFolder(relativePaths: string[]): string | null {
  if (relativePaths.length === 0) return null;
  let root: string | null = null;
  for (const rel of relativePaths) {
    const clean = sanitizeRelativeDisplayPath(rel, '');
    const slashIdx = clean.indexOf('/');
    if (slashIdx <= 0) {
      return null;
    }
    const candidate = clean.slice(0, slashIdx);
    if (root === null) {
      root = candidate;
    } else if (root !== candidate) {
      return null;
    }
  }
  return root;
}

export function getDisplayFolderSubpath(relativePath: string, rootFolder: string | null): string {
  const clean = sanitizeRelativeDisplayPath(relativePath, '');
  const trimmed =
    rootFolder && clean.startsWith(`${rootFolder}/`) ? clean.slice(rootFolder.length + 1) : clean;
  const lastSlash = trimmed.lastIndexOf('/');
  if (lastSlash <= 0) return '';
  return trimmed.slice(0, lastSlash);
}

export function buildBatchRowsFromComposerItems(
  items: DirectBatchComposerItem[],
  idPrefix = 'f'
): { rows: DirectBatchRow[]; folderName: string | null; totalSize: number } {
  const rows: DirectBatchRow[] = [];
  let totalSize = 0;

  for (let i = 0; i < items.length; i += 1) {
    const entry = items[i];
    if (!entry?.file) continue;
    const name = entry.file.name || `file-${i + 1}`;
    const relativePath = sanitizeRelativeDisplayPath(entry.relativePath || name, name);
    const size = Math.max(0, Number(entry.file.size) || 0);
    totalSize += size;
    rows.push({
      fileId: `${idPrefix}_${i + 1}`,
      name,
      relativePath,
      size,
      mime: entry.file.type || 'application/octet-stream',
      file: entry.file,
      selected: true,
      status: 'queued',
      transferred: 0,
    });
  }

  const folderName = detectCommonRootFolder(rows.map((r) => r.relativePath));
  return { rows, folderName, totalSize };
}

export function buildIncomingBatchRows(manifest: DirectBatchManifestItem[]): {
  rows: DirectBatchRow[];
  folderName: string | null;
  totalSize: number;
} {
  const rows: DirectBatchRow[] = [];
  let totalSize = 0;
  const budgetedThumbnails = applyThumbnailBatchBudget(
    manifest.map((item) => item?.thumbnailDataUrl)
  );

  for (let i = 0; i < manifest.length; i += 1) {
    const item = manifest[i];
    if (!item) continue;
    const name = String(item.name || `file-${i + 1}`);
    const relativePath = sanitizeRelativeDisplayPath(item.relativePath || name, name);
    const size = Math.max(0, Number(item.size) || 0);
    const thumbnailDataUrl = budgetedThumbnails[i];
    totalSize += size;
    rows.push({
      fileId: String(item.fileId || `f_${i + 1}`),
      name,
      relativePath,
      size,
      mime: String(item.mime || 'application/octet-stream'),
      ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
      selected: true,
      status: 'ready',
      transferred: 0,
    });
  }

  const folderName = detectCommonRootFolder(rows.map((r) => r.relativePath));
  return { rows, folderName, totalSize };
}

export function toBatchManifest(rows: DirectBatchRow[]): DirectBatchManifestItem[] {
  const budgetedThumbnails = applyThumbnailBatchBudget(
    rows.map((r) => r.thumbnailDataUrl)
  );
  return rows.map((r, idx) => {
    const thumbnailDataUrl = budgetedThumbnails[idx];
    return {
      fileId: r.fileId,
      name: r.name,
      relativePath: r.relativePath,
      size: r.size,
      mime: r.mime,
      ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
    };
  });
}

export function summarizeBatchSelection(rows: DirectBatchRow[]): DirectBatchSelectionSummary {
  let selectedCount = 0;
  let selectedBytes = 0;
  let totalBytes = 0;

  for (const row of rows) {
    totalBytes += row.size;
    if (row.selected) {
      selectedCount += 1;
      selectedBytes += row.size;
    }
  }

  return {
    selectedCount,
    totalCount: rows.length,
    selectedBytes,
    totalBytes,
    allSelected: rows.length > 0 && selectedCount === rows.length,
  };
}

export function summarizeBatchProgress(rows: DirectBatchRow[]): DirectBatchProgressSummary {
  let doneCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let queuedCount = 0;
  let activeCount = 0;
  let transferredBytes = 0;
  let expectedBytes = 0;

  for (const row of rows) {
    if (row.status === 'skipped') {
      skippedCount += 1;
      continue;
    }
    expectedBytes += row.size;
    if (row.status === 'done') {
      doneCount += 1;
      transferredBytes += row.size;
    } else if (row.status === 'failed') {
      failedCount += 1;
    } else if (row.status === 'sending' || row.status === 'receiving' || row.status === 'paused') {
      activeCount += 1;
      transferredBytes += Math.min(row.size, Math.max(0, row.transferred));
    } else {
      queuedCount += 1;
    }
  }

  return {
    doneCount,
    failedCount,
    skippedCount,
    queuedCount,
    activeCount,
    activeTotalCount: rows.length - skippedCount,
    transferredBytes,
    expectedBytes,
  };
}

export function applyAcceptedFileIds(rows: DirectBatchRow[], acceptedFileIds: readonly string[]): DirectBatchRow[] {
  const acceptedSet = new Set(acceptedFileIds);
  return rows.map((row) => {
    const accepted = acceptedSet.has(row.fileId);
    return {
      ...row,
      selected: accepted,
      status: accepted ? 'queued' : 'skipped',
      transferred: 0,
      error: undefined,
    };
  });
}

export function toggleRowSelection(rows: DirectBatchRow[], fileId: string): DirectBatchRow[] {
  return rows.map((row) => {
    if (row.fileId !== fileId) return row;
    const nextSelected = !row.selected;
    return {
      ...row,
      selected: nextSelected,
      status: nextSelected ? 'ready' : 'skipped',
    };
  });
}

export function toggleAllRowSelections(rows: DirectBatchRow[]): DirectBatchRow[] {
  const allSelected = rows.length > 0 && rows.every((r) => r.selected);
  const nextSelected = !allSelected;
  return rows.map((row) => ({
    ...row,
    selected: nextSelected,
    status: nextSelected ? 'ready' : 'skipped',
  }));
}

export function markRowsForRetry(rows: DirectBatchRow[], targetFileId?: string): DirectBatchRow[] {
  return rows.map((row) => {
    if (row.status !== 'failed') return row;
    if (targetFileId && row.fileId !== targetFileId) return row;
    const checkpoint =
      typeof row.resumeOffset === 'number' && row.resumeOffset > 0 && row.resumeOffset < row.size
        ? Math.floor(row.resumeOffset)
        : 0;
    return {
      ...row,
      status: 'queued',
      transferred: checkpoint,
      resumeOffset: checkpoint > 0 ? checkpoint : undefined,
      error: undefined,
      errorLang: undefined,
    };
  });
}

export function findNextQueuedRow(rows: DirectBatchRow[]): DirectBatchRow | null {
  return rows.find((r) => r.status === 'queued') ?? null;
}

export function mergeComposerItems(
  existing: DirectBatchComposerItem[],
  incoming: DirectBatchComposerItem[]
): DirectBatchComposerItem[] {
  const seen = new Set(
    existing.map((item) => `${sanitizeRelativeDisplayPath(item.relativePath, item.file.name)}::${item.file.size}`)
  );
  const next = [...existing];
  for (const item of incoming) {
    if (!item?.file) continue;
    const rel = sanitizeRelativeDisplayPath(item.relativePath || item.file.name, item.file.name);
    const key = `${rel}::${item.file.size}`;
    if (seen.has(key)) continue;
    seen.add(key);
    next.push({ file: item.file, relativePath: rel });
  }
  return next;
}
