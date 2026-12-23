const path = require('path');
const fs = require('fs');

// Reject symbolic links at every existing component beneath the configured root.
// Missing components are allowed for uploads that create new directories/files.
function isSafeVaultPath(root, target, fsImpl = fs) {
  const base = path.resolve(root);
  const resolved = path.resolve(target);
  const relative = path.relative(base, resolved);
  if (
    relative === '..' ||
    relative.startsWith('..' + path.sep) ||
    path.isAbsolute(relative)
  )
    return false;
  let current = base;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      if (fsImpl.lstatSync(current).isSymbolicLink()) return false;
    } catch (err) {
      if (err.code === 'ENOENT') return true;
      return false;
    }
  }
  return true;
}

async function isSafeVaultPathAsync(root, target, fsImplOrOptions = fs) {
  let fsImpl = fs;
  let verifiedDirs = null;
  if (fsImplOrOptions instanceof Set) {
    verifiedDirs = fsImplOrOptions;
  } else if (fsImplOrOptions && typeof fsImplOrOptions === 'object') {
    if (
      fsImplOrOptions.promises &&
      typeof fsImplOrOptions.promises.lstat === 'function'
    ) {
      fsImpl = fsImplOrOptions;
    } else {
      if (fsImplOrOptions.fsImpl) {
        fsImpl = fsImplOrOptions.fsImpl;
      }
      if (fsImplOrOptions.verifiedDirs instanceof Set) {
        verifiedDirs = fsImplOrOptions.verifiedDirs;
      }
    }
  }
  const base = path.resolve(root);
  const resolved = path.resolve(target);
  const relative = path.relative(base, resolved);
  if (
    relative === '..' ||
    relative.startsWith('..' + path.sep) ||
    path.isAbsolute(relative)
  )
    return false;
  const segments = relative ? relative.split(path.sep).filter(Boolean) : [];
  let current = base;
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]);
    const isLast = i === segments.length - 1;
    if (verifiedDirs && verifiedDirs.has(current)) {
      continue;
    }
    try {
      const st =
        verifiedDirs && !isLast
          ? await lstatAncestorDeduped(current, fsImpl, verifiedDirs)
          : await fsImpl.promises.lstat(current);
      if (st.isSymbolicLink()) return false;
      if (verifiedDirs) {
        const isDir =
          typeof st.isDirectory === 'function' ? st.isDirectory() : !isLast;
        if (isDir) {
          verifiedDirs.add(current);
        }
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') return true;
      return false;
    }
  }
  return true;
}

function realpathNativeSync(targetPath, fsImpl = fs) {
  if (fsImpl.realpathSync && typeof fsImpl.realpathSync.native === 'function') {
    return fsImpl.realpathSync.native(targetPath);
  }
  return fsImpl.realpathSync(targetPath);
}

function realpathNativeAsync(targetPath, fsImpl = fs) {
  if (
    fsImpl.promises &&
    fsImpl.promises.realpath &&
    typeof fsImpl.promises.realpath.native === 'function'
  ) {
    return fsImpl.promises.realpath.native(targetPath);
  }
  if (fsImpl.realpath && typeof fsImpl.realpath.native === 'function') {
    return new Promise((resolve, reject) => {
      fsImpl.realpath.native(targetPath, (err, resolvedPath) => {
        if (err) reject(err);
        else resolve(resolvedPath);
      });
    });
  }
  return fsImpl.promises.realpath(targetPath);
}

function isRelativeOutsideBase(relPath) {
  return (
    relPath === '..' ||
    relPath.startsWith('..' + path.sep) ||
    path.isAbsolute(relPath)
  );
}

function isMissingPathError(err) {
  return Boolean(err && (err.code === 'ENOENT' || err.code === 'ENOTDIR'));
}

async function resolveVaultRealRootAsync(rootDir, fsImpl = fs) {
  try {
    return await realpathNativeAsync(rootDir, fsImpl);
  } catch (err) {
    if (isMissingPathError(err)) {
      return null;
    }
    throw err;
  }
}

/**
 * Resolves a vault path to its canonical on-disk casing using fs.realpathSync.native
 * after verifying vault containment and rejecting symbolic links via isSafeVaultPath.
 * Handles ENOENT cleanly by canonicalizing the deepest existing ancestor inside root
 * and returning exists: false.
 */
function canonicalizeVaultPath(root, target, options = {}) {
  const fsImpl = (options && options.fsImpl) || fs;
  const base = path.resolve(root);
  const resolved = path.resolve(target);
  const initialRel = path.relative(base, resolved);
  if (isRelativeOutsideBase(initialRel)) {
    return { ok: false, symlinkBlocked: false, reason: 'outside_vault' };
  }

  if (!isSafeVaultPath(base, resolved, fsImpl)) {
    return { ok: false, symlinkBlocked: true, reason: 'symlink' };
  }

  let realRoot;
  try {
    realRoot = realpathNativeSync(base, fsImpl);
  } catch (err) {
    if (isMissingPathError(err)) {
      const fallbackRel = initialRel.replace(/\\/g, '/');
      return {
        ok: true,
        exists: false,
        realRoot: base,
        realPath: resolved,
        canonicalFullPath: resolved,
        relFromUploads: fallbackRel,
      };
    }
    return { ok: false, symlinkBlocked: false, reason: 'error', error: err };
  }

  if (!initialRel) {
    return {
      ok: true,
      exists: true,
      realRoot,
      realPath: realRoot,
      canonicalFullPath: base,
      relFromUploads: '',
    };
  }

  try {
    const realTarget = realpathNativeSync(resolved, fsImpl);
    const canonicalRelNative = path.relative(realRoot, realTarget);
    if (isRelativeOutsideBase(canonicalRelNative)) {
      return {
        ok: false,
        symlinkBlocked: true,
        reason: 'escape_after_realpath',
      };
    }
    const relFromUploads = canonicalRelNative.replace(/\\/g, '/');
    return {
      ok: true,
      exists: true,
      realRoot,
      realPath: realTarget,
      canonicalFullPath: relFromUploads
        ? path.resolve(base, relFromUploads)
        : base,
      relFromUploads,
    };
  } catch (err) {
    if (!isMissingPathError(err)) {
      return { ok: false, symlinkBlocked: false, reason: 'error', error: err };
    }
  }

  // Target does not exist yet: canonicalize the deepest existing ancestor within root
  // and rejoin the missing suffix so new uploads inherit canonical parent directory casing.
  const segments = initialRel.split(path.sep).filter(Boolean);
  for (let i = segments.length - 1; i >= 1; i--) {
    const ancestorPath = path.join(base, ...segments.slice(0, i));
    try {
      const realAncestor = realpathNativeSync(ancestorPath, fsImpl);
      const ancestorRelNative = path.relative(realRoot, realAncestor);
      if (isRelativeOutsideBase(ancestorRelNative)) {
        return {
          ok: false,
          symlinkBlocked: true,
          reason: 'escape_after_realpath',
        };
      }
      const missingSuffix = segments.slice(i);
      const realPath = path.join(realAncestor, ...missingSuffix);
      const canonicalRelNative = path.relative(realRoot, realPath);
      if (isRelativeOutsideBase(canonicalRelNative)) {
        return {
          ok: false,
          symlinkBlocked: true,
          reason: 'escape_after_realpath',
        };
      }
      const relFromUploads = canonicalRelNative.replace(/\\/g, '/');
      return {
        ok: true,
        exists: false,
        realRoot,
        realPath,
        canonicalFullPath: relFromUploads
          ? path.resolve(base, relFromUploads)
          : base,
        relFromUploads,
      };
    } catch (ancestorErr) {
      if (!isMissingPathError(ancestorErr)) {
        return {
          ok: false,
          symlinkBlocked: false,
          reason: 'error',
          error: ancestorErr,
        };
      }
    }
  }

  const relFromUploads = initialRel.replace(/\\/g, '/');
  return {
    ok: true,
    exists: false,
    realRoot,
    realPath: path.join(realRoot, ...segments),
    canonicalFullPath: path.resolve(base, relFromUploads),
    relFromUploads,
  };
}

const inFlightDirLstats = new WeakMap();

function lstatAncestorDeduped(dirPath, fsImpl, verifiedDirs) {
  let inFlight = inFlightDirLstats.get(verifiedDirs);
  if (!inFlight) {
    inFlight = new Map();
    inFlightDirLstats.set(verifiedDirs, inFlight);
  }
  let pending = inFlight.get(dirPath);
  if (!pending) {
    pending = fsImpl.promises.lstat(dirPath).finally(() => {
      inFlight.delete(dirPath);
    });
    inFlight.set(dirPath, pending);
  }
  return pending;
}

/**
 * Async equivalent of canonicalizeVaultPath using fs.realpath.native after
 * verifying vault containment and rejecting symbolic links in a single pass.
 * Accepts optional:
 * - fsImpl: custom fs implementation for testing
 * - realRoot: pre-resolved canonical root path (skips realpathNativeAsync(base))
 * - verifiedDirs: request-scoped Set of already-verified non-symlink directory paths
 * - includeStat: when true, includes the target's lstat result (or null if missing)
 */
async function canonicalizeVaultPathAsync(root, target, options = {}) {
  const fsImpl = (options && options.fsImpl) || fs;
  const verifiedDirs =
    options && options.verifiedDirs instanceof Set
      ? options.verifiedDirs
      : null;
  const includeStat = Boolean(options && options.includeStat);
  const base = path.resolve(root);
  const resolved = path.resolve(target);
  const initialRel = path.relative(base, resolved);
  if (isRelativeOutsideBase(initialRel)) {
    return { ok: false, symlinkBlocked: false, reason: 'outside_vault' };
  }

  const segments = initialRel ? initialRel.split(path.sep).filter(Boolean) : [];
  let current = base;
  let targetStat = null;
  let targetMissing = false;
  let deepestExistingIndex = 0;

  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]);
    const isLast = i === segments.length - 1;
    if (
      verifiedDirs &&
      verifiedDirs.has(current) &&
      (!isLast || !includeStat)
    ) {
      deepestExistingIndex = i + 1;
      continue;
    }
    try {
      const st =
        verifiedDirs && !isLast
          ? await lstatAncestorDeduped(current, fsImpl, verifiedDirs)
          : await fsImpl.promises.lstat(current);
      if (st.isSymbolicLink()) {
        return { ok: false, symlinkBlocked: true, reason: 'symlink' };
      }
      if (isLast) {
        targetStat = st;
      }
      if (verifiedDirs) {
        const isDir =
          typeof st.isDirectory === 'function' ? st.isDirectory() : !isLast;
        if (isDir) {
          verifiedDirs.add(current);
        }
      }
      deepestExistingIndex = i + 1;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        targetMissing = true;
        break;
      }
      return { ok: false, symlinkBlocked: true, reason: 'symlink' };
    }
  }

  let realRoot =
    typeof (options && options.realRoot) === 'string' && options.realRoot
      ? options.realRoot
      : null;
  if (!realRoot) {
    try {
      realRoot = await realpathNativeAsync(base, fsImpl);
    } catch (err) {
      if (isMissingPathError(err)) {
        const fallbackRel = initialRel.replace(/\\/g, '/');
        const res = {
          ok: true,
          exists: false,
          realRoot: base,
          realPath: resolved,
          canonicalFullPath: resolved,
          relFromUploads: fallbackRel,
        };
        if (includeStat) res.stat = null;
        return res;
      }
      return { ok: false, symlinkBlocked: false, reason: 'error', error: err };
    }
  }

  if (!initialRel) {
    let rootStat = null;
    if (includeStat) {
      try {
        rootStat = await fsImpl.promises.lstat(base);
      } catch (err) {
        if (!isMissingPathError(err)) {
          return {
            ok: false,
            symlinkBlocked: false,
            reason: 'error',
            error: err,
          };
        }
      }
    }
    const res = {
      ok: true,
      exists: true,
      realRoot,
      realPath: realRoot,
      canonicalFullPath: base,
      relFromUploads: '',
    };
    if (includeStat) res.stat = rootStat;
    return res;
  }

  if (!targetMissing) {
    try {
      const realTarget = await realpathNativeAsync(resolved, fsImpl);
      const canonicalRelNative = path.relative(realRoot, realTarget);
      if (isRelativeOutsideBase(canonicalRelNative)) {
        return {
          ok: false,
          symlinkBlocked: true,
          reason: 'escape_after_realpath',
        };
      }
      const relFromUploads = canonicalRelNative.replace(/\\/g, '/');
      const res = {
        ok: true,
        exists: true,
        realRoot,
        realPath: realTarget,
        canonicalFullPath: relFromUploads
          ? path.resolve(base, relFromUploads)
          : base,
        relFromUploads,
      };
      if (includeStat) res.stat = targetStat;
      return res;
    } catch (err) {
      if (!isMissingPathError(err)) {
        return {
          ok: false,
          symlinkBlocked: false,
          reason: 'error',
          error: err,
        };
      }
    }
  }

  const startAncestorIdx = Math.min(deepestExistingIndex, segments.length - 1);
  for (let i = startAncestorIdx; i >= 1; i--) {
    const ancestorPath = path.join(base, ...segments.slice(0, i));
    try {
      const realAncestor = await realpathNativeAsync(ancestorPath, fsImpl);
      const ancestorRelNative = path.relative(realRoot, realAncestor);
      if (isRelativeOutsideBase(ancestorRelNative)) {
        return {
          ok: false,
          symlinkBlocked: true,
          reason: 'escape_after_realpath',
        };
      }
      const missingSuffix = segments.slice(i);
      const realPath = path.join(realAncestor, ...missingSuffix);
      const canonicalRelNative = path.relative(realRoot, realPath);
      if (isRelativeOutsideBase(canonicalRelNative)) {
        return {
          ok: false,
          symlinkBlocked: true,
          reason: 'escape_after_realpath',
        };
      }
      const relFromUploads = canonicalRelNative.replace(/\\/g, '/');
      const res = {
        ok: true,
        exists: false,
        realRoot,
        realPath,
        canonicalFullPath: relFromUploads
          ? path.resolve(base, relFromUploads)
          : base,
        relFromUploads,
      };
      if (includeStat) res.stat = null;
      return res;
    } catch (ancestorErr) {
      if (!isMissingPathError(ancestorErr)) {
        return {
          ok: false,
          symlinkBlocked: false,
          reason: 'error',
          error: ancestorErr,
        };
      }
    }
  }

  const relFromUploads = initialRel.replace(/\\/g, '/');
  const res = {
    ok: true,
    exists: false,
    realRoot,
    realPath: path.join(realRoot, ...segments),
    canonicalFullPath: path.resolve(base, relFromUploads),
    relFromUploads,
  };
  if (includeStat) res.stat = null;
  return res;
}

const WINDOWS_RESERVED_NAME_RE =
  /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function hasAsciiControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function replaceAsciiControlChars(value, replacement) {
  let result = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    result += code <= 0x1f || code === 0x7f ? replacement : value[i];
  }
  return result;
}

/**
 * Validates a single filename or path segment for cross-platform safety.
 *
 * @param {unknown} rawName
 * @param {object} [options]
 * @param {boolean} [options.trim=false]
 * @param {boolean} [options.rejectPathSeparators=true]
 * @returns {{ ok: true, name: string } | { ok: false, error: string }}
 */
function validateFilenameSegment(rawName, options = {}) {
  const { trim = false, rejectPathSeparators = true } = options || {};
  if (typeof rawName !== 'string') {
    return { ok: false, error: 'Name is required' };
  }
  const value = trim ? rawName.trim() : rawName;
  if (!value || !value.trim()) {
    return { ok: false, error: 'Name cannot be empty' };
  }
  if (value.length > 255) {
    return { ok: false, error: 'Name is too long' };
  }
  if (
    rejectPathSeparators &&
    (value.includes('/') || value.includes('\\') || value.includes('\0'))
  ) {
    return { ok: false, error: 'Name cannot contain path separators' };
  }
  if (hasAsciiControlChar(value)) {
    return { ok: false, error: 'Name contains invalid control characters' };
  }
  if (
    value === '.' ||
    value === '..' ||
    value.startsWith('.') ||
    value.trimStart().startsWith('.')
  ) {
    return { ok: false, error: 'Hidden dot-prefixed names are not allowed' };
  }
  if (value.endsWith('.') || value.endsWith(' ')) {
    return { ok: false, error: 'Name cannot end with a dot or space' };
  }
  if (WINDOWS_RESERVED_NAME_RE.test(value)) {
    return { ok: false, error: 'Name is reserved by the operating system' };
  }
  return { ok: true, name: value };
}

function sanitizeUploadSegments(relPath) {
  return relPath
    .split('/')
    .filter(Boolean)
    .map((seg) => {
      if (seg === '.' || seg === '..') return seg;
      let cleanSeg = replaceAsciiControlChars(seg, '_')
        .trim()
        .replace(/[. ]+$/, '');
      if (!cleanSeg || cleanSeg === '.' || cleanSeg === '..') return 'file';
      // Prevent peers from planting hidden config/hook dotfiles (.env, .htaccess, .git, .ssh)
      if (cleanSeg.startsWith('.')) {
        cleanSeg = `_${cleanSeg}`;
      }
      if (WINDOWS_RESERVED_NAME_RE.test(cleanSeg)) {
        cleanSeg = `_${cleanSeg}`;
      }
      return cleanSeg;
    })
    .join('/');
}

/**
 * Resolves a client-supplied relative upload path into a vault-contained target.
 * Strips leading ../ and absolute prefixes; any path that would still resolve
 * outside the vault (mid-path ../, dot-only names) is flattened to the vault root.
 */
function resolveUploadTarget(uploadsDir, rawRel) {
  const ROOT = path.resolve(uploadsDir);
  let clean = String(rawRel === undefined || rawRel === null ? '' : rawRel)
    .replace(/\\/g, '/')
    .replace(/^(\.\.[/\\])+/, '')
    .replace(/^\/+/, '');
  if (!clean || clean === '.') clean = 'file';

  let resolved = path.resolve(ROOT, clean);
  // Strict prefix check (with separator) so sibling dirs can never pass and vault root is never overwritten
  if (!resolved.startsWith(ROOT + path.sep)) {
    clean = path.basename(clean);
    if (!clean || clean === '.' || clean === '..') clean = 'file';
    resolved = path.resolve(ROOT, clean);
  }

  const sanitized =
    sanitizeUploadSegments(path.relative(ROOT, resolved).replace(/\\/g, '/')) ||
    'file';
  resolved = path.resolve(ROOT, sanitized);
  if (!resolved.startsWith(ROOT + path.sep)) {
    clean = 'file';
    resolved = path.resolve(ROOT, clean);
  } else {
    clean = sanitized;
  }

  return {
    cleanRel: clean,
    targetDir: path.dirname(resolved),
    fileName: path.basename(resolved),
    isNested: path.dirname(resolved) !== ROOT,
  };
}

/**
 * Parses and caches req.body.paths once per upload request on req._parsedPaths.
 * Returns the cached array, or null when absent, invalid JSON, or non-array.
 * Leaves req._parsedPaths unset when req.body.paths is absent so late-arriving
 * multipart fields can still be parsed.
 */
function getCachedUploadPaths(req) {
  if (!req) return null;
  if (req._parsedPaths !== undefined) {
    return req._parsedPaths;
  }
  const rawPaths = req.body && req.body.paths;
  if (!rawPaths) {
    return null;
  }
  try {
    const parsed =
      typeof rawPaths === 'string' ? JSON.parse(rawPaths) : rawPaths;
    req._parsedPaths = Array.isArray(parsed) ? parsed : null;
  } catch {
    req._parsedPaths = null;
  }
  return req._parsedPaths;
}

/**
 * Returns true if any normalized path segment starts with a dot (e.g. `.env`,
 * `.git/config`, `sub/.hidden/file.txt`, or Windows backslash equivalents).
 * Callers handling URL inputs must decode percent-encoding before calling.
 */
function hasHiddenPathSegment(relPath) {
  if (typeof relPath !== 'string' || !relPath) return false;
  return relPath
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .some((segment) => segment.trim().startsWith('.'));
}

function stripLeadingAndTrailingSlashes(str) {
  let start = 0;
  let end = str.length;
  while (start < end && str.charCodeAt(start) === 47) start++;
  while (end > start && str.charCodeAt(end - 1) === 47) end--;
  return str.slice(start, end);
}

/**
 * Normalizes and validates a client-supplied upload manifest relative path.
 * Returns a clean POSIX relative path, or '' if the input is empty, contains
 * null bytes, is absolute or Windows drive-prefixed, traverses above root, or
 * includes any hidden dot-prefixed segment.
 */
function normalizeManifestRelativePath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) return '';
  const posixRaw = trimmed.replace(/\\/g, '/');
  if (posixRaw.startsWith('/') || /^[a-zA-Z]:/.test(posixRaw)) return '';
  const normalized = path.posix.normalize(posixRaw);
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.includes('/../')
  ) {
    return '';
  }
  const stripped = stripLeadingAndTrailingSlashes(normalized);
  if (!stripped || hasHiddenPathSegment(stripped)) return '';
  return stripped;
}

module.exports = {
  resolveUploadTarget,
  isSafeVaultPath,
  isSafeVaultPathAsync,
  realpathNativeAsync,
  resolveVaultRealRootAsync,
  canonicalizeVaultPath,
  canonicalizeVaultPathAsync,
  getCachedUploadPaths,
  hasHiddenPathSegment,
  normalizeManifestRelativePath,
  validateFilenameSegment,
};
