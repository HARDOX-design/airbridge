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
  // Strict prefix check (with separator) so sibling dirs like "AirBridgeBackup"
  // can never pass, and the vault root itself is never a file target.
  if (!resolved.startsWith(ROOT + path.sep)) {
    clean = path.basename(clean);
    if (!clean || clean === '.' || clean === '..') clean = 'file';
    resolved = path.resolve(ROOT, clean);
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
  } catch (e) {
    req._parsedPaths = null;
  }
  return req._parsedPaths;
}

module.exports = { resolveUploadTarget, isSafeVaultPath, isSafeVaultPathAsync, getCachedUploadPaths };
