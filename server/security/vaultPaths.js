const path = require('path');
const fs = require('fs');

// Reject symbolic links at every existing component beneath the configured root.
// Missing components are allowed for uploads that create new directories/files.
function isSafeVaultPath(root, target) {
  const base = path.resolve(root);
  const resolved = path.resolve(target);
  const relative = path.relative(base, resolved);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return false;
  let current = base;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return false;
    } catch (err) {
      if (err.code === 'ENOENT') return true;
      return false;
    }
  }
  return true;
}

async function isSafeVaultPathAsync(root, target) {
  const base = path.resolve(root);
  const resolved = path.resolve(target);
  const relative = path.relative(base, resolved);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return false;
  let current = base;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      if ((await fs.promises.lstat(current)).isSymbolicLink()) return false;
    } catch (err) {
      if (err.code === 'ENOENT') return true;
      return false;
    }
  }
  return true;
}

const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function sanitizeUploadSegments(relPath) {
  return relPath
    .split('/')
    .filter(Boolean)
    .map((seg) => {
      if (seg === '.' || seg === '..') return seg;
      let cleanSeg = seg.replace(/[\u0000-\u001f\u007f]/g, '_').trim().replace(/[. ]+$/, '');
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
    .replace(/^(\.\.[\/\\])+/, '')
    .replace(/^\/+/, '');
  if (!clean || clean === '.') clean = 'file';

  let resolved = path.resolve(ROOT, clean);
  // Strict prefix check (with separator) so sibling dirs can never pass and vault root is never overwritten
  if (!resolved.startsWith(ROOT + path.sep)) {
    clean = path.basename(clean);
    if (!clean || clean === '.' || clean === '..') clean = 'file';
    resolved = path.resolve(ROOT, clean);
  }

  const sanitized = sanitizeUploadSegments(path.relative(ROOT, resolved).replace(/\\/g, '/')) || 'file';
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
    const parsed = typeof rawPaths === 'string' ? JSON.parse(rawPaths) : rawPaths;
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

module.exports = {
  resolveUploadTarget,
  isSafeVaultPath,
  isSafeVaultPathAsync,
  getCachedUploadPaths,
  hasHiddenPathSegment,
};
