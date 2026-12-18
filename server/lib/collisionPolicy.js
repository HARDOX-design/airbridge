const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const VALID_COLLISION_POLICIES = new Set(['auto_suffix', 'overwrite', 'skip']);
const DEFAULT_COLLISION_POLICY = 'auto_suffix';
const MAX_SUFFIX_ATTEMPTS = 1000;

function normalizeCollisionPolicy(value) {
  if (typeof value === 'string') {
    const clean = value.trim().toLowerCase();
    if (VALID_COLLISION_POLICIES.has(clean)) {
      return clean;
    }
  }
  return DEFAULT_COLLISION_POLICY;
}

function isValidCollisionPolicy(value) {
  return typeof value === 'string' && VALID_COLLISION_POLICIES.has(value.trim().toLowerCase());
}

function formatSuffixedFileName(fileName, counter) {
  const safeBaseName = path.basename(String(fileName || 'file'));
  const ext = path.extname(safeBaseName);
  const base = path.basename(safeBaseName, ext);
  return `${base} (${counter})${ext}`;
}

/**
 * Finds an available filename in targetDir under uploadsRoot using numbered suffixes
 * (`report (2).pdf`, `report (3).pdf`, ...). Returns { fileName, fullPath, suffixed }.
 */
function findAvailableSuffixedNameSync(uploadsRoot, targetDir, fileName) {
  const root = path.resolve(uploadsRoot);
  const resolvedDir = path.resolve(targetDir);
  const safeBaseName = path.basename(String(fileName || 'file'));
  const initialPath = path.resolve(resolvedDir, safeBaseName);

  if (!initialPath.startsWith(root + path.sep)) {
    throw Object.assign(new Error('Access denied: Path traversal detected'), { status: 403 });
  }

  if (!fs.existsSync(initialPath)) {
    return { fileName: safeBaseName, fullPath: initialPath, suffixed: false };
  }

  for (let counter = 2; counter <= MAX_SUFFIX_ATTEMPTS + 1; counter++) {
    const candidateName = formatSuffixedFileName(safeBaseName, counter);
    const candidatePath = path.resolve(resolvedDir, candidateName);
    if (!candidatePath.startsWith(root + path.sep)) {
      throw Object.assign(new Error('Access denied: Path traversal detected'), { status: 403 });
    }
    if (!fs.existsSync(candidatePath)) {
      return { fileName: candidateName, fullPath: candidatePath, suffixed: true };
    }
  }

  const ext = path.extname(safeBaseName);
  const base = path.basename(safeBaseName, ext);
  const fallbackName = `${base} (${crypto.randomBytes(4).toString('hex')})${ext}`;
  const fallbackPath = path.resolve(resolvedDir, fallbackName);
  if (!fallbackPath.startsWith(root + path.sep)) {
    throw Object.assign(new Error('Access denied: Path traversal detected'), { status: 403 });
  }
  return { fileName: fallbackName, fullPath: fallbackPath, suffixed: true };
}

/**
 * Atomically places a finalized parallel-upload .part file into its destination
 * according to the active collisionPolicy ('auto_suffix' | 'overwrite' | 'skip').
 */
async function placeParallelFileWithPolicy({
  uploadsRoot,
  partPath,
  targetDir,
  baseName,
  finalDest,
  policy,
}) {
  const root = path.resolve(uploadsRoot);
  const resolvedPart = path.resolve(partPath);
  const resolvedDir = path.resolve(targetDir);
  const safeBaseName = path.basename(String(baseName || 'file'));
  const resolvedFinal = path.resolve(finalDest);
  const effectivePolicy = normalizeCollisionPolicy(policy);

  if (
    !resolvedPart.startsWith(root + path.sep) ||
    !resolvedFinal.startsWith(root + path.sep) ||
    (resolvedDir !== root && !resolvedDir.startsWith(root + path.sep))
  ) {
    throw Object.assign(new Error('Access denied: Path traversal detected'), { httpStatus: 403 });
  }

  if (effectivePolicy === 'overwrite') {
    try {
      await fs.promises.rename(resolvedPart, resolvedFinal);
    } catch (renameErr) {
      if (renameErr && (renameErr.code === 'EPERM' || renameErr.code === 'EEXIST')) {
        await fs.promises.unlink(resolvedFinal).catch(() => {});
        await fs.promises.rename(resolvedPart, resolvedFinal);
      } else {
        throw renameErr;
      }
    }
    return { finalDest: resolvedFinal, skipped: false, suffixed: false };
  }

  if (effectivePolicy === 'skip') {
    try {
      await fs.promises.link(resolvedPart, resolvedFinal);
      await fs.promises.unlink(resolvedPart).catch(() => {});
      return { finalDest: resolvedFinal, skipped: false, suffixed: false };
    } catch (linkErr) {
      if (linkErr && linkErr.code === 'EEXIST') {
        await fs.promises.unlink(resolvedPart).catch(() => {});
        return { finalDest: resolvedFinal, skipped: true, suffixed: false };
      }
      if (linkErr && (linkErr.code === 'EXDEV' || linkErr.code === 'EPERM' || linkErr.code === 'ENOTSUP')) {
        try {
          await fs.promises.lstat(resolvedFinal);
          await fs.promises.unlink(resolvedPart).catch(() => {});
          return { finalDest: resolvedFinal, skipped: true, suffixed: false };
        } catch (statErr) {
          if (statErr && statErr.code === 'ENOENT') {
            await fs.promises.rename(resolvedPart, resolvedFinal);
            return { finalDest: resolvedFinal, skipped: false, suffixed: false };
          }
          throw statErr;
        }
      }
      throw linkErr;
    }
  }

  // Default: 'auto_suffix'
  try {
    await fs.promises.link(resolvedPart, resolvedFinal);
    await fs.promises.unlink(resolvedPart).catch(() => {});
    return { finalDest: resolvedFinal, skipped: false, suffixed: false };
  } catch (initialErr) {
    if (!initialErr || initialErr.code !== 'EEXIST') {
      if (initialErr && (initialErr.code === 'EXDEV' || initialErr.code === 'EPERM' || initialErr.code === 'ENOTSUP')) {
        const available = findAvailableSuffixedNameSync(root, resolvedDir, safeBaseName);
        await fs.promises.rename(resolvedPart, available.fullPath);
        return { finalDest: available.fullPath, skipped: false, suffixed: available.suffixed };
      }
      throw initialErr;
    }
  }

  for (let counter = 2; counter <= MAX_SUFFIX_ATTEMPTS + 1; counter++) {
    const candidateName = formatSuffixedFileName(safeBaseName, counter);
    const candidatePath = path.resolve(resolvedDir, candidateName);
    if (!candidatePath.startsWith(root + path.sep)) {
      throw Object.assign(new Error('Access denied: Path traversal detected'), { httpStatus: 403 });
    }
    try {
      await fs.promises.link(resolvedPart, candidatePath);
      await fs.promises.unlink(resolvedPart).catch(() => {});
      return { finalDest: candidatePath, skipped: false, suffixed: true };
    } catch (candidateErr) {
      if (candidateErr && candidateErr.code === 'EEXIST') {
        continue;
      }
      throw candidateErr;
    }
  }

  const ext = path.extname(safeBaseName);
  const base = path.basename(safeBaseName, ext);
  const fallbackPath = path.resolve(resolvedDir, `${base} (${crypto.randomBytes(4).toString('hex')})${ext}`);
  if (!fallbackPath.startsWith(root + path.sep)) {
    throw Object.assign(new Error('Access denied: Path traversal detected'), { httpStatus: 403 });
  }
  await fs.promises.rename(resolvedPart, fallbackPath);
  return { finalDest: fallbackPath, skipped: false, suffixed: true };
}

async function pathExistsAsync(targetPath) {
  try {
    await fs.promises.access(targetPath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

/**
 * Async equivalent of findAvailableSuffixedNameSync using non-blocking fs.promises.access.
 * Returns { fileName, fullPath, suffixed }.
 */
async function findAvailableSuffixedNameAsync(uploadsRoot, targetDir, fileName) {
  const root = path.resolve(uploadsRoot);
  const resolvedDir = path.resolve(targetDir);
  const safeBaseName = path.basename(String(fileName || 'file'));
  const initialPath = path.resolve(resolvedDir, safeBaseName);

  if (!initialPath.startsWith(root + path.sep)) {
    throw Object.assign(new Error('Access denied: Path traversal detected'), { status: 403 });
  }

  if (!(await pathExistsAsync(initialPath))) {
    return { fileName: safeBaseName, fullPath: initialPath, suffixed: false };
  }

  for (let counter = 2; counter <= MAX_SUFFIX_ATTEMPTS + 1; counter++) {
    const candidateName = formatSuffixedFileName(safeBaseName, counter);
    const candidatePath = path.resolve(resolvedDir, candidateName);
    if (!candidatePath.startsWith(root + path.sep)) {
      throw Object.assign(new Error('Access denied: Path traversal detected'), { status: 403 });
    }
    if (!(await pathExistsAsync(candidatePath))) {
      return { fileName: candidateName, fullPath: candidatePath, suffixed: true };
    }
  }

  const ext = path.extname(safeBaseName);
  const base = path.basename(safeBaseName, ext);
  const fallbackName = `${base} (${crypto.randomBytes(4).toString('hex')})${ext}`;
  const fallbackPath = path.resolve(resolvedDir, fallbackName);
  if (!fallbackPath.startsWith(root + path.sep)) {
    throw Object.assign(new Error('Access denied: Path traversal detected'), { status: 403 });
  }
  return { fileName: fallbackName, fullPath: fallbackPath, suffixed: true };
}

module.exports = {
  VALID_COLLISION_POLICIES,
  DEFAULT_COLLISION_POLICY,
  normalizeCollisionPolicy,
  isValidCollisionPolicy,
  formatSuffixedFileName,
  findAvailableSuffixedNameSync,
  findAvailableSuffixedNameAsync,
  placeParallelFileWithPolicy,
};
