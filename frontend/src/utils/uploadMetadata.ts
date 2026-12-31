export const MAX_VALID_MTIME_MS = 8640000000000000;

export interface UploadMetadataFileItem {
  file: File;
  relativePath: string;
}

export interface UploadMetadataOptions {
  recipients?: string[] | null;
  maxDownloads?: number | null;
  expiresMinutes?: number | null;
}

export interface BatchUploadFormDataParams {
  items: UploadMetadataFileItem[];
  sender?: string | null;
  expectedSha256s?: string[] | null;
  options?: UploadMetadataOptions | null;
  filePartName?: 'relativePath' | 'fileName';
}

export interface ChunkUploadFormDataParams {
  fileId: string;
  chunkIndex: number;
  totalChunks: number;
  chunkSize: number;
  filename: string;
  relativePath: string;
  sender: string;
  fileSize: number;
  chunkBlob: Blob;
  file?: Pick<File, 'lastModified'> | null;
  mtimeMs?: unknown;
  expectedSha256?: string | null;
  options?: UploadMetadataOptions | null;
}

export function sanitizeUploadMtimeMs(raw: unknown): number | null {
  if (raw == null || raw === '' || typeof raw === 'boolean') return null;
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  return Number.isFinite(num) && num >= 0 && num <= MAX_VALID_MTIME_MS ? num : null;
}

export const getFileMtimeMs = (file?: Pick<File, 'lastModified'> | null): number | null =>
  file ? sanitizeUploadMtimeMs(file.lastModified) : null;

export function appendUploadMetadataOptions(
  formData: FormData,
  options?: UploadMetadataOptions | null
): void {
  if (!options) return;
  if (Array.isArray(options.recipients) && options.recipients.length > 0) {
    formData.append('recipients', JSON.stringify(options.recipients));
  }
  if (options.maxDownloads && options.maxDownloads > 0) {
    formData.append('maxDownloads', String(options.maxDownloads));
  }
  if (options.expiresMinutes && options.expiresMinutes > 0) {
    formData.append('expiresMinutes', String(options.expiresMinutes));
  }
}

export function buildBatchUploadFormData({
  items,
  sender,
  expectedSha256s,
  options,
  filePartName = 'relativePath',
}: BatchUploadFormDataParams): FormData {
  const fd = new FormData();
  fd.append('paths', JSON.stringify(items.map((i) => i.relativePath)));
  const mtimes = items.map((i) => getFileMtimeMs(i.file));
  if (mtimes.some((v) => v !== null)) fd.append('mtimes', JSON.stringify(mtimes));
  if (expectedSha256s?.length) fd.append('expectedSha256s', JSON.stringify(expectedSha256s));
  if (sender) fd.append('sender', sender);
  appendUploadMetadataOptions(fd, options);
  for (const item of items) {
    fd.append('files', item.file, filePartName === 'fileName' ? item.file.name : item.relativePath);
  }
  return fd;
}

export function buildChunkUploadFormData(p: ChunkUploadFormDataParams): FormData {
  const fd = new FormData();
  fd.append('fileId', p.fileId);
  fd.append('chunkIndex', String(p.chunkIndex));
  fd.append('totalChunks', String(p.totalChunks));
  fd.append('chunkSize', String(p.chunkSize));
  fd.append('filename', p.filename);
  fd.append('relativePath', p.relativePath);
  fd.append('sender', p.sender);
  fd.append('fileSize', String(p.fileSize));
  if (p.expectedSha256) fd.append('expectedSha256', p.expectedSha256);
  const validMtime = p.mtimeMs !== undefined ? sanitizeUploadMtimeMs(p.mtimeMs) : getFileMtimeMs(p.file);
  if (validMtime !== null) fd.append('mtimeMs', String(validMtime));
  appendUploadMetadataOptions(fd, p.options);
  fd.append('chunk', p.chunkBlob, p.filename);
  return fd;
}
