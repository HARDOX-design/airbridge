import { normalizeVaultDir, prefixUploadRelativePath } from './vaultExplorer.ts';
import {
  formatUploadValidationError,
  validatePreUpload,
  type TranslateFn,
} from './uploadValidation.ts';
import type { TraversedFile } from './folderUpload.ts';

export type CameraSnapSendResult =
  | { accepted: true }
  | { accepted: false; error: string };

export type CameraSnapDispatchMode = 'direct' | 'stage';

const SAFE_IMAGE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.heic',
  '.heif',
  '.gif',
  '.avif',
]);

const MIME_TO_EXTENSION: Readonly<Record<string, string>> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/gif': '.gif',
  'image/avif': '.avif',
};

const WINDOWS_RESERVED_NAME_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const MAX_LABEL_LENGTH = 64;

function stripAsciiControlChars(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += input[i];
    }
  }
  return out;
}

/**
 * Sanitizes a user-provided camera snap note so that when used as a filename
 * prefix it strictly satisfies both Node and Go upload preflight validation:
 * - No ASCII control characters or NUL bytes
 * - No path separators (/ or \) or unsafe filesystem characters (: * ? " < > |)
 * - No leading dots (hidden files) or trailing dots/spaces
 * - No Windows reserved device base names (CON, PRN, AUX, NUL, COM1-9, LPT1-9)
 * - Bounded length (<= 64 characters)
 */
export function sanitizeCameraSnapLabel(rawNote: string): string {
  if (typeof rawNote !== 'string') return '';

  let cleaned = stripAsciiControlChars(rawNote)
    .replace(/[/\\:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .trim();

  if (!cleaned) return '';

  if (cleaned.length > MAX_LABEL_LENGTH) {
    cleaned = cleaned.slice(0, MAX_LABEL_LENGTH).replace(/[. ]+$/, '').trim();
  }

  if (!cleaned) return '';

  const firstDotIdx = cleaned.indexOf('.');
  const firstSegment = firstDotIdx >= 0 ? cleaned.slice(0, firstDotIdx) : cleaned;
  if (WINDOWS_RESERVED_NAME_RE.test(firstSegment)) {
    cleaned = `Snap_${cleaned}`;
  }

  return cleaned;
}

function resolveSnapExtension(file: Pick<File, 'name' | 'type'>): string {
  const name = typeof file.name === 'string' ? file.name.trim() : '';
  const lastDot = name.lastIndexOf('.');
  if (lastDot > 0 && lastDot < name.length - 1) {
    const ext = name.slice(lastDot).toLowerCase();
    if (SAFE_IMAGE_EXTENSIONS.has(ext)) {
      return ext;
    }
  }

  const mime = typeof file.type === 'string' ? file.type.toLowerCase().split(';')[0].trim() : '';
  if (mime && mime in MIME_TO_EXTENSION) {
    return MIME_TO_EXTENSION[mime];
  }

  return '.jpg';
}

export function buildCameraSnapFilename(
  file: Pick<File, 'name' | 'type'>,
  note: string,
  timestamp: number = Date.now(),
): string {
  const ext = resolveSnapExtension(file);
  const label = sanitizeCameraSnapLabel(note);
  const safeTs = Number.isFinite(timestamp) && timestamp > 0 ? Math.floor(timestamp) : Date.now();
  return label ? `${label}_${safeTs}${ext}` : `CameraSnap_${safeTs}${ext}`;
}

export function createCameraSnapFile(
  file: File,
  note: string,
  timestamp: number = Date.now(),
): File {
  const filename = buildCameraSnapFilename(file, note, timestamp);
  return new File([file], filename, {
    type: file.type || 'image/jpeg',
    lastModified: file.lastModified || timestamp,
  });
}

export function resolveCameraSnapDispatchMode({
  instantSend,
  stagedItemCount,
}: {
  instantSend: boolean;
  stagedItemCount: number;
}): CameraSnapDispatchMode {
  return instantSend && stagedItemCount === 0 ? 'direct' : 'stage';
}

export interface GuardedCameraSnapSubmissionParams {
  files: TraversedFile[];
  isOfficeLocked: boolean;
  isHost: boolean;
  allowUploads?: boolean;
  availableUploadBytes?: number | null;
  currentVaultDir: string;
  selectedTargetIds: string[];
  instantSend: boolean;
  stagedItemCount: number;
  stagedTotalBytes: number;
  encryptEnabled: boolean;
  encryptPassphrase: string;
  webCryptoReady?: boolean;
  t: TranslateFn;
  executeUpload: (
    files: TraversedFile[],
    explicitTargetIds?: string[],
    options?: { silent?: boolean },
  ) => Promise<boolean>;
  stageUpload: (
    files: TraversedFile[],
    isFromInput?: boolean,
    explicitTargetIds?: string[],
    explicitTargetDir?: string,
  ) => void;
}

export async function executeGuardedCameraSnapSubmission({
  files,
  isOfficeLocked,
  isHost,
  allowUploads,
  availableUploadBytes,
  currentVaultDir,
  selectedTargetIds,
  instantSend,
  stagedItemCount,
  stagedTotalBytes,
  encryptEnabled,
  encryptPassphrase,
  webCryptoReady,
  t,
  executeUpload,
  stageUpload,
}: GuardedCameraSnapSubmissionParams): Promise<CameraSnapSendResult> {
  if (!files || files.length === 0) {
    return { accepted: false, error: t('app.uploadsDisabledByHost') };
  }

  const mode = resolveCameraSnapDispatchMode({ instantSend, stagedItemCount });
  const snapBytes = files.reduce((sum, item) => sum + (item.file.size || 0), 0);
  const normalizedVaultDir = normalizeVaultDir(currentVaultDir);

  const precheck = validatePreUpload({
    isOfficeLocked,
    isHost,
    allowUploads,
    lockAction: mode === 'direct' ? 'send' : 'stage',
    totalBytes: mode === 'direct' ? snapBytes : stagedTotalBytes + snapBytes,
    availableUploadBytes,
    checkEncryption: mode === 'direct',
    encryptEnabled,
    encryptPassphrase,
    webCryptoReady,
  });

  if (!precheck.ok) {
    return {
      accepted: false,
      error: formatUploadValidationError(precheck, t),
    };
  }

  if (mode === 'direct') {
    const prefixedFiles = normalizedVaultDir
      ? files.map((item) => ({
          ...item,
          relativePath: prefixUploadRelativePath(item.relativePath, normalizedVaultDir),
        }))
      : files;
    const dispatched = await executeUpload(prefixedFiles, selectedTargetIds, { silent: true });
    if (!dispatched) {
      return {
        accepted: false,
        error: t('app.uploadsDisabledByHost'),
      };
    }
    return { accepted: true };
  }

  stageUpload(files, true, undefined, normalizedVaultDir);
  return { accepted: true };
}
