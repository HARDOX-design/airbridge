const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const { execFile } = require('child_process');
const multer = require('multer');
const { ZipArchive } = require('archiver');
const { computeFileSha256 } = require('../lib/chunkReaper');
const { pumpPacedToResponse } = require('../lib/bandwidthLimiter');
const { normalizeTargetedFileKey } = require('../lib/stateStore');
const { FileDigestCache } = require('../lib/digestCache');
const {
  deleteHierarchicalKeys,
  renameHierarchicalKeys,
} = require('../lib/pathMapUtils');
const {
  normalizeCollisionPolicy,
  placeParallelFileWithPolicy,
} = require('../lib/collisionPolicy');
const {
  resolveOwnedParallelTransfer,
  assertTransferOwner,
  cleanupBatchUploadFiles,
} = require('../lib/parallelUploadHelpers');
const {
  createUploadPreflightManager,
  getPreflightRequester,
  verifyUploadPreflightRequest,
} = require('../lib/uploadPreflight');
const {
  isSafeVaultPathAsync,
  resolveVaultRealRootAsync,
  canonicalizeVaultPathAsync,
  hasHiddenPathSegment,
  validateFilenameSegment,
} = require('../lib/uploadPaths');
const {
  createRangeGrant,
  insertCommittedRange,
  reserveInFlightRange,
  commitInFlightRange,
  releaseInFlightRange,
} = require('../lib/rangeIntervals');
const {
  isHostRequest,
  isLoopbackAddress,
  getClientDeviceId,
  getNormalizedRemoteAddress,
  extractVerifiedSession,
  isCurrentSession,
  isRestrictedTargetedMeta,
  isClientPermittedForFile: checkClientPermittedForFile,
  recordSecurityEvent,
} = require('../middleware/auth');
const {
  invalidateShareLinksForPath,
  invalidateShareLinksForPaths,
  migrateShareLinksForPath,
} = require('../security/shareLinks');
const {
  HAS_NATIVE_CRC32,
  isCompressiblePath,
  collectArchiveEntriesAsync,
  buildStoredZipPlan,
  streamStoredZipResponse,
  streamCompressedZipResponse,
} = require('../lib/fastZip');
const {
  createThumbnailService,
  normalizeThumbnailWidth,
} = require('../lib/thumbnails');
const { mapWithConcurrency } = require('../lib/concurrency');
const { openBrowserUrl } = require('../lib/openBrowserUrl');
const {
  expandHomeDir,
  getAllowedDestinationRoots,
  sanitizeDisplayPath,
} = require('../lib/storageManager');

const MIN_FREE_DISK_BYTES = 256 * 1024 * 1024; // 256MB safety margin
const DISK_SPACE_CACHE_TTL_MS = 1000; // 1s TTL cache for async statfs checks
const MAX_CHUNK_SIZE_BYTES = 64 * 1024 * 1024; // 64MB cap matching multer chunkUpload
const MAX_TOTAL_CHUNKS = 1000000;
const MAX_BULK_DELETE_FILES = 500;
const DOWNLOAD_GRANT_TTL_MS = 5 * 60 * 1000; // 5-minute lease for multi-range downloads
const DOWNLOAD_RESUME_LEASE_TTL_MS = 24 * 60 * 60 * 1000; // 24-hour resume lease token window for paused downloads
const UNSAFE_INLINE_EXTS = new Set([
  '.html',
  '.htm',
  '.xhtml',
  '.svg',
  '.xml',
  '.js',
  '.mjs',
]);
const DEFAULT_MAX_ACTIVE_TRANSFERS_GLOBAL = 64;
const DEFAULT_MAX_ACTIVE_TRANSFERS_PER_IP = 16;
const DEFAULT_PARALLEL_TRANSFER_IDLE_TIMEOUT_MS = 2 * 60 * 1000; // 2 minutes
const DEFAULT_PARALLEL_TRANSFER_PAUSED_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
const DEFAULT_PARALLEL_TRANSFER_CLEANUP_INTERVAL_MS = 30 * 1000; // 30 seconds
const DEFAULT_NEW_TRANSFER_RATE_WINDOW_MS = 60 * 1000; // 1 minute
const DEFAULT_MAX_NEW_TRANSFERS_PER_IP_PER_WINDOW = 2000;
const DEFAULT_MAX_ABORTED_TRANSFERS = 1000;
const ABORTED_TRANSFER_TTL_MS = 10 * 60 * 1000;
const STORED_ZIP_PLAN_CACHE_MAX = 32;
const STORED_ZIP_PLAN_CACHE_TTL_MS = 60 * 1000;
const FOLDER_CATALOG_CACHE_MAX = 64;
const FOLDER_CATALOG_CACHE_TTL_MS = 30 * 1000;
const FILE_SHA256_CACHE_MAX = 256;
const DEFAULT_MAX_BATCH_ZIP_PATHS = 500;
const DEFAULT_MAX_STAT_PATHS = 500;
const BATCH_FS_CONCURRENCY = 16;
const CATALOG_SCAN_CONCURRENCY = 8;
const FOLDER_PICKER_TIMEOUT_MS = 120 * 1000;

function resolvePositiveInt(value, envVar, fallback) {
  const candidate =
    value !== undefined ? Number(value) : Number(process.env[envVar]);
  return Number.isInteger(candidate) && candidate > 0 ? candidate : fallback;
}

function buildTargetedTopLevelSet(
  targetedFiles,
  normalizeKey = normalizeTargetedFileKey,
) {
  const topLevel = new Set();
  if (!targetedFiles || targetedFiles.size === 0) return topLevel;
  for (const key of targetedFiles.keys()) {
    const normalizedKey = normalizeKey(key);
    if (!normalizedKey) continue;
    const slashIdx = normalizedKey.indexOf('/');
    const segment =
      slashIdx === -1 ? normalizedKey : normalizedKey.slice(0, slashIdx);
    if (segment) {
      topLevel.add(segment);
    }
  }
  return topLevel;
}

function createFilesRouter(options) {
  const router = express.Router();
  const {
    UPLOADS_DIR,
    getUploadsDir,
    storageManager,
    uploadPreflightManager: injectedPreflightManager,
    uploadCollisionMeta,
    uploadVaultContexts,
    CHUNKS_TEMP_DIR,
    upload,
    chunkUpload,
    broadcastFilesUploaded,
    broadcast,
    isMac,
    isWindows,
    stateStore,
    digestCache: injectedDigestCache,
    downloadGrantTtlMs,
    downloadResumeLeaseTtlMs,
    bandwidthLimiter = null,
    pickFolder: injectedPickFolder = null,
  } = options;

  const grantTtlMs = resolvePositiveInt(
    downloadGrantTtlMs,
    'AIRBRIDGE_DOWNLOAD_GRANT_TTL_MS',
    DOWNLOAD_GRANT_TTL_MS,
  );
  const resumeLeaseTtlMs = resolvePositiveInt(
    downloadResumeLeaseTtlMs,
    'AIRBRIDGE_DOWNLOAD_RESUME_LEASE_TTL_MS',
    DOWNLOAD_RESUME_LEASE_TTL_MS,
  );

  const uploadPreflightManager =
    injectedPreflightManager || createUploadPreflightManager();

  const resolveUploadsDir =
    typeof getUploadsDir === 'function'
      ? () => getUploadsDir()
      : () => UPLOADS_DIR;

  let cachedFilesList = null;
  let lastFilesListTime = 0;
  let cacheGeneration = 0;
  let inflightFilesListPromise = null;
  let inflightFilesListGeneration = 0;
  let isFolderPickerOpen = false;

  // Short-lived download leases so parallel byte-range downloads count as 1 logical download
  const activeDownloadGrants = new Map();
  const storedZipPlanCache = new Map();
  const inflightStoredZipPlans = new Map();
  const thumbnailService = createThumbnailService({ isMac, isWindows });

  function pruneExpiredStoredZipPlans(now = Date.now()) {
    for (const [k, entry] of storedZipPlanCache.entries()) {
      if (now - entry.lastAccessedAt >= STORED_ZIP_PLAN_CACHE_TTL_MS) {
        storedZipPlanCache.delete(k);
      }
    }
  }

  function clearStoredZipPlans(affectedDirKeys = null) {
    if (!affectedDirKeys) {
      storedZipPlanCache.clear();
      inflightStoredZipPlans.clear();
      return;
    }
    const rootDir = path.resolve(resolveUploadsDir());
    const shouldEvict = (entry) => {
      if (entry.generation !== cacheGeneration) return true;
      if (entry.dirPath === rootDir) return true;
      for (const dirKey of affectedDirKeys) {
        if (
          entry.dirPath === dirKey ||
          entry.dirPath.startsWith(dirKey + path.sep)
        ) {
          return true;
        }
      }
      return false;
    };
    for (const [k, entry] of storedZipPlanCache.entries()) {
      if (shouldEvict(entry)) storedZipPlanCache.delete(k);
    }
    for (const [k, entry] of inflightStoredZipPlans.entries()) {
      if (shouldEvict(entry)) inflightStoredZipPlans.delete(k);
    }
  }

  setInterval(() => {
    const now = Date.now();
    for (const [k, grant] of activeDownloadGrants.entries()) {
      const resumeExpired =
        !grant.resumeExpiresAt || grant.resumeExpiresAt <= now;
      if (grant.expiresAt <= now && resumeExpired) {
        activeDownloadGrants.delete(k);
      }
    }
    pruneExpiredStoredZipPlans(now);
    pruneExpiredFolderCatalog(now);
  }, 60000).unref?.();

  const dirStatsCache = new Map();
  const inflightDirStats = new Map();

  function pruneExpiredFolderCatalog(now = Date.now()) {
    for (const [k, entry] of dirStatsCache.entries()) {
      if (now - entry.cachedAt >= FOLDER_CATALOG_CACHE_TTL_MS) {
        dirStatsCache.delete(k);
      }
    }
  }

  function clearFolderCatalog(affectedDirKeys = null) {
    if (!affectedDirKeys) {
      dirStatsCache.clear();
      inflightDirStats.clear();
      return;
    }
    const rootDir = path.resolve(resolveUploadsDir());
    dirStatsCache.delete(rootDir);
    inflightDirStats.delete(rootDir);

    if (affectedDirKeys.length === 0) return;

    const shouldEvictKey = (key) => {
      for (const dirKey of affectedDirKeys) {
        if (key === dirKey || key.startsWith(dirKey + path.sep)) {
          return true;
        }
      }
      return false;
    };
    for (const key of Array.from(dirStatsCache.keys())) {
      if (shouldEvictKey(key)) dirStatsCache.delete(key);
    }
    for (const key of Array.from(inflightDirStats.keys())) {
      if (shouldEvictKey(key)) inflightDirStats.delete(key);
    }
  }

  function getTopFolderFromRelativePath(relPath, isDirectory = false) {
    if (!relPath || typeof relPath !== 'string') return null;
    const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized || normalized.startsWith('..')) return null;
    if (normalized.includes('/')) {
      return normalized.split('/')[0] || null;
    }
    return isDirectory ? normalized : null;
  }

  let vaultWatchTimer = null;
  let lastHttpMutationAt = 0;

  function invalidateCache(affectedFolders) {
    lastHttpMutationAt = Date.now();
    cacheGeneration++;
    cachedFilesList = null;
    inflightFilesListPromise = null;

    if (affectedFolders === undefined || affectedFolders === null) {
      clearFolderCatalog(null);
      clearStoredZipPlans(null);
      return;
    }

    const targets =
      Array.isArray(affectedFolders) || affectedFolders instanceof Set
        ? affectedFolders
        : [affectedFolders];
    const rootDir = path.resolve(resolveUploadsDir());
    const affectedDirKeys = [];
    for (const folder of targets) {
      if (typeof folder !== 'string' || !folder.trim()) continue;
      const topFolder = folder
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .split('/')[0];
      if (!topFolder || topFolder === '.' || topFolder === '..') continue;
      const dirKey = path.resolve(rootDir, topFolder);
      affectedDirKeys.push(dirKey);
    }
    clearFolderCatalog(affectedDirKeys);
    clearStoredZipPlans(affectedDirKeys);
  }

  // Live watch active uploads directory so files dropped directly in Finder/Explorer appear immediately on all LAN devices
  const shouldWatchVault =
    !process.env.NODE_TEST_CONTEXT &&
    process.env.NODE_ENV !== 'test' &&
    !process.env.AIRBRIDGE_DATA_DIR;
  const watchVaultFn =
    typeof options.watchVault === 'function'
      ? options.watchVault
      : shouldWatchVault
        ? fs.watch
        : null;
  const vaultWatchDebounceMs =
    Number.isInteger(options.vaultWatchDebounceMs) &&
    options.vaultWatchDebounceMs >= 0
      ? options.vaultWatchDebounceMs
      : 250;

  let currentWatcher = null;
  let vaultWatchGeneration = 0;
  const pendingWatchedFolders = new Set();
  const pendingRootCandidates = new Set();
  let pendingFullRefresh = false;

  function stopVaultWatcher() {
    vaultWatchGeneration++;
    if (vaultWatchTimer) {
      clearTimeout(vaultWatchTimer);
      vaultWatchTimer = null;
    }
    pendingWatchedFolders.clear();
    pendingRootCandidates.clear();
    pendingFullRefresh = false;
    if (currentWatcher) {
      try {
        currentWatcher.close();
      } catch {}
      currentWatcher = null;
    }
  }

  function startVaultWatcher(dirPath) {
    stopVaultWatcher();
    if (!watchVaultFn || !dirPath) return;
    const watchedRoot = path.resolve(dirPath);

    try {
      const watcher = watchVaultFn(
        watchedRoot,
        { recursive: true },
        (_eventType, filename) => {
          if (path.resolve(resolveUploadsDir()) !== watchedRoot) return;
          const nameStr = filename
            ? String(filename).replace(/\\/g, '/').replace(/^\/+/, '')
            : '';
          if (nameStr) {
            const base = path.posix.basename(nameStr);
            if (
              base.startsWith('.') ||
              base.endsWith('.part') ||
              base === 'Thumbs.db'
            )
              return;

            let topFolder = getTopFolderFromRelativePath(nameStr, false);
            if (!topFolder) {
              const candidatePath = path.resolve(watchedRoot, nameStr);
              if (dirStatsCache.has(candidatePath)) {
                topFolder = getTopFolderFromRelativePath(nameStr, true);
              } else {
                pendingRootCandidates.add(nameStr);
              }
            }
            if (topFolder) {
              pendingWatchedFolders.add(topFolder);
            }
          } else {
            pendingFullRefresh = true;
          }

          if (vaultWatchTimer) clearTimeout(vaultWatchTimer);
          vaultWatchTimer = setTimeout(async () => {
            vaultWatchTimer = null;
            const generation = vaultWatchGeneration;
            const affectedFoldersSet = new Set(pendingWatchedFolders);
            const rootCandidates = Array.from(pendingRootCandidates);
            const fullRefresh = pendingFullRefresh;
            pendingWatchedFolders.clear();
            pendingRootCandidates.clear();
            pendingFullRefresh = false;

            if (
              generation !== vaultWatchGeneration ||
              path.resolve(resolveUploadsDir()) !== watchedRoot
            ) {
              return;
            }
            if (Date.now() - lastHttpMutationAt < 400) return;

            if (!fullRefresh && rootCandidates.length > 0) {
              const candidatesToStat = rootCandidates.filter((nameStr) => {
                const candidateFolder = getTopFolderFromRelativePath(
                  nameStr,
                  true,
                );
                return Boolean(
                  candidateFolder && !affectedFoldersSet.has(candidateFolder),
                );
              });

              if (candidatesToStat.length > 0) {
                await mapWithConcurrency(
                  candidatesToStat,
                  BATCH_FS_CONCURRENCY,
                  async (nameStr) => {
                    if (generation !== vaultWatchGeneration) return;
                    const candidatePath = path.resolve(watchedRoot, nameStr);
                    try {
                      const st = await fs.promises.stat(candidatePath);
                      if (st.isDirectory()) {
                        const topFolder = getTopFolderFromRelativePath(
                          nameStr,
                          true,
                        );
                        if (topFolder) {
                          affectedFoldersSet.add(topFolder);
                        }
                      }
                    } catch {
                      // Ignore ENOENT or transient stat errors for vanished root entries
                    }
                  },
                );

                if (
                  generation !== vaultWatchGeneration ||
                  path.resolve(resolveUploadsDir()) !== watchedRoot
                ) {
                  return;
                }
                if (Date.now() - lastHttpMutationAt < 400) return;
              }
            }

            const affectedFolders = Array.from(affectedFoldersSet);
            cacheGeneration++;
            cachedFilesList = null;
            inflightFilesListPromise = null;
            if (fullRefresh) {
              clearFolderCatalog(null);
              clearStoredZipPlans(null);
            } else {
              const invalidDirKeys = [];
              for (const topFolder of affectedFolders) {
                const dirKey = path.resolve(watchedRoot, topFolder);
                invalidDirKeys.push(dirKey);
              }
              clearFolderCatalog(invalidDirKeys);
              clearStoredZipPlans(invalidDirKeys);
            }
            if (typeof broadcast === 'function') {
              broadcast({
                type: 'vault_changed',
                affectedFolders,
                fullRefresh,
              });
            }
          }, vaultWatchDebounceMs);
          vaultWatchTimer.unref?.();
        },
      );
      watcher?.unref?.();
      currentWatcher = watcher;
    } catch {}
  }

  function handleVaultDestinationChanged(nextDir) {
    diskSpaceCacheEpoch += 1;
    cachedFreeDiskBytes = null;
    cachedFreeDiskAt = 0;
    inflightDiskSpacePromise = null;
    invalidateCache(null);
    startVaultWatcher(nextDir);
  }

  let diskSpaceCacheEpoch = 0;
  let cachedFreeDiskBytes = null;
  let cachedFreeDiskAt = 0;
  let inflightDiskSpacePromise = null;

  startVaultWatcher(resolveUploadsDir());
  if (storageManager && typeof storageManager.onChange === 'function') {
    storageManager.onChange((nextDir) => {
      handleVaultDestinationChanged(nextDir);
    });
  }

  async function getFreeDiskBytes() {
    const now = Date.now();
    if (
      cachedFreeDiskBytes !== null &&
      now - cachedFreeDiskAt < DISK_SPACE_CACHE_TTL_MS
    ) {
      return cachedFreeDiskBytes;
    }
    if (inflightDiskSpacePromise) {
      return inflightDiskSpacePromise;
    }
    const epoch = diskSpaceCacheEpoch;
    const promise = (async () => {
      try {
        const st = await fs.promises.statfs(resolveUploadsDir());
        const freeBytes = Number(st.bavail) * Number(st.bsize);
        if (epoch === diskSpaceCacheEpoch) {
          cachedFreeDiskBytes = freeBytes;
          cachedFreeDiskAt = Date.now();
        }
        return freeBytes;
      } catch {
        return null;
      } finally {
        if (inflightDiskSpacePromise === promise) {
          inflightDiskSpacePromise = null;
        }
      }
    })();
    inflightDiskSpacePromise = promise;
    return promise;
  }

  function getCachedDiskSpaceInfo() {
    const now = Date.now();
    if (
      cachedFreeDiskBytes === null ||
      now - cachedFreeDiskAt >= DISK_SPACE_CACHE_TTL_MS
    ) {
      return null;
    }
    return {
      freeDiskBytes: cachedFreeDiskBytes,
      minFreeDiskBytes: MIN_FREE_DISK_BYTES,
      availableUploadBytes: Math.max(
        0,
        cachedFreeDiskBytes - MIN_FREE_DISK_BYTES,
      ),
    };
  }

  async function getDiskSpaceInfo() {
    const freeDiskBytes = await getFreeDiskBytes();
    if (freeDiskBytes === null) return null;
    return {
      freeDiskBytes,
      minFreeDiskBytes: MIN_FREE_DISK_BYTES,
      availableUploadBytes: Math.max(0, freeDiskBytes - MIN_FREE_DISK_BYTES),
    };
  }

  async function hasSufficientDiskSpace(requiredBytes = 0) {
    const freeBytes = await getFreeDiskBytes();
    if (freeBytes === null) return true;
    const needed = Math.max(0, Number(requiredBytes) || 0);
    return freeBytes - needed >= MIN_FREE_DISK_BYTES;
  }

  async function checkDiskQuotaMiddleware(req, res, next) {
    const contentLength =
      parseInt(req.headers['content-length'] || '0', 10) || 0;
    if (!(await hasSufficientDiskSpace(contentLength))) {
      return res
        .status(507)
        .json({ error: 'Insufficient disk space on host storage' });
    }
    next();
  }

  function checkUploadAllowedMiddleware(req, res, next) {
    const state = stateStore.getState();
    const isSimulatedPeer = Boolean(
      req.headers && req.headers['x-airbridge-simulated-peer'],
    );
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    if (
      !isHost &&
      state.roomSettings &&
      state.roomSettings.allowUploads === false
    ) {
      return res
        .status(403)
        .json({ error: 'File uploads are disabled by the room host' });
    }
    next();
  }

  function parseTargetedOptions(reqBody) {
    if (!reqBody || typeof reqBody !== 'object') return null;

    let targetRecipients = null;
    let maxDownloads = null;
    let expiresMinutes = null;

    if (reqBody.recipients) {
      try {
        const parsed =
          typeof reqBody.recipients === 'string'
            ? JSON.parse(reqBody.recipients)
            : reqBody.recipients;
        if (Array.isArray(parsed) && parsed.length > 0) {
          targetRecipients = parsed
            .map((id) => String(id).trim())
            .filter(Boolean);
          if (targetRecipients.length === 0) targetRecipients = null;
        }
      } catch {}
    }

    if (reqBody.maxDownloads) {
      const md = parseInt(reqBody.maxDownloads, 10);
      if (!isNaN(md) && md > 0) maxDownloads = md;
    }

    if (reqBody.expiresMinutes) {
      const em = parseInt(reqBody.expiresMinutes, 10);
      if (!isNaN(em) && em > 0) expiresMinutes = em;
    }

    if (!targetRecipients && !maxDownloads && !expiresMinutes) {
      return null;
    }

    return {
      recipientIds: targetRecipients || [],
      maxDownloads: maxDownloads || null,
      downloadCount: 0,
      expiresAt: expiresMinutes
        ? Date.now() + expiresMinutes * 60 * 1000
        : null,
    };
  }

  function normalizeGrantTargetKey(targetKey) {
    if (!targetKey) return '';
    if (stateStore && typeof stateStore.normalizeTargetedKey === 'function') {
      return stateStore.normalizeTargetedKey(targetKey);
    }
    return normalizeTargetedFileKey(targetKey, {
      caseInsensitive: Boolean(stateStore && stateStore.caseInsensitive),
    });
  }

  function getDownloadGrantKey(req, targetKey) {
    const devId =
      getClientDeviceId(req) || getNormalizedRemoteAddress(req) || 'anon';
    const canonicalKey = normalizeGrantTargetKey(targetKey);
    return `${devId}|${canonicalKey}`;
  }

  function hasActiveDownloadGrant(req, targetKey) {
    const canonicalKey = normalizeGrantTargetKey(targetKey);
    if (!canonicalKey) return false;
    const key = getDownloadGrantKey(req, canonicalKey);
    const grant = activeDownloadGrants.get(key);
    if (!grant) return false;
    const now = Date.now();
    if (grant.expiresAt > now) return true;
    const rawResumeHeader =
      req && req.headers ? req.headers['x-airbridge-resume-token'] : '';
    const clientResumeToken =
      typeof rawResumeHeader === 'string' ? rawResumeHeader.trim() : '';
    return Boolean(
      grant.resumeExpiresAt &&
      grant.resumeExpiresAt > now &&
      resumeTokensEqual(grant.resumeToken, clientResumeToken),
    );
  }

  function resumeTokensEqual(expectedToken, providedToken) {
    if (
      typeof expectedToken !== 'string' ||
      typeof providedToken !== 'string' ||
      !expectedToken ||
      expectedToken.length !== providedToken.length
    ) {
      return false;
    }
    const a = Buffer.from(expectedToken, 'utf8');
    const b = Buffer.from(providedToken, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  function consumeTargetedDownload(
    req,
    access,
    range = null,
    resumeOptions = null,
  ) {
    if (!access || !access.targetInfo || !access.targetKey) return true;
    const targetInfo = access.targetInfo;
    if (!targetInfo.maxDownloads) return true;

    const now = Date.now();
    const grantKey = getDownloadGrantKey(req, access.targetKey);
    const grant = activeDownloadGrants.get(grantKey);
    const contentSha256 =
      resumeOptions && typeof resumeOptions.contentSha256 === 'string'
        ? resumeOptions.contentSha256
        : null;
    const rawResumeHeader =
      req && req.headers ? req.headers['x-airbridge-resume-token'] : '';
    const clientResumeToken =
      typeof rawResumeHeader === 'string' ? rawResumeHeader.trim() : '';

    const deferCommit = Boolean(resumeOptions && resumeOptions.deferCommit);

    if (range && grant) {
      const withinActiveLease = grant.expiresAt > now;
      const validResumeLease =
        !withinActiveLease &&
        Boolean(grant.resumeExpiresAt && grant.resumeExpiresAt > now) &&
        resumeTokensEqual(grant.resumeToken, clientResumeToken) &&
        Boolean(
          grant.sha256 && contentSha256 && grant.sha256 === contentSha256,
        );

      if (withinActiveLease || validResumeLease) {
        const result = deferCommit
          ? reserveInFlightRange(grant, range.start, range.end)
          : insertCommittedRange(grant, range.start, range.end);
        if (result.ok) {
          grant.expiresAt = now + grantTtlMs;
          grant.resumeExpiresAt = now + resumeLeaseTtlMs;
          if (!grant.sha256 && contentSha256) {
            grant.sha256 = contentSha256;
          }
          if (resumeOptions && typeof resumeOptions === 'object') {
            resumeOptions.resumeToken = grant.resumeToken;
            resumeOptions.grant = grant;
            if (deferCommit) {
              resumeOptions.reservationId = result.id;
            }
          }
          return true;
        }
        if (result.reason !== 'overlap') {
          return false;
        }
      }
    }

    if (targetInfo.downloadCount >= targetInfo.maxDownloads) {
      return false;
    }

    targetInfo.downloadCount = (targetInfo.downloadCount || 0) + 1;
    if (range) {
      const resumeToken = crypto.randomBytes(24).toString('hex');
      const nextGrant = createRangeGrant({
        expiresAt: now + grantTtlMs,
        resumeExpiresAt: now + resumeLeaseTtlMs,
        resumeToken,
        sha256: contentSha256,
      });
      let reservationId = null;
      if (deferCommit) {
        const reserved = reserveInFlightRange(
          nextGrant,
          range.start,
          range.end,
        );
        if (reserved.ok) {
          reservationId = reserved.id;
        }
      } else {
        insertCommittedRange(nextGrant, range.start, range.end);
      }
      activeDownloadGrants.set(grantKey, nextGrant);
      if (resumeOptions && typeof resumeOptions === 'object') {
        resumeOptions.resumeToken = resumeToken;
        resumeOptions.grant = nextGrant;
        if (reservationId !== null) {
          resumeOptions.reservationId = reservationId;
        }
      }
    }
    if (typeof stateStore.recordTargetedDownload === 'function') {
      stateStore.recordTargetedDownload(
        access.targetKey,
        targetInfo.downloadCount,
      );
    } else {
      stateStore.save();
    }
    return true;
  }

  async function getDirectoryStatsAsync(dirPath, rootMtimeMs = null) {
    const dirKey = path.resolve(dirPath);
    let effectiveMtimeMs = rootMtimeMs;
    if (effectiveMtimeMs === null || effectiveMtimeMs === undefined) {
      try {
        const st = await fs.promises.stat(dirKey);
        effectiveMtimeMs = st.mtimeMs;
      } catch {
        effectiveMtimeMs = 0;
      }
    }

    const cached = dirStatsCache.get(dirKey);
    const now = Date.now();
    if (
      cached &&
      cached.mtimeMs === effectiveMtimeMs &&
      now - cached.cachedAt < FOLDER_CATALOG_CACHE_TTL_MS
    ) {
      dirStatsCache.delete(dirKey);
      dirStatsCache.set(dirKey, cached);
      return {
        count: cached.count,
        totalBytes: cached.totalBytes,
        entries: cached.entries,
      };
    }

    const existing = inflightDirStats.get(dirKey);
    if (existing && existing.mtimeMs === effectiveMtimeMs) {
      return existing.promise;
    }

    const entry = { mtimeMs: effectiveMtimeMs, promise: null };
    entry.promise = (async () => {
      try {
        const ROOT = path.resolve(resolveUploadsDir());
        const entries = await collectArchiveEntriesAsync(dirPath, '');
        let totalBytes = 0;
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i];
          totalBytes += e.size;
          const relFromUploads = path
            .relative(ROOT, e.fullPath)
            .replace(/\\/g, '/');
          e.relFromUploads = relFromUploads;
          e.normalizedKey = normalizeGrantTargetKey(relFromUploads);
        }
        const result = { count: entries.length, totalBytes, entries };
        if (inflightDirStats.get(dirKey) === entry) {
          const nowDone = Date.now();
          pruneExpiredFolderCatalog(nowDone);
          while (dirStatsCache.size >= FOLDER_CATALOG_CACHE_MAX) {
            const oldestKey = dirStatsCache.keys().next().value;
            if (oldestKey === undefined) break;
            dirStatsCache.delete(oldestKey);
          }
          dirStatsCache.set(dirKey, {
            mtimeMs: effectiveMtimeMs,
            count: result.count,
            totalBytes: result.totalBytes,
            entries,
            cachedAt: nowDone,
          });
        }
        return result;
      } finally {
        if (inflightDirStats.get(dirKey) === entry) {
          inflightDirStats.delete(dirKey);
        }
      }
    })();

    inflightDirStats.set(dirKey, entry);
    return entry.promise;
  }

  function applyArchivePrefix(entries, prefixDir) {
    if (!prefixDir) return entries;
    return entries.map((e) => ({
      fullPath: e.fullPath,
      archiveName: `${prefixDir}/${e.archiveName}`,
      size: e.size,
      mtimeMs: e.mtimeMs,
    }));
  }

  async function collectPermittedArchiveEntriesAsync(
    dirPath,
    req,
    precollectedEntries = null,
    rootMtimeMs = null,
    options = {},
  ) {
    const excludeAllTargeted = Boolean(options && options.excludeAllTargeted);
    const permitted = [];
    let excludedCount = 0;
    const ROOT = path.resolve(resolveUploadsDir());
    const rootWithSep = ROOT.endsWith(path.sep) ? ROOT : ROOT + path.sep;
    const isPosixSep = path.sep === '/';
    const canonicalDir = await canonicalizeVaultPathAsync(ROOT, dirPath);
    const entries =
      precollectedEntries ??
      (await getDirectoryStatsAsync(dirPath, rootMtimeMs)).entries;
    if (!canonicalDir.ok) {
      return { permitted: [], excludedCount: entries.length };
    }
    const canonicalDirRel = canonicalDir.relFromUploads || '';
    const targetedMap =
      stateStore && stateStore.targetedFiles instanceof Map
        ? stateStore.targetedFiles
        : null;

    const YIELD_BATCH_SIZE = 128;
    for (let i = 0; i < entries.length; i++) {
      if (i > 0 && (i & (YIELD_BATCH_SIZE - 1)) === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      const entry = entries[i];
      const entryArchiveRel = String(entry.archiveName || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '');
      let relFromUploads = entry.relFromUploads;
      if (entryArchiveRel) {
        relFromUploads = canonicalDirRel
          ? `${canonicalDirRel}/${entryArchiveRel}`
          : entryArchiveRel;
      } else if (!relFromUploads) {
        const rawRel = entry.fullPath.startsWith(rootWithSep)
          ? entry.fullPath.slice(rootWithSep.length)
          : path.relative(ROOT, entry.fullPath);
        relFromUploads = isPosixSep ? rawRel : rawRel.replace(/\\/g, '/');
      }
      const lookupKey =
        normalizeGrantTargetKey(relFromUploads) || entry.normalizedKey;
      const isTargeted =
        !targetedMap || !lookupKey || targetedMap.has(lookupKey);
      let access;
      if (excludeAllTargeted) {
        access = isTargeted
          ? {
              permitted: false,
              reason:
                'Targeted files cannot be accessed via public share links',
            }
          : { permitted: true };
      } else {
        access = isTargeted
          ? isClientPermittedForFile(req, relFromUploads)
          : { permitted: true };
      }
      if (access.permitted) {
        permitted.push({
          fullPath: entry.fullPath,
          archiveName: entry.archiveName,
          relFromUploads,
          filename: path.basename(entry.fullPath),
          size: entry.size,
          mtimeMs: entry.mtimeMs,
          access,
        });
      } else {
        excludedCount++;
      }
    }

    return { permitted, excludedCount };
  }

  async function getOrBuildStoredZipPlan({
    dirPath,
    prefixDir = '',
    permissionScope = 'all',
    entries = null,
    dirMtimeMs = null,
  }) {
    const resolvedDir = path.resolve(dirPath);
    const generation = cacheGeneration;
    const cacheKey = `${resolvedDir}\0${prefixDir}\0${generation}\0${permissionScope}`;
    const now = Date.now();

    const cached = storedZipPlanCache.get(cacheKey);
    if (cached) {
      if (now - cached.lastAccessedAt < STORED_ZIP_PLAN_CACHE_TTL_MS) {
        cached.lastAccessedAt = now;
        storedZipPlanCache.delete(cacheKey);
        storedZipPlanCache.set(cacheKey, cached);
        return cached;
      }
      storedZipPlanCache.delete(cacheKey);
    }

    const existing = inflightStoredZipPlans.get(cacheKey);
    if (existing) {
      return existing.promise;
    }

    const inflightEntry = { dirPath: resolvedDir, generation, promise: null };
    inflightEntry.promise = (async () => {
      try {
        const resolvedEntries =
          entries !== null
            ? entries
            : applyArchivePrefix(
                (await getDirectoryStatsAsync(dirPath, dirMtimeMs)).entries,
                prefixDir,
              );
        let totalRawBytes = 0;
        for (let i = 0; i < resolvedEntries.length; i++) {
          totalRawBytes += Number(resolvedEntries[i].size) || 0;
        }
        const zipPlan = buildStoredZipPlan(resolvedEntries);
        const nowDone = Date.now();
        const record = {
          zipPlan,
          totalRawBytes,
          dirPath: resolvedDir,
          generation,
          cachedAt: nowDone,
          lastAccessedAt: nowDone,
        };
        if (
          generation === cacheGeneration &&
          inflightStoredZipPlans.get(cacheKey) === inflightEntry
        ) {
          pruneExpiredStoredZipPlans(nowDone);
          while (storedZipPlanCache.size >= STORED_ZIP_PLAN_CACHE_MAX) {
            const oldestKey = storedZipPlanCache.keys().next().value;
            if (oldestKey === undefined) break;
            storedZipPlanCache.delete(oldestKey);
          }
          storedZipPlanCache.set(cacheKey, record);
        }
        return record;
      } finally {
        if (inflightStoredZipPlans.get(cacheKey) === inflightEntry) {
          inflightStoredZipPlans.delete(cacheKey);
        }
      }
    })();

    inflightStoredZipPlans.set(cacheKey, inflightEntry);
    return inflightEntry.promise;
  }

  function hasTargetedEntriesForRel(rawRel) {
    if (!stateStore.targetedFiles || stateStore.targetedFiles.size === 0)
      return false;
    if (!rawRel) return true;
    const rel = normalizeGrantTargetKey(rawRel);
    if (!rel) return false;
    const prefix = `${rel}/`;
    for (const key of stateStore.targetedFiles.keys()) {
      const normalizedKey = normalizeGrantTargetKey(key);
      if (normalizedKey === rel || normalizedKey.startsWith(prefix)) {
        return true;
      }
    }
    return false;
  }

  async function canPeerDeleteDirectoryAsync(
    req,
    canonicalTargetPath,
    canonicalRelFromUploads,
    dirMtimeMs = null,
  ) {
    const hasTargetedMap =
      stateStore && stateStore.targetedFiles instanceof Map;
    const normalizedRel = normalizeGrantTargetKey(canonicalRelFromUploads);
    if (
      hasTargetedMap &&
      normalizedRel &&
      !hasTargetedEntriesForRel(canonicalRelFromUploads)
    ) {
      return true;
    }
    const { excludedCount } = await collectPermittedArchiveEntriesAsync(
      canonicalTargetPath,
      req,
      null,
      dirMtimeMs,
    );
    return excludedCount === 0;
  }

  async function hasTargetedEntriesInDir(dirPath) {
    if (!stateStore.targetedFiles || stateStore.targetedFiles.size === 0)
      return false;
    const ROOT = path.resolve(resolveUploadsDir());
    const canonicalDir = await canonicalizeVaultPathAsync(ROOT, dirPath);
    const rawRel = canonicalDir.ok
      ? canonicalDir.relFromUploads
      : path.relative(ROOT, path.resolve(dirPath)).replace(/\\/g, '/');
    return hasTargetedEntriesForRel(rawRel);
  }

  /**
   * Checks whether the requesting client is allowed to see or download this file.
   * Host is ALWAYS allowed.
   * If file is targeted, clientDeviceId must be in recipientIds list.
   * Checks download limits and expiration.
   */
  function isClientPermittedForFile(req, fileKey) {
    return checkClientPermittedForFile(
      req,
      stateStore,
      fileKey,
      hasActiveDownloadGrant,
    );
  }

  // Two-phase upload preflight: checks root & nested collisions and triggers host review when needed
  router.post(
    '/upload-preflight',
    checkUploadAllowedMiddleware,
    async (req, res) => {
      try {
        const body = req.body || {};
        const requester = getPreflightRequester(req);
        const state = stateStore.getState();
        const requireReceiveReview = Boolean(
          state?.roomSettings?.requireReceiveReview,
        );
        const activeDir = path.resolve(resolveUploadsDir());

        const filesList = Array.isArray(body.files) ? body.files : null;
        let diskSpace = null;
        if (filesList && filesList.length > 0) {
          let totalRequestedBytes = 0;
          for (const fileEntry of filesList) {
            const rawSize = Number(fileEntry && fileEntry.size);
            if (Number.isFinite(rawSize) && rawSize > 0) {
              totalRequestedBytes += rawSize;
            }
          }
          const sufficient = await hasSufficientDiskSpace(totalRequestedBytes);
          diskSpace = await getDiskSpaceInfo();
          if (!sufficient) {
            return res.status(507).json({
              error: 'Insufficient disk space on host storage',
              freeDiskBytes: diskSpace ? diskSpace.freeDiskBytes : null,
              availableUploadBytes: diskSpace
                ? diskSpace.availableUploadBytes
                : 0,
              requiredBytes: totalRequestedBytes,
            });
          }
        }

        const result = await uploadPreflightManager.createPreflightSession({
          files: body.files,
          sender:
            typeof body.sender === 'string' && body.sender.trim()
              ? body.sender.trim()
              : 'Unknown Device',
          deviceId: requester.deviceId,
          clientIp: requester.clientIp,
          isHost: requester.isHost,
          destinationDir: activeDir,
          requireReceiveReview,
        });

        if (!result.ok) {
          return res.status(result.status || 400).json({
            error: result.error,
            ...(result.errorCode ? { errorCode: result.errorCode } : {}),
          });
        }

        if (result.status === 'pending' && typeof broadcast === 'function') {
          broadcast({
            type: 'incoming_transfer_review',
            session: result.reviewPayload,
          });
        }

        return res.json({
          success: true,
          status: result.status,
          sessionId: result.sessionId,
          ...(result.transferToken
            ? { transferToken: result.transferToken }
            : {}),
          ...(result.destinationDisplay
            ? { destinationDisplay: result.destinationDisplay }
            : {}),
          expiresAt: result.expiresAt,
          ...(result.timeoutMs ? { timeoutMs: result.timeoutMs } : {}),
          collisionCount: result.collisionCount,
          files: result.files,
          ...(diskSpace
            ? {
                freeDiskBytes: diskSpace.freeDiskBytes,
                availableUploadBytes: diskSpace.availableUploadBytes,
              }
            : {}),
        });
      } catch (err) {
        console.error('Error in /api/upload-preflight:', err);
        return res
          .status(500)
          .json({ error: 'Failed to run upload preflight' });
      }
    },
  );

  // Sender polls or long-polls preflight decision status
  router.get('/upload-preflight/:sessionId/status', async (req, res) => {
    try {
      const sessionId = String(req.params.sessionId || '').trim();
      if (!sessionId) {
        return res.status(400).json({ error: 'Missing sessionId' });
      }
      const requester = getPreflightRequester(req);
      const rawWaitMs =
        req.query && req.query.waitMs !== undefined
          ? Number(req.query.waitMs)
          : 0;
      const waitMs =
        !Number.isFinite(rawWaitMs) || rawWaitMs <= 0
          ? 0
          : rawWaitMs <= 250
            ? 250
            : rawWaitMs <= 1000
              ? 1000
              : rawWaitMs <= 5000
                ? 5000
                : 15000;
      const result = await uploadPreflightManager.getSessionStatus(
        sessionId,
        requester,
        waitMs,
      );
      if (!result.ok) {
        return res.status(result.status || 404).json({
          error: result.error,
          ...(result.errorCode ? { errorCode: result.errorCode } : {}),
        });
      }
      return res.json({
        success: true,
        ...result,
      });
    } catch (err) {
      console.error('Error in /api/upload-preflight/:sessionId/status:', err);
      return res
        .status(500)
        .json({ error: 'Failed to check preflight status' });
    }
  });

  // Strictly host-only collision preview endpoint for pending incoming transfer reviews
  router.post('/upload-preflight/:sessionId/preview', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res.status(403).json({
        error: 'Only the host machine can preview incoming transfer collisions',
      });
    }
    try {
      const sessionId = String(req.params.sessionId || '').trim();
      if (!sessionId) {
        return res.status(400).json({ error: 'Missing sessionId' });
      }
      const body = req.body || {};
      const destinationOverride =
        typeof body.destinationOverride === 'string'
          ? body.destinationOverride.trim()
          : null;

      const result = await uploadPreflightManager.previewPreflightSession({
        sessionId,
        destinationOverride,
        renames: body.renames,
      });

      if (!result.ok) {
        return res.status(result.status || 400).json({ error: result.error });
      }

      return res.json({
        success: true,
        ...result,
      });
    } catch (err) {
      console.error('Error in /api/upload-preflight/:sessionId/preview:', err);
      return res
        .status(500)
        .json({ error: 'Failed to preview transfer collisions' });
    }
  });

  // Strictly host-only decision endpoint for pending incoming transfer reviews
  router.post('/upload-preflight/:sessionId/decision', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res.status(403).json({
        errorCode: 'PREFLIGHT_HOST_ONLY_DECISION',
        error:
          'Only the host machine can approve or decline incoming transfers',
      });
    }
    try {
      const sessionId = String(req.params.sessionId || '').trim();
      if (!sessionId) {
        return res.status(400).json({ error: 'Missing sessionId' });
      }
      const body = req.body || {};
      const approved = Boolean(body.approved);
      const destinationOverride =
        typeof body.destinationOverride === 'string'
          ? body.destinationOverride.trim()
          : null;

      const result = await uploadPreflightManager.resolvePreflightSession({
        sessionId,
        approved,
        destinationOverride,
        renames: body.renames,
        conflictActions: body.conflictActions,
      });

      if (!result.ok) {
        return res.status(result.status || 400).json({
          error: result.error,
          ...(result.errorCode ? { errorCode: result.errorCode } : {}),
        });
      }

      if (typeof broadcast === 'function') {
        broadcast({
          type: 'incoming_transfer_review_resolved',
          sessionId,
          status: result.status,
        });
      }

      return res.json({
        success: true,
        ...result,
      });
    } catch (err) {
      console.error('Error in /api/upload-preflight/:sessionId/decision:', err);
      return res
        .status(500)
        .json({ error: 'Failed to process transfer decision' });
    }
  });

  function parseValidMtimeMs(raw) {
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw === 'boolean') return null;
    const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isFinite(num) || num < 0 || num > 8640000000000000) {
      return null;
    }
    return num;
  }

  function parseUploadedMtimesList(body) {
    if (!body || typeof body !== 'object') return null;
    if (body.mtimes !== undefined && body.mtimes !== '') {
      let parsed = null;
      if (Array.isArray(body.mtimes)) {
        parsed = body.mtimes;
      } else if (typeof body.mtimes === 'string') {
        try {
          parsed = JSON.parse(body.mtimes);
        } catch {
          parsed = null;
        }
      }
      if (Array.isArray(parsed)) {
        return parsed.map((entry) => parseValidMtimeMs(entry));
      }
    }
    if (body.mtimeMs !== undefined && body.mtimeMs !== '') {
      if (Array.isArray(body.mtimeMs)) {
        return body.mtimeMs.map((entry) => parseValidMtimeMs(entry));
      }
      if (
        typeof body.mtimeMs === 'string' &&
        body.mtimeMs.trim().startsWith('[')
      ) {
        try {
          const parsed = JSON.parse(body.mtimeMs);
          if (Array.isArray(parsed)) {
            return parsed.map((entry) => parseValidMtimeMs(entry));
          }
        } catch {
          return null;
        }
      }
      const single = parseValidMtimeMs(body.mtimeMs);
      return single !== null ? [single] : null;
    }
    return null;
  }

  async function applyFileMtimeBestEffort(filePath, mtimeMs) {
    const validMs = parseValidMtimeMs(mtimeMs);
    if (validMs === null) return;
    try {
      const mtimeDate = new Date(validMs);
      await fs.promises.utimes(filePath, mtimeDate, mtimeDate);
    } catch {
      // Ignore utimes errors on filesystems that do not support timestamp updates
    }
  }

  // Upload endpoint (supports targeted recipient list, ephemeral limits, and collisionPolicy)
  router.post(
    '/upload',
    checkUploadAllowedMiddleware,
    checkDiskQuotaMiddleware,
    upload.array('files'),
    async (req, res) => {
      if (!Array.isArray(req.files) || req.files.length === 0) {
        return res.status(400).json({ error: 'No files uploaded' });
      }

      const metaMap = uploadCollisionMeta ? uploadCollisionMeta.get(req) : null;
      const safeChunksDir = path.resolve(CHUNKS_TEMP_DIR);
      const activeUploadsDir = path.resolve(resolveUploadsDir());
      const releaseBatchPreflightReservations = () => {
        if (!metaMap) return;
        for (const f of req.files) {
          if (!f) continue;
          const entry =
            metaMap.get(f) ||
            (f.path ? metaMap.get(path.resolve(f.path)) : null) ||
            (f.filename ? metaMap.get(f.filename) : null);
          if (entry && entry.preflightReservation) {
            uploadPreflightManager.releaseApprovedUploadSlot(
              entry.preflightReservation,
            );
          }
        }
      };

      if (!(await hasSufficientDiskSpace())) {
        releaseBatchPreflightReservations();
        await Promise.all(
          req.files.map(async (f) => {
            if (!f || !f.path) return;
            const resolvedPath = path.resolve(f.path);
            const rel = path.relative(activeUploadsDir, resolvedPath);
            if (
              rel &&
              !rel.startsWith('..') &&
              !path.isAbsolute(rel) &&
              resolvedPath.startsWith(activeUploadsDir + path.sep)
            ) {
              await fs.promises.unlink(resolvedPath).catch(() => {});
            } else if (resolvedPath.startsWith(safeChunksDir + path.sep)) {
              await fs.promises.unlink(resolvedPath).catch(() => {});
            }
          }),
        );
        return res
          .status(507)
          .json({ error: 'Insufficient disk space on host storage' });
      }

      let expectedSha256s = null;
      if (
        req.body &&
        req.body.expectedSha256s !== undefined &&
        req.body.expectedSha256s !== ''
      ) {
        let parsedSha256s = null;
        try {
          parsedSha256s =
            typeof req.body.expectedSha256s === 'string'
              ? JSON.parse(req.body.expectedSha256s)
              : req.body.expectedSha256s;
        } catch {
          parsedSha256s = null;
        }
        if (!Array.isArray(parsedSha256s)) {
          releaseBatchPreflightReservations();
          await cleanupBatchUploadFiles(req.files, {
            metaMap,
            activeUploadsDir,
            safeChunksDir,
          });
          return res
            .status(400)
            .json({ error: 'Invalid expectedSha256s format' });
        }
        expectedSha256s = parsedSha256s;
      }

      const verifiedSha256ByPath = new Map();
      if (expectedSha256s) {
        let checksumFailed = false;
        const fallbackChecks = [];
        for (let i = 0; i < req.files.length; i++) {
          const file = req.files[i];
          if (!file || !file.path) continue;
          const skipEntry = metaMap ? metaMap.get(file.filename) : null;
          if (skipEntry && skipEntry.skipped) continue;

          const rawExpected =
            i < expectedSha256s.length ? expectedSha256s[i] : null;
          const expected =
            typeof rawExpected === 'string' ? rawExpected.trim() : '';
          if (!expected) continue;

          const resolvedFilePath = path.resolve(file.path);
          const fileMeta = metaMap ? metaMap.get(resolvedFilePath) : null;
          const fileUploadsRoot = path.resolve(
            fileMeta?.uploadsRoot || activeUploadsDir,
          );
          if (!resolvedFilePath.startsWith(fileUploadsRoot + path.sep)) {
            checksumFailed = true;
            break;
          }
          if (
            typeof file.sha256 === 'string' &&
            /^[a-f0-9]{64}$/i.test(file.sha256)
          ) {
            if (file.sha256.toLowerCase() !== expected.toLowerCase()) {
              checksumFailed = true;
              break;
            }
            verifiedSha256ByPath.set(
              resolvedFilePath,
              file.sha256.toLowerCase(),
            );
          } else {
            fallbackChecks.push({
              resolvedFilePath,
              fileUploadsRoot,
              expected: expected.toLowerCase(),
            });
          }
        }

        if (!checksumFailed && fallbackChecks.length > 0) {
          await mapWithConcurrency(
            fallbackChecks,
            BATCH_FS_CONCURRENCY,
            async ({ resolvedFilePath, fileUploadsRoot, expected }) => {
              if (checksumFailed) return;
              if (!resolvedFilePath.startsWith(fileUploadsRoot + path.sep)) {
                checksumFailed = true;
                return;
              }
              const actualSha256 = await computeFileSha256(resolvedFilePath);
              if (actualSha256.toLowerCase() !== expected) {
                checksumFailed = true;
              } else {
                verifiedSha256ByPath.set(
                  resolvedFilePath,
                  actualSha256.toLowerCase(),
                );
              }
            },
          );
        }

        if (checksumFailed) {
          releaseBatchPreflightReservations();
          await cleanupBatchUploadFiles(req.files, {
            metaMap,
            activeUploadsDir,
            safeChunksDir,
          });
          return res
            .status(400)
            .json({ error: 'Checksum mismatch: file corrupted in transit' });
        }
      }

      const uploadedMtimes = parseUploadedMtimesList(req.body);
      const targetedMeta = parseTargetedOptions(req.body);
      const uploadedFiles = [];
      const skippedFiles = [];
      const rootContextByPath =
        (uploadVaultContexts && uploadVaultContexts.get(req)) || new Map();
      const getRootContext = (rootDir) => {
        const resolvedRoot = path.resolve(rootDir);
        let ctx = rootContextByPath.get(resolvedRoot);
        if (!ctx) {
          ctx = {
            realRootPromise: null,
            verifiedDirs: new Set(),
          };
          rootContextByPath.set(resolvedRoot, ctx);
        }
        if (!ctx.realRootPromise) {
          ctx.realRootPromise = resolveVaultRealRootAsync(resolvedRoot).catch(
            () => null,
          );
        }
        return ctx;
      };

      const processedFiles = await mapWithConcurrency(
        req.files,
        BATCH_FS_CONCURRENCY,
        async (file, fileIndex) => {
          const resolvedFilePath = path.resolve(file.path);
          const skipEntry = metaMap ? metaMap.get(file.filename) : null;
          if (skipEntry && skipEntry.skipped) {
            if (resolvedFilePath.startsWith(safeChunksDir + path.sep)) {
              await fs.promises.unlink(resolvedFilePath).catch(() => {});
            }
            const existingRel = skipEntry.existingRelPath || file.originalname;
            return {
              skipped: true,
              preflightReservation: skipEntry.preflightReservation || null,
              record: {
                name: skipEntry.existingFileName || path.basename(existingRel),
                originalName: file.originalname,
                relativePath: existingRel,
                skipped: true,
                collisionAction: 'skip',
              },
            };
          }

          const fileMeta = metaMap ? metaMap.get(resolvedFilePath) : null;
          const fileUploadsRoot = path.resolve(
            fileMeta?.uploadsRoot || activeUploadsDir,
          );
          const requestedMtimeMs =
            uploadedMtimes && fileIndex < uploadedMtimes.length
              ? uploadedMtimes[fileIndex]
              : null;
          if (
            requestedMtimeMs !== null &&
            resolvedFilePath.startsWith(fileUploadsRoot + path.sep)
          ) {
            await applyFileMtimeBestEffort(resolvedFilePath, requestedMtimeMs);
          }
          const isActiveVault = fileUploadsRoot === activeUploadsDir;
          const rootCtx = getRootContext(fileUploadsRoot);
          const realRoot = await rootCtx.realRootPromise;
          const canonical = await canonicalizeVaultPathAsync(
            fileUploadsRoot,
            resolvedFilePath,
            {
              realRoot,
              verifiedDirs: rootCtx.verifiedDirs,
              includeStat: true,
            },
          );
          const relFromUploads =
            canonical.ok && canonical.relFromUploads
              ? canonical.relFromUploads
              : path
                  .relative(fileUploadsRoot, resolvedFilePath)
                  .replace(/\\/g, '/');
          const isInsideFolder = relFromUploads.includes('/');
          const topFolder = isInsideFolder
            ? relFromUploads.split('/')[0]
            : null;

          const uploadedDigest =
            verifiedSha256ByPath.get(resolvedFilePath) ||
            (typeof file.sha256 === 'string' &&
            /^[a-f0-9]{64}$/i.test(file.sha256)
              ? file.sha256.toLowerCase()
              : null);
          if (
            uploadedDigest &&
            fileUploadsRoot === path.resolve(resolveUploadsDir()) &&
            canonical.ok &&
            canonical.stat &&
            canonical.stat.isFile()
          ) {
            seedFileSha256Cache(relFromUploads, canonical.stat, uploadedDigest);
          }

          return {
            skipped: false,
            relFromUploads,
            file,
            fileMeta,
            topFolder,
            isActiveVault,
          };
        },
      );

      const targetedRelPaths = [];
      const inActiveVault = [];
      for (const item of processedFiles) {
        if (item.skipped) {
          if (item.preflightReservation) {
            uploadPreflightManager.completeApprovedUploadSlot(
              item.preflightReservation,
              null,
            );
          }
          skippedFiles.push(item.record);
          continue;
        }

        const { file, fileMeta, relFromUploads, topFolder, isActiveVault } =
          item;
        if (fileMeta && fileMeta.preflightReservation) {
          uploadPreflightManager.completeApprovedUploadSlot(
            fileMeta.preflightReservation,
            file.size,
          );
        }
        if (targetedMeta && stateStore.setTargetedFile) {
          const senderDeviceId = getClientDeviceId(req);
          const clonedMeta = {
            recipientIds: [...targetedMeta.recipientIds],
            ...(senderDeviceId ? { senderId: senderDeviceId } : {}),
            maxDownloads: targetedMeta.maxDownloads,
            downloadCount: 0,
            expiresAt: targetedMeta.expiresAt,
          };
          stateStore.setTargetedFile(relFromUploads, clonedMeta);
          targetedRelPaths.push(relFromUploads);
        }

        const record = {
          name: file.filename,
          originalName: file.originalname,
          relativePath: relFromUploads,
          folder: topFolder,
          size: file.size,
          mimetype: file.mimetype,
          path: `/api/files/${relFromUploads.split('/').map(encodeURIComponent).join('/')}`,
          uploadedAt: Date.now(),
          targeted: Boolean(
            targetedMeta && targetedMeta.recipientIds.length > 0,
          ),
          collisionAction: fileMeta?.suffixed
            ? 'auto_suffix'
            : fileMeta?.policy || 'none',
        };
        uploadedFiles.push(record);
        if (isActiveVault) {
          inActiveVault.push(record);
        }
      }

      if (targetedRelPaths.length > 0) {
        invalidateShareLinksForPaths(targetedRelPaths, {
          caseInsensitive: Boolean(stateStore && stateStore.caseInsensitive),
        });
      }

      if (targetedMeta && uploadedFiles.length > 0) {
        stateStore.save();
      }
      if (inActiveVault.length > 0) {
        invalidateCache(inActiveVault.map((f) => f.folder).filter(Boolean));
        const senderDeviceId = getClientDeviceId(req);
        broadcastFilesUploaded(
          inActiveVault,
          req.body.sender || 'Unknown Device',
          senderDeviceId,
        );
      }

      res.json({
        success: true,
        files: uploadedFiles,
        ...(skippedFiles.length > 0 ? { skippedFiles } : {}),
      });
    },
  );

  function maybeShortcutMultipartUpload(req, res, next) {
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (!contentType.startsWith('multipart/form-data')) {
      return next();
    }
    const multipartHandler = upload.fields([
      { name: 'files', maxCount: 50 },
      { name: 'file', maxCount: 50 },
    ]);
    return multipartHandler(req, res, next);
  }

  // iOS Shortcut quick-upload & text/URL deep-link handoff endpoint
  router.post(
    '/shortcut-share',
    checkUploadAllowedMiddleware,
    checkDiskQuotaMiddleware,
    maybeShortcutMultipartUpload,
    async (req, res) => {
      const incomingFiles = [];
      if (Array.isArray(req.files)) {
        incomingFiles.push(...req.files);
      } else if (req.files && typeof req.files === 'object') {
        if (Array.isArray(req.files.files)) {
          incomingFiles.push(...req.files.files);
        }
        if (Array.isArray(req.files.file)) {
          incomingFiles.push(...req.files.file);
        }
      }

      const rawTitle =
        typeof req.body?.title === 'string' ? req.body.title.trim() : '';
      const rawText =
        typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      const rawUrl =
        typeof req.body?.url === 'string' ? req.body.url.trim() : '';
      const hasTextPayload = Boolean(rawTitle || rawText || rawUrl);

      if (incomingFiles.length === 0 && !hasTextPayload) {
        return res
          .status(400)
          .json({ error: 'No files, text, or URL provided' });
      }

      if (incomingFiles.length === 0) {
        const params = new URLSearchParams();
        params.set('share_target', 'text');
        if (rawTitle) params.set('share_title', rawTitle.slice(0, 500));
        if (rawText) params.set('share_text', rawText.slice(0, 4000));
        if (rawUrl) params.set('share_url', rawUrl.slice(0, 2000));
        return res.json({
          success: true,
          kind: 'text',
          title: rawTitle,
          text: rawText,
          url: rawUrl,
          deepLink: `/?${params.toString()}`,
        });
      }

      const metaMap = uploadCollisionMeta ? uploadCollisionMeta.get(req) : null;
      const safeChunksDir = path.resolve(CHUNKS_TEMP_DIR);
      const activeUploadsDir = path.resolve(resolveUploadsDir());
      const releaseBatchPreflightReservations = () => {
        if (!metaMap) return;
        for (const f of incomingFiles) {
          if (!f) continue;
          const entry =
            metaMap.get(f) ||
            (f.path ? metaMap.get(path.resolve(f.path)) : null) ||
            (f.filename ? metaMap.get(f.filename) : null);
          if (entry && entry.preflightReservation) {
            uploadPreflightManager.releaseApprovedUploadSlot(
              entry.preflightReservation,
            );
          }
        }
      };

      if (!(await hasSufficientDiskSpace())) {
        releaseBatchPreflightReservations();
        await cleanupBatchUploadFiles(incomingFiles, {
          metaMap,
          activeUploadsDir,
          safeChunksDir,
        });
        return res
          .status(507)
          .json({ error: 'Insufficient disk space on host storage' });
      }

      const uploadedFiles = [];
      const skippedFiles = [];
      const inActiveVault = [];
      const rootContextByPath =
        (uploadVaultContexts && uploadVaultContexts.get(req)) || new Map();
      const getRootContext = (rootDir) => {
        const resolvedRoot = path.resolve(rootDir);
        let ctx = rootContextByPath.get(resolvedRoot);
        if (!ctx) {
          ctx = { realRootPromise: null, verifiedDirs: new Set() };
          rootContextByPath.set(resolvedRoot, ctx);
        }
        if (!ctx.realRootPromise) {
          ctx.realRootPromise = resolveVaultRealRootAsync(resolvedRoot).catch(
            () => null,
          );
        }
        return ctx;
      };

      const processedFiles = await mapWithConcurrency(
        incomingFiles,
        BATCH_FS_CONCURRENCY,
        async (file) => {
          const resolvedFilePath = path.resolve(file.path);
          const skipEntry = metaMap ? metaMap.get(file.filename) : null;
          if (skipEntry && skipEntry.skipped) {
            if (resolvedFilePath.startsWith(safeChunksDir + path.sep)) {
              await fs.promises.unlink(resolvedFilePath).catch(() => {});
            }
            const existingRel = skipEntry.existingRelPath || file.originalname;
            return {
              skipped: true,
              preflightReservation: skipEntry.preflightReservation || null,
              record: {
                name: skipEntry.existingFileName || path.basename(existingRel),
                originalName: file.originalname,
                relativePath: existingRel,
                skipped: true,
                collisionAction: 'skip',
              },
            };
          }

          const fileMeta = metaMap ? metaMap.get(resolvedFilePath) : null;
          const fileUploadsRoot = path.resolve(
            fileMeta?.uploadsRoot || activeUploadsDir,
          );
          const isActiveVault = fileUploadsRoot === activeUploadsDir;
          const rootCtx = getRootContext(fileUploadsRoot);
          const realRoot = await rootCtx.realRootPromise;
          const canonical = await canonicalizeVaultPathAsync(
            fileUploadsRoot,
            resolvedFilePath,
            {
              realRoot,
              verifiedDirs: rootCtx.verifiedDirs,
              includeStat: true,
            },
          );
          const relFromUploads =
            canonical.ok && canonical.relFromUploads
              ? canonical.relFromUploads
              : path
                  .relative(fileUploadsRoot, resolvedFilePath)
                  .replace(/\\/g, '/');
          const isInsideFolder = relFromUploads.includes('/');
          const topFolder = isInsideFolder
            ? relFromUploads.split('/')[0]
            : null;

          return {
            skipped: false,
            relFromUploads,
            file,
            fileMeta,
            topFolder,
            isActiveVault,
          };
        },
      );

      for (const item of processedFiles) {
        if (item.skipped) {
          if (item.preflightReservation) {
            uploadPreflightManager.completeApprovedUploadSlot(
              item.preflightReservation,
              null,
            );
          }
          skippedFiles.push(item.record);
          continue;
        }
        const { file, fileMeta, relFromUploads, topFolder, isActiveVault } =
          item;
        if (fileMeta && fileMeta.preflightReservation) {
          uploadPreflightManager.completeApprovedUploadSlot(
            fileMeta.preflightReservation,
            file.size,
          );
        }
        const record = {
          name: file.filename,
          originalName: file.originalname,
          relativePath: relFromUploads,
          folder: topFolder,
          size: file.size,
          mimetype: file.mimetype,
          path: `/api/files/${relFromUploads.split('/').map(encodeURIComponent).join('/')}`,
          uploadedAt: Date.now(),
          targeted: false,
          collisionAction: fileMeta?.suffixed
            ? 'auto_suffix'
            : fileMeta?.policy || 'none',
        };
        uploadedFiles.push(record);
        if (isActiveVault) {
          inActiveVault.push(record);
        }
      }

      if (inActiveVault.length > 0) {
        invalidateCache(inActiveVault.map((f) => f.folder).filter(Boolean));
        const senderDeviceId = getClientDeviceId(req);
        broadcastFilesUploaded(
          inActiveVault,
          (typeof req.body?.sender === 'string' && req.body.sender.trim()) ||
            'iOS Shortcut',
          senderDeviceId,
        );
      }

      const params = new URLSearchParams();
      params.set('share_target', 'files');
      params.set('shortcut_uploaded', String(uploadedFiles.length));
      if (rawTitle) params.set('share_title', rawTitle.slice(0, 500));
      if (rawText) params.set('share_text', rawText.slice(0, 4000));
      if (rawUrl) params.set('share_url', rawUrl.slice(0, 2000));

      return res.json({
        success: true,
        kind: 'files',
        files: uploadedFiles,
        uploadedCount: uploadedFiles.length,
        ...(skippedFiles.length > 0 ? { skippedFiles } : {}),
        ...(hasTextPayload
          ? { title: rawTitle, text: rawText, url: rawUrl }
          : {}),
        deepLink: `/?${params.toString()}`,
      });
    },
  );

  // Parallel Chunk Upload
  const maxActiveTransfersGlobal = resolvePositiveInt(
    options.maxActiveTransfersGlobal,
    'AIRBRIDGE_MAX_ACTIVE_TRANSFERS_GLOBAL',
    DEFAULT_MAX_ACTIVE_TRANSFERS_GLOBAL,
  );
  const maxActiveTransfersPerIp = resolvePositiveInt(
    options.maxActiveTransfersPerIp,
    'AIRBRIDGE_MAX_ACTIVE_TRANSFERS_PER_IP',
    DEFAULT_MAX_ACTIVE_TRANSFERS_PER_IP,
  );
  const parallelTransferIdleTimeoutMs = resolvePositiveInt(
    options.parallelTransferIdleTimeoutMs,
    'AIRBRIDGE_PARALLEL_TRANSFER_IDLE_TIMEOUT_MS',
    DEFAULT_PARALLEL_TRANSFER_IDLE_TIMEOUT_MS,
  );
  const parallelTransferPausedTimeoutMs = resolvePositiveInt(
    options.parallelTransferPausedTimeoutMs,
    'AIRBRIDGE_PARALLEL_TRANSFER_PAUSED_TIMEOUT_MS',
    DEFAULT_PARALLEL_TRANSFER_PAUSED_TIMEOUT_MS,
  );
  const parallelTransferCleanupIntervalMs = resolvePositiveInt(
    options.parallelTransferCleanupIntervalMs,
    'AIRBRIDGE_PARALLEL_TRANSFER_CLEANUP_INTERVAL_MS',
    DEFAULT_PARALLEL_TRANSFER_CLEANUP_INTERVAL_MS,
  );
  const newTransferRateWindowMs = resolvePositiveInt(
    options.newTransferRateWindowMs,
    'AIRBRIDGE_NEW_TRANSFER_RATE_WINDOW_MS',
    DEFAULT_NEW_TRANSFER_RATE_WINDOW_MS,
  );
  const maxNewTransfersPerIp = resolvePositiveInt(
    options.maxNewTransfersPerIp,
    'AIRBRIDGE_MAX_NEW_TRANSFERS_PER_IP',
    DEFAULT_MAX_NEW_TRANSFERS_PER_IP_PER_WINDOW,
  );
  const maxAbortedTransfers = resolvePositiveInt(
    options.maxAbortedTransfers,
    'AIRBRIDGE_MAX_ABORTED_TRANSFERS',
    DEFAULT_MAX_ABORTED_TRANSFERS,
  );

  const activeTransfers = new Map();
  // Single-flight map for concurrent first chunks of the same fileId
  const inflightTransferInits = new Map();
  // A lost response must not turn a retry into a new, incomplete transfer.
  const completedTransfers = new Map();
  // Tombstones for explicitly aborted parallel uploads so late chunks are rejected immediately.
  const abortedTransfers = new Map();
  // Per-IP sliding window timestamps for brand-new transfer creation to bound .part churn
  const newTransferTimestampsByIp = new Map();

  function getActiveTransferCountForIp(clientIp) {
    let count = 0;
    for (const t of activeTransfers.values()) {
      if (t.clientIp === clientIp) count++;
    }
    for (const pending of inflightTransferInits.values()) {
      if (pending.clientIp === clientIp) count++;
    }
    return count;
  }

  function pruneNewTransferTimestamps(clientIp, now) {
    const timestamps = newTransferTimestampsByIp.get(clientIp);
    if (!timestamps) return [];
    const cutoff = now - newTransferRateWindowMs;
    const recent = timestamps.filter((ts) => ts > cutoff);
    if (recent.length === 0) {
      newTransferTimestampsByIp.delete(clientIp);
    } else if (recent.length !== timestamps.length) {
      newTransferTimestampsByIp.set(clientIp, recent);
    }
    return recent;
  }

  function recordNewTransferCreation(clientIp, now) {
    const recent = pruneNewTransferTimestamps(clientIp, now);
    recent.push(now);
    newTransferTimestampsByIp.set(clientIp, recent);
  }

  function getTransferOwner(req) {
    const clientIp = getNormalizedRemoteAddress(req) || 'unknown';
    const isHost = isHostRequest(req);
    const ownerIp =
      isHost && isLoopbackAddress(clientIp) ? 'loopback' : clientIp;
    const deviceId = getClientDeviceId(req) || null;
    const verifiedSession = extractVerifiedSession(req);
    const sessionId =
      verifiedSession &&
      isCurrentSession(verifiedSession) &&
      typeof verifiedSession.sessionId === 'string'
        ? verifiedSession.sessionId
        : null;
    return {
      clientIp,
      ownerIp,
      isHost,
      deviceId,
      sessionId,
    };
  }

  function isTransferOwner(record, req) {
    if (!record) return false;
    const caller = getTransferOwner(req);
    if (Boolean(record.isHost) !== caller.isHost) {
      return false;
    }
    const recordOwnerIp =
      record.ownerIp ||
      (record.isHost && isLoopbackAddress(record.clientIp)
        ? 'loopback'
        : record.clientIp);
    if (recordOwnerIp !== caller.ownerIp) {
      return false;
    }
    if ((record.deviceId || null) !== caller.deviceId) {
      return false;
    }
    if ((record.sessionId || null) !== caller.sessionId) {
      return false;
    }
    return true;
  }

  function recordAbortedTransfer(safeFileId, owner, now = Date.now()) {
    if (abortedTransfers.has(safeFileId)) {
      abortedTransfers.delete(safeFileId);
    }
    abortedTransfers.set(safeFileId, {
      abortedAt: now,
      owner,
    });
    if (abortedTransfers.size > maxAbortedTransfers) {
      for (const [id, entry] of abortedTransfers.entries()) {
        if (now - entry.abortedAt > ABORTED_TRANSFER_TTL_MS) {
          abortedTransfers.delete(id);
        }
      }
      while (abortedTransfers.size > maxAbortedTransfers) {
        const oldestKey = abortedTransfers.keys().next().value;
        if (oldestKey === undefined) break;
        abortedTransfers.delete(oldestKey);
      }
    }
  }

  function isAbortedForRequest(safeFileId, req) {
    const entry = abortedTransfers.get(safeFileId);
    if (!entry) return false;
    if (Date.now() - entry.abortedAt > ABORTED_TRANSFER_TTL_MS) {
      abortedTransfers.delete(safeFileId);
      return false;
    }
    return isTransferOwner(entry.owner, req);
  }

  function releaseTransferPreflightReservation(transfer) {
    if (transfer && transfer.preflightReservation) {
      uploadPreflightManager.releaseApprovedUploadSlot(
        transfer.preflightReservation,
      );
    }
  }

  setInterval(() => {
    const now = Date.now();
    for (const [id, t] of completedTransfers.entries()) {
      if (now - t.completedAt > 10 * 60 * 1000) completedTransfers.delete(id);
    }
    for (const [id, t] of abortedTransfers.entries()) {
      if (now - t.abortedAt > ABORTED_TRANSFER_TTL_MS)
        abortedTransfers.delete(id);
    }
    for (const [id, t] of activeTransfers.entries()) {
      const idleLimit = t.paused
        ? parallelTransferPausedTimeoutMs
        : parallelTransferIdleTimeoutMs;
      if (now - t.lastActivity > idleLimit && t.activeWrites === 0) {
        releaseTransferPreflightReservation(t);
        activeTransfers.delete(id);
        fs.promises.unlink(t.partPath).catch(() => {});
      }
    }
    for (const ip of Array.from(newTransferTimestampsByIp.keys())) {
      pruneNewTransferTimestamps(ip, now);
    }
  }, parallelTransferCleanupIntervalMs).unref?.();

  const STRICT_FILE_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

  function validateStrictFileId(rawFileId) {
    if (typeof rawFileId !== 'string') return null;
    const trimmed = rawFileId.trim();
    if (!STRICT_FILE_ID_RE.test(trimmed)) return null;
    return trimmed;
  }

  const FALLBACK_TEMP_CHUNK_RE = /^chunk_\d+_[a-f0-9]+\.tmp$/i;

  function matchesTempChunkForFileId(entryName, safeFileId) {
    if (!entryName || typeof entryName !== 'string') return false;
    if (FALLBACK_TEMP_CHUNK_RE.test(entryName)) return false;
    return (
      entryName === safeFileId ||
      entryName.startsWith(`${safeFileId}_`) ||
      entryName.startsWith(`${safeFileId}.`) ||
      entryName.startsWith(`${safeFileId}-`) ||
      entryName.includes(`.${safeFileId}.`) ||
      entryName.includes(`_${safeFileId}_`) ||
      entryName.includes(`_${safeFileId}.`)
    );
  }

  async function cleanupTempChunksInDir(safeFileId) {
    const safeChunksDir = path.resolve(CHUNKS_TEMP_DIR);
    let removedCount = 0;
    let entries = [];
    try {
      entries = await fs.promises.readdir(safeChunksDir);
    } catch (err) {
      if (err && err.code === 'ENOENT') return 0;
      throw err;
    }

    for (const entryName of entries) {
      if (!matchesTempChunkForFileId(entryName, safeFileId)) continue;
      const candidatePath = path.resolve(safeChunksDir, entryName);
      const rel = path.relative(safeChunksDir, candidatePath);
      if (
        !rel ||
        rel.startsWith('..') ||
        path.isAbsolute(rel) ||
        !candidatePath.startsWith(safeChunksDir + path.sep)
      ) {
        continue;
      }
      try {
        const stat = await fs.promises.lstat(candidatePath);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        await fs.promises.unlink(candidatePath);
        removedCount++;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          console.warn(
            `[UploadAbort] Could not delete temp chunk ${entryName}:`,
            err.message,
          );
        }
      }
    }
    return removedCount;
  }

  async function unlinkPartPathSafely(partPath, transferUploadsRoot = null) {
    if (!partPath || typeof partPath !== 'string') return false;
    const uploadsRoot = path.resolve(
      transferUploadsRoot || resolveUploadsDir(),
    );
    const resolvedPart = path.resolve(partPath);
    const rel = path.relative(uploadsRoot, resolvedPart);
    if (
      !rel ||
      rel.startsWith('..') ||
      path.isAbsolute(rel) ||
      !resolvedPart.startsWith(uploadsRoot + path.sep)
    ) {
      return false;
    }
    if (!resolvedPart.endsWith('.part')) {
      return false;
    }
    try {
      const stat = await fs.promises.lstat(resolvedPart);
      if (!stat.isFile() || stat.isSymbolicLink()) return false;
      await fs.promises.unlink(resolvedPart);
      return true;
    } catch (err) {
      if (err && err.code === 'ENOENT') return false;
      throw err;
    }
  }

  function createHttpError(httpStatus, message, extra = null) {
    const err = new Error(message);
    err.httpStatus = httpStatus;
    if (extra && typeof extra === 'object') {
      Object.assign(err, extra);
    }
    return err;
  }

  function hasRequiredChunkMetadata(body) {
    return Boolean(
      body &&
      body.fileId !== undefined &&
      body.fileId !== '' &&
      body.chunkIndex !== undefined &&
      body.totalChunks !== undefined &&
      body.filename !== undefined &&
      body.filename !== '',
    );
  }

  function parseChunkMetadata(body) {
    const {
      fileId,
      chunkIndex,
      totalChunks,
      chunkSize,
      filename,
      relativePath,
      sender,
      fileSize,
      expectedSha256,
      mtimeMs,
    } = body || {};

    if (
      !fileId ||
      chunkIndex === undefined ||
      totalChunks === undefined ||
      !filename
    ) {
      throw createHttpError(
        400,
        'Missing or invalid parallel chunk upload parameters',
      );
    }

    const cIndex = Number(chunkIndex);
    const tChunks = Number(totalChunks);
    const cSize =
      chunkSize !== undefined ? Number(chunkSize) : 16 * 1024 * 1024;
    const safeFileId = String(fileId).replace(/[^a-zA-Z0-9_-]/g, '');
    const declaredSize = fileSize === undefined ? null : Number(fileSize);
    const requestedRelativePath = String(relativePath || filename);

    if (safeFileId.length < 4 || safeFileId.length > 128) {
      throw createHttpError(400, 'Invalid fileId format');
    }
    if (
      !Number.isInteger(tChunks) ||
      tChunks < 1 ||
      tChunks > MAX_TOTAL_CHUNKS
    ) {
      throw createHttpError(400, 'Invalid totalChunks value');
    }
    if (!Number.isInteger(cIndex) || cIndex < 0 || cIndex >= tChunks) {
      throw createHttpError(400, 'Chunk index out of bounds');
    }
    if (!Number.isInteger(cSize) || cSize < 1 || cSize > MAX_CHUNK_SIZE_BYTES) {
      throw createHttpError(400, 'Invalid chunkSize value');
    }
    if (
      declaredSize !== null &&
      (typeof fileSize !== 'string' ||
        fileSize.trim() === '' ||
        !Number.isSafeInteger(declaredSize) ||
        declaredSize < 0)
    ) {
      throw createHttpError(400, 'Invalid fileSize value');
    }
    if (
      declaredSize !== null &&
      tChunks !== Math.max(1, Math.ceil(declaredSize / cSize))
    ) {
      throw createHttpError(400, 'Chunk count does not match fileSize');
    }

    const position = cIndex * cSize;
    if (!Number.isSafeInteger(position) || position < 0) {
      throw createHttpError(400, 'Invalid chunk byte offset');
    }
    const expectedChunkSize =
      declaredSize !== null ? Math.min(cSize, declaredSize - position) : cSize;
    if (
      expectedChunkSize < 0 ||
      !Number.isSafeInteger(position + expectedChunkSize)
    ) {
      throw createHttpError(400, 'Invalid chunk byte offset');
    }
    const isLegacyFinalChunk = declaredSize === null && cIndex === tChunks - 1;

    return {
      safeFileId,
      cIndex,
      tChunks,
      cSize,
      filename: String(filename),
      requestedRelativePath,
      sender: sender || 'Unknown Device',
      declaredSize,
      expectedSha256: expectedSha256 ? String(expectedSha256).trim() : null,
      mtimeMs: parseValidMtimeMs(mtimeMs),
      position,
      expectedChunkSize,
      isLegacyFinalChunk,
    };
  }

  function validateTransferMatch(transfer, meta) {
    if (
      transfer.filename !== meta.filename ||
      transfer.totalChunks !== meta.tChunks ||
      transfer.chunkSize !== meta.cSize ||
      transfer.requestedRelativePath !== meta.requestedRelativePath ||
      transfer.fileSize !== meta.declaredSize
    ) {
      throw createHttpError(
        409,
        'Conflicting upload parameters for active fileId',
      );
    }
    if (transfer.finalizing) {
      throw createHttpError(409, 'Transfer already finalizing');
    }
  }

  async function getOrInitTransfer(req, meta) {
    const {
      safeFileId,
      tChunks,
      cSize,
      filename,
      requestedRelativePath,
      sender,
      declaredSize,
      expectedSha256,
      mtimeMs,
    } = meta;

    if (isAbortedForRequest(safeFileId, req)) {
      throw createHttpError(410, 'Upload was cancelled');
    }

    let transfer = activeTransfers.get(safeFileId);
    if (transfer) {
      assertTransferOwner(transfer, req, isTransferOwner, createHttpError);
      if (transfer.aborted) {
        throw createHttpError(410, 'Upload was cancelled');
      }
      validateTransferMatch(transfer, meta);
      if (!transfer.targetedMeta) {
        transfer.targetedMeta = parseTargetedOptions(req.body);
      }
      if (!transfer.expectedSha256 && expectedSha256) {
        transfer.expectedSha256 = expectedSha256;
      }
      if (transfer.mtimeMs === null && mtimeMs !== null) {
        transfer.mtimeMs = mtimeMs;
      }
      return { transfer, completed: null };
    }

    const pendingInit = inflightTransferInits.get(safeFileId);
    if (pendingInit) {
      transfer = await pendingInit.promise;
      assertTransferOwner(transfer, req, isTransferOwner, createHttpError);
      if (transfer.aborted || isAbortedForRequest(safeFileId, req)) {
        throw createHttpError(410, 'Upload was cancelled');
      }
      validateTransferMatch(transfer, meta);
      if (!transfer.targetedMeta) {
        transfer.targetedMeta = parseTargetedOptions(req.body);
      }
      if (!transfer.expectedSha256 && expectedSha256) {
        transfer.expectedSha256 = expectedSha256;
      }
      if (transfer.mtimeMs === null && mtimeMs !== null) {
        transfer.mtimeMs = mtimeMs;
      }
      return { transfer, completed: null };
    }

    const completed = completedTransfers.get(safeFileId);
    if (completed) {
      assertTransferOwner(completed, req, isTransferOwner, createHttpError);
      if (
        completed.filename !== filename ||
        completed.totalChunks !== tChunks ||
        completed.chunkSize !== cSize ||
        completed.relativePath !== requestedRelativePath ||
        completed.fileSize !== declaredSize
      ) {
        throw createHttpError(
          409,
          'Conflicting upload parameters for completed fileId',
        );
      }
      return { transfer: null, completed };
    }

    const owner = getTransferOwner(req);
    const clientIp = owner.clientIp;
    const now = Date.now();
    if (getActiveTransferCountForIp(clientIp) >= maxActiveTransfersPerIp) {
      throw createHttpError(
        429,
        'Too many concurrent parallel uploads from this device. Please wait for active uploads to finish.',
        { retryAfterSeconds: 2 },
      );
    }
    if (
      activeTransfers.size + inflightTransferInits.size >=
      maxActiveTransfersGlobal
    ) {
      throw createHttpError(
        503,
        'Server is at maximum concurrent parallel upload capacity. Please retry shortly.',
        { retryAfterSeconds: 2 },
      );
    }
    const recentTransfers = pruneNewTransferTimestamps(clientIp, now);
    if (recentTransfers.length >= maxNewTransfersPerIp) {
      const oldestTs = recentTransfers[0] || now;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldestTs + newTransferRateWindowMs - now) / 1000),
      );
      throw createHttpError(
        429,
        'Too many new parallel uploads started recently. Please wait a moment and retry.',
        { retryAfterSeconds },
      );
    }

    const initEntry = {
      clientIp,
      ownerIp: owner.ownerIp,
      isHost: owner.isHost,
      deviceId: owner.deviceId,
      sessionId: owner.sessionId,
      aborted: false,
      promise: null,
    };
    initEntry.promise = (async () => {
      if (!(await hasSufficientDiskSpace(declaredSize ?? tChunks * cSize))) {
        throw createHttpError(507, 'Insufficient disk space on host storage');
      }

      let ROOT = path.resolve(resolveUploadsDir());
      let effectiveRelInput = requestedRelativePath;
      let preflightCollisionPolicy = null;
      let preflightReservation = null;
      let preflightApprovedSize = null;

      const preflight = verifyUploadPreflightRequest({
        req,
        uploadPreflightManager,
        stateStore,
        rawRelPath: requestedRelativePath,
        declaredSize: declaredSize ?? tChunks * cSize,
        reserve: true,
      });
      if (!preflight.ok) {
        throw createHttpError(preflight.status, preflight.error);
      }
      if (preflight.approvedFile) {
        ROOT = path.resolve(preflight.approvedFile.uploadsRoot);
        effectiveRelInput = preflight.approvedFile.relativePath;
        preflightCollisionPolicy = preflight.approvedFile.policy;
        preflightReservation = preflight.approvedFile.reservation || null;
        preflightApprovedSize =
          typeof preflight.approvedFile.approvedSize === 'number'
            ? preflight.approvedFile.approvedSize
            : null;
      }

      try {
        const cleanRel = path
          .normalize(effectiveRelInput)
          .replace(/\\/g, '/')
          .replace(/^(\.\.[/\\])+/, '')
          .replace(/^\/+/, '');
        const resolvedFinalPath = path.resolve(ROOT, cleanRel);
        const rel = path.relative(ROOT, resolvedFinalPath);

        if (
          !rel ||
          rel.startsWith('..') ||
          path.isAbsolute(rel) ||
          !resolvedFinalPath.startsWith(ROOT + path.sep)
        ) {
          throw createHttpError(403, 'Access denied: Path traversal detected');
        }
        if (hasHiddenPathSegment(cleanRel) || hasHiddenPathSegment(rel)) {
          throw createHttpError(
            403,
            'Access denied: hidden dot-prefixed paths are not allowed',
          );
        }

        const targetDir = path.dirname(resolvedFinalPath);
        const dirRel = path.relative(ROOT, targetDir);
        if (
          targetDir !== ROOT &&
          (!dirRel ||
            dirRel.startsWith('..') ||
            path.isAbsolute(dirRel) ||
            !targetDir.startsWith(ROOT + path.sep))
        ) {
          throw createHttpError(403, 'Access denied: Invalid directory');
        }

        const baseName = path.basename(resolvedFinalPath);
        const canonicalFinal = await canonicalizeVaultPathAsync(
          ROOT,
          resolvedFinalPath,
        );
        if (!canonicalFinal.ok) {
          if (canonicalFinal.symlinkBlocked) {
            recordSecurityEvent('symlink_blocked', {
              ip: getNormalizedRemoteAddress(req),
              detail: `Upload chunk final path blocked: ${cleanRel.slice(0, 80)}`,
            });
            throw createHttpError(
              403,
              'Access denied: symbolic links are not allowed',
            );
          }
          throw createHttpError(403, 'Access denied: Path traversal detected');
        }
        const normalizedRel =
          canonicalFinal.relFromUploads || rel.replace(/\\/g, '/');
        const activeCollisionPolicy =
          preflightCollisionPolicy ||
          normalizeCollisionPolicy(
            stateStore.getState()?.roomSettings?.collisionPolicy,
          );
        if (
          (normalizedRel.includes('/') ||
            activeCollisionPolicy === 'overwrite') &&
          canonicalFinal.exists
        ) {
          const access = isClientPermittedForFile(req, normalizedRel);
          if (!access.permitted) {
            throw createHttpError(
              403,
              access.reason ||
                "Forbidden: cannot overwrite another recipient's targeted file",
            );
          }
        }

        if (targetDir !== ROOT && !targetDir.startsWith(ROOT + path.sep)) {
          throw createHttpError(403, 'Access denied: Invalid directory');
        }
        await fs.promises.mkdir(targetDir, { recursive: true });

        const partPath = path.resolve(
          targetDir,
          `.${baseName}.${safeFileId}.part`,
        );
        if (!(await isSafeVaultPathAsync(ROOT, partPath))) {
          recordSecurityEvent('symlink_blocked', {
            ip: getNormalizedRemoteAddress(req),
            detail: `Upload temp part path blocked: ${baseName.slice(0, 80)}`,
          });
          throw createHttpError(
            403,
            'Access denied: symbolic links are not allowed',
          );
        }
        const partRel = path.relative(ROOT, partPath);
        if (
          !partRel ||
          partRel.startsWith('..') ||
          path.isAbsolute(partRel) ||
          !partPath.startsWith(ROOT + path.sep)
        ) {
          throw createHttpError(403, 'Access denied: Invalid temp path');
        }

        const initHandle = await fs.promises.open(
          partPath,
          fs.constants.O_RDWR | fs.constants.O_CREAT,
        );
        try {
          // Immediately release descriptor so idle transfers hold zero OS file descriptors.
        } finally {
          await initHandle.close();
        }

        if (initEntry.aborted || isAbortedForRequest(safeFileId, req)) {
          await unlinkPartPathSafely(partPath, ROOT).catch(() => {});
          throw createHttpError(410, 'Upload was cancelled');
        }

        const created = {
          clientIp,
          ownerIp: owner.ownerIp,
          isHost: owner.isHost,
          deviceId: owner.deviceId,
          sessionId: owner.sessionId,
          uploadsRoot: ROOT,
          targetDir,
          baseName,
          partPath,
          resolvedFinalPath,
          received: new Set(),
          totalChunks: tChunks,
          chunkSize: cSize,
          filename,
          relativePath: cleanRel,
          requestedRelativePath,
          sender,
          senderDeviceId: getClientDeviceId(req),
          fileSize: declaredSize,
          expectedSize: declaredSize,
          expectedSha256,
          mtimeMs,
          preflightCollisionPolicy,
          preflightReservation,
          preflightApprovedSize,
          targetedMeta: parseTargetedOptions(req.body),
          activeWrites: 0,
          finalizing: false,
          aborted: false,
          paused: false,
          pausedAt: null,
          lastActivity: now,
        };
        activeTransfers.set(safeFileId, created);
        recordNewTransferCreation(clientIp, now);
        return created;
      } catch (err) {
        if (preflightReservation) {
          uploadPreflightManager.releaseApprovedUploadSlot(
            preflightReservation,
          );
        }
        throw err;
      }
    })();

    inflightTransferInits.set(safeFileId, initEntry);
    try {
      transfer = await initEntry.promise;
      return { transfer, completed: null };
    } finally {
      if (inflightTransferInits.get(safeFileId) === initEntry) {
        inflightTransferInits.delete(safeFileId);
      }
    }
  }

  const DIRECT_WRITE_BATCH_BYTES = 1024 * 1024; // 1 MiB writev batch size
  const directChunkResults = new WeakMap();

  async function writeBuffersFully(fileHandle, buffers, offset) {
    let remainingBuffers = buffers;
    let currentOffset = offset;
    while (remainingBuffers.length > 0) {
      const { bytesWritten } = await fileHandle.writev(
        remainingBuffers,
        currentOffset,
      );
      if (bytesWritten <= 0) {
        throw new Error('Short write to destination file');
      }
      currentOffset += bytesWritten;
      let toSkip = bytesWritten;
      let idx = 0;
      while (
        idx < remainingBuffers.length &&
        toSkip >= remainingBuffers[idx].length
      ) {
        toSkip -= remainingBuffers[idx].length;
        idx++;
      }
      if (idx >= remainingBuffers.length) {
        break;
      }
      if (toSkip > 0) {
        remainingBuffers = [
          remainingBuffers[idx].subarray(toSkip),
          ...remainingBuffers.slice(idx + 1),
        ];
      } else {
        remainingBuffers = remainingBuffers.slice(idx);
      }
    }
  }

  async function streamChunksToFileHandle({
    stream,
    fileHandle,
    startOffset = 0,
    maxBytes,
    isTruncated,
    isAborted,
    throttleSignal = null,
    onChunkActivity = null,
  }) {
    let bytesWritten = 0;
    let flushedBytes = 0;
    let pendingBuffers = [];
    let pendingBytes = 0;
    let oversized = false;

    for await (const chunk of stream) {
      if (isAborted && isAborted()) {
        continue;
      }
      if (oversized || isTruncated()) {
        continue;
      }
      if (bytesWritten + chunk.length > maxBytes) {
        oversized = true;
        pendingBuffers = [];
        pendingBytes = 0;
        continue;
      }
      if (
        bandwidthLimiter &&
        bandwidthLimiter.getRate() > 0 &&
        chunk.length > 0
      ) {
        try {
          await bandwidthLimiter.consume(chunk.length, throttleSignal);
        } catch (err) {
          if (
            (throttleSignal && throttleSignal.aborted) ||
            (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'))
          ) {
            break;
          }
          throw err;
        }
        if (onChunkActivity) {
          onChunkActivity();
        }
      }
      pendingBuffers.push(chunk);
      pendingBytes += chunk.length;
      bytesWritten += chunk.length;
      if (pendingBytes >= DIRECT_WRITE_BATCH_BYTES) {
        await writeBuffersFully(
          fileHandle,
          pendingBuffers,
          startOffset + flushedBytes,
        );
        flushedBytes += pendingBytes;
        pendingBuffers = [];
        pendingBytes = 0;
      }
    }

    if (
      !(isAborted && isAborted()) &&
      !oversized &&
      !isTruncated() &&
      pendingBuffers.length > 0
    ) {
      await writeBuffersFully(
        fileHandle,
        pendingBuffers,
        startOffset + flushedBytes,
      );
    }

    return { bytesWritten, oversized };
  }

  function markParallelTransferCompleted(safeFileId, transfer, file) {
    if (transfer && transfer.preflightReservation) {
      uploadPreflightManager.completeApprovedUploadSlot(
        transfer.preflightReservation,
        file?.skipped ? null : transfer.expectedSize,
      );
    }
    completedTransfers.set(safeFileId, {
      clientIp: transfer.clientIp,
      ownerIp: transfer.ownerIp,
      isHost: transfer.isHost,
      deviceId: transfer.deviceId,
      sessionId: transfer.sessionId,
      filename: transfer.filename,
      totalChunks: transfer.totalChunks,
      chunkSize: transfer.chunkSize,
      relativePath: transfer.requestedRelativePath,
      fileSize: transfer.fileSize,
      file,
      completedAt: Date.now(),
    });
    activeTransfers.delete(safeFileId);
  }

  function buildEmptyParallelUploadStatus(aborted) {
    return {
      exists: false,
      completed: false,
      aborted: Boolean(aborted),
      receivedChunks: [],
      totalChunks: 0,
      chunkSize: 0,
      fileSize: null,
      paused: false,
    };
  }

  function createDirectChunkStorage() {
    const safeChunksDir = path.resolve(CHUNKS_TEMP_DIR);

    return {
      _handleFile(req, file, cb) {
        let cbCalled = false;
        const finish = (err, info) => {
          if (cbCalled) return;
          cbCalled = true;
          cb(err, info);
        };

        let streamEnded = Boolean(file.stream.readableEnded);
        let streamTruncated = false;
        const onEnd = () => {
          streamEnded = true;
        };
        const onLimit = () => {
          streamTruncated = true;
        };
        file.stream.once('end', onEnd);
        file.stream.once('limit', onLimit);

        const isRequestAborted = () =>
          Boolean(
            req.aborted ||
            (req.destroyed && !req.readableEnded && !req.complete),
          );
        const isStreamComplete = () =>
          Boolean(streamEnded || file.stream.readableEnded);

        (async () => {
          // Standard path: metadata fields precede the chunk stream
          if (hasRequiredChunkMetadata(req.body)) {
            let meta;
            try {
              meta = parseChunkMetadata(req.body);
            } catch (err) {
              file.stream.resume();
              return finish(err);
            }

            let resolved;
            try {
              resolved = await getOrInitTransfer(req, meta);
            } catch (err) {
              file.stream.resume();
              return finish(err);
            }

            if (resolved.completed) {
              let bytesRead = 0;
              let oversized = false;
              const maxAllowed = Math.min(
                meta.expectedChunkSize,
                MAX_CHUNK_SIZE_BYTES,
              );
              for await (const chunk of file.stream) {
                bytesRead += chunk.length;
                if (bytesRead > maxAllowed) {
                  oversized = true;
                }
              }
              if (streamTruncated || oversized) {
                return finish(
                  createHttpError(
                    400,
                    'Chunk byte length does not match its expected file range',
                  ),
                );
              }
              if (!isStreamComplete() || isRequestAborted()) {
                return finish(createHttpError(499, 'Request aborted'));
              }
              if (
                !meta.isLegacyFinalChunk &&
                bytesRead !== meta.expectedChunkSize
              ) {
                return finish(
                  createHttpError(
                    400,
                    'Chunk byte length does not match its expected file range',
                  ),
                );
              }
              directChunkResults.set(req, {
                alreadyCompleted: true,
                completedFile: resolved.completed.file,
                parsedMeta: meta,
              });
              return finish(null, {
                size: bytesRead,
                directWritten: true,
              });
            }

            const { transfer } = resolved;
            const maxAllowedBytes = Math.min(
              meta.expectedChunkSize,
              MAX_CHUNK_SIZE_BYTES,
            );
            let fileHandle = null;
            let bytesWritten = 0;
            let oversized = false;

            transfer.activeWrites++;
            transfer.paused = false;
            transfer.pausedAt = null;
            transfer.lastActivity = Date.now();
            const chunkThrottleAbort = new AbortController();
            const onChunkReqAbort = () => {
              chunkThrottleAbort.abort();
            };
            req.once('aborted', onChunkReqAbort);
            req.once('close', onChunkReqAbort);
            try {
              if (
                transfer.aborted ||
                isAbortedForRequest(meta.safeFileId, req)
              ) {
                file.stream.resume();
                return finish(createHttpError(410, 'Upload was cancelled'));
              }
              fileHandle = await fs.promises.open(transfer.partPath, 'r+');
              ({ bytesWritten, oversized } = await streamChunksToFileHandle({
                stream: file.stream,
                fileHandle,
                startOffset: meta.position,
                maxBytes: maxAllowedBytes,
                isTruncated: () => streamTruncated,
                isAborted: () =>
                  transfer.aborted || isAbortedForRequest(meta.safeFileId, req),
                throttleSignal: chunkThrottleAbort.signal,
                onChunkActivity: () => {
                  transfer.lastActivity = Date.now();
                },
              }));
            } finally {
              req.off('aborted', onChunkReqAbort);
              req.off('close', onChunkReqAbort);
              chunkThrottleAbort.abort();
              if (fileHandle) {
                try {
                  await fileHandle.close();
                } catch {}
              }
              transfer.activeWrites--;
              transfer.lastActivity = Date.now();
              if (
                (transfer.aborted ||
                  isAbortedForRequest(meta.safeFileId, req)) &&
                transfer.activeWrites === 0
              ) {
                releaseTransferPreflightReservation(transfer);
                activeTransfers.delete(meta.safeFileId);
                await unlinkPartPathSafely(
                  transfer.partPath,
                  transfer.uploadsRoot,
                ).catch(() => {});
              }
            }

            if (transfer.aborted || isAbortedForRequest(meta.safeFileId, req)) {
              return finish(createHttpError(410, 'Upload was cancelled'));
            }

            const cleanupIfEmptyTransfer = async () => {
              if (
                transfer.received.size === 0 &&
                transfer.activeWrites === 0 &&
                !transfer.finalizing
              ) {
                releaseTransferPreflightReservation(transfer);
                activeTransfers.delete(meta.safeFileId);
                await fs.promises.unlink(transfer.partPath).catch(() => {});
              }
            };

            if (streamTruncated) {
              await cleanupIfEmptyTransfer();
              return finish(
                createHttpError(400, 'Chunk exceeds maximum allowed size'),
              );
            }
            if (!isStreamComplete() || isRequestAborted()) {
              await cleanupIfEmptyTransfer();
              return finish(createHttpError(499, 'Request aborted'));
            }
            if (!Number.isSafeInteger(meta.position + bytesWritten)) {
              await cleanupIfEmptyTransfer();
              return finish(createHttpError(400, 'Invalid chunk byte offset'));
            }
            if (
              oversized ||
              bytesWritten > meta.expectedChunkSize ||
              (!meta.isLegacyFinalChunk &&
                bytesWritten !== meta.expectedChunkSize)
            ) {
              await cleanupIfEmptyTransfer();
              return finish(
                createHttpError(
                  400,
                  'Chunk byte length does not match its expected file range',
                ),
              );
            }

            directChunkResults.set(req, {
              alreadyCompleted: false,
              transfer,
              parsedMeta: meta,
            });
            return finish(null, {
              size: bytesWritten,
              directWritten: true,
            });
          }

          // Fallback path: non-standard client sent `chunk` before required metadata fields
          const randomSuffix = crypto.randomBytes(16).toString('hex');
          const tempName = `chunk_${Date.now()}_${randomSuffix}.tmp`;
          const tempPath = path.resolve(safeChunksDir, tempName);
          if (!tempPath.startsWith(safeChunksDir + path.sep)) {
            file.stream.resume();
            return finish(createHttpError(500, 'Invalid temporary chunk path'));
          }

          let tempHandle = null;
          let bytesWritten = 0;
          let oversized = false;

          const fallbackThrottleAbort = new AbortController();
          const onFallbackReqAbort = () => {
            fallbackThrottleAbort.abort();
          };
          req.once('aborted', onFallbackReqAbort);
          req.once('close', onFallbackReqAbort);

          try {
            try {
              tempHandle = await fs.promises.open(tempPath, 'wx', 0o600);
            } catch (err) {
              if (err && err.code === 'ENOENT') {
                await fs.promises.mkdir(safeChunksDir, {
                  recursive: true,
                  mode: 0o700,
                });
                tempHandle = await fs.promises.open(tempPath, 'wx', 0o600);
              } else {
                throw err;
              }
            }

            ({ bytesWritten, oversized } = await streamChunksToFileHandle({
              stream: file.stream,
              fileHandle: tempHandle,
              startOffset: 0,
              maxBytes: MAX_CHUNK_SIZE_BYTES,
              isTruncated: () => streamTruncated,
              throttleSignal: fallbackThrottleAbort.signal,
            }));
          } catch (err) {
            if (tempHandle) {
              try {
                await tempHandle.close();
              } catch {}
              tempHandle = null;
            }
            await fs.promises.unlink(tempPath).catch(() => {});
            return finish(err);
          } finally {
            req.off('aborted', onFallbackReqAbort);
            req.off('close', onFallbackReqAbort);
            fallbackThrottleAbort.abort();
            if (tempHandle) {
              try {
                await tempHandle.close();
              } catch {}
            }
          }

          if (streamTruncated || oversized) {
            await fs.promises.unlink(tempPath).catch(() => {});
            return finish(
              createHttpError(400, 'Chunk exceeds maximum allowed size'),
            );
          }
          if (!isStreamComplete() || isRequestAborted()) {
            await fs.promises.unlink(tempPath).catch(() => {});
            return finish(createHttpError(499, 'Request aborted'));
          }

          return finish(null, {
            destination: safeChunksDir,
            filename: tempName,
            path: tempPath,
            size: bytesWritten,
            directWritten: false,
            isTempStaged: true,
          });
        })()
          .catch((err) => {
            try {
              file.stream.resume();
            } catch {}
            finish(err);
          })
          .finally(() => {
            file.stream.removeListener('end', onEnd);
            file.stream.removeListener('limit', onLimit);
          });
      },

      _removeFile(_req, file, cb) {
        if (file && file.isTempStaged && file.path) {
          const resolvedTemp = path.resolve(file.path);
          if (resolvedTemp.startsWith(safeChunksDir + path.sep)) {
            fs.promises
              .unlink(resolvedTemp)
              .catch(() => {})
              .finally(() => cb(null));
            return;
          }
        }
        cb(null);
      },
    };
  }

  const parallelChunkUpload =
    chunkUpload ||
    multer({
      storage: createDirectChunkStorage(),
      limits: { fileSize: MAX_CHUNK_SIZE_BYTES },
      fileHwm: 1024 * 1024,
    });

  function sendParallelChunkError(res, err) {
    if (
      err &&
      err.retryAfterSeconds &&
      Number.isFinite(err.retryAfterSeconds) &&
      !res.headersSent
    ) {
      res.setHeader(
        'Retry-After',
        String(Math.max(1, Math.ceil(err.retryAfterSeconds))),
      );
    }
    if (
      err &&
      err.httpStatus &&
      err.httpStatus >= 400 &&
      err.httpStatus < 600
    ) {
      if (err.httpStatus === 499) {
        if (!res.headersSent) res.status(499).end();
        return true;
      }
      res.status(err.httpStatus).json({ error: err.message });
      return true;
    }
    return false;
  }

  function parallelChunkUploadMiddleware(req, res, next) {
    parallelChunkUpload.single('chunk')(req, res, (err) => {
      if (!err) return next();
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res
          .status(400)
          .json({ error: 'Chunk exceeds maximum allowed size' });
      }
      if (sendParallelChunkError(res, err)) {
        return;
      }
      if (err.status && err.status >= 400 && err.status < 600) {
        return res.status(err.status).json({ error: err.message });
      }
      if (
        err.message === 'Request aborted' ||
        err.message === 'Request closed' ||
        err.code === 'ECONNRESET' ||
        err.type === 'request.aborted'
      ) {
        if (!res.headersSent) return res.status(499).end();
        return;
      }
      return next(err);
    });
  }

  router.post(
    '/upload-parallel',
    checkUploadAllowedMiddleware,
    checkDiskQuotaMiddleware,
    parallelChunkUploadMiddleware,
    async (req, res) => {
      const safeChunksDir = path.resolve(CHUNKS_TEMP_DIR);
      const directResult = directChunkResults.get(req) || null;
      directChunkResults.delete(req);
      const isDirectWritten = Boolean(
        req.file && req.file.directWritten && directResult,
      );
      const chunkFileName =
        !isDirectWritten && req.file && req.file.path
          ? path.basename(req.file.path)
          : '';
      const safeChunkPath = chunkFileName
        ? path.resolve(safeChunksDir, chunkFileName)
        : '';
      const isChunkValid =
        isDirectWritten ||
        (chunkFileName.length > 0 &&
          safeChunkPath.startsWith(safeChunksDir + path.sep));

      const cleanupTempChunk = async () => {
        if (
          !isDirectWritten &&
          chunkFileName.length > 0 &&
          safeChunkPath.startsWith(safeChunksDir + path.sep)
        ) {
          await fs.promises.unlink(safeChunkPath).catch(() => {});
        }
      };

      try {
        if (!req.file || !isChunkValid) {
          await cleanupTempChunk();
          return res.status(400).json({
            error: 'Missing or invalid parallel chunk upload parameters',
          });
        }

        if (isDirectWritten && directResult.alreadyCompleted) {
          return res.json({
            success: true,
            completed: true,
            file: directResult.completedFile,
          });
        }

        let meta;
        let transfer;

        if (isDirectWritten) {
          meta = directResult.parsedMeta;
          transfer = directResult.transfer;
          // Apply any late-arriving optional metadata fields (e.g., recipients or expectedSha256 appended after chunk)
          if (!transfer.targetedMeta) {
            transfer.targetedMeta = parseTargetedOptions(req.body);
          }
          if (!transfer.expectedSha256 && req.body && req.body.expectedSha256) {
            transfer.expectedSha256 = String(req.body.expectedSha256).trim();
          }
          if (transfer.mtimeMs === null) {
            const lateMtimeMs = parseValidMtimeMs(req.body && req.body.mtimeMs);
            if (lateMtimeMs !== null) {
              transfer.mtimeMs = lateMtimeMs;
            }
          }
          if (!transfer.senderDeviceId) {
            transfer.senderDeviceId = getClientDeviceId(req);
          }
        } else {
          meta = parseChunkMetadata(req.body);
          if (!Number.isSafeInteger(meta.position + req.file.size)) {
            await cleanupTempChunk();
            return res.status(400).json({ error: 'Invalid chunk byte offset' });
          }
          if (
            req.file.size > meta.expectedChunkSize ||
            (!meta.isLegacyFinalChunk &&
              req.file.size !== meta.expectedChunkSize)
          ) {
            await cleanupTempChunk();
            return res.status(400).json({
              error: 'Chunk byte length does not match its expected file range',
            });
          }

          const resolved = await getOrInitTransfer(req, meta);
          if (resolved.completed) {
            await cleanupTempChunk();
            return res.json({
              success: true,
              completed: true,
              file: resolved.completed.file,
            });
          }
          transfer = resolved.transfer;

          let fileHandle = null;
          transfer.activeWrites++;
          try {
            fileHandle = await fs.promises.open(transfer.partPath, 'r+');
            await pipeline(
              fs.createReadStream(safeChunkPath, {
                highWaterMark: 1024 * 1024,
              }),
              fileHandle.createWriteStream({
                start: meta.position,
                autoClose: true,
                highWaterMark: 1024 * 1024,
              }),
            );
          } finally {
            if (fileHandle) {
              try {
                await fileHandle.close();
              } catch {}
            }
            transfer.activeWrites--;
            await cleanupTempChunk();
            if (
              (transfer.aborted || isAbortedForRequest(meta.safeFileId, req)) &&
              transfer.activeWrites === 0
            ) {
              releaseTransferPreflightReservation(transfer);
              activeTransfers.delete(meta.safeFileId);
              await unlinkPartPathSafely(
                transfer.partPath,
                transfer.uploadsRoot,
              ).catch(() => {});
            }
          }
        }

        const { safeFileId, cIndex, tChunks, position, isLegacyFinalChunk } =
          meta;

        if (transfer.aborted || isAbortedForRequest(safeFileId, req)) {
          if (transfer.activeWrites === 0) {
            releaseTransferPreflightReservation(transfer);
            activeTransfers.delete(safeFileId);
            await unlinkPartPathSafely(
              transfer.partPath,
              transfer.uploadsRoot,
            ).catch(() => {});
          }
          return res.status(410).json({ error: 'Upload was cancelled' });
        }

        transfer.received.add(cIndex);
        if (isLegacyFinalChunk)
          transfer.expectedSize = position + req.file.size;
        transfer.paused = false;
        transfer.pausedAt = null;
        transfer.lastActivity = Date.now();

        if (
          transfer.received.size >= tChunks &&
          transfer.activeWrites === 0 &&
          !transfer.finalizing
        ) {
          transfer.finalizing = true;
          const uploadsRoot = path.resolve(
            transfer.uploadsRoot || resolveUploadsDir(),
          );
          const partPath = path.resolve(transfer.partPath);
          let finalDest = path.resolve(transfer.resolvedFinalPath);
          if (
            !partPath.startsWith(uploadsRoot + path.sep) ||
            !finalDest.startsWith(uploadsRoot + path.sep)
          ) {
            releaseTransferPreflightReservation(transfer);
            activeTransfers.delete(safeFileId);
            return res
              .status(403)
              .json({ error: 'Access denied: Path traversal detected' });
          }

          const partStat = await fs.promises.stat(partPath);
          const actualSize = partStat.size;
          if (
            typeof transfer.preflightApprovedSize === 'number' &&
            actualSize > transfer.preflightApprovedSize
          ) {
            releaseTransferPreflightReservation(transfer);
            activeTransfers.delete(safeFileId);
            await fs.promises.unlink(partPath).catch(() => {});
            return res.status(403).json({
              error:
                'Forbidden: uploaded file size exceeds the approved manifest size',
            });
          }
          if (actualSize !== transfer.expectedSize) {
            releaseTransferPreflightReservation(transfer);
            activeTransfers.delete(safeFileId);
            await fs.promises.unlink(partPath).catch(() => {});
            return res.status(400).json({
              error:
                'Uploaded file size does not match the expected complete file',
            });
          }

          const isInsideFolder = transfer.relativePath.includes('/');
          const collisionPolicy =
            transfer.preflightCollisionPolicy ||
            normalizeCollisionPolicy(
              stateStore.getState()?.roomSettings?.collisionPolicy,
            );

          if (isInsideFolder || collisionPolicy === 'overwrite') {
            const canonicalDest = await canonicalizeVaultPathAsync(
              uploadsRoot,
              finalDest,
            );
            if (!canonicalDest.ok) {
              releaseTransferPreflightReservation(transfer);
              activeTransfers.delete(safeFileId);
              await fs.promises.unlink(partPath).catch(() => {});
              return res.status(403).json({
                error: 'Access denied: symbolic links are not allowed',
              });
            }
            if (canonicalDest.exists) {
              const authRelPath =
                canonicalDest.relFromUploads || transfer.relativePath;
              const access = isClientPermittedForFile(req, authRelPath);
              if (!access.permitted) {
                releaseTransferPreflightReservation(transfer);
                activeTransfers.delete(safeFileId);
                await fs.promises.unlink(partPath).catch(() => {});
                return res.status(403).json({
                  error:
                    access.reason ||
                    "Forbidden: cannot overwrite another recipient's targeted file",
                });
              }
            }
          }

          let verifiedSha256 = null;
          if (transfer.expectedSha256) {
            const actualSha256 = await computeFileSha256(partPath);
            if (
              actualSha256.toLowerCase() !==
              transfer.expectedSha256.toLowerCase()
            ) {
              releaseTransferPreflightReservation(transfer);
              activeTransfers.delete(safeFileId);
              await fs.promises.unlink(partPath).catch(() => {});
              return res.status(400).json({
                error: 'Checksum mismatch: file corrupted in transit',
              });
            }
            verifiedSha256 = actualSha256.toLowerCase();
          }

          const placement = await placeParallelFileWithPolicy({
            uploadsRoot,
            partPath,
            targetDir: transfer.targetDir,
            baseName: transfer.baseName,
            finalDest,
            policy: collisionPolicy,
          });
          finalDest = placement.finalDest;

          if (placement.skipped) {
            const canonicalExisting = await canonicalizeVaultPathAsync(
              uploadsRoot,
              finalDest,
            );
            const relFromUploads =
              canonicalExisting.ok && canonicalExisting.relFromUploads
                ? canonicalExisting.relFromUploads
                : path.relative(uploadsRoot, finalDest).replace(/\\/g, '/');
            const topFolder = isInsideFolder
              ? relFromUploads.split('/')[0]
              : null;
            const storedName = path.basename(finalDest);
            let existingSize = transfer.expectedSize;
            try {
              existingSize = (await fs.promises.stat(finalDest)).size;
            } catch {}
            const skippedFileInfo = {
              name: storedName,
              originalName: transfer.filename,
              relativePath: relFromUploads,
              folder: topFolder,
              size: existingSize,
              mimetype: req.file.mimetype || 'application/octet-stream',
              path: `/api/files/${relFromUploads.split('/').map(encodeURIComponent).join('/')}`,
              uploadedAt: Date.now(),
              skipped: true,
              collisionAction: 'skip',
            };
            markParallelTransferCompleted(
              safeFileId,
              transfer,
              skippedFileInfo,
            );
            return res.json({
              success: true,
              completed: true,
              skipped: true,
              file: skippedFileInfo,
            });
          }

          if (
            transfer.mtimeMs !== null &&
            finalDest.startsWith(uploadsRoot + path.sep)
          ) {
            await applyFileMtimeBestEffort(finalDest, transfer.mtimeMs);
          }

          const stats = await fs.promises.stat(finalDest);
          const canonicalFinal = await canonicalizeVaultPathAsync(
            uploadsRoot,
            finalDest,
          );
          const relFromUploads =
            canonicalFinal.ok && canonicalFinal.relFromUploads
              ? canonicalFinal.relFromUploads
              : path.relative(uploadsRoot, finalDest).replace(/\\/g, '/');
          const topFolder = isInsideFolder
            ? relFromUploads.split('/')[0]
            : null;
          const storedName = path.basename(finalDest);

          if (
            verifiedSha256 &&
            path.resolve(resolveUploadsDir()) === uploadsRoot
          ) {
            seedFileSha256Cache(relFromUploads, stats, verifiedSha256);
          }

          if (transfer.targetedMeta && stateStore.setTargetedFile) {
            stateStore.setTargetedFile(relFromUploads, transfer.targetedMeta);
            invalidateShareLinksForPath(relFromUploads, {
              caseInsensitive: Boolean(
                stateStore && stateStore.caseInsensitive,
              ),
            });
            stateStore.save();
          }

          const fileInfo = {
            name: storedName,
            originalName: transfer.filename,
            relativePath: relFromUploads,
            folder: topFolder,
            size: stats.size,
            mimetype: req.file.mimetype || 'application/octet-stream',
            path: `/api/files/${relFromUploads.split('/').map(encodeURIComponent).join('/')}`,
            uploadedAt: Date.now(),
            targeted: Boolean(
              transfer.targetedMeta &&
              transfer.targetedMeta.recipientIds.length > 0,
            ),
            collisionAction: placement.suffixed
              ? 'auto_suffix'
              : collisionPolicy,
          };

          if (path.resolve(resolveUploadsDir()) === uploadsRoot) {
            invalidateCache(topFolder ? [topFolder] : []);
            broadcastFilesUploaded(
              [fileInfo],
              transfer.sender,
              transfer.senderDeviceId || getClientDeviceId(req),
            );
          }

          markParallelTransferCompleted(safeFileId, transfer, fileInfo);

          return res.json({
            success: true,
            completed: true,
            file: fileInfo,
          });
        }

        res.json({
          success: true,
          completed: false,
          chunkIndex: cIndex,
          receivedCount: transfer.received.size,
          totalChunks: tChunks,
        });
      } catch (err) {
        await cleanupTempChunk();
        if (sendParallelChunkError(res, err)) {
          return;
        }
        const failedId = String(req.body?.fileId || '').replace(
          /[^a-zA-Z0-9_-]/g,
          '',
        );
        const failedTransfer = activeTransfers.get(failedId);
        if (
          failedTransfer?.finalizing &&
          isTransferOwner(failedTransfer, req)
        ) {
          releaseTransferPreflightReservation(failedTransfer);
          activeTransfers.delete(failedId);
          await fs.promises.unlink(failedTransfer.partPath).catch(() => {});
        }
        console.error('Error in /api/upload-parallel:', err);
        res.status(500).json({ error: err.message });
      }
    },
  );

  async function handleAbortParallelUpload(req, res, rawFileId) {
    const lookup = resolveOwnedParallelTransfer({
      rawFileId,
      req,
      activeTransfers,
      inflightTransferInits,
      completedTransfers,
      validateStrictFileId,
      isTransferOwner,
    });
    if (!lookup.ok) {
      return res.status(lookup.status).json({ error: lookup.error });
    }
    const { safeFileId, active, pendingInit, completed } = lookup;

    if (completed) {
      return res.status(200).json({
        success: true,
        aborted: false,
        alreadyCompleted: true,
        removedCount: 0,
      });
    }

    if (!active && !pendingInit) {
      return res.status(200).json({
        success: true,
        aborted: true,
        removedCount: 0,
      });
    }

    const owner = getTransferOwner(req);
    recordAbortedTransfer(safeFileId, owner);

    let removedCount = 0;

    if (pendingInit) {
      pendingInit.aborted = true;
    }

    if (active) {
      active.aborted = true;
      releaseTransferPreflightReservation(active);
      activeTransfers.delete(safeFileId);
      if (active.activeWrites === 0) {
        const removedPart = await unlinkPartPathSafely(
          active.partPath,
          active.uploadsRoot,
        ).catch(() => false);
        if (removedPart) removedCount++;
      }
    }

    try {
      removedCount += await cleanupTempChunksInDir(safeFileId);
    } catch (err) {
      console.error('Error cleaning temp chunks during abort:', err);
      return res
        .status(500)
        .json({ error: 'Failed to clean temporary chunks' });
    }

    return res.status(200).json({
      success: true,
      aborted: true,
      removedCount,
    });
  }

  router.get(
    '/upload-parallel/:fileId/status',
    checkUploadAllowedMiddleware,
    (req, res) => {
      const lookup = resolveOwnedParallelTransfer({
        rawFileId: req.params.fileId,
        req,
        activeTransfers,
        inflightTransferInits,
        completedTransfers,
        validateStrictFileId,
        isTransferOwner,
        stopAtFirst: true,
      });
      if (!lookup.ok) {
        return res.status(lookup.status).json({ error: lookup.error });
      }
      const { safeFileId, active, pendingInit, completed } = lookup;

      if (active) {
        if (active.aborted || isAbortedForRequest(safeFileId, req)) {
          return res.status(200).json(buildEmptyParallelUploadStatus(true));
        }
        const receivedChunks = Array.from(active.received).sort(
          (a, b) => a - b,
        );
        return res.status(200).json({
          exists: true,
          completed: false,
          aborted: false,
          receivedChunks,
          totalChunks: active.totalChunks,
          chunkSize: active.chunkSize,
          fileSize: active.fileSize,
          paused: Boolean(active.paused),
          pausedAt: active.pausedAt || null,
        });
      }

      if (pendingInit) {
        return res.status(200).json({
          exists: true,
          completed: false,
          aborted: Boolean(pendingInit.aborted),
          receivedChunks: [],
          totalChunks: 0,
          chunkSize: 0,
          fileSize: null,
          paused: false,
        });
      }

      if (completed) {
        const receivedChunks = Array.from(
          { length: completed.totalChunks },
          (_, idx) => idx,
        );
        return res.status(200).json({
          exists: true,
          completed: true,
          aborted: false,
          receivedChunks,
          totalChunks: completed.totalChunks,
          chunkSize: completed.chunkSize,
          fileSize: completed.fileSize,
          paused: false,
          file: completed.file,
        });
      }

      if (isAbortedForRequest(safeFileId, req)) {
        return res.status(200).json(buildEmptyParallelUploadStatus(true));
      }

      return res.status(200).json(buildEmptyParallelUploadStatus(false));
    },
  );

  router.post(
    '/upload-parallel/:fileId/pause',
    checkUploadAllowedMiddleware,
    (req, res) => {
      const lookup = resolveOwnedParallelTransfer({
        rawFileId: req.params.fileId,
        req,
        activeTransfers,
        inflightTransferInits,
        completedTransfers,
        validateStrictFileId,
        isTransferOwner,
        stopAtFirst: true,
      });
      if (!lookup.ok) {
        return res.status(lookup.status).json({ error: lookup.error });
      }
      const { safeFileId, active, pendingInit, completed } = lookup;

      if (active) {
        if (active.aborted || isAbortedForRequest(safeFileId, req)) {
          return res.status(410).json({ error: 'Upload was cancelled' });
        }
        const now = Date.now();
        active.paused = true;
        active.pausedAt = now;
        active.lastActivity = now;
        return res.status(200).json({
          success: true,
          paused: true,
          pausedAt: now,
          ttlMs: parallelTransferPausedTimeoutMs,
          receivedChunks: Array.from(active.received).sort((a, b) => a - b),
          totalChunks: active.totalChunks,
        });
      }

      if (pendingInit) {
        return res.status(200).json({
          success: true,
          paused: true,
          ttlMs: parallelTransferPausedTimeoutMs,
          receivedChunks: [],
          totalChunks: 0,
        });
      }

      if (completed) {
        return res.status(200).json({
          success: true,
          paused: false,
          alreadyCompleted: true,
        });
      }

      if (isAbortedForRequest(safeFileId, req)) {
        return res.status(410).json({ error: 'Upload was cancelled' });
      }

      return res.status(404).json({ error: 'Active transfer not found' });
    },
  );

  router.post(
    '/upload-parallel/abort',
    checkUploadAllowedMiddleware,
    async (req, res) => {
      const rawFileId = req.body?.fileId;
      return handleAbortParallelUpload(req, res, rawFileId);
    },
  );

  router.delete(
    '/upload-parallel/:fileId',
    checkUploadAllowedMiddleware,
    async (req, res) => {
      return handleAbortParallelUpload(req, res, req.params.fileId);
    },
  );

  // Instant Camera Snap
  router.post(
    '/upload-snap',
    checkUploadAllowedMiddleware,
    checkDiskQuotaMiddleware,
    upload.single('file'),
    async (req, res) => {
      const metaMap = uploadCollisionMeta ? uploadCollisionMeta.get(req) : null;
      const snapEntry =
        metaMap && req.file
          ? metaMap.get(req.file) ||
            (req.file.path ? metaMap.get(path.resolve(req.file.path)) : null)
          : null;
      try {
        if (!req.file) {
          return res.status(400).json({ error: 'No image uploaded' });
        }

        const activeUploadsDir = path.resolve(resolveUploadsDir());
        const snapUploadsRoot = path.resolve(
          snapEntry?.uploadsRoot || activeUploadsDir,
        );
        if (!(await hasSufficientDiskSpace())) {
          if (snapEntry && snapEntry.preflightReservation) {
            uploadPreflightManager.releaseApprovedUploadSlot(
              snapEntry.preflightReservation,
            );
          }
          const safeUploadsDir = snapUploadsRoot;
          const snapFileName = path.basename(
            req.file ? req.file.path || req.file.filename || '' : '',
          );
          const safeSnapPath = path.resolve(safeUploadsDir, snapFileName);
          const isSnapValid =
            snapFileName.length > 0 &&
            safeSnapPath.startsWith(safeUploadsDir + path.sep);
          if (isSnapValid) {
            await fs.promises.unlink(safeSnapPath).catch(() => {});
          }
          return res
            .status(507)
            .json({ error: 'Insufficient disk space on host storage' });
        }

        const canonicalSnap = await canonicalizeVaultPathAsync(
          snapUploadsRoot,
          req.file.path,
        );
        const relFromUploads =
          canonicalSnap.ok && canonicalSnap.relFromUploads
            ? canonicalSnap.relFromUploads
            : path.relative(snapUploadsRoot, req.file.path).replace(/\\/g, '/');
        const targetedMeta = parseTargetedOptions(req.body);
        if (targetedMeta && stateStore.setTargetedFile) {
          stateStore.setTargetedFile(relFromUploads, targetedMeta);
          invalidateShareLinksForPath(relFromUploads, {
            caseInsensitive: Boolean(stateStore && stateStore.caseInsensitive),
          });
          stateStore.save();
        }

        const fileInfo = {
          name: req.file.filename,
          originalName: req.file.originalname,
          relativePath: relFromUploads,
          size: req.file.size,
          mimetype: req.file.mimetype || 'image/jpeg',
          path: `/api/files/${relFromUploads.split('/').map(encodeURIComponent).join('/')}`,
          uploadedAt: Date.now(),
          isSnap: true,
          note: req.body.note || '',
          targeted: Boolean(
            targetedMeta && targetedMeta.recipientIds.length > 0,
          ),
        };

        if (isMac) {
          execFile(
            'afplay',
            [
              '/System/Library/Components/CoreAudio.component/Contents/SharedSupport/SystemSounds/system/payment_success.caf',
            ],
            (err) => {
              if (err)
                execFile(
                  'afplay',
                  ['/System/Library/Sounds/Ping.aiff'],
                  () => {},
                );
            },
          );
        }

        if (snapUploadsRoot === activeUploadsDir) {
          const snapRelFromUploads = req.file.path
            ? path.relative(snapUploadsRoot, req.file.path).replace(/\\/g, '/')
            : '';
          const snapTopFolder = getTopFolderFromRelativePath(
            snapRelFromUploads,
            false,
          );
          invalidateCache(snapTopFolder ? [snapTopFolder] : []);
          broadcastFilesUploaded(
            [fileInfo],
            req.body.sender || 'Mobile Camera',
            getClientDeviceId(req),
          );
        }

        if (snapEntry && snapEntry.preflightReservation) {
          uploadPreflightManager.completeApprovedUploadSlot(
            snapEntry.preflightReservation,
            snapEntry.skipped ? null : req.file.size,
          );
        }

        res.json({ success: true, file: fileInfo });
      } catch (err) {
        if (snapEntry && snapEntry.preflightReservation) {
          uploadPreflightManager.releaseApprovedUploadSlot(
            snapEntry.preflightReservation,
          );
        }
        console.error('[Snap Upload Error]', err);
        res.status(500).json({ error: err.message });
      }
    },
  );

  async function scanSharedFilesCatalog() {
    const uploadsDir = resolveUploadsDir();
    let items;
    try {
      items = await fs.promises.readdir(uploadsDir);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        await fs.promises.mkdir(uploadsDir, { recursive: true });
        items = await fs.promises.readdir(uploadsDir);
      } else {
        throw err;
      }
    }
    const records = [];

    await mapWithConcurrency(items, CATALOG_SCAN_CONCURRENCY, async (item) => {
      if (item.startsWith('.')) return;
      const fullPath = path.join(uploadsDir, item);
      try {
        const stats = await fs.promises.lstat(fullPath);
        if (stats.isDirectory()) {
          const dirStats = await getDirectoryStatsAsync(
            fullPath,
            stats.mtimeMs,
          );
          records.push({
            item: {
              name: item,
              isDirectory: true,
              fileCount: dirStats.count,
              size: dirStats.totalBytes,
              modifiedAt: stats.mtimeMs,
              path: `/api/download-folder/${encodeURIComponent(item)}`,
            },
            fullPath,
            dirStats,
          });
        } else if (stats.isFile()) {
          records.push({
            item: {
              name: item,
              isDirectory: false,
              size: stats.size,
              modifiedAt: stats.mtimeMs,
              path: `/api/files/${encodeURIComponent(item)}`,
            },
            fullPath,
            dirStats: null,
          });
        }
      } catch {}
    });

    records.sort((a, b) => b.item.modifiedAt - a.item.modifiedAt);
    return {
      files: records.map((r) => r.item),
      records,
    };
  }

  function filterCatalogForPeer(req, records) {
    const filtered = [];
    const targetedMap =
      stateStore && stateStore.targetedFiles instanceof Map
        ? stateStore.targetedFiles
        : null;
    const targetedTopLevel =
      targetedMap && targetedMap.size > 0
        ? buildTargetedTopLevelSet(targetedMap, normalizeGrantTargetKey)
        : null;
    for (let i = 0; i < records.length; i++) {
      const { item, dirStats } = records[i];
      if (item.isDirectory) {
        if (!targetedTopLevel) {
          filtered.push(item);
          continue;
        }
        const normalizedDirName = normalizeGrantTargetKey(item.name);
        if (!normalizedDirName || !targetedTopLevel.has(normalizedDirName)) {
          filtered.push(item);
          continue;
        }
        const entries = dirStats.entries;
        let permittedCount = 0;
        let permittedBytes = 0;
        let excludedCount = 0;
        const folderPrefix = `${item.name}/`;
        for (let j = 0; j < entries.length; j++) {
          const entry = entries[j];
          if (
            targetedMap &&
            entry.normalizedKey &&
            !targetedMap.has(entry.normalizedKey)
          ) {
            permittedCount++;
            permittedBytes += Number(entry.size) || 0;
            continue;
          }
          const relFromUploads =
            entry.relFromUploads || `${folderPrefix}${entry.archiveName}`;
          const access = isClientPermittedForFile(req, relFromUploads);
          if (access.permitted) {
            permittedCount++;
            permittedBytes += Number(entry.size) || 0;
          } else {
            excludedCount++;
          }
        }
        if (excludedCount > 0 && permittedCount === 0) {
          continue;
        }
        if (excludedCount === 0) {
          filtered.push(item);
        } else {
          filtered.push({
            ...item,
            fileCount: permittedCount,
            size: permittedBytes,
          });
        }
      } else {
        const access = isClientPermittedForFile(req, item.name);
        if (access.permitted) {
          filtered.push(item);
        }
      }
    }
    return filtered;
  }

  function encodeVaultRelPath(relPath) {
    return String(relPath || '')
      .split('/')
      .filter(Boolean)
      .map(encodeURIComponent)
      .join('/');
  }

  function hasUnsafeRawRelPath(rawPath) {
    const str = String(rawPath || '');
    if (!str || str.includes('\0') || str.includes('\\')) return true;
    if (path.isAbsolute(str) || str.startsWith('/')) return true;
    const segments = str.split('/');
    for (const seg of segments) {
      if (seg === '..' || seg === '.') return true;
      if (seg.startsWith('.')) return true;
    }
    return false;
  }

  async function scanDirectoryEntries(req, resolvedDir, needsPeerFilter) {
    const ROOT = resolvedDir.ROOT;
    const dirFullPath = resolvedDir.fullPath;
    const dirRel = resolvedDir.relFromUploads;
    const dirents = await fs.promises.readdir(dirFullPath);
    const records = [];

    await mapWithConcurrency(
      dirents,
      CATALOG_SCAN_CONCURRENCY,
      async (item) => {
        if (!item || item.startsWith('.')) return;
        const childFullPath = path.resolve(dirFullPath, item);
        if (!childFullPath.startsWith(ROOT + path.sep)) return;
        try {
          const stats = await fs.promises.lstat(childFullPath);
          if (stats.isSymbolicLink()) return;
          const childRel = `${dirRel}/${item}`;
          const encodedChildRel = encodeVaultRelPath(childRel);
          if (stats.isDirectory()) {
            const dirStats = await getDirectoryStatsAsync(
              childFullPath,
              stats.mtimeMs,
            );
            records.push({
              item: {
                name: item,
                relPath: childRel,
                isDirectory: true,
                fileCount: dirStats.count,
                size: dirStats.totalBytes,
                modifiedAt: stats.mtimeMs,
                path: `/api/download-folder/${encodedChildRel}`,
              },
              fullPath: childFullPath,
              dirStats,
            });
          } else if (stats.isFile()) {
            records.push({
              item: {
                name: item,
                relPath: childRel,
                isDirectory: false,
                size: stats.size,
                modifiedAt: stats.mtimeMs,
                path: `/api/files/${encodedChildRel}`,
              },
              fullPath: childFullPath,
              dirStats: null,
            });
          }
        } catch {}
      },
    );

    records.sort((a, b) => b.item.modifiedAt - a.item.modifiedAt);

    if (!needsPeerFilter) {
      return { files: records.map((r) => r.item), forbidden: false };
    }

    const filtered = [];
    let excludedAny = 0;
    let permittedAny = 0;

    for (const { item, dirStats } of records) {
      if (item.isDirectory) {
        const entries =
          dirStats && Array.isArray(dirStats.entries) ? dirStats.entries : [];
        let permittedCount = 0;
        let permittedBytes = 0;
        let excludedCount = 0;
        for (let j = 0; j < entries.length; j++) {
          const entry = entries[j];
          const relFromUploads =
            entry.relFromUploads || `${item.relPath}/${entry.archiveName}`;
          const access = isClientPermittedForFile(req, relFromUploads);
          if (access.permitted) {
            permittedCount++;
            permittedBytes += Number(entry.size) || 0;
          } else {
            excludedCount++;
          }
        }
        if (excludedCount > 0 && permittedCount === 0) {
          excludedAny++;
          continue;
        }
        permittedAny++;
        if (excludedCount === 0) {
          filtered.push(item);
        } else {
          filtered.push({
            ...item,
            fileCount: permittedCount,
            size: permittedBytes,
          });
        }
      } else {
        const access = isClientPermittedForFile(req, item.relPath);
        if (access.permitted) {
          permittedAny++;
          filtered.push(item);
        } else {
          excludedAny++;
        }
      }
    }

    if (excludedAny > 0 && permittedAny === 0) {
      return { files: [], forbidden: true };
    }
    return { files: filtered, forbidden: false };
  }

  // List files (supports optional ?dir={rel_path} for recursive browsing, while keeping root catalog cache intact)
  router.get('/files', async (req, res) => {
    const isHost =
      isHostRequest(req) &&
      !(req.headers && req.headers['x-airbridge-simulated-peer']);
    const hasTargeted = Boolean(
      stateStore.targetedFiles && stateStore.targetedFiles.size > 0,
    );
    const needsPeerFilter = !isHost && hasTargeted;

    const rawDirParam =
      typeof req.query?.dir === 'string' ? req.query.dir.trim() : '';
    if (rawDirParam) {
      if (hasUnsafeRawRelPath(rawDirParam)) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      try {
        const resolvedDir = await resolveSafeVaultEntry(req, rawDirParam, {
          alreadyDecoded: true,
          invalidPathMessage: 'Forbidden',
          notFoundMessage: 'Folder not found',
          expectedType: 'directory',
          wrongTypeMessage: 'Requested path is not a folder',
          symlinkDetailPrefix: 'Directory listing blocked',
        });
        if (!resolvedDir.ok) {
          return res
            .status(resolvedDir.status)
            .json({ error: resolvedDir.error });
        }
        const { files, forbidden } = await scanDirectoryEntries(
          req,
          resolvedDir,
          needsPeerFilter,
        );
        if (forbidden) {
          return res.status(403).json({ error: 'Forbidden' });
        }
        return res.json({
          dir: resolvedDir.relFromUploads,
          files,
        });
      } catch {
        return res.status(500).json({ error: 'Failed to read directory' });
      }
    }

    const now = Date.now();

    if (cachedFilesList && now - lastFilesListTime < 5000) {
      const files = needsPeerFilter
        ? filterCatalogForPeer(req, cachedFilesList.records)
        : cachedFilesList.files;
      return res.json({ files });
    }

    try {
      let scanPromise = inflightFilesListPromise;
      if (!scanPromise || inflightFilesListGeneration !== cacheGeneration) {
        const scanGen = cacheGeneration;
        let createdPromise;
        createdPromise = (async () => {
          try {
            const catalog = await scanSharedFilesCatalog();
            if (scanGen === cacheGeneration) {
              cachedFilesList = catalog;
              lastFilesListTime = Date.now();
            }
            return catalog;
          } finally {
            if (inflightFilesListPromise === createdPromise) {
              inflightFilesListPromise = null;
            }
          }
        })();
        inflightFilesListPromise = createdPromise;
        inflightFilesListGeneration = scanGen;
        scanPromise = createdPromise;
      }

      const catalog = await scanPromise;
      const files = needsPeerFilter
        ? filterCatalogForPeer(req, catalog.records)
        : catalog.files;
      return res.json({ files });
    } catch {
      res.status(500).json({ error: 'Failed to read directory' });
    }
  });

  async function resolveSafeVaultEntry(
    req,
    rawInputPath,
    {
      alreadyDecoded = false,
      invalidPathMessage = 'Forbidden',
      notFoundMessage = 'File not found',
      expectedType = null,
      wrongTypeMessage = 'Invalid target type',
      symlinkDetailPrefix = 'Vault path blocked',
    } = {},
  ) {
    let reqPath;
    if (alreadyDecoded) {
      reqPath = String(rawInputPath || '');
    } else {
      try {
        reqPath = decodeURIComponent(rawInputPath || '');
      } catch {
        return { ok: false, status: 400, error: 'Invalid path encoding' };
      }
    }

    const ROOT = path.resolve(resolveUploadsDir());
    const cleanPath = path
      .normalize(reqPath)
      .replace(/\\/g, '/')
      .replace(/^(\.\.[/\\])+/, '')
      .replace(/^\/+/, '');
    const fullPath = path.resolve(ROOT, cleanPath);
    const rel = path.relative(ROOT, fullPath);

    if (
      !rel ||
      rel.startsWith('..') ||
      path.isAbsolute(rel) ||
      !fullPath.startsWith(ROOT + path.sep)
    ) {
      return { ok: false, status: 403, error: invalidPathMessage };
    }
    if (hasHiddenPathSegment(rel)) {
      return { ok: false, status: 403, error: 'Forbidden' };
    }
    const canonical = await canonicalizeVaultPathAsync(ROOT, fullPath, {
      includeStat: true,
    });
    if (!canonical.ok) {
      if (canonical.symlinkBlocked) {
        recordSecurityEvent('symlink_blocked', {
          ip: getNormalizedRemoteAddress(req),
          detail: `${symlinkDetailPrefix}: ${cleanPath.slice(0, 80)}`,
        });
      }
      return { ok: false, status: 403, error: 'Forbidden' };
    }
    if (!canonical.exists || !canonical.stat) {
      return { ok: false, status: 404, error: notFoundMessage };
    }
    const stat = canonical.stat;
    const canonicalRelFromUploads =
      canonical.relFromUploads || rel.replace(/\\/g, '/');
    if (hasHiddenPathSegment(canonicalRelFromUploads)) {
      return { ok: false, status: 403, error: 'Forbidden' };
    }

    if (expectedType === 'directory' && !stat.isDirectory()) {
      return { ok: false, status: 400, error: wrongTypeMessage };
    }
    if (expectedType === 'file' && !stat.isFile()) {
      return { ok: false, status: 400, error: wrongTypeMessage };
    }

    return {
      ok: true,
      ROOT,
      fullPath: canonical.canonicalFullPath || fullPath,
      rel: canonicalRelFromUploads,
      relFromUploads: canonicalRelFromUploads,
      stat,
    };
  }

  const digestCache =
    injectedDigestCache ||
    new FileDigestCache({
      dataDir:
        stateStore && typeof stateStore.appDataDir === 'string'
          ? stateStore.appDataDir
          : null,
      caseInsensitive: Boolean(stateStore && stateStore.caseInsensitive),
    });
  if (stateStore && typeof stateStore.registerFlushHook === 'function') {
    stateStore.registerFlushHook(() => digestCache.flush());
  }
  const fileSha256Cache = new Map();
  const inflightFileSha256 = new Map();

  // Hydrate hot in-memory SHA-256 cache from the persisted digest index on startup
  {
    const persistedEntries = digestCache.entries();
    const startIdx = Math.max(
      0,
      persistedEntries.length - FILE_SHA256_CACHE_MAX,
    );
    for (let i = startIdx; i < persistedEntries.length; i++) {
      const [relKey, entry] = persistedEntries[i];
      fileSha256Cache.set(relKey, entry);
    }
  }

  function putInMemoryFileSha256(relKey, entry) {
    if (fileSha256Cache.has(relKey)) {
      fileSha256Cache.delete(relKey);
    } else {
      while (fileSha256Cache.size >= FILE_SHA256_CACHE_MAX) {
        const oldestKey = fileSha256Cache.keys().next().value;
        if (oldestKey === undefined) break;
        fileSha256Cache.delete(oldestKey);
      }
    }
    fileSha256Cache.set(relKey, entry);
  }

  function lookupCachedFileSha256(relFromUploads, stat) {
    if (
      !stat ||
      typeof stat.size !== 'number' ||
      typeof stat.mtimeMs !== 'number'
    ) {
      return null;
    }
    const relKey = digestCache.normalizeKey(relFromUploads);
    if (!relKey) return null;

    const memEntry = fileSha256Cache.get(relKey);
    if (memEntry) {
      if (memEntry.size === stat.size && memEntry.mtimeMs === stat.mtimeMs) {
        // Refresh LRU insertion order
        fileSha256Cache.delete(relKey);
        fileSha256Cache.set(relKey, memEntry);
        return memEntry.sha256;
      }
      // File size or mtimeMs changed: invalidate both in-memory and persisted entries
      fileSha256Cache.delete(relKey);
      digestCache.delete(relKey);
      return null;
    }

    const persisted = digestCache.get(relKey, stat);
    if (persisted) {
      putInMemoryFileSha256(relKey, {
        sha256: persisted,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      });
      return persisted;
    }
    return null;
  }

  function seedFileSha256Cache(relFromUploads, stat, digest) {
    if (
      !stat ||
      typeof stat.size !== 'number' ||
      typeof stat.mtimeMs !== 'number'
    ) {
      return null;
    }
    const relKey = digestCache.normalizeKey(relFromUploads);
    const normalized =
      typeof digest === 'string' ? digest.trim().toLowerCase() : '';
    if (!relKey || !/^[a-f0-9]{64}$/.test(normalized)) {
      return null;
    }
    putInMemoryFileSha256(relKey, {
      sha256: normalized,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    });
    digestCache.set(relKey, stat, normalized);
    return normalized;
  }

  function removeCachedFileSha256(relPaths) {
    const list = Array.isArray(relPaths) ? relPaths : [relPaths];
    const hasValidKey = list.some((relPath) =>
      Boolean(digestCache.normalizeKey(relPath)),
    );
    if (!hasValidKey) return;

    deleteHierarchicalKeys(fileSha256Cache, list, {
      normalizeKey: (relPath) => digestCache.normalizeKey(relPath),
    });
    digestCache.deletePaths(list);
  }

  function renameCachedFileSha256(oldRelPath, newRelPath) {
    const oldKey = digestCache.normalizeKey(oldRelPath);
    const newKey = digestCache.normalizeKey(newRelPath);
    if (!oldKey || !newKey || oldKey === newKey) return;

    renameHierarchicalKeys(fileSha256Cache, oldKey, newKey, {
      normalizeKey: (key) => key,
      writeEntry: (targetKey, entry) => {
        putInMemoryFileSha256(targetKey, entry);
      },
    });
    digestCache.rename(oldRelPath, newRelPath);
  }

  function getCachedFileSha256(filePath, relFromUploads, stat) {
    const cached = lookupCachedFileSha256(relFromUploads, stat);
    if (cached) {
      return Promise.resolve(cached);
    }

    const inflightKey = `${filePath}\0${stat.size}\0${stat.mtimeMs}`;
    const existing = inflightFileSha256.get(inflightKey);
    if (existing) {
      return existing;
    }

    const promise = Promise.resolve()
      .then(() => computeFileSha256(filePath))
      .then((digest) => {
        const normalized = String(digest).toLowerCase();
        seedFileSha256Cache(relFromUploads, stat, normalized);
        return normalized;
      })
      .finally(() => {
        if (inflightFileSha256.get(inflightKey) === promise) {
          inflightFileSha256.delete(inflightKey);
        }
      });

    inflightFileSha256.set(inflightKey, promise);
    return promise;
  }

  async function handleServeFile(
    req,
    res,
    {
      inlineSafe = false,
      targetRelPath = null,
      resolvedEntry = null,
      skipTargetedCheck = false,
      excludeAllTargeted = false,
      cacheControl = null,
      onConsumeDownload = null,
      allowOnDemandSha256 = true,
    } = {},
  ) {
    try {
      let resolved;
      if (
        resolvedEntry &&
        typeof resolvedEntry.fullPath === 'string' &&
        resolvedEntry.fullPath &&
        typeof resolvedEntry.relFromUploads === 'string' &&
        resolvedEntry.relFromUploads &&
        resolvedEntry.stat &&
        typeof resolvedEntry.stat.isFile === 'function'
      ) {
        resolved = {
          ok: true,
          fullPath: resolvedEntry.fullPath,
          relFromUploads: resolvedEntry.relFromUploads,
          stat: resolvedEntry.stat,
        };
      } else {
        resolved = await resolveSafeVaultEntry(
          req,
          typeof targetRelPath === 'string' ? targetRelPath : req.params[0],
          {
            alreadyDecoded: typeof targetRelPath === 'string',
            invalidPathMessage: 'Forbidden',
            notFoundMessage: 'File not found',
            symlinkDetailPrefix: 'Download path blocked',
          },
        );
        if (!resolved.ok) {
          return res.status(resolved.status).json({ error: resolved.error });
        }
      }

      const { fullPath: filePath, relFromUploads, stat } = resolved;
      const filename = path.basename(filePath);
      let access;
      if (excludeAllTargeted) {
        const targetInfo =
          stateStore && typeof stateStore.getTargetedFile === 'function'
            ? stateStore.getTargetedFile(relFromUploads)
            : null;
        access = isRestrictedTargetedMeta(targetInfo)
          ? {
              permitted: false,
              reason:
                'Targeted files cannot be accessed via public share links',
            }
          : { permitted: true };
      } else {
        access = skipTargetedCheck
          ? { permitted: true }
          : isClientPermittedForFile(req, relFromUploads);
      }
      if (!access.permitted) {
        return res.status(403).json({ error: access.reason || 'Forbidden' });
      }

      if (!stat.isFile()) {
        return res.status(400).json({ error: 'Not a file' });
      }

      const fileSize = stat.size;
      const rangeHeader = req.headers.range;
      let rangeStart = 0;
      let rangeEnd = fileSize - 1;

      if (rangeHeader) {
        const trimmedRange = String(rangeHeader).trim();
        const rangeMatch = /^bytes=(\d*)-(\d*)$/i.exec(trimmedRange);
        if (!rangeMatch || (!rangeMatch[1] && !rangeMatch[2])) {
          res.setHeader('Content-Range', `bytes */${fileSize}`);
          return res.status(416).json({ error: 'Invalid Range header' });
        }
        if (fileSize === 0) {
          res.setHeader('Content-Range', 'bytes */0');
          return res.status(416).json({ error: 'Range Not Satisfiable' });
        }
        if (!rangeMatch[1]) {
          const suffixLength = parseInt(rangeMatch[2], 10);
          if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
            res.setHeader('Content-Range', `bytes */${fileSize}`);
            return res.status(416).json({ error: 'Range Not Satisfiable' });
          }
          rangeStart = Math.max(0, fileSize - suffixLength);
          rangeEnd = fileSize - 1;
        } else {
          rangeStart = parseInt(rangeMatch[1], 10);
          const parsedEnd = rangeMatch[2]
            ? parseInt(rangeMatch[2], 10)
            : fileSize - 1;
          rangeEnd = Math.min(parsedEnd, fileSize - 1);
          if (rangeStart >= fileSize || rangeStart > rangeEnd) {
            res.setHeader('Content-Range', `bytes */${fileSize}`);
            return res.status(416).json({ error: 'Range Not Satisfiable' });
          }
        }
      }

      const parsedRange = rangeHeader
        ? { start: rangeStart, end: rangeEnd, fileSize }
        : null;
      let contentSha256 = !inlineSafe
        ? lookupCachedFileSha256(relFromUploads, stat)
        : null;
      const wantsOnDemandSha256 =
        !inlineSafe &&
        allowOnDemandSha256 &&
        req.method !== 'HEAD' &&
        String(
          (req.headers && req.headers['x-request-content-sha256']) || '',
        ).trim() === '1';
      const hasResumeTokenHeader = Boolean(
        req.headers &&
        typeof req.headers['x-airbridge-resume-token'] === 'string' &&
        req.headers['x-airbridge-resume-token'].trim(),
      );
      const isTargetedQuotaRange = Boolean(
        !onConsumeDownload &&
        req.method !== 'HEAD' &&
        parsedRange &&
        access &&
        access.targetInfo &&
        access.targetInfo.maxDownloads,
      );
      if (
        !inlineSafe &&
        !contentSha256 &&
        (wantsOnDemandSha256 || (isTargetedQuotaRange && hasResumeTokenHeader))
      ) {
        contentSha256 = await getCachedFileSha256(
          filePath,
          relFromUploads,
          stat,
        );
        if (res.headersSent || res.destroyed) return;
      }

      const targetedResumeMeta = isTargetedQuotaRange
        ? { contentSha256, deferCommit: !inlineSafe }
        : null;
      if (typeof onConsumeDownload === 'function') {
        const allowed = onConsumeDownload(req, parsedRange);
        if (allowed === false) {
          if (res.headersSent) return;
          return res.status(410).json({
            error: 'This single-use share link has already been downloaded',
            status: 'exhausted',
          });
        }
      } else if (
        req.method !== 'HEAD' &&
        !consumeTargetedDownload(req, access, parsedRange, targetedResumeMeta)
      ) {
        // Consume 1 logical download credit (grouped by active lease for parallel ranges; HEAD probes don't burn quota)
        return res.status(403).json({ error: 'File download limit reached' });
      }

      if (targetedResumeMeta && targetedResumeMeta.resumeToken) {
        res.setHeader(
          'X-AirBridge-Resume-Token',
          targetedResumeMeta.resumeToken,
        );
      }

      res.socket?.setNoDelay?.(true);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader(
        'Cache-Control',
        cacheControl || 'private, max-age=86400, no-transform',
      );

      if (inlineSafe) {
        const ext = path.extname(filename).toLowerCase();
        if (UNSAFE_INLINE_EXTS.has(ext)) {
          res.setHeader(
            'Content-Security-Policy',
            "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline';",
          );
          res.setHeader('Content-Type', 'application/octet-stream');
          res.setHeader(
            'Content-Disposition',
            `attachment; filename="${encodeURIComponent(filename)}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
          );
        } else if (ext === '.pdf') {
          // Built-in browser PDF viewers fail inside an opaque sandbox origin.
          res.setHeader(
            'Content-Security-Policy',
            "default-src 'none'; img-src 'self' data:; object-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self';",
          );
          res.setHeader('Content-Type', 'application/pdf');
          res.setHeader(
            'Content-Disposition',
            `inline; filename="${encodeURIComponent(filename)}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
          );
        } else {
          res.setHeader(
            'Content-Security-Policy',
            "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline';",
          );
        }
        return res.sendFile(filePath);
      }

      if (contentSha256) {
        res.setHeader('X-Content-SHA256', contentSha256);
      }
      if (
        stat &&
        stat.mtime instanceof Date &&
        !Number.isNaN(stat.mtime.getTime())
      ) {
        res.setHeader('Last-Modified', stat.mtime.toUTCString());
      } else if (stat && Number.isFinite(stat.mtimeMs)) {
        res.setHeader('Last-Modified', new Date(stat.mtimeMs).toUTCString());
      }
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${encodeURIComponent(filename)}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      );

      if (req.method === 'HEAD') {
        if (rangeHeader) {
          res.status(206);
          res.setHeader(
            'Content-Range',
            `bytes ${rangeStart}-${rangeEnd}/${fileSize}`,
          );
          res.setHeader('Content-Length', rangeEnd - rangeStart + 1);
        } else {
          res.setHeader('Content-Length', fileSize);
        }
        return res.end();
      }

      const targetBytes = rangeHeader ? rangeEnd - rangeStart + 1 : fileSize;
      const remoteIp = getNormalizedRemoteAddress(req);
      const isRemoteClient =
        Boolean(remoteIp && !isLoopbackAddress(remoteIp)) ||
        Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
      const wantsRangeCompress = Boolean(
        (req.query && req.query.compress === '1') ||
        (req.headers && req.headers['x-airbridge-compress'] === '1'),
      );
      const acceptEnc = String(
        (req.headers && req.headers['accept-encoding']) || '',
      ).toLowerCase();
      const shouldCompress =
        targetBytes >= 64 * 1024 &&
        isCompressiblePath(filename) &&
        (rangeHeader ? wantsRangeCompress : isRemoteClient);

      let compressEncoding = null;
      if (shouldCompress) {
        if (
          typeof zlib.createZstdCompress === 'function' &&
          acceptEnc.includes('zstd')
        ) {
          compressEncoding = 'zstd';
        } else if (
          acceptEnc.includes('gzip') &&
          (rangeHeader || targetBytes <= 16 * 1024 * 1024)
        ) {
          // Skip slow gzip on large full-file HTTP streams so Content-Length and OS download speed stay maximal
          compressEncoding = 'gzip';
        }
      }

      const commitTargetedRange = () => {
        if (
          targetedResumeMeta &&
          targetedResumeMeta.grant &&
          targetedResumeMeta.reservationId !== undefined
        ) {
          commitInFlightRange(
            targetedResumeMeta.grant,
            targetedResumeMeta.reservationId,
          );
        }
      };
      const releaseTargetedRange = () => {
        if (
          targetedResumeMeta &&
          targetedResumeMeta.grant &&
          targetedResumeMeta.reservationId !== undefined
        ) {
          releaseInFlightRange(
            targetedResumeMeta.grant,
            targetedResumeMeta.reservationId,
          );
        }
      };

      let stream;
      let compressor = null;
      let throttleAbort = null;
      const isThrottled = Boolean(
        bandwidthLimiter && bandwidthLimiter.getRate() > 0,
      );
      try {
        if (rangeHeader) {
          const unthrottledHwm = Math.max(
            256 * 1024,
            Math.min(8 * 1024 * 1024, targetBytes),
          );
          const streamHwm = isThrottled
            ? Math.min(
                unthrottledHwm,
                Math.max(256 * 1024, bandwidthLimiter.getSliceSize()),
              )
            : unthrottledHwm;
          res.status(206);
          res.setHeader(
            'Content-Range',
            `bytes ${rangeStart}-${rangeEnd}/${fileSize}`,
          );
          if (compressEncoding) {
            res.setHeader('Content-Encoding', compressEncoding);
            res.setHeader('Vary', 'Accept-Encoding');
          } else {
            res.setHeader('Content-Length', targetBytes);
          }
          stream = fs.createReadStream(filePath, {
            start: rangeStart,
            end: rangeEnd,
            highWaterMark: streamHwm,
          });
        } else {
          const unthrottledHwm = Math.max(
            256 * 1024,
            Math.min(8 * 1024 * 1024, fileSize || 65536),
          );
          const streamHwm = isThrottled
            ? Math.min(
                unthrottledHwm,
                Math.max(256 * 1024, bandwidthLimiter.getSliceSize()),
              )
            : unthrottledHwm;
          if (compressEncoding) {
            res.setHeader('Content-Encoding', compressEncoding);
            res.setHeader('Vary', 'Accept-Encoding');
          } else {
            res.setHeader('Content-Length', fileSize);
          }
          stream = fs.createReadStream(filePath, { highWaterMark: streamHwm });
        }

        if (compressEncoding === 'zstd') {
          compressor = zlib.createZstdCompress({
            params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 },
          });
        } else if (compressEncoding === 'gzip') {
          compressor = zlib.createGzip({ level: 3, chunkSize: 512 * 1024 });
        }

        if (isThrottled) {
          throttleAbort = new AbortController();
        }
      } catch (err) {
        releaseTargetedRange();
        throw err;
      }

      let pipelineErrored = false;
      stream.on('end', commitTargetedRange);
      const destroyPipeline = () => {
        if (throttleAbort && !throttleAbort.signal.aborted) {
          throttleAbort.abort();
        }
        releaseTargetedRange();
        if (stream && !stream.destroyed) stream.destroy();
        if (compressor && !compressor.destroyed) compressor.destroy();
      };
      res.on('close', destroyPipeline);
      stream.on('error', (err) => {
        pipelineErrored = true;
        console.error('[File Stream Error]:', err);
        destroyPipeline();
        if (!res.headersSent) {
          res.status(500).json({ error: 'Failed to stream file' });
        } else {
          res.destroy(err);
        }
      });

      // Passively seed SHA-256 cache during uncached full GET streams with zero extra disk reads
      let onPassiveChunk = null;
      let finalizePassiveHash = null;
      if (!rangeHeader && !contentSha256) {
        const passiveHash = crypto.createHash('sha256');
        let passiveBytes = 0;
        let passiveEnded = false;
        let passiveAborted = false;
        const expectedSize = stat.size;
        const expectedMtimeMs = stat.mtimeMs;
        onPassiveChunk = (chunk) => {
          if (!passiveAborted) {
            passiveHash.update(chunk);
            passiveBytes += chunk.length;
          }
        };
        finalizePassiveHash = () => {
          if (passiveEnded) return;
          passiveEnded = true;
          if (passiveAborted || passiveBytes !== expectedSize) return;
          const computed = passiveHash.digest('hex');
          fs.promises
            .stat(filePath)
            .then((postStat) => {
              if (
                postStat.isFile() &&
                postStat.size === expectedSize &&
                postStat.mtimeMs === expectedMtimeMs
              ) {
                seedFileSha256Cache(relFromUploads, postStat, computed);
              }
            })
            .catch(() => {});
        };
        stream.on('error', () => {
          passiveAborted = true;
        });
        res.on('close', () => {
          if (!passiveEnded) {
            passiveAborted = true;
          }
        });
      }

      const handlePacedError = (err) => {
        if (
          pipelineErrored ||
          (throttleAbort && throttleAbort.signal.aborted) ||
          (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'))
        ) {
          return;
        }
        pipelineErrored = true;
        console.error('[File Throttle Error]:', err);
        destroyPipeline();
        if (!res.headersSent) {
          res.status(500).json({ error: 'Failed to stream file' });
        } else {
          res.destroy(err);
        }
      };

      if (compressor) {
        compressor.on('error', (err) => {
          pipelineErrored = true;
          console.error('[File Compress Error]:', err);
          destroyPipeline();
          if (!res.headersSent) {
            res.status(500).json({ error: 'Failed to compress file' });
          } else {
            res.destroy(err);
          }
        });
        if (onPassiveChunk && finalizePassiveHash) {
          stream.on('data', onPassiveChunk);
          stream.on('end', finalizePassiveHash);
        }
        if (isThrottled) {
          stream.pipe(compressor);
          pumpPacedToResponse(
            compressor,
            res,
            bandwidthLimiter,
            throttleAbort.signal,
          ).catch(handlePacedError);
        } else {
          stream.pipe(compressor).pipe(res);
        }
      } else if (isThrottled) {
        pumpPacedToResponse(
          stream,
          res,
          bandwidthLimiter,
          throttleAbort.signal,
          onPassiveChunk ? { onChunk: onPassiveChunk } : {},
        )
          .then(() => {
            if (finalizePassiveHash) finalizePassiveHash();
          })
          .catch(handlePacedError);
      } else {
        if (onPassiveChunk && finalizePassiveHash) {
          stream.on('data', onPassiveChunk);
          stream.on('end', finalizePassiveHash);
        }
        stream.pipe(res);
      }
    } catch (err) {
      console.error('[File Serve Error]:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to serve file' });
      }
    }
  }

  const maxStatPaths = resolvePositiveInt(
    options.maxStatPaths,
    'AIRBRIDGE_MAX_STAT_PATHS',
    DEFAULT_MAX_STAT_PATHS,
  );

  // Batch stat metadata for explicit download targets (bounded, no vault/directory scan)
  router.post('/files/stat', async (req, res) => {
    try {
      const rawPaths = req.body && req.body.paths;
      if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
        return res
          .status(400)
          .json({ error: 'paths must be a non-empty array' });
      }
      if (rawPaths.length > maxStatPaths) {
        return res.status(400).json({
          error: `Stat request exceeds maximum of ${maxStatPaths} paths`,
        });
      }

      const results = await mapWithConcurrency(
        rawPaths,
        BATCH_FS_CONCURRENCY,
        async (rawPath) => {
          if (typeof rawPath !== 'string' || !rawPath.trim()) {
            return {
              ok: false,
              status: 400,
              error: 'Each requested path must be a non-empty string',
            };
          }

          const normalizedRaw = rawPath.trim().replace(/\\/g, '/');
          const segments = normalizedRaw.split('/');
          if (
            normalizedRaw.includes('\0') ||
            normalizedRaw.startsWith('/') ||
            /^[a-zA-Z]:/.test(normalizedRaw) ||
            segments.some((seg) => seg === '..')
          ) {
            return {
              ok: false,
              status: 403,
              error: 'Forbidden',
            };
          }

          const resolved = await resolveSafeVaultEntry(req, normalizedRaw, {
            alreadyDecoded: true,
            invalidPathMessage: 'Forbidden',
            notFoundMessage: 'File not found',
            symlinkDetailPrefix: 'Stat path blocked',
          });
          if (!resolved.ok) {
            if (resolved.status === 404) {
              return {
                ok: true,
                entry: {
                  path: rawPath,
                  exists: false,
                  isDirectory: false,
                  size: 0,
                },
              };
            }
            return {
              ok: false,
              status: resolved.status,
              error: resolved.error,
            };
          }

          const access = isClientPermittedForFile(req, resolved.relFromUploads);
          if (!access.permitted) {
            return {
              ok: false,
              status: 403,
              error: access.reason || 'Forbidden',
            };
          }

          const st = resolved.stat;
          if (st.isSymbolicLink()) {
            return {
              ok: false,
              status: 403,
              error: 'Forbidden',
            };
          }

          const isDirectory = st.isDirectory();
          return {
            ok: true,
            entry: {
              path: rawPath,
              exists: true,
              isDirectory,
              size: st.isFile() ? st.size : 0,
            },
          };
        },
      );

      for (const item of results) {
        if (!item.ok) {
          return res.status(item.status).json({ error: item.error });
        }
      }

      return res.json({ entries: results.map((item) => item.entry) });
    } catch (err) {
      console.error('[File Stat Error]:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to stat targets' });
      }
    }
  });

  // Download single file with Range support & targeted check
  router.get(/^\/files\/(.*)/, (req, res) => handleServeFile(req, res));

  // Ranged File Download (shares identical permission, lease & download counting)
  router.get(/^\/files-ranged\/(.*)/, (req, res) => handleServeFile(req, res));

  // Raw file preview (sandboxed CSP + attachment fallback for scripting types)
  router.get(/^\/files-raw\/(.*)/, (req, res) =>
    handleServeFile(req, res, { inlineSafe: true }),
  );

  // Lightweight Grid View thumbnails (EXIF APP1 extraction + optional OS resizer; never consumes download credits)
  async function handleServeThumbnail(req, res) {
    try {
      const resolved = await resolveSafeVaultEntry(req, req.params[0], {
        invalidPathMessage: 'Forbidden',
        notFoundMessage: 'File not found',
        expectedType: 'file',
        wrongTypeMessage: 'Not a file',
        symlinkDetailPrefix: 'Thumbnail path blocked',
      });
      if (!resolved.ok) {
        return res.status(resolved.status).json({ error: resolved.error });
      }

      const { ROOT, fullPath: filePath, relFromUploads, stat } = resolved;
      const access = isClientPermittedForFile(req, relFromUploads);
      if (!access.permitted) {
        return res.status(403).json({ error: access.reason || 'Forbidden' });
      }

      const resolvedFilePath = path.resolve(filePath);
      if (!resolvedFilePath.startsWith(ROOT + path.sep)) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      const width = normalizeThumbnailWidth(req.query && req.query.w);
      const result = await thumbnailService.getThumbnail({
        filePath: resolvedFilePath,
        vaultRoot: ROOT,
        stat,
        width,
      });

      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (!result || !result.buffer) {
        return res.status(404).end();
      }

      res.setHeader('Content-Type', result.contentType || 'image/jpeg');
      res.setHeader('Content-Length', result.buffer.length);
      res.setHeader('Cache-Control', 'private, max-age=86400');
      res.setHeader(
        'Content-Security-Policy',
        "sandbox; default-src 'none'; img-src 'self' data:;",
      );
      return res.status(200).send(result.buffer);
    } catch (err) {
      console.error('[Thumbnail Serve Error]:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to generate thumbnail' });
      }
    }
  }

  router.get(/^\/thumbnails\/(.*)/, (req, res) =>
    handleServeThumbnail(req, res),
  );

  async function streamZipFiltered(
    req,
    res,
    dirPath,
    downloadFilename,
    enforceNonEmpty = false,
    zipOptions = {},
  ) {
    try {
      const {
        explicitEntries = null,
        prefixArchiveEntries = undefined,
        storeOnly = false,
        skipTargetedCheck = false,
        excludeAllTargeted = false,
        cacheControl = null,
        onConsumeDownload = null,
        dirMtimeMs = null,
      } = zipOptions || {};
      const isHost =
        isHostRequest(req) &&
        !(req.headers && req.headers['x-airbridge-simulated-peer']);
      const hasTargeted = Boolean(
        stateStore.targetedFiles && stateStore.targetedFiles.size > 0,
      );
      const hasExplicitEntries = Array.isArray(explicitEntries);
      const shouldPrefixEntries =
        typeof prefixArchiveEntries === 'boolean'
          ? prefixArchiveEntries
          : enforceNonEmpty;
      const forceStoreOnly = Boolean(storeOnly);

      let { permitted, excludedCount } = hasExplicitEntries
        ? { permitted: [...explicitEntries], excludedCount: 0 }
        : (!excludeAllTargeted && (skipTargetedCheck || isHost)) ||
            !hasTargeted ||
            !(await hasTargetedEntriesInDir(dirPath))
          ? { permitted: null, excludedCount: 0 }
          : await collectPermittedArchiveEntriesAsync(
              dirPath,
              req,
              null,
              dirMtimeMs,
              { excludeAllTargeted },
            );

      if (
        excludeAllTargeted &&
        enforceNonEmpty &&
        permitted !== null &&
        excludedCount > 0 &&
        permitted.length === 0
      ) {
        return res.status(403).json({
          error:
            'All files in this folder are targeted to specific recipients or expired',
        });
      }

      let rangeInfo = null;
      const rawRangeHeader = req.headers && req.headers.range;
      if (typeof rawRangeHeader === 'string') {
        const rm = /bytes=(\d+)-(\d*)/.exec(rawRangeHeader);
        if (rm) {
          rangeInfo = {
            start: parseInt(rm[1], 10),
            end: rm[2] ? parseInt(rm[2], 10) : Number.MAX_SAFE_INTEGER,
          };
        }
      }

      if (typeof onConsumeDownload === 'function') {
        const allowed = onConsumeDownload(req, rangeInfo);
        if (allowed === false) {
          if (res.headersSent) return;
          return res.status(410).json({
            error: 'This single-use share link has already been downloaded',
            status: 'exhausted',
          });
        }
      } else if (permitted !== null && req.method !== 'HEAD') {
        permitted = permitted.filter((entry) => {
          const allowed = consumeTargetedDownload(req, entry.access, rangeInfo);
          if (!allowed) excludedCount++;
          return allowed;
        });
      }

      if (
        enforceNonEmpty &&
        (excludeAllTargeted || (!skipTargetedCheck && !isHost)) &&
        permitted !== null &&
        excludedCount > 0 &&
        permitted.length === 0
      ) {
        return res.status(403).json({
          error:
            'All files in this folder are targeted to specific recipients or expired',
        });
      }

      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${encodeURIComponent(downloadFilename)}.zip"; filename*=UTF-8''${encodeURIComponent(downloadFilename)}.zip`,
      );
      res.setHeader(
        'Cache-Control',
        cacheControl || 'private, max-age=86400, no-transform',
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');

      // Fast path: use STORED ZIP with exact Content-Length & 206 byte ranges for Range probes,
      // HEAD size probes (unless ?compress=1), and large (>64MB) folders so 1GB+ downloads never stall on single-core deflate.
      // Small folders (<=64MB) on remote LAN/Mobile default to selective lossless DEFLATE unless compress=0.
      if (HAS_NATIVE_CRC32) {
        const prefixDir = shouldPrefixEntries ? downloadFilename : '';
        const LARGE_FOLDER_STORED_THRESHOLD = 64 * 1024 * 1024;
        const remoteIp = getNormalizedRemoteAddress(req);
        const isRemoteClient =
          Boolean(remoteIp && !isLoopbackAddress(remoteIp)) ||
          Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
        const compressParam = req.query && req.query.compress;
        const hasRange = Boolean(
          rangeInfo ||
          (typeof rawRangeHeader === 'string' && rawRangeHeader.length > 0),
        );
        if (permitted !== null) {
          const zipEntries = [];
          let totalRawBytes = 0;
          for (const entry of permitted) {
            const sizeNum = Number(entry.size) || 0;
            totalRawBytes += sizeNum;
            zipEntries.push({
              fullPath: entry.fullPath,
              archiveName: shouldPrefixEntries
                ? `${downloadFilename}/${entry.archiveName}`
                : entry.archiveName,
              size: entry.size,
              mtimeMs: entry.mtimeMs,
            });
          }
          const useCompression =
            !forceStoreOnly &&
            !hasRange &&
            (compressParam === '1' ||
              (compressParam !== '0' &&
                isRemoteClient &&
                totalRawBytes <= LARGE_FOLDER_STORED_THRESHOLD &&
                req.method !== 'HEAD'));
          if (useCompression) {
            await streamCompressedZipResponse(zipEntries, req, res, {
              bandwidthLimiter,
            });
          } else {
            const clientId = excludeAllTargeted
              ? 'public-share'
              : getClientDeviceId(req) ||
                getNormalizedRemoteAddress(req) ||
                'anon';
            const permHash = crypto.createHash('sha256');
            permHash.update(clientId);
            for (const e of zipEntries) {
              permHash.update('\0');
              permHash.update(e.archiveName);
              permHash.update(':');
              permHash.update(String(e.size));
              permHash.update(':');
              permHash.update(String(e.mtimeMs || 0));
            }
            const permissionScope = `peer:${permHash.digest('hex')}`;
            const { zipPlan } = await getOrBuildStoredZipPlan({
              dirPath,
              prefixDir,
              permissionScope,
              entries: zipEntries,
            });
            await streamStoredZipResponse(zipPlan, req, res, {
              bandwidthLimiter,
            });
          }
        } else if (!hasRange && compressParam === '1') {
          const baseEntries = (
            await getDirectoryStatsAsync(dirPath, dirMtimeMs)
          ).entries;
          const zipEntries = applyArchivePrefix(baseEntries, prefixDir);
          await streamCompressedZipResponse(zipEntries, req, res, {
            bandwidthLimiter,
          });
        } else {
          const { zipPlan, totalRawBytes } = await getOrBuildStoredZipPlan({
            dirPath,
            prefixDir,
            permissionScope: 'all',
            dirMtimeMs,
          });
          const useCompression =
            !forceStoreOnly &&
            !hasRange &&
            compressParam !== '0' &&
            isRemoteClient &&
            totalRawBytes <= LARGE_FOLDER_STORED_THRESHOLD &&
            req.method !== 'HEAD';
          if (useCompression) {
            const zipEntries = zipPlan.plan.map((item) => ({
              fullPath: item.fullPath,
              archiveName: item.nameBuf.toString('utf8'),
              size: item.sizeNum,
              mtimeMs: item.mtimeMs,
            }));
            await streamCompressedZipResponse(zipEntries, req, res, {
              bandwidthLimiter,
            });
          } else {
            await streamStoredZipResponse(zipPlan, req, res, {
              bandwidthLimiter,
            });
          }
        }
        return;
      }

      const isThrottled = Boolean(
        bandwidthLimiter && bandwidthLimiter.getRate() > 0,
      );
      const archiveHwm = isThrottled
        ? Math.min(
            4 * 1024 * 1024,
            Math.max(256 * 1024, bandwidthLimiter.getSliceSize()),
          )
        : 4 * 1024 * 1024;
      const archive = new ZipArchive({
        store: true,
        highWaterMark: archiveHwm,
      });
      archive.on('error', (err) => {
        if (!res.headersSent) res.status(500).send({ error: err.message });
      });
      if (isThrottled) {
        const archiveThrottleAbort = new AbortController();
        res.once('close', () => {
          archiveThrottleAbort.abort();
          if (!archive.destroyed) archive.destroy();
        });
        pumpPacedToResponse(
          archive,
          res,
          bandwidthLimiter,
          archiveThrottleAbort.signal,
        ).catch((err) => {
          if (
            archiveThrottleAbort.signal.aborted ||
            (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'))
          ) {
            return;
          }
          if (!res.headersSent) {
            res
              .status(500)
              .json({ error: err?.message || 'Failed to stream archive' });
          } else if (!res.destroyed) {
            res.destroy(err);
          }
        });
      } else {
        archive.pipe(res);
      }

      if (permitted !== null) {
        for (const entry of permitted) {
          const entryName = shouldPrefixEntries
            ? `${downloadFilename}/${entry.archiveName}`
            : entry.archiveName;
          archive.file(entry.fullPath, { name: entryName });
        }
      } else {
        const baseEntries = (await getDirectoryStatsAsync(dirPath, dirMtimeMs))
          .entries;
        const entries = applyArchivePrefix(
          baseEntries,
          shouldPrefixEntries ? downloadFilename : '',
        );
        for (const entry of entries)
          archive.file(entry.fullPath, { name: entry.archiveName });
      }

      archive.finalize();
    } catch (err) {
      if (!res.headersSent) {
        res
          .status(500)
          .json({ error: err?.message || 'Failed to stream archive' });
      } else if (!res.destroyed) {
        res.destroy();
      }
    }
  }

  const maxBatchZipPaths = resolvePositiveInt(
    options.maxBatchZipPaths,
    'AIRBRIDGE_MAX_BATCH_ZIP_PATHS',
    DEFAULT_MAX_BATCH_ZIP_PATHS,
  );

  // Download a filtered batch of specific relative vault paths as a single store-only ZIP archive
  router.post('/download-batch-zip', async (req, res) => {
    try {
      const rawPaths = req.body && req.body.paths;
      if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
        return res
          .status(400)
          .json({ error: 'paths must be a non-empty array' });
      }
      if (rawPaths.length > maxBatchZipPaths) {
        return res.status(400).json({
          error: `Batch archive request exceeds maximum of ${maxBatchZipPaths} files`,
        });
      }

      const ROOT = path.resolve(resolveUploadsDir());
      const realRoot = await resolveVaultRealRootAsync(ROOT);
      const verifiedDirs = new Set();

      const validatedItems = await mapWithConcurrency(
        rawPaths,
        BATCH_FS_CONCURRENCY,
        async (rawPath) => {
          if (typeof rawPath !== 'string' || !rawPath.trim()) {
            return {
              ok: false,
              status: 400,
              error: 'Each requested path must be a non-empty string',
            };
          }

          const normalizedRaw = rawPath.trim().replace(/\\/g, '/');
          const segments = normalizedRaw.split('/');
          if (
            normalizedRaw.includes('\0') ||
            normalizedRaw.startsWith('/') ||
            /^[a-zA-Z]:/.test(normalizedRaw) ||
            segments.some((seg) => seg === '..')
          ) {
            return {
              ok: false,
              status: 403,
              error: 'Access denied: Invalid file path',
            };
          }

          const resolvedPath = path.resolve(ROOT, normalizedRaw);
          const relFromVault = path
            .relative(ROOT, resolvedPath)
            .replace(/\\/g, '/');
          if (
            !relFromVault ||
            relFromVault.startsWith('..') ||
            path.isAbsolute(relFromVault) ||
            !resolvedPath.startsWith(ROOT + path.sep)
          ) {
            return {
              ok: false,
              status: 403,
              error: 'Access denied: Path traversal detected',
            };
          }
          if (hasHiddenPathSegment(relFromVault)) {
            return { ok: false, status: 403, error: 'Forbidden' };
          }

          const canonical = await canonicalizeVaultPathAsync(
            ROOT,
            resolvedPath,
            {
              realRoot,
              verifiedDirs,
              includeStat: true,
            },
          );
          if (!canonical.ok) {
            return {
              ok: false,
              status: 403,
              error: 'Forbidden',
              symlinkDetail: canonical.symlinkBlocked
                ? `Batch ZIP path blocked: ${relFromVault.slice(0, 80)}`
                : null,
            };
          }
          const canonicalRelFromVault =
            canonical.relFromUploads || relFromVault;
          const canonicalPath = canonical.canonicalFullPath || resolvedPath;
          if (hasHiddenPathSegment(canonicalRelFromVault)) {
            return { ok: false, status: 403, error: 'Forbidden' };
          }

          const access = isClientPermittedForFile(req, canonicalRelFromVault);
          if (!access.permitted) {
            return {
              ok: false,
              status: 403,
              error: access.reason || 'Forbidden',
            };
          }

          if (!canonical.exists || !canonical.stat) {
            return { ok: true, missing: true, canonicalRelFromVault };
          }

          const st = canonical.stat;
          if (st.isSymbolicLink()) {
            return {
              ok: false,
              status: 403,
              error: 'Forbidden',
              symlinkDetail: `Batch ZIP symlink blocked: ${canonicalRelFromVault.slice(0, 80)}`,
            };
          }
          if (!st.isFile()) {
            return {
              ok: false,
              status: 400,
              error: `Requested path is not a file: ${canonicalRelFromVault}`,
            };
          }

          return {
            ok: true,
            missing: false,
            canonicalRelFromVault,
            entry: {
              fullPath: canonicalPath,
              archiveName: canonicalRelFromVault,
              relFromUploads: canonicalRelFromVault,
              filename: path.basename(canonicalPath),
              size: st.size,
              mtimeMs: st.mtimeMs,
              access,
            },
          };
        },
      );

      const seenPaths = new Set();
      const explicitEntries = [];
      for (const item of validatedItems) {
        if (!item.ok) {
          if (item.symlinkDetail) {
            recordSecurityEvent('symlink_blocked', {
              ip: getNormalizedRemoteAddress(req),
              detail: item.symlinkDetail,
            });
          }
          return res.status(item.status).json({ error: item.error });
        }
        if (seenPaths.has(item.canonicalRelFromVault)) continue;
        seenPaths.add(item.canonicalRelFromVault);
        if (item.missing) continue;
        explicitEntries.push(item.entry);
      }

      if (explicitEntries.length === 0) {
        return res
          .status(404)
          .json({ error: 'None of the requested files were found' });
      }

      const requestedName =
        typeof req.body?.filename === 'string' ? req.body.filename.trim() : '';
      const withoutZipExt = requestedName.toLowerCase().endsWith('.zip')
        ? requestedName.slice(0, -4)
        : requestedName;
      const sanitizedName = withoutZipExt.replace(/[^a-zA-Z0-9._-]/g, '_');
      let startIdx = 0;
      let endIdx = sanitizedName.length;
      while (startIdx < endIdx && sanitizedName.charCodeAt(startIdx) === 95)
        startIdx += 1;
      while (endIdx > startIdx && sanitizedName.charCodeAt(endIdx - 1) === 95)
        endIdx -= 1;
      const cleanedName = sanitizedName.slice(startIdx, endIdx).slice(0, 120);
      const downloadFilename = cleanedName || `AirBridge_Drop_${Date.now()}`;

      return streamZipFiltered(
        req,
        res,
        resolveUploadsDir(),
        downloadFilename,
        true,
        {
          explicitEntries,
          prefixArchiveEntries: false,
          storeOnly: true,
        },
      );
    } catch (err) {
      if (!res.headersSent) {
        return res
          .status(500)
          .json({ error: err?.message || 'Failed to create batch archive' });
      }
      if (!res.destroyed) {
        res.destroy();
      }
    }
  });

  // Download folder as ZIP (filters targeted files per recipient)
  router.get(/^\/download-folder\/(.*)/, async (req, res) => {
    try {
      const resolved = await resolveSafeVaultEntry(req, req.params[0], {
        invalidPathMessage: 'Access denied: Invalid folder path',
        notFoundMessage: 'Folder not found',
        expectedType: 'directory',
        wrongTypeMessage: 'Not a directory',
        symlinkDetailPrefix: 'Folder download blocked',
      });
      if (!resolved.ok) {
        return res.status(resolved.status).json({ error: resolved.error });
      }
      const folderPath = resolved.fullPath;
      const folderName = path.basename(folderPath);
      return streamZipFiltered(req, res, folderPath, folderName, true, {
        dirMtimeMs: resolved.stat.mtimeMs,
      });
    } catch (err) {
      if (!res.headersSent) {
        return res
          .status(500)
          .json({ error: err?.message || 'Failed to stream archive' });
      }
    }
  });

  // Download all files as ZIP (filters targeted files per recipient)
  router.get('/download-zip', (req, res) => {
    return streamZipFiltered(
      req,
      res,
      resolveUploadsDir(),
      'AirBridge_Files',
      false,
    );
  });

  // Folder manifest for direct LocalSend-style multi-stream file-by-file download (bypasses ZIP packaging)
  async function handleFolderManifest(
    req,
    res,
    dirPath,
    folderName,
    enforceNonEmpty,
    dirMtimeMs = null,
  ) {
    try {
      const ROOT = path.resolve(resolveUploadsDir());
      const isHost =
        isHostRequest(req) &&
        !(req.headers && req.headers['x-airbridge-simulated-peer']);
      const hasTargeted = Boolean(
        stateStore.targetedFiles && stateStore.targetedFiles.size > 0,
      );
      const entries =
        isHost || !hasTargeted || !(await hasTargetedEntriesInDir(dirPath))
          ? (await getDirectoryStatsAsync(dirPath, dirMtimeMs)).entries
          : (
              await collectPermittedArchiveEntriesAsync(
                dirPath,
                req,
                null,
                dirMtimeMs,
              )
            ).permitted;

      if (enforceNonEmpty && !isHost && hasTargeted && entries.length === 0) {
        return res.status(403).json({
          error:
            'All files in this folder are targeted to specific recipients or expired',
        });
      }

      let totalBytes = 0;
      const files = [];
      for (const e of entries) {
        const relFromVault = path
          .relative(ROOT, e.fullPath)
          .replace(/\\/g, '/');
        if (
          !relFromVault ||
          relFromVault.startsWith('..') ||
          path.isAbsolute(relFromVault)
        )
          continue;
        const size = Number(e.size) || 0;
        totalBytes += size;
        files.push({
          relativePath: String(e.archiveName || relFromVault).replace(
            /^\/+/,
            '',
          ),
          size,
          url: `/api/files/${relFromVault.split('/').map(encodeURIComponent).join('/')}`,
        });
      }

      return res.json({ folderName, totalBytes, files });
    } catch (err) {
      return res
        .status(500)
        .json({ error: err?.message || 'Failed to build folder manifest' });
    }
  }

  router.get(/^\/folder-manifest\/(.*)/, async (req, res) => {
    try {
      const resolved = await resolveSafeVaultEntry(req, req.params[0], {
        invalidPathMessage: 'Access denied: Invalid folder path',
        notFoundMessage: 'Folder not found',
        expectedType: 'directory',
        wrongTypeMessage: 'Not a directory',
        symlinkDetailPrefix: 'Folder manifest blocked',
      });
      if (!resolved.ok) {
        return res.status(resolved.status).json({ error: resolved.error });
      }
      return handleFolderManifest(
        req,
        res,
        resolved.fullPath,
        path.basename(resolved.fullPath),
        true,
        resolved.stat.mtimeMs,
      );
    } catch (err) {
      return res
        .status(500)
        .json({ error: err?.message || 'Failed to build folder manifest' });
    }
  });

  router.get('/folder-manifest', (req, res) => {
    return handleFolderManifest(
      req,
      res,
      resolveUploadsDir(),
      'AirBridge_Files',
      false,
    );
  });

  // Delete files/folders
  function resolveVaultDeleteTarget(targetName) {
    const ROOT = path.resolve(resolveUploadsDir());
    const cleanTarget = path
      .normalize(targetName)
      .replace(/\\/g, '/')
      .replace(/^(\.\.[/\\])+/, '')
      .replace(/^\/+/, '');
    const targetPath = path.resolve(ROOT, cleanTarget);
    const rel = path.relative(ROOT, targetPath);
    const relFromUploads = rel.replace(/\\/g, '/');
    return { ROOT, cleanTarget, targetPath, rel, relFromUploads };
  }

  async function deleteFileOrDirectory(targetName, deleteOptions = {}) {
    if (!targetName || typeof targetName !== 'string') {
      throw new Error('Invalid filename');
    }

    const { ROOT, targetPath, rel } = resolveVaultDeleteTarget(targetName);

    if (
      !rel ||
      rel.startsWith('..') ||
      path.isAbsolute(rel) ||
      targetPath === ROOT ||
      !targetPath.startsWith(ROOT + path.sep)
    ) {
      throw new Error(
        'Access denied: cannot delete outside root uploads folder',
      );
    }
    if (hasHiddenPathSegment(rel)) {
      throw new Error(
        'Access denied: hidden dot-prefixed paths are not allowed',
      );
    }

    const prevalidatedCanonical =
      deleteOptions && deleteOptions.prevalidatedCanonical;
    let st;
    if (prevalidatedCanonical) {
      if (!prevalidatedCanonical.ok) {
        if (prevalidatedCanonical.symlinkBlocked) {
          recordSecurityEvent('symlink_blocked', {
            detail: `Delete target blocked: ${String(targetName).slice(0, 80)}`,
          });
          throw new Error('Access denied: symbolic links are not allowed');
        }
        throw new Error(
          'Access denied: cannot delete outside root uploads folder',
        );
      }
      if (!prevalidatedCanonical.exists || !prevalidatedCanonical.stat) {
        return { deleted: false, topFolder: null };
      }
      st = prevalidatedCanonical.stat;
      if (st.isSymbolicLink()) {
        recordSecurityEvent('symlink_blocked', {
          detail: `Delete target blocked: ${String(targetName).slice(0, 80)}`,
        });
        throw new Error('Access denied: symbolic links are not allowed');
      }
    } else {
      if (!(await isSafeVaultPathAsync(ROOT, targetPath))) {
        recordSecurityEvent('symlink_blocked', {
          detail: `Delete target blocked: ${String(targetName).slice(0, 80)}`,
        });
        throw new Error('Access denied: symbolic links are not allowed');
      }

      try {
        st = await fs.promises.lstat(targetPath);
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          return { deleted: false, topFolder: null };
        }
        throw err;
      }
    }

    const safeDeletePath =
      prevalidatedCanonical && prevalidatedCanonical.canonicalFullPath
        ? path.resolve(prevalidatedCanonical.canonicalFullPath)
        : targetPath;
    if (
      safeDeletePath === ROOT ||
      !safeDeletePath.startsWith(ROOT + path.sep)
    ) {
      throw new Error(
        'Access denied: cannot delete outside root uploads folder',
      );
    }

    const isDirectory = st.isDirectory();
    const topFolder = getTopFolderFromRelativePath(rel, isDirectory);
    await fs.promises.rm(safeDeletePath, { recursive: true, force: true });
    return { deleted: true, topFolder };
  }

  const handleDeleteFileRequest = async (req, res) => {
    let filename = '';
    if (req.body && (req.body.path || req.body.filename)) {
      filename = req.body.path || req.body.filename;
    } else if (req.params && req.params.filename) {
      const raw = req.params.filename;
      filename = Array.isArray(raw) ? raw.join('/') : raw;
    } else if (req.params && req.params[0]) {
      try {
        filename = decodeURIComponent(req.params[0]);
      } catch {
        return res.status(400).json({ error: 'Invalid path encoding' });
      }
    }

    if (!filename || typeof filename !== 'string') {
      return res.status(400).json({ error: 'Filename is required' });
    }

    const { ROOT, targetPath, rel, relFromUploads } =
      resolveVaultDeleteTarget(filename);
    if (hasHiddenPathSegment(rel)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const isInsideVault = Boolean(
      rel &&
      !rel.startsWith('..') &&
      !path.isAbsolute(rel) &&
      targetPath !== ROOT &&
      targetPath.startsWith(ROOT + path.sep),
    );
    const canonicalTarget = isInsideVault
      ? await canonicalizeVaultPathAsync(ROOT, targetPath, {
          includeStat: true,
        })
      : null;
    const canonicalRelFromUploads =
      canonicalTarget && canonicalTarget.ok && canonicalTarget.relFromUploads
        ? canonicalTarget.relFromUploads
        : relFromUploads;
    const canonicalTargetPath =
      canonicalTarget && canonicalTarget.ok && canonicalTarget.canonicalFullPath
        ? canonicalTarget.canonicalFullPath
        : targetPath;

    const canDeleteTarget = async () => {
      const isSimulatedPeer = Boolean(
        req.headers && req.headers['x-airbridge-simulated-peer'],
      );
      if (isHostRequest(req) && !isSimulatedPeer) return true;
      if (
        !rel ||
        rel.startsWith('..') ||
        path.isAbsolute(rel) ||
        targetPath === ROOT ||
        !targetPath.startsWith(ROOT + path.sep)
      ) {
        return true; // Let deleteFileOrDirectory reject traversal normally
      }
      if (!canonicalTarget || !canonicalTarget.ok) return false;
      const safeCanonicalTargetPath = path.resolve(canonicalTargetPath);
      if (
        safeCanonicalTargetPath === ROOT ||
        !safeCanonicalTargetPath.startsWith(ROOT + path.sep)
      ) {
        return false;
      }
      const st = canonicalTarget.exists ? canonicalTarget.stat : null;
      if (st && st.isSymbolicLink()) return false;
      if (st && st.isDirectory()) {
        return canPeerDeleteDirectoryAsync(
          req,
          safeCanonicalTargetPath,
          canonicalRelFromUploads,
          st.mtimeMs,
        );
      }
      return isClientPermittedForFile(req, canonicalRelFromUploads).permitted;
    };

    if (!(await canDeleteTarget())) {
      return res.status(403).json({
        error: "Forbidden: cannot delete another recipient's targeted file",
      });
    }

    try {
      const { deleted, topFolder } = await deleteFileOrDirectory(filename, {
        prevalidatedCanonical: canonicalTarget,
      });
      if (deleted) {
        invalidateCache(topFolder ? [topFolder] : []);
        removeCachedFileSha256(canonicalRelFromUploads);
        invalidateShareLinksForPath(canonicalRelFromUploads, {
          caseInsensitive: Boolean(stateStore && stateStore.caseInsensitive),
        });
        if (stateStore.removeTargetedFile) {
          stateStore.removeTargetedFile(canonicalRelFromUploads);
          stateStore.save();
        }
        broadcast({ type: 'file_deleted', filename });
        return res.json({ success: true, filename });
      }
      return res.status(404).json({ error: 'File or directory not found' });
    } catch (err) {
      return res
        .status(500)
        .json({ error: err.message || 'Failed to delete file or folder' });
    }
  };

  // Bulk / Batch Delete Endpoint
  const handleBulkDeleteFilesRequest = async (req, res) => {
    const rawFiles =
      req.body &&
      (Array.isArray(req.body.filenames) && req.body.filenames.length > 0
        ? req.body.filenames
        : Array.isArray(req.body.paths)
          ? req.body.paths
          : req.body.filenames);
    if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
      return res.status(400).json({ error: 'Array of filenames is required' });
    }
    if (rawFiles.length > MAX_BULK_DELETE_FILES) {
      return res.status(400).json({
        error: `Cannot delete more than ${MAX_BULK_DELETE_FILES} items per request`,
      });
    }

    const uniqueFiles = [];
    const seenFiles = new Set();
    for (const name of rawFiles) {
      if (typeof name !== 'string') continue;
      const safeName = name.trim();
      if (!safeName || seenFiles.has(safeName)) continue;
      seenFiles.add(safeName);
      uniqueFiles.push(safeName);
    }

    const ROOT = path.resolve(resolveUploadsDir());
    const realRoot = await resolveVaultRealRootAsync(ROOT);
    const verifiedDirs = new Set();
    const isSimulatedPeer = Boolean(
      req.headers && req.headers['x-airbridge-simulated-peer'],
    );
    const isPeer = !isHostRequest(req) || isSimulatedPeer;

    // Phase 1: Single-pass canonicalize + permission check with bounded concurrency
    const preparedItems = await mapWithConcurrency(
      uniqueFiles,
      BATCH_FS_CONCURRENCY,
      async (safeName, idx) => {
        const { targetPath, rel, relFromUploads } =
          resolveVaultDeleteTarget(safeName);
        if (hasHiddenPathSegment(rel)) {
          return { idx, status: 'error', safeName, error: 'Forbidden' };
        }
        const isInsideVault = Boolean(
          rel &&
          !rel.startsWith('..') &&
          !path.isAbsolute(rel) &&
          targetPath !== ROOT &&
          targetPath.startsWith(ROOT + path.sep),
        );
        if (!isInsideVault) {
          return {
            idx,
            status: 'error',
            safeName,
            error: isPeer
              ? 'Forbidden'
              : 'Access denied: cannot delete outside root uploads folder',
          };
        }

        const canonicalTarget = await canonicalizeVaultPathAsync(
          ROOT,
          targetPath,
          {
            realRoot,
            verifiedDirs,
            includeStat: true,
          },
        );
        const canonicalRelFromUploads =
          canonicalTarget &&
          canonicalTarget.ok &&
          canonicalTarget.relFromUploads
            ? canonicalTarget.relFromUploads
            : relFromUploads;
        const canonicalTargetPath =
          canonicalTarget &&
          canonicalTarget.ok &&
          canonicalTarget.canonicalFullPath
            ? canonicalTarget.canonicalFullPath
            : targetPath;

        if (isPeer) {
          if (!canonicalTarget || !canonicalTarget.ok) {
            return { idx, status: 'error', safeName, error: 'Forbidden' };
          }
          if (hasHiddenPathSegment(canonicalRelFromUploads)) {
            return { idx, status: 'error', safeName, error: 'Forbidden' };
          }
          const st = canonicalTarget.exists ? canonicalTarget.stat : null;
          if (st) {
            if (st.isSymbolicLink()) {
              return { idx, status: 'error', safeName, error: 'Forbidden' };
            }
            const allowed = st.isDirectory()
              ? await canPeerDeleteDirectoryAsync(
                  req,
                  canonicalTargetPath,
                  canonicalRelFromUploads,
                  st.mtimeMs,
                )
              : isClientPermittedForFile(req, canonicalRelFromUploads)
                  .permitted;
            if (!allowed) {
              return { idx, status: 'error', safeName, error: 'Forbidden' };
            }
          }
        }

        const normKey =
          typeof stateStore.normalizeTargetedKey === 'function'
            ? stateStore.normalizeTargetedKey(canonicalRelFromUploads) ||
              canonicalRelFromUploads
            : canonicalRelFromUploads;

        return {
          idx,
          status: 'ready',
          safeName,
          canonicalTarget,
          canonicalRelFromUploads,
          normKey,
        };
      },
    );

    // Phase 2: Partition independent items (parallel) vs overlapping parent-child / duplicate canonical items (sequential deepest-first)
    const outcomes = Array.from({ length: uniqueFiles.length });
    const readyItems = [];
    const keyCounts = new Map();
    for (const item of preparedItems) {
      if (item.status !== 'ready') {
        outcomes[item.idx] = item;
      } else {
        readyItems.push(item);
        keyCounts.set(item.normKey, (keyCounts.get(item.normKey) || 0) + 1);
      }
    }

    const overlappingKeys = new Set();
    for (const item of readyItems) {
      if ((keyCounts.get(item.normKey) || 0) > 1) {
        overlappingKeys.add(item.normKey);
      }
      let slashIdx = item.normKey.indexOf('/');
      while (slashIdx !== -1) {
        const ancestorKey = item.normKey.slice(0, slashIdx);
        if (keyCounts.has(ancestorKey)) {
          overlappingKeys.add(ancestorKey);
          overlappingKeys.add(item.normKey);
        }
        slashIdx = item.normKey.indexOf('/', slashIdx + 1);
      }
    }

    const independentItems = [];
    const overlappingItems = [];
    for (const item of readyItems) {
      if (overlappingKeys.has(item.normKey)) {
        overlappingItems.push(item);
      } else {
        independentItems.push(item);
      }
    }

    const executeDeleteItem = async (item) => {
      try {
        const { deleted: ok, topFolder } = await deleteFileOrDirectory(
          item.safeName,
          {
            prevalidatedCanonical: item.canonicalTarget,
          },
        );
        if (ok) {
          return {
            idx: item.idx,
            status: 'deleted',
            safeName: item.safeName,
            canonicalRelFromUploads: item.canonicalRelFromUploads,
            topFolder,
          };
        }
        return {
          idx: item.idx,
          status: 'error',
          safeName: item.safeName,
          error: 'Not found',
        };
      } catch (err) {
        return {
          idx: item.idx,
          status: 'error',
          safeName: item.safeName,
          error: err.message,
        };
      }
    };

    const independentOutcomes = await mapWithConcurrency(
      independentItems,
      BATCH_FS_CONCURRENCY,
      executeDeleteItem,
    );
    for (const outcome of independentOutcomes) {
      outcomes[outcome.idx] = outcome;
    }

    if (overlappingItems.length > 0) {
      // Delete deepest paths first so children are removed cleanly before their parent directory
      const sortedOverlapping = [...overlappingItems].sort((a, b) => {
        const depthDiff =
          b.normKey.split('/').length - a.normKey.split('/').length;
        return depthDiff !== 0 ? depthDiff : a.idx - b.idx;
      });
      const deletedCanonicalKeys = new Set();
      for (const item of sortedOverlapping) {
        if (deletedCanonicalKeys.has(item.normKey)) {
          outcomes[item.idx] = {
            idx: item.idx,
            status: 'error',
            safeName: item.safeName,
            error: 'Not found',
          };
          continue;
        }
        const outcome = await executeDeleteItem(item);
        if (outcome.status === 'deleted') {
          deletedCanonicalKeys.add(item.normKey);
        }
        outcomes[outcome.idx] = outcome;
      }
    }

    // Phase 3: Assemble deterministic results and perform batched cleanup once
    const deleted = [];
    const errors = [];
    const affectedFolders = new Set();
    const deletedCanonicalPaths = [];

    for (const outcome of outcomes) {
      if (outcome.status === 'deleted') {
        deleted.push(outcome.safeName);
        if (outcome.topFolder) {
          affectedFolders.add(outcome.topFolder);
        }
        deletedCanonicalPaths.push(outcome.canonicalRelFromUploads);
      } else {
        errors.push({ filename: outcome.safeName, error: outcome.error });
      }
    }

    if (deletedCanonicalPaths.length > 0) {
      removeCachedFileSha256(deletedCanonicalPaths);
      invalidateShareLinksForPaths(deletedCanonicalPaths, {
        caseInsensitive: Boolean(stateStore && stateStore.caseInsensitive),
      });
      if (typeof stateStore.removeTargetedFiles === 'function') {
        stateStore.removeTargetedFiles(deletedCanonicalPaths);
      } else if (stateStore.removeTargetedFile) {
        for (const relPath of deletedCanonicalPaths) {
          stateStore.removeTargetedFile(relPath);
        }
      }
    }

    if (deleted.length > 0) {
      invalidateCache(Array.from(affectedFolders));
      stateStore.save();
      broadcast({ type: 'files_deleted', filenames: deleted });
    }

    return res.json({
      success: true,
      deletedCount: deleted.length,
      deleted,
      errors,
    });
  };

  router.post('/files/bulk-delete', handleBulkDeleteFilesRequest);
  router.delete('/files/bulk-delete', handleBulkDeleteFilesRequest);

  router.delete(/^\/files\/(.*)/, handleDeleteFileRequest);
  router.post('/files/delete', handleDeleteFileRequest);

  // System File Manager Reveal
  function openPathInSystemFileManager(targetPath, isDirectory, res) {
    if (isWindows) {
      const explorerArgs = isDirectory
        ? [targetPath]
        : [`/select,${targetPath}`];
      execFile('explorer.exe', explorerArgs, (err) => {
        if (err && err.code !== 1) {
          return res
            .status(500)
            .json({ error: 'Failed to reveal in File Explorer' });
        }
        res.json({
          success: true,
          opened: path.basename(targetPath),
          platform: 'windows',
        });
      });
    } else if (isMac) {
      const openArgs = isDirectory ? [targetPath] : ['-R', targetPath];
      execFile('open', openArgs, (err) => {
        if (err) {
          return res.status(500).json({ error: 'Failed to reveal in Finder' });
        }
        res.json({
          success: true,
          opened: path.basename(targetPath),
          platform: 'macos',
        });
      });
    } else {
      const dirToOpen = isDirectory ? targetPath : path.dirname(targetPath);
      execFile('xdg-open', [dirToOpen], (err) => {
        if (err) {
          return res.status(500).json({ error: 'Failed to reveal file' });
        }
        res.json({
          success: true,
          opened: path.basename(targetPath),
          platform: 'linux',
        });
      });
    }
  }

  const handleRevealInFileManager = async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res.status(403).json({
        error: 'Only the host machine can reveal files in local file manager',
      });
    }

    const ROOT = path.resolve(resolveUploadsDir());
    const rawFilename =
      req.body && typeof req.body.filename === 'string'
        ? req.body.filename.trim()
        : '';

    if (!rawFilename) {
      return openPathInSystemFileManager(ROOT, true, res);
    }

    if (rawFilename.includes('..') || path.isAbsolute(rawFilename)) {
      return res.status(403).json({ error: 'Access denied: Invalid path' });
    }

    try {
      const resolved = await resolveSafeVaultEntry(req, rawFilename, {
        alreadyDecoded: true,
        invalidPathMessage: 'Access denied: Invalid path',
        notFoundMessage: 'Target path does not exist',
        symlinkDetailPrefix: 'Reveal path blocked',
      });
      if (!resolved.ok) {
        return res.status(resolved.status).json({ error: resolved.error });
      }
      return openPathInSystemFileManager(
        resolved.fullPath,
        resolved.stat.isDirectory(),
        res,
      );
    } catch (err) {
      return res
        .status(500)
        .json({ error: err?.message || 'Failed to inspect target path' });
    }
  };

  router.post('/open-in-finder', handleRevealInFileManager);

  // Switch active host save folder at runtime (strictly host-only)
  router.post('/vault/destination', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can change the save folder' });
    }
    if (!storageManager || typeof storageManager.setUploadsDir !== 'function') {
      return res
        .status(501)
        .json({ error: 'Dynamic save folder switching is not enabled' });
    }

    const body = req.body || {};
    const rawDestination =
      typeof body.destination === 'string'
        ? body.destination
        : typeof body.path === 'string'
          ? body.path
          : typeof body.directory === 'string'
            ? body.directory
            : '';

    const result = await storageManager.setUploadsDir(rawDestination);
    if (!result.ok) {
      return res.status(result.status || 400).json({ error: result.error });
    }

    const state = stateStore.getState();
    const downloadsDir = result.downloadsDir;

    if (typeof broadcast === 'function') {
      broadcast({
        type: 'vault_changed',
        affectedFolders: [],
        fullRefresh: true,
        downloadsDir,
      });
      broadcast({
        type: 'room_settings_updated',
        roomSettings: state.roomSettings,
        downloadsDir,
      });
    }

    return res.json({
      success: true,
      downloadsDir,
      activeTransfersInOriginalDir: activeTransfers.size,
    });
  });

  function execFileAsync(command, args, opts = {}) {
    return new Promise((resolve, reject) => {
      execFile(
        command,
        args,
        {
          timeout: FOLDER_PICKER_TIMEOUT_MS,
          maxBuffer: 64 * 1024,
          ...opts,
        },
        (err, stdout, stderr) => {
          if (err) {
            err.stdout = stdout;
            err.stderr = stderr;
            return reject(err);
          }
          resolve({
            stdout: String(stdout || ''),
            stderr: String(stderr || ''),
          });
        },
      );
    });
  }

  async function resolveExistingPickerDir(rawPath) {
    if (typeof rawPath !== 'string') return '';
    const trimmed = rawPath.trim();
    if (!trimmed || trimmed.includes('\0')) return '';
    const expanded = expandHomeDir(trimmed);
    if (!expanded || expanded.includes('\0')) return '';
    const resolved = path.resolve(expanded);
    const allowedRoots = getAllowedDestinationRoots([resolveUploadsDir()]);
    let safeDir = null;
    for (const root of allowedRoots) {
      if (resolved === root) {
        safeDir = root;
        break;
      }
      const prefix = root.endsWith(path.sep) ? root : root + path.sep;
      if (resolved.startsWith(prefix)) {
        safeDir = resolved;
        break;
      }
    }
    if (!safeDir) return '';
    try {
      const stat = await fs.promises.stat(safeDir);
      return stat.isDirectory() ? safeDir : '';
    } catch {
      return '';
    }
  }

  async function runNativeFolderPicker(initialPath) {
    if (isMac) {
      const script = [
        'on run argv',
        '  if (count of argv) > 0 and item 1 of argv is not "" then',
        '    POSIX path of (choose folder with prompt "Select AirBridge Save Folder" default location (POSIX file (item 1 of argv)))',
        '  else',
        '    POSIX path of (choose folder with prompt "Select AirBridge Save Folder")',
        '  end if',
        'end run',
      ].join('\n');
      const args = initialPath
        ? ['-e', script, '--', initialPath]
        : ['-e', script];
      try {
        const { stdout } = await execFileAsync('osascript', args);
        const picked = stdout.trim();
        return picked
          ? { cancelled: false, path: picked }
          : { cancelled: true };
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          return { unavailable: true };
        }
        const stderrText = String(err?.stderr || '');
        if (
          stderrText.includes('(-128)') ||
          stderrText.toLowerCase().includes('user canceled')
        ) {
          return { cancelled: true };
        }
        throw err;
      }
    }

    if (isWindows) {
      const psScript = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
        "$dialog.Description = 'Select AirBridge Save Folder'",
        '$dialog.ShowNewFolderButton = $true',
        '$init = $env:AIRBRIDGE_PICKER_INITIAL_PATH',
        'if ($init -and (Test-Path -LiteralPath $init -PathType Container)) {',
        '  $dialog.SelectedPath = $init',
        '}',
        '$result = $dialog.ShowDialog()',
        'if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dialog.SelectedPath) {',
        '  Write-Output $dialog.SelectedPath',
        '}',
      ].join('\n');
      try {
        const { stdout } = await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-STA', '-Command', psScript],
          {
            env: {
              ...process.env,
              AIRBRIDGE_PICKER_INITIAL_PATH: initialPath || '',
            },
          },
        );
        const picked = stdout.trim();
        return picked
          ? { cancelled: false, path: picked }
          : { cancelled: true };
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          return { unavailable: true };
        }
        throw err;
      }
    }

    // Linux: require a graphical display session and zenity or kdialog
    const display = (process.env.DISPLAY || '').trim();
    const waylandDisplay = (process.env.WAYLAND_DISPLAY || '').trim();
    if (!display && !waylandDisplay) {
      return { unavailable: true };
    }

    const zenityArgs = [
      '--file-selection',
      '--directory',
      '--title=Select AirBridge Save Folder',
    ];
    if (initialPath) {
      let trimmedInitial = initialPath;
      while (trimmedInitial.endsWith('/')) {
        trimmedInitial = trimmedInitial.slice(0, -1);
      }
      zenityArgs.push(`--filename=${trimmedInitial}/`);
    }
    try {
      const { stdout } = await execFileAsync('zenity', zenityArgs);
      const picked = stdout.trim();
      return picked ? { cancelled: false, path: picked } : { cancelled: true };
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        if (err.code === 1 || err.code === 5) {
          return { cancelled: true };
        }
        throw err;
      }
    }

    try {
      const { stdout } = await execFileAsync('kdialog', [
        '--getexistingdirectory',
        initialPath || '.',
        '--title',
        'Select AirBridge Save Folder',
      ]);
      const picked = stdout.trim();
      return picked ? { cancelled: false, path: picked } : { cancelled: true };
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { unavailable: true };
      }
      if (err && err.code === 1) {
        return { cancelled: true };
      }
      throw err;
    }
  }

  // Open a native OS directory picker on the host machine (strictly host-only)
  router.post('/vault/pick-folder', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can pick a save folder' });
    }

    if (isFolderPickerOpen) {
      return res
        .status(409)
        .json({ error: 'A folder picker dialog is already open' });
    }

    isFolderPickerOpen = true;
    try {
      const body = req.body || {};
      let initialPath = await resolveExistingPickerDir(body.initialPath);
      if (!initialPath) {
        initialPath = await resolveExistingPickerDir(resolveUploadsDir());
      }

      const picker =
        typeof injectedPickFolder === 'function'
          ? injectedPickFolder
          : runNativeFolderPicker;

      const result = await picker(initialPath);
      if (result && result.unavailable) {
        return res.status(501).json({
          error: 'Native folder picker is unavailable on this host',
          code: 'FEATURE_UNAVAILABLE',
        });
      }

      if (!result || result.cancelled || !result.path || !result.path.trim()) {
        return res.json({
          success: true,
          cancelled: true,
        });
      }

      let cleaned = result.path.trim();
      if (cleaned.length > 1) {
        cleaned = cleaned.replace(/[/\\]+$/, '');
        if (isWindows && cleaned.length === 2 && cleaned[1] === ':') {
          cleaned += '\\';
        }
      }

      return res.json({
        success: true,
        cancelled: false,
        path: sanitizeDisplayPath(cleaned),
      });
    } catch {
      return res
        .status(500)
        .json({ error: 'Failed to open native folder picker' });
    } finally {
      isFolderPickerOpen = false;
    }
  });

  // Inline rename for root files, root folders, and nested folder items
  router.post('/files/rename', async (req, res) => {
    try {
      const body = req.body || {};
      const rawSourcePath =
        typeof body.path === 'string'
          ? body.path
          : typeof body.filename === 'string'
            ? body.filename
            : typeof body.oldPath === 'string'
              ? body.oldPath
              : '';

      if (!rawSourcePath.trim()) {
        return res.status(400).json({ error: 'Source path is required' });
      }
      if (
        rawSourcePath.includes('..') ||
        path.isAbsolute(rawSourcePath) ||
        rawSourcePath.includes('\0')
      ) {
        return res.status(403).json({ error: 'Access denied: Invalid path' });
      }

      const nameCheck = validateFilenameSegment(body.newName, { trim: true });
      if (!nameCheck.ok) {
        return res.status(400).json({ error: nameCheck.error });
      }
      const newLeafName = nameCheck.name;

      const resolved = await resolveSafeVaultEntry(req, rawSourcePath, {
        alreadyDecoded: true,
        invalidPathMessage: 'Access denied: Invalid path',
        notFoundMessage: 'File or folder not found',
        symlinkDetailPrefix: 'Rename source blocked',
      });
      if (!resolved.ok) {
        return res.status(resolved.status).json({ error: resolved.error });
      }

      const ROOT = resolved.ROOT;
      const sourceFullPath = path.resolve(resolved.fullPath);
      const oldRel = resolved.relFromUploads;
      const isDirectory = resolved.stat.isDirectory();
      const isSimulatedPeer = Boolean(
        req.headers && req.headers['x-airbridge-simulated-peer'],
      );
      const isHost = isHostRequest(req) && !isSimulatedPeer;

      if (!sourceFullPath.startsWith(ROOT + path.sep)) {
        return res.status(403).json({ error: 'Access denied: Invalid path' });
      }

      // Verify permissions for targeted files or directories containing targeted files
      if (!isHost) {
        if (isDirectory) {
          if (hasTargetedEntriesForRel(oldRel)) {
            const { excludedCount } = await collectPermittedArchiveEntriesAsync(
              sourceFullPath,
              req,
              null,
              resolved.stat.mtimeMs,
            );
            if (excludedCount > 0) {
              return res.status(403).json({
                error:
                  'Forbidden: folder contains targeted files you do not have access to',
              });
            }
          }
        } else {
          const access = isClientPermittedForFile(req, oldRel);
          if (!access.permitted) {
            return res
              .status(403)
              .json({ error: access.reason || 'Forbidden' });
          }
        }
      }

      const parentDir = path.dirname(sourceFullPath);
      const currentLeafName = path.basename(sourceFullPath);
      const destFullPath = path.resolve(parentDir, newLeafName);

      if (
        path.dirname(destFullPath) !== parentDir ||
        !destFullPath.startsWith(ROOT + path.sep)
      ) {
        return res
          .status(403)
          .json({ error: 'Access denied: Invalid destination path' });
      }
      if (!(await isSafeVaultPathAsync(ROOT, destFullPath))) {
        recordSecurityEvent('symlink_blocked', {
          ip: getNormalizedRemoteAddress(req),
          detail: `Rename destination blocked: ${newLeafName.slice(0, 80)}`,
        });
        return res
          .status(403)
          .json({ error: 'Forbidden: symbolic links are not allowed' });
      }

      const newRel = path.relative(ROOT, destFullPath).replace(/\\/g, '/');
      if (hasHiddenPathSegment(newRel)) {
        return res.status(403).json({
          error: 'Forbidden: hidden dot-prefixed paths are not allowed',
        });
      }

      if (currentLeafName === newLeafName) {
        return res.json({
          success: true,
          unchanged: true,
          oldPath: oldRel,
          newPath: newRel,
          name: newLeafName,
          isDirectory,
        });
      }

      const isCaseOnlyRename = Boolean(
        stateStore.caseInsensitive &&
        currentLeafName.toLowerCase() === newLeafName.toLowerCase(),
      );

      if (!isCaseOnlyRename) {
        let destExists = false;
        try {
          await fs.promises.lstat(destFullPath);
          destExists = true;
        } catch (err) {
          if (!err || err.code !== 'ENOENT') {
            throw err;
          }
        }
        if (destExists) {
          return res
            .status(409)
            .json({ error: 'An item with that name already exists' });
        }
      }

      if (isCaseOnlyRename) {
        const tempName = `.airbridge_rename_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
        const tempPath = path.resolve(parentDir, tempName);
        if (!tempPath.startsWith(ROOT + path.sep)) {
          return res.status(403).json({ error: 'Access denied: Invalid path' });
        }
        await fs.promises.rename(sourceFullPath, tempPath);
        try {
          await fs.promises.rename(tempPath, destFullPath);
        } catch (renameErr) {
          await fs.promises.rename(tempPath, sourceFullPath).catch(() => {});
          throw renameErr;
        }
      } else {
        await fs.promises.rename(sourceFullPath, destFullPath);
      }

      renameCachedFileSha256(oldRel, newRel);
      if (typeof stateStore.renameTargetedFile === 'function') {
        const migrated = stateStore.renameTargetedFile(oldRel, newRel);
        if (migrated) {
          await stateStore.save();
        }
      }
      invalidateShareLinksForPath(oldRel, {
        caseInsensitive: Boolean(stateStore && stateStore.caseInsensitive),
      });

      const affectedFolders = new Set();
      const oldTop = getTopFolderFromRelativePath(oldRel, isDirectory);
      const newTop = getTopFolderFromRelativePath(newRel, isDirectory);
      if (oldTop) affectedFolders.add(oldTop);
      if (newTop) affectedFolders.add(newTop);
      const affectedList = Array.from(affectedFolders);
      const isRootDirRename = isDirectory && !oldRel.includes('/');

      invalidateCache(isRootDirRename ? null : affectedList);

      if (typeof broadcast === 'function') {
        broadcast({
          type: 'vault_changed',
          affectedFolders: affectedList,
          fullRefresh: isRootDirRename,
          renamed: {
            oldPath: oldRel,
            newPath: newRel,
            name: newLeafName,
            isDirectory,
          },
        });
      }

      return res.json({
        success: true,
        oldPath: oldRel,
        newPath: newRel,
        name: newLeafName,
        isDirectory,
      });
    } catch (err) {
      if (err && (err.code === 'EEXIST' || err.code === 'ENOTEMPTY')) {
        return res
          .status(409)
          .json({ error: 'An item with that name already exists' });
      }
      console.error('[Rename Error]', err);
      return res
        .status(500)
        .json({ error: err?.message || 'Failed to rename item' });
    }
  });

  // Create a subfolder at Vault root or inside an existing nested directory
  router.post(
    '/files/mkdir',
    checkUploadAllowedMiddleware,
    async (req, res) => {
      try {
        const body = req.body || {};
        let parentRel =
          typeof body.dir === 'string'
            ? body.dir.trim()
            : typeof body.parentDir === 'string'
              ? body.parentDir.trim()
              : '';
        let rawLeafName = typeof body.name === 'string' ? body.name : '';

        if (!rawLeafName && typeof body.path === 'string' && body.path.trim()) {
          const rawFull = body.path.trim();
          if (hasUnsafeRawRelPath(rawFull)) {
            return res
              .status(403)
              .json({ error: 'Access denied: Invalid path' });
          }
          const parts = rawFull.split('/').filter(Boolean);
          rawLeafName = parts.pop() || '';
          parentRel = parts.join('/');
        }

        const nameCheck = validateFilenameSegment(rawLeafName, { trim: true });
        if (!nameCheck.ok) {
          return res.status(400).json({ error: nameCheck.error });
        }
        const leafName = nameCheck.name;

        const ROOT = path.resolve(resolveUploadsDir());
        let parentFullPath = ROOT;
        let canonicalParentRel = '';

        const isSimulatedPeer = Boolean(
          req.headers && req.headers['x-airbridge-simulated-peer'],
        );
        const isHost = isHostRequest(req) && !isSimulatedPeer;

        if (parentRel) {
          if (hasUnsafeRawRelPath(parentRel)) {
            return res
              .status(403)
              .json({ error: 'Access denied: Invalid path' });
          }
          const resolvedParent = await resolveSafeVaultEntry(req, parentRel, {
            alreadyDecoded: true,
            invalidPathMessage: 'Access denied: Invalid path',
            notFoundMessage: 'Parent folder not found',
            expectedType: 'directory',
            wrongTypeMessage: 'Parent path is not a folder',
            symlinkDetailPrefix: 'Mkdir parent blocked',
          });
          if (!resolvedParent.ok) {
            return res
              .status(resolvedParent.status)
              .json({ error: resolvedParent.error });
          }
          parentFullPath = path.resolve(resolvedParent.fullPath);
          canonicalParentRel = resolvedParent.relFromUploads;

          if (!isHost && hasTargetedEntriesForRel(canonicalParentRel)) {
            const { excludedCount, entries } =
              await collectPermittedArchiveEntriesAsync(
                parentFullPath,
                req,
                null,
                resolvedParent.stat.mtimeMs,
              );
            if (excludedCount > 0 && entries.length === 0) {
              return res.status(403).json({ error: 'Forbidden' });
            }
          }
        }

        const destFullPath = path.resolve(parentFullPath, leafName);
        if (
          path.dirname(destFullPath) !== parentFullPath ||
          !destFullPath.startsWith(ROOT + path.sep)
        ) {
          return res
            .status(403)
            .json({ error: 'Access denied: Invalid destination path' });
        }
        if (!(await isSafeVaultPathAsync(ROOT, destFullPath))) {
          recordSecurityEvent('symlink_blocked', {
            ip: getNormalizedRemoteAddress(req),
            detail: `Mkdir destination blocked: ${leafName.slice(0, 80)}`,
          });
          return res
            .status(403)
            .json({ error: 'Forbidden: symbolic links are not allowed' });
        }

        const newRel = path.relative(ROOT, destFullPath).replace(/\\/g, '/');
        if (hasHiddenPathSegment(newRel)) {
          return res.status(403).json({
            error: 'Forbidden: hidden dot-prefixed paths are not allowed',
          });
        }

        try {
          await fs.promises.lstat(destFullPath);
          return res
            .status(409)
            .json({ error: 'An item with that name already exists' });
        } catch (err) {
          if (!err || err.code !== 'ENOENT') {
            throw err;
          }
        }

        await fs.promises.mkdir(destFullPath);

        const topFolder = getTopFolderFromRelativePath(newRel, true);
        const affectedList = topFolder ? [topFolder] : [];
        invalidateCache(canonicalParentRel ? affectedList : null);

        if (typeof broadcast === 'function') {
          broadcast({
            type: 'vault_changed',
            affectedFolders: affectedList,
            fullRefresh: !canonicalParentRel,
            created: {
              path: newRel,
              name: leafName,
              isDirectory: true,
            },
          });
        }

        return res.status(201).json({
          success: true,
          path: newRel,
          name: leafName,
          isDirectory: true,
        });
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          return res
            .status(409)
            .json({ error: 'An item with that name already exists' });
        }
        console.error('[Mkdir Error]', err);
        return res
          .status(500)
          .json({ error: err?.message || 'Failed to create folder' });
      }
    },
  );

  // Move a file or folder between Vault directories with metadata migration
  router.post('/files/move', checkUploadAllowedMiddleware, async (req, res) => {
    try {
      const body = req.body || {};
      const rawSourcePath =
        typeof body.sourcePath === 'string'
          ? body.sourcePath
          : typeof body.from === 'string'
            ? body.from
            : typeof body.path === 'string'
              ? body.path
              : '';

      if (!rawSourcePath.trim()) {
        return res.status(400).json({ error: 'Source path is required' });
      }
      if (hasUnsafeRawRelPath(rawSourcePath.trim())) {
        return res.status(403).json({ error: 'Access denied: Invalid path' });
      }

      const resolved = await resolveSafeVaultEntry(req, rawSourcePath.trim(), {
        alreadyDecoded: true,
        invalidPathMessage: 'Access denied: Invalid path',
        notFoundMessage: 'File or folder not found',
        symlinkDetailPrefix: 'Move source blocked',
      });
      if (!resolved.ok) {
        return res.status(resolved.status).json({ error: resolved.error });
      }

      const ROOT = resolved.ROOT;
      const sourceFullPath = path.resolve(resolved.fullPath);
      const oldRel = resolved.relFromUploads;
      const isDirectory = resolved.stat.isDirectory();
      const sourceLeafName = path.basename(sourceFullPath);

      const isSimulatedPeer = Boolean(
        req.headers && req.headers['x-airbridge-simulated-peer'],
      );
      const isHost = isHostRequest(req) && !isSimulatedPeer;

      if (!sourceFullPath.startsWith(ROOT + path.sep)) {
        return res.status(403).json({ error: 'Access denied: Invalid path' });
      }

      // Verify permissions for targeted files or directories containing targeted files
      if (!isHost) {
        if (isDirectory) {
          if (hasTargetedEntriesForRel(oldRel)) {
            const { excludedCount } = await collectPermittedArchiveEntriesAsync(
              sourceFullPath,
              req,
              null,
              resolved.stat.mtimeMs,
            );
            if (excludedCount > 0) {
              return res.status(403).json({
                error:
                  'Forbidden: folder contains targeted files you do not have access to',
              });
            }
          }
        } else {
          const access = isClientPermittedForFile(req, oldRel);
          if (!access.permitted) {
            return res
              .status(403)
              .json({ error: access.reason || 'Forbidden' });
          }
        }
      }

      const hasTargetDirField =
        typeof body.targetDir === 'string' ||
        typeof body.destinationDir === 'string';
      let targetParentRel = '';
      let destLeafName = sourceLeafName;

      if (hasTargetDirField) {
        targetParentRel = (
          typeof body.targetDir === 'string'
            ? body.targetDir
            : body.destinationDir
        ).trim();
        if (typeof body.newName === 'string' && body.newName.trim()) {
          const nameCheck = validateFilenameSegment(body.newName, {
            trim: true,
          });
          if (!nameCheck.ok) {
            return res.status(400).json({ error: nameCheck.error });
          }
          destLeafName = nameCheck.name;
        }
      } else {
        const rawDestPath =
          typeof body.destinationPath === 'string'
            ? body.destinationPath.trim()
            : typeof body.to === 'string'
              ? body.to.trim()
              : '';
        if (!rawDestPath) {
          return res
            .status(400)
            .json({ error: 'Destination directory or path is required' });
        }
        if (hasUnsafeRawRelPath(rawDestPath)) {
          return res
            .status(403)
            .json({ error: 'Access denied: Invalid destination path' });
        }
        const parts = rawDestPath.split('/').filter(Boolean);
        const leafCandidate = parts.pop() || '';
        const nameCheck = validateFilenameSegment(leafCandidate, {
          trim: true,
        });
        if (!nameCheck.ok) {
          return res.status(400).json({ error: nameCheck.error });
        }
        destLeafName = nameCheck.name;
        targetParentRel = parts.join('/');
      }

      let destParentFullPath = ROOT;
      let canonicalTargetParentRel = '';

      if (targetParentRel) {
        if (hasUnsafeRawRelPath(targetParentRel)) {
          return res
            .status(403)
            .json({ error: 'Access denied: Invalid destination path' });
        }
        const resolvedDestDir = await resolveSafeVaultEntry(
          req,
          targetParentRel,
          {
            alreadyDecoded: true,
            invalidPathMessage: 'Access denied: Invalid destination path',
            notFoundMessage: 'Destination folder not found',
            expectedType: 'directory',
            wrongTypeMessage: 'Destination is not a folder',
            symlinkDetailPrefix: 'Move destination blocked',
          },
        );
        if (!resolvedDestDir.ok) {
          return res
            .status(resolvedDestDir.status)
            .json({ error: resolvedDestDir.error });
        }
        destParentFullPath = path.resolve(resolvedDestDir.fullPath);
        canonicalTargetParentRel = resolvedDestDir.relFromUploads;

        if (!isHost && hasTargetedEntriesForRel(canonicalTargetParentRel)) {
          const { excludedCount, entries } =
            await collectPermittedArchiveEntriesAsync(
              destParentFullPath,
              req,
              null,
              resolvedDestDir.stat.mtimeMs,
            );
          if (excludedCount > 0 && entries.length === 0) {
            return res.status(403).json({ error: 'Forbidden' });
          }
        }
      }

      // Reject moving a folder into itself or any of its own descendants
      if (isDirectory && canonicalTargetParentRel) {
        const cmpOld = stateStore.caseInsensitive
          ? oldRel.toLowerCase()
          : oldRel;
        const cmpTarget = stateStore.caseInsensitive
          ? canonicalTargetParentRel.toLowerCase()
          : canonicalTargetParentRel;
        if (cmpTarget === cmpOld || cmpTarget.startsWith(`${cmpOld}/`)) {
          return res.status(400).json({
            error: 'Cannot move a folder into itself or a subfolder',
          });
        }
      }

      const destFullPath = path.resolve(destParentFullPath, destLeafName);
      if (
        path.dirname(destFullPath) !== destParentFullPath ||
        !destFullPath.startsWith(ROOT + path.sep)
      ) {
        return res
          .status(403)
          .json({ error: 'Access denied: Invalid destination path' });
      }
      if (!(await isSafeVaultPathAsync(ROOT, destFullPath))) {
        recordSecurityEvent('symlink_blocked', {
          ip: getNormalizedRemoteAddress(req),
          detail: `Move destination blocked: ${destLeafName.slice(0, 80)}`,
        });
        return res
          .status(403)
          .json({ error: 'Forbidden: symbolic links are not allowed' });
      }

      const newRel = path.relative(ROOT, destFullPath).replace(/\\/g, '/');
      if (hasHiddenPathSegment(newRel)) {
        return res.status(403).json({
          error: 'Forbidden: hidden dot-prefixed paths are not allowed',
        });
      }

      if (isDirectory) {
        const cmpOld = stateStore.caseInsensitive
          ? oldRel.toLowerCase()
          : oldRel;
        const cmpNew = stateStore.caseInsensitive
          ? newRel.toLowerCase()
          : newRel;
        if (cmpNew.startsWith(`${cmpOld}/`)) {
          return res.status(400).json({
            error: 'Cannot move a folder into itself or a subfolder',
          });
        }
      }

      if (oldRel === newRel) {
        return res.json({
          success: true,
          unchanged: true,
          oldPath: oldRel,
          newPath: newRel,
          name: destLeafName,
          isDirectory,
        });
      }

      try {
        await fs.promises.lstat(destFullPath);
        return res
          .status(409)
          .json({ error: 'An item with that name already exists' });
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          throw err;
        }
      }

      await fs.promises.rename(sourceFullPath, destFullPath);

      renameCachedFileSha256(oldRel, newRel);
      if (typeof stateStore.renameTargetedFile === 'function') {
        const migrated = stateStore.renameTargetedFile(oldRel, newRel);
        if (migrated) {
          await stateStore.save();
        }
      }
      migrateShareLinksForPath(oldRel, newRel, {
        isDirectory,
        caseInsensitive: Boolean(stateStore && stateStore.caseInsensitive),
      });

      const affectedFolders = new Set();
      const oldTop = getTopFolderFromRelativePath(oldRel, isDirectory);
      const newTop = getTopFolderFromRelativePath(newRel, isDirectory);
      if (oldTop) affectedFolders.add(oldTop);
      if (newTop) affectedFolders.add(newTop);
      const affectedList = Array.from(affectedFolders);
      const touchesRoot = !oldRel.includes('/') || !newRel.includes('/');

      invalidateCache(touchesRoot ? null : affectedList);

      if (typeof broadcast === 'function') {
        broadcast({
          type: 'vault_changed',
          affectedFolders: affectedList,
          fullRefresh: touchesRoot,
          moved: {
            oldPath: oldRel,
            newPath: newRel,
            name: destLeafName,
            isDirectory,
          },
        });
      }

      return res.json({
        success: true,
        oldPath: oldRel,
        newPath: newRel,
        name: destLeafName,
        isDirectory,
      });
    } catch (err) {
      if (err && (err.code === 'EEXIST' || err.code === 'ENOTEMPTY')) {
        return res
          .status(409)
          .json({ error: 'An item with that name already exists' });
      }
      console.error('[Move Error]', err);
      return res
        .status(500)
        .json({ error: err?.message || 'Failed to move item' });
    }
  });

  // Open URL on host browser (host-only)
  router.post('/open-url', (req, res) => {
    if (!isHostRequest(req, true)) {
      return res.status(403).json({
        error: 'Only the host machine can open URLs in the host browser',
      });
    }

    const { url } = req.body || {};
    if (!url || typeof url !== 'string')
      return res.status(400).json({ error: 'No URL provided' });

    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      return res.status(400).json({ error: 'Invalid URL format' });
    }

    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return res
        .status(400)
        .json({ error: 'Only HTTP and HTTPS URLs are permitted' });
    }

    const targetPlatform = isWindows ? 'win32' : isMac ? 'darwin' : 'linux';
    const responsePlatform = isWindows ? 'windows' : isMac ? 'macos' : 'linux';
    openBrowserUrl(parsedUrl.href, {
      platform: targetPlatform,
      onComplete: (err) => {
        if (err) {
          return res.status(500).json({ error: 'Failed to open URL' });
        }
        res.json({
          success: true,
          opened: parsedUrl.href,
          platform: responsePlatform,
        });
      },
    });
  });

  router.serveScopedFile = (req, res, targetRelPath, options = {}) =>
    handleServeFile(req, res, {
      ...options,
      targetRelPath,
      resolvedEntry: options.resolvedEntry || null,
      excludeAllTargeted: true,
      allowOnDemandSha256: false,
      cacheControl:
        'no-store, no-cache, must-revalidate, private, no-transform',
    });

  router.streamScopedFolderZip = (
    req,
    res,
    dirPath,
    downloadFilename,
    options = {},
  ) =>
    streamZipFiltered(req, res, dirPath, downloadFilename, true, {
      ...options,
      excludeAllTargeted: true,
      cacheControl:
        'no-store, no-cache, must-revalidate, private, no-transform',
    });

  router.getDirectoryStatsAsync = getDirectoryStatsAsync;

  router.streamScopedBundleZip = (
    req,
    res,
    explicitEntries,
    downloadFilename,
    options = {},
  ) =>
    streamZipFiltered(req, res, resolveUploadsDir(), downloadFilename, true, {
      ...options,
      explicitEntries,
      prefixArchiveEntries: false,
      storeOnly: true,
      skipTargetedCheck: true,
      cacheControl:
        'no-store, no-cache, must-revalidate, private, no-transform',
    });

  router.getDiskSpaceInfo = getDiskSpaceInfo;
  router.getCachedDiskSpaceInfo = getCachedDiskSpaceInfo;
  router.hasSufficientDiskSpace = hasSufficientDiskSpace;
  router.invalidateCache = invalidateCache;
  router.parseTargetedOptions = parseTargetedOptions;
  router.flushDigestCache = () => digestCache.flush();
  router.digestCache = digestCache;

  return router;
}

module.exports = {
  createFilesRouter,
  MAX_BULK_DELETE_FILES,
  CATALOG_SCAN_CONCURRENCY,
  buildTargetedTopLevelSet,
};
