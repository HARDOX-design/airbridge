'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Transform, pipeline } = require('node:stream');
const {
  compileExcludeMatcher,
  compileGitignoreLayer,
  isGitignored,
} = require('../../server/lib/excludePatterns');
const { createBandwidthLimiter } = require('../../server/lib/bandwidthLimiter');
const {
  createConcurrencyLimiter,
  mapWithConcurrency,
} = require('../../server/lib/concurrency');
const { buildAuthHeaders, parseJsonResponse } = require('./httpHelpers');
const {
  DEFAULT_TRANSFER_MAX_RETRIES,
  DEFAULT_TRANSFER_RETRY_BASE_MS,
  DEFAULT_TRANSFER_RETRY_MAX_MS,
  createAbortError,
  isAbortError,
  isRetryableTransferError,
  normalizeRetryOptions,
  computeRetryDelayMs,
  sleepWithSignal,
} = require('./transferHelpers');
const {
  ABENC2_DEFAULT_CHUNK_SIZE,
  isEncryptedPayloadFilename,
  appendEncryptedExtension,
  createAbenc2EncryptionSession,
  encryptAbenc2FileRange,
  encryptBufferAesGcm,
  createAbenc2StreamEncryptor,
} = require('./e2ee');
const {
  DEFAULT_GIT_CHECK_IGNORE_BATCH_SIZE,
  toPosixPath,
  createGitIgnoreEvaluator,
} = require('./gitIgnore');

const DEFAULT_PARALLEL_THRESHOLD_BYTES = 8 * 1024 * 1024; // 8 MiB
const DEFAULT_PARALLEL_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB
const MAX_PARALLEL_CHUNK_BYTES = 64 * 1024 * 1024; // 64 MiB
const DEFAULT_PARALLEL_CONCURRENCY = 4;
const DEFAULT_FS_CONCURRENCY = 16;
const DEFAULT_SMALL_BATCH_MAX_FILES = 64;
const DEFAULT_SMALL_BATCH_MAX_BYTES = 16 * 1024 * 1024; // 16 MiB
const MIN_THROTTLED_SMALL_BATCH_BYTES = 256 * 1024; // 256 KiB
const DEFAULT_MAX_INFLIGHT_SMALL_BATCHES = 2;
const DEFAULT_STREAM_HIGH_WATER_MARK = 128;
const DEFAULT_CHUNK_MAX_RETRIES = DEFAULT_TRANSFER_MAX_RETRIES;
const DEFAULT_CHUNK_RETRY_BASE_MS = DEFAULT_TRANSFER_RETRY_BASE_MS;
const DEFAULT_CHUNK_RETRY_MAX_MS = DEFAULT_TRANSFER_RETRY_MAX_MS;
const STDIN_RESUME_UNSUPPORTED_ERROR =
  'Cannot use --resume with piped stdin uploads (stdin has no stable file identity or seekable byte offsets). Save stdin to a regular file first, or omit --resume.';

function resolveUploadLimiter(bandwidthLimiter, throttleBytesPerSec) {
  if (bandwidthLimiter) return bandwidthLimiter;
  const rate = Number(throttleBytesPerSec) || 0;
  return rate > 0 ? createBandwidthLimiter(rate) : null;
}

function resolveThrottledSmallBatchMaxBytes(baseMaxBytes, limiter) {
  if (!limiter || limiter.getRate() <= 0) {
    return baseMaxBytes;
  }
  return Math.min(
    baseMaxBytes,
    Math.max(
      MIN_THROTTLED_SMALL_BATCH_BYTES,
      Math.floor(limiter.getRate() * 2),
    ),
  );
}

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function sanitizeStdinFilename(rawName) {
  if (
    rawName === undefined ||
    rawName === null ||
    String(rawName).trim() === ''
  ) {
    const stamp = new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\..+$/, '')
      .replace('T', '-');
    return `stdin-${stamp}.bin`;
  }
  const trimmed = String(rawName).trim();
  if (
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    hasControlChars(trimmed) ||
    trimmed === '.' ||
    trimmed === '..'
  ) {
    throw new Error(`Invalid filename for --name: "${rawName}"`);
  }
  if (trimmed.startsWith('.')) {
    throw new Error(
      `Hidden dot-prefixed filenames are not supported by AirBridge: ${rawName}`,
    );
  }
  return trimmed;
}

function normalizePositiveInt(value, fallback, max = Infinity) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(max, Math.max(1, Math.floor(num)));
}

async function resolveInputTarget(rawInput, cwd, runLimited) {
  const resolved = path.resolve(cwd, rawInput);
  let stat;
  try {
    stat = await runLimited(() => fs.promises.stat(resolved));
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error(`Path not found: ${rawInput}`);
    }
    throw new Error(`Unable to read path "${rawInput}": ${err.message}`);
  }

  const baseName = path.basename(resolved);
  if (stat.isDirectory()) {
    if (baseName.startsWith('.')) {
      throw new Error(
        `Hidden dot-prefixed directories are not supported by AirBridge: ${rawInput}`,
      );
    }
    return { type: 'dir', resolved, baseName, stat };
  }
  if (stat.isFile()) {
    if (baseName.startsWith('.')) {
      throw new Error(
        `Hidden dot-prefixed files are not supported by AirBridge: ${rawInput}`,
      );
    }
    return { type: 'file', resolved, baseName, stat };
  }
  throw new Error(`Unsupported file type: ${rawInput}`);
}

function isPathWithinRoot(targetPath, rootPath) {
  const rel = path.relative(rootPath, targetPath);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function toPosixRelPath(fromDir, toPath) {
  const rel = path.relative(fromDir, toPath);
  if (!rel || rel === '.') return '';
  return rel.split(path.sep).join('/');
}

function isIgnorableFsError(err) {
  return Boolean(
    err &&
    (err.code === 'ENOENT' ||
      err.code === 'EISDIR' ||
      err.code === 'ENOTDIR' ||
      err.code === 'EACCES' ||
      err.code === 'EPERM'),
  );
}

function isPathOrAncestorGitignored(layers, repoRelPosix, targetIsDir) {
  if (!Array.isArray(layers) || layers.length === 0) return false;
  const cleanRel = String(repoRelPosix || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
  if (!cleanRel) return false;

  const segments = cleanRel.split('/');
  for (let i = 1; i < segments.length; i += 1) {
    const ancestorRel = segments.slice(0, i).join('/');
    if (isGitignored(layers, ancestorRel, true)) {
      return true;
    }
  }
  return isGitignored(layers, cleanRel, targetIsDir);
}

/**
 * Bounded-concurrency async generator that yields discovered file records while
 * tracking `skippedHidden`, `skippedSymlinks`, and `excludedCount`.
 *
 * Uses `createConcurrencyLimiter(fsConcurrency)` (default 16) for all
 * `readdir` and `stat` calls and applies backpressure via `highWaterMark`
 * so buffered + in-flight file discoveries stay bounded on slow networks.
 */
async function* walkUploadItems(inputPaths, cwd = process.cwd(), options = {}) {
  if (!Array.isArray(inputPaths) || inputPaths.length === 0) {
    throw new Error('At least one file or folder path is required.');
  }

  const {
    excludePatterns = [],
    git = false,
    gitBin = 'git',
    env = process.env,
    followSymlinks = false,
    signal = null,
    fsConcurrency = DEFAULT_FS_CONCURRENCY,
    highWaterMark = DEFAULT_STREAM_HIGH_WATER_MARK,
    state = null,
    onDiscoveryComplete = null,
  } = options || {};

  const fsLimit = normalizePositiveInt(fsConcurrency, DEFAULT_FS_CONCURRENCY);
  const queueLimit = normalizePositiveInt(
    highWaterMark,
    DEFAULT_STREAM_HIGH_WATER_MARK,
  );
  const gitBatchLimit = Math.min(
    DEFAULT_GIT_CHECK_IGNORE_BATCH_SIZE,
    Math.max(32, queueLimit),
  );
  const excludeMatcher = compileExcludeMatcher(excludePatterns);
  const runLimited = createConcurrencyLimiter(fsLimit);
  const gitEvaluator = git
    ? createGitIgnoreEvaluator({
        gitBin,
        env,
        signal,
        maxBatchSize: gitBatchLimit,
      })
    : null;

  const walkState =
    state && typeof state === 'object'
      ? state
      : {
          skippedHidden: [],
          skippedSymlinks: [],
          skippedSymlinkDetails: [],
          excludedCount: 0,
          discoveredFiles: 0,
          discoveredBytes: 0,
        };
  if (!Array.isArray(walkState.skippedHidden)) walkState.skippedHidden = [];
  if (!Array.isArray(walkState.skippedSymlinks)) walkState.skippedSymlinks = [];
  if (!Array.isArray(walkState.skippedSymlinkDetails)) {
    walkState.skippedSymlinkDetails = [];
  }
  if (!Number.isFinite(walkState.excludedCount)) walkState.excludedCount = 0;
  if (!Number.isFinite(walkState.discoveredFiles)) {
    walkState.discoveredFiles = 0;
  }
  if (!Number.isFinite(walkState.discoveredBytes)) {
    walkState.discoveredBytes = 0;
  }

  function recordSkippedSymlink(relPosix, reason) {
    walkState.skippedSymlinks.push(relPosix);
    walkState.skippedSymlinkDetails.push({ path: relPosix, reason });
  }

  const repoRootCache = new Map();
  const gitignoreLayerCache = new Map();
  const buffer = [];
  let bufferHead = 0;
  const pullWaiters = [];
  const capacityWaiters = [];
  const dirQueue = [];
  const dirWaiters = [];
  const trackedPromises = new Set();

  let inputsFinished = false;
  let activeDirWorkers = 0;
  let inFlightFiles = 0;
  let stopped = false;
  let closed = false;
  let walkError = null;
  let discoveryNotified = false;

  function queueSize() {
    return buffer.length - bufferHead;
  }

  function notifyCapacity() {
    if (stopped || queueSize() + inFlightFiles < queueLimit) {
      while (capacityWaiters.length > 0) {
        const resolve = capacityWaiters.shift();
        resolve();
      }
    }
  }

  function waitForCapacity() {
    if (stopped || queueSize() + inFlightFiles < queueLimit) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      capacityWaiters.push(resolve);
    });
  }

  function wakeDirWaiters() {
    while (
      dirWaiters.length > 0 &&
      (stopped || dirQueue.length > 0 || inputsFinished)
    ) {
      const resolve = dirWaiters.shift();
      resolve();
    }
  }

  function pushItem(item) {
    if (stopped || closed) return;
    walkState.discoveredFiles += 1;
    walkState.discoveredBytes += Number(item.size) || 0;
    if (pullWaiters.length > 0) {
      const waiter = pullWaiters.shift();
      waiter.resolve({ value: item, done: false });
      notifyCapacity();
    } else {
      buffer.push(item);
    }
  }

  function closeQueue() {
    if (closed) return;
    closed = true;
    while (pullWaiters.length > 0) {
      const waiter = pullWaiters.shift();
      if (walkError) {
        waiter.reject(walkError);
      } else {
        waiter.resolve({ value: undefined, done: true });
      }
    }
    notifyCapacity();
    wakeDirWaiters();
  }

  function failWalk(err) {
    if (!walkError) {
      walkError = err;
    }
    stopped = true;
    closeQueue();
  }

  function checkDone() {
    if (stopped || closed) return;
    if (
      inputsFinished &&
      dirQueue.length === 0 &&
      activeDirWorkers === 0 &&
      inFlightFiles === 0
    ) {
      if (!discoveryNotified) {
        discoveryNotified = true;
        if (typeof onDiscoveryComplete === 'function') {
          try {
            onDiscoveryComplete({
              discoveredFiles: walkState.discoveredFiles,
              discoveredBytes: walkState.discoveredBytes,
              skippedHidden: walkState.skippedHidden,
              skippedSymlinks: walkState.skippedSymlinks,
              skippedSymlinkDetails: walkState.skippedSymlinkDetails,
              excludedCount: walkState.excludedCount,
            });
          } catch {
            // Ignore progress/observer callback errors
          }
        }
      }
      closeQueue();
    }
  }

  function track(promise) {
    trackedPromises.add(promise);
    promise.finally(() => {
      trackedPromises.delete(promise);
    });
    return promise;
  }

  function pullItem() {
    if (queueSize() > 0) {
      const item = buffer[bufferHead];
      buffer[bufferHead] = undefined;
      bufferHead += 1;
      if (bufferHead > 64 && bufferHead * 2 >= buffer.length) {
        buffer.splice(0, bufferHead);
        bufferHead = 0;
      }
      notifyCapacity();
      return Promise.resolve({ value: item, done: false });
    }
    if (walkError) {
      return Promise.reject(walkError);
    }
    if (closed) {
      return Promise.resolve({ value: undefined, done: true });
    }
    return new Promise((resolve, reject) => {
      pullWaiters.push({ resolve, reject });
    });
  }

  const onAbort = () => {
    failWalk(createAbortError('Upload cancelled.'));
  };

  if (signal) {
    if (signal.aborted) {
      throw createAbortError('Upload cancelled.');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  function scheduleFileStat(fullPath, relPosix, filename) {
    inFlightFiles += 1;
    const p = runLimited(() => {
      if (stopped) return null;
      return fs.promises.stat(fullPath);
    })
      .then((stat) => {
        inFlightFiles -= 1;
        if (!stopped && stat) {
          pushItem({
            fullPath,
            relativePath: relPosix,
            filename,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
          });
        }
        notifyCapacity();
        checkDone();
      })
      .catch((err) => {
        inFlightFiles -= 1;
        failWalk(err);
      });
    track(p);
  }

  async function readOptionalUtf8File(filePath) {
    if (stopped) return null;
    try {
      const content = await runLimited(() => {
        if (stopped) return null;
        return fs.promises.readFile(filePath, 'utf8');
      });
      if (stopped) return null;
      return typeof content === 'string' ? content : null;
    } catch (err) {
      if (isIgnorableFsError(err)) {
        return null;
      }
      throw err;
    }
  }

  async function resolveGitInfoExcludePaths(repoRoot, dotGitPath, dotGitStat) {
    if (dotGitStat.isDirectory()) {
      return [path.join(dotGitPath, 'info', 'exclude')];
    }
    if (!dotGitStat.isFile()) {
      return [];
    }

    const dotGitContent = await readOptionalUtf8File(dotGitPath);
    if (stopped || !dotGitContent) {
      return [];
    }

    const match = dotGitContent.match(/^\s*gitdir:\s*(.+?)\s*$/m);
    if (!match || !match[1]) {
      return [];
    }

    const resolvedGitDir = path.resolve(repoRoot, match[1].trim());
    const excludePaths = [];

    const commondirContent = await readOptionalUtf8File(
      path.join(resolvedGitDir, 'commondir'),
    );
    if (stopped) return [];
    if (commondirContent && commondirContent.trim()) {
      const commonGitDir = path.resolve(
        resolvedGitDir,
        commondirContent.trim(),
      );
      excludePaths.push(path.join(commonGitDir, 'info', 'exclude'));
    }

    const gitDirExclude = path.join(resolvedGitDir, 'info', 'exclude');
    if (!excludePaths.includes(gitDirExclude)) {
      excludePaths.push(gitDirExclude);
    }
    return excludePaths;
  }

  async function findGitRepoContext(startDir) {
    const visited = [];
    let current = startDir;

    while (!stopped) {
      if (repoRootCache.has(current)) {
        const cached = repoRootCache.get(current);
        for (const dir of visited) {
          repoRootCache.set(dir, cached);
        }
        return cached;
      }

      visited.push(current);
      const dotGitPath = path.join(current, '.git');
      let dotGitStat = null;
      try {
        dotGitStat = await runLimited(() => {
          if (stopped) return null;
          return fs.promises.stat(dotGitPath);
        });
      } catch (err) {
        if (!isIgnorableFsError(err)) {
          throw err;
        }
      }
      if (stopped) return null;

      if (dotGitStat && (dotGitStat.isDirectory() || dotGitStat.isFile())) {
        const infoExcludePaths = await resolveGitInfoExcludePaths(
          current,
          dotGitPath,
          dotGitStat,
        );
        if (stopped) return null;
        const context = {
          repoRoot: current,
          infoExcludePaths,
        };
        for (const dir of visited) {
          repoRootCache.set(dir, context);
        }
        return context;
      }

      const parent = path.dirname(current);
      if (parent === current) {
        for (const dir of visited) {
          repoRootCache.set(dir, null);
        }
        return null;
      }
      current = parent;
    }

    return null;
  }

  async function loadCompiledGitignoreLayer(filePath, baseRelPosix) {
    const cacheKey = `${filePath}\0${baseRelPosix}`;
    if (gitignoreLayerCache.has(cacheKey)) {
      return gitignoreLayerCache.get(cacheKey);
    }

    const content = await readOptionalUtf8File(filePath);
    if (stopped) return null;

    let layer = null;
    if (typeof content === 'string' && content.length > 0) {
      const compiled = compileGitignoreLayer(content, baseRelPosix);
      if (compiled.rules.length > 0) {
        layer = compiled;
      }
    }
    gitignoreLayerCache.set(cacheKey, layer);
    return layer;
  }

  async function loadAncestorGitignoreLayers(
    repoContext,
    upToDir,
    includeUpToDirGitignore,
  ) {
    if (!repoContext || stopped) return [];
    const layers = [];

    for (const infoExcludePath of repoContext.infoExcludePaths) {
      if (stopped) return [];
      const layer = await loadCompiledGitignoreLayer(infoExcludePath, '');
      if (stopped) return [];
      if (layer) {
        layers.push(layer);
      }
    }

    const relToUpTo = toPosixRelPath(repoContext.repoRoot, upToDir);
    const segments = relToUpTo ? relToUpTo.split('/') : [];
    const maxDepth = includeUpToDirGitignore
      ? segments.length
      : segments.length - 1;

    let currentDir = repoContext.repoRoot;
    for (let depth = 0; depth <= maxDepth; depth += 1) {
      if (stopped) return [];
      if (depth > 0) {
        currentDir = path.join(currentDir, segments[depth - 1]);
      }
      const baseRelPosix =
        depth === 0 ? '' : segments.slice(0, depth).join('/');
      const layer = await loadCompiledGitignoreLayer(
        path.join(currentDir, '.gitignore'),
        baseRelPosix,
      );
      if (stopped) return [];
      if (layer) {
        layers.push(layer);
      }
    }

    return layers;
  }

  async function loadNativeFallbackForDir(dirPath, defaultRelPrefix) {
    const repoContext = await findGitRepoContext(dirPath);
    if (stopped) {
      return { gitRelPrefix: defaultRelPrefix, layers: [] };
    }
    if (repoContext) {
      const gitRelPrefix = toPosixRelPath(repoContext.repoRoot, dirPath);
      const layers = await loadAncestorGitignoreLayers(
        repoContext,
        dirPath,
        true,
      );
      return { gitRelPrefix, layers };
    }
    const localLayer = await loadCompiledGitignoreLayer(
      path.join(dirPath, '.gitignore'),
      defaultRelPrefix,
    );
    return {
      gitRelPrefix: defaultRelPrefix,
      layers: localLayer ? [localLayer] : [],
    };
  }
  async function processDirectory(task) {
    if (stopped) return;
    await waitForCapacity();
    if (stopped) return;

    const entries = await runLimited(() => {
      if (stopped) return null;
      return fs.promises.readdir(task.dirPath, { withFileTypes: true });
    });
    if (stopped || !entries) return;

    entries.sort((a, b) => a.name.localeCompare(b.name));

    let useGitCli = Boolean(
      git &&
      task.useGitCli &&
      task.repoRoot &&
      task.repoRootReal &&
      gitEvaluator &&
      gitEvaluator.isAvailable(),
    );

    let activeGitRelPrefix =
      typeof task.gitRelPrefix === 'string'
        ? task.gitRelPrefix
        : task.withinRootPrefix;
    let activeGitignoreLayers = task.gitignoreLayers || [];

    if (git && !useGitCli) {
      if (task.useGitCli && !task.nativeFallbackInitialized) {
        const nativeInfo = await loadNativeFallbackForDir(
          task.dirPath,
          task.withinRootPrefix,
        );
        if (stopped) return;
        activeGitignoreLayers = nativeInfo.layers;
        activeGitRelPrefix = nativeInfo.gitRelPrefix;
      } else {
        const gitignoreEntry = entries.find((e) => e.name === '.gitignore');
        if (gitignoreEntry && gitignoreEntry.isFile()) {
          const localLayer = await loadCompiledGitignoreLayer(
            path.join(task.dirPath, '.gitignore'),
            activeGitRelPrefix,
          );
          if (stopped) return;
          if (localLayer) {
            activeGitignoreLayers = [...activeGitignoreLayers, localLayer];
          }
        }
      }
    }

    const candidates = [];
    for (const entry of entries) {
      if (stopped) return;

      if (entry.name.startsWith('.')) {
        walkState.skippedHidden.push(`${task.prefixPosix}/${entry.name}`);
        continue;
      }

      const fullPath = path.join(task.dirPath, entry.name);
      const relPosix = `${task.prefixPosix}/${entry.name}`;
      const relWithinRoot = task.withinRootPrefix
        ? `${task.withinRootPrefix}/${entry.name}`
        : entry.name;
      const gitRelPath = activeGitRelPrefix
        ? `${activeGitRelPrefix}/${entry.name}`
        : entry.name;

      if (entry.isSymbolicLink()) {
        if (!followSymlinks) {
          recordSkippedSymlink(relPosix, 'not_followed');
          continue;
        }

        let realTarget = null;
        let realpathError = null;
        try {
          realTarget = await runLimited(() => {
            if (stopped) return null;
            return fs.promises.realpath(fullPath);
          });
        } catch (err) {
          realpathError = err;
          realTarget = null;
        }
        if (stopped) return;
        if (!realTarget) {
          recordSkippedSymlink(
            relPosix,
            realpathError && realpathError.code === 'ELOOP'
              ? 'cycle'
              : 'broken',
          );
          continue;
        }
        if (
          !task.rootRealPath ||
          !isPathWithinRoot(realTarget, task.rootRealPath)
        ) {
          recordSkippedSymlink(relPosix, 'outside_root');
          continue;
        }

        let targetStat = null;
        try {
          targetStat = await runLimited(() => {
            if (stopped) return null;
            return fs.promises.stat(realTarget);
          });
        } catch {
          targetStat = null;
        }
        if (stopped) return;
        if (!targetStat) {
          recordSkippedSymlink(relPosix, 'broken');
          continue;
        }
        if (!targetStat.isDirectory() && !targetStat.isFile()) {
          recordSkippedSymlink(relPosix, 'unsupported_target');
          continue;
        }

        const isDir = targetStat.isDirectory();
        if (
          isDir &&
          task.visitedRealDirs &&
          task.visitedRealDirs.has(realTarget)
        ) {
          recordSkippedSymlink(relPosix, 'cycle');
          continue;
        }

        if (
          excludeMatcher &&
          !excludeMatcher.isEmpty &&
          excludeMatcher.isExcluded(relPosix, entry.name, isDir, relWithinRoot)
        ) {
          walkState.excludedCount += 1;
          continue;
        }

        candidates.push({
          entry,
          fullPath,
          realTarget,
          targetStat,
          isSymlink: true,
          isDir,
          relPosix,
          relWithinRoot,
          gitRelPath,
        });
        continue;
      }

      const isDir = entry.isDirectory();
      const isFile = entry.isFile();
      if (!isDir && !isFile) {
        continue;
      }

      if (
        excludeMatcher &&
        !excludeMatcher.isEmpty &&
        excludeMatcher.isExcluded(relPosix, entry.name, isDir, relWithinRoot)
      ) {
        walkState.excludedCount += 1;
        continue;
      }

      candidates.push({
        entry,
        fullPath,
        realTarget: null,
        targetStat: null,
        isSymlink: false,
        isDir,
        relPosix,
        relWithinRoot,
        gitRelPath,
      });
    }

    const subdirs = [];

    async function emitCandidate(cand, candUseGitCli, candGitRelPath) {
      if (cand.isSymlink) {
        if (cand.isDir) {
          const nextVisited = new Set(task.visitedRealDirs);
          nextVisited.add(cand.realTarget);
          subdirs.push({
            dirPath: cand.realTarget,
            currentRealDir: cand.realTarget,
            prefixPosix: cand.relPosix,
            withinRootPrefix: cand.relWithinRoot,
            gitRelPrefix: candGitRelPath,
            rootRealPath: task.rootRealPath,
            visitedRealDirs: nextVisited,
            gitignoreLayers: candUseGitCli ? [] : activeGitignoreLayers,
            useGitCli: candUseGitCli,
            repoRoot: candUseGitCli ? task.repoRoot : null,
            repoRootReal: candUseGitCli ? task.repoRootReal : null,
            nativeFallbackInitialized: !candUseGitCli,
          });
        } else {
          await waitForCapacity();
          if (stopped) return;
          pushItem({
            fullPath: cand.realTarget,
            relativePath: cand.relPosix,
            filename: cand.entry.name,
            size: cand.targetStat.size,
            mtimeMs: cand.targetStat.mtimeMs,
          });
        }
        return;
      }

      if (cand.isDir) {
        const childRealDir = task.currentRealDir
          ? path.join(task.currentRealDir, cand.entry.name)
          : cand.fullPath;
        const nextVisited = followSymlinks
          ? new Set(task.visitedRealDirs)
          : null;
        if (nextVisited) {
          nextVisited.add(childRealDir);
        }
        subdirs.push({
          dirPath: cand.fullPath,
          currentRealDir: childRealDir,
          prefixPosix: cand.relPosix,
          withinRootPrefix: cand.relWithinRoot,
          gitRelPrefix: candGitRelPath,
          rootRealPath: task.rootRealPath,
          visitedRealDirs: nextVisited,
          gitignoreLayers: candUseGitCli ? [] : activeGitignoreLayers,
          useGitCli: candUseGitCli,
          repoRoot: candUseGitCli ? task.repoRoot : null,
          repoRootReal: candUseGitCli ? task.repoRootReal : null,
          nativeFallbackInitialized: !candUseGitCli,
        });
      } else {
        await waitForCapacity();
        if (stopped) return;
        scheduleFileStat(cand.fullPath, cand.relPosix, cand.entry.name);
      }
    }

    if (git && useGitCli && candidates.length > 0) {
      let fallbackLoaded = false;
      const baseRealDir = task.currentRealDir || task.dirPath;

      for (let i = 0; i < candidates.length; i += gitBatchLimit) {
        if (stopped) return;
        await waitForCapacity();
        if (stopped) return;

        const chunk = candidates.slice(i, i + gitBatchLimit);
        let ignoredSet = null;

        if (useGitCli) {
          const chunkRelPaths = [];
          const candRepoRels = chunk.map((cand) => {
            const candidateRealPath = path.join(baseRealDir, cand.entry.name);
            if (!isPathWithinRoot(candidateRealPath, task.repoRootReal)) {
              return null;
            }
            const repoRel = toPosixPath(
              path.relative(task.repoRootReal, candidateRealPath),
            );
            if (repoRel && repoRel !== '.') {
              chunkRelPaths.push(repoRel);
              return repoRel;
            }
            return null;
          });

          if (chunkRelPaths.length > 0) {
            ignoredSet = await gitEvaluator.checkIgnoredBatch(
              task.repoRoot,
              chunkRelPaths,
            );
            if (stopped) return;
          } else {
            ignoredSet = new Set();
          }

          if (ignoredSet !== null) {
            for (let j = 0; j < chunk.length; j += 1) {
              if (stopped) return;
              const cand = chunk[j];
              const repoRel = candRepoRels[j];
              if (repoRel && ignoredSet.has(repoRel)) {
                walkState.excludedCount += 1;
                continue;
              }
              await emitCandidate(cand, true, repoRel || cand.gitRelPath);
            }
            continue;
          }

          // git check-ignore returned an environment/fatal error: switch to native fallback
          useGitCli = false;
        }

        if (!fallbackLoaded) {
          const nativeInfo = await loadNativeFallbackForDir(
            task.dirPath,
            task.withinRootPrefix,
          );
          if (stopped) return;
          activeGitignoreLayers = nativeInfo.layers;
          activeGitRelPrefix = nativeInfo.gitRelPrefix;
          fallbackLoaded = true;
        }

        for (const cand of chunk) {
          if (stopped) return;
          const relForFallback = activeGitRelPrefix
            ? `${activeGitRelPrefix}/${cand.entry.name}`
            : cand.entry.name;
          if (
            activeGitignoreLayers.length > 0 &&
            isGitignored(activeGitignoreLayers, relForFallback, cand.isDir)
          ) {
            walkState.excludedCount += 1;
            continue;
          }
          await emitCandidate(cand, false, relForFallback);
        }
      }
    } else {
      for (const cand of candidates) {
        if (stopped) return;
        if (
          git &&
          activeGitignoreLayers.length > 0 &&
          isGitignored(activeGitignoreLayers, cand.gitRelPath, cand.isDir)
        ) {
          walkState.excludedCount += 1;
          continue;
        }
        await emitCandidate(cand, false, cand.gitRelPath);
      }
    }

    // Push subdirectories in reverse sorted order so LIFO pop visits them in sorted DFS order
    for (let i = subdirs.length - 1; i >= 0; i -= 1) {
      dirQueue.push(subdirs[i]);
    }
    if (subdirs.length > 0) {
      wakeDirWaiters();
    }
  }

  async function dirWorkerLoop() {
    while (!stopped) {
      if (dirQueue.length === 0) {
        if (inputsFinished) {
          if (activeDirWorkers === 0) {
            wakeDirWaiters();
            break;
          }
        }
        await new Promise((resolve) => {
          dirWaiters.push(resolve);
        });
        if (stopped) break;
        if (dirQueue.length === 0 && inputsFinished && activeDirWorkers === 0) {
          break;
        }
        continue;
      }

      const task = dirQueue.pop();
      activeDirWorkers += 1;
      try {
        await processDirectory(task);
      } catch (err) {
        failWalk(err);
        break;
      } finally {
        activeDirWorkers -= 1;
        if (dirQueue.length === 0 && inputsFinished && activeDirWorkers === 0) {
          wakeDirWaiters();
        }
        checkDone();
      }
    }
  }

  async function seedInputs() {
    try {
      const resolvedTargets = [];
      for (const rawInput of inputPaths) {
        if (stopped) return;
        const target = await resolveInputTarget(rawInput, cwd, runLimited);
        if (stopped) return;

        const isDir = target.type === 'dir';
        if (
          !excludeMatcher.isEmpty &&
          excludeMatcher.isExcluded(
            target.baseName,
            target.baseName,
            isDir,
            target.baseName,
          )
        ) {
          walkState.excludedCount += 1;
          continue;
        }
        resolvedTargets.push(target);
      }

      if (!git) {
        for (const target of resolvedTargets) {
          if (stopped) return;
          if (target.type === 'dir') {
            const rootRealPath = followSymlinks
              ? await runLimited(() => {
                  if (stopped) return null;
                  return fs.promises.realpath(target.resolved);
                })
              : null;
            if (stopped) return;
            dirQueue.push({
              dirPath: target.resolved,
              currentRealDir: rootRealPath || target.resolved,
              prefixPosix: target.baseName,
              withinRootPrefix: '',
              rootRealPath,
              visitedRealDirs: rootRealPath ? new Set([rootRealPath]) : null,
              gitignoreLayers: [],
              useGitCli: false,
              repoRoot: null,
              repoRootReal: null,
            });
            wakeDirWaiters();
          } else if (target.type === 'file') {
            await waitForCapacity();
            if (stopped) return;
            pushItem({
              fullPath: target.resolved,
              relativePath: target.baseName,
              filename: target.baseName,
              size: target.stat.size,
              mtimeMs: target.stat.mtimeMs,
            });
          }
        }
      } else {
        // Probe Git repository root per target and group by repository root
        const repoGroups = new Map();
        const fallbackEntries = [];

        for (const target of resolvedTargets) {
          if (stopped) return;
          const targetRealPath = await runLimited(() => {
            if (stopped) return null;
            return fs.promises.realpath(target.resolved);
          });
          if (stopped) return;
          const effectiveRealPath = targetRealPath || target.resolved;
          const probeDir =
            target.type === 'dir'
              ? effectiveRealPath
              : path.dirname(effectiveRealPath);
          const repoInfo = await gitEvaluator.probeRepoRoot(probeDir);
          if (stopped) return;

          if (
            repoInfo &&
            isPathWithinRoot(effectiveRealPath, repoInfo.repoRootReal)
          ) {
            const groupKey = repoInfo.repoRootReal;
            let group = repoGroups.get(groupKey);
            if (!group) {
              group = { repoInfo, entries: [] };
              repoGroups.set(groupKey, group);
            }
            group.entries.push({ target, targetRealPath: effectiveRealPath });
          } else {
            fallbackEntries.push({ target, targetRealPath: effectiveRealPath });
          }
        }

        for (const group of repoGroups.values()) {
          if (stopped) return;
          const { repoInfo, entries } = group;
          const batchRelPaths = [];
          const entryRepoRels = entries.map(({ targetRealPath }) => {
            const rel = toPosixPath(
              path.relative(repoInfo.repoRootReal, targetRealPath),
            );
            if (rel && rel !== '.') {
              batchRelPaths.push(rel);
              return rel;
            }
            return '';
          });

          let ignoredSet = new Set();
          if (batchRelPaths.length > 0) {
            ignoredSet = await gitEvaluator.checkIgnoredBatch(
              repoInfo.repoRoot,
              batchRelPaths,
            );
            if (stopped) return;
          }

          if (ignoredSet === null) {
            fallbackEntries.push(...entries);
            continue;
          }

          for (let i = 0; i < entries.length; i += 1) {
            if (stopped) return;
            const { target, targetRealPath } = entries[i];
            const repoRel = entryRepoRels[i];
            if (repoRel && ignoredSet.has(repoRel)) {
              walkState.excludedCount += 1;
              continue;
            }
            if (target.type === 'dir') {
              const rootRealPath = followSymlinks ? targetRealPath : null;
              dirQueue.push({
                dirPath: target.resolved,
                currentRealDir: targetRealPath,
                prefixPosix: target.baseName,
                withinRootPrefix: '',
                gitRelPrefix: repoRel,
                rootRealPath,
                visitedRealDirs: rootRealPath ? new Set([rootRealPath]) : null,
                gitignoreLayers: [],
                useGitCli: true,
                repoRoot: repoInfo.repoRoot,
                repoRootReal: repoInfo.repoRootReal,
                nativeFallbackInitialized: false,
              });
              wakeDirWaiters();
            } else if (target.type === 'file') {
              await waitForCapacity();
              if (stopped) return;
              pushItem({
                fullPath: target.resolved,
                relativePath: target.baseName,
                filename: target.baseName,
                size: target.stat.size,
                mtimeMs: target.stat.mtimeMs,
              });
            }
          }
        }

        for (const { target, targetRealPath } of fallbackEntries) {
          if (stopped) return;
          if (target.type === 'dir') {
            let gitRelPrefix = '';
            let ancestorGitignoreLayers = [];
            const repoContext = await findGitRepoContext(target.resolved);
            if (stopped) return;
            if (repoContext) {
              gitRelPrefix = toPosixRelPath(
                repoContext.repoRoot,
                target.resolved,
              );
              ancestorGitignoreLayers = await loadAncestorGitignoreLayers(
                repoContext,
                target.resolved,
                false,
              );
              if (stopped) return;
              if (
                gitRelPrefix &&
                isPathOrAncestorGitignored(
                  ancestorGitignoreLayers,
                  gitRelPrefix,
                  true,
                )
              ) {
                walkState.excludedCount += 1;
                continue;
              }
            }

            const rootRealPath = followSymlinks ? targetRealPath : null;
            dirQueue.push({
              dirPath: target.resolved,
              currentRealDir: targetRealPath,
              prefixPosix: target.baseName,
              withinRootPrefix: '',
              gitRelPrefix,
              rootRealPath,
              visitedRealDirs: rootRealPath ? new Set([rootRealPath]) : null,
              gitignoreLayers: ancestorGitignoreLayers,
              useGitCli: false,
              repoRoot: null,
              repoRootReal: null,
              nativeFallbackInitialized: true,
            });
            wakeDirWaiters();
          } else if (target.type === 'file') {
            const parentDir = path.dirname(target.resolved);
            const repoContext = await findGitRepoContext(parentDir);
            if (stopped) return;
            if (repoContext) {
              const repoRelPosix = toPosixRelPath(
                repoContext.repoRoot,
                target.resolved,
              );
              const ancestorGitignoreLayers = await loadAncestorGitignoreLayers(
                repoContext,
                parentDir,
                true,
              );
              if (stopped) return;
              if (
                isPathOrAncestorGitignored(
                  ancestorGitignoreLayers,
                  repoRelPosix,
                  false,
                )
              ) {
                walkState.excludedCount += 1;
                continue;
              }
            }

            await waitForCapacity();
            if (stopped) return;
            pushItem({
              fullPath: target.resolved,
              relativePath: target.baseName,
              filename: target.baseName,
              size: target.stat.size,
              mtimeMs: target.stat.mtimeMs,
            });
          }
        }
      }

      inputsFinished = true;
      wakeDirWaiters();
      checkDone();
    } catch (err) {
      failWalk(err);
    }
  }

  const workerPromises = [];
  for (let i = 0; i < fsLimit; i += 1) {
    workerPromises.push(track(dirWorkerLoop()));
  }
  const seedPromise = track(seedInputs());

  try {
    while (true) {
      const next = await pullItem();
      if (next.done) break;
      yield next.value;
    }
    if (walkError) {
      throw walkError;
    }
  } finally {
    stopped = true;
    closeQueue();
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
    if (gitEvaluator) {
      await gitEvaluator.dispose();
    }
    await Promise.allSettled([
      seedPromise,
      ...workerPromises,
      ...Array.from(trackedPromises),
    ]);
  }
}

function generateTransferFileId({
  sender = os.hostname(),
  relativePath = '',
  fileSize = 0,
  mtimeMs = 0,
  chunkSize = DEFAULT_PARALLEL_CHUNK_BYTES,
} = {}) {
  const normalizedRelPath = String(relativePath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  const senderIdentity = String(sender || os.hostname());
  const normalizedSize = Math.max(0, Number(fileSize) || 0);
  const normalizedMtime = Number.isFinite(Number(mtimeMs))
    ? Number(mtimeMs)
    : 0;
  const normalizedChunkSize = Math.max(1, Math.floor(Number(chunkSize) || 1));
  const fingerprint = [
    'ab-cli-v1',
    senderIdentity,
    normalizedRelPath,
    String(normalizedSize),
    String(normalizedMtime),
    String(normalizedChunkSize),
  ].join('\u001f');
  const digest = crypto
    .createHash('sha256')
    .update(fingerprint)
    .digest('hex')
    .slice(0, 32);
  return `cli_${digest}`;
}

function isRetryableChunkError(err, signal) {
  return isRetryableTransferError(err, signal);
}

async function fetchParallelUploadStatus({
  baseUrl,
  fileId,
  pin = null,
  fetchImpl = fetch,
  signal = null,
}) {
  if (!fileId) return null;
  if (signal && signal.aborted) {
    throw createAbortError('Upload cancelled.');
  }
  const headers = buildAuthHeaders(pin);
  try {
    const response = await fetchImpl(
      `${baseUrl}/api/upload-parallel/${encodeURIComponent(fileId)}/status`,
      {
        method: 'GET',
        headers,
        ...(signal ? { signal } : {}),
      },
    );
    if (!response || !response.ok) {
      return null;
    }
    let data = null;
    if (typeof response.json === 'function') {
      data = await response.json().catch(() => null);
    } else if (typeof response.text === 'function') {
      const text = await response.text().catch(() => '');
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
    }
    if (!data || typeof data !== 'object') return null;
    return {
      exists: Boolean(data.exists),
      completed: Boolean(data.completed),
      aborted: Boolean(data.aborted),
      receivedChunks: Array.isArray(data.receivedChunks)
        ? data.receivedChunks
        : [],
      totalChunks: Number(data.totalChunks) || 0,
      chunkSize: Number(data.chunkSize) || 0,
      fileSize: typeof data.fileSize === 'number' ? data.fileSize : null,
      paused: Boolean(data.paused),
      pausedAt: typeof data.pausedAt === 'number' ? data.pausedAt : null,
      file: data.file || null,
    };
  } catch (err) {
    if (isAbortError(err, signal)) {
      throw createAbortError('Upload cancelled.');
    }
    return null;
  }
}

async function pauseParallelUpload({
  baseUrl,
  fileId,
  pin = null,
  fetchImpl = fetch,
}) {
  if (!fileId) return;
  const headers = buildAuthHeaders(pin, {
    'Content-Type': 'application/json',
  });
  try {
    await fetchImpl(
      `${baseUrl}/api/upload-parallel/${encodeURIComponent(fileId)}/pause`,
      {
        method: 'POST',
        headers,
      },
    );
  } catch {
    // Best-effort pause notification; chunks remain on server until idle timeout.
  }
}

async function abortParallelUpload({
  baseUrl,
  fileId,
  pin = null,
  fetchImpl = fetch,
}) {
  if (!fileId) return;
  const headers = buildAuthHeaders(pin, {
    'Content-Type': 'application/json',
  });
  try {
    await fetchImpl(`${baseUrl}/api/upload-parallel/abort`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ fileId }),
    });
  } catch {
    // Best-effort abort cleanup
  }
}

async function computeFileSha256(filePath, signal = null) {
  if (signal && signal.aborted) {
    throw createAbortError('Upload cancelled.');
  }
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath);
  try {
    for await (const chunk of stream) {
      if (signal && signal.aborted) {
        stream.destroy();
        throw createAbortError('Upload cancelled.');
      }
      hash.update(chunk);
    }
  } catch (err) {
    if (isAbortError(err, signal)) {
      throw createAbortError('Upload cancelled.');
    }
    throw err;
  }
  return hash.digest('hex');
}

async function computeBlobSha256(blob, signal = null) {
  if (signal && signal.aborted) {
    throw createAbortError('Upload cancelled.');
  }
  const hash = crypto.createHash('sha256');
  if (blob && typeof blob.stream === 'function') {
    const readable = Readable.fromWeb(blob.stream());
    try {
      for await (const chunk of readable) {
        if (signal && signal.aborted) {
          readable.destroy();
          throw createAbortError('Upload cancelled.');
        }
        hash.update(chunk);
      }
    } catch (err) {
      if (isAbortError(err, signal)) {
        throw createAbortError('Upload cancelled.');
      }
      throw err;
    }
    return hash.digest('hex');
  }
  const buf = Buffer.from(await blob.arrayBuffer());
  if (signal && signal.aborted) {
    throw createAbortError('Upload cancelled.');
  }
  hash.update(buf);
  return hash.digest('hex');
}

async function computeAbenc2SessionSha256(fh, session, signal = null) {
  const hash = crypto.createHash('sha256');
  hash.update(session.prefixBytes);
  const prefixLen = session.prefixBytes.length;
  for (let frameIdx = 0; frameIdx < session.numDataChunks; frameIdx += 1) {
    if (signal && signal.aborted) {
      throw createAbortError('Upload cancelled.');
    }
    const rangeStart = prefixLen + frameIdx * session.encryptedFrameSize;
    const rangeEnd = Math.min(
      session.totalEncryptedSize,
      rangeStart + session.encryptedFrameSize,
    );
    const frameBuf = await encryptAbenc2FileRange(
      fh,
      session,
      rangeStart,
      rangeEnd,
    );
    hash.update(frameBuf);
  }
  return hash.digest('hex');
}

function augmentUploadChecksumError(err) {
  if (
    err &&
    err.statusCode === 400 &&
    typeof err.message === 'string' &&
    /checksum mismatch/i.test(err.message)
  ) {
    err.code = 'ECHECKSUM';
    if (!/--no-verify/i.test(err.message)) {
      err.message = `${err.message}. Retry the upload or pass --no-verify to skip SHA-256 verification.`;
    }
  }
  return err;
}

async function encryptFileToBlob(fullPath, options) {
  const {
    name,
    plainFileSize,
    passphrase,
    abencChunkSize = ABENC2_DEFAULT_CHUNK_SIZE,
    computeSha256 = false,
    signal = null,
  } = options;

  const session = await createAbenc2EncryptionSession({
    name,
    plainFileSize: Math.max(0, Number(plainFileSize) || 0),
    passphrase,
    plaintextChunkSize: abencChunkSize,
  });

  let fh = null;
  try {
    fh = await fs.promises.open(fullPath, 'r');
    const parts = [session.prefixBytes];
    const hash = computeSha256 ? crypto.createHash('sha256') : null;
    if (hash) {
      hash.update(session.prefixBytes);
    }
    const prefixLen = session.prefixBytes.length;
    for (let frameIdx = 0; frameIdx < session.numDataChunks; frameIdx += 1) {
      if (signal && signal.aborted) {
        throw createAbortError('Upload cancelled.');
      }
      const rangeStart = prefixLen + frameIdx * session.encryptedFrameSize;
      const rangeEnd = Math.min(
        session.totalEncryptedSize,
        rangeStart + session.encryptedFrameSize,
      );
      const frameBuf = await encryptAbenc2FileRange(
        fh,
        session,
        rangeStart,
        rangeEnd,
      );
      if (hash) {
        hash.update(frameBuf);
      }
      parts.push(frameBuf);
    }
    return {
      blob: new Blob(parts, { type: 'application/octet-stream' }),
      size: session.totalEncryptedSize,
      filename: session.encryptedName,
      ...(hash ? { sha256: hash.digest('hex') } : {}),
    };
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}

async function uploadFileParallel(options) {
  const {
    baseUrl,
    item,
    recipients = [],
    sender = os.hostname(),
    pin = null,
    chunkSizeBytes = DEFAULT_PARALLEL_CHUNK_BYTES,
    concurrency = DEFAULT_PARALLEL_CONCURRENCY,
    fetchImpl = fetch,
    signal = null,
    onChunkBytes = null,
    onResumedBytes = null,
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
    encrypt = false,
    passphrase = null,
    abencChunkSize = ABENC2_DEFAULT_CHUNK_SIZE,
    resume = false,
    verify = true,
    maxChunkRetries = DEFAULT_CHUNK_MAX_RETRIES,
    retryBaseDelayMs = DEFAULT_CHUNK_RETRY_BASE_MS,
    retryMaxDelayMs = DEFAULT_CHUNK_RETRY_MAX_MS,
  } = options;

  const limiter = resolveUploadLimiter(bandwidthLimiter, throttleBytesPerSec);
  let chunkSize = Math.max(
    1,
    Math.min(
      MAX_PARALLEL_CHUNK_BYTES,
      Math.floor(Number(chunkSizeBytes) || DEFAULT_PARALLEL_CHUNK_BYTES),
    ),
  );
  if (
    limiter &&
    limiter.getRate() > 0 &&
    options.chunkSizeBytes === undefined
  ) {
    chunkSize = Math.min(
      chunkSize,
      Math.max(64 * 1024, Math.floor(limiter.getRate() / 2)),
    );
  }

  const shouldEncrypt = Boolean(
    encrypt &&
    !item.alreadyEncrypted &&
    !isEncryptedPayloadFilename(item.filename),
  );
  if (resume && shouldEncrypt) {
    throw new Error(
      'Cannot combine --resume with --encrypt (each ABENC2 encryption session uses a fresh random salt and nonce prefix). Omit --resume to upload a fresh encrypted payload.',
    );
  }
  const encryptionSession = shouldEncrypt
    ? await createAbenc2EncryptionSession({
        name: item.filename,
        plainFileSize: Math.max(0, Number(item.size) || 0),
        passphrase,
        plaintextChunkSize: abencChunkSize,
      })
    : null;
  const uploadFilename = encryptionSession
    ? encryptionSession.encryptedName
    : item.filename;
  const uploadRelativePath = encryptionSession
    ? appendEncryptedExtension(item.relativePath)
    : item.relativePath;
  const totalSize = encryptionSession
    ? encryptionSession.totalEncryptedSize
    : Math.max(0, Number(item.size) || 0);
  const totalChunks = Math.max(1, Math.ceil(totalSize / chunkSize));
  const maxRetries = Math.max(
    0,
    Math.floor(
      Number.isFinite(Number(maxChunkRetries))
        ? Number(maxChunkRetries)
        : DEFAULT_CHUNK_MAX_RETRIES,
    ),
  );
  const retryBaseMs = Math.max(
    0,
    Number.isFinite(Number(retryBaseDelayMs))
      ? Number(retryBaseDelayMs)
      : DEFAULT_CHUNK_RETRY_BASE_MS,
  );
  const retryMaxMs = Math.max(
    retryBaseMs,
    Number.isFinite(Number(retryMaxDelayMs))
      ? Number(retryMaxDelayMs)
      : DEFAULT_CHUNK_RETRY_MAX_MS,
  );
  const senderName = sender || os.hostname();
  const hasRecipients = Array.isArray(recipients) && recipients.length > 0;
  const recipientsJson = hasRecipients ? JSON.stringify(recipients) : null;

  const headers = buildAuthHeaders(pin);

  const workerAbortController = new AbortController();
  const onExternalAbort = () => {
    workerAbortController.abort();
  };
  if (signal) {
    if (signal.aborted) {
      workerAbortController.abort();
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  let fh = null;
  let fileId = null;
  let cursor = 0;
  let firstError = null;
  let completedFile = null;
  let anyChunkSent = false;
  let resumedBytes = 0;

  try {
    if (workerAbortController.signal.aborted) {
      throw createAbortError('Upload cancelled.');
    }

    fh = await fs.promises.open(item.fullPath, 'r');

    let resolvedMtimeMs = item.mtimeMs;
    if (
      resolvedMtimeMs === undefined ||
      resolvedMtimeMs === null ||
      !Number.isFinite(Number(resolvedMtimeMs))
    ) {
      const st = await fh.stat();
      resolvedMtimeMs = st.mtimeMs;
    }
    const normalizedMtimeMs = normalizeValidMtimeMs(resolvedMtimeMs);

    if (resume) {
      fileId = generateTransferFileId({
        sender: senderName,
        relativePath: item.relativePath || item.filename,
        fileSize: totalSize,
        mtimeMs: resolvedMtimeMs,
        chunkSize,
      });
    } else {
      fileId = `cli_${crypto.randomBytes(12).toString('hex')}`;
    }

    const receivedSet = new Set();
    if (resume) {
      const status = await fetchParallelUploadStatus({
        baseUrl,
        fileId,
        pin,
        fetchImpl,
        signal: workerAbortController.signal,
      });

      if (status && status.completed && status.file) {
        if (totalSize > 0 && typeof onResumedBytes === 'function') {
          onResumedBytes(totalSize, item.relativePath);
        }
        return {
          ...status.file,
          resumed: true,
        };
      }

      if (status && status.aborted) {
        fileId = `${fileId}_${crypto.randomBytes(4).toString('hex')}`;
      } else if (status && status.exists && !status.completed) {
        const compatible =
          status.totalChunks === totalChunks &&
          status.chunkSize === chunkSize &&
          (status.fileSize === null || status.fileSize === totalSize);
        if (compatible) {
          for (const idx of status.receivedChunks) {
            if (
              Number.isInteger(idx) &&
              idx >= 0 &&
              idx < totalChunks &&
              !receivedSet.has(idx)
            ) {
              receivedSet.add(idx);
              resumedBytes += Math.max(
                0,
                Math.min(chunkSize, totalSize - idx * chunkSize),
              );
            }
          }
          if (receivedSet.size > 0) {
            anyChunkSent = true;
            if (resumedBytes > 0 && typeof onResumedBytes === 'function') {
              onResumedBytes(resumedBytes, item.relativePath);
            }
          }
        } else {
          // Server has an active transfer with incompatible dimensions; start fresh.
          fileId = `${fileId}_${crypto.randomBytes(4).toString('hex')}`;
        }
      }
    }

    let expectedSha256 = null;
    if (verify) {
      expectedSha256 = encryptionSession
        ? await computeAbenc2SessionSha256(
            fh,
            encryptionSession,
            workerAbortController.signal,
          )
        : await computeFileSha256(item.fullPath, workerAbortController.signal);
    }

    const remainingIndices = [];
    for (let i = 0; i < totalChunks; i += 1) {
      if (!receivedSet.has(i)) {
        remainingIndices.push(i);
      }
    }
    // If all chunks were already persisted but not finalized yet, re-send the last chunk.
    if (remainingIndices.length === 0) {
      remainingIndices.push(totalChunks - 1);
    }

    const workerCount = Math.min(
      Math.max(
        1,
        Math.floor(Number(concurrency) || DEFAULT_PARALLEL_CONCURRENCY),
      ),
      remainingIndices.length,
    );

    async function runWorker() {
      while (true) {
        if (firstError || workerAbortController.signal.aborted) return;
        if (cursor >= remainingIndices.length) return;
        const cIndex = remainingIndices[cursor];
        cursor += 1;

        const offset = cIndex * chunkSize;
        const expectedLen = Math.max(
          0,
          Math.min(chunkSize, totalSize - offset),
        );
        let chunkBuf;
        if (expectedLen === 0) {
          chunkBuf = Buffer.alloc(0);
        } else if (encryptionSession) {
          chunkBuf = await encryptAbenc2FileRange(
            fh,
            encryptionSession,
            offset,
            offset + expectedLen,
          );
        } else {
          chunkBuf = Buffer.allocUnsafe(expectedLen);
          let bytesReadTotal = 0;
          while (bytesReadTotal < expectedLen) {
            const { bytesRead } = await fh.read(
              chunkBuf,
              bytesReadTotal,
              expectedLen - bytesReadTotal,
              offset + bytesReadTotal,
            );
            if (bytesRead === 0) {
              chunkBuf = chunkBuf.subarray(0, bytesReadTotal);
              break;
            }
            bytesReadTotal += bytesRead;
          }
        }

        if (workerAbortController.signal.aborted) {
          if (!firstError) firstError = createAbortError('Upload cancelled.');
          return;
        }

        if (limiter && limiter.getRate() > 0 && chunkBuf.length > 0) {
          try {
            await limiter.consume(
              chunkBuf.length,
              workerAbortController.signal,
            );
          } catch (err) {
            if (!firstError) {
              firstError = isAbortError(err, workerAbortController.signal)
                ? createAbortError('Upload cancelled.')
                : err;
            }
            workerAbortController.abort();
            return;
          }
        }

        for (let attempt = 0; ; attempt += 1) {
          if (firstError || workerAbortController.signal.aborted) return;

          // Metadata fields MUST precede the chunk stream for direct-write server handling
          const form = new FormData();
          form.append('fileId', fileId);
          form.append('chunkIndex', String(cIndex));
          form.append('totalChunks', String(totalChunks));
          form.append('chunkSize', String(chunkSize));
          form.append('filename', uploadFilename);
          form.append('relativePath', uploadRelativePath);
          form.append('fileSize', String(totalSize));
          form.append('sender', senderName);
          if (normalizedMtimeMs !== null) {
            form.append('mtimeMs', String(normalizedMtimeMs));
          }
          if (recipientsJson) {
            form.append('recipients', recipientsJson);
          }
          if (expectedSha256) {
            form.append('expectedSha256', expectedSha256);
          }
          form.append('chunk', new Blob([chunkBuf]), uploadFilename);

          anyChunkSent = true;
          try {
            const response = await fetchImpl(`${baseUrl}/api/upload-parallel`, {
              method: 'POST',
              headers,
              body: form,
              signal: workerAbortController.signal,
            });

            let payload;
            try {
              payload = await parseJsonResponse(
                response,
                'Parallel chunk upload failed',
              );
            } catch (err) {
              if (
                err.statusCode === 404 ||
                err.statusCode === 405 ||
                err.statusCode === 501
              ) {
                err.parallelUnsupported = true;
              }
              throw augmentUploadChecksumError(err);
            }

            if (typeof onChunkBytes === 'function') {
              onChunkBytes(chunkBuf.length, uploadRelativePath);
            }

            if (payload && payload.completed && payload.file) {
              completedFile = payload.file;
            }
            break;
          } catch (err) {
            if (
              isAbortError(err, signal) ||
              isAbortError(err, workerAbortController.signal)
            ) {
              if (!firstError) {
                firstError = createAbortError('Upload cancelled.');
              }
              workerAbortController.abort();
              return;
            }

            if (
              attempt < maxRetries &&
              isRetryableTransferError(err, workerAbortController.signal)
            ) {
              const waitMs = computeRetryDelayMs(attempt, err, {
                retryBaseMs,
                retryMaxMs,
              });
              try {
                await sleepWithSignal(
                  waitMs,
                  workerAbortController.signal,
                  'Upload cancelled.',
                );
              } catch {
                if (!firstError) {
                  firstError = createAbortError('Upload cancelled.');
                }
                workerAbortController.abort();
                return;
              }
              continue;
            }

            if (!firstError) {
              firstError = err;
            }
            workerAbortController.abort();
            return;
          }
        }
      }
    }

    const workers = [];
    for (let i = 0; i < workerCount; i += 1) {
      workers.push(runWorker());
    }
    await Promise.all(workers);

    if (firstError) {
      throw firstError;
    }

    if (workerAbortController.signal.aborted) {
      throw createAbortError('Upload cancelled.');
    }

    const resultFile = completedFile || {
      name: uploadFilename,
      relativePath: uploadRelativePath,
      size: totalSize,
    };
    return resumedBytes > 0 ? { ...resultFile, resumed: true } : resultFile;
  } catch (err) {
    if (anyChunkSent && !(err && err.parallelUnsupported)) {
      if (resume) {
        await pauseParallelUpload({ baseUrl, fileId, pin, fetchImpl });
        if (err && typeof err === 'object') {
          err.resumablePaused = true;
          err.fileId = fileId;
        }
      } else {
        await abortParallelUpload({ baseUrl, fileId, pin, fetchImpl });
      }
    }
    throw err;
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}

function normalizeValidMtimeMs(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'boolean') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > 8640000000000000) {
    return null;
  }
  return Math.floor(num);
}

async function resolveItemMtimeMs(item) {
  const direct = normalizeValidMtimeMs(item && item.mtimeMs);
  if (direct !== null) {
    return direct;
  }
  if (item && typeof item.fullPath === 'string' && item.fullPath) {
    try {
      const st = await fs.promises.stat(item.fullPath);
      return normalizeValidMtimeMs(st.mtimeMs);
    } catch {
      return null;
    }
  }
  return null;
}

async function uploadSmallBatch(options) {
  const {
    baseUrl,
    items,
    recipients = [],
    sender = os.hostname(),
    pin = null,
    fetchImpl = fetch,
    signal = null,
    progress = null,
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
    fsConcurrency = DEFAULT_FS_CONCURRENCY,
    encrypt = false,
    passphrase = null,
    abencChunkSize = ABENC2_DEFAULT_CHUNK_SIZE,
    verify = true,
    maxRetries = DEFAULT_TRANSFER_MAX_RETRIES,
    retryBaseMs = DEFAULT_TRANSFER_RETRY_BASE_MS,
    retryMaxMs = DEFAULT_TRANSFER_RETRY_MAX_MS,
  } = options;

  const limiter = resolveUploadLimiter(bandwidthLimiter, throttleBytesPerSec);
  const retryPolicy = normalizeRetryOptions({
    maxRetries,
    retryBaseMs,
    retryMaxMs,
  });

  if (signal && signal.aborted) {
    throw createAbortError('Upload cancelled.');
  }

  const blobConcurrency = normalizePositiveInt(
    fsConcurrency,
    DEFAULT_FS_CONCURRENCY,
  );
  const preparedItems = await mapWithConcurrency(
    items,
    blobConcurrency,
    async (item) => {
      if (signal && signal.aborted) {
        throw createAbortError('Upload cancelled.');
      }
      const resolvedMtimeMs = await resolveItemMtimeMs(item);
      const shouldEncrypt = Boolean(
        encrypt &&
        !item.alreadyEncrypted &&
        !isEncryptedPayloadFilename(item.filename),
      );
      if (shouldEncrypt) {
        if (item.blob !== undefined) {
          const rawBuf = Buffer.from(await item.blob.arrayBuffer());
          const enc = await encryptBufferAesGcm(rawBuf, passphrase, {
            name: item.filename,
            plaintextChunkSize: abencChunkSize,
          });
          const sha256 = verify
            ? crypto.createHash('sha256').update(enc.bytes).digest('hex')
            : null;
          return {
            blob: new Blob([enc.bytes], { type: 'application/octet-stream' }),
            filename: enc.encryptedName,
            relativePath: appendEncryptedExtension(item.relativePath),
            size: enc.bytes.length,
            mtimeMs: resolvedMtimeMs,
            sha256,
          };
        }
        const encFile = await encryptFileToBlob(item.fullPath, {
          name: item.filename,
          plainFileSize: item.size,
          passphrase,
          abencChunkSize,
          computeSha256: verify,
          signal,
        });
        return {
          blob: encFile.blob,
          filename: encFile.filename,
          relativePath: appendEncryptedExtension(item.relativePath),
          size: encFile.size,
          mtimeMs: resolvedMtimeMs,
          sha256: encFile.sha256 || null,
        };
      }
      const sha256 = verify
        ? item.blob !== undefined
          ? await computeBlobSha256(item.blob, signal)
          : await computeFileSha256(item.fullPath, signal)
        : null;
      return {
        blob:
          item.blob !== undefined
            ? item.blob
            : await fs.openAsBlob(item.fullPath),
        filename: item.filename,
        relativePath: item.relativePath,
        size: Number(item.size) || 0,
        mtimeMs: resolvedMtimeMs,
        sha256,
      };
    },
    { abortOnError: true },
  );

  if (signal && signal.aborted) {
    throw createAbortError('Upload cancelled.');
  }

  let batchBytes = 0;
  for (let i = 0; i < preparedItems.length; i += 1) {
    batchBytes += Number(preparedItems[i].size) || 0;
  }

  if (progress && preparedItems.length > 0) {
    progress.update({ label: preparedItems[0].relativePath }, false);
  }

  const shouldThrottleStream = Boolean(
    limiter && limiter.getRate() > 0 && batchBytes > 0,
  );
  const pathsJson = JSON.stringify(
    preparedItems.map((item) => item.relativePath),
  );
  const mtimes = preparedItems.map((item) => item.mtimeMs);
  const mtimesJson = mtimes.some((value) => value !== null)
    ? JSON.stringify(mtimes)
    : null;
  const expectedSha256sJson = verify
    ? JSON.stringify(preparedItems.map((item) => item.sha256))
    : null;
  const senderName = sender || os.hostname();
  const hasRecipients = Array.isArray(recipients) && recipients.length > 0;
  const recipientsJson = hasRecipients ? JSON.stringify(recipients) : null;
  let reportedBytes = 0;

  let payload;
  for (let attempt = 0; ; attempt += 1) {
    if (signal && signal.aborted) {
      throw createAbortError('Upload cancelled.');
    }

    const form = new FormData();
    form.append('paths', pathsJson);
    if (mtimesJson !== null) {
      form.append('mtimes', mtimesJson);
    }
    if (expectedSha256sJson !== null) {
      form.append('expectedSha256s', expectedSha256sJson);
    }
    form.append('sender', senderName);
    if (recipientsJson !== null) {
      form.append('recipients', recipientsJson);
    }
    for (let i = 0; i < preparedItems.length; i += 1) {
      const item = preparedItems[i];
      form.append('files', item.blob, item.filename);
    }

    const headers = buildAuthHeaders(pin);
    let sourceStream = null;
    let throttleTransform = null;
    let progressStream = null;
    let onAbort = null;
    let attemptBytes = 0;

    try {
      let response;
      try {
        let requestBody = form;
        let useDuplexHalf = false;

        if (shouldThrottleStream) {
          const formResponse = new Response(form);
          if (formResponse.body) {
            const contentType = formResponse.headers.get('content-type');
            if (contentType) {
              headers['Content-Type'] = contentType;
            }
            sourceStream = Readable.fromWeb(formResponse.body);
            throttleTransform = limiter.createThrottleTransform({ signal });
            let pacedStream = throttleTransform;

            if (progress) {
              progressStream = new Transform({
                transform(chunk, _encoding, callback) {
                  if (chunk && chunk.length > 0) {
                    attemptBytes += chunk.length;
                    const clampedAttemptBytes = Math.min(
                      attemptBytes,
                      batchBytes,
                    );
                    if (clampedAttemptBytes > reportedBytes) {
                      const delta = clampedAttemptBytes - reportedBytes;
                      reportedBytes = clampedAttemptBytes;
                      progress.addBytes(delta);
                    }
                  }
                  callback(null, chunk);
                },
              });
              pacedStream = progressStream;
              pipeline(
                sourceStream,
                throttleTransform,
                progressStream,
                () => {},
              );
            } else {
              pipeline(sourceStream, throttleTransform, () => {});
            }

            if (signal) {
              onAbort = () => {
                if (!pacedStream.destroyed) {
                  pacedStream.destroy(createAbortError('Upload cancelled.'));
                }
              };
              if (signal.aborted) {
                onAbort();
                throw createAbortError('Upload cancelled.');
              }
              signal.addEventListener('abort', onAbort, { once: true });
            }

            requestBody = Readable.toWeb(pacedStream);
            useDuplexHalf = true;
          }
        }

        response = await fetchImpl(`${baseUrl}/api/upload`, {
          method: 'POST',
          headers,
          body: requestBody,
          ...(useDuplexHalf ? { duplex: 'half' } : {}),
          ...(signal ? { signal } : {}),
        });
      } finally {
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
        if (progressStream && !progressStream.destroyed) {
          progressStream.destroy();
        }
        if (throttleTransform && !throttleTransform.destroyed) {
          throttleTransform.destroy();
        }
        if (sourceStream && !sourceStream.destroyed) {
          sourceStream.destroy();
        }
      }

      payload = await parseJsonResponse(response, 'Upload failed');
      break;
    } catch (err) {
      augmentUploadChecksumError(err);
      if (isAbortError(err, signal)) {
        throw createAbortError('Upload cancelled.');
      }
      if (
        attempt < retryPolicy.maxRetries &&
        isRetryableTransferError(err, signal)
      ) {
        const waitMs = computeRetryDelayMs(attempt, err, retryPolicy);
        await sleepWithSignal(waitMs, signal, 'Upload cancelled.');
        continue;
      }
      throw err;
    }
  }

  if (progress) {
    const remainingBytes = batchBytes - reportedBytes;
    if (remainingBytes > 0) {
      progress.addBytes(remainingBytes);
    }
    for (const item of preparedItems) {
      progress.incrementFiles(item.relativePath);
    }
  }

  return payload;
}

async function dispatchParallelUploadItem({
  baseUrl,
  item,
  recipients,
  sender,
  pin,
  chunkSizeBytes,
  concurrency,
  fetchImpl,
  signal,
  bandwidthLimiter,
  encrypt,
  passphrase,
  abencChunkSize,
  resume,
  verify = true,
  maxChunkRetries,
  retryBaseDelayMs,
  retryMaxDelayMs,
  progress,
  uploadedFiles,
}) {
  if (progress) {
    progress.update({ label: item.relativePath }, false);
  }

  try {
    const fileInfo = await uploadFileParallel({
      baseUrl,
      item,
      recipients,
      sender,
      pin,
      ...(chunkSizeBytes !== undefined ? { chunkSizeBytes } : {}),
      concurrency,
      fetchImpl,
      signal,
      bandwidthLimiter,
      encrypt,
      passphrase,
      abencChunkSize,
      resume,
      verify,
      ...(maxChunkRetries !== undefined ? { maxChunkRetries } : {}),
      ...(retryBaseDelayMs !== undefined ? { retryBaseDelayMs } : {}),
      ...(retryMaxDelayMs !== undefined ? { retryMaxDelayMs } : {}),
      onChunkBytes: progress
        ? (delta, label) => progress.addBytes(delta, label)
        : null,
      onResumedBytes: progress
        ? (delta, label) => progress.addPreexistingBytes(delta, label)
        : null,
    });
    uploadedFiles.push(fileInfo);
    if (progress) {
      progress.incrementFiles(item.relativePath);
    }
    return true;
  } catch (err) {
    if (err && err.parallelUnsupported) {
      return false;
    }
    throw err;
  }
}

async function uploadItems(options) {
  const {
    baseUrl,
    items,
    recipients = [],
    sender = os.hostname(),
    pin = null,
    fetchImpl = fetch,
    signal = null,
    progress = null,
    parallelThresholdBytes = DEFAULT_PARALLEL_THRESHOLD_BYTES,
    chunkSizeBytes = DEFAULT_PARALLEL_CHUNK_BYTES,
    concurrency = DEFAULT_PARALLEL_CONCURRENCY,
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
    encrypt = false,
    passphrase = null,
    abencChunkSize = ABENC2_DEFAULT_CHUNK_SIZE,
    resume = false,
    verify = true,
    maxChunkRetries,
    retryBaseDelayMs,
    retryMaxDelayMs,
  } = options;

  const limiter = resolveUploadLimiter(bandwidthLimiter, throttleBytesPerSec);

  const threshold = Math.max(
    1,
    Number(parallelThresholdBytes) || DEFAULT_PARALLEL_THRESHOLD_BYTES,
  );
  const totalBytes = items.reduce(
    (sum, item) => sum + (Number(item.size) || 0),
    0,
  );

  if (progress) {
    progress.start({
      phase: 'Uploading',
      totalBytes,
      totalFiles: items.length,
      label: items.length === 1 ? items[0].relativePath : '',
    });
  }

  const largeItems = [];
  const smallItems = [];
  for (const item of items) {
    if (item.fullPath && (Number(item.size) || 0) >= threshold) {
      largeItems.push(item);
    } else {
      smallItems.push(item);
    }
  }

  const uploadedFiles = [];
  let parallelSupported = true;
  let lastPayload = null;

  try {
    for (let i = 0; i < largeItems.length; i += 1) {
      const item = largeItems[i];
      if (!parallelSupported) {
        smallItems.push(item);
        continue;
      }

      const uploaded = await dispatchParallelUploadItem({
        baseUrl,
        item,
        recipients,
        sender,
        pin,
        ...(options.chunkSizeBytes !== undefined ? { chunkSizeBytes } : {}),
        concurrency,
        fetchImpl,
        signal,
        bandwidthLimiter: limiter,
        encrypt,
        passphrase,
        abencChunkSize,
        resume,
        verify,
        maxChunkRetries,
        retryBaseDelayMs,
        retryMaxDelayMs,
        progress,
        uploadedFiles,
      });
      if (!uploaded) {
        parallelSupported = false;
        smallItems.push(item);
        continue;
      }
    }

    if (smallItems.length > 0) {
      const batches = [];
      if (limiter && limiter.getRate() > 0) {
        const batchMaxBytes = resolveThrottledSmallBatchMaxBytes(
          DEFAULT_SMALL_BATCH_MAX_BYTES,
          limiter,
        );
        let currentBatch = [];
        let currentBytes = 0;
        for (const item of smallItems) {
          const itemBytes = Math.max(0, Number(item.size) || 0);
          if (
            currentBatch.length > 0 &&
            (currentBatch.length >= DEFAULT_SMALL_BATCH_MAX_FILES ||
              currentBytes + itemBytes > batchMaxBytes)
          ) {
            batches.push(currentBatch);
            currentBatch = [];
            currentBytes = 0;
          }
          currentBatch.push(item);
          currentBytes += itemBytes;
          if (
            currentBatch.length >= DEFAULT_SMALL_BATCH_MAX_FILES ||
            currentBytes >= batchMaxBytes
          ) {
            batches.push(currentBatch);
            currentBatch = [];
            currentBytes = 0;
          }
        }
        if (currentBatch.length > 0) {
          batches.push(currentBatch);
        }
      } else {
        batches.push(smallItems);
      }

      for (const batch of batches) {
        const batchRes = await uploadSmallBatch({
          baseUrl,
          items: batch,
          recipients,
          sender,
          pin,
          fetchImpl,
          signal,
          progress,
          bandwidthLimiter: limiter,
          encrypt,
          passphrase,
          abencChunkSize,
          verify,
          ...(maxChunkRetries !== undefined
            ? { maxRetries: maxChunkRetries }
            : {}),
          ...(retryBaseDelayMs !== undefined
            ? { retryBaseMs: retryBaseDelayMs }
            : {}),
          ...(retryMaxDelayMs !== undefined
            ? { retryMaxMs: retryMaxDelayMs }
            : {}),
        });
        lastPayload = batchRes;
        if (Array.isArray(batchRes && batchRes.files)) {
          uploadedFiles.push(...batchRes.files);
        }
      }
    }
  } finally {
    if (progress) {
      progress.finish();
    }
  }

  return {
    ...(lastPayload && typeof lastPayload === 'object' ? lastPayload : {}),
    success: true,
    files: uploadedFiles,
  };
}

async function uploadStdin(options) {
  const {
    baseUrl,
    stdin = process.stdin,
    filename,
    recipients = [],
    sender = os.hostname(),
    pin = null,
    fetchImpl = fetch,
    signal = null,
    progress = null,
    parallelThresholdBytes = DEFAULT_PARALLEL_THRESHOLD_BYTES,
    chunkSizeBytes = DEFAULT_PARALLEL_CHUNK_BYTES,
    concurrency = DEFAULT_PARALLEL_CONCURRENCY,
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
    encrypt = false,
    passphrase = null,
    abencChunkSize = ABENC2_DEFAULT_CHUNK_SIZE,
    resume = false,
    verify = true,
  } = options;

  if (resume) {
    throw new Error(STDIN_RESUME_UNSUPPORTED_ERROR);
  }

  const limiter = resolveUploadLimiter(bandwidthLimiter, throttleBytesPerSec);

  const safeName = sanitizeStdinFilename(filename);
  const threshold = Math.max(
    1,
    Number(parallelThresholdBytes) || DEFAULT_PARALLEL_THRESHOLD_BYTES,
  );
  const streamEncryptor = encrypt
    ? await createAbenc2StreamEncryptor({
        name: safeName,
        passphrase,
        plaintextChunkSize: abencChunkSize,
      })
    : null;
  const uploadName = streamEncryptor ? streamEncryptor.encryptedName : safeName;

  if (progress) {
    progress.start({
      phase: 'Reading stdin',
      totalBytes: null,
      totalFiles: 1,
      label: uploadName,
    });
  }

  let bufferedChunks = [];
  let totalOutputBytes = 0;
  let tempPath = null;
  let tempStream = null;

  const writeOutputChunk = async (buf) => {
    if (!buf || buf.length === 0) return;
    totalOutputBytes += buf.length;
    if (!tempStream && totalOutputBytes <= threshold) {
      bufferedChunks.push(buf);
      return;
    }
    if (!tempStream) {
      const prefix = streamEncryptor
        ? 'airbridge-stdin-enc'
        : 'airbridge-stdin';
      tempPath = path.join(
        os.tmpdir(),
        `${prefix}-${crypto.randomBytes(8).toString('hex')}.tmp`,
      );
      tempStream = fs.createWriteStream(tempPath, { mode: 0o600 });
      for (const prev of bufferedChunks) {
        if (!tempStream.write(prev)) {
          await new Promise((resolve, reject) => {
            tempStream.once('drain', resolve);
            tempStream.once('error', reject);
          });
        }
      }
      bufferedChunks = [];
    }
    if (!tempStream.write(buf)) {
      await new Promise((resolve, reject) => {
        tempStream.once('drain', resolve);
        tempStream.once('error', reject);
      });
    }
  };

  try {
    if (streamEncryptor) {
      await writeOutputChunk(streamEncryptor.prefixBytes);
    }

    for await (const rawChunk of stdin) {
      if (signal && signal.aborted) {
        throw createAbortError('Upload cancelled.');
      }
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (buf.length === 0) continue;

      if (streamEncryptor) {
        const frames = streamEncryptor.pushPlaintext(buf);
        for (const frame of frames) {
          await writeOutputChunk(frame);
        }
      } else {
        await writeOutputChunk(buf);
      }

      if (progress) {
        progress.addBytes(buf.length, uploadName);
      }
    }

    if (streamEncryptor) {
      await writeOutputChunk(streamEncryptor.finish());
    }

    if (tempStream) {
      await new Promise((resolve, reject) => {
        tempStream.once('error', reject);
        tempStream.end(() => resolve());
      });
      tempStream = null;

      return await uploadItems({
        baseUrl,
        items: [
          {
            fullPath: tempPath,
            relativePath: uploadName,
            filename: uploadName,
            size: totalOutputBytes,
            alreadyEncrypted: Boolean(streamEncryptor),
          },
        ],
        recipients,
        sender,
        pin,
        fetchImpl,
        signal,
        progress,
        parallelThresholdBytes: threshold,
        ...(options.chunkSizeBytes !== undefined ? { chunkSizeBytes } : {}),
        concurrency,
        bandwidthLimiter: limiter,
        verify,
      });
    }

    const payloadBuf = Buffer.concat(bufferedChunks, totalOutputBytes);
    if (progress) {
      progress.start({
        phase: 'Uploading',
        totalBytes: totalOutputBytes,
        totalFiles: 1,
        label: uploadName,
      });
    }

    const res = await uploadSmallBatch({
      baseUrl,
      items: [
        {
          blob: new Blob([payloadBuf], {
            type: streamEncryptor ? 'application/octet-stream' : undefined,
          }),
          relativePath: uploadName,
          filename: uploadName,
          size: totalOutputBytes,
          alreadyEncrypted: Boolean(streamEncryptor),
        },
      ],
      recipients,
      sender,
      pin,
      fetchImpl,
      signal,
      progress,
      bandwidthLimiter: limiter,
      verify,
    });
    return res;
  } finally {
    if (progress) {
      progress.finish();
    }
    if (tempStream && !tempStream.destroyed) {
      tempStream.destroy();
    }
    if (tempPath) {
      await fs.promises.unlink(tempPath).catch(() => {});
    }
  }
}

/**
 * Streams discovered files from `walkUploadItems` directly into bounded
 * `uploadSmallBatch` HTTP requests and `uploadFileParallel` transfers so
 * network transmission starts while directory traversal is still running.
 *
 * Behavioral tradeoffs:
 * - Splitting small files across multiple `POST /api/upload` requests emits
 *   multiple server upload notifications (one per completed batch) instead of
 *   a single batch notification, and omits upfront percentage bar / ETA in
 *   `bin/lib/progress.js` until directory discovery completes (showing live
 *   transferred bytes, speed, elapsed duration, and completed file count in
 *   the meantime).
 *
 * Failure-mode tradeoff:
 * - Because earlier batches are transmitted while deeper subdirectories are
 *   still being traversed, a late directory-walk error (such as a permission
 *   error on a deep subdirectory) leaves any previously completed batches
 *   already uploaded on the server.
 */
async function uploadPathsStreaming(options) {
  const {
    baseUrl,
    inputPaths,
    cwd = process.cwd(),
    excludePatterns = [],
    git = false,
    gitBin = 'git',
    env = process.env,
    followSymlinks = false,
    recipients = [],
    sender = os.hostname(),
    pin = null,
    fetchImpl = fetch,
    signal = null,
    progress = null,
    parallelThresholdBytes = DEFAULT_PARALLEL_THRESHOLD_BYTES,
    chunkSizeBytes = DEFAULT_PARALLEL_CHUNK_BYTES,
    concurrency = DEFAULT_PARALLEL_CONCURRENCY,
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
    fsConcurrency = DEFAULT_FS_CONCURRENCY,
    smallBatchMaxFiles = DEFAULT_SMALL_BATCH_MAX_FILES,
    smallBatchMaxBytes = DEFAULT_SMALL_BATCH_MAX_BYTES,
    maxInflightSmallBatches = DEFAULT_MAX_INFLIGHT_SMALL_BATCHES,
    highWaterMark = DEFAULT_STREAM_HIGH_WATER_MARK,
    encrypt = false,
    passphrase = null,
    abencChunkSize = ABENC2_DEFAULT_CHUNK_SIZE,
    resume = false,
    verify = true,
    maxChunkRetries,
    retryBaseDelayMs,
    retryMaxDelayMs,
  } = options;

  const limiter = resolveUploadLimiter(bandwidthLimiter, throttleBytesPerSec);

  const threshold = Math.max(
    1,
    Number(parallelThresholdBytes) || DEFAULT_PARALLEL_THRESHOLD_BYTES,
  );
  const batchMaxFiles = normalizePositiveInt(
    smallBatchMaxFiles,
    DEFAULT_SMALL_BATCH_MAX_FILES,
  );
  let batchMaxBytes = normalizePositiveInt(
    smallBatchMaxBytes,
    DEFAULT_SMALL_BATCH_MAX_BYTES,
  );
  if (
    limiter &&
    limiter.getRate() > 0 &&
    options.smallBatchMaxBytes === undefined
  ) {
    batchMaxBytes = resolveThrottledSmallBatchMaxBytes(batchMaxBytes, limiter);
  }
  // Cap active HTTP small-batch requests at 1 or 2 to avoid overwhelming the server or FDs
  const maxInflight = normalizePositiveInt(
    maxInflightSmallBatches,
    DEFAULT_MAX_INFLIGHT_SMALL_BATCHES,
    2,
  );
  const fsLimit = normalizePositiveInt(fsConcurrency, DEFAULT_FS_CONCURRENCY);

  const coordinatorAbort = new AbortController();
  const onExternalAbort = () => {
    coordinatorAbort.abort();
  };
  if (signal) {
    if (signal.aborted) {
      coordinatorAbort.abort();
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const walkState = {
    skippedHidden: [],
    skippedSymlinks: [],
    skippedSymlinkDetails: [],
    excludedCount: 0,
    discoveredFiles: 0,
    discoveredBytes: 0,
  };
  const uploadedFiles = [];
  const inflightBatches = new Set();
  let pendingSmallBatch = [];
  let pendingSmallBytes = 0;
  let parallelSupported = true;
  let lastPayload = null;
  let firstError = null;
  let yieldedCount = 0;
  let discoveryComplete = false;

  if (progress) {
    progress.start({
      phase: 'Uploading',
      totalBytes: null,
      totalFiles: null,
      label: '',
    });
  }

  async function waitForBatchSlot() {
    while (inflightBatches.size >= maxInflight) {
      await Promise.race(inflightBatches);
      if (firstError) {
        throw firstError;
      }
    }
  }

  async function dispatchSmallBatch(batch) {
    if (!batch || batch.length === 0) return;
    await waitForBatchSlot();
    if (firstError) {
      throw firstError;
    }
    if (coordinatorAbort.signal.aborted) {
      throw createAbortError('Upload cancelled.');
    }

    const batchPromise = (async () => {
      try {
        const batchRes = await uploadSmallBatch({
          baseUrl,
          items: batch,
          recipients,
          sender,
          pin,
          fetchImpl,
          signal: coordinatorAbort.signal,
          progress,
          bandwidthLimiter: limiter,
          fsConcurrency: fsLimit,
          encrypt,
          passphrase,
          abencChunkSize,
          verify,
          ...(maxChunkRetries !== undefined
            ? { maxRetries: maxChunkRetries }
            : {}),
          ...(retryBaseDelayMs !== undefined
            ? { retryBaseMs: retryBaseDelayMs }
            : {}),
          ...(retryMaxDelayMs !== undefined
            ? { retryMaxMs: retryMaxDelayMs }
            : {}),
        });
        lastPayload = batchRes;
        if (Array.isArray(batchRes && batchRes.files)) {
          uploadedFiles.push(...batchRes.files);
        }
      } catch (err) {
        if (!firstError) {
          firstError = isAbortError(err, coordinatorAbort.signal)
            ? createAbortError('Upload cancelled.')
            : err;
        }
        coordinatorAbort.abort();
      }
    })();

    inflightBatches.add(batchPromise);
    batchPromise.finally(() => {
      inflightBatches.delete(batchPromise);
    });
  }

  async function enqueueSmallItem(item) {
    const itemBytes = Math.max(0, Number(item.size) || 0);
    if (
      pendingSmallBatch.length > 0 &&
      (pendingSmallBatch.length >= batchMaxFiles ||
        pendingSmallBytes + itemBytes > batchMaxBytes)
    ) {
      const toSend = pendingSmallBatch;
      pendingSmallBatch = [];
      pendingSmallBytes = 0;
      await dispatchSmallBatch(toSend);
    }

    pendingSmallBatch.push(item);
    pendingSmallBytes += itemBytes;

    if (
      pendingSmallBatch.length >= batchMaxFiles ||
      pendingSmallBytes >= batchMaxBytes
    ) {
      const toSend = pendingSmallBatch;
      pendingSmallBatch = [];
      pendingSmallBytes = 0;
      await dispatchSmallBatch(toSend);
    }
  }

  try {
    if (coordinatorAbort.signal.aborted) {
      throw createAbortError('Upload cancelled.');
    }

    const walker = walkUploadItems(inputPaths, cwd, {
      excludePatterns,
      git,
      gitBin,
      env,
      followSymlinks,
      signal: coordinatorAbort.signal,
      fsConcurrency: fsLimit,
      highWaterMark,
      state: walkState,
      onDiscoveryComplete: ({ discoveredFiles, discoveredBytes }) => {
        discoveryComplete = true;
        if (
          progress &&
          !coordinatorAbort.signal.aborted &&
          discoveredFiles > 0
        ) {
          progress.update(
            {
              totalBytes: discoveredBytes,
              totalFiles: discoveredFiles,
            },
            false,
          );
        }
      },
    });

    for await (const item of walker) {
      if (firstError) {
        throw firstError;
      }
      if (coordinatorAbort.signal.aborted) {
        throw createAbortError('Upload cancelled.');
      }

      yieldedCount += 1;
      const itemSize = Number(item.size) || 0;

      if (item.fullPath && itemSize >= threshold) {
        if (!parallelSupported) {
          await enqueueSmallItem(item);
          continue;
        }

        const uploaded = await dispatchParallelUploadItem({
          baseUrl,
          item,
          recipients,
          sender,
          pin,
          ...(options.chunkSizeBytes !== undefined ? { chunkSizeBytes } : {}),
          concurrency,
          fetchImpl,
          signal: coordinatorAbort.signal,
          bandwidthLimiter: limiter,
          encrypt,
          passphrase,
          abencChunkSize,
          resume,
          verify,
          maxChunkRetries,
          retryBaseDelayMs,
          retryMaxDelayMs,
          progress,
          uploadedFiles,
        });
        if (!uploaded) {
          parallelSupported = false;
          await enqueueSmallItem(item);
          continue;
        }
      } else {
        await enqueueSmallItem(item);
      }
    }

    if (firstError) {
      throw firstError;
    }

    if (yieldedCount === 0) {
      throw new Error('No transferable files found in the specified path(s).');
    }

    if (progress && !discoveryComplete) {
      progress.update(
        {
          totalBytes: walkState.discoveredBytes,
          totalFiles: walkState.discoveredFiles,
        },
        false,
      );
    }

    if (pendingSmallBatch.length > 0) {
      const toSend = pendingSmallBatch;
      pendingSmallBatch = [];
      pendingSmallBytes = 0;
      await dispatchSmallBatch(toSend);
    }

    if (inflightBatches.size > 0) {
      await Promise.all(Array.from(inflightBatches));
    }

    if (firstError) {
      throw firstError;
    }

    if (coordinatorAbort.signal.aborted) {
      throw createAbortError('Upload cancelled.');
    }

    if (progress) {
      progress.update(
        {
          totalBytes: walkState.discoveredBytes,
          totalFiles: walkState.discoveredFiles,
        },
        true,
      );
    }

    return {
      ...(lastPayload && typeof lastPayload === 'object' ? lastPayload : {}),
      success: true,
      files: uploadedFiles,
      skippedHidden: walkState.skippedHidden,
      skippedSymlinks: walkState.skippedSymlinks,
      skippedSymlinkDetails: walkState.skippedSymlinkDetails,
      excludedCount: walkState.excludedCount,
    };
  } catch (err) {
    coordinatorAbort.abort();
    if (inflightBatches.size > 0) {
      await Promise.allSettled(Array.from(inflightBatches));
    }
    if (firstError) {
      throw firstError;
    }
    if (isAbortError(err, coordinatorAbort.signal)) {
      const abortErr = createAbortError('Upload cancelled.');
      if (err && err.resumablePaused) {
        abortErr.resumablePaused = true;
        abortErr.fileId = err.fileId;
      }
      throw abortErr;
    }
    throw err;
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
    if (progress) {
      progress.finish();
    }
  }
}

module.exports = {
  DEFAULT_PARALLEL_THRESHOLD_BYTES,
  DEFAULT_PARALLEL_CHUNK_BYTES,
  DEFAULT_PARALLEL_CONCURRENCY,
  DEFAULT_FS_CONCURRENCY,
  DEFAULT_SMALL_BATCH_MAX_FILES,
  DEFAULT_SMALL_BATCH_MAX_BYTES,
  DEFAULT_MAX_INFLIGHT_SMALL_BATCHES,
  DEFAULT_STREAM_HIGH_WATER_MARK,
  DEFAULT_CHUNK_MAX_RETRIES,
  DEFAULT_CHUNK_RETRY_BASE_MS,
  DEFAULT_CHUNK_RETRY_MAX_MS,
  STDIN_RESUME_UNSUPPORTED_ERROR,
  sanitizeStdinFilename,
  generateTransferFileId,
  isRetryableChunkError,
  walkUploadItems,
  fetchParallelUploadStatus,
  pauseParallelUpload,
  abortParallelUpload,
  uploadFileParallel,
  uploadSmallBatch,
  uploadItems,
  uploadPathsStreaming,
  uploadStdin,
};
