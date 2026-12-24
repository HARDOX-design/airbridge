export const SHARED_SNIPPETS_FOLDER = 'Shared_Snippets';

const MAX_SNIPPET_FILENAME_LENGTH = 120;
const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Generates a default snippet filename in local time: snippet-YYYYMMDD-HHmmss.txt
 */
export function formatDefaultSnippetFilename(date: Date = new Date()): string {
  const yyyy = date.getFullYear();
  const mm = pad2(date.getMonth() + 1);
  const dd = pad2(date.getDate());
  const hh = pad2(date.getHours());
  const min = pad2(date.getMinutes());
  const sec = pad2(date.getSeconds());
  return `snippet-${yyyy}${mm}${dd}-${hh}${min}${sec}.txt`;
}

export type SnippetFilenameValidation =
  | { ok: true; filename: string; relPath: string }
  | {
      ok: false;
      code:
        | 'empty'
        | 'hidden'
        | 'path_separator'
        | 'invalid_chars'
        | 'reserved'
        | 'too_long';
      error: string;
    };

/**
 * Validates and normalizes a custom text-snippet filename according to AirBridge
 * Vault path sanitization rules (rejecting hidden dot-prefixed names, path
 * traversal/separators, control characters, and reserved names) and ensures a
 * `.txt` extension under `Shared_Snippets/`.
 */
export function validateSnippetFilename(rawInput: string): SnippetFilenameValidation {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return {
      ok: false,
      code: 'empty',
      error: 'Please enter a filename.',
    };
  }

  if (
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..')
  ) {
    return {
      ok: false,
      code: 'path_separator',
      error: 'Filename cannot contain path separators or traversal characters.',
    };
  }

  if (trimmed.startsWith('.')) {
    return {
      ok: false,
      code: 'hidden',
      error: 'Hidden filenames starting with a dot are not allowed.',
    };
  }

  // Reject ASCII control chars, null bytes, and filesystem-unsafe characters
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return {
        ok: false,
        code: 'invalid_chars',
        error: 'Filename contains invalid control characters.',
      };
    }
  }
  if (/[<>:"|?*]/.test(trimmed)) {
    return {
      ok: false,
      code: 'invalid_chars',
      error: 'Filename contains unsupported characters (< > : " | ? *).',
    };
  }

  if (trimmed.endsWith('.') || trimmed.endsWith(' ')) {
    return {
      ok: false,
      code: 'invalid_chars',
      error: 'Filename cannot end with a dot or space.',
    };
  }

  const withExt = /\.txt$/i.test(trimmed) ? trimmed : `${trimmed}.txt`;

  if (withExt.length > MAX_SNIPPET_FILENAME_LENGTH) {
    return {
      ok: false,
      code: 'too_long',
      error: `Filename must be ${MAX_SNIPPET_FILENAME_LENGTH} characters or fewer.`,
    };
  }

  if (RESERVED_WINDOWS_NAMES.test(withExt)) {
    return {
      ok: false,
      code: 'reserved',
      error: 'Filename uses a reserved system name.',
    };
  }

  return {
    ok: true,
    filename: withExt,
    relPath: `${SHARED_SNIPPETS_FOLDER}/${withExt}`,
  };
}

export interface UploadSnippetFileEntry {
  name?: string;
  relativePath?: string;
  size?: number;
}

export interface UploadSnippetSkippedEntry {
  name?: string;
  relativePath?: string;
}

export interface UploadSnippetResponse {
  success?: boolean;
  error?: string;
  files?: UploadSnippetFileEntry[];
  skippedFiles?: UploadSnippetSkippedEntry[];
}

export type ParsedSnippetUploadResult =
  | {
      status: 'uploaded';
      relPath: string;
      name: string;
      size: number;
    }
  | {
      status: 'skipped';
      name: string;
      relPath: string;
    }
  | {
      status: 'empty';
    };

/**
 * Classifies a `/api/upload` response payload for a single text snippet upload
 * into `'uploaded'`, `'skipped'` (collision under `skip` policy), or `'empty'`.
 */
export function parseSnippetUploadResponse(
  data: UploadSnippetResponse | null | undefined,
  fallback: { filename: string; relPath: string; byteLength: number }
): ParsedSnippetUploadResult {
  const uploaded = Array.isArray(data?.files) && data.files.length > 0 ? data.files[0] : null;
  if (uploaded && typeof uploaded === 'object') {
    return {
      status: 'uploaded',
      relPath: uploaded.relativePath || fallback.relPath,
      name: uploaded.name || fallback.filename,
      size: typeof uploaded.size === 'number' ? uploaded.size : fallback.byteLength,
    };
  }

  const skipped =
    Array.isArray(data?.skippedFiles) && data.skippedFiles.length > 0
      ? data.skippedFiles[0]
      : null;
  if (skipped && typeof skipped === 'object') {
    return {
      status: 'skipped',
      name: skipped.name || fallback.filename,
      relPath: skipped.relativePath || fallback.relPath,
    };
  }

  return { status: 'empty' };
}
