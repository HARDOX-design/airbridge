const express = require('express');
const fs = require('fs');
const path = require('path');
const { isHostRequest, getClientDeviceId, recordSecurityEvent } = require('../middleware/auth');
const { normalizeCollisionPolicy, findAvailableSuffixedNameAsync } = require('../lib/collisionPolicy');
const {
  resolveUploadTarget,
  isSafeVaultPathAsync,
  realpathNativeAsync,
  canonicalizeVaultPathAsync,
  hasHiddenPathSegment,
} = require('../lib/uploadPaths');
const { invalidateShareLinksForPath } = require('../security/shareLinks');

const MAX_STAGE_INPUT_PATHS = 500;
const MAX_STAGE_FILES = 20000;
const COPYFILE_FICLONE = (fs.constants && typeof fs.constants.COPYFILE_FICLONE === 'number')
  ? fs.constants.COPYFILE_FICLONE
  : 0;

function hasRawTraversalSegment(inputPath) {
  if (typeof inputPath !== 'string' || !inputPath) return true;
  if (inputPath.includes('\0')) return true;
  return inputPath.split(/[\\/]/).some((segment) => segment === '..');
}

function isSameOrSubpath(parentReal, childReal) {
  if (!parentReal || !childReal) return false;
  if (parentReal === childReal) return true;
  const prefix = parentReal.endsWith(path.sep) ? parentReal : parentReal + path.sep;
  return childReal.startsWith(prefix);
}

async function copyFileFast(srcPath, destPath) {
  if (COPYFILE_FICLONE) {
    try {
      await fs.promises.copyFile(srcPath, destPath, COPYFILE_FICLONE);
      return;
    } catch (err) {
      const code = err && err.code;
      if (
        code !== 'EXDEV' &&
        code !== 'ENOTSUP' &&
        code !== 'EOPNOTSUPP' &&
        code !== 'ENOSYS' &&
        code !== 'EPERM' &&
        code !== 'EINVAL'
      ) {
        throw err;
      }
    }
  }
  await fs.promises.copyFile(srcPath, destPath);
}

async function walkSourceDirectory(dirPath, prefixPosix, realUploadsDir, items, skippedHidden) {
  const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (items.length >= MAX_STAGE_FILES) {
      throw Object.assign(
        new Error(`Staging limit exceeded (maximum ${MAX_STAGE_FILES} files per request)`),
        { httpStatus: 413 }
      );
    }

    if (entry.name.startsWith('.')) {
      skippedHidden.push(`${prefixPosix}/${entry.name}`);
      continue;
    }
    if (entry.isSymbolicLink()) {
      continue;
    }

    const fullPath = path.join(dirPath, entry.name);
    const relPosix = `${prefixPosix}/${entry.name}`;

    if (entry.isDirectory()) {
      const realEntry = await realpathNativeAsync(fullPath);
      if (realUploadsDir && (isSameOrSubpath(realEntry, realUploadsDir) || isSameOrSubpath(realUploadsDir, realEntry))) {
        throw Object.assign(
          new Error('Access denied: source path overlaps the AirBridge vault directory'),
          { httpStatus: 403 }
        );
      }
      await walkSourceDirectory(fullPath, relPosix, realUploadsDir, items, skippedHidden);
    } else if (entry.isFile()) {
      const st = await fs.promises.lstat(fullPath);
      if (st.isSymbolicLink()) continue;
      if (!st.isFile()) continue;
      items.push({
        sourcePath: fullPath,
        relativePath: relPosix,
        fileName: entry.name,
        size: st.size,
      });
    }
  }
}

function createHostStageRouter(options) {
  const router = express.Router();
  const {
    getUploadsDir,
    stateStore,
    hasSufficientDiskSpace,
    invalidateCache,
    broadcastFilesUploaded,
    parseTargetedOptions,
    getDefaultSenderName,
  } = options;

  router.post('/stage', async (req, res) => {
    if (!isHostRequest(req, true)) {
      recordSecurityEvent?.('host_stage_denied', {
        ip: req.socket?.remoteAddress || 'unknown',
        reason: 'missing_or_invalid_host_token',
      });
      return res.status(403).json({
        error: 'Forbidden: local staging requires a verified host token',
      });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const rawPaths = body.paths;
    if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
      return res.status(400).json({ error: 'At least one absolute local path is required' });
    }
    if (rawPaths.length > MAX_STAGE_INPUT_PATHS) {
      return res.status(400).json({ error: `Too many paths (maximum ${MAX_STAGE_INPUT_PATHS})` });
    }

    const activeUploadsDir = path.resolve(getUploadsDir());
    await fs.promises.mkdir(activeUploadsDir, { recursive: true });
    let realUploadsDir = activeUploadsDir;
    try {
      realUploadsDir = await realpathNativeAsync(activeUploadsDir);
    } catch (_) {}

    const collectedItems = [];
    const skippedHidden = [];

    try {
      for (const rawInput of rawPaths) {
        if (typeof rawInput !== 'string' || !rawInput.trim()) {
          return res.status(400).json({ error: 'Each path must be a non-empty string' });
        }

        if (hasRawTraversalSegment(rawInput)) {
          return res.status(403).json({ error: 'Access denied: Path traversal detected' });
        }

        if (!path.isAbsolute(rawInput)) {
          return res.status(403).json({ error: 'Access denied: only absolute host paths are allowed' });
        }

        const resolvedSource = path.resolve(rawInput);
        const baseName = path.basename(resolvedSource);
        if (!baseName || baseName === '.' || baseName === '..') {
          return res.status(403).json({ error: 'Access denied: invalid source path' });
        }

        if (hasHiddenPathSegment(baseName)) {
          return res.status(403).json({ error: 'Access denied: hidden dot-prefixed paths are not allowed' });
        }

        let sourceStat;
        try {
          sourceStat = await fs.promises.lstat(resolvedSource);
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            return res.status(404).json({ error: `Path not found: ${baseName}` });
          }
          throw err;
        }

        if (sourceStat.isSymbolicLink()) {
          return res.status(403).json({ error: 'Access denied: symbolic links are not allowed' });
        }

        const realSource = await realpathNativeAsync(resolvedSource);
        if (isSameOrSubpath(realSource, realUploadsDir) || isSameOrSubpath(realUploadsDir, realSource)) {
          return res.status(403).json({
            error: 'Access denied: source path overlaps the AirBridge vault directory',
          });
        }

        if (sourceStat.isDirectory()) {
          await walkSourceDirectory(resolvedSource, baseName, realUploadsDir, collectedItems, skippedHidden);
        } else if (sourceStat.isFile()) {
          collectedItems.push({
            sourcePath: resolvedSource,
            relativePath: baseName,
            fileName: baseName,
            size: sourceStat.size,
          });
        } else {
          return res.status(400).json({ error: `Unsupported file type: ${baseName}` });
        }
      }
    } catch (err) {
      if (err && err.httpStatus) {
        return res.status(err.httpStatus).json({ error: err.message });
      }
      throw err;
    }

    if (collectedItems.length === 0) {
      return res.status(400).json({ error: 'No transferable files found in the specified path(s)' });
    }

    const totalBytes = collectedItems.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
    if (typeof hasSufficientDiskSpace === 'function' && !(await hasSufficientDiskSpace(totalBytes))) {
      return res.status(507).json({ error: 'Insufficient disk space on host storage' });
    }

    const policy = normalizeCollisionPolicy(stateStore.getState()?.roomSettings?.collisionPolicy);
    const targetedMeta = typeof parseTargetedOptions === 'function' ? parseTargetedOptions(body) : null;
    const stagedFiles = [];
    const skippedFiles = [];

    for (const item of collectedItems) {
      const normalizedRel = path.posix
        .normalize(String(item.relativePath).replace(/\\/g, '/'))
        .replace(/^(\.\.\/)+/, '')
        .replace(/^\/+/, '');
      const target = resolveUploadTarget(activeUploadsDir, normalizedRel);

      if (hasHiddenPathSegment(normalizedRel) || hasHiddenPathSegment(target.cleanRel)) {
        return res.status(403).json({ error: 'Access denied: hidden dot-prefixed paths are not allowed' });
      }

      const initialDestPath = path.resolve(target.targetDir, target.fileName);
      if (!initialDestPath.startsWith(activeUploadsDir + path.sep)) {
        return res.status(403).json({ error: 'Access denied: Path traversal detected' });
      }

      if (!(await isSafeVaultPathAsync(activeUploadsDir, initialDestPath))) {
        return res.status(403).json({ error: 'Access denied: symbolic links are not allowed' });
      }

      let destExists = false;
      try {
        await fs.promises.access(initialDestPath);
        destExists = true;
      } catch (err) {
        if (err && err.code !== 'ENOENT') {
          throw err;
        }
      }

      if (policy === 'skip' && destExists) {
        skippedFiles.push({
          name: target.fileName,
          originalName: item.fileName,
          relativePath: target.cleanRel,
          skipped: true,
          collisionAction: 'skip',
        });
        continue;
      }

      let finalName = target.fileName;
      let suffixed = false;
      if (policy === 'auto_suffix' && destExists) {
        const available = await findAvailableSuffixedNameAsync(activeUploadsDir, target.targetDir, finalName);
        finalName = available.fileName;
        suffixed = available.suffixed;
      }

      const resolvedTargetDir = path.resolve(target.targetDir);
      const resolvedDestPath = path.resolve(resolvedTargetDir, finalName);
      if (
        (resolvedTargetDir !== activeUploadsDir && !resolvedTargetDir.startsWith(activeUploadsDir + path.sep)) ||
        !resolvedDestPath.startsWith(activeUploadsDir + path.sep)
      ) {
        return res.status(403).json({ error: 'Access denied: Path traversal detected' });
      }

      if (!(await isSafeVaultPathAsync(activeUploadsDir, resolvedDestPath))) {
        return res.status(403).json({ error: 'Access denied: symbolic links are not allowed' });
      }

      await fs.promises.mkdir(resolvedTargetDir, { recursive: true });
      await copyFileFast(item.sourcePath, resolvedDestPath);

      const canonical = await canonicalizeVaultPathAsync(activeUploadsDir, resolvedDestPath);
      if (!canonical.ok) {
        await fs.promises.unlink(resolvedDestPath).catch(() => {});
        return res.status(403).json({ error: 'Access denied: symbolic links are not allowed' });
      }

      const relFromUploads = canonical.relFromUploads || path.relative(activeUploadsDir, resolvedDestPath).replace(/\\/g, '/');
      const isInsideFolder = relFromUploads.includes('/');
      const topFolder = isInsideFolder ? relFromUploads.split('/')[0] : null;

      if (targetedMeta && stateStore.setTargetedFile) {
        const clonedMeta = {
          recipientIds: [...targetedMeta.recipientIds],
          maxDownloads: targetedMeta.maxDownloads,
          downloadCount: 0,
          expiresAt: targetedMeta.expiresAt,
        };
        stateStore.setTargetedFile(relFromUploads, clonedMeta);
        invalidateShareLinksForPath(relFromUploads, {
          caseInsensitive: Boolean(stateStore && stateStore.caseInsensitive),
        });
      }

      stagedFiles.push({
        name: finalName,
        originalName: item.fileName,
        relativePath: relFromUploads,
        folder: topFolder,
        size: item.size,
        mimetype: 'application/octet-stream',
        path: `/api/files/${relFromUploads.split('/').map(encodeURIComponent).join('/')}`,
        uploadedAt: Date.now(),
        targeted: Boolean(targetedMeta && targetedMeta.recipientIds.length > 0),
        collisionAction: suffixed ? 'auto_suffix' : policy,
      });
    }

    if (targetedMeta && stagedFiles.length > 0) {
      stateStore.save();
    }

    if (stagedFiles.length > 0) {
      if (typeof invalidateCache === 'function') {
        invalidateCache(stagedFiles.map((f) => f.folder).filter(Boolean));
      }
      const senderName = (typeof body.sender === 'string' && body.sender.trim().slice(0, 80))
        || (typeof getDefaultSenderName === 'function' ? getDefaultSenderName() : 'Host');
      const senderDeviceId = getClientDeviceId(req);
      broadcastFilesUploaded(stagedFiles, senderName, senderDeviceId);
    }

    return res.json({
      success: true,
      staged: true,
      files: stagedFiles,
      ...(skippedFiles.length > 0 ? { skippedFiles } : {}),
      ...(skippedHidden.length > 0 ? { skippedHidden } : {}),
    });
  });

  return router;
}

module.exports = {
  createHostStageRouter,
  MAX_STAGE_INPUT_PATHS,
  MAX_STAGE_FILES,
};
