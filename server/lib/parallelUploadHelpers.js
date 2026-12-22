const fs = require('fs');
const path = require('path');

const TRANSFER_FORBIDDEN_ERROR =
  'Forbidden: transfer belongs to another client';

/**
 * Validates rawFileId and resolves owned parallel transfer state across
 * activeTransfers, inflightTransferInits, and completedTransfers in order.
 */
function resolveOwnedParallelTransfer({
  rawFileId,
  req,
  activeTransfers,
  inflightTransferInits,
  completedTransfers,
  validateStrictFileId,
  isTransferOwner,
  stopAtFirst = false,
}) {
  const safeFileId = validateStrictFileId(rawFileId);
  if (!safeFileId) {
    return { ok: false, status: 400, error: 'Invalid fileId format' };
  }

  const active = activeTransfers ? activeTransfers.get(safeFileId) : undefined;
  if (active) {
    if (!isTransferOwner(active, req)) {
      return { ok: false, status: 403, error: TRANSFER_FORBIDDEN_ERROR };
    }
    if (stopAtFirst) {
      return {
        ok: true,
        safeFileId,
        active,
        pendingInit: null,
        completed: null,
      };
    }
  }

  const pendingInit = inflightTransferInits
    ? inflightTransferInits.get(safeFileId)
    : undefined;
  if (pendingInit) {
    if (!isTransferOwner(pendingInit, req)) {
      return { ok: false, status: 403, error: TRANSFER_FORBIDDEN_ERROR };
    }
    if (stopAtFirst) {
      return {
        ok: true,
        safeFileId,
        active: null,
        pendingInit,
        completed: null,
      };
    }
  }

  const completed = completedTransfers
    ? completedTransfers.get(safeFileId)
    : undefined;
  if (completed) {
    if (!isTransferOwner(completed, req)) {
      return { ok: false, status: 403, error: TRANSFER_FORBIDDEN_ERROR };
    }
    if (stopAtFirst) {
      return {
        ok: true,
        safeFileId,
        active: null,
        pendingInit: null,
        completed,
      };
    }
  }

  return {
    ok: true,
    safeFileId,
    active: active || null,
    pendingInit: pendingInit || null,
    completed: completed || null,
  };
}

/**
 * Asserts that req owns the given transfer record, throwing a 403 HTTP error otherwise.
 */
function assertTransferOwner(record, req, isTransferOwner, createHttpError) {
  if (!isTransferOwner(record, req)) {
    throw createHttpError(403, TRANSFER_FORBIDDEN_ERROR);
  }
}

/**
 * Safely unlinks uploaded batch files within their allowed root directories,
 * respecting collision-skip metadata so skipped files are only removed from safeChunksDir.
 */
async function cleanupBatchUploadFiles(
  files,
  { metaMap, activeUploadsDir, safeChunksDir, fsPromises = fs.promises } = {},
) {
  if (!Array.isArray(files) || files.length === 0) {
    return;
  }

  const resolvedChunksDir = safeChunksDir ? path.resolve(safeChunksDir) : null;
  const resolvedActiveUploadsDir = activeUploadsDir
    ? path.resolve(activeUploadsDir)
    : null;

  await Promise.all(
    files.map(async (f) => {
      if (!f || !f.path) return;
      const resolvedPath = path.resolve(f.path);
      const fMeta = metaMap ? metaMap.get(resolvedPath) : null;
      const baseRoot = fMeta?.uploadsRoot || resolvedActiveUploadsDir;
      const fRoot = baseRoot ? path.resolve(baseRoot) : null;
      const skipEntry = metaMap ? metaMap.get(f.filename) : null;
      if (skipEntry && skipEntry.skipped) {
        if (
          resolvedChunksDir &&
          resolvedPath.startsWith(resolvedChunksDir + path.sep)
        ) {
          await fsPromises.unlink(resolvedPath).catch(() => {});
        }
      } else if (fRoot && resolvedPath.startsWith(fRoot + path.sep)) {
        await fsPromises.unlink(resolvedPath).catch(() => {});
      }
    }),
  );
}

module.exports = {
  TRANSFER_FORBIDDEN_ERROR,
  resolveOwnedParallelTransfer,
  assertTransferOwner,
  cleanupBatchUploadFiles,
};
