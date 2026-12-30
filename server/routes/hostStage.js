const express = require('express');
const fs = require('fs');
const path = require('path');
const {
  isHostRequest,
  getClientDeviceId,
  recordSecurityEvent,
} = require('../middleware/auth');
const {
  normalizeCollisionPolicy,
  createDirectoryNameAllocator,
} = require('../lib/collisionPolicy');
const {
  createConcurrencyLimiter,
  mapWithConcurrency,
} = require('../lib/concurrency');
const {
  resolveUploadTarget,
  realpathNativeAsync,
  canonicalizeVaultPathAsync,
  hasHiddenPathSegment,
} = require('../lib/uploadPaths');
const { invalidateShareLinksForPaths } = require('../security/shareLinks');
const { compileExcludeMatcher } = require('../lib/excludePatterns');

const MAX_STAGE_INPUT_PATHS = 500;
const MAX_STAGE_FILES = 20000;
const BATCH_FS_CONCURRENCY = 16;
const COPYFILE_FICLONE =
  fs.constants && typeof fs.constants.COPYFILE_FICLONE === 'number'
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
  const prefix = parentReal.endsWith(path.sep)
    ? parentReal
    : parentReal + path.sep;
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

async function walkSourceDirectory(
  dirPath,
  prefixPosix,
  realUploadsDir,
  walkState,
  runLimited,
  excludeMatcher = null,
  withinRootPrefix = '',
) {
  if (walkState.aborted) {
    return { items: [], skippedHidden: [], skippedSymlinks: [] };
  }

  const entries = await runLimited(() => {
    if (walkState.aborted) return [];
    return fs.promises.readdir(dirPath, { withFileTypes: true });
  });
  if (walkState.aborted) {
    return { items: [], skippedHidden: [], skippedSymlinks: [] };
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));

  const entryResults = await Promise.all(
    entries.map(async (entry) => {
      if (walkState.aborted) return null;

      if (entry.name.startsWith('.')) {
        return { type: 'hidden', path: `${prefixPosix}/${entry.name}` };
      }
      if (entry.isSymbolicLink()) {
        return { type: 'symlink', path: `${prefixPosix}/${entry.name}` };
      }

      const fullPath = path.join(dirPath, entry.name);
      const relPosix = `${prefixPosix}/${entry.name}`;
      const relWithinRoot = withinRootPrefix
        ? `${withinRootPrefix}/${entry.name}`
        : entry.name;

      if (
        excludeMatcher &&
        !excludeMatcher.isEmpty &&
        excludeMatcher.isExcluded(
          relPosix,
          entry.name,
          entry.isDirectory(),
          relWithinRoot,
        )
      ) {
        walkState.excludedCount += 1;
        return null;
      }

      try {
        if (entry.isDirectory()) {
          const realEntry = await runLimited(() => {
            if (walkState.aborted) return null;
            return realpathNativeAsync(fullPath);
          });
          if (walkState.aborted || !realEntry) return null;
          if (
            realUploadsDir &&
            (isSameOrSubpath(realEntry, realUploadsDir) ||
              isSameOrSubpath(realUploadsDir, realEntry))
          ) {
            const err = Object.assign(
              new Error(
                'Access denied: source path overlaps the AirBridge vault directory',
              ),
              { httpStatus: 403 },
            );
            if (!walkState.aborted) {
              walkState.aborted = true;
              walkState.error = err;
            }
            return null;
          }
          const sub = await walkSourceDirectory(
            fullPath,
            relPosix,
            realUploadsDir,
            walkState,
            runLimited,
            excludeMatcher,
            relWithinRoot,
          );
          return { type: 'dir', sub };
        }

        if (entry.isFile()) {
          const st = await runLimited(() => {
            if (walkState.aborted) return null;
            return fs.promises.lstat(fullPath);
          });
          if (walkState.aborted || !st) return null;
          if (st.isSymbolicLink()) {
            return { type: 'symlink', path: relPosix };
          }
          if (!st.isFile()) return null;

          walkState.fileCount += 1;
          if (walkState.fileCount > MAX_STAGE_FILES) {
            const err = Object.assign(
              new Error(
                `Staging limit exceeded (maximum ${MAX_STAGE_FILES} files per request)`,
              ),
              { httpStatus: 413 },
            );
            if (!walkState.aborted) {
              walkState.aborted = true;
              walkState.error = err;
            }
            return null;
          }

          return {
            type: 'file',
            item: {
              sourcePath: fullPath,
              relativePath: relPosix,
              fileName: entry.name,
              size: st.size,
            },
          };
        }
      } catch (err) {
        if (!walkState.aborted) {
          walkState.aborted = true;
          walkState.error = err;
        }
        return null;
      }

      return null;
    }),
  );

  if (walkState.aborted) {
    return { items: [], skippedHidden: [], skippedSymlinks: [] };
  }

  const items = [];
  const skippedHidden = [];
  const skippedSymlinks = [];
  for (const res of entryResults) {
    if (!res) continue;
    if (res.type === 'hidden') {
      skippedHidden.push(res.path);
    } else if (res.type === 'symlink') {
      skippedSymlinks.push(res.path);
    } else if (res.type === 'file') {
      items.push(res.item);
    } else if (res.type === 'dir') {
      for (const item of res.sub.items) items.push(item);
      for (const hidden of res.sub.skippedHidden) skippedHidden.push(hidden);
      for (const symlink of res.sub.skippedSymlinks) {
        skippedSymlinks.push(symlink);
      }
    }
  }
  return { items, skippedHidden, skippedSymlinks };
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
      return res
        .status(400)
        .json({ error: 'At least one absolute local path is required' });
    }
    if (rawPaths.length > MAX_STAGE_INPUT_PATHS) {
      return res
        .status(400)
        .json({ error: `Too many paths (maximum ${MAX_STAGE_INPUT_PATHS})` });
    }

    let excludeMatcher;
    try {
      excludeMatcher = compileExcludeMatcher(body.excludePatterns);
    } catch (err) {
      return res.status(err.httpStatus || 400).json({ error: err.message });
    }
    const hasExcludePatterns = !excludeMatcher.isEmpty;

    const activeUploadsDir = path.resolve(getUploadsDir());
    await fs.promises.mkdir(activeUploadsDir, { recursive: true });
    let realUploadsDir = activeUploadsDir;
    try {
      realUploadsDir = await realpathNativeAsync(activeUploadsDir);
    } catch {}

    const collectedItems = [];
    const skippedHidden = [];
    const skippedSymlinks = [];
    const walkState = {
      fileCount: 0,
      excludedCount: 0,
      aborted: false,
      error: null,
    };
    const runLimited = createConcurrencyLimiter(BATCH_FS_CONCURRENCY);

    // Pass 1: Synchronous path checks in strict input order
    const validatedInputs = [];
    for (const rawInput of rawPaths) {
      if (typeof rawInput !== 'string' || !rawInput.trim()) {
        return res
          .status(400)
          .json({ error: 'Each path must be a non-empty string' });
      }

      if (hasRawTraversalSegment(rawInput)) {
        return res
          .status(403)
          .json({ error: 'Access denied: Path traversal detected' });
      }

      if (!path.isAbsolute(rawInput)) {
        return res.status(403).json({
          error: 'Access denied: only absolute host paths are allowed',
        });
      }

      const resolvedSource = path.resolve(rawInput);
      const baseName = path.basename(resolvedSource);
      if (!baseName || baseName === '.' || baseName === '..') {
        return res
          .status(403)
          .json({ error: 'Access denied: invalid source path' });
      }

      if (hasHiddenPathSegment(baseName)) {
        return res.status(403).json({
          error: 'Access denied: hidden dot-prefixed paths are not allowed',
        });
      }

      validatedInputs.push({ resolvedSource, baseName });
    }

    // Pass 2: Bounded-concurrent lstat, realpath, and directory walking with exact first-error precedence
    let earliestErrorIndex = Infinity;
    const recordInputError = (idx, err) => {
      if (idx < earliestErrorIndex) {
        earliestErrorIndex = idx;
      }
      return { ok: false, error: err };
    };

    try {
      const inputResults = await mapWithConcurrency(
        validatedInputs,
        BATCH_FS_CONCURRENCY,
        async ({ resolvedSource, baseName }, idx) => {
          if (idx > earliestErrorIndex) {
            return { ok: true, items: [], skippedHidden: [] };
          }
          if (walkState.aborted) {
            return { ok: false, error: walkState.error };
          }

          let sourceStat;
          try {
            sourceStat = await runLimited(() => {
              if (idx > earliestErrorIndex || walkState.aborted) return null;
              return fs.promises.lstat(resolvedSource);
            });
          } catch (err) {
            if (err && err.code === 'ENOENT') {
              return recordInputError(
                idx,
                Object.assign(new Error(`Path not found: ${baseName}`), {
                  httpStatus: 404,
                }),
              );
            }
            return recordInputError(idx, err);
          }

          if (idx > earliestErrorIndex) {
            return { ok: true, items: [], skippedHidden: [] };
          }
          if (walkState.aborted || !sourceStat) {
            return { ok: false, error: walkState.error };
          }

          if (sourceStat.isSymbolicLink()) {
            return recordInputError(
              idx,
              Object.assign(
                new Error('Access denied: symbolic links are not allowed'),
                { httpStatus: 403 },
              ),
            );
          }

          let realSource;
          try {
            realSource = await runLimited(() => {
              if (idx > earliestErrorIndex || walkState.aborted) return null;
              return realpathNativeAsync(resolvedSource);
            });
          } catch (err) {
            return recordInputError(idx, err);
          }

          if (idx > earliestErrorIndex) {
            return { ok: true, items: [], skippedHidden: [] };
          }
          if (walkState.aborted || !realSource) {
            return { ok: false, error: walkState.error };
          }

          if (
            isSameOrSubpath(realSource, realUploadsDir) ||
            isSameOrSubpath(realUploadsDir, realSource)
          ) {
            return recordInputError(
              idx,
              Object.assign(
                new Error(
                  'Access denied: source path overlaps the AirBridge vault directory',
                ),
                { httpStatus: 403 },
              ),
            );
          }

          if (
            hasExcludePatterns &&
            excludeMatcher.isExcluded(
              baseName,
              baseName,
              sourceStat.isDirectory(),
              baseName,
            )
          ) {
            walkState.excludedCount += 1;
            return { ok: true, items: [], skippedHidden: [] };
          }

          if (sourceStat.isDirectory()) {
            let branchAborted = false;
            let branchError = null;
            const branchState = {
              get aborted() {
                return (
                  branchAborted || walkState.aborted || idx > earliestErrorIndex
                );
              },
              set aborted(val) {
                if (val) branchAborted = true;
              },
              get error() {
                return branchError || walkState.error;
              },
              set error(err) {
                if (!branchError) branchError = err;
                if (err && err.httpStatus === 413 && !walkState.aborted) {
                  walkState.aborted = true;
                  walkState.error = err;
                }
              },
              get fileCount() {
                return walkState.fileCount;
              },
              set fileCount(val) {
                walkState.fileCount = val;
              },
              get excludedCount() {
                return walkState.excludedCount;
              },
              set excludedCount(val) {
                walkState.excludedCount = val;
              },
            };

            let walked;
            try {
              walked = await walkSourceDirectory(
                resolvedSource,
                baseName,
                realUploadsDir,
                branchState,
                runLimited,
                excludeMatcher,
                '',
              );
            } catch (err) {
              return recordInputError(idx, err);
            }

            if (branchError) {
              return recordInputError(idx, branchError);
            }
            if (idx > earliestErrorIndex) {
              return { ok: true, items: [], skippedHidden: [] };
            }
            if (walkState.aborted) {
              return { ok: false, error: walkState.error };
            }
            return {
              ok: true,
              items: walked.items,
              skippedHidden: walked.skippedHidden,
              skippedSymlinks: walked.skippedSymlinks,
            };
          }

          if (sourceStat.isFile()) {
            walkState.fileCount += 1;
            if (walkState.fileCount > MAX_STAGE_FILES) {
              const err = Object.assign(
                new Error(
                  `Staging limit exceeded (maximum ${MAX_STAGE_FILES} files per request)`,
                ),
                { httpStatus: 413 },
              );
              if (!walkState.aborted) {
                walkState.aborted = true;
                walkState.error = err;
              }
              return recordInputError(idx, err);
            }
            return {
              ok: true,
              items: [
                {
                  sourcePath: resolvedSource,
                  relativePath: baseName,
                  fileName: baseName,
                  size: sourceStat.size,
                },
              ],
              skippedHidden: [],
            };
          }

          return recordInputError(
            idx,
            Object.assign(new Error(`Unsupported file type: ${baseName}`), {
              httpStatus: 400,
            }),
          );
        },
      );

      for (const result of inputResults) {
        if (!result.ok) {
          throw result.error;
        }
        for (const item of result.items) collectedItems.push(item);
        for (const hidden of result.skippedHidden) skippedHidden.push(hidden);
        if (Array.isArray(result.skippedSymlinks)) {
          for (const symlink of result.skippedSymlinks) {
            skippedSymlinks.push(symlink);
          }
        }
      }
    } catch (err) {
      if (err && err.httpStatus) {
        return res.status(err.httpStatus).json({ error: err.message });
      }
      throw err;
    }

    if (collectedItems.length === 0) {
      return res.status(400).json({
        error: 'No transferable files found in the specified path(s)',
      });
    }

    const totalBytes = collectedItems.reduce(
      (sum, item) => sum + (Number(item.size) || 0),
      0,
    );
    if (
      typeof hasSufficientDiskSpace === 'function' &&
      !(await hasSufficientDiskSpace(totalBytes))
    ) {
      return res
        .status(507)
        .json({ error: 'Insufficient disk space on host storage' });
    }

    const policy = normalizeCollisionPolicy(
      stateStore.getState()?.roomSettings?.collisionPolicy,
    );
    const targetedMeta =
      typeof parseTargetedOptions === 'function'
        ? parseTargetedOptions(body)
        : null;
    const caseInsensitive = Boolean(stateStore && stateStore.caseInsensitive);
    const normalizeClaimKey = (destPath) =>
      caseInsensitive ? destPath.normalize('NFC').toLowerCase() : destPath;

    const verifiedDirs = new Set();
    const createdDirs = new Set([activeUploadsDir]);
    const inFlightMkdirs = new Map();

    async function ensureDirCreated(dirPath) {
      if (createdDirs.has(dirPath)) return;
      let pending = inFlightMkdirs.get(dirPath);
      if (!pending) {
        pending = fs.promises
          .mkdir(dirPath, { recursive: true })
          .then(() => {
            let cur = dirPath;
            while (
              cur &&
              cur !== activeUploadsDir &&
              cur.startsWith(activeUploadsDir + path.sep)
            ) {
              createdDirs.add(cur);
              const parent = path.dirname(cur);
              if (parent === cur) break;
              cur = parent;
            }
          })
          .finally(() => {
            inFlightMkdirs.delete(dirPath);
          });
        inFlightMkdirs.set(dirPath, pending);
      }
      await pending;
    }

    const skippedFiles = [];
    let stagedResults = [];

    try {
      // Phase 1: Bounded-concurrent pre-copy target validation and vault canonicalization
      const preparedItems = await mapWithConcurrency(
        collectedItems,
        BATCH_FS_CONCURRENCY,
        async (item) => {
          const normalizedRel = path.posix
            .normalize(String(item.relativePath).replace(/\\/g, '/'))
            .replace(/^(\.\.\/)+/, '')
            .replace(/^\/+/, '');
          const target = resolveUploadTarget(activeUploadsDir, normalizedRel);

          if (
            hasHiddenPathSegment(normalizedRel) ||
            hasHiddenPathSegment(target.cleanRel)
          ) {
            throw Object.assign(
              new Error(
                'Access denied: hidden dot-prefixed paths are not allowed',
              ),
              { httpStatus: 403 },
            );
          }

          const initialDestPath = path.resolve(
            target.targetDir,
            target.fileName,
          );
          if (!initialDestPath.startsWith(activeUploadsDir + path.sep)) {
            throw Object.assign(
              new Error('Access denied: Path traversal detected'),
              { httpStatus: 403 },
            );
          }

          const preCanonical = await canonicalizeVaultPathAsync(
            activeUploadsDir,
            initialDestPath,
            {
              realRoot: realUploadsDir,
              verifiedDirs,
              includeStat: true,
            },
          );
          if (!preCanonical.ok) {
            if (preCanonical.reason === 'outside_vault') {
              throw Object.assign(
                new Error('Access denied: Path traversal detected'),
                { httpStatus: 403 },
              );
            }
            if (preCanonical.symlinkBlocked) {
              throw Object.assign(
                new Error('Access denied: symbolic links are not allowed'),
                { httpStatus: 403 },
              );
            }
            throw (
              preCanonical.error ||
              new Error('Failed to verify destination path')
            );
          }

          return {
            item,
            target,
            initialDestPath,
            existsOnDisk: Boolean(preCanonical.exists),
          };
        },
        { abortOnError: true },
      );

      // Phase 2: Deterministic collision planning in input order before concurrent copies
      const claimedPaths = new Set();
      const nameAllocator = createDirectoryNameAllocator({
        uploadsRoot: activeUploadsDir,
        caseInsensitive,
      });
      const copyPlans = [];

      for (const prepared of preparedItems) {
        const { item, target, initialDestPath, existsOnDisk } = prepared;
        const resolvedTargetDir = path.resolve(target.targetDir);
        const initialClaimKey = normalizeClaimKey(initialDestPath);
        const initialCollides =
          existsOnDisk || claimedPaths.has(initialClaimKey);

        if (policy === 'skip' && initialCollides) {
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
        let resolvedDestPath = initialDestPath;
        let suffixed = false;

        if (policy === 'auto_suffix' && initialCollides) {
          let selectedCandidate = null;
          for (let attempt = 0; attempt < 16; attempt++) {
            const candidate = await nameAllocator.allocateCandidate(
              resolvedTargetDir,
              target.fileName,
              { rejectSymlinkCandidates: true },
            );
            const candidateCanonical = await canonicalizeVaultPathAsync(
              activeUploadsDir,
              candidate.fullPath,
              {
                realRoot: realUploadsDir,
                verifiedDirs,
              },
            );
            if (!candidateCanonical.ok) {
              if (candidateCanonical.reason === 'outside_vault') {
                throw Object.assign(
                  new Error('Access denied: Path traversal detected'),
                  { httpStatus: 403 },
                );
              }
              if (candidateCanonical.symlinkBlocked) {
                throw Object.assign(
                  new Error('Access denied: symbolic links are not allowed'),
                  { httpStatus: 403 },
                );
              }
              throw (
                candidateCanonical.error ||
                new Error('Failed to verify destination path')
              );
            }
            if (!candidateCanonical.exists) {
              selectedCandidate = candidate;
              break;
            }
          }
          if (!selectedCandidate) {
            throw new Error('Failed to allocate an available destination path');
          }
          finalName = selectedCandidate.fileName;
          resolvedDestPath = selectedCandidate.fullPath;
          suffixed = true;
        }

        if (
          (resolvedTargetDir !== activeUploadsDir &&
            !resolvedTargetDir.startsWith(activeUploadsDir + path.sep)) ||
          !resolvedDestPath.startsWith(activeUploadsDir + path.sep)
        ) {
          throw Object.assign(
            new Error('Access denied: Path traversal detected'),
            { httpStatus: 403 },
          );
        }

        const finalClaimKey = normalizeClaimKey(resolvedDestPath);
        claimedPaths.add(finalClaimKey);
        nameAllocator.reserve(resolvedTargetDir, finalName);

        copyPlans.push({
          item,
          finalName,
          resolvedTargetDir,
          resolvedDestPath,
          destKey: finalClaimKey,
          suffixed,
        });
      }

      // Phase 3: Bounded-concurrent directory creation, copy, and post-copy canonical verification
      const destCopyChains = new Map();
      const executeCopyPlan = async (plan) => {
        await ensureDirCreated(plan.resolvedTargetDir);
        await copyFileFast(plan.item.sourcePath, plan.resolvedDestPath);

        const canonical = await canonicalizeVaultPathAsync(
          activeUploadsDir,
          plan.resolvedDestPath,
          {
            realRoot: realUploadsDir,
            verifiedDirs,
          },
        );
        if (!canonical.ok) {
          await fs.promises.unlink(plan.resolvedDestPath).catch(() => {});
          throw Object.assign(
            new Error('Access denied: symbolic links are not allowed'),
            { httpStatus: 403 },
          );
        }

        const relFromUploads =
          canonical.relFromUploads ||
          path
            .relative(activeUploadsDir, plan.resolvedDestPath)
            .replace(/\\/g, '/');
        const isInsideFolder = relFromUploads.includes('/');
        const topFolder = isInsideFolder ? relFromUploads.split('/')[0] : null;

        return {
          relFromUploads,
          stagedFile: {
            name: plan.finalName,
            originalName: plan.item.fileName,
            relativePath: relFromUploads,
            folder: topFolder,
            size: plan.item.size,
            mimetype: 'application/octet-stream',
            path: `/api/files/${relFromUploads.split('/').map(encodeURIComponent).join('/')}`,
            uploadedAt: Date.now(),
            targeted: Boolean(
              targetedMeta && targetedMeta.recipientIds.length > 0,
            ),
            collisionAction: plan.suffixed ? 'auto_suffix' : policy,
          },
        };
      };

      stagedResults = await mapWithConcurrency(
        copyPlans,
        BATCH_FS_CONCURRENCY,
        (plan) => {
          const prev = destCopyChains.get(plan.destKey);
          if (!prev) {
            const next = executeCopyPlan(plan);
            destCopyChains.set(plan.destKey, next);
            return next;
          }
          const next = prev.catch(() => {}).then(() => executeCopyPlan(plan));
          destCopyChains.set(plan.destKey, next);
          return next;
        },
        { abortOnError: true },
      );
    } catch (err) {
      if (err && err.httpStatus) {
        return res.status(err.httpStatus).json({ error: err.message });
      }
      throw err;
    }

    const stagedFiles = stagedResults.map((entry) => entry.stagedFile);

    if (targetedMeta && stagedResults.length > 0) {
      if (stateStore.setTargetedFile) {
        const stagedRelPaths = [];
        for (const entry of stagedResults) {
          const clonedMeta = {
            recipientIds: [...targetedMeta.recipientIds],
            maxDownloads: targetedMeta.maxDownloads,
            downloadCount: 0,
            expiresAt: targetedMeta.expiresAt,
          };
          stateStore.setTargetedFile(entry.relFromUploads, clonedMeta);
          stagedRelPaths.push(entry.relFromUploads);
        }
        invalidateShareLinksForPaths(stagedRelPaths, {
          caseInsensitive,
        });
      }
      stateStore.save();
    }

    if (stagedFiles.length > 0) {
      if (typeof invalidateCache === 'function') {
        invalidateCache(stagedFiles.map((f) => f.folder).filter(Boolean));
      }
      const senderName =
        (typeof body.sender === 'string' && body.sender.trim().slice(0, 80)) ||
        (typeof getDefaultSenderName === 'function'
          ? getDefaultSenderName()
          : 'Host');
      const senderDeviceId = getClientDeviceId(req);
      broadcastFilesUploaded(stagedFiles, senderName, senderDeviceId);
    }

    return res.json({
      success: true,
      staged: true,
      files: stagedFiles,
      ...(hasExcludePatterns
        ? {
            excludePatternsApplied: true,
            excludedCount: walkState.excludedCount,
          }
        : {}),
      ...(skippedFiles.length > 0 ? { skippedFiles } : {}),
      ...(skippedHidden.length > 0 ? { skippedHidden } : {}),
      ...(skippedSymlinks.length > 0 ? { skippedSymlinks } : {}),
    });
  });

  return router;
}

module.exports = {
  createHostStageRouter,
};
