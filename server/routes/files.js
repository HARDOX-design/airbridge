const express = require('express');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const { execFile } = require('child_process');
const { ZipArchive } = require('archiver');
const { computeFileSha256 } = require('../lib/chunkReaper');
const { isSafeVaultPath, isSafeVaultPathAsync } = require('../lib/uploadPaths');
const { normalizeTargetedFileKey } = require('../lib/stateStore');
const { AIRBRIDGE_EXTENSION_ORIGIN, isHostRequest, isLoopbackAddress, getClientDeviceId, getNormalizedRemoteAddress } = require('../middleware/auth');
const {
  HAS_NATIVE_CRC32,
  isCompressiblePath,
  collectArchiveEntriesAsync,
  streamStoredZipResponse,
  streamCompressedZipResponse,
} = require('../lib/fastZip');

const MIN_FREE_DISK_BYTES = 256 * 1024 * 1024; // 256MB safety margin
const MAX_CHUNK_SIZE_BYTES = 64 * 1024 * 1024; // 64MB cap matching multer chunkUpload
const MAX_TOTAL_CHUNKS = 1000000;
const DOWNLOAD_GRANT_TTL_MS = 5 * 60 * 1000; // 5-minute lease for multi-range downloads
const UNSAFE_INLINE_EXTS = new Set(['.html', '.htm', '.xhtml', '.svg', '.xml', '.js', '.mjs']);
const DEFAULT_MAX_ACTIVE_TRANSFERS_GLOBAL = 64;
const DEFAULT_MAX_ACTIVE_TRANSFERS_PER_IP = 16;
const DEFAULT_PARALLEL_TRANSFER_IDLE_TIMEOUT_MS = 2 * 60 * 1000; // 2 minutes
const DEFAULT_NEW_TRANSFER_RATE_WINDOW_MS = 60 * 1000; // 1 minute
const DEFAULT_MAX_NEW_TRANSFERS_PER_IP_PER_WINDOW = 60;

function resolvePositiveInt(value, envVar, fallback) {
  const candidate = value !== undefined ? Number(value) : Number(process.env[envVar]);
  return Number.isInteger(candidate) && candidate > 0 ? candidate : fallback;
}

function createFilesRouter(options) {
  const router = express.Router();
  const {
    UPLOADS_DIR,
    CHUNKS_TEMP_DIR,
    upload,
    chunkUpload,
    broadcastFilesUploaded,
    broadcast,
    isMac,
    isWindows,
    stateStore,
  } = options;

  let cachedFilesList = null;
  let lastFilesListTime = 0;
  let cacheGeneration = 0;
  let inflightFilesListPromise = null;
  let inflightFilesListGeneration = 0;

  // Short-lived download leases so parallel byte-range downloads count as 1 logical download
  const activeDownloadGrants = new Map();
  // Active sequential /upload-chunk state to prevent out-of-order corruption
  const sequentialChunkState = new Map();

  setInterval(() => {
    const now = Date.now();
    for (const [k, grant] of activeDownloadGrants.entries()) {
      if (grant.expiresAt <= now) activeDownloadGrants.delete(k);
    }
    for (const [id, st] of sequentialChunkState.entries()) {
      if (now - st.lastActivity > 10 * 60 * 1000) {
        try { if (st.partPath && fs.existsSync(st.partPath)) fs.unlinkSync(st.partPath); } catch (_) {}
        sequentialChunkState.delete(id);
      }
    }
  }, 60000).unref?.();

  const dirStatsCache = new Map();
  const inflightDirStats = new Map();

  function getTopFolderFromRelativePath(relPath, isDirectory = false) {
    if (!relPath || typeof relPath !== 'string') return null;
    const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized || normalized.startsWith('..')) return null;
    if (normalized.includes('/')) {
      return normalized.split('/')[0] || null;
    }
    return isDirectory ? normalized : null;
  }

  function invalidateCache(affectedFolders) {
    cacheGeneration++;
    cachedFilesList = null;
    inflightFilesListPromise = null;

    if (affectedFolders === undefined || affectedFolders === null) {
      dirStatsCache.clear();
      inflightDirStats.clear();
      return;
    }

    const targets = (Array.isArray(affectedFolders) || affectedFolders instanceof Set)
      ? affectedFolders
      : [affectedFolders];
    const rootDir = path.resolve(UPLOADS_DIR);
    for (const folder of targets) {
      if (typeof folder !== 'string' || !folder.trim()) continue;
      const topFolder = folder.replace(/\\/g, '/').replace(/^\/+/, '').split('/')[0];
      if (!topFolder || topFolder === '.' || topFolder === '..') continue;
      const dirKey = path.resolve(rootDir, topFolder);
      dirStatsCache.delete(dirKey);
      inflightDirStats.delete(dirKey);
    }
  }

  function hasSufficientDiskSpace(requiredBytes = 0) {
    try {
      const st = fs.statfsSync(UPLOADS_DIR);
      const freeBytes = Number(st.bavail) * Number(st.bsize);
      const needed = Math.max(0, Number(requiredBytes) || 0);
      return (freeBytes - needed) >= MIN_FREE_DISK_BYTES;
    } catch (_) {
      return true;
    }
  }

  function checkDiskQuotaMiddleware(req, res, next) {
    const contentLength = parseInt(req.headers['content-length'] || '0', 10) || 0;
    if (!hasSufficientDiskSpace(contentLength)) {
      return res.status(507).json({ error: 'Insufficient disk space on host storage' });
    }
    next();
  }

  function checkUploadAllowedMiddleware(req, res, next) {
    const state = stateStore.getState();
    const isSimulatedPeer = Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    if (!isHost && state.roomSettings && state.roomSettings.allowUploads === false) {
      return res.status(403).json({ error: 'File uploads are disabled by the room host' });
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
        const parsed = typeof reqBody.recipients === 'string' ? JSON.parse(reqBody.recipients) : reqBody.recipients;
        if (Array.isArray(parsed) && parsed.length > 0) {
          targetRecipients = parsed.map((id) => String(id).trim()).filter(Boolean);
          if (targetRecipients.length === 0) targetRecipients = null;
        }
      } catch (_) {}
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
      expiresAt: expiresMinutes ? Date.now() + expiresMinutes * 60 * 1000 : null,
    };
  }

  function getDownloadGrantKey(req, targetKey) {
    const devId = getClientDeviceId(req) || getNormalizedRemoteAddress(req) || 'anon';
    return `${devId}|${targetKey}`;
  }

  function hasActiveDownloadGrant(req, targetKey) {
    if (!targetKey) return false;
    const key = getDownloadGrantKey(req, targetKey);
    const grant = activeDownloadGrants.get(key);
    return Boolean(grant && grant.expiresAt > Date.now());
  }

  function consumeTargetedDownload(req, access, range = null) {
    if (!access || !access.targetInfo || !access.targetKey) return true;
    const targetInfo = access.targetInfo;
    if (!targetInfo.maxDownloads) return true;

    const grantKey = getDownloadGrantKey(req, access.targetKey);
    const grant = activeDownloadGrants.get(grantKey);

    if (range && grant && grant.expiresAt > Date.now() &&
        !grant.ranges.some(([start, end]) => range.start <= end && range.end >= start)) {
      grant.ranges.push([range.start, range.end]);
      grant.expiresAt = Date.now() + DOWNLOAD_GRANT_TTL_MS;
      return true;
    }

    if (targetInfo.downloadCount >= targetInfo.maxDownloads) {
      return false;
    }

    targetInfo.downloadCount = (targetInfo.downloadCount || 0) + 1;
    if (range) activeDownloadGrants.set(grantKey, {
      expiresAt: Date.now() + DOWNLOAD_GRANT_TTL_MS,
      ranges: [[range.start, range.end]],
    });
    stateStore.save();
    return true;
  }

  async function getDirectoryStatsAsync(dirPath, rootMtimeMs) {
    const dirKey = path.resolve(dirPath);
    const cached = dirStatsCache.get(dirKey);
    const now = Date.now();
    if (cached && cached.mtimeMs === rootMtimeMs && now - cached.cachedAt < 30000) {
      return { count: cached.count, totalBytes: cached.totalBytes };
    }

    const existing = inflightDirStats.get(dirKey);
    if (existing && existing.mtimeMs === rootMtimeMs) {
      return existing.promise;
    }

    const entry = { mtimeMs: rootMtimeMs, promise: null };
    entry.promise = (async () => {
      try {
        const entries = await collectArchiveEntriesAsync(dirPath, '');
        let totalBytes = 0;
        for (let i = 0; i < entries.length; i++) {
          totalBytes += entries[i].size;
        }
        const result = { count: entries.length, totalBytes };
        if (inflightDirStats.get(dirKey) === entry) {
          dirStatsCache.set(dirKey, {
            mtimeMs: rootMtimeMs,
            count: result.count,
            totalBytes: result.totalBytes,
            cachedAt: Date.now(),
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

  function collectPermittedArchiveEntries(dirPath, req) {
    const permitted = [];
    let excludedCount = 0;
    const ROOT = path.resolve(UPLOADS_DIR);

    function recurse(current) {
      let items = [];
      try {
        items = fs.readdirSync(current);
      } catch (_) {
        return;
      }
      for (const item of items) {
        if (item.startsWith('.') || item === 'Thumbs.db') continue;
        const full = path.join(current, item);
        let st;
        try {
          st = fs.lstatSync(full);
        } catch (_) {
          continue;
        }
        if (st.isDirectory()) {
          recurse(full);
        } else if (st.isFile()) {
          const relFromUploads = path.relative(ROOT, full).replace(/\\/g, '/');
          const access = isClientPermittedForFile(req, relFromUploads);
          if (access.permitted) {
            const relInsideArchive = path.relative(dirPath, full).replace(/\\/g, '/');
            permitted.push({
              fullPath: full,
              archiveName: relInsideArchive,
              relFromUploads,
              filename: item,
              size: st.size,
              mtimeMs: st.mtimeMs,
              access,
            });
          } else {
            excludedCount++;
          }
        }
      }
    }

    recurse(dirPath);
    return { permitted, excludedCount };
  }

  async function collectPermittedArchiveEntriesAsync(dirPath, req) {
    const permitted = [];
    let excludedCount = 0;
    const ROOT = path.resolve(UPLOADS_DIR);

    async function recurse(current) {
      let items = [];
      try {
        items = await fs.promises.readdir(current);
      } catch (_) {
        return;
      }
      for (const item of items) {
        if (item.startsWith('.') || item === 'Thumbs.db') continue;
        const full = path.join(current, item);
        let st;
        try {
          st = await fs.promises.lstat(full);
        } catch (_) {
          continue;
        }
        if (st.isDirectory()) {
          await recurse(full);
        } else if (st.isFile()) {
          const relFromUploads = path.relative(ROOT, full).replace(/\\/g, '/');
          const access = isClientPermittedForFile(req, relFromUploads);
          if (access.permitted) {
            const relInsideArchive = path.relative(dirPath, full).replace(/\\/g, '/');
            permitted.push({
              fullPath: full,
              archiveName: relInsideArchive,
              relFromUploads,
              filename: item,
              size: st.size,
              mtimeMs: st.mtimeMs,
              access,
            });
          } else {
            excludedCount++;
          }
        }
      }
    }

    await recurse(dirPath);
    return { permitted, excludedCount };
  }

  /**
   * Checks whether the requesting client is allowed to see or download this file.
   * Host is ALWAYS allowed.
   * If file is targeted, clientDeviceId must be in recipientIds list.
   * Checks download limits and expiration.
   */
  function isClientPermittedForFile(req, fileKey) {
    const isSimulatedPeer = Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
    if (isHostRequest(req) && !isSimulatedPeer) {
      return { permitted: true };
    }

    const resolvedKey = normalizeTargetedFileKey(fileKey);
    const targetInfo = (resolvedKey && stateStore.getTargetedFile)
      ? stateStore.getTargetedFile(resolvedKey)
      : null;

    if (!targetInfo) {
      // Normal untargeted file: visible to anyone authorized in room
      return { permitted: true };
    }

    const clientDevId = getClientDeviceId(req);

    // Check expiration
    if (targetInfo.expiresAt && Date.now() > targetInfo.expiresAt) {
      return { permitted: false, reason: 'File link has expired' };
    }

    // Check recipient whitelist BEFORE exposing download limit
    if (Array.isArray(targetInfo.recipientIds) && targetInfo.recipientIds.length > 0) {
      if (!clientDevId || !targetInfo.recipientIds.includes(clientDevId)) {
        return { permitted: false, reason: 'This file is targeted to specific recipients only' };
      }
    }

    // Check max download limit (allow active multi-range transfer grant)
    if (targetInfo.maxDownloads && targetInfo.downloadCount >= targetInfo.maxDownloads) {
      if (!hasActiveDownloadGrant(req, resolvedKey)) {
        return { permitted: false, reason: 'File download limit reached' };
      }
    }

    return { permitted: true, targetInfo, targetKey: resolvedKey };
  }

  // Upload endpoint (supports targeted recipient list and ephemeral limits)
  router.post('/upload', checkUploadAllowedMiddleware, checkDiskQuotaMiddleware, upload.array('files'), (req, res) => {
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: 'No files uploaded' });
    }

    if (!hasSufficientDiskSpace()) {
      const safeUploadsDir = path.resolve(UPLOADS_DIR);
      req.files.forEach((f) => {
        if (!f || !f.path) return;
        const resolvedPath = path.resolve(f.path);
        const rel = path.relative(safeUploadsDir, resolvedPath);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && resolvedPath.startsWith(safeUploadsDir + path.sep)) {
          try { if (fs.existsSync(resolvedPath)) fs.unlinkSync(resolvedPath); } catch (_) {}
        }
      });
      return res.status(507).json({ error: 'Insufficient disk space on host storage' });
    }

    const targetedMeta = parseTargetedOptions(req.body);

    const uploadedFiles = req.files.map((file) => {
      const relFromUploads = path.relative(UPLOADS_DIR, file.path).replace(/\\/g, '/');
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
      }

      return {
        name: file.filename,
        originalName: file.originalname,
        relativePath: relFromUploads,
        folder: topFolder,
        size: file.size,
        mimetype: file.mimetype,
        path: `/api/files/${relFromUploads.split('/').map(encodeURIComponent).join('/')}`,
        fullPath: file.path,
        uploadedAt: Date.now(),
        targeted: Boolean(targetedMeta && targetedMeta.recipientIds.length > 0),
      };
    });

    if (targetedMeta) {
      stateStore.save();
    }
    invalidateCache(uploadedFiles.map((f) => f.folder).filter(Boolean));

    // Broadcast WebSocket notification only to targeted recipients (or everyone if untargeted)
    broadcastFilesUploaded(uploadedFiles, req.body.sender || 'Unknown Device');

    res.json({
      success: true,
      files: uploadedFiles,
    });
  });

  // Resumable Chunked Upload for large files (sequential)
  router.post('/upload-chunk', checkUploadAllowedMiddleware, checkDiskQuotaMiddleware, chunkUpload.single('chunk'), async (req, res) => {
    const safeChunksDir = path.resolve(CHUNKS_TEMP_DIR);
    const chunkFileName = path.basename(req.file ? req.file.path : '');
    const safeChunkPath = path.resolve(safeChunksDir, chunkFileName);
    const isChunkValid = chunkFileName.length > 0 && safeChunkPath.startsWith(safeChunksDir + path.sep);

    const cleanupChunk = () => {
      if (isChunkValid && fs.existsSync(safeChunkPath)) {
        try { fs.unlinkSync(safeChunkPath); } catch (e) { }
      }
    };

    try {
      const {
        fileId,
        chunkIndex,
        totalChunks,
        filename,
        relativePath,
        sender,
        expectedSha256,
      } = req.body;

      if (!req.file || !fileId || chunkIndex === undefined || totalChunks === undefined || !filename) {
        cleanupChunk();
        return res.status(400).json({ error: 'Missing chunk upload parameters' });
      }

      const cIndex = Number(chunkIndex);
      const tChunks = Number(totalChunks);
      const safeFileId = String(fileId).replace(/[^a-zA-Z0-9_-]/g, '');

      if (safeFileId.length < 4 || safeFileId.length > 128) {
        cleanupChunk();
        return res.status(400).json({ error: 'Invalid fileId format' });
      }
      if (!Number.isInteger(tChunks) || tChunks < 1 || tChunks > MAX_TOTAL_CHUNKS) {
        cleanupChunk();
        return res.status(400).json({ error: 'Invalid totalChunks value' });
      }
      if (!Number.isInteger(cIndex) || cIndex < 0 || cIndex >= tChunks) {
        cleanupChunk();
        return res.status(400).json({ error: 'Chunk index out of bounds' });
      }

      const ROOT = path.resolve(UPLOADS_DIR);
      const rawTarget = String(relativePath || filename);
      const cleanRel = path.normalize(rawTarget).replace(/\\/g, '/').replace(/^(\.\.[\/\\])+/, '').replace(/^\/+/, '');
      const resolvedFinalPath = path.resolve(ROOT, cleanRel);
      const rel = path.relative(ROOT, resolvedFinalPath);

      if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !resolvedFinalPath.startsWith(ROOT + path.sep)) {
        cleanupChunk();
        return res.status(403).json({ error: 'Access denied: Path traversal detected' });
      }

      const targetDir = path.dirname(resolvedFinalPath);
      if (!isSafeVaultPath(ROOT, resolvedFinalPath)) {
        cleanupChunk();
        return res.status(403).json({ error: 'Access denied: symbolic links are not allowed' });
      }
      const dirRel = path.relative(ROOT, targetDir);
      if (targetDir !== ROOT && (!dirRel || dirRel.startsWith('..') || path.isAbsolute(dirRel) || !targetDir.startsWith(ROOT + path.sep))) {
        cleanupChunk();
        return res.status(403).json({ error: 'Access denied: Invalid directory' });
      }

      fs.mkdirSync(targetDir, { recursive: true });

      const baseName = path.basename(resolvedFinalPath);
      const resolvedTempPath = path.resolve(targetDir, `.${baseName}.${safeFileId}.part`);

      if (!isSafeVaultPath(ROOT, resolvedTempPath)) {
        cleanupChunk();
        return res.status(403).json({ error: 'Access denied: symbolic links are not allowed' });
      }

      if (!resolvedTempPath.startsWith(ROOT + path.sep)) {
        cleanupChunk();
        return res.status(403).json({ error: 'Access denied: Invalid temp path' });
      }

      let seqState = sequentialChunkState.get(safeFileId);
      if (cIndex === 0) {
        if (fs.existsSync(resolvedTempPath)) {
          try { fs.unlinkSync(resolvedTempPath); } catch (e) { }
        }
        seqState = {
          nextIndex: 0,
          filename: String(filename),
          partPath: resolvedTempPath,
          targetedMeta: parseTargetedOptions(req.body),
          lastActivity: Date.now(),
        };
        sequentialChunkState.set(safeFileId, seqState);
      } else {
        if (!seqState || seqState.filename !== String(filename)) {
          cleanupChunk();
          return res.status(409).json({ error: 'Upload session not initialized or filename mismatch' });
        }
        if (seqState.nextIndex !== cIndex) {
          cleanupChunk();
          return res.status(409).json({
            error: `Out-of-order chunk: expected ${seqState.nextIndex}, got ${cIndex}`,
          });
        }
        if (!seqState.targetedMeta) {
          seqState.targetedMeta = parseTargetedOptions(req.body);
        }
      }

      if (!hasSufficientDiskSpace(req.file.size || 0)) {
        cleanupChunk();
        return res.status(507).json({ error: 'Insufficient disk space on host storage' });
      }

      if (isChunkValid) {
        await new Promise((resolve, reject) => {
          const readStream = fs.createReadStream(safeChunkPath);
          const writeStream = fs.createWriteStream(resolvedTempPath, { flags: 'a' });
          readStream.on('error', reject);
          writeStream.on('error', reject);
          writeStream.on('finish', () => {
            cleanupChunk();
            resolve();
          });
          readStream.pipe(writeStream);
        });
      }

      seqState.nextIndex = cIndex + 1;
      seqState.lastActivity = Date.now();

      if (cIndex === tChunks - 1) {
        const finalMeta = seqState.targetedMeta || parseTargetedOptions(req.body);
        sequentialChunkState.delete(safeFileId);

        let finalDest = resolvedFinalPath;
        if (fs.existsSync(finalDest)) {
          const ext = path.extname(baseName);
          const base = path.basename(baseName, ext);
          finalDest = path.join(targetDir, `${base}_${Date.now()}${ext}`);
        }

        fs.renameSync(resolvedTempPath, finalDest);

        if (expectedSha256 && typeof expectedSha256 === 'string') {
          const actualSha256 = await computeFileSha256(finalDest);
          if (actualSha256.toLowerCase() !== expectedSha256.trim().toLowerCase()) {
            try { fs.unlinkSync(finalDest); } catch (_) { }
            return res.status(400).json({ error: 'Checksum mismatch: file corrupted in transit' });
          }
        }

        const stats = fs.statSync(finalDest);
        const relFromUploads = path.relative(UPLOADS_DIR, finalDest).replace(/\\/g, '/');
        const isInsideFolder = relFromUploads.includes('/');
        const topFolder = isInsideFolder ? relFromUploads.split('/')[0] : null;
        const storedName = path.basename(finalDest);

        if (finalMeta && stateStore.setTargetedFile) {
          stateStore.setTargetedFile(relFromUploads, finalMeta);
          stateStore.save();
        }

        const fileInfo = {
          name: storedName,
          originalName: filename,
          relativePath: relFromUploads,
          folder: topFolder,
          size: stats.size,
          mimetype: req.file.mimetype || 'application/octet-stream',
          path: `/api/files/${relFromUploads.split('/').map(encodeURIComponent).join('/')}`,
          fullPath: finalDest,
          uploadedAt: Date.now(),
          targeted: Boolean(finalMeta && finalMeta.recipientIds.length > 0),
        };

        invalidateCache(topFolder ? [topFolder] : []);
        broadcastFilesUploaded([fileInfo], sender || 'Unknown Device');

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
      });
    } catch (err) {
      cleanupChunk();
      console.error('Error in /api/upload-chunk:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // Parallel Chunk Upload
  const maxActiveTransfersGlobal = resolvePositiveInt(
    options.maxActiveTransfersGlobal,
    'AIRBRIDGE_MAX_ACTIVE_TRANSFERS_GLOBAL',
    DEFAULT_MAX_ACTIVE_TRANSFERS_GLOBAL
  );
  const maxActiveTransfersPerIp = resolvePositiveInt(
    options.maxActiveTransfersPerIp,
    'AIRBRIDGE_MAX_ACTIVE_TRANSFERS_PER_IP',
    DEFAULT_MAX_ACTIVE_TRANSFERS_PER_IP
  );
  const parallelTransferIdleTimeoutMs = resolvePositiveInt(
    options.parallelTransferIdleTimeoutMs,
    'AIRBRIDGE_PARALLEL_TRANSFER_IDLE_TIMEOUT_MS',
    DEFAULT_PARALLEL_TRANSFER_IDLE_TIMEOUT_MS
  );
  const newTransferRateWindowMs = resolvePositiveInt(
    options.newTransferRateWindowMs,
    'AIRBRIDGE_NEW_TRANSFER_RATE_WINDOW_MS',
    DEFAULT_NEW_TRANSFER_RATE_WINDOW_MS
  );
  const maxNewTransfersPerIp = resolvePositiveInt(
    options.maxNewTransfersPerIp,
    'AIRBRIDGE_MAX_NEW_TRANSFERS_PER_IP',
    DEFAULT_MAX_NEW_TRANSFERS_PER_IP_PER_WINDOW
  );

  const activeTransfers = new Map();
  // A lost response must not turn a retry into a new, incomplete transfer.
  const completedTransfers = new Map();
  // Per-IP sliding window timestamps for brand-new transfer creation to bound .part churn
  const newTransferTimestampsByIp = new Map();

  function getActiveTransferCountForIp(clientIp) {
    let count = 0;
    for (const t of activeTransfers.values()) {
      if (t.clientIp === clientIp) count++;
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

  setInterval(() => {
    const now = Date.now();
    for (const [id, t] of completedTransfers.entries()) {
      if (now - t.completedAt > 10 * 60 * 1000) completedTransfers.delete(id);
    }
    for (const [id, t] of activeTransfers.entries()) {
      if (now - t.lastActivity > parallelTransferIdleTimeoutMs && t.activeWrites === 0) {
        try { if (fs.existsSync(t.partPath)) fs.unlinkSync(t.partPath); } catch (e) { }
        activeTransfers.delete(id);
      }
    }
    for (const ip of Array.from(newTransferTimestampsByIp.keys())) {
      pruneNewTransferTimestamps(ip, now);
    }
  }, 30000).unref?.();

  router.post('/upload-parallel', checkUploadAllowedMiddleware, checkDiskQuotaMiddleware, chunkUpload.single('chunk'), async (req, res) => {
    const safeChunksDir = path.resolve(CHUNKS_TEMP_DIR);
    const chunkFileName = path.basename(req.file ? req.file.path : '');
    const safeChunkPath = path.resolve(safeChunksDir, chunkFileName);
    const isChunkValid = chunkFileName.length > 0 && safeChunkPath.startsWith(safeChunksDir + path.sep);

    const cleanupTempChunk = () => {
      if (isChunkValid && fs.existsSync(safeChunkPath)) {
        try { fs.unlinkSync(safeChunkPath); } catch (e) { }
      }
    };

    try {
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
      } = req.body;

      if (!req.file || !fileId || chunkIndex === undefined || totalChunks === undefined || !filename || !isChunkValid) {
        cleanupTempChunk();
        return res.status(400).json({ error: 'Missing or invalid parallel chunk upload parameters' });
      }

      const cIndex = Number(chunkIndex);
      const tChunks = Number(totalChunks);
      const cSize = chunkSize !== undefined ? Number(chunkSize) : (16 * 1024 * 1024);
      const safeFileId = String(fileId).replace(/[^a-zA-Z0-9_-]/g, '');
      const declaredSize = fileSize === undefined ? null : Number(fileSize);
      const requestedRelativePath = String(relativePath || filename);

      if (safeFileId.length < 4 || safeFileId.length > 128) {
        cleanupTempChunk();
        return res.status(400).json({ error: 'Invalid fileId format' });
      }
      if (!Number.isInteger(tChunks) || tChunks < 1 || tChunks > MAX_TOTAL_CHUNKS) {
        cleanupTempChunk();
        return res.status(400).json({ error: 'Invalid totalChunks value' });
      }
      if (!Number.isInteger(cIndex) || cIndex < 0 || cIndex >= tChunks) {
        cleanupTempChunk();
        return res.status(400).json({ error: 'Chunk index out of bounds' });
      }
      if (!Number.isInteger(cSize) || cSize < 1 || cSize > MAX_CHUNK_SIZE_BYTES) {
        cleanupTempChunk();
        return res.status(400).json({ error: 'Invalid chunkSize value' });
      }
      if (declaredSize !== null && (typeof fileSize !== 'string' || fileSize.trim() === '' || !Number.isSafeInteger(declaredSize) || declaredSize < 0)) {
        cleanupTempChunk();
        return res.status(400).json({ error: 'Invalid fileSize value' });
      }
      if (declaredSize !== null && tChunks !== Math.max(1, Math.ceil(declaredSize / cSize))) {
        cleanupTempChunk();
        return res.status(400).json({ error: 'Chunk count does not match fileSize' });
      }

      const position = cIndex * cSize;
      if (!Number.isSafeInteger(position) || position < 0 || !Number.isSafeInteger(position + req.file.size)) {
        cleanupTempChunk();
        return res.status(400).json({ error: 'Invalid chunk byte offset' });
      }
      const expectedChunkSize = declaredSize !== null ? Math.min(cSize, declaredSize - position) : cSize;
      const isLegacyFinalChunk = declaredSize === null && cIndex === tChunks - 1;
      if (req.file.size > expectedChunkSize || (!isLegacyFinalChunk && req.file.size !== expectedChunkSize)) {
        cleanupTempChunk();
        return res.status(400).json({ error: 'Chunk byte length does not match its expected file range' });
      }

      let transfer = activeTransfers.get(safeFileId);
      if (!transfer) {
        const completed = completedTransfers.get(safeFileId);
        if (completed) {
          cleanupTempChunk();
          if (completed.filename !== String(filename) || completed.totalChunks !== tChunks || completed.chunkSize !== cSize || completed.relativePath !== requestedRelativePath || completed.fileSize !== declaredSize) {
            return res.status(409).json({ error: 'Conflicting upload parameters for completed fileId' });
          }
          return res.json({ success: true, completed: true, file: completed.file });
        }

        const clientIp = getNormalizedRemoteAddress(req) || 'unknown';
        const now = Date.now();
        if (getActiveTransferCountForIp(clientIp) >= maxActiveTransfersPerIp) {
          cleanupTempChunk();
          return res.status(429).json({ error: 'Too many concurrent parallel uploads from this device. Please wait for active uploads to finish.' });
        }
        if (activeTransfers.size >= maxActiveTransfersGlobal) {
          cleanupTempChunk();
          return res.status(503).json({ error: 'Server is at maximum concurrent parallel upload capacity. Please retry shortly.' });
        }
        if (pruneNewTransferTimestamps(clientIp, now).length >= maxNewTransfersPerIp) {
          cleanupTempChunk();
          return res.status(429).json({ error: 'Too many new parallel uploads started recently. Please wait a moment and retry.' });
        }

        if (!hasSufficientDiskSpace(declaredSize ?? (tChunks * cSize))) {
          cleanupTempChunk();
          return res.status(507).json({ error: 'Insufficient disk space on host storage' });
        }

        const ROOT = path.resolve(UPLOADS_DIR);
        const rawTarget = String(relativePath || filename);
        const cleanRel = path.normalize(rawTarget).replace(/\\/g, '/').replace(/^(\.\.[\/\\])+/, '').replace(/^\/+/, '');
        const resolvedFinalPath = path.resolve(ROOT, cleanRel);
        const rel = path.relative(ROOT, resolvedFinalPath);

        if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !resolvedFinalPath.startsWith(ROOT + path.sep)) {
          cleanupTempChunk();
          return res.status(403).json({ error: 'Access denied: Path traversal detected' });
        }

        const targetDir = path.dirname(resolvedFinalPath);
        if (!isSafeVaultPath(ROOT, resolvedFinalPath)) {
          cleanupTempChunk();
          return res.status(403).json({ error: 'Access denied: symbolic links are not allowed' });
        }
        const dirRel = path.relative(ROOT, targetDir);
        if (targetDir !== ROOT && (!dirRel || dirRel.startsWith('..') || path.isAbsolute(dirRel) || !targetDir.startsWith(ROOT + path.sep))) {
          cleanupTempChunk();
          return res.status(403).json({ error: 'Access denied: Invalid directory' });
        }

        fs.mkdirSync(targetDir, { recursive: true });

        const baseName = path.basename(resolvedFinalPath);
        const partPath = path.resolve(targetDir, `.${baseName}.${safeFileId}.part`);
        if (!isSafeVaultPath(ROOT, partPath)) {
          cleanupTempChunk();
          return res.status(403).json({ error: 'Access denied: symbolic links are not allowed' });
        }
        const partRel = path.relative(ROOT, partPath);
        if (!partRel || partRel.startsWith('..') || path.isAbsolute(partRel) || !partPath.startsWith(ROOT + path.sep)) {
          cleanupTempChunk();
          return res.status(403).json({ error: 'Access denied: Invalid temp path' });
        }

        const initFd = fs.openSync(partPath, fs.constants.O_RDWR | fs.constants.O_CREAT);
        try {
          // Immediately release descriptor so idle transfers hold zero OS file descriptors.
        } finally {
          fs.closeSync(initFd);
        }

        transfer = {
          clientIp,
          targetDir,
          baseName,
          partPath,
          resolvedFinalPath,
          received: new Set(),
          totalChunks: tChunks,
          chunkSize: cSize,
          filename: String(filename),
          relativePath: cleanRel,
          requestedRelativePath,
          sender: sender || 'Unknown Device',
          fileSize: declaredSize,
          expectedSize: declaredSize,
          expectedSha256: expectedSha256 ? String(expectedSha256).trim() : null,
          targetedMeta: parseTargetedOptions(req.body),
          activeWrites: 0,
          finalizing: false,
          lastActivity: now,
        };
        activeTransfers.set(safeFileId, transfer);
        recordNewTransferCreation(clientIp, now);
      } else {
        if (transfer.filename !== String(filename) || transfer.totalChunks !== tChunks || transfer.chunkSize !== cSize || transfer.requestedRelativePath !== requestedRelativePath || transfer.fileSize !== declaredSize) {
          cleanupTempChunk();
          return res.status(409).json({ error: 'Conflicting upload parameters for active fileId' });
        }
        if (transfer.finalizing) {
          cleanupTempChunk();
          return res.status(409).json({ error: 'Transfer already finalizing' });
        }
        if (!transfer.targetedMeta) {
          transfer.targetedMeta = parseTargetedOptions(req.body);
        }
      }

      if (!hasSufficientDiskSpace(req.file.size || 0)) {
        cleanupTempChunk();
        return res.status(507).json({ error: 'Insufficient disk space on host storage' });
      }

      let fileHandle = null;
      transfer.activeWrites++;
      try {
        fileHandle = await fs.promises.open(transfer.partPath, 'r+');
        await pipeline(
          fs.createReadStream(safeChunkPath, { highWaterMark: 1024 * 1024 }),
          fileHandle.createWriteStream({
            start: position,
            autoClose: true,
            highWaterMark: 1024 * 1024,
          })
        );
      } finally {
        if (fileHandle) {
          try { await fileHandle.close(); } catch (_) {}
        }
        transfer.activeWrites--;
        cleanupTempChunk();
      }

      transfer.received.add(cIndex);
      if (isLegacyFinalChunk) transfer.expectedSize = position + req.file.size;
      transfer.lastActivity = Date.now();

      if (transfer.received.size >= tChunks && transfer.activeWrites === 0 && !transfer.finalizing) {
        transfer.finalizing = true;
        const actualSize = fs.statSync(transfer.partPath).size;
        if (actualSize !== transfer.expectedSize) {
          activeTransfers.delete(safeFileId);
          fs.unlinkSync(transfer.partPath);
          return res.status(400).json({ error: 'Uploaded file size does not match the expected complete file' });
        }

        let finalDest = transfer.resolvedFinalPath;
        const isInsideFolder = transfer.relativePath.includes('/');
        if (fs.existsSync(finalDest)) {
          if (!isInsideFolder) {
            const ext = path.extname(transfer.baseName);
            const base = path.basename(transfer.baseName, ext);
            finalDest = path.join(transfer.targetDir, `${base}_${Date.now()}${ext}`);
          } else {
            try { fs.unlinkSync(finalDest); } catch (e) { }
          }
        }

        fs.renameSync(transfer.partPath, finalDest);

        if (transfer.expectedSha256) {
          const actualSha256 = await computeFileSha256(finalDest);
          if (actualSha256.toLowerCase() !== transfer.expectedSha256.toLowerCase()) {
            try { fs.unlinkSync(finalDest); } catch (_) { }
            activeTransfers.delete(safeFileId);
            return res.status(400).json({ error: 'Checksum mismatch: file corrupted in transit' });
          }
        }

        const stats = fs.statSync(finalDest);
        const relFromUploads = path.relative(UPLOADS_DIR, finalDest).replace(/\\/g, '/');
        const topFolder = isInsideFolder ? relFromUploads.split('/')[0] : null;
        const storedName = path.basename(finalDest);

        if (transfer.targetedMeta && stateStore.setTargetedFile) {
          stateStore.setTargetedFile(relFromUploads, transfer.targetedMeta);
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
          fullPath: finalDest,
          uploadedAt: Date.now(),
          targeted: Boolean(transfer.targetedMeta && transfer.targetedMeta.recipientIds.length > 0),
        };

        invalidateCache(topFolder ? [topFolder] : []);
        broadcastFilesUploaded([fileInfo], transfer.sender);

        completedTransfers.set(safeFileId, {
          filename: transfer.filename, totalChunks: transfer.totalChunks, chunkSize: transfer.chunkSize,
          relativePath: transfer.requestedRelativePath, fileSize: transfer.fileSize, file: fileInfo, completedAt: Date.now(),
        });
        activeTransfers.delete(safeFileId);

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
      cleanupTempChunk();
      const failedId = String(req.body?.fileId || '').replace(/[^a-zA-Z0-9_-]/g, '');
      const failedTransfer = activeTransfers.get(failedId);
      if (failedTransfer?.finalizing) {
        activeTransfers.delete(failedId);
        try { fs.unlinkSync(failedTransfer.partPath); } catch (_) {}
      }
      console.error('Error in /api/upload-parallel:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // Instant Camera Snap
  router.post('/upload-snap', checkUploadAllowedMiddleware, checkDiskQuotaMiddleware, upload.single('file'), (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No image uploaded' });
      }

      if (!hasSufficientDiskSpace()) {
        const safeUploadsDir = path.resolve(UPLOADS_DIR);
        const snapFileName = path.basename(req.file ? (req.file.path || req.file.filename || '') : '');
        const safeSnapPath = path.resolve(safeUploadsDir, snapFileName);
        const isSnapValid = snapFileName.length > 0 && safeSnapPath.startsWith(safeUploadsDir + path.sep);
        if (isSnapValid && fs.existsSync(safeSnapPath)) {
          try { fs.unlinkSync(safeSnapPath); } catch (_) {}
        }
        return res.status(507).json({ error: 'Insufficient disk space on host storage' });
      }

      const relFromUploads = path.relative(UPLOADS_DIR, req.file.path).replace(/\\/g, '/');
      const targetedMeta = parseTargetedOptions(req.body);
      if (targetedMeta && stateStore.setTargetedFile) {
        stateStore.setTargetedFile(relFromUploads, targetedMeta);
        stateStore.save();
      }

      const fileInfo = {
        name: req.file.filename,
        originalName: req.file.originalname,
        relativePath: relFromUploads,
        size: req.file.size,
        mimetype: req.file.mimetype || 'image/jpeg',
        path: `/api/files/${relFromUploads.split('/').map(encodeURIComponent).join('/')}`,
        fullPath: req.file.path,
        uploadedAt: Date.now(),
        isSnap: true,
        note: req.body.note || '',
        targeted: Boolean(targetedMeta && targetedMeta.recipientIds.length > 0),
      };

      if (isMac) {
        execFile('afplay', ['/System/Library/Components/CoreAudio.component/Contents/SharedSupport/SystemSounds/system/payment_success.caf'], (err) => {
          if (err) execFile('afplay', ['/System/Library/Sounds/Ping.aiff'], () => { });
        });
      }

      const snapRelFromUploads = req.file.path ? path.relative(UPLOADS_DIR, req.file.path).replace(/\\/g, '/') : '';
      const snapTopFolder = getTopFolderFromRelativePath(snapRelFromUploads, false);
      invalidateCache(snapTopFolder ? [snapTopFolder] : []);
      broadcastFilesUploaded([fileInfo], req.body.sender || 'Mobile Camera');

      res.json({ success: true, file: fileInfo });
    } catch (err) {
      console.error('[Snap Upload Error]', err);
      res.status(500).json({ error: err.message });
    }
  });

  async function scanFilesList(req, isHost, hasTargeted) {
    const items = await fs.promises.readdir(UPLOADS_DIR);
    const files = [];

    await Promise.all(
      items.map(async (item) => {
        if (item.startsWith('.')) return;
        const fullPath = path.join(UPLOADS_DIR, item);
        try {
          const stats = await fs.promises.lstat(fullPath);
          if (stats.isDirectory()) {
            const { permitted, excludedCount } = (isHost || !hasTargeted)
              ? { permitted: [], excludedCount: 0 }
              : collectPermittedArchiveEntries(fullPath, req);

            if (!isHost && excludedCount > 0 && permitted.length === 0) {
              return;
            }

            const dirStats = await getDirectoryStatsAsync(fullPath, stats.mtimeMs);
            files.push({
              name: item,
              isDirectory: true,
              fileCount: !isHost && excludedCount > 0 ? permitted.length : dirStats.count,
              size: dirStats.totalBytes,
              modifiedAt: stats.mtimeMs,
              path: `/api/download-folder/${encodeURIComponent(item)}`,
            });
          } else if (stats.isFile()) {
            if (!isHost && hasTargeted) {
              const access = isClientPermittedForFile(req, item);
              if (!access.permitted) {
                return;
              }
            }
            files.push({
              name: item,
              isDirectory: false,
              size: stats.size,
              modifiedAt: stats.mtimeMs,
              path: `/api/files/${encodeURIComponent(item)}`,
            });
          }
        } catch (e) {}
      })
    );

    files.sort((a, b) => b.modifiedAt - a.modifiedAt);
    return files;
  }

  // List files (filters targeted files and private folders for unauthorized peers without blocking event loop)
  router.get('/files', async (req, res) => {
    const isHost = isHostRequest(req) && !Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
    const hasTargeted = Boolean(stateStore.targetedFiles && stateStore.targetedFiles.size > 0);
    const canUseSharedList = isHost || !hasTargeted;
    const now = Date.now();

    if (canUseSharedList && cachedFilesList && (now - lastFilesListTime < 5000)) {
      return res.json({ files: cachedFilesList });
    }

    try {
      if (canUseSharedList) {
        let scanPromise = inflightFilesListPromise;
        if (!scanPromise || inflightFilesListGeneration !== cacheGeneration) {
          const scanGen = cacheGeneration;
          let createdPromise;
          createdPromise = (async () => {
            try {
              const files = await scanFilesList(req, true, false);
              if (scanGen === cacheGeneration) {
                cachedFilesList = files;
                lastFilesListTime = Date.now();
              }
              return files;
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

        const files = await scanPromise;
        return res.json({ files });
      }

      const files = await scanFilesList(req, isHost, hasTargeted);
      return res.json({ files });
    } catch (err) {
      res.status(500).json({ error: 'Failed to read directory' });
    }
  });

  async function handleServeFile(req, res, { inlineSafe = false } = {}) {
    try {
      const reqPath = decodeURIComponent(req.params[0] || '');
      const ROOT = path.resolve(UPLOADS_DIR);
      const cleanPath = path.normalize(reqPath).replace(/\\/g, '/').replace(/^(\.\.[\/\\])+/, '').replace(/^\/+/, '');
      const filePath = path.resolve(ROOT, cleanPath);
      const rel = path.relative(ROOT, filePath);

      if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !filePath.startsWith(ROOT + path.sep)) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      if (!isSafeVaultPath(ROOT, filePath)) return res.status(403).json({ error: 'Forbidden' });

      let stat;
      try {
        stat = await fs.promises.stat(filePath);
      } catch (err) {
        if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
          return res.status(404).json({ error: 'File not found' });
        }
        throw err;
      }

      const filename = path.basename(filePath);
      const relFromUploads = rel.replace(/\\/g, '/');
      const access = isClientPermittedForFile(req, relFromUploads);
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
        const match = rangeHeader.match(/bytes=(\d+)-(\d*)/);
        if (!match) {
          res.setHeader('Content-Range', `bytes */${fileSize}`);
          return res.status(416).json({ error: 'Invalid Range header' });
        }
        rangeStart = parseInt(match[1], 10);
        rangeEnd = match[2] ? parseInt(match[2], 10) : fileSize - 1;
        if (rangeStart >= fileSize || rangeEnd >= fileSize || rangeStart > rangeEnd) {
          res.setHeader('Content-Range', `bytes */${fileSize}`);
          return res.status(416).json({ error: 'Range Not Satisfiable' });
        }
      }

      // Consume 1 logical download credit (grouped by active lease for parallel ranges; HEAD probes don't burn quota)
      if (req.method !== 'HEAD' && !consumeTargetedDownload(req, access, rangeHeader ? { start: rangeStart, end: rangeEnd } : null)) {
        return res.status(403).json({ error: 'File download limit reached' });
      }

      res.socket?.setNoDelay?.(true);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=86400, no-transform');

      if (inlineSafe) {
        const ext = path.extname(filename).toLowerCase();
        const allowExtensionPreview = ext === '.pdf' && isLoopbackAddress(getNormalizedRemoteAddress(req));
        const frameAncestors = allowExtensionPreview ? ` frame-ancestors 'self' ${AIRBRIDGE_EXTENSION_ORIGIN};` : '';
        res.setHeader(
          'Content-Security-Policy',
          "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline';" + frameAncestors
        );
        if (UNSAFE_INLINE_EXTS.has(ext)) {
          res.setHeader('Content-Type', 'application/octet-stream');
          res.setHeader(
            'Content-Disposition',
            `attachment; filename="${encodeURIComponent(filename)}"; filename*=UTF-8''${encodeURIComponent(filename)}`
          );
        }
        return res.sendFile(filePath);
      }

      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${encodeURIComponent(filename)}"; filename*=UTF-8''${encodeURIComponent(filename)}`
      );

      if (req.method === 'HEAD') {
        if (rangeHeader) {
          res.status(206);
          res.setHeader('Content-Range', `bytes ${rangeStart}-${rangeEnd}/${fileSize}`);
          res.setHeader('Content-Length', rangeEnd - rangeStart + 1);
        } else {
          res.setHeader('Content-Length', fileSize);
        }
        return res.end();
      }

      const targetBytes = rangeHeader ? (rangeEnd - rangeStart + 1) : fileSize;
      const remoteIp = getNormalizedRemoteAddress(req);
      const isRemoteClient = Boolean(remoteIp && !isLoopbackAddress(remoteIp)) || Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
      const wantsRangeCompress = Boolean((req.query && req.query.compress === '1') || (req.headers && req.headers['x-airbridge-compress'] === '1'));
      const acceptEnc = String((req.headers && req.headers['accept-encoding']) || '').toLowerCase();
      const shouldCompress =
        targetBytes >= 64 * 1024 &&
        isCompressiblePath(filename) &&
        (rangeHeader ? wantsRangeCompress : isRemoteClient);

      let compressEncoding = null;
      if (shouldCompress) {
        if (typeof zlib.createZstdCompress === 'function' && acceptEnc.includes('zstd')) {
          compressEncoding = 'zstd';
        } else if (acceptEnc.includes('gzip')) {
          compressEncoding = 'gzip';
        }
      }

      let stream;
      if (rangeHeader) {
        const streamHwm = Math.max(256 * 1024, Math.min(8 * 1024 * 1024, targetBytes));
        res.status(206);
        res.setHeader('Content-Range', `bytes ${rangeStart}-${rangeEnd}/${fileSize}`);
        if (compressEncoding) {
          res.setHeader('Content-Encoding', compressEncoding);
          res.setHeader('Vary', 'Accept-Encoding');
        } else {
          res.setHeader('Content-Length', targetBytes);
        }
        stream = fs.createReadStream(filePath, { start: rangeStart, end: rangeEnd, highWaterMark: streamHwm });
      } else {
        const streamHwm = Math.max(256 * 1024, Math.min(8 * 1024 * 1024, fileSize || 65536));
        if (compressEncoding) {
          res.setHeader('Content-Encoding', compressEncoding);
          res.setHeader('Vary', 'Accept-Encoding');
        } else {
          res.setHeader('Content-Length', fileSize);
        }
        stream = fs.createReadStream(filePath, { highWaterMark: streamHwm });
      }

      let compressor = null;
      if (compressEncoding === 'zstd') {
        compressor = zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } });
      } else if (compressEncoding === 'gzip') {
        compressor = zlib.createGzip({ level: 3, chunkSize: 512 * 1024 });
      }

      const destroyPipeline = () => {
        if (stream && !stream.destroyed) stream.destroy();
        if (compressor && !compressor.destroyed) compressor.destroy();
      };
      res.on('close', destroyPipeline);
      stream.on('error', (err) => {
        console.error('[File Stream Error]:', err);
        destroyPipeline();
        if (!res.headersSent) {
          res.status(500).json({ error: 'Failed to stream file' });
        } else {
          res.destroy(err);
        }
      });
      if (compressor) {
        compressor.on('error', (err) => {
          console.error('[File Compress Error]:', err);
          destroyPipeline();
          if (!res.headersSent) {
            res.status(500).json({ error: 'Failed to compress file' });
          } else {
            res.destroy(err);
          }
        });
        stream.pipe(compressor).pipe(res);
      } else {
        stream.pipe(res);
      }
    } catch (err) {
      console.error('[File Serve Error]:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to serve file' });
      }
    }
  }

  // Download single file with Range support & targeted check
  router.get(/^\/files\/(.*)/, (req, res) => handleServeFile(req, res));

  // Ranged File Download (shares identical permission, lease & download counting)
  router.get(/^\/files-ranged\/(.*)/, (req, res) => handleServeFile(req, res));

  // Raw file preview (sandboxed CSP + attachment fallback for scripting types)
  router.get(/^\/files-raw\/(.*)/, (req, res) => handleServeFile(req, res, { inlineSafe: true }));

  async function streamZipFiltered(req, res, dirPath, downloadFilename, nativeZipArgs, nativeCwd, enforceNonEmpty = false) {
    const isHost = isHostRequest(req) && !Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
    const hasTargeted = Boolean(stateStore.targetedFiles && stateStore.targetedFiles.size > 0);
    let { permitted, excludedCount } = (isHost || !hasTargeted)
      ? { permitted: null, excludedCount: 0 }
      : collectPermittedArchiveEntries(dirPath, req);

    if (permitted !== null && req.method !== 'HEAD') {
      permitted = permitted.filter((entry) => {
        const allowed = consumeTargetedDownload(req, entry.access);
        if (!allowed) excludedCount++;
        return allowed;
      });
    }

    if (enforceNonEmpty && !isHost && excludedCount > 0 && permitted.length === 0) {
      return res.status(403).json({ error: 'All files in this folder are targeted to specific recipients or expired' });
    }

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${encodeURIComponent(downloadFilename)}.zip"; filename*=UTF-8''${encodeURIComponent(downloadFilename)}.zip`
    );
    res.setHeader('Cache-Control', 'private, max-age=86400, no-transform');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    // Fast path: stream selective lossless DEFLATE on remote LAN/Mobile (shrinking data 2x-4x)
    // or zero-overhead STORED ZIP with exact Content-Length on same-host loopback.
    if (HAS_NATIVE_CRC32) {
      try {
        let zipEntries;
        if (permitted !== null) {
          zipEntries = [];
          for (const entry of permitted) {
            zipEntries.push({
              fullPath: entry.fullPath,
              archiveName: enforceNonEmpty ? `${downloadFilename}/${entry.archiveName}` : entry.archiveName,
              size: entry.size,
              mtimeMs: entry.mtimeMs,
            });
          }
        } else {
          zipEntries = await collectArchiveEntriesAsync(dirPath, enforceNonEmpty ? downloadFilename : '');
        }

        const remoteIp = getNormalizedRemoteAddress(req);
        const isRemoteClient = Boolean(remoteIp && !isLoopbackAddress(remoteIp)) || Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
        const compressParam = req.query && req.query.compress;
        const useCompression = compressParam === '1' || (compressParam !== '0' && isRemoteClient);

        if (useCompression) {
          await streamCompressedZipResponse(zipEntries, req, res);
        } else {
          await streamStoredZipResponse(zipEntries, req, res);
        }
      } catch (err) {
        if (!res.headersSent) {
          res.status(500).json({ error: err?.message || 'Failed to stream archive' });
        } else if (!res.destroyed) {
          res.destroy();
        }
      }
      return;
    }

    const archive = new ZipArchive({ store: true, highWaterMark: 4 * 1024 * 1024 });
    archive.on('error', (err) => {
      if (!res.headersSent) res.status(500).send({ error: err.message });
    });
    archive.pipe(res);

    if (permitted !== null) {
      for (const entry of permitted) {
        const entryName = enforceNonEmpty ? `${downloadFilename}/${entry.archiveName}` : entry.archiveName;
        archive.file(entry.fullPath, { name: entryName });
      }
    } else {
      const entries = await collectArchiveEntriesAsync(dirPath, enforceNonEmpty ? downloadFilename : '');
      for (const entry of entries) archive.file(entry.fullPath, { name: entry.archiveName });
    }

    archive.finalize();
  }

  // Download folder as ZIP (filters targeted files per recipient)
  router.get(/^\/download-folder\/(.*)/, (req, res) => {
    const folderRelPath = decodeURIComponent(req.params[0] || '');
    const ROOT = path.resolve(UPLOADS_DIR);
    const cleanRel = path.normalize(folderRelPath).replace(/\\/g, '/').replace(/^(\.\.[\/\\])+/, '').replace(/^\/+/, '');
    const folderPath = path.resolve(ROOT, cleanRel);
    const rel = path.relative(ROOT, folderPath);

    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !folderPath.startsWith(ROOT + path.sep)) {
      return res.status(403).json({ error: 'Access denied: Invalid folder path' });
    }
    if (!isSafeVaultPath(ROOT, folderPath)) return res.status(403).json({ error: 'Forbidden' });

    if (!fs.existsSync(folderPath)) {
      return res.status(404).json({ error: 'Folder not found' });
    }

    const stat = fs.statSync(folderPath);
    if (!stat.isDirectory()) {
      return res.status(400).json({ error: 'Not a directory' });
    }

    const folderName = path.basename(folderPath);
    return streamZipFiltered(
      req,
      res,
      folderPath,
      folderName,
      ['-0', '-q', '-r', '-', '--', folderName],
      path.dirname(folderPath),
      true
    );
  });

  // Download all files as ZIP (filters targeted files per recipient)
  router.get('/download-zip', (req, res) => {
    return streamZipFiltered(
      req,
      res,
      UPLOADS_DIR,
      'AirBridge_Files',
      ['-0', '-q', '-r', '-', '.', '-x', '.*', '*/.*', '.chunks_temp/*'],
      UPLOADS_DIR,
      false
    );
  });

  // Delete files/folders
  function resolveVaultDeleteTarget(targetName) {
    const ROOT = path.resolve(UPLOADS_DIR);
    const cleanTarget = path.normalize(targetName).replace(/\\/g, '/').replace(/^(\.\.[\/\\])+/, '').replace(/^\/+/, '');
    const targetPath = path.resolve(ROOT, cleanTarget);
    const rel = path.relative(ROOT, targetPath);
    const relFromUploads = rel.replace(/\\/g, '/');
    return { ROOT, cleanTarget, targetPath, rel, relFromUploads };
  }

  async function deleteFileOrDirectory(targetName) {
    if (!targetName || typeof targetName !== 'string') {
      throw new Error('Invalid filename');
    }

    const { ROOT, targetPath, rel } = resolveVaultDeleteTarget(targetName);

    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || targetPath === ROOT || !targetPath.startsWith(ROOT + path.sep)) {
      throw new Error('Access denied: cannot delete outside root uploads folder');
    }
    if (!(await isSafeVaultPathAsync(ROOT, targetPath))) {
      throw new Error('Access denied: symbolic links are not allowed');
    }

    let st;
    try {
      st = await fs.promises.lstat(targetPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { deleted: false, topFolder: null };
      }
      throw err;
    }

    const isDirectory = st.isDirectory();
    const topFolder = getTopFolderFromRelativePath(rel, isDirectory);
    await fs.promises.rm(targetPath, { recursive: true, force: true });
    return { deleted: true, topFolder };
  }

  const handleDeleteFileRequest = async (req, res) => {
    let filename = '';
    if (req.body && req.body.filename) {
      filename = req.body.filename;
    } else if (req.params && req.params.filename) {
      const raw = req.params.filename;
      filename = Array.isArray(raw) ? raw.join('/') : raw;
    } else if (req.params && req.params[0]) {
      filename = decodeURIComponent(req.params[0]);
    }

    if (!filename || typeof filename !== 'string') {
      return res.status(400).json({ error: 'Filename is required' });
    }

    const { ROOT, targetPath, rel, relFromUploads } = resolveVaultDeleteTarget(filename);

    const canDeleteTarget = async () => {
      const isSimulatedPeer = Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
      if (isHostRequest(req) && !isSimulatedPeer) return true;
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || targetPath === ROOT || !targetPath.startsWith(ROOT + path.sep)) {
        return true; // Let deleteFileOrDirectory reject traversal normally
      }
      if (!(await isSafeVaultPathAsync(ROOT, targetPath))) return false;
      let st = null;
      try {
        st = await fs.promises.lstat(targetPath);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') return false;
      }
      if (st && st.isSymbolicLink()) return false;
      if (st && st.isDirectory()) {
        return (await collectPermittedArchiveEntriesAsync(targetPath, req)).excludedCount === 0;
      }
      return isClientPermittedForFile(req, relFromUploads).permitted;
    };

    if (!(await canDeleteTarget())) {
      return res.status(403).json({ error: 'Forbidden: cannot delete another recipient\'s targeted file' });
    }

    try {
      const { deleted, topFolder } = await deleteFileOrDirectory(filename);
      if (deleted) {
        invalidateCache(topFolder ? [topFolder] : []);
        if (stateStore.removeTargetedFile) {
          stateStore.removeTargetedFile(relFromUploads);
          stateStore.save();
        }
        broadcast({ type: 'file_deleted', filename });
        return res.json({ success: true, filename });
      }
      return res.status(404).json({ error: 'File or directory not found' });
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Failed to delete file or folder' });
    }
  };

  // Bulk / Batch Delete Endpoint
  const handleBulkDeleteFilesRequest = async (req, res) => {
    const rawFiles = req.body && req.body.filenames;
    if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
      return res.status(400).json({ error: 'Array of filenames is required' });
    }

    const deleted = [];
    const errors = [];
    const affectedFolders = new Set();

    for (const name of rawFiles) {
      if (typeof name !== 'string' || !name.trim()) continue;
      const safeName = name.trim();
      const { ROOT, targetPath, rel, relFromUploads } = resolveVaultDeleteTarget(safeName);
      const isSimulatedPeer = Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
      if (!isHostRequest(req) || isSimulatedPeer) {
        if (!(await isSafeVaultPathAsync(ROOT, targetPath))) {
          errors.push({ filename: safeName, error: 'Forbidden' });
          continue;
        }
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && targetPath !== ROOT && targetPath.startsWith(ROOT + path.sep)) {
          let st = null;
          try {
            st = await fs.promises.lstat(targetPath);
          } catch (err) {
            if (err && err.code !== 'ENOENT') {
              errors.push({ filename: safeName, error: 'Forbidden' });
              continue;
            }
          }
          if (st) {
            if (st.isSymbolicLink()) {
              errors.push({ filename: safeName, error: 'Forbidden' });
              continue;
            }
            const allowed = st.isDirectory()
              ? (await collectPermittedArchiveEntriesAsync(targetPath, req)).excludedCount === 0
              : isClientPermittedForFile(req, relFromUploads).permitted;
            if (!allowed) {
              errors.push({ filename: safeName, error: 'Forbidden' });
              continue;
            }
          }
        }
      }
      try {
        const { deleted: ok, topFolder } = await deleteFileOrDirectory(safeName);
        if (ok) {
          deleted.push(safeName);
          if (topFolder) {
            affectedFolders.add(topFolder);
          }
          if (stateStore.removeTargetedFile) {
            stateStore.removeTargetedFile(relFromUploads);
          }
        } else {
          errors.push({ filename: name, error: 'Not found' });
        }
      } catch (err) {
        errors.push({ filename: name, error: err.message });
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
  router.delete('/files/{*filename}', handleDeleteFileRequest);
  router.post('/files/delete', handleDeleteFileRequest);

  // System File Manager Reveal
  function openPathInSystemFileManager(targetPath, isDirectory, res) {
    if (isWindows) {
      const explorerArgs = isDirectory ? [targetPath] : [`/select,${targetPath}`];
      execFile('explorer.exe', explorerArgs, (err) => {
        if (err && err.code !== 1) {
          return res.status(500).json({ error: 'Failed to reveal in File Explorer' });
        }
        res.json({ success: true, opened: path.basename(targetPath), platform: 'windows' });
      });
    } else if (isMac) {
      const openArgs = isDirectory ? [targetPath] : ['-R', targetPath];
      execFile('open', openArgs, (err) => {
        if (err) {
          return res.status(500).json({ error: 'Failed to reveal in Finder' });
        }
        res.json({ success: true, opened: path.basename(targetPath), platform: 'macos' });
      });
    } else {
      const dirToOpen = isDirectory ? targetPath : path.dirname(targetPath);
      execFile('xdg-open', [dirToOpen], (err) => {
        if (err) {
          return res.status(500).json({ error: 'Failed to reveal file' });
        }
        res.json({ success: true, opened: path.basename(targetPath), platform: 'linux' });
      });
    }
  }

  const handleRevealInFileManager = (req, res) => {
    if (!isHostRequest(req, true)) {
      return res.status(403).json({ error: 'Only the host machine can reveal files in local file manager' });
    }

    const ROOT = path.resolve(UPLOADS_DIR);
    const rawFilename = (req.body && typeof req.body.filename === 'string') ? req.body.filename.trim() : '';

    if (!rawFilename) {
      return openPathInSystemFileManager(ROOT, true, res);
    }

    if (rawFilename.includes('..') || path.isAbsolute(rawFilename)) {
      return res.status(403).json({ error: 'Access denied: Invalid path' });
    }

    const cleanFilename = path.normalize(rawFilename).replace(/\\/g, '/').replace(/^\/+/, '');
    const targetPath = path.resolve(ROOT, cleanFilename);
    const rel = path.relative(ROOT, targetPath);

    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !targetPath.startsWith(ROOT + path.sep)) {
      return res.status(403).json({ error: 'Access denied: Invalid path' });
    }
    if (!isSafeVaultPath(ROOT, targetPath)) return res.status(403).json({ error: 'Forbidden' });

    if (!fs.existsSync(targetPath)) {
      return res.status(404).json({ error: 'Target path does not exist' });
    }

    const isDirectory = fs.statSync(targetPath).isDirectory();
    return openPathInSystemFileManager(targetPath, isDirectory, res);
  };

  router.post('/open-in-finder', handleRevealInFileManager);
  router.post('/reveal-file', handleRevealInFileManager);

  // Open URL on host browser (host-only)
  router.post('/open-url', (req, res) => {
    if (!isHostRequest(req)) {
      return res.status(403).json({ error: 'Only the host machine can open URLs in the host browser' });
    }

    const { url } = req.body || {};
    if (!url || typeof url !== 'string') return res.status(400).json({ error: 'No URL provided' });

    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      return res.status(400).json({ error: 'Invalid URL format' });
    }

    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return res.status(400).json({ error: 'Only HTTP and HTTPS URLs are permitted' });
    }

    if (isWindows) {
      execFile('rundll32.exe', ['url.dll,FileProtocolHandler', parsedUrl.href], (err) => {
        if (err) return res.status(500).json({ error: 'Failed to open URL' });
        res.json({ success: true, opened: parsedUrl.href, platform: 'windows' });
      });
    } else if (isMac) {
      execFile('open', ['--', parsedUrl.href], (err) => {
        if (err) return res.status(500).json({ error: 'Failed to open URL' });
        res.json({ success: true, opened: parsedUrl.href, platform: 'macos' });
      });
    } else {
      execFile('xdg-open', [parsedUrl.href], (err) => {
        if (err) return res.status(500).json({ error: 'Failed to open URL' });
        res.json({ success: true, opened: parsedUrl.href, platform: 'linux' });
      });
    }
  });

  return router;
}

module.exports = { createFilesRouter };
