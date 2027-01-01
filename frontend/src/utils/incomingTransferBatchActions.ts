export type BatchRenameMode = 'counter' | 'random';

export interface BatchRenameFileEntry {
  relativePath: string;
}

export interface CounterBatchRenameOptions {
  prefix?: string;
  zeroPad?: boolean;
  sortAlphabetically?: boolean;
}

export interface RandomBatchRenameOptions {
  generateId?: () => string;
}

export interface PrefixValidationResult {
  valid: boolean;
  reason?: 'invalidChars' | 'leadingDot' | 'tooLong';
}

const MAX_PREFIX_LENGTH = 120;
// Disallow path separators, null bytes, ASCII control chars, and Windows-unsafe filename chars.
// eslint-disable-next-line no-control-regex
const INVALID_PREFIX_CHAR_RE = /[/\\\0\x00-\x1f\x7f<>:"|?*]/;
// eslint-disable-next-line no-control-regex
const INVALID_PREFIX_CHAR_GLOBAL_RE = /[/\\\0\x00-\x1f\x7f<>:"|?*]+/g;
// eslint-disable-next-line no-control-regex
const INVALID_EXT_CHAR_RE = /[\s/\\\0\x00-\x1f\x7f<>:"|?*]/;

export function validateCounterPrefix(rawPrefix: string): PrefixValidationResult {
  if (rawPrefix.length > MAX_PREFIX_LENGTH) {
    return { valid: false, reason: 'tooLong' };
  }
  if (INVALID_PREFIX_CHAR_RE.test(rawPrefix)) {
    return { valid: false, reason: 'invalidChars' };
  }
  if (rawPrefix.trimStart().startsWith('.')) {
    return { valid: false, reason: 'leadingDot' };
  }
  return { valid: true };
}

export function sanitizeCounterPrefix(rawPrefix: string): string {
  const withoutInvalid = rawPrefix.replace(INVALID_PREFIX_CHAR_GLOBAL_RE, '');
  const withoutLeadingDots = withoutInvalid.replace(/^\s*\.+/, '').trimStart();
  return withoutLeadingDots.slice(0, MAX_PREFIX_LENGTH);
}

export function splitRelativePath(relativePath: string): {
  dir: string;
  baseName: string;
  ext: string;
} {
  const slashIdx = relativePath.lastIndexOf('/');
  const dir = slashIdx >= 0 ? relativePath.slice(0, slashIdx) : '';
  const baseName = slashIdx >= 0 ? relativePath.slice(slashIdx + 1) : relativePath;

  const dotIdx = baseName.lastIndexOf('.');
  let ext = '';
  if (dotIdx > 0 && dotIdx < baseName.length - 1) {
    const candidateExt = baseName.slice(dotIdx).replace(/[. ]+$/, '');
    if (candidateExt.length > 1 && !INVALID_EXT_CHAR_RE.test(candidateExt)) {
      ext = candidateExt;
    }
  }

  return { dir, baseName, ext };
}

function compareRelativePaths(a: BatchRenameFileEntry, b: BatchRenameFileEntry): number {
  const cmp = a.relativePath.localeCompare(b.relativePath, undefined, {
    sensitivity: 'base',
  });
  if (cmp !== 0) return cmp;
  if (a.relativePath < b.relativePath) return -1;
  if (a.relativePath > b.relativePath) return 1;
  return 0;
}

export function buildCounterRenames(
  files: readonly BatchRenameFileEntry[],
  options: CounterBatchRenameOptions = {}
): Record<string, string> {
  if (files.length === 0) return {};

  const prefix = sanitizeCounterPrefix(options.prefix ?? '');
  const zeroPad = options.zeroPad ?? false;
  const sortAlphabetically = options.sortAlphabetically ?? false;

  const ordered = sortAlphabetically ? [...files].sort(compareRelativePaths) : files;
  const padWidth = zeroPad ? Math.max(2, String(ordered.length).length) : 1;

  const renames: Record<string, string> = {};
  for (let i = 0; i < ordered.length; i += 1) {
    const file = ordered[i];
    const { dir, ext } = splitRelativePath(file.relativePath);
    const counter = zeroPad ? String(i + 1).padStart(padWidth, '0') : String(i + 1);
    const nextBaseName = `${prefix}${counter}${ext}`;
    const nextRelPath = dir ? `${dir}/${nextBaseName}` : nextBaseName;
    if (nextRelPath !== file.relativePath) {
      renames[file.relativePath] = nextRelPath;
    }
  }

  return renames;
}

function fallbackRandomStem(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  const partA = Math.random().toString(36).slice(2, 10).padEnd(8, '0');
  const partB = Math.random().toString(36).slice(2, 10).padEnd(8, '0');
  const timePart = Date.now().toString(36);
  return `${timePart}-${partA}-${partB}`;
}

export function generateRandomStem(generateId?: () => string): string {
  let raw = '';
  if (typeof generateId === 'function') {
    raw = String(generateId() ?? '');
  } else if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    raw = globalThis.crypto.randomUUID();
  } else {
    raw = fallbackRandomStem();
  }

  const cleaned = raw
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .replace(/^[-_]+/, '');

  return cleaned || fallbackRandomStem();
}

export function buildRandomRenames(
  files: readonly BatchRenameFileEntry[],
  options: RandomBatchRenameOptions = {}
): Record<string, string> {
  if (files.length === 0) return {};

  const usedPaths = new Set<string>();
  const renames: Record<string, string> = {};

  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const { dir, ext } = splitRelativePath(file.relativePath);

    let nextRelPath = '';
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const baseStem = generateRandomStem(options.generateId);
      const stem = attempt === 0 ? baseStem : `${baseStem}-${attempt}`;
      const candidateBase = `${stem}${ext}`;
      const candidatePath = dir ? `${dir}/${candidateBase}` : candidateBase;
      if (!usedPaths.has(candidatePath) && candidatePath !== file.relativePath) {
        nextRelPath = candidatePath;
        break;
      }
    }

    if (!nextRelPath) {
      let suffix = i + 1;
      while (true) {
        const candidateBase = `${fallbackRandomStem()}-${suffix}${ext}`;
        const candidatePath = dir ? `${dir}/${candidateBase}` : candidateBase;
        if (!usedPaths.has(candidatePath) && candidatePath !== file.relativePath) {
          nextRelPath = candidatePath;
          break;
        }
        suffix += 1;
      }
    }

    usedPaths.add(nextRelPath);
    renames[file.relativePath] = nextRelPath;
  }

  return renames;
}
