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
  return (
    typeof value === 'string' &&
    VALID_COLLISION_POLICIES.has(value.trim().toLowerCase())
  );
}

function formatSuffixedFileName(fileName, counter) {
  const safeBaseName = path.basename(String(fileName || 'file'));
  const ext = path.extname(safeBaseName);
  const base = path.basename(safeBaseName, ext);
  return `${base} (${counter})${ext}`;
}

function createPathTraversalError() {
  return Object.assign(new Error('Access denied: Path traversal detected'), {
    status: 403,
    httpStatus: 403,
  });
}

function createSymlinkBlockedError() {
  return Object.assign(
    new Error('Access denied: symbolic links are not allowed'),
    {
      status: 403,
      httpStatus: 403,
    },
  );
}

/**
 * Creates a directory-snapshot-backed filename allocator scoped to uploadsRoot.
 * Lazily loads and caches fs.promises.readdir(dir, { withFileTypes: true }) per
 * resolved target directory, tracking normalized existingNames, symlinkNames,
 * and reservedNames sets so suffix probing runs in memory with at most one
 * readdir per destination directory.
 */
function createDirectoryNameAllocator({
  uploadsRoot,
  caseInsensitive = false,
} = {}) {
  const root = path.resolve(uploadsRoot);
  const snapshots = new Map();
  const snapshotPromises = new Map();
  const reservedByDir = new Map();

  const normalizeName = (name) =>
    caseInsensitive
      ? String(name).normalize('NFC').toLowerCase()
      : String(name);

  function assertDirWithinRoot(resolvedDir) {
    if (resolvedDir !== root && !resolvedDir.startsWith(root + path.sep)) {
      throw createPathTraversalError();
    }
  }

  function getReservedSet(resolvedDir) {
    let set = reservedByDir.get(resolvedDir);
    if (!set) {
      set = new Set();
      reservedByDir.set(resolvedDir, set);
    }
    return set;
  }

  async function getSnapshot(targetDir) {
    const resolvedDir = path.resolve(targetDir);
    assertDirWithinRoot(resolvedDir);

    const cached = snapshots.get(resolvedDir);
    if (cached) {
      return cached;
    }

    let pending = snapshotPromises.get(resolvedDir);
    if (!pending) {
      pending = (async () => {
        const existingNames = new Set();
        const symlinkNames = new Set();
        try {
          const entries = await fs.promises.readdir(resolvedDir, {
            withFileTypes: true,
          });
          for (const entry of entries) {
            const key = normalizeName(entry.name);
            existingNames.add(key);
            if (entry.isSymbolicLink()) {
              symlinkNames.add(key);
            }
          }
        } catch (err) {
          if (!err || err.code !== 'ENOENT') {
            throw err;
          }
        }
        const snapshot = {
          existingNames,
          symlinkNames,
          reservedNames: getReservedSet(resolvedDir),
        };
        snapshots.set(resolvedDir, snapshot);
        return snapshot;
      })().finally(() => {
        snapshotPromises.delete(resolvedDir);
      });
      snapshotPromises.set(resolvedDir, pending);
    }

    return pending;
  }

  function reserve(targetDir, fileName) {
    const resolvedDir = path.resolve(targetDir);
    assertDirWithinRoot(resolvedDir);
    const safeBaseName = path.basename(String(fileName || 'file'));
    getReservedSet(resolvedDir).add(normalizeName(safeBaseName));
  }

  function isReserved(targetDir, fileName) {
    const resolvedDir = path.resolve(targetDir);
    assertDirWithinRoot(resolvedDir);
    const set = reservedByDir.get(resolvedDir);
    if (!set) return false;
    const safeBaseName = path.basename(String(fileName || 'file'));
    return set.has(normalizeName(safeBaseName));
  }

  function pickCandidateFromSnapshot(
    resolvedDir,
    safeBaseName,
    snapshot,
    rejectSymlinkCandidates,
  ) {
    for (let counter = 2; counter <= MAX_SUFFIX_ATTEMPTS + 1; counter++) {
      const candidateName = formatSuffixedFileName(safeBaseName, counter);
      const candidatePath = path.resolve(resolvedDir, candidateName);
      if (!candidatePath.startsWith(root + path.sep)) {
        throw createPathTraversalError();
      }
      const key = normalizeName(candidateName);
      if (rejectSymlinkCandidates && snapshot.symlinkNames.has(key)) {
        throw createSymlinkBlockedError();
      }
      if (
        !snapshot.existingNames.has(key) &&
        !snapshot.reservedNames.has(key)
      ) {
        snapshot.reservedNames.add(key);
        return {
          fileName: candidateName,
          fullPath: candidatePath,
          suffixed: true,
        };
      }
    }

    const ext = path.extname(safeBaseName);
    const base = path.basename(safeBaseName, ext);
    let fallbackName = `${base} (${crypto.randomBytes(4).toString('hex')})${ext}`;
    let fallbackKey = normalizeName(fallbackName);
    while (
      snapshot.existingNames.has(fallbackKey) ||
      snapshot.reservedNames.has(fallbackKey)
    ) {
      fallbackName = `${base} (${crypto.randomBytes(4).toString('hex')})${ext}`;
      fallbackKey = normalizeName(fallbackName);
    }
    const fallbackPath = path.resolve(resolvedDir, fallbackName);
    if (!fallbackPath.startsWith(root + path.sep)) {
      throw createPathTraversalError();
    }
    if (rejectSymlinkCandidates && snapshot.symlinkNames.has(fallbackKey)) {
      throw createSymlinkBlockedError();
    }
    snapshot.reservedNames.add(fallbackKey);
    return {
      fileName: fallbackName,
      fullPath: fallbackPath,
      suffixed: true,
    };
  }

  async function allocateCandidate(targetDir, fileName, options = {}) {
    const { rejectSymlinkCandidates = false } = options || {};
    const resolvedDir = path.resolve(targetDir);
    assertDirWithinRoot(resolvedDir);
    const safeBaseName = path.basename(String(fileName || 'file'));
    const snapshot = await getSnapshot(resolvedDir);
    return pickCandidateFromSnapshot(
      resolvedDir,
      safeBaseName,
      snapshot,
      rejectSymlinkCandidates,
    );
  }

  async function allocate(targetDir, fileName, options = {}) {
    const { rejectSymlinkCandidates = false } = options || {};
    const resolvedDir = path.resolve(targetDir);
    assertDirWithinRoot(resolvedDir);
    const safeBaseName = path.basename(String(fileName || 'file'));
    const initialPath = path.resolve(resolvedDir, safeBaseName);
    if (!initialPath.startsWith(root + path.sep)) {
      throw createPathTraversalError();
    }

    const snapshot = await getSnapshot(resolvedDir);
    const initialKey = normalizeName(safeBaseName);
    if (rejectSymlinkCandidates && snapshot.symlinkNames.has(initialKey)) {
      throw createSymlinkBlockedError();
    }
    if (
      !snapshot.existingNames.has(initialKey) &&
      !snapshot.reservedNames.has(initialKey)
    ) {
      snapshot.reservedNames.add(initialKey);
      return {
        fileName: safeBaseName,
        fullPath: initialPath,
        suffixed: false,
      };
    }

    return pickCandidateFromSnapshot(
      resolvedDir,
      safeBaseName,
      snapshot,
      rejectSymlinkCandidates,
    );
  }

  return {
    getSnapshot,
    reserve,
    isReserved,
    allocate,
    allocateCandidate,
  };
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
  allocator = null,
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
    throw Object.assign(new Error('Access denied: Path traversal detected'), {
      httpStatus: 403,
    });
  }

  if (effectivePolicy === 'overwrite') {
    try {
      await fs.promises.rename(resolvedPart, resolvedFinal);
    } catch (renameErr) {
      if (
        renameErr &&
        (renameErr.code === 'EPERM' || renameErr.code === 'EEXIST')
      ) {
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
      if (
        linkErr &&
        (linkErr.code === 'EXDEV' ||
          linkErr.code === 'EPERM' ||
          linkErr.code === 'ENOTSUP')
      ) {
        try {
          await fs.promises.lstat(resolvedFinal);
          await fs.promises.unlink(resolvedPart).catch(() => {});
          return { finalDest: resolvedFinal, skipped: true, suffixed: false };
        } catch (statErr) {
          if (statErr && statErr.code === 'ENOENT') {
            await fs.promises.rename(resolvedPart, resolvedFinal);
            return {
              finalDest: resolvedFinal,
              skipped: false,
              suffixed: false,
            };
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
      if (
        initialErr &&
        (initialErr.code === 'EXDEV' ||
          initialErr.code === 'EPERM' ||
          initialErr.code === 'ENOTSUP')
      ) {
        const available = await findAvailableSuffixedNameAsync(
          root,
          resolvedDir,
          safeBaseName,
          allocator,
        );
        await fs.promises.rename(resolvedPart, available.fullPath);
        return {
          finalDest: available.fullPath,
          skipped: false,
          suffixed: available.suffixed,
        };
      }
      throw initialErr;
    }
  }

  const activeAllocator =
    allocator || createDirectoryNameAllocator({ uploadsRoot: root });

  for (let attempt = 0; attempt < MAX_SUFFIX_ATTEMPTS; attempt++) {
    const candidate = await activeAllocator.allocateCandidate(
      resolvedDir,
      safeBaseName,
    );
    const candidatePath = path.resolve(resolvedDir, candidate.fileName);
    if (!candidatePath.startsWith(root + path.sep)) {
      throw createPathTraversalError();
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
  const fallbackPath = path.resolve(
    resolvedDir,
    `${base} (${crypto.randomBytes(4).toString('hex')})${ext}`,
  );
  if (!fallbackPath.startsWith(root + path.sep)) {
    throw createPathTraversalError();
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
 * Finds an available filename in targetDir under uploadsRoot using numbered suffixes
 * (`report (2).pdf`, `report (3).pdf`, ...) via the shared directory name allocator.
 * When an allocator is provided, reuses its cached directory snapshot and reservations
 * across multi-file requests.
 * Returns { fileName, fullPath, suffixed }.
 */
async function findAvailableSuffixedNameAsync(
  uploadsRoot,
  targetDir,
  fileName,
  allocator = null,
) {
  const root = path.resolve(uploadsRoot);
  const resolvedDir = path.resolve(targetDir);
  const safeBaseName = path.basename(String(fileName || 'file'));
  const initialPath = path.resolve(resolvedDir, safeBaseName);

  if (!initialPath.startsWith(root + path.sep)) {
    throw createPathTraversalError();
  }

  if (allocator) {
    return allocator.allocate(resolvedDir, safeBaseName);
  }

  if (!(await pathExistsAsync(initialPath))) {
    return { fileName: safeBaseName, fullPath: initialPath, suffixed: false };
  }

  const localAllocator = createDirectoryNameAllocator({ uploadsRoot: root });
  return localAllocator.allocateCandidate(resolvedDir, safeBaseName);
}

module.exports = {
  VALID_COLLISION_POLICIES,
  DEFAULT_COLLISION_POLICY,
  normalizeCollisionPolicy,
  isValidCollisionPolicy,
  formatSuffixedFileName,
  createDirectoryNameAllocator,
  findAvailableSuffixedNameAsync,
  placeParallelFileWithPolicy,
};
