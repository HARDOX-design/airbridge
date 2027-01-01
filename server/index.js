const os = require('os');
if (!process.env.UV_THREADPOOL_SIZE) {
  process.env.UV_THREADPOOL_SIZE = String(
    Math.min(16, Math.max(8, os.cpus().length)),
  );
}
const express = require('express');
const http = require('http');
const { WebSocketServer, WebSocket } = require('ws');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Transform } = require('stream');
const { execFile } = require('child_process');
const multer = require('multer');
let compression = null;
try {
  compression = require('compression');
} catch {}
const qrcodeTerminal = require('qrcode-terminal');

const { StateStore } = require('./lib/stateStore');
const {
  evaluateNetworkInterfaces,
  resolveStartupNetworkConfig,
} = require('./lib/networkSettings');
const { createStorageManager } = require('./lib/storageManager');
const {
  createUploadPreflightManager,
  verifyUploadPreflightRequest,
} = require('./lib/uploadPreflight');
const {
  normalizeCollisionPolicy,
  createDirectoryNameAllocator,
  findAvailableSuffixedNameAsync,
} = require('./lib/collisionPolicy');
const { CHUNKS_TEMP_DIR, startChunkReaper } = require('./lib/chunkReaper');
const {
  resolveUploadTarget,
  isSafeVaultPathAsync,
  resolveVaultRealRootAsync,
  canonicalizeVaultPathAsync,
  getCachedUploadPaths,
  hasHiddenPathSegment,
} = require('./lib/uploadPaths');
const { createOsClipboardPoller } = require('./lib/osClipboardPoller');
const {
  getOsMediaController,
  createOsMediaPoller,
  isValidArtworkHash,
  MAX_ARTWORK_BYTES,
} = require('./lib/osMedia');
const { getOsInputController } = require('./lib/osInput');
const {
  probeOsClipboardCapabilities,
  formatHostClipboardStatus,
  readOsClipboard,
  writeOsClipboard,
  getOsClipboardImageSignature,
  readOsClipboardImage,
  writeOsClipboardImage,
  createOsClipboardWatcher,
} = require('./lib/osClipboard');
const { createClipboardImageStore } = require('./lib/clipboardImages');
const {
  generateClipboardItemId,
  deleteClipboardItem,
  clearClipboardHistory,
} = require('./lib/clipboardMutations');
const { createMdnsResponder } = require('./lib/mdnsResponder');
const {
  createConfiguredHttpServer,
  createConfiguredHttpsServer,
  createServerLifecycleManager,
} = require('./lib/serverLifecycle');
const { createHostBatteryProvider } = require('./lib/hostBattery');
const {
  createTrayController,
  parseServerCliFlags,
} = require('./lib/trayController');
const { openBrowserUrl } = require('./lib/openBrowserUrl');
const autostart = require('../bin/lib/autostart');
const { migrateLegacyMacLaunchAgent } = autostart;
const {
  BOOT_HOST_SECRET,
  DEVICE_TOKEN_COOKIE,
  setDeviceIdentitySecret,
  generateDeviceId,
  issueDeviceToken,
  extractVerifiedDeviceToken,
  setDeviceIdentityCookie,
  isHostRequest,
  resolveWsRequestAuth,
  setAllowedOriginPorts,
  isAllowedRequestHost,
  isAllowedBrowserOrigin,
  getPublicUrl,
  createRequireOfficeAuth,
  isDownloadTokenAllowedRoute,
  isShortcutTokenAllowedRoute,
  verifySessionToken,
  getNormalizedRemoteAddress,
  getPinLockoutInfo,
  recordFailedPinAttempt,
  resetPinAttempts,
  verifyPinTimingSafe,
  bindDeviceRegistryStateStore,
  checkAndRecordDeviceRegistrationRate,
  isDeviceIdBoundToOtherIp,
  registerActiveDeviceIp,
  unregisterActiveDeviceIp,
  isCurrentSession,
  isSessionApproved,
  isClientPermittedForFile,
  recordSecurityEvent,
} = require('./middleware/auth');
const {
  ensureSelfSignedCert,
  ensureSelfSignedCertAsync,
  getLocalCertInfo,
  getTlsStatus,
  enforceAllowedHost,
  createCorsMiddleware,
  enforceSameSiteFetch,
  applySecurityHeaders,
  applyNoStoreHeaders,
  createApiRateLimiter,
  createSocketRateLimiter,
  flushLockouts,
} = require('./security');

const { createInfoRouter, createServerInfoBuilder } = require('./routes/info');
const { createNetworkSettingsRouter } = require('./routes/networkSettings');
const {
  createOfficeRouter,
  createShortcutTokenHandler,
} = require('./routes/office');
const {
  createChatRouter,
  filterChatHistoryForClient,
  sanitizeChatAttachments,
} = require('./routes/chat');
const { createClipboardRouter } = require('./routes/clipboard');
const { createFilesRouter } = require('./routes/files');
const { createDirectPipeRouter } = require('./routes/directPipe');
const { createHostStageRouter } = require('./routes/hostStage');
const { createRemoteCommandsRouter } = require('./routes/remoteCommands');
const { createDirectPipeManager } = require('./lib/directPipe');
const {
  writeHostRuntimeToken,
  removeHostRuntimeToken,
} = require('./security/hostRuntimeToken');
const {
  createShareLinksManagementRouter,
  createShareLinksPublicRouter,
} = require('./routes/shareLinks');
const { setShareLinksChangeListener } = require('./security/shareLinks');
const {
  createAutoUpdater,
  isAutoUpdateWorkerArgv,
  isStandaloneSea,
} = require('./lib/autoUpdater');
const { createBandwidthLimiter } = require('./lib/bandwidthLimiter');
const { normalizeNetworkSettings } = require('./lib/networkSettings');

function readAppVersion() {
  if (process.env.AIRBRIDGE_BUILD_VERSION) {
    return process.env.AIRBRIDGE_BUILD_VERSION;
  }
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'),
    );
    if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {}
  return '1.0.0';
}

const APP_VERSION = readAppVersion();
const autoUpdater = createAutoUpdater({
  currentVersion: APP_VERSION,
  isStandalone: isStandaloneSea(),
});
let autoUpdateTimer = null;

// Host OS detection
const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';
const isLinux = process.platform === 'linux';

// Resolve default transfer directory in ~/Downloads/AirBridge (or isolated override / local fallback)
const DEFAULT_DOWNLOADS_DIR = process.env.AIRBRIDGE_UPLOADS_DIR
  ? path.resolve(process.env.AIRBRIDGE_UPLOADS_DIR)
  : path.join(os.homedir(), 'Downloads', 'AirBridge');
const FALLBACK_UPLOADS_DIR =
  process.env.AIRBRIDGE_FALLBACK_UPLOADS_DIR ||
  path.join(__dirname, '..', 'uploads');

// Initialize persistent state store with auto-migration from legacy uploads directory
const stateStore = new StateStore({
  legacyUploadsDir: DEFAULT_DOWNLOADS_DIR,
});

const clipboardImageStore = createClipboardImageStore({
  baseDir: stateStore.appDataDir,
});

// Resolve startup ports & HTTPS state (env vars override persisted networkSettings)
const initialNetworkSettings = normalizeNetworkSettings(
  stateStore.getState().networkSettings,
);
const transferBandwidthLimiter = createBandwidthLimiter(
  initialNetworkSettings.transferRateLimitBytesPerSec,
);
const startupNetworkConfig = resolveStartupNetworkConfig(
  process.env,
  stateStore.getState().networkSettings,
);
const PORT = startupNetworkConfig.httpPort;
const HTTPS_ENABLED = startupNetworkConfig.httpsEnabled;
const REQUESTED_HTTPS_PORT = startupNetworkConfig.httpsPort;
let activeHttpPort = Number(PORT) || 5050;
let activeHttpsPort = null;
let httpsServer = null;

setAllowedOriginPorts({ httpPort: activeHttpPort, httpsPort: activeHttpsPort });

function getActiveOriginPorts(req, socket) {
  const sock = socket || (req && req.socket) || null;
  const localPort = sock && sock.localPort ? sock.localPort : null;
  const isEncrypted = Boolean(sock && sock.encrypted);
  return {
    httpPort: !isEncrypted && localPort ? localPort : activeHttpPort,
    httpsPort: isEncrypted && localPort ? localPort : activeHttpsPort,
  };
}

// Dynamic storage manager backed by stateStore (resolves active save folder at request time)
const storageManager = createStorageManager({
  defaultDir: DEFAULT_DOWNLOADS_DIR,
  fallbackDir: FALLBACK_UPLOADS_DIR,
  stateStore,
});
const getUploadsDir = () => storageManager.getUploadsDir();
const uploadPreflightManager = createUploadPreflightManager();
setDeviceIdentitySecret(stateStore.getDeviceIdentitySecret());
bindDeviceRegistryStateStore(stateStore);

setInterval(
  () => {
    if (typeof stateStore.pruneExpiredTargetedFiles === 'function') {
      const pruned = stateStore.pruneExpiredTargetedFiles();
      if (pruned > 0) {
        stateStore.save();
      }
    }
  },
  5 * 60 * 1000,
).unref?.();

// Start startup + periodic 15-min chunk reaper (cleans abandoned chunks older than 2 hours)
startChunkReaper(CHUNKS_TEMP_DIR);

function getSanitizedHostname() {
  const raw = os.hostname() || 'AirBridge-Host';
  return raw
    .replace(/^[a-zA-Z0-9]+['’s_-]+MacBook/i, 'MacBook')
    .replace(/^[a-zA-Z0-9]+['’s_-]+PC/i, 'Windows-PC')
    .replace(/^[a-zA-Z0-9]+['’s_-]+Laptop/i, 'Laptop')
    .replace(/Ishants?[-_]?/gi, '');
}

function getSanitizedDownloadsDir() {
  return storageManager.getSanitizedDownloadsDir();
}

// IP detection helper with Wi-Fi, Hotspot, USB Tethering & persisted adapter filter rules
function getNetworkIps() {
  return evaluateNetworkInterfaces(
    os.networkInterfaces(),
    stateStore.getState().networkSettings,
    { demoIp: process.env.AIRBRIDGE_DEMO_IP },
  );
}

// Cached host battery provider with single-flight coalescing and subprocess timeouts
const hostBatteryProvider = createHostBatteryProvider();
const getHostBattery = () => hostBatteryProvider.getHostBattery();
const getCachedHostBattery = () => hostBatteryProvider.getCachedHostBattery();

function sanitizeBattery(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const level = Number(raw.level);
  if (!Number.isFinite(level) || level < 0 || level > 100) return null;
  return {
    level: Math.round(level),
    charging: Boolean(raw.charging),
  };
}

// Native audio ping / notification
function playHostAlertSound() {
  if (isMac) {
    execFile('afplay', ['/System/Library/Sounds/Glass.aiff'], () => {});
  } else if (isWindows) {
    execFile(
      'powershell',
      ['-NoProfile', '-Command', '[System.Console]::Beep(880, 250)'],
      () => {},
    );
  }
}

const app = express();
app.disable('x-powered-by');

// Security: ONLY trust proxy if explicitly configured via environment variable
if (process.env.AIRBRIDGE_TRUST_PROXY === '1') {
  app.set('trust proxy', 1);
}

app.use(enforceAllowedHost(getActiveOriginPorts));
app.use(createCorsMiddleware(getActiveOriginPorts));

// Security: Harden browser response headers (clickjacking, MIME sniffing, referrer leakage)
app.use(applySecurityHeaders);

// Performance: Selective compression skipping binary transfer, files, scoped share transfers, and SSE endpoints
const SCOPED_SHARE_TRANSFER_PATH_RE =
  /^\/api\/share\/[^/]+\/(?:download|preview|encrypted-header|upload)(?:\/|\?|$)/;

if (compression) {
  app.use(
    compression({
      filter: (req, res) => {
        const url = req.originalUrl || req.url || '';
        if (
          url.includes('/api/files') ||
          url.includes('/api/download') ||
          url.includes('/api/upload') ||
          url.includes('/api/direct-pipe') ||
          SCOPED_SHARE_TRANSFER_PATH_RE.test(url) ||
          url.includes('/events') ||
          url.includes('/pairing-events') ||
          (req.headers.accept &&
            req.headers.accept.includes('text/event-stream'))
        ) {
          return false;
        }
        return compression.filter(req, res);
      },
    }),
  );
}

// Strict no-store cache headers on API endpoints so PINs, tokens, and clipboard items are never disk-cached
app.use('/api', applyNoStoreHeaders);
app.use('/api', enforceSameSiteFetch);

// Generous rate limiter for general API endpoints (never throttles file transfers or local LAN traffic)
const apiLimiter = createApiRateLimiter();

app.use('/api', apiLimiter);

const jsonBodyParser = express.json({ limit: '50mb' });
const urlencodedBodyParser = express.urlencoded({
  extended: true,
  limit: '50mb',
});
const DIRECT_PIPE_UPLOAD_PATH_RE = /^\/api\/direct-pipe\/[^/]+\/upload$/;

app.use((req, res, next) => {
  if (req.method === 'POST' && DIRECT_PIPE_UPLOAD_PATH_RE.test(req.path)) {
    return next();
  }
  return jsonBodyParser(req, res, next);
});
app.use((req, res, next) => {
  if (req.method === 'POST' && DIRECT_PIPE_UPLOAD_PATH_RE.test(req.path)) {
    return next();
  }
  return urlencodedBodyParser(req, res, next);
});

// Per-request upload collision metadata keyed by req (avoids mutating multer req.file with internal paths)
const uploadCollisionMeta = new WeakMap();
const uploadNameAllocators = new WeakMap();
const uploadVaultContexts = new WeakMap();

function getUploadMetaMap(req) {
  let map = uploadCollisionMeta.get(req);
  if (!map) {
    map = new Map();
    uploadCollisionMeta.set(req, map);
  }
  return map;
}

function getUploadNameAllocator(req, uploadsRoot) {
  const resolvedRoot = path.resolve(uploadsRoot);
  let byRoot = uploadNameAllocators.get(req);
  if (!byRoot) {
    byRoot = new Map();
    uploadNameAllocators.set(req, byRoot);
  }
  let allocator = byRoot.get(resolvedRoot);
  if (!allocator) {
    allocator = createDirectoryNameAllocator({
      uploadsRoot: resolvedRoot,
      caseInsensitive: Boolean(stateStore && stateStore.caseInsensitive),
    });
    byRoot.set(resolvedRoot, allocator);
  }
  return allocator;
}

function getUploadVaultContext(req, uploadsRoot) {
  const resolvedRoot = path.resolve(uploadsRoot);
  let byRoot = uploadVaultContexts.get(req);
  if (!byRoot) {
    byRoot = new Map();
    uploadVaultContexts.set(req, byRoot);
  }
  let ctx = byRoot.get(resolvedRoot);
  if (!ctx) {
    ctx = {
      realRootPromise: null,
      verifiedDirs: new Set(),
      createdDirs: new Map(),
      seenDestPaths: new Set(),
    };
    byRoot.set(resolvedRoot, ctx);
  }
  return ctx;
}

function getVaultRealRootPromise(vaultCtx, uploadsRoot) {
  if (!vaultCtx.realRootPromise) {
    const resolvedRoot = path.resolve(uploadsRoot);
    vaultCtx.realRootPromise = resolveVaultRealRootAsync(resolvedRoot).catch(
      () => null,
    );
  }
  return vaultCtx.realRootPromise;
}

function getUploadDestPathKey(destPath) {
  const resolved = path.resolve(destPath);
  return stateStore && stateStore.caseInsensitive
    ? resolved.normalize('NFC').toLowerCase()
    : resolved;
}

function recordVerifiedDirChain(uploadsRoot, targetDir, verifiedDirs) {
  const base = path.resolve(uploadsRoot);
  const resolvedDir = path.resolve(targetDir);
  if (!resolvedDir.startsWith(base + path.sep)) {
    return;
  }
  const rel = path.relative(base, resolvedDir);
  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
  let current = base;
  for (const segment of segments) {
    current = path.join(current, segment);
    verifiedDirs.add(current);
  }
}

async function ensureUploadDirCreated(dirPath, vaultCtx, uploadsRoot = null) {
  const resolvedDir = path.resolve(dirPath);
  let pending = vaultCtx.createdDirs.get(resolvedDir);
  if (!pending) {
    pending = fs.promises
      .mkdir(resolvedDir, { recursive: true })
      .then(() => {
        if (uploadsRoot) {
          recordVerifiedDirChain(
            uploadsRoot,
            resolvedDir,
            vaultCtx.verifiedDirs,
          );
        }
      })
      .catch((err) => {
        vaultCtx.createdDirs.delete(resolvedDir);
        throw err;
      });
    vaultCtx.createdDirs.set(resolvedDir, pending);
  }
  await pending;
}

// Configure multer for file uploads (resolves active save folder, preflight session, & collision policy dynamically per request)
const storage = multer.diskStorage({
  destination: async function (req, file, cb) {
    // Advance the per-request file counter synchronously before awaiting so parallel multipart parts keep distinct indices.
    const fileIndex = req._fileIndex || 0;
    req._fileIndex = fileIndex + 1;
    let uploadsRoot = path.resolve(getUploadsDir());
    const metaMap = getUploadMetaMap(req);
    let preflightReservation = null;
    let approvedSize = null;
    const failWithRelease = (err) => {
      if (preflightReservation) {
        uploadPreflightManager.releaseApprovedUploadSlot(preflightReservation);
      }
      return cb(err);
    };

    try {
      let rawRel = file.originalname || '';
      const pathsArray = getCachedUploadPaths(req);
      if (pathsArray && pathsArray[fileIndex]) {
        rawRel = pathsArray[fileIndex];
      }
      const preflight = verifyUploadPreflightRequest({
        req,
        uploadPreflightManager,
        stateStore,
        rawRelPath: rawRel,
        reserve: true,
      });
      if (!preflight.ok) {
        const err = new Error(preflight.error);
        err.status = preflight.status;
        return cb(err);
      }
      if (preflight.approvedFile) {
        uploadsRoot = path.resolve(preflight.approvedFile.uploadsRoot);
        rawRel = preflight.approvedFile.relativePath;
        preflightReservation = preflight.approvedFile.reservation || null;
        approvedSize =
          typeof preflight.approvedFile.approvedSize === 'number'
            ? preflight.approvedFile.approvedSize
            : null;
      }
      const policy = preflight.policy;
      const vaultCtx = getUploadVaultContext(req, uploadsRoot);

      const normalizedRaw = rawRel
        ? path.posix
            .normalize(String(rawRel).replace(/\\/g, '/'))
            .replace(/^(\.\.\/)+/, '')
            .replace(/^\/+/, '')
        : '';
      const target = resolveUploadTarget(uploadsRoot, rawRel);
      file._cleanRelPath = target.cleanRel;

      if (
        hasHiddenPathSegment(normalizedRaw) ||
        hasHiddenPathSegment(target.cleanRel)
      ) {
        const err = new Error(
          'Access denied: hidden dot-prefixed paths are not allowed',
        );
        err.status = 403;
        return failWithRelease(err);
      }

      const initialDestPath = path.resolve(target.targetDir, target.fileName);
      if (!initialDestPath.startsWith(uploadsRoot + path.sep)) {
        const err = new Error('Access denied: Path traversal detected');
        err.status = 403;
        return failWithRelease(err);
      }
      if (
        !(await isSafeVaultPathAsync(uploadsRoot, initialDestPath, {
          verifiedDirs: vaultCtx.verifiedDirs,
        }))
      ) {
        const err = new Error('Access denied: symbolic links are not allowed');
        err.status = 403;
        return failWithRelease(err);
      }

      const destPathKey = getUploadDestPathKey(initialDestPath);
      const alreadySeenInReq = vaultCtx.seenDestPaths.has(destPathKey);
      let destExists = alreadySeenInReq;
      if (!destExists) {
        vaultCtx.seenDestPaths.add(destPathKey);
        try {
          await fs.promises.access(initialDestPath);
          destExists = true;
        } catch (err) {
          if (err && err.code !== 'ENOENT') {
            vaultCtx.seenDestPaths.delete(destPathKey);
            return failWithRelease(err);
          }
        }
      }

      if (policy === 'skip' && destExists) {
        await ensureUploadDirCreated(CHUNKS_TEMP_DIR, vaultCtx);
        const tempName = `.skip_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.tmp`;
        const entry = {
          uploadsRoot,
          cleanRel: target.cleanRel,
          targetDir: target.targetDir,
          fileName: target.fileName,
          isNested: target.isNested,
          destExists,
          skipped: true,
          tempName,
          existingRelPath: target.cleanRel,
          existingFileName: target.fileName,
          preflightReservation,
          approvedSize,
        };
        metaMap.set(fileIndex, entry);
        metaMap.set(file, entry);
        return cb(null, CHUNKS_TEMP_DIR);
      }

      const entry = {
        uploadsRoot,
        cleanRel: target.cleanRel,
        targetDir: target.targetDir,
        fileName: target.fileName,
        isNested: target.isNested,
        destExists,
        skipped: false,
        policy,
        preflightReservation,
        approvedSize,
      };
      metaMap.set(fileIndex, entry);
      metaMap.set(file, entry);

      await ensureUploadDirCreated(target.targetDir, vaultCtx, uploadsRoot);
      return cb(null, target.targetDir);
    } catch (err) {
      return failWithRelease(err);
    }
  },
  filename: async function (req, file, cb) {
    const metaMap = getUploadMetaMap(req);
    const entry = metaMap.get(file);
    const failWithRelease = (err) => {
      if (entry && entry.preflightReservation) {
        uploadPreflightManager.releaseApprovedUploadSlot(
          entry.preflightReservation,
        );
      }
      return cb(err);
    };
    try {
      const uploadsRoot = entry?.uploadsRoot || path.resolve(getUploadsDir());

      if (entry && entry.skipped) {
        metaMap.set(entry.tempName, entry);
        return cb(null, entry.tempName);
      }

      const vaultCtx = getUploadVaultContext(req, uploadsRoot);
      let targetDir;
      let finalName;
      let isNested;
      if (entry && entry.targetDir && entry.fileName) {
        targetDir = entry.targetDir;
        finalName = entry.fileName;
        isNested = Boolean(entry.isNested);
      } else {
        const target = resolveUploadTarget(
          uploadsRoot,
          entry?.cleanRel || file._cleanRelPath || file.originalname || 'file',
        );
        targetDir = target.targetDir;
        finalName = target.fileName;
        isNested = target.isNested;
      }
      const policy =
        entry?.policy ||
        normalizeCollisionPolicy(
          stateStore.getState()?.roomSettings?.collisionPolicy,
        );

      const initialFileName = finalName;
      const destPath = path.resolve(targetDir, finalName);
      if (!destPath.startsWith(uploadsRoot + path.sep)) {
        const err = new Error('Access denied: Path traversal detected');
        err.status = 403;
        return failWithRelease(err);
      }

      let destExists;
      if (entry && typeof entry.destExists === 'boolean') {
        destExists = entry.destExists;
      } else {
        const destPathKey = getUploadDestPathKey(destPath);
        destExists = vaultCtx.seenDestPaths.has(destPathKey);
        if (!destExists) {
          vaultCtx.seenDestPaths.add(destPathKey);
          try {
            await fs.promises.access(destPath);
            destExists = true;
          } catch (err) {
            if (err && err.code !== 'ENOENT') {
              vaultCtx.seenDestPaths.delete(destPathKey);
              return failWithRelease(err);
            }
          }
        }
      }

      if (destExists && (isNested || policy === 'overwrite')) {
        const realRoot = await getVaultRealRootPromise(vaultCtx, uploadsRoot);
        const canonical = await canonicalizeVaultPathAsync(
          uploadsRoot,
          destPath,
          {
            realRoot,
            verifiedDirs: vaultCtx.verifiedDirs,
          },
        );
        if (!canonical.ok) {
          const err = new Error(
            'Access denied: symbolic links are not allowed',
          );
          err.status = 403;
          return failWithRelease(err);
        }
        const relFromUploads =
          canonical.relFromUploads ||
          path.relative(uploadsRoot, destPath).replace(/\\/g, '/');
        const access = isClientPermittedForFile(
          req,
          stateStore,
          relFromUploads,
        );
        if (!access.permitted) {
          const err = new Error(
            access.reason ||
              "Forbidden: cannot overwrite another recipient's targeted file",
          );
          err.status = 403;
          return failWithRelease(err);
        }
      }

      if (policy === 'auto_suffix') {
        const allocator = getUploadNameAllocator(req, uploadsRoot);
        if (!destExists && !allocator.isReserved(targetDir, finalName)) {
          allocator.reserve(targetDir, finalName);
          if (entry) {
            entry.suffixed = false;
          }
        } else {
          const available = await findAvailableSuffixedNameAsync(
            uploadsRoot,
            targetDir,
            finalName,
            allocator,
          );
          finalName = available.fileName;
          if (entry) {
            entry.suffixed = available.suffixed;
          }
        }
      }

      const finalDestPath = path.resolve(targetDir, finalName);
      if (finalName !== initialFileName) {
        vaultCtx.seenDestPaths.add(getUploadDestPathKey(finalDestPath));
      }
      if (entry) {
        metaMap.set(finalDestPath, entry);
      }
      return cb(null, finalName);
    } catch (err) {
      return failWithRelease(err);
    }
  },
});

async function unlinkRejectedUploadFile(filePath, entry) {
  if (!filePath || typeof filePath !== 'string') return;
  const resolvedPath = path.resolve(filePath);
  const allowedRoot = path.resolve(
    entry && entry.skipped
      ? CHUNKS_TEMP_DIR
      : entry?.uploadsRoot || getUploadsDir(),
  );
  if (resolvedPath.startsWith(allowedRoot + path.sep)) {
    await fs.promises.unlink(resolvedPath).catch(() => {});
  }
}

const originalHandleFile = storage._handleFile.bind(storage);
storage._handleFile = function handleFileWithSha256(req, file, cb) {
  const sourceStream = file && file.stream;
  if (!sourceStream) {
    return originalHandleFile(req, file, cb);
  }

  const metaMap = getUploadMetaMap(req);
  const hash = crypto.createHash('sha256');
  const throttleAbort = new AbortController();
  let isSkipped = false;
  let piped = false;
  let bytesWritten = 0;

  const hashStream = new Transform({
    transform(chunk, _encoding, callback) {
      if (chunk && chunk.length > 0) {
        bytesWritten += chunk.length;
      }
      if (!isSkipped) {
        const entry = metaMap.get(file);
        if (entry && entry.skipped) {
          isSkipped = true;
        } else {
          if (
            entry &&
            typeof entry.approvedSize === 'number' &&
            bytesWritten > entry.approvedSize
          ) {
            const sizeErr = new Error(
              'Forbidden: uploaded file size exceeds the approved manifest size',
            );
            sizeErr.status = 403;
            callback(sizeErr);
            return;
          }
          hash.update(chunk);
        }
      }
      if (
        !isSkipped &&
        transferBandwidthLimiter.getRate() > 0 &&
        chunk &&
        chunk.length > 0
      ) {
        transferBandwidthLimiter
          .consume(chunk.length, throttleAbort.signal)
          .then(() => callback(null, chunk))
          .catch((err) => {
            if (throttleAbort.signal.aborted) {
              callback();
              return;
            }
            callback(err);
          });
        return;
      }
      callback(null, chunk);
    },
  });

  // Prevent unhandled 'error' events if hashStream is destroyed before DiskStorage attaches pipeline()
  hashStream.on('error', () => {});

  const onReqAborted = () => {
    throttleAbort.abort();
  };
  req.once('aborted', onReqAborted);
  req.once('close', onReqAborted);

  const onSourceError = (err) => {
    throttleAbort.abort();
    if (!hashStream.destroyed) {
      hashStream.destroy(err);
    }
  };
  const onSourceClose = () => {
    if (!sourceStream.readableEnded && !hashStream.destroyed) {
      throttleAbort.abort();
      hashStream.destroy(new Error('Upload stream closed prematurely'));
    }
  };
  const onHashClose = () => {
    throttleAbort.abort();
    if (piped) {
      sourceStream.unpipe(hashStream);
    }
    if (!sourceStream.destroyed && !sourceStream.readableEnded) {
      sourceStream.destroy();
    }
  };
  const onHashResume = () => {
    if (piped || hashStream.destroyed) return;
    piped = true;
    const entry = metaMap.get(file);
    if (entry && entry.skipped) {
      isSkipped = true;
    }
    if (sourceStream.destroyed) {
      hashStream.destroy(new Error('Upload stream destroyed'));
      return;
    }
    if (sourceStream.readableEnded) {
      hashStream.end();
      return;
    }
    sourceStream.pipe(hashStream);
  };

  const cleanupListeners = () => {
    req.off('aborted', onReqAborted);
    req.off('close', onReqAborted);
    sourceStream.off('error', onSourceError);
    sourceStream.off('close', onSourceClose);
    hashStream.off('close', onHashClose);
    hashStream.off('resume', onHashResume);
  };

  if (sourceStream.destroyed) {
    hashStream.destroy();
  } else {
    sourceStream.on('error', onSourceError);
    sourceStream.on('close', onSourceClose);
    hashStream.once('close', onHashClose);
    hashStream.once('resume', onHashResume);
  }

  Object.defineProperty(file, 'stream', {
    configurable: true,
    enumerable: false,
    value: hashStream,
  });

  return originalHandleFile(req, file, (err, info) => {
    cleanupListeners();
    const entry = metaMap.get(file);
    if (err) {
      if (piped) {
        sourceStream.unpipe(hashStream);
      }
      if (!hashStream.destroyed) {
        hashStream.destroy();
      }
      if (entry && entry.preflightReservation) {
        uploadPreflightManager.releaseApprovedUploadSlot(
          entry.preflightReservation,
        );
      }
      if (file && file.path) {
        return unlinkRejectedUploadFile(file.path, entry).finally(() =>
          cb(err),
        );
      }
      return cb(err);
    }
    if (isSkipped || (entry && entry.skipped)) {
      return cb(null, info);
    }
    if (entry && typeof entry.approvedSize === 'number') {
      const actualSize =
        typeof info?.size === 'number' ? info.size : bytesWritten;
      if (actualSize > entry.approvedSize) {
        if (entry.preflightReservation) {
          uploadPreflightManager.releaseApprovedUploadSlot(
            entry.preflightReservation,
          );
        }
        const sizeErr = new Error(
          'Forbidden: uploaded file size exceeds the approved manifest size',
        );
        sizeErr.status = 403;
        return unlinkRejectedUploadFile(
          info?.path || file?.path,
          entry,
        ).finally(() => cb(sizeErr));
      }
    }
    return cb(null, {
      ...info,
      sha256: hash.digest('hex'),
    });
  });
};

const originalRemoveFile = storage._removeFile.bind(storage);
storage._removeFile = function removeFileAndReleasePreflight(req, file, cb) {
  const metaMap = uploadCollisionMeta.get(req);
  const entry = metaMap ? metaMap.get(file) : null;
  if (entry && entry.preflightReservation) {
    uploadPreflightManager.releaseApprovedUploadSlot(
      entry.preflightReservation,
    );
  }
  return originalRemoveFile(req, file, cb);
};

const upload = multer({
  storage: storage,
  limits: {
    fieldSize: 100 * 1024 * 1024, // 100 MB limit for text fields/manifests; file size bounded only by free disk space
  },
});

// Create HTTP server with high-throughput socket buffers and disabled timeouts for LAN transfers
let server = createConfiguredHttpServer({
  app,
  handleUpgradeRequest,
});

// WebSocket Server (noServer: true so upgrade requests can be authenticated strictly; 512KB frame cap)
const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
const allowSocketMessage = createSocketRateLimiter({
  maxMessages: 60,
  windowMs: 10000,
});
const allowOpenUrlRequest = createSocketRateLimiter({
  maxMessages: 5,
  windowMs: 10000,
});
const allowMediaControlRequest = createSocketRateLimiter({
  maxMessages: 20,
  windowMs: 10000,
});
const allowInputPointerFrame = createSocketRateLimiter({
  maxMessages: 75,
  windowMs: 1000,
});
const allowInputDiscreteEvent = createSocketRateLimiter({
  maxMessages: 40,
  windowMs: 1000,
});
const REMOTE_INPUT_WS_TYPES = new Set([
  'input_pointer_delta',
  'input_mouse_action',
  'input_keyboard',
  'presenter_command',
  'input_session_end',
]);
let lastRemoteInputActivityBroadcastAt = 0;
let lastRemoteInputActivityDeviceId = '';
function notifyHostRemoteInputActivity({
  active,
  deviceId = '',
  deviceName = '',
  kind = '',
  force = false,
} = {}) {
  const now = Date.now();
  if (
    active &&
    !force &&
    deviceId === lastRemoteInputActivityDeviceId &&
    now - lastRemoteInputActivityBroadcastAt < 1000
  ) {
    return;
  }
  if (active) {
    lastRemoteInputActivityBroadcastAt = now;
    lastRemoteInputActivityDeviceId = deviceId;
  } else {
    lastRemoteInputActivityBroadcastAt = 0;
    lastRemoteInputActivityDeviceId = '';
  }
  const payload = JSON.stringify({
    type: 'remote_input_activity',
    active: Boolean(active),
    deviceId: deviceId || undefined,
    deviceName: deviceName || undefined,
    kind: kind || undefined,
    timestamp: now,
  });
  for (const client of wss.clients) {
    if (client.isHost && client.readyState === WebSocket.OPEN) {
      try {
        client.send(payload);
      } catch {
        // ignore closed host socket
      }
    }
  }
}
const MAX_OPEN_URL_LENGTH = 2048;

function validateOpenUrlPayload(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return {
      ok: false,
      reason: 'invalid_url',
      message: 'Invalid URL format',
    };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return {
      ok: false,
      reason: 'invalid_url',
      message: 'No URL provided',
    };
  }
  if (trimmed.length > MAX_OPEN_URL_LENGTH) {
    return {
      ok: false,
      reason: 'url_too_long',
      message: `URL exceeds the ${MAX_OPEN_URL_LENGTH}-character limit`,
    };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      reason: 'invalid_url',
      message: 'Invalid URL format',
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      reason: 'invalid_url',
      message: 'Only HTTP and HTTPS URLs are permitted',
    };
  }
  if (!parsed.hostname || !parsed.hostname.trim()) {
    return {
      ok: false,
      reason: 'invalid_url',
      message: 'Invalid URL format',
    };
  }
  return {
    ok: true,
    url: parsed.href,
  };
}
wss.on('headers', (headers, req) => {
  if (req && req._issuedDeviceToken) {
    headers.push(
      `Set-Cookie: ${DEVICE_TOKEN_COOKIE}=${encodeURIComponent(req._issuedDeviceToken)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000${req.socket && req.socket.encrypted ? '; Secure' : ''}`,
    );
  }
});
wss.on('error', (err) => {
  if (err && err.code !== 'EADDRINUSE') {
    console.error('[WebSocket Error]', err);
  }
});

const connectedClients = new Map();

const MAX_WS_CLIENTS = 200;
const MAX_WS_PER_IP = 25;

// Helper to broadcast WebSocket messages respecting auth, host-only events, and targeted privacy
function broadcast(message, excludeWs = null) {
  if (!message || typeof message !== 'object') return;
  const state = stateStore.getState();
  const isSecEnabled = Boolean(state.officeSecurity?.enabled);

  if (message.type === 'device_approval_resolved') {
    for (const [clientWs, info] of connectedClients.entries()) {
      if (info && info.id === message.deviceId) {
        clientWs.isAuthenticated = Boolean(
          message.approved &&
          isCurrentSession(clientWs.session) &&
          isSessionApproved(clientWs.session, state),
        );
        if (message.approved && !clientWs.isAuthenticated) continue;
        if (clientWs.isAuthenticated && !clientWs.deviceIpRegistered) {
          const registered = registerActiveDeviceIp(
            info.id,
            clientWs.remoteIp || info.ip,
            { allowHostOverride: clientWs.isHost },
          );
          if (!registered) {
            clientWs.isAuthenticated = false;
            continue;
          }
          clientWs.deviceIpRegistered = true;
        }
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(JSON.stringify(message));
          if (
            clientWs.isAuthenticated &&
            typeof clientWs.sendClientInit === 'function'
          ) {
            try {
              clientWs.sendClientInit();
            } catch {}
          }
        }
      }
    }
    return;
  }

  if (message.type === 'device_revoked') {
    for (const [clientWs, info] of connectedClients.entries()) {
      if (clientWs.readyState !== WebSocket.OPEN) continue;
      if (clientWs.isHost || (info && info.id === message.deviceId)) {
        if (info && info.id === message.deviceId && !clientWs.isHost) {
          clientWs.isAuthenticated = false;
        }
        clientWs.send(JSON.stringify(message));
      }
    }
    return;
  }

  if (message.type === 'office_security_updated') {
    const approvedList = Array.isArray(state.approvedDevices)
      ? state.approvedDevices
      : [];
    const requireApproval = Boolean(state.officeSecurity?.requireApproval);

    for (const clientWs of wss.clients) {
      if (clientWs === excludeWs || clientWs.readyState !== WebSocket.OPEN)
        continue;
      const info = connectedClients.get(clientWs);

      if (isSecEnabled && !clientWs.isHost) {
        if (message.reauthenticate) clientWs.hasPinAuth = false;
        const stillApproved =
          !requireApproval || (info && approvedList.includes(info.id));
        if (!clientWs.hasPinAuth || !stillApproved) {
          clientWs.isAuthenticated = false;
        }
      } else if (!isSecEnabled) {
        clientWs.isAuthenticated = true;
      }

      if (clientWs.isHost) {
        clientWs.send(JSON.stringify(message));
      } else if (isSecEnabled && clientWs.isAuthenticated) {
        const redactedOfficeSecurity = {
          ...(message.officeSecurity &&
          typeof message.officeSecurity === 'object'
            ? message.officeSecurity
            : {}),
        };
        delete redactedOfficeSecurity.pin;
        clientWs.send(
          JSON.stringify({
            ...message,
            officeSecurity: redactedOfficeSecurity,
          }),
        );
      } else if (!isSecEnabled) {
        // Never leak a retained Room PIN to non-host clients when Office Security is disabled
        const redactedOfficeSecurity = {
          ...(message.officeSecurity &&
          typeof message.officeSecurity === 'object'
            ? message.officeSecurity
            : {}),
          enabled: Boolean(message.officeSecurity?.enabled),
          requireApproval: Boolean(message.officeSecurity?.requireApproval),
        };
        delete redactedOfficeSecurity.pin;
        clientWs.send(
          JSON.stringify({
            ...message,
            type: 'office_security_updated',
            officeSecurity: redactedOfficeSecurity,
          }),
        );
      } else {
        // Never leak the plaintext Room PIN to unauthenticated or pending clients
        clientWs.send(
          JSON.stringify({
            type: 'office_security_updated',
            officeSecurity: {
              enabled: Boolean(message.officeSecurity?.enabled),
              requireApproval: Boolean(message.officeSecurity?.requireApproval),
            },
          }),
        );
        clientWs.send(
          JSON.stringify({
            type: 'auth_required',
            officeSecurity: true,
            requiresApproval: Boolean(state.officeSecurity?.requireApproval),
            clientId: info?.id,
          }),
        );
      }
    }
    resetDevicesBroadcastCache();
    return;
  }

  if (
    message.type === 'device_approval_requested' ||
    message.type === 'incoming_transfer_review' ||
    message.type === 'incoming_transfer_review_resolved' ||
    message.type === 'pairing_credential_consumed'
  ) {
    const data = JSON.stringify(message);
    for (const clientWs of wss.clients) {
      if (
        clientWs !== excludeWs &&
        clientWs.readyState === WebSocket.OPEN &&
        clientWs.isHost
      ) {
        clientWs.send(data);
      }
    }
    return;
  }

  const data = JSON.stringify(message);
  wss.clients.forEach((client) => {
    if (client === excludeWs || client.readyState !== WebSocket.OPEN) return;
    if (isSecEnabled && !client.isAuthenticated && !client.isHost) {
      return;
    }
    client.send(data);
  });
}

// Coalescing broadcast for file uploads (grouped by senderDeviceId and filtered per recipient)
const pendingUploadBatches = new Map();
let uploadBroadcastTimer = null;

function serializeUploadBroadcastFrame(batchEntry, files, isSelfUpload) {
  return JSON.stringify({
    type: 'files_uploaded',
    files,
    sender: batchEntry.sender,
    senderDeviceId: batchEntry.senderDeviceId,
    isSelfUpload,
  });
}

function flushUploadBatches(batches, deps = {}) {
  if (!Array.isArray(batches) || batches.length === 0) return;

  const clients = deps.clients ?? wss.clients;
  const clientInfoMap = deps.connectedClients ?? connectedClients;
  const store = deps.stateStore ?? stateStore;
  const openReadyState = deps.openReadyState ?? WebSocket.OPEN;

  const state = store.getState ? store.getState() : {};
  const isSecEnabled = Boolean(state?.officeSecurity?.enabled);

  const eligibleClients = [];
  for (const clientWs of clients) {
    if (clientWs.readyState !== openReadyState) continue;
    if (isSecEnabled && !clientWs.isAuthenticated && !clientWs.isHost) continue;
    eligibleClients.push(clientWs);
  }
  if (eligibleClients.length === 0) return;

  const hasGetTargetedFile = typeof store.getTargetedFile === 'function';
  const isUntargetedFastPath =
    !hasGetTargetedFile ||
    (store.targetedFiles instanceof Map && store.targetedFiles.size === 0);
  const now = isUntargetedFastPath
    ? 0
    : typeof deps.now === 'number'
      ? deps.now
      : Date.now();

  for (const batchEntry of batches) {
    if (
      !batchEntry ||
      !Array.isArray(batchEntry.files) ||
      batchEntry.files.length === 0
    ) {
      continue;
    }

    if (isUntargetedFastPath) {
      let sharedFrame = null;
      let selfFrame = null;

      for (const clientWs of eligibleClients) {
        const info = clientInfoMap.get(clientWs);
        const isSelfUpload = Boolean(
          batchEntry.senderDeviceId &&
          info?.id &&
          info.id === batchEntry.senderDeviceId,
        );
        if (isSelfUpload) {
          if (selfFrame === null) {
            selfFrame = serializeUploadBroadcastFrame(
              batchEntry,
              batchEntry.files,
              true,
            );
          }
          clientWs.send(selfFrame);
        } else {
          if (sharedFrame === null) {
            sharedFrame = serializeUploadBroadcastFrame(
              batchEntry,
              batchEntry.files,
              false,
            );
          }
          clientWs.send(sharedFrame);
        }
      }
      continue;
    }

    const untargetedFiles = [];
    const classifiedFiles = [];
    const targetedRecipientIds = new Set();

    for (const file of batchEntry.files) {
      const fileKey =
        file &&
        typeof file.relativePath === 'string' &&
        file.relativePath.length > 0
          ? file.relativePath
          : file?.name;
      const targetInfo = fileKey ? store.getTargetedFile(fileKey) : null;

      if (!targetInfo) {
        untargetedFiles.push(file);
        classifiedFiles.push({ file, recipientSet: null });
        continue;
      }

      if (targetInfo.expiresAt && now > targetInfo.expiresAt) continue;
      if (
        targetInfo.maxDownloads &&
        targetInfo.downloadCount >= targetInfo.maxDownloads
      )
        continue;

      if (
        Array.isArray(targetInfo.recipientIds) &&
        targetInfo.recipientIds.length > 0
      ) {
        const recipientSet = new Set(targetInfo.recipientIds);
        for (const recipientId of recipientSet) {
          targetedRecipientIds.add(recipientId);
        }
        classifiedFiles.push({ file, recipientSet });
      } else {
        untargetedFiles.push(file);
        classifiedFiles.push({ file, recipientSet: null });
      }
    }

    const allFilesGloballyVisible =
      untargetedFiles.length === batchEntry.files.length &&
      targetedRecipientIds.size === 0;

    let hostFrame = null;
    let hostSelfFrame = null;
    let untargetedFrame = null;
    let untargetedSelfFrame = null;

    for (const clientWs of eligibleClients) {
      const info = clientInfoMap.get(clientWs);
      const isSelfUpload = Boolean(
        batchEntry.senderDeviceId &&
        info?.id &&
        info.id === batchEntry.senderDeviceId,
      );

      if (clientWs.isHost || allFilesGloballyVisible) {
        if (isSelfUpload) {
          if (hostSelfFrame === null) {
            hostSelfFrame = serializeUploadBroadcastFrame(
              batchEntry,
              batchEntry.files,
              true,
            );
          }
          clientWs.send(hostSelfFrame);
        } else {
          if (hostFrame === null) {
            hostFrame = serializeUploadBroadcastFrame(
              batchEntry,
              batchEntry.files,
              false,
            );
          }
          clientWs.send(hostFrame);
        }
        continue;
      }

      const clientId = info?.id;
      if (clientId && targetedRecipientIds.has(clientId)) {
        const visibleFiles = [];
        for (const entry of classifiedFiles) {
          if (entry.recipientSet === null || entry.recipientSet.has(clientId)) {
            visibleFiles.push(entry.file);
          }
        }
        if (visibleFiles.length > 0) {
          clientWs.send(
            serializeUploadBroadcastFrame(
              batchEntry,
              visibleFiles,
              isSelfUpload,
            ),
          );
        }
        continue;
      }

      if (untargetedFiles.length > 0) {
        if (isSelfUpload) {
          if (untargetedSelfFrame === null) {
            untargetedSelfFrame = serializeUploadBroadcastFrame(
              batchEntry,
              untargetedFiles,
              true,
            );
          }
          clientWs.send(untargetedSelfFrame);
        } else {
          if (untargetedFrame === null) {
            untargetedFrame = serializeUploadBroadcastFrame(
              batchEntry,
              untargetedFiles,
              false,
            );
          }
          clientWs.send(untargetedFrame);
        }
      }
    }
  }
}

function broadcastFilesUploaded(files, sender, senderDeviceId = null) {
  if (!Array.isArray(files) || files.length === 0) return;

  const sanitizedFiles = files.map((file) => {
    if (!file || typeof file !== 'object') return file;
    const { fullPath: _omittedFullPath, ...safeFile } = file;
    return safeFile;
  });

  const normalizedDeviceId =
    typeof senderDeviceId === 'string' && senderDeviceId.trim().length > 0
      ? senderDeviceId.trim()
      : null;
  const senderLabel =
    typeof sender === 'string' && sender.trim().length > 0
      ? sender.trim()
      : 'Unknown Device';
  const groupKey = normalizedDeviceId
    ? `id:${normalizedDeviceId}`
    : `name:${senderLabel.toLowerCase()}`;

  let bucket = pendingUploadBatches.get(groupKey);
  if (!bucket) {
    bucket = {
      files: [],
      sender: senderLabel,
      senderDeviceId: normalizedDeviceId,
    };
    pendingUploadBatches.set(groupKey, bucket);
  } else if (sender && sender.trim()) {
    bucket.sender = sender.trim();
  }
  bucket.files.push(...sanitizedFiles);

  if (!uploadBroadcastTimer) {
    uploadBroadcastTimer = setTimeout(() => {
      const batches = Array.from(pendingUploadBatches.values());
      pendingUploadBatches.clear();
      uploadBroadcastTimer = null;
      flushUploadBatches(batches);
    }, 150);
    uploadBroadcastTimer.unref?.();
  }
}

broadcastFilesUploaded.flushBatches = flushUploadBatches;

function getUniqueDevices(directoryEntries = null) {
  const deviceMap = new Map();
  const state = stateStore.getState();
  const isSecEnabled = Boolean(state.officeSecurity?.enabled);
  const directoryList = Array.isArray(directoryEntries)
    ? directoryEntries
    : stateStore.getRoomDirectory();
  const directoryById = new Map();
  for (const entry of directoryList) {
    directoryById.set(entry.deviceId, entry);
  }

  for (const [ws, info] of connectedClients.entries()) {
    if (ws.readyState === WebSocket.OPEN && info) {
      if (isSecEnabled && !ws.isAuthenticated && !ws.isHost) continue;
      const ip = (info.ip || 'local').replace(/^.*:/, '').trim().toLowerCase();
      const osKey = (info.os || 'unknown').trim().toLowerCase();
      const nameKey = (info.name || '').trim().toLowerCase();
      const key = info.id ? `id_${info.id}` : `${ip}_${osKey}_${nameKey}`;
      const dirEntry = info.id ? directoryById.get(info.id) : null;
      const enriched = {
        ...info,
        roomAlias: dirEntry ? dirEntry.roomAlias : null,
        isPinned: Boolean(dirEntry?.isPinned),
      };

      if (deviceMap.has(key)) {
        const existing = deviceMap.get(key);
        if (!existing.battery && enriched.battery) {
          deviceMap.set(key, enriched);
        }
      } else {
        deviceMap.set(key, enriched);
      }
    }
  }
  return Array.from(deviceMap.values()).slice(0, 50);
}

function getLiveDeviceById(deviceId) {
  if (!deviceId || typeof deviceId !== 'string') return null;
  const state = stateStore.getState();
  const isSecEnabled = Boolean(state.officeSecurity?.enabled);
  let matched = null;
  for (const [ws, info] of connectedClients.entries()) {
    if (ws.readyState !== WebSocket.OPEN || !info) continue;
    if (isSecEnabled && !ws.isAuthenticated && !ws.isHost) continue;
    if (info.id !== deviceId) continue;
    if (!matched || (!matched.battery && info.battery)) {
      matched = info;
    }
  }
  return matched;
}

function getRoomDirectoryWithStatus(
  precomputedOnlineDevices = null,
  precomputedDirectoryEntries = null,
) {
  const directoryEntries = Array.isArray(precomputedDirectoryEntries)
    ? precomputedDirectoryEntries
    : stateStore.getRoomDirectory();
  const onlineDevices = Array.isArray(precomputedOnlineDevices)
    ? precomputedOnlineDevices
    : getUniqueDevices(directoryEntries);
  const onlineById = new Map();
  for (const dev of onlineDevices) {
    if (dev && dev.id) {
      onlineById.set(dev.id, dev);
    }
  }

  const merged = [];
  const seenIds = new Set();

  for (const entry of directoryEntries) {
    if (!entry || !entry.deviceId || seenIds.has(entry.deviceId)) continue;
    seenIds.add(entry.deviceId);
    const live = onlineById.get(entry.deviceId) || null;
    merged.push({
      deviceId: entry.deviceId,
      roomAlias: entry.roomAlias || null,
      isPinned: Boolean(entry.isPinned),
      lastKnownName:
        (live && live.name) || entry.lastKnownName || 'Office Device',
      os: (live && live.os) || entry.os || 'Browser',
      lastSeenAt:
        (live && (live.lastSeen || live.connectedAt)) ||
        entry.lastSeenAt ||
        Date.now(),
      isOnline: Boolean(live),
      battery: live ? live.battery || null : null,
      ...(live && live.ip ? { ip: live.ip } : {}),
    });
  }

  for (const live of onlineDevices) {
    if (!live || !live.id || seenIds.has(live.id)) continue;
    seenIds.add(live.id);
    merged.push({
      deviceId: live.id,
      roomAlias: live.roomAlias || null,
      isPinned: Boolean(live.isPinned),
      lastKnownName: live.name || 'Office Device',
      os: live.os || 'Browser',
      lastSeenAt: live.lastSeen || live.connectedAt || Date.now(),
      isOnline: true,
      battery: live.battery || null,
      ...(live.ip ? { ip: live.ip } : {}),
    });
  }

  merged.sort((a, b) => {
    if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
    if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
    if (a.isOnline) {
      const nameA = (a.roomAlias || a.lastKnownName || '').toLowerCase();
      const nameB = (b.roomAlias || b.lastKnownName || '').toLowerCase();
      return nameA.localeCompare(nameB);
    }
    return (b.lastSeenAt || 0) - (a.lastSeenAt || 0);
  });

  return merged;
}

function buildRoomDeviceSnapshot() {
  const directoryEntries = stateStore.getRoomDirectory();
  const devices = getUniqueDevices(directoryEntries);
  const roomDirectory = getRoomDirectoryWithStatus(devices, directoryEntries);
  return { devices, roomDirectory };
}

const devicesBroadcastCache = {
  payload: null,
  officeSecurityEnabled: null,
};

function resetDevicesBroadcastCache(cache = devicesBroadcastCache) {
  cache.payload = null;
  cache.officeSecurityEnabled = null;
}

function broadcastDevicesList(snapshot = null, deps = {}) {
  const clients = deps.clients ?? wss.clients;
  const store = deps.stateStore ?? stateStore;
  const openReadyState = deps.openReadyState ?? WebSocket.OPEN;
  const cache = deps.cache ?? devicesBroadcastCache;
  const buildSnapshot = deps.buildRoomDeviceSnapshot ?? buildRoomDeviceSnapshot;

  const resolved =
    snapshot &&
    Array.isArray(snapshot.devices) &&
    Array.isArray(snapshot.roomDirectory)
      ? snapshot
      : buildSnapshot();

  const isSecEnabled = Boolean(store.getState?.()?.officeSecurity?.enabled);
  if (cache.officeSecurityEnabled !== isSecEnabled) {
    cache.payload = null;
    cache.officeSecurityEnabled = isSecEnabled;
  }

  const recipients = [];
  for (const client of clients) {
    if (client.readyState !== openReadyState) continue;
    if (isSecEnabled && !client.isAuthenticated && !client.isHost) continue;
    recipients.push(client);
  }

  if (recipients.length === 0) {
    cache.payload = null;
    return resolved;
  }

  const payload = JSON.stringify({
    type: 'devices_update',
    devices: resolved.devices,
    roomDirectory: resolved.roomDirectory,
  });

  if (payload === cache.payload) {
    return resolved;
  }

  cache.payload = payload;
  for (const client of recipients) {
    client.send(payload);
  }
  return resolved;
}

function isRoomFullForDevice(deviceId, isHost) {
  if (isHost) return { full: false };
  const state = stateStore.getState();
  const maxParticipants = Number(state.roomSettings?.maxParticipants) || 0;
  if (maxParticipants <= 0) return { full: false };

  const uniqueDevices = getUniqueDevices();
  if (deviceId && uniqueDevices.some((d) => d.id === deviceId)) {
    return { full: false };
  }

  if (uniqueDevices.length >= maxParticipants) {
    return {
      full: true,
      maxParticipants,
      currentCount: uniqueDevices.length,
    };
  }
  return { full: false };
}

function kickDeviceById(deviceId) {
  if (!deviceId) return;
  for (const [clientWs, info] of connectedClients.entries()) {
    if (info && info.id === deviceId) {
      const clientIp = clientWs.remoteIp || info.ip;
      if (clientIp) unregisterActiveDeviceIp(info.id, clientIp);
      connectedClients.delete(clientWs);
      try {
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(
            JSON.stringify({
              type: 'device_kicked',
              deviceId,
              message: 'Removed from room by host',
            }),
          );
        }
        clientWs.close(4004, 'Removed by host');
      } catch {}
    }
  }
  broadcastDevicesList();
  osClipboardPoller?.refresh();
  osMediaPoller?.refresh();
  trayController?.scheduleRefresh();
}

// Enforce Host, Origin, Session Validation & Rate Limiting on WebSocket Upgrade Requests
function handleUpgradeRequest(req, socket, head) {
  const activePorts = getActiveOriginPorts(req, socket);
  if (!isAllowedRequestHost(req, activePorts)) {
    const rawHost = Array.isArray(req?.headers?.host)
      ? req.headers.host.join(', ')
      : String(req?.headers?.host || 'missing');
    recordSecurityEvent('host_rejected', {
      ip: getNormalizedRemoteAddress(req),
      detail: `Blocked WebSocket Host header: ${rawHost.slice(0, 120)}`,
    });
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  if (!isAllowedBrowserOrigin(req, activePorts)) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  const remoteIp = getNormalizedRemoteAddress(req) || 'local';

  // Connection exhaustion guard
  if (wss.clients.size >= MAX_WS_CLIENTS) {
    socket.write(
      'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n',
    );
    socket.destroy();
    return;
  }
  let ipCount = 0;
  for (const [clientWs, info] of connectedClients.entries()) {
    const clientIp = clientWs?.remoteIp || info?.ip;
    if (clientIp === remoteIp) ipCount++;
  }
  if (ipCount >= MAX_WS_PER_IP) {
    socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  const state = stateStore.getState();
  const authInfo = resolveWsRequestAuth(req, state, {
    isHostRequest,
    verifySessionToken,
    verifyPinTimingSafe,
    isDeviceIdBoundToOtherIp,
  });

  if (state.officeSecurity?.enabled && !authInfo.isHost) {
    const lockout = getPinLockoutInfo(authInfo.remoteIp, 'office');
    if (lockout.locked) {
      socket.write(
        'HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n',
      );
      socket.destroy();
      return;
    }
  }

  let hasPinAuth =
    authInfo.isHost || !state.officeSecurity?.enabled || authInfo.hasCookieAuth;
  if (state.officeSecurity?.enabled && !hasPinAuth) {
    if (authInfo.hasValidQueryPin) {
      resetPinAttempts(authInfo.remoteIp, 'office');
      hasPinAuth = true;
    } else if (
      (authInfo.headerPin && authInfo.headerPin !== '') ||
      (authInfo.queryPin !== null && authInfo.queryPin !== '')
    ) {
      recordFailedPinAttempt(authInfo.remoteIp, 'office');
    }

    if (!hasPinAuth) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
  }

  if (authInfo.isDeviceBoundToOtherIp) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  if (!authInfo.isHost) {
    const regRate = checkAndRecordDeviceRegistrationRate(
      authInfo.remoteIp,
      authInfo.verifiedDeviceId,
    );
    if (!regRate.allowed) {
      recordSecurityEvent('ws_device_reg_rate_limited', {
        ip: authInfo.remoteIp,
        detail: `Rate-limited new WebSocket deviceId registrations from ${authInfo.remoteIp}`,
      });
      const retryAfter = Number.isInteger(regRate.retryAfterSeconds)
        ? regRate.retryAfterSeconds
        : 60;
      socket.write(
        `HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${retryAfter}\r\nConnection: close\r\n\r\n`,
      );
      socket.destroy();
      return;
    }
  }

  if (!authInfo.isHost && !authInfo.verifiedDeviceId) {
    const freshDeviceId = generateDeviceId();
    req._issuedDeviceId = freshDeviceId;
    req._issuedDeviceToken = issueDeviceToken(freshDeviceId);
  }

  const wsAuthContext = {
    ...authInfo,
    hasPinAuth,
    issuedDeviceId: req._issuedDeviceId || null,
    issuedDeviceToken: req._issuedDeviceToken || null,
  };

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req, wsAuthContext);
  });
}

function rejectDeviceIdConflict(
  ws,
  type = 'device_id_conflict',
  { resetAuth = false } = {},
) {
  if (resetAuth) {
    ws.isAuthenticated = false;
  }
  try {
    ws.send(
      JSON.stringify({
        type,
        error: 'Device ID is bound to another IP address',
      }),
    );
  } catch {}
  ws.close(4008, 'Device ID conflict');
}

function buildChatMessage({
  payload,
  text,
  defaultFrom,
  fromId,
  attachments,
  targetId,
  targetName,
}) {
  return {
    id:
      (typeof payload.id === 'string' && payload.id.trim().slice(0, 80)) ||
      'msg_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
    text,
    from:
      (typeof payload.from === 'string' && payload.from.trim().slice(0, 80)) ||
      defaultFrom,
    fromId,
    ...(targetId ? { targetId } : {}),
    ...(targetId && targetName ? { targetName } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    timestamp:
      typeof payload.timestamp === 'number' &&
      Number.isFinite(payload.timestamp)
        ? payload.timestamp
        : Date.now(),
  };
}

// WebSocket connection handling
wss.on('connection', (ws, req, wsAuthContext) => {
  const state = stateStore.getState();
  const authInfo =
    wsAuthContext && typeof wsAuthContext === 'object'
      ? wsAuthContext
      : resolveWsRequestAuth(req, state, {
          isHostRequest,
          verifySessionToken,
          verifyPinTimingSafe,
          isDeviceIdBoundToOtherIp,
        });

  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  const {
    remoteIp: ip,
    cleanQueryId,
    queryName,
    isHost: isHostClient,
    wsSession,
    hasCookieAuth,
    hasValidQueryPin,
    isDeviceBoundToOtherIp,
    verifiedDeviceId,
    issuedDeviceId,
    issuedDeviceToken,
  } = authInfo;
  const mintedDeviceToken = issuedDeviceToken || req._issuedDeviceToken || null;
  const hasPinAuth =
    typeof authInfo.hasPinAuth === 'boolean'
      ? authInfo.hasPinAuth
      : isHostClient ||
        !state.officeSecurity?.enabled ||
        hasCookieAuth ||
        hasValidQueryPin;

  const userAgent = req.headers['user-agent'] || '';
  const isAndroid = /android/i.test(userAgent);
  const isIos = /iphone|ipad|ipod/i.test(userAgent);
  const isMacClient = /macintosh|mac os x/i.test(userAgent) && !isIos;
  const isWindowsClient = /windows|win32|win64/i.test(userAgent);
  const isLinuxClient = /linux/i.test(userAgent) && !isAndroid;

  let osType = 'Browser';
  if (isWindowsClient) osType = 'Windows';
  else if (isMacClient) osType = 'macOS';
  else if (isAndroid) osType = 'Android';
  else if (isIos) osType = 'iOS';
  else if (isLinuxClient) osType = 'Linux';

  let defaultClientName = 'Office Device';
  if (isWindowsClient) defaultClientName = 'Windows PC';
  else if (isMacClient) defaultClientName = 'MacBook';
  else if (isAndroid) defaultClientName = 'Android Device';
  else if (isIos)
    defaultClientName = /ipad/i.test(userAgent) ? 'iPad' : 'iPhone';
  else if (isLinuxClient) defaultClientName = 'Linux PC';

  const clientId = isHostClient
    ? verifiedDeviceId || cleanQueryId || generateDeviceId()
    : verifiedDeviceId || issuedDeviceId || generateDeviceId();
  const clientName = queryName || defaultClientName;
  ws.remoteIp = ip;
  ws.session = wsSession;

  if (isDeviceBoundToOtherIp) {
    rejectDeviceIdConflict(ws, 'device_id_conflict');
    return;
  }

  // Room Member Limit Enforcement (Host is never locked out; existing peers reconnecting are allowed)
  const capacityCheck = isRoomFullForDevice(clientId, isHostClient);
  if (capacityCheck.full) {
    try {
      ws.send(
        JSON.stringify({
          type: 'room_full',
          maxParticipants: capacityCheck.maxParticipants,
          currentCount: capacityCheck.currentCount,
          message: `Room is full (${capacityCheck.currentCount}/${capacityCheck.maxParticipants} people joined)`,
        }),
      );
    } catch {}
    ws.close(4003, 'Room is full');
    return;
  }

  let isAuthenticated = hasPinAuth;

  // If host requires explicit device approval:
  if (
    state.officeSecurity?.enabled &&
    isAuthenticated &&
    !isHostClient &&
    state.officeSecurity?.requireApproval
  ) {
    const approvedList = Array.isArray(state.approvedDevices)
      ? state.approvedDevices
      : [];
    if (
      !approvedList.includes(clientId) ||
      ws.session?.deviceId !== clientId ||
      !isSessionApproved(ws.session, state)
    ) {
      isAuthenticated = false;
      // The PIN verification endpoint creates the pending signed session.
    }
  }
  ws.hasPinAuth = hasPinAuth;
  ws.isAuthenticated = isAuthenticated;
  ws.isHost = isHostClient;

  if (isAuthenticated) {
    const registered = registerActiveDeviceIp(clientId, ip, {
      allowHostOverride: isHostClient,
    });
    if (!registered) {
      rejectDeviceIdConflict(ws, 'device_id_conflict');
      return;
    }
    ws.deviceIpRegistered = true;
  }

  const initialDeviceInfo = {
    id: clientId,
    name: clientName,
    os: osType,
    ip,
    connectedAt: Date.now(),
    battery: null,
  };

  connectedClients.set(ws, initialDeviceInfo);

  function getCurrentDeviceName() {
    const currentDevice = connectedClients.get(ws);
    if (
      currentDevice &&
      typeof currentDevice.name === 'string' &&
      currentDevice.name.trim()
    ) {
      return currentDevice.name.trim();
    }
    return initialDeviceInfo.name;
  }

  osClipboardPoller?.refresh();
  osMediaPoller?.refresh();
  trayController?.scheduleRefresh();

  function sendClientInit(targetWs, snapshot = null) {
    const s = stateStore.getState();
    const resolved =
      snapshot &&
      Array.isArray(snapshot.devices) &&
      Array.isArray(snapshot.roomDirectory)
        ? snapshot
        : buildRoomDeviceSnapshot();
    const isAuthed = Boolean(ws.isHost || ws.isAuthenticated);
    const cachedDiskSpace =
      isAuthed &&
      filesRouter &&
      typeof filesRouter.getCachedDiskSpaceInfo === 'function'
        ? filesRouter.getCachedDiskSpaceInfo()
        : null;
    const fullInfo = buildServerInfo({
      req,
      state: s,
      isHost: ws.isHost,
      isAuthed,
      assignedDeviceId: clientId,
      deviceTokenToReturn: mintedDeviceToken,
      isPendingApproval: false,
      diskSpace: cachedDiskSpace,
      connectedCount: resolved.devices.length,
    });
    const {
      hostToken: resolvedHostToken,
      deviceToken: resolvedDeviceToken,
      deviceId: _omittedDeviceId,
      ...serverInfoPayload
    } = fullInfo;

    targetWs.send(
      JSON.stringify({
        type: 'init',
        clientId,
        deviceInfo: initialDeviceInfo,
        devices: resolved.devices,
        roomDirectory: resolved.roomDirectory,
        chatHistory: filterChatHistoryForClient(s.chatHistory, clientId).slice(
          -200,
        ),
        clipboardHistory: [
          ...s.clipboardHistory.filter((c) => c && c.pinned === true),
          ...s.clipboardHistory
            .filter((c) => c && c.pinned !== true)
            .slice(0, 50),
        ],
        serverInfo: serverInfoPayload,
        isHost: ws.isHost,
        hostToken: resolvedHostToken,
        ...(resolvedDeviceToken ? { deviceToken: resolvedDeviceToken } : {}),
        roomSettings: fullInfo.roomSettings,
        officeSecurity: fullInfo.officeSecurity,
        ...(fullInfo.approvedDevices !== undefined
          ? { approvedDevices: fullInfo.approvedDevices }
          : {}),
        ...(fullInfo.pendingApprovalRequests !== undefined
          ? { pendingApprovalRequests: fullInfo.pendingApprovalRequests }
          : {}),
      }),
    );

    if (
      !cachedDiskSpace &&
      isAuthed &&
      filesRouter &&
      typeof filesRouter.getDiskSpaceInfo === 'function'
    ) {
      Promise.resolve(filesRouter.getDiskSpaceInfo())
        .then((diskSpace) => {
          if (
            targetWs.readyState === WebSocket.OPEN &&
            diskSpace &&
            Number.isFinite(diskSpace.freeDiskBytes) &&
            Number.isFinite(diskSpace.availableUploadBytes)
          ) {
            targetWs.send(
              JSON.stringify({
                type: 'disk_space_updated',
                freeDiskBytes: diskSpace.freeDiskBytes,
                availableUploadBytes: diskSpace.availableUploadBytes,
              }),
            );
          }
        })
        .catch(() => {});
    }
  }

  ws.sendClientInit = (snapshot = null) => sendClientInit(ws, snapshot);

  if (isAuthenticated) {
    const snapshot = buildRoomDeviceSnapshot();
    sendClientInit(ws, snapshot);
    broadcastDevicesList(snapshot);
  } else {
    ws.send(
      JSON.stringify({
        type: 'auth_required',
        officeSecurity: true,
        requiresApproval: Boolean(state.officeSecurity?.requireApproval),
        clientId,
      }),
    );
  }

  ws.on('message', async (raw, isBinary) => {
    try {
      if (isBinary) return;
      const msg = JSON.parse(raw.toString());
      if (!msg || typeof msg !== 'object') return;
      if (!REMOTE_INPUT_WS_TYPES.has(msg.type) && !allowSocketMessage(ws)) {
        return;
      }
      const s = stateStore.getState();

      if (msg.type === 'authenticate') {
        if (!ws.isHost) {
          const lockout = getPinLockoutInfo(ip, 'office');
          if (lockout.locked) {
            ws.send(
              JSON.stringify({
                type: 'auth_failed',
                locked: true,
                error: `Too many PIN attempts. Please wait ${lockout.waitSeconds}s.`,
              }),
            );
            return;
          }
        }

        const clientPin = (msg.pin || '').toString().trim();
        const msgDeviceId = ws.isHost
          ? msg.deviceId || cleanQueryId || clientId
          : clientId;
        const msgTokenSession =
          typeof msg.token === 'string'
            ? verifySessionToken(msg.token.trim())
            : null;
        const activeSession =
          ws.session &&
          ws.session.sub === 'office_user' &&
          isCurrentSession(ws.session)
            ? ws.session
            : msgTokenSession &&
                msgTokenSession.sub === 'office_user' &&
                isCurrentSession(msgTokenSession)
              ? msgTokenSession
              : null;
        const hasValidSessionToken = Boolean(
          activeSession &&
          (!activeSession.deviceId ||
            !msgDeviceId ||
            activeSession.deviceId === msgDeviceId),
        );
        if (activeSession && !ws.session) {
          ws.session = activeSession;
        }
        if (
          !s.officeSecurity?.enabled ||
          ws.isHost ||
          hasValidSessionToken ||
          verifyPinTimingSafe(clientPin, s.officeSecurity?.pin)
        ) {
          if (!ws.isHost) resetPinAttempts(ip, 'office');
          ws.hasPinAuth = true;

          if (
            s.officeSecurity?.enabled &&
            s.officeSecurity?.requireApproval &&
            !ws.isHost
          ) {
            const approvedList = Array.isArray(s.approvedDevices)
              ? s.approvedDevices
              : [];
            if (
              msgDeviceId !== clientId ||
              !approvedList.includes(clientId) ||
              ws.session?.deviceId !== clientId ||
              !isCurrentSession(ws.session) ||
              !isSessionApproved(ws.session, s)
            ) {
              ws.isAuthenticated = false;
              ws.send(
                JSON.stringify({
                  type: 'pending_approval',
                  deviceId: msgDeviceId,
                  message: 'Waiting for host approval',
                }),
              );
              return;
            }
          }
          if (!ws.isHost && isDeviceIdBoundToOtherIp(clientId, ip)) {
            rejectDeviceIdConflict(ws, 'auth_failed', { resetAuth: true });
            return;
          }
          if (!ws.deviceIpRegistered) {
            const registered = registerActiveDeviceIp(clientId, ip, {
              allowHostOverride: ws.isHost,
            });
            if (!registered) {
              rejectDeviceIdConflict(ws, 'auth_failed', { resetAuth: true });
              return;
            }
            ws.deviceIpRegistered = true;
          }
          ws.isAuthenticated = true;
          const snapshot = buildRoomDeviceSnapshot();
          sendClientInit(ws, snapshot);
          broadcastDevicesList(snapshot);
          trayController?.scheduleRefresh();
        } else {
          if (!ws.isHost) recordFailedPinAttempt(ip, 'office');
          ws.send(
            JSON.stringify({ type: 'auth_failed', error: 'Invalid PIN' }),
          );
        }
        return;
      }

      if (!ws.isAuthenticated && s.officeSecurity?.enabled) {
        ws.send(JSON.stringify({ type: 'auth_required' }));
        return;
      }

      switch (msg.type) {
        case 'identify': {
          const current = connectedClients.get(ws) || {};
          const payload =
            msg.payload &&
            typeof msg.payload === 'object' &&
            !Array.isArray(msg.payload)
              ? msg.payload
              : {};
          const requestedId =
            payload.id != null ? String(payload.id).trim() : null;
          const persistentId = current.id || clientId;
          if (requestedId && requestedId !== persistentId) break;

          let clientBattery = sanitizeBattery(payload.battery);
          let shouldFetchHostBatteryAsync = false;
          if (!clientBattery && ws.isHost) {
            const cachedBattery = getCachedHostBattery();
            if (cachedBattery !== undefined) {
              clientBattery = sanitizeBattery(cachedBattery);
            } else {
              shouldFetchHostBatteryAsync = true;
            }
          }
          const safeName =
            typeof payload.name === 'string'
              ? payload.name.trim().slice(0, 80)
              : '';
          const safeOs =
            typeof payload.os === 'string'
              ? payload.os.trim().slice(0, 40)
              : '';
          const safeDeviceType =
            typeof payload.deviceType === 'string'
              ? payload.deviceType.trim().slice(0, 40)
              : '';
          const resolvedDeviceType = safeDeviceType || current.deviceType;

          const updatedDevice = {
            id: persistentId,
            name: safeName || current.name || clientName,
            os: safeOs || current.os || osType,
            ...(resolvedDeviceType ? { deviceType: resolvedDeviceType } : {}),
            ip: ws.remoteIp,
            connectedAt: current.connectedAt || Date.now(),
            battery: clientBattery || current.battery || null,
            lastSeen: Date.now(),
          };
          connectedClients.set(ws, updatedDevice);

          await stateStore.recordDeviceUpdate(updatedDevice);
          broadcastDevicesList();

          if (shouldFetchHostBatteryAsync) {
            Promise.resolve(getHostBattery())
              .then((rawBattery) => {
                const resolvedBattery = sanitizeBattery(rawBattery);
                if (!resolvedBattery || ws.readyState !== WebSocket.OPEN)
                  return;
                const latest = connectedClients.get(ws);
                if (!latest) return;
                if (
                  latest.battery &&
                  latest.battery.level === resolvedBattery.level &&
                  latest.battery.charging === resolvedBattery.charging
                ) {
                  return;
                }
                connectedClients.set(ws, {
                  ...latest,
                  battery: resolvedBattery,
                  lastSeen: Date.now(),
                });
                broadcastDevicesList();
              })
              .catch(() => {});
          }
          break;
        }

        case 'battery_update': {
          const current = connectedClients.get(ws);
          if (!current) break;
          const payload =
            msg.payload &&
            typeof msg.payload === 'object' &&
            !Array.isArray(msg.payload)
              ? msg.payload
              : msg;
          const clientBattery = sanitizeBattery(payload.battery);
          if (!clientBattery) break;
          if (
            current.battery &&
            current.battery.level === clientBattery.level &&
            current.battery.charging === clientBattery.charging
          ) {
            break;
          }
          connectedClients.set(ws, {
            ...current,
            battery: clientBattery,
            lastSeen: Date.now(),
          });
          broadcastDevicesList();
          break;
        }

        case 'clipboard_sync': {
          if (
            !ws.isHost &&
            s.roomSettings &&
            s.roomSettings.allowClipboard === false
          ) {
            ws.send(
              JSON.stringify({
                type: 'toast',
                message: 'Clipboard sync is disabled by the room host',
              }),
            );
            break;
          }
          if (
            !msg.payload ||
            typeof msg.payload !== 'object' ||
            typeof msg.payload.text !== 'string'
          ) {
            break;
          }
          const text = msg.payload.text.slice(0, 256 * 1024);
          const clipItem = {
            id: generateClipboardItemId(),
            text,
            from:
              (typeof msg.payload.from === 'string' &&
                msg.payload.from.trim().slice(0, 80)) ||
              getCurrentDeviceName(),
            fromId: clientId,
            timestamp:
              typeof msg.payload.timestamp === 'number' &&
              Number.isFinite(msg.payload.timestamp)
                ? msg.payload.timestamp
                : Date.now(),
            isUrl: /^https?:\/\//i.test(text.trim()),
            isPhone: /^\+?[0-9\s-]{7,15}$/.test(text.trim()),
          };

          await stateStore.recordClipboardItem(clipItem);

          if (
            !ws.isHost &&
            !getHostClipboardSyncPolicy().paused &&
            text.trim()
          ) {
            lastSyncedOsClip = text;
            writeOsClipboard(text);
          }

          broadcast({
            type: 'clipboard_sync',
            payload: clipItem,
          });
          break;
        }

        case 'ring_device': {
          const targetDeviceId =
            typeof msg.targetDeviceId === 'string' && msg.targetDeviceId.trim()
              ? msg.targetDeviceId.trim()
              : undefined;
          const payload = {
            type: 'ring_device',
            target: msg.target,
            from: getCurrentDeviceName(),
            timestamp: Date.now(),
          };
          if (targetDeviceId) {
            payload.targetDeviceId = targetDeviceId;
          }
          broadcast(payload);
          break;
        }

        case 'open_url_request': {
          const payloadSource =
            msg.payload &&
            typeof msg.payload === 'object' &&
            !Array.isArray(msg.payload)
              ? msg.payload
              : msg;
          const rawTargetId =
            typeof msg.targetDeviceId === 'string' && msg.targetDeviceId.trim()
              ? msg.targetDeviceId
              : typeof payloadSource.targetDeviceId === 'string' &&
                  payloadSource.targetDeviceId.trim()
                ? payloadSource.targetDeviceId
                : typeof payloadSource.targetId === 'string' &&
                    payloadSource.targetId.trim()
                  ? payloadSource.targetId
                  : '';
          const targetDeviceId = rawTargetId.trim().slice(0, 80);

          if (!allowOpenUrlRequest(ws)) {
            ws.send(
              JSON.stringify({
                type: 'open_url_error',
                reason: 'rate_limited',
                targetDeviceId: targetDeviceId || undefined,
                message: 'Too many URL handoff requests. Please wait a moment.',
              }),
            );
            break;
          }

          if (!targetDeviceId) {
            ws.send(
              JSON.stringify({
                type: 'open_url_error',
                reason: 'invalid_target',
                message: 'Target device is required',
              }),
            );
            break;
          }

          const rawUrl =
            typeof msg.url === 'string' ? msg.url : payloadSource.url;
          const validation = validateOpenUrlPayload(rawUrl);
          if (!validation.ok) {
            ws.send(
              JSON.stringify({
                type: 'open_url_error',
                reason: validation.reason,
                targetDeviceId,
                message: validation.message,
              }),
            );
            break;
          }

          const senderInfo = connectedClients.get(ws) || initialDeviceInfo;
          const senderId =
            (senderInfo &&
              typeof senderInfo.id === 'string' &&
              senderInfo.id.trim()) ||
            clientId;
          const senderName = getCurrentDeviceName();

          const delivered = sendToDevice(targetDeviceId, {
            type: 'open_url_request',
            url: validation.url,
            targetDeviceId,
            from: senderName,
            fromId: senderId,
            fromName: senderName,
            timestamp: Date.now(),
          });

          if (!delivered) {
            ws.send(
              JSON.stringify({
                type: 'open_url_error',
                reason: 'target_offline',
                targetDeviceId,
                message: 'Target device is offline',
              }),
            );
            break;
          }

          ws.send(
            JSON.stringify({
              type: 'open_url_sent',
              targetDeviceId,
              url: validation.url,
            }),
          );
          break;
        }

        case 'ping_host':
        case 'ping_mac': {
          playHostAlertSound();
          broadcast({
            type: 'toast',
            message: `Ping received from ${getCurrentDeviceName()}`,
          });
          break;
        }

        case 'media_state_request': {
          const mediaCtrl = getOsMediaController();
          const mediaEnabled = Boolean(
            s.roomSettings && s.roomSettings.allowRemoteMediaControl === true,
          );
          if (!mediaEnabled) {
            ws.send(
              JSON.stringify({
                type: 'media_state_update',
                payload: mediaCtrl.buildDisabledState(),
              }),
            );
            break;
          }
          const mediaState = await mediaCtrl.readState({
            enabled: true,
          });
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'media_state_update',
                payload: mediaState,
              }),
            );
          }
          break;
        }

        case 'media_command':
        case 'media_seek':
        case 'media_select_player':
        case 'volume_set':
        case 'volume_mute': {
          if (!allowMediaControlRequest(ws)) {
            ws.send(
              JSON.stringify({
                type: 'media_error',
                code: 'RATE_LIMITED',
                reason: 'rate_limited',
                message:
                  'Too many media control requests. Please wait a moment.',
              }),
            );
            break;
          }
          const mediaEnabled = Boolean(
            s.roomSettings && s.roomSettings.allowRemoteMediaControl === true,
          );
          if (!mediaEnabled) {
            ws.send(
              JSON.stringify({
                type: 'media_error',
                code: 'PERMISSION_DENIED',
                reason: 'disabled_by_host',
                message: 'Remote media control is disabled by the room host',
              }),
            );
            break;
          }
          const mediaCtrl = getOsMediaController();
          const payloadSource =
            msg.payload &&
            typeof msg.payload === 'object' &&
            !Array.isArray(msg.payload)
              ? msg.payload
              : msg;
          let result;
          if (msg.type === 'media_command') {
            const action =
              typeof msg.action === 'string'
                ? msg.action
                : payloadSource.action;
            result = await mediaCtrl.executeMediaCommand(action);
          } else if (msg.type === 'media_seek') {
            const rawPos =
              msg.positionMs !== undefined
                ? msg.positionMs
                : payloadSource.positionMs;
            result = await mediaCtrl.seek(rawPos);
          } else if (msg.type === 'media_select_player') {
            const rawPlayer =
              msg.player !== undefined ? msg.player : payloadSource.player;
            result = await mediaCtrl.selectPlayer(rawPlayer);
          } else if (msg.type === 'volume_set') {
            const rawVol =
              msg.volume !== undefined
                ? msg.volume
                : msg.level !== undefined
                  ? msg.level
                  : payloadSource.volume !== undefined
                    ? payloadSource.volume
                    : payloadSource.level;
            result = await mediaCtrl.setVolume(rawVol);
          } else {
            const rawMuted =
              msg.muted !== undefined ? msg.muted : payloadSource.muted;
            result = await mediaCtrl.setMute(rawMuted);
          }
          if (!result.ok) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'media_error',
                  code: result.code,
                  reason: result.reason,
                  message: result.message,
                }),
              );
            }
            break;
          }
          osMediaPoller?.recordBroadcastState(result.state);
          broadcast({
            type: 'media_state_update',
            payload: result.state,
          });
          break;
        }

        case 'input_session_end': {
          notifyHostRemoteInputActivity({
            active: false,
            deviceId: clientId,
            deviceName: getCurrentDeviceName(),
            kind: 'session_end',
            force: true,
          });
          break;
        }

        case 'input_pointer_delta':
        case 'input_mouse_action':
        case 'input_keyboard':
        case 'presenter_command': {
          const isPointerFrame = msg.type === 'input_pointer_delta';
          const allowed = isPointerFrame
            ? allowInputPointerFrame(ws)
            : allowInputDiscreteEvent(ws);
          if (!allowed) {
            const now = Date.now();
            if (
              !isPointerFrame ||
              !ws._lastInputRateLimitAt ||
              now - ws._lastInputRateLimitAt >= 500
            ) {
              ws._lastInputRateLimitAt = now;
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    type: 'input_error',
                    code: 'RATE_LIMITED',
                    reason: 'rate_limited',
                    message:
                      'Too many remote input events. Please slow down slightly.',
                  }),
                );
              }
            }
            break;
          }
          const inputEnabled = Boolean(
            s.roomSettings && s.roomSettings.allowRemoteInput === true,
          );
          if (!inputEnabled) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'input_error',
                  code: 'PERMISSION_DENIED',
                  reason: 'disabled_by_host',
                  message: 'Remote input is disabled by the room host',
                }),
              );
            }
            break;
          }
          const inputCtrl = getOsInputController();
          const payloadSource =
            msg.payload &&
            typeof msg.payload === 'object' &&
            !Array.isArray(msg.payload)
              ? msg.payload
              : msg;
          let result;
          if (msg.type === 'input_pointer_delta') {
            result = inputCtrl.movePointerDelta({
              dx: msg.dx !== undefined ? msg.dx : payloadSource.dx,
              dy: msg.dy !== undefined ? msg.dy : payloadSource.dy,
              scrollX:
                msg.scrollX !== undefined ? msg.scrollX : payloadSource.scrollX,
              scrollY:
                msg.scrollY !== undefined ? msg.scrollY : payloadSource.scrollY,
            });
          } else if (msg.type === 'input_mouse_action') {
            result = inputCtrl.mouseAction({
              action:
                msg.action !== undefined ? msg.action : payloadSource.action,
              button:
                msg.button !== undefined ? msg.button : payloadSource.button,
              scrollX:
                msg.scrollX !== undefined ? msg.scrollX : payloadSource.scrollX,
              scrollY:
                msg.scrollY !== undefined ? msg.scrollY : payloadSource.scrollY,
            });
          } else if (msg.type === 'input_keyboard') {
            result = inputCtrl.keyboardInput({
              text: msg.text !== undefined ? msg.text : payloadSource.text,
              key: msg.key !== undefined ? msg.key : payloadSource.key,
              modifiers:
                msg.modifiers !== undefined
                  ? msg.modifiers
                  : payloadSource.modifiers,
            });
          } else {
            result = inputCtrl.presenterCommand({
              action:
                msg.action !== undefined ? msg.action : payloadSource.action,
            });
          }
          if (!result.ok) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'input_error',
                  code: result.code,
                  reason: result.reason,
                  message: result.message,
                }),
              );
            }
            break;
          }
          notifyHostRemoteInputActivity({
            active: true,
            deviceId: clientId,
            deviceName: getCurrentDeviceName(),
            kind: msg.type,
          });
          break;
        }

        case 'send_message': {
          if (
            !ws.isHost &&
            s.roomSettings &&
            s.roomSettings.allowChat === false
          ) {
            ws.send(
              JSON.stringify({
                type: 'toast',
                message: 'Peer chat is disabled by the room host',
              }),
            );
            break;
          }
          if (!msg.payload || typeof msg.payload !== 'object') {
            break;
          }
          const trimmedText =
            typeof msg.payload.text === 'string'
              ? msg.payload.text.trim().slice(0, 16384)
              : '';
          const attachments = sanitizeChatAttachments(msg.payload.attachments);
          if (!trimmedText && attachments.length === 0) break;

          const rawTargetId =
            typeof msg.payload.targetId === 'string'
              ? msg.payload.targetId.trim().slice(0, 80)
              : '';
          const rawTargetName =
            typeof msg.payload.targetName === 'string'
              ? msg.payload.targetName.trim().slice(0, 80)
              : '';

          if (rawTargetId) {
            const isSecEnabled = Boolean(s.officeSecurity?.enabled);
            const targetSockets = [];
            let resolvedTargetName = rawTargetName;

            for (const clientWs of wss.clients) {
              if (clientWs.readyState !== WebSocket.OPEN) continue;
              if (isSecEnabled && !clientWs.isAuthenticated && !clientWs.isHost)
                continue;
              const info = connectedClients.get(clientWs);
              if (info && info.id === rawTargetId) {
                targetSockets.push(clientWs);
                if (!resolvedTargetName && info.name) {
                  resolvedTargetName = info.name;
                }
              }
            }

            if (targetSockets.length === 0 && rawTargetId !== clientId) {
              const offlineLabel = resolvedTargetName || 'Recipient';
              const rejectedId =
                (typeof msg.payload.id === 'string' &&
                  msg.payload.id.trim().slice(0, 80)) ||
                'msg_' +
                  Date.now() +
                  '_' +
                  Math.random().toString(36).substring(2, 6);
              ws.send(
                JSON.stringify({
                  type: 'chat_message_rejected',
                  id: rejectedId,
                  targetId: rawTargetId,
                  ...(resolvedTargetName
                    ? { targetName: resolvedTargetName }
                    : {}),
                  reason: 'peer_offline',
                }),
              );
              ws.send(
                JSON.stringify({
                  type: 'toast',
                  toastType: 'error',
                  message: `${offlineLabel} is offline: private message not sent`,
                  rejectedMessageId: rejectedId,
                }),
              );
              break;
            }

            const chatMsg = buildChatMessage({
              payload: msg.payload,
              text: trimmedText,
              defaultFrom: getCurrentDeviceName(),
              fromId: clientId,
              attachments,
              targetId: rawTargetId,
              targetName: resolvedTargetName,
            });

            await stateStore.recordChatMessage(chatMsg);

            const serialized = JSON.stringify({
              type: 'chat_message',
              payload: chatMsg,
            });
            for (const clientWs of wss.clients) {
              if (clientWs.readyState !== WebSocket.OPEN) continue;
              if (isSecEnabled && !clientWs.isAuthenticated && !clientWs.isHost)
                continue;
              const info = connectedClients.get(clientWs);
              if (info && (info.id === clientId || info.id === rawTargetId)) {
                clientWs.send(serialized);
              }
            }
            break;
          }

          const chatMsg = buildChatMessage({
            payload: msg.payload,
            text: trimmedText,
            defaultFrom: getCurrentDeviceName(),
            fromId: clientId,
            attachments,
          });

          await stateStore.recordChatMessage(chatMsg);

          broadcast({
            type: 'chat_message',
            payload: chatMsg,
          });
          break;
        }

        case 'clear_chat': {
          if (!ws.isHost) {
            ws.send(
              JSON.stringify({
                type: 'toast',
                message: 'Only the host machine can clear chat history',
              }),
            );
            break;
          }
          await stateStore.recordChatClear({ scope: 'broadcast' });
          broadcast({ type: 'chat_cleared', scope: 'broadcast' });
          break;
        }

        case 'delete_clipboard_item': {
          const rawId =
            msg.payload && typeof msg.payload === 'object'
              ? msg.payload.id
              : msg.id;
          const result = await deleteClipboardItem({
            stateStore,
            clipboardImageStore,
            broadcast,
            id: rawId,
            isHost: ws.isHost,
            requesterId: clientId,
          });
          if (!result.ok && result.status === 403) {
            ws.send(
              JSON.stringify({
                type: 'toast',
                message: result.error,
              }),
            );
          }
          break;
        }

        case 'clear_clipboard': {
          const result = await clearClipboardHistory({
            stateStore,
            clipboardImageStore,
            broadcast,
            isHost: ws.isHost,
            includePinned: false,
          });
          if (!result.ok) {
            ws.send(
              JSON.stringify({
                type: 'toast',
                message: result.error,
              }),
            );
          }
          break;
        }

        case 'direct_signal': {
          const payload =
            msg.payload &&
            typeof msg.payload === 'object' &&
            !Array.isArray(msg.payload)
              ? msg.payload
              : null;
          if (!payload) break;
          const targetId =
            typeof payload.targetId === 'string'
              ? payload.targetId.trim().slice(0, 80)
              : '';
          const signal =
            payload.signal &&
            typeof payload.signal === 'object' &&
            !Array.isArray(payload.signal)
              ? payload.signal
              : null;
          if (!targetId || !signal) break;
          const senderInfo = connectedClients.get(ws) || initialDeviceInfo;
          const delivered = sendToDevice(targetId, {
            type: 'direct_signal',
            fromId: senderInfo.id || clientId,
            fromName: getCurrentDeviceName(),
            signal,
          });
          if (!delivered) {
            ws.send(
              JSON.stringify({
                type: 'direct_signal_error',
                targetId,
                reason: 'peer_offline',
              }),
            );
          }
          break;
        }

        default:
          // Ignore unrecognized or reserved system event types to prevent client message spoofing
          break;
      }
    } catch (err) {
      console.error('WebSocket message parsing error:', err);
    }
  });

  ws.on('close', () => {
    const info = connectedClients.get(ws);
    connectedClients.delete(ws);
    osClipboardPoller?.refresh();
    osMediaPoller?.refresh();
    trayController?.scheduleRefresh();
    if (ws.deviceIpRegistered && info && info.id) {
      const targetIp = ws.remoteIp || info.ip || ip;
      let stillConnectedFromSameIp = false;
      for (const [otherWs, otherInfo] of connectedClients.entries()) {
        const otherIp = otherWs.remoteIp || otherInfo?.ip;
        if (
          otherWs.readyState === WebSocket.OPEN &&
          otherInfo &&
          otherInfo.id === info.id &&
          otherIp === targetIp
        ) {
          stillConnectedFromSameIp = true;
          break;
        }
      }
      if (!stillConnectedFromSameIp) {
        unregisterActiveDeviceIp(info.id, targetIp);
      }
    }
    if (info && info.id) {
      const known = stateStore.getState().knownDevices;
      const existsInDirectory =
        Array.isArray(known) &&
        known.some((d) => (d.deviceId || d.id) === info.id);
      if (existsInDirectory) {
        const now = Date.now();
        stateStore
          .recordDeviceUpdate({
            id: info.id,
            deviceId: info.id,
            name: info.name,
            os: info.os,
            ip: info.ip,
            lastSeen: now,
            lastSeenAt: now,
          })
          .catch(() => {});
      }
    }
    broadcastDevicesList();
  });
});

let lastSyncedOsClip = '';
let lastSyncedOsClipImageHash = '';

function getHostClipboardSyncPolicy() {
  return stateStore.getHostClipboardSync();
}

async function updateHostClipboardSyncPolicy(patch = {}) {
  const prev = getHostClipboardSyncPolicy();
  const next = await stateStore.updateHostClipboardSync(patch);
  const resumed = prev.paused && !next.paused;
  if (osClipboardPoller) {
    await osClipboardPoller.refresh({ reseed: resumed });
  }
  trayController?.scheduleRefresh();
  return next;
}

let osClipboardPoller = null;
let osMediaPoller = null;
const startupClipboardCapabilities = probeOsClipboardCapabilities();
if (process.env.NODE_ENV !== 'test') {
  const clipboardCapabilities = startupClipboardCapabilities;
  if (
    clipboardCapabilities.platform === 'linux' &&
    clipboardCapabilities.displayServer !== 'none'
  ) {
    if (!clipboardCapabilities.canRead) {
      console.warn(
        `[AirBridge] Host clipboard sync disabled on Linux (${clipboardCapabilities.displayServer}): no clipboard tool found. ${clipboardCapabilities.hint}`,
      );
    } else if (!clipboardCapabilities.canReadImage) {
      console.warn(
        `[AirBridge] Host clipboard image sync unavailable on Linux (${clipboardCapabilities.displayServer}, using ${clipboardCapabilities.readTool}): ${clipboardCapabilities.hint}`,
      );
    }
  }
  if (clipboardCapabilities.canRead) {
    const clipboardWatcher = createOsClipboardWatcher();
    osClipboardPoller = createOsClipboardPoller({
      readOsClipboard,
      readOsClipboardImage: clipboardCapabilities.canReadImage
        ? readOsClipboardImage
        : null,
      getOsClipboardImageSignature: clipboardCapabilities.canReadImage
        ? getOsClipboardImageSignature
        : null,
      clipboardImageStore,
      clipboardWatcher,
      lazyPolling: !clipboardWatcher,
      stateStore,
      connectedClients,
      broadcast,
      getHostClipboardSyncPolicy,
      getLastSyncedOsClip: () => lastSyncedOsClip,
      setLastSyncedOsClip: (text) => {
        lastSyncedOsClip = text;
      },
      getLastSyncedOsClipImageHash: () => lastSyncedOsClipImageHash,
      setLastSyncedOsClipImageHash: (hash) => {
        lastSyncedOsClipImageHash = hash;
      },
    });
    osClipboardPoller.start();
  }
  osMediaPoller = createOsMediaPoller({
    controller: getOsMediaController(),
    isEnabled: () =>
      Boolean(stateStore.getState()?.roomSettings?.allowRemoteMediaControl),
    hasClients: () => connectedClients.size > 0,
    broadcast,
  });
  osMediaPoller.start();
}

// Periodic heartbeat
function runHeartbeatSweep(deps = {}) {
  const clientMap = deps.connectedClients ?? connectedClients;
  const openReadyState = deps.openReadyState ?? WebSocket.OPEN;
  const unregisterIp =
    deps.unregisterActiveDeviceIp ?? unregisterActiveDeviceIp;
  const broadcastDevices = deps.broadcastDevicesList ?? broadcastDevicesList;
  const clipboardPoller =
    deps.osClipboardPoller !== undefined
      ? deps.osClipboardPoller
      : osClipboardPoller;

  let prunedCount = 0;
  for (const [clientWs, info] of clientMap.entries()) {
    if (clientWs.isAlive === false || clientWs.readyState !== openReadyState) {
      if (info && info.id) {
        unregisterIp(info.id, clientWs.remoteIp || info.ip);
      }
      clientMap.delete(clientWs);
      try {
        clientWs.terminate();
      } catch {}
      prunedCount += 1;
      continue;
    }
    clientWs.isAlive = false;
    try {
      clientWs.ping();
    } catch {}
  }

  if (prunedCount > 0) {
    broadcastDevices();
  }
  clipboardPoller?.refresh();
  return { prunedCount };
}

broadcast.broadcastDevicesList = broadcastDevicesList;
broadcast.resetDevicesBroadcastCache = resetDevicesBroadcastCache;
broadcast.runHeartbeatSweep = runHeartbeatSweep;

function hasActiveDevice(targetId) {
  if (typeof targetId !== 'string' || !targetId.trim()) return false;
  const cleanId = targetId.trim();
  const isSecEnabled = Boolean(stateStore.getState().officeSecurity?.enabled);
  for (const clientWs of wss.clients) {
    if (clientWs.readyState !== WebSocket.OPEN) continue;
    if (isSecEnabled && !clientWs.isAuthenticated && !clientWs.isHost) continue;
    const info = connectedClients.get(clientWs);
    if (info && info.id === cleanId) {
      return true;
    }
  }
  return false;
}

function sendToDevice(targetId, payload) {
  if (typeof targetId !== 'string' || !targetId.trim()) return false;
  const cleanId = targetId.trim();
  const isSecEnabled = Boolean(stateStore.getState().officeSecurity?.enabled);
  const serialized = JSON.stringify(payload);
  let delivered = false;
  for (const clientWs of wss.clients) {
    if (clientWs.readyState !== WebSocket.OPEN) continue;
    if (isSecEnabled && !clientWs.isAuthenticated && !clientWs.isHost) continue;
    const info = connectedClients.get(clientWs);
    if (info && info.id === cleanId) {
      try {
        clientWs.send(serialized);
        delivered = true;
      } catch {}
    }
  }
  return delivered;
}

const directPipeManager = createDirectPipeManager();
const directPipePruneInterval = setInterval(() => {
  directPipeManager.pruneExpired();
}, 60000);
if (directPipePruneInterval.unref) {
  directPipePruneInterval.unref();
}

const heartbeatInterval = setInterval(() => {
  runHeartbeatSweep();
}, 20000);
if (heartbeatInterval.unref) {
  heartbeatInterval.unref();
}

wss.on('close', () => {
  clearInterval(heartbeatInterval);
  clearInterval(directPipePruneInterval);
  directPipeManager.destroyAll();
  if (osClipboardPoller) {
    osClipboardPoller.stop();
  }
  if (osMediaPoller) {
    osMediaPoller.stop();
  }
});

// Middleware for routes requiring Office PIN authorization
const requireOfficeAuth = createRequireOfficeAuth(() => stateStore.getState());
const requireOfficeAuthForFiles = createRequireOfficeAuth(
  () => stateStore.getState(),
  {
    allowDownloadToken: isDownloadTokenAllowedRoute,
    allowShortcutToken: isShortcutTokenAllowedRoute,
  },
);

const mdnsResponder = createMdnsResponder({
  getNetworkIps,
  getHttpPort: () => activeHttpPort,
  getHttpsPort: () => activeHttpsPort,
  getDisplayName: () => getSanitizedHostname(),
});

const sharedInfoOptions = {
  getNetworkIps,
  PORT,
  getHttpPort: () => activeHttpPort,
  getHttpsPort: () => activeHttpsPort,
  getCertInfo: getLocalCertInfo,
  getTlsStatus,
  getMdnsInfo: () => mdnsResponder.getStatus(),
  getSanitizedHostname,
  isWindows,
  isMac,
  isLinux,
  getSanitizedDownloadsDir,
  getUniqueDevices,
  getHostClipboardStatus: () =>
    formatHostClipboardStatus(probeOsClipboardCapabilities()),
  getHostClipboardSyncPolicy,
  getRemoteInputCapabilities: () => getOsInputController().getCapabilities(),
  getGlobalRevokeHotkeyActive: () =>
    Boolean(
      trayController?.isReady() &&
      trayController.getCapabilities()?.globalRevokeHotkey === true,
    ),
};

const buildServerInfo = createServerInfoBuilder(sharedInfoOptions);

let writtenRuntimeTokenPort = null;
const serverCliFlags = parseServerCliFlags(process.argv.slice(2), process.env);

function getTrayStateSnapshot() {
  const net = getNetworkIps();
  const state = stateStore.getState();
  const httpPort = activeHttpPort;
  const httpsPort = activeHttpsPort;
  const isSecEnabled = Boolean(state.officeSecurity?.enabled);
  const devices = getUniqueDevices();
  const hostClipboardSync = getHostClipboardSyncPolicy();
  const allowClipboard = state.roomSettings?.allowClipboard !== false;
  return {
    port: httpPort,
    url: `http://${net.primaryIp}:${httpPort}`,
    httpsUrl: httpsPort ? `https://${net.primaryIp}:${httpsPort}` : undefined,
    connectedCount: devices.length,
    peers: devices.map((dev) => ({
      id: typeof dev.id === 'string' ? dev.id : '',
      name:
        typeof dev.roomAlias === 'string' && dev.roomAlias.trim()
          ? dev.roomAlias.trim()
          : typeof dev.name === 'string'
            ? dev.name
            : '',
      os: typeof dev.os === 'string' ? dev.os : '',
      deviceType: typeof dev.deviceType === 'string' ? dev.deviceType : '',
    })),
    hostClipboardSync: {
      paused: Boolean(hostClipboardSync?.paused === true),
      excludePasswords: hostClipboardSync?.excludePasswords !== false,
    },
    roomSettings: {
      allowClipboard,
      allowRemoteInput: state.roomSettings?.allowRemoteInput === true,
    },
    officeSecurity: {
      enabled: isSecEnabled,
      pin: isSecEnabled ? state.officeSecurity?.pin : undefined,
    },
  };
}

async function shareHostClipboardText(text) {
  const clipItem = {
    id: generateClipboardItemId(),
    kind: 'text',
    text,
    from: getSanitizedHostname(),
    timestamp: Date.now(),
    isUrl: /^https?:\/\//i.test(text.trim()),
    isPhone: /^\+?[0-9\s-]{7,15}$/.test(text.trim()),
  };
  lastSyncedOsClip = text;
  await stateStore.recordClipboardItem(clipItem);
  broadcast({
    type: 'clipboard_sync',
    payload: clipItem,
  });
  return clipItem;
}

async function updateRoomClipboardSetting(allowClipboard) {
  const state = stateStore.getState();
  if (!state.roomSettings || typeof state.roomSettings !== 'object') {
    state.roomSettings = {
      roomName: 'AirBridge Room',
      maxParticipants: 0,
      allowUploads: true,
      allowChat: true,
      allowClipboard: true,
      collisionPolicy: 'auto_suffix',
      requireReceiveReview: false,
      allowRemoteMediaControl: false,
    };
  }
  state.roomSettings.allowClipboard = Boolean(allowClipboard);
  await stateStore.save();
  osClipboardPoller?.refresh();
  broadcast({
    type: 'room_settings_updated',
    roomSettings: state.roomSettings,
  });
  trayController.scheduleRefresh();
  return state.roomSettings.allowClipboard;
}

async function revokeRemoteInputSetting() {
  const state = stateStore.getState();
  if (!state.roomSettings || typeof state.roomSettings !== 'object') {
    state.roomSettings = {
      roomName: 'AirBridge Room',
      maxParticipants: 0,
      allowUploads: true,
      allowChat: true,
      allowClipboard: true,
      collisionPolicy: 'auto_suffix',
      requireReceiveReview: false,
      allowRemoteMediaControl: false,
      allowRemoteInput: false,
    };
  }
  const wasEnabled = state.roomSettings.allowRemoteInput === true;
  state.roomSettings.allowRemoteInput = false;
  getOsInputController().shutdown();
  notifyHostRemoteInputActivity({
    active: false,
    kind: 'disabled_by_host',
    force: true,
  });
  if (wasEnabled) {
    await stateStore.save();
    broadcast({
      type: 'room_settings_updated',
      roomSettings: state.roomSettings,
    });
  }
  trayController.scheduleRefresh();
  return false;
}

const trayController = createTrayController({
  getPort: () => activeHttpPort,
  appDataDir: stateStore.appDataDir,
  env: process.env,
  argv: process.argv.slice(2),
  getStateSnapshot: getTrayStateSnapshot,
  getAutostartStatus: () => autostart.getAutostartStatus(),
  getHostToken: () => BOOT_HOST_SECRET,
  sendToDevice,
  getHostName: () => getSanitizedHostname(),
  shareClipboardText: shareHostClipboardText,
  updateHostClipboardSync: updateHostClipboardSyncPolicy,
  updateRoomClipboard: updateRoomClipboardSetting,
  revokeRemoteInput: revokeRemoteInputSetting,
});

const serverLifecycle = createServerLifecycleManager({
  app,
  server,
  getHttpServer: () => server,
  setHttpServer: (next) => {
    server = next;
  },
  getHttpsServer: () => httpsServer,
  setHttpsServer: (next) => {
    httpsServer = next;
  },
  getActiveHttpPort: () => activeHttpPort,
  setActiveHttpPort: (next) => {
    activeHttpPort = next;
  },
  getActiveHttpsPort: () => activeHttpsPort,
  setActiveHttpsPort: (next) => {
    activeHttpsPort = next;
  },
  getWrittenRuntimeTokenPort: () => writtenRuntimeTokenPort,
  setWrittenRuntimeTokenPort: (next) => {
    writtenRuntimeTokenPort = next;
  },
  wss,
  broadcast,
  mdnsResponder,
  setAllowedOriginPorts,
  writeHostRuntimeToken,
  removeHostRuntimeToken,
  stateStore,
  BOOT_HOST_SECRET,
  getNetworkIps,
  ensureSelfSignedCert,
  ensureSelfSignedCertAsync,
  getTlsStatus,
  handleUpgradeRequest,
  onRebind: (nextRuntime) => {
    try {
      trayController.updatePort(nextRuntime?.httpPort);
    } catch {}
  },
  onStop: async () => {
    try {
      trayController.stop();
    } catch {}
    if (autoUpdateTimer) {
      clearTimeout(autoUpdateTimer);
      autoUpdateTimer = null;
    }
    try {
      autoUpdater.stop();
    } catch {}
    if (osClipboardPoller) {
      try {
        osClipboardPoller.stop();
      } catch {}
    }
    clearInterval(directPipePruneInterval);
    directPipeManager.destroyAll();
    try {
      if (typeof filesRouter?.flushDigestCache === 'function') {
        await filesRouter.flushDigestCache();
      }
    } catch {}
    if (require.main === module || process.env.AIRBRIDGE_STANDALONE === '1') {
      setImmediate(() => process.exit(0));
    }
  },
});

// Wire modular routes
app.use(
  '/api',
  createInfoRouter({
    ...sharedInfoOptions,
    getWsClientCount: () => wss.clients.size,
    maxWsClients: MAX_WS_CLIENTS,
    stateStore,
    getHostBattery,
    getDiskSpaceInfo: () => filesRouter.getDiskSpaceInfo(),
    getUpdateStatus: () => autoUpdater.getStatus(),
    checkForUpdates: () => autoUpdater.checkForUpdates(),
    serverLifecycle,
  }),
);

app.use(
  '/api',
  createNetworkSettingsRouter({
    stateStore,
    getNetworkIps,
    getHttpPort: () => activeHttpPort,
    getHttpsPort: () => activeHttpsPort,
    broadcast,
    serverLifecycle,
    bandwidthLimiter: transferBandwidthLimiter,
    onAutostartUpdated: (enabled) => {
      trayController.setAutostartEnabled(enabled);
    },
  }),
);

app.use(
  '/api/office',
  createOfficeRouter({
    stateStore,
    broadcast,
    isRoomFullForDevice,
    kickDeviceById,
    getCertInfo: getLocalCertInfo,
    getUniqueDevices,
    getLiveDeviceById,
    getRoomDirectoryWithStatus,
    broadcastDevicesList,
    onRoomSettingsUpdated: (updatedSettings) => {
      osClipboardPoller?.refresh();
      osMediaPoller?.refresh({ forceBroadcast: true });
      if (updatedSettings && updatedSettings.allowRemoteInput === false) {
        getOsInputController().shutdown();
        notifyHostRemoteInputActivity({
          active: false,
          kind: 'disabled_by_host',
          force: true,
        });
      }
      trayController.scheduleRefresh();
    },
    onOfficeSecurityUpdated: () => {
      trayController.scheduleRefresh();
    },
  }),
);

app.use(
  '/api/chat',
  requireOfficeAuth,
  createChatRouter({
    stateStore,
    broadcast,
  }),
);

app.get('/api/media/artwork', requireOfficeAuth, (req, res) => {
  const s = stateStore.getState();
  if (!s.roomSettings || s.roomSettings.allowRemoteMediaControl !== true) {
    return res.status(403).json({
      error: 'Remote media control is disabled by the room host',
    });
  }
  const hash =
    typeof req.query.hash === 'string'
      ? req.query.hash.trim().toLowerCase()
      : '';
  if (!isValidArtworkHash(hash)) {
    return res.status(400).json({ error: 'Invalid artwork hash' });
  }
  const mediaCtrl = getOsMediaController();
  const entry = mediaCtrl.getArtwork(hash);
  if (
    !entry ||
    !Buffer.isBuffer(entry.data) ||
    entry.data.length === 0 ||
    entry.data.length > MAX_ARTWORK_BYTES ||
    !['image/png', 'image/jpeg', 'image/webp'].includes(entry.mimeType)
  ) {
    return res.status(404).json({ error: 'Artwork not found' });
  }
  res.setHeader('Content-Type', entry.mimeType);
  res.setHeader('Content-Length', String(entry.data.length));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, max-age=3600, immutable');
  res.setHeader(
    'Content-Security-Policy',
    "sandbox; default-src 'none'; img-src 'self';",
  );
  return res.status(200).send(entry.data);
});

app.use(
  '/api/clipboard',
  requireOfficeAuth,
  createClipboardRouter({
    stateStore,
    broadcast,
    getDefaultSenderName: () => getSanitizedHostname(),
    writeOsClipboard,
    writeOsClipboardImage,
    getHostClipboardCapabilities: () => probeOsClipboardCapabilities(),
    clipboardImageStore,
    setLastSyncedOsClip: (text) => {
      lastSyncedOsClip = text;
    },
    setLastSyncedOsClipImageHash: (hash) => {
      lastSyncedOsClipImageHash = hash;
    },
    getHostClipboardSyncPolicy,
    updateHostClipboardSyncPolicy,
    onHostClipboardSyncUpdated: () => {
      trayController.scheduleRefresh();
    },
  }),
);

const filesRouter = createFilesRouter({
  getUploadsDir,
  storageManager,
  uploadPreflightManager,
  uploadCollisionMeta,
  uploadVaultContexts,
  CHUNKS_TEMP_DIR,
  upload,
  broadcastFilesUploaded,
  broadcast,
  isMac,
  isWindows,
  isLinux,
  stateStore,
  bandwidthLimiter: transferBandwidthLimiter,
});

// Broadcast share-link lifecycle updates over the authenticated room WebSocket
setShareLinksChangeListener((event) => {
  broadcast(event);
});

// Public scoped share-via-link routes (strictly outside requireOfficeAuth; never mint office_user sessions)
app.use(
  '/api/share',
  createShareLinksPublicRouter({
    getUploadsDir,
    stateStore,
    serveScopedFile: filesRouter.serveScopedFile,
    streamScopedFolderZip: filesRouter.streamScopedFolderZip,
    getDirectoryStatsAsync: filesRouter.getDirectoryStatsAsync,
    getHttpsPort: (req) => getActiveOriginPorts(req).httpsPort,
    streamScopedBundleZip: filesRouter.streamScopedBundleZip,
    hasSufficientDiskSpace: filesRouter.hasSufficientDiskSpace,
    invalidateCache: filesRouter.invalidateCache,
    broadcastFilesUploaded,
  }),
);

// Authenticated share-via-link management routes
app.use(
  '/api/share-links',
  requireOfficeAuth,
  createShareLinksManagementRouter({
    getUploadsDir,
    stateStore,
    getDirectoryStatsAsync: filesRouter.getDirectoryStatsAsync,
    invalidateCache: filesRouter.invalidateCache,
    broadcast,
  }),
);

// Host-only local staging routes (strictly gated by BOOT_HOST_SECRET via isHostRequest(req, true))
app.use(
  '/api/host',
  createHostStageRouter({
    getUploadsDir,
    stateStore,
    hasSufficientDiskSpace: filesRouter.hasSufficientDiskSpace,
    invalidateCache: filesRouter.invalidateCache,
    broadcastFilesUploaded,
    parseTargetedOptions: filesRouter.parseTargetedOptions,
    getDefaultSenderName: () => getSanitizedHostname(),
  }),
);

app.use(
  '/api/direct-pipe',
  createDirectPipeRouter({
    directPipeManager,
    stateStore,
    hasActiveDevice,
    sendToDevice,
  }),
);

// Authenticated built-in remote host command presets (fail-closed, host opt-in)
app.use(
  '/api/remote-commands',
  requireOfficeAuth,
  createRemoteCommandsRouter({
    stateStore,
  }),
);

app.post('/api/shortcut-token', createShortcutTokenHandler(stateStore));
app.use('/api', requireOfficeAuthForFiles, filesRouter);

// Minimal accessible fallback for /join when the built frontend (publicDir/index.html) is absent
const JOIN_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AirBridge - Join Room</title>
  <style>
    :root {
      color-scheme: dark light;
      --bg: #0b0b0c;
      --card: #131315;
      --surface-alt: #0e0e10;
      --border: #26262a;
      --input-border: #71717a;
      --focus-ring: #60a5fa;
      --text: #f4f4f5;
      --muted: #a1a1aa;
      --accent: #fafafa;
      --accent-text: #111113;
      --danger: #f87171;
      --danger-soft: rgba(239, 68, 68, 0.14);
      --waiting-soft: rgba(148, 163, 184, 0.14);
      --danger-bg: rgba(239, 68, 68, 0.14);
      --danger-border: rgba(248, 113, 113, 0.35);
      --danger-text: #fca5a5;
      --danger-icon: #f87171;
      --success: #34d399;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f6f7f9;
        --card: #ffffff;
        --surface-alt: #f1f3f6;
        --border: #e2e8f0;
        --input-border: #64748b;
        --focus-ring: #2563eb;
        --text: #0f172a;
        --muted: #64748b;
        --accent: #111827;
        --accent-text: #ffffff;
        --danger: #dc2626;
        --danger-soft: #fef2f2;
        --waiting-soft: #f1f5f9;
        --success: #047857;
        --danger-bg: #fef2f2;
        --danger-border: #fecaca;
        --danger-text: #991b1b;
        --danger-icon: #b91c1c;
      }
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 12px;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Inter, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    .card {
      width: 100%;
      max-width: 392px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 24px;
      padding: 32px 24px;
      text-align: center;
      box-shadow: 0 20px 50px rgba(15, 23, 42, 0.08);
    }
    .brand {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 10px;
      margin-bottom: 24px;
      font-weight: 700;
      font-size: 16px;
      letter-spacing: -0.01em;
    }
    .brand-icon {
      width: 28px;
      height: 28px;
      border-radius: 999px;
      background: var(--accent);
      color: var(--accent-text);
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .brand-icon svg {
      width: 16px;
      height: 16px;
    }
    .state-badge {
      width: 56px;
      height: 56px;
      border-radius: 999px;
      margin: 0 auto 20px;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .state-badge--waiting {
      background: var(--waiting-soft);
      color: var(--text);
    }
    .state-badge--denied {
      background: var(--danger-soft);
      color: var(--danger);
    }
    .state-badge svg {
      width: 28px;
      height: 28px;
    }
    .spinner {
      animation: ab-spin 1s linear infinite;
    }
    @keyframes ab-spin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
    @media (prefers-reduced-motion: reduce) {
      .spinner { animation: none; }
    }
    h1 {
      margin: 0 0 10px;
      font-size: 20px;
      font-weight: 700;
      letter-spacing: -0.02em;
    }
    p.subtitle {
      margin: 0 auto 24px;
      max-width: 280px;
      font-size: 14px;
      line-height: 1.55;
      color: var(--muted);
    }
    .digits {
      width: 100%;
      max-width: 328px;
      margin: 0 auto 20px;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
    }
    .digit-group {
      display: flex;
      flex: 1 1 0;
      min-width: 0;
      gap: 8px;
    }
    .digit-sep {
      flex: 0 0 auto;
      color: var(--muted);
      font-weight: 700;
      font-size: 18px;
      user-select: none;
    }
    .digit-input {
      flex: 1 1 0;
      min-width: 0;
      width: 100%;
      height: 54px;
      padding: 0;
      border-radius: 12px;
      border: 1.5px solid var(--input-border);
      background: var(--surface-alt);
      color: var(--text);
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 20px;
      font-weight: 700;
      text-align: center;
      font-variant-numeric: tabular-nums;
      transition: border-color 120ms ease, box-shadow 120ms ease;
    }
    .digit-input:focus {
      border-color: var(--focus-ring);
    }
    :focus-visible {
      outline: 2px solid var(--focus-ring);
      outline-offset: 2px;
      box-shadow: 0 0 0 2px var(--card);
    }
    .digit-input:focus-visible,
    .submit-btn:focus-visible,
    .back-link:focus-visible {
      outline: 2px solid var(--focus-ring);
      outline-offset: 2px;
    }
    .secondary-btn:focus-visible {
      outline: 2px solid var(--focus-ring);
      outline-offset: 2px;
    }
    .submit-btn,
    .secondary-btn {
      width: 100%;
      height: 48px;
      border-radius: 12px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      transition: opacity 120ms ease, background-color 120ms ease, border-color 120ms ease;
    }
    .submit-btn {
      border: none;
      background: var(--accent);
      color: var(--accent-text);
    }
    .submit-btn:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    .secondary-btn {
      border: 1.5px solid var(--border);
      background: var(--surface-alt);
      color: var(--text);
    }
    .status {
      min-height: 20px;
      margin-top: 16px;
      font-size: 13px;
      line-height: 1.4;
      color: var(--muted);
    }
    .waiting-status {
      margin-top: 0;
      margin-bottom: 24px;
      font-size: 13px;
      color: var(--muted);
    }
    .status:empty {
      display: none;
    }
    .status[data-tone="error"] {
      display: flex;
      align-items: flex-start;
      gap: 10px;
      text-align: left;
      padding: 10px 14px;
      border-radius: 12px;
      background: var(--danger-bg);
      border: 1px solid var(--danger-border);
      color: var(--danger-text);
      font-size: 12px;
      font-weight: 500;
      line-height: 1.4;
    }
    .status-icon {
      width: 16px;
      height: 16px;
      flex-shrink: 0;
      margin-top: 1px;
      color: var(--danger-icon);
    }
    .status[data-tone="success"] { color: var(--success); }
    .cancel-btn {
      width: 100%;
      height: 40px;
      margin-top: 10px;
      border-radius: 12px;
      border: 1px solid var(--border);
      background: var(--surface-alt);
      color: var(--text);
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      transition: opacity 120ms ease, border-color 120ms ease;
    }
    .cancel-btn:hover {
      border-color: var(--muted);
    }
    .cancel-btn[hidden] {
      display: none;
    }
    .back-link {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 32px;
      min-width: 24px;
      padding: 4px 10px;
      margin-top: 10px;
      border-radius: 6px;
      font-size: 12px;
      font-weight: 500;
      color: var(--muted);
      text-decoration: underline;
      text-underline-offset: 4px;
    }
    @media (max-width: 380px) {
      body {
        padding: 12px;
      }
      .card {
        padding: 24px 16px;
        border-radius: 16px;
      }
      .digits,
      .digit-group {
        gap: 6px;
      }
      .digit-sep {
        font-size: 16px;
      }
      .digit-input {
        height: 48px;
        border-radius: 10px;
        font-size: 20px;
      }
    }
  </style>
</head>
<body>
  <main class="card">
    <header class="brand">
      <span class="brand-icon" aria-hidden="true">
        <svg width="18" height="18" viewBox="120 120 760 760" fill="none" xmlns="http://www.w3.org/2000/svg" focusable="false">
          <path d="M 160 290 C 160 245, 185 225, 225 225 L 425 272 C 455 278, 470 295, 470 325 L 470 435 C 440 448, 412 460, 385 470 L 385 390 C 385 370, 375 358, 355 352 L 270 330 C 250 325, 245 338, 245 358 L 245 642 C 245 662, 250 675, 270 670 L 355 648 C 375 642, 385 630, 385 610 L 385 530 C 412 520, 440 512, 470 510 L 470 675 C 470 705, 455 722, 425 728 L 225 775 C 185 775, 160 755, 160 710 Z" fill="currentColor" />
          <path d="M 840 290 C 840 245, 815 225, 775 225 L 575 272 C 545 278, 530 295, 530 325 L 530 435 C 560 448, 588 460, 615 470 L 615 390 C 615 370, 625 358, 645 352 L 730 330 C 750 325, 755 338, 755 358 L 755 642 C 755 662, 750 675, 730 670 L 645 648 C 625 642, 615 630, 615 610 L 615 530 C 588 520, 560 512, 530 510 L 530 675 C 530 705, 545 722, 575 728 L 775 775 C 815 775, 840 755, 840 710 Z" fill="currentColor" />
        </svg>
      </span>
      <span>AirBridge</span>
    </header>

    <section id="join-entry-view" aria-labelledby="entry-heading">
      <h1 id="entry-heading">Enter 6-digit pairing code</h1>
      <p class="subtitle">Type the 6-digit code shown on the host device to join this local room.</p>
      <form id="join-form" novalidate>
        <div class="digits" role="group" dir="ltr" aria-label="6-digit pairing code">
          <div class="digit-group">
            <input class="digit-input" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="1" autocomplete="one-time-code" aria-label="Digit 1 of 6" data-index="0" autofocus />
            <input class="digit-input" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="1" aria-label="Digit 2 of 6" data-index="1" />
            <input class="digit-input" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="1" aria-label="Digit 3 of 6" data-index="2" />
          </div>
          <span class="digit-sep" aria-hidden="true">-</span>
          <div class="digit-group">
            <input class="digit-input" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="1" aria-label="Digit 4 of 6" data-index="3" />
            <input class="digit-input" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="1" aria-label="Digit 5 of 6" data-index="4" />
            <input class="digit-input" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="1" aria-label="Digit 6 of 6" data-index="5" />
          </div>
        </div>
        <button id="join-submit" class="submit-btn" type="submit" disabled>Join Room</button>
        <div id="join-status" class="status" role="status" aria-live="assertive" aria-atomic="true"></div>
      </form>
    </section>

    <section id="join-waiting-view" aria-labelledby="waiting-heading" hidden>
      <div class="state-badge state-badge--waiting" aria-hidden="true">
        <svg class="spinner" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="2.2" viewBox="0 0 24 24">
          <circle cx="12" cy="12" r="9" stroke-opacity="0.2"></circle>
          <path d="M21 12a9 9 0 0 0-9-9"></path>
        </svg>
      </div>
      <h1 id="waiting-heading">Waiting for host approval</h1>
      <p id="waiting-subtitle" class="subtitle">Code verified. Ask the host to approve your request.</p>
      <div id="waiting-status" class="status waiting-status" role="status" aria-live="polite" aria-atomic="true">Listening for live approval update...</div>
      <button id="join-cancel" class="secondary-btn" type="button">Cancel</button>
    </section>

    <section id="join-denied-view" aria-labelledby="denied-heading" hidden>
      <div class="state-badge state-badge--denied" aria-hidden="true">
        <svg fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" viewBox="0 0 24 24">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>
          <path d="m9.5 9.5 5 5"></path>
          <path d="m14.5 9.5-5 5"></path>
        </svg>
      </div>
      <h1 id="denied-heading">Access denied by host</h1>
      <p id="denied-subtitle" class="subtitle">The host declined the join request. Ask the host for a new 6-digit code to try again.</p>
      <button id="denied-retry" class="submit-btn" type="button">Enter new code</button>
    </section>
    <a class="back-link" href="/">Open AirBridge directly</a>
  </main>
  <script src="/join.js" defer></script>
</body>
</html>`;

const JOIN_PAGE_SCRIPT = `(function () {
  var entryView = document.getElementById('join-entry-view');
  var waitingView = document.getElementById('join-waiting-view');
  var deniedView = document.getElementById('join-denied-view');
  var waitingSubtitle = document.getElementById('waiting-subtitle');
  var waitingStatus = document.getElementById('waiting-status');
  var waitingCancelBtn = document.getElementById('join-cancel');
  var deniedHeading = document.getElementById('denied-heading');
  var deniedSubtitle = document.getElementById('denied-subtitle');
  var deniedRetryBtn = document.getElementById('denied-retry');
  var form = document.getElementById('join-form');
  var inputs = Array.prototype.slice.call(document.querySelectorAll('.digit-input'));
  var submitBtn = document.getElementById('join-submit');
  var statusEl = document.getElementById('join-status');
  var submitting = false;
  var currentView = 'entry';
  var activeDeviceName = '';
  var pollTimer = null;
  var eventSource = null;
  var pollGeneration = 0;

  function setStatus(message, tone) {
    var text = message || '';
    statusEl.textContent = '';
    if (tone) {
      statusEl.setAttribute('data-tone', tone);
    } else {
      statusEl.removeAttribute('data-tone');
    }
    if (!text) {
      statusEl.setAttribute('role', 'status');
      return;
    }
    if (tone === 'error') {
      statusEl.setAttribute('role', 'alert');
      var svgNS = 'http://www.w3.org/2000/svg';
      var icon = document.createElementNS(svgNS, 'svg');
      icon.setAttribute('aria-hidden', 'true');
      icon.setAttribute('class', 'status-icon');
      icon.setAttribute('fill', 'currentColor');
      icon.setAttribute('viewBox', '0 0 20 20');
      var path = document.createElementNS(svgNS, 'path');
      path.setAttribute('fill-rule', 'evenodd');
      path.setAttribute('clip-rule', 'evenodd');
      path.setAttribute('d', 'M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.17 2.625-1.516 2.625H3.72c-1.347 0-2.189-1.458-1.515-2.625L8.485 2.495zM10 5a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 0110 5zm0 9a1 1 0 100-2 1 1 0 000 2z');
      icon.appendChild(path);
      var msgSpan = document.createElement('span');
      msgSpan.textContent = text;
      statusEl.appendChild(icon);
      statusEl.appendChild(msgSpan);
    } else {
      statusEl.setAttribute('role', 'status');
      statusEl.textContent = text;
    }
  }

  function getCode() {
    return inputs.map(function (el) { return el.value.replace(/[^0-9]/g, ''); }).join('');
  }

  function updateButton() {
    submitBtn.disabled = submitting || getCode().length !== 6;
  }

  function inferDeviceName() {
    try {
      var saved = localStorage.getItem('airbridge_device_name');
      if (saved) return saved;
    } catch (e) {}
    var ua = navigator.userAgent || '';
    if (/iPad|iPhone|iPod/.test(ua)) return 'iPhone';
    if (/Android/.test(ua)) return 'Android Device';
    if (/Macintosh/.test(ua)) return 'MacBook';
    if (/Windows/.test(ua)) return 'Windows PC';
    if (/Linux/.test(ua)) return 'Linux Device';
    return 'Colleague Device';
  }

  function getStoredDeviceId() {
    try {
      return localStorage.getItem('airbridge_device_id') || '';
    } catch (e) {
      return '';
    }
  }

  function setInputsDisabled(disabled) {
    inputs.forEach(function (el) { el.disabled = disabled; });
  }

  function stopApprovalWatch() {
    pollGeneration++;
    if (eventSource) {
      try { eventSource.close(); } catch (e) {}
      eventSource = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function showView(nextView, opts) {
    currentView = nextView;
    if (entryView) entryView.hidden = nextView !== 'entry';
    if (waitingView) waitingView.hidden = nextView !== 'waiting';
    if (deniedView) deniedView.hidden = nextView !== 'denied';

    if (nextView === 'waiting') {
      var deviceLabel = (opts && opts.deviceName) || activeDeviceName || inferDeviceName();
      if (waitingSubtitle) {
        waitingSubtitle.textContent = 'Code verified for ' + deviceLabel + '. Ask the host to approve your request.';
      }
      if (waitingStatus) {
        waitingStatus.textContent = (opts && opts.statusText) || 'Waiting for host response...';
      }
    } else if (nextView === 'denied') {
      var deniedDevice = (opts && opts.deviceName) || activeDeviceName || inferDeviceName();
      if (opts && opts.reason === 'expired') {
        if (deniedHeading) deniedHeading.textContent = 'Approval request expired';
        if (deniedSubtitle) {
          deniedSubtitle.textContent = 'The join request from ' + deniedDevice + ' expired before the host responded. Ask the host for a new 6-digit code to try again.';
        }
      } else {
        if (deniedHeading) deniedHeading.textContent = 'Access denied by host';
        if (deniedSubtitle) {
          deniedSubtitle.textContent = 'The host declined the join request from ' + deniedDevice + '. Ask the host for a new 6-digit code to try again.';
        }
      }
      if (deniedRetryBtn) deniedRetryBtn.focus();
    }
  }

  function resetToCodeEntry() {
    stopApprovalWatch();
    submitting = false;
    setInputsDisabled(false);
    inputs.forEach(function (el) { el.value = ''; });
    setStatus('', '');
    updateButton();
    showView('entry');
    if (inputs[0]) inputs[0].focus();
  }

  function handleApprovalResolution(data) {
    if (!data || currentView !== 'waiting') return;
    if (data.approved || data.status === 'approved') {
      stopApprovalWatch();
      if (waitingStatus) waitingStatus.textContent = 'Approved! Entering room...';
      window.location.replace('/');
      return;
    }
    if (data.denied || data.status === 'denied' || data.approved === false) {
      stopApprovalWatch();
      submitting = false;
      showView('denied', { deviceName: activeDeviceName, reason: 'denied' });
      return;
    }
    if (data.expired || data.status === 'expired') {
      stopApprovalWatch();
      submitting = false;
      showView('denied', { deviceName: activeDeviceName, reason: 'expired' });
    }
  }

  function checkApprovalStatusOnce(activeGeneration) {
    if (currentView !== 'waiting' || activeGeneration !== pollGeneration) return;
    var deviceId = getStoredDeviceId();
    var pollHeaders = {};
    if (deviceId) {
      pollHeaders['x-airbridge-device-id'] = deviceId;
    }
    fetch('/api/office/approval-status', {
      credentials: 'same-origin',
      headers: pollHeaders
    })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) {
        if (!data || currentView !== 'waiting' || activeGeneration !== pollGeneration) return;
        if (data.approved || data.status === 'approved') {
          handleApprovalResolution({ status: 'approved', approved: true });
        } else if (data.denied || data.status === 'denied') {
          handleApprovalResolution({ status: 'denied', approved: false });
        } else if (data.expired || data.status === 'expired') {
          handleApprovalResolution({ status: 'expired' });
        }
      })
      .catch(function () {});
  }

  function startApprovalPoll() {
    if (pollTimer || currentView !== 'waiting') return;
    var activeGeneration = pollGeneration;
    if (waitingStatus) waitingStatus.textContent = 'Checking host approval status...';
    checkApprovalStatusOnce(activeGeneration);
    pollTimer = setInterval(function () {
      checkApprovalStatusOnce(activeGeneration);
    }, 2000);
  }

  function startApprovalWatch() {
    stopApprovalWatch();
    if (typeof EventSource !== 'function') {
      startApprovalPoll();
      return;
    }
    try {
      var es = new EventSource('/api/office/pairing-events');
      eventSource = es;
      es.addEventListener('approval_resolved', function (event) {
        if (eventSource !== es || currentView !== 'waiting') return;
        try {
          var payload = JSON.parse(event.data || '{}');
          handleApprovalResolution(payload);
        } catch (e) {}
      });
      es.onerror = function () {
        if (eventSource !== es || currentView !== 'waiting') return;
        try { es.close(); } catch (e) {}
        eventSource = null;
        startApprovalPoll();
      };
    } catch (e) {
      startApprovalPoll();
    }
  }

  function redeemCode(code) {
    if (submitting || code.length !== 6) return;
    stopApprovalWatch();
    submitting = true;
    setInputsDisabled(true);
    updateButton();
    setStatus('Verifying pairing code...', '');

    var deviceId = getStoredDeviceId();
    activeDeviceName = inferDeviceName();
    var headers = { 'Content-Type': 'application/json' };
    if (deviceId) {
      headers['x-airbridge-device-id'] = deviceId;
    }

    fetch('/api/office/redeem-code', {
      method: 'POST',
      credentials: 'same-origin',
      headers: headers,
      body: JSON.stringify({
        code: code,
        deviceId: deviceId || undefined,
        deviceName: activeDeviceName
      })
    })
      .then(function (res) {
        return res.json().catch(function () { return null; }).then(function (data) {
          return { ok: res.ok, status: res.status, data: data };
        });
      })
      .then(function (result) {
        if (result.ok && result.data && result.data.success) {
          try {
            if (result.data.deviceId) {
              localStorage.setItem('airbridge_device_id', result.data.deviceId);
            }
            if (result.data.token) {
              sessionStorage.setItem('airbridge_session_token', result.data.token);
            }
            if (result.data.deviceToken) {
              sessionStorage.setItem('airbridge_device_token', result.data.deviceToken);
            }
          } catch (e) {}

          if (result.data.pendingApproval) {
            showView('waiting', {
              deviceName: activeDeviceName,
              statusText: 'Waiting for host response...'
            });
            startApprovalWatch();
            return;
          }

          setStatus('Connected! Entering room...', 'success');
          window.location.replace('/');
          return;
        }

        submitting = false;
        setInputsDisabled(false);
        setStatus(
          (result.data && result.data.error) || 'Invalid or expired pairing code.',
          'error'
        );
        inputs.forEach(function (el) { el.value = ''; });
        updateButton();
        if (inputs[0]) inputs[0].focus();
      })
      .catch(function () {
        submitting = false;
        setInputsDisabled(false);
        setStatus('Could not reach host. Check Wi-Fi and try again.', 'error');
        updateButton();
      });
  }

  if (waitingCancelBtn) {
    waitingCancelBtn.addEventListener('click', resetToCodeEntry);
  }
  if (deniedRetryBtn) {
    deniedRetryBtn.addEventListener('click', resetToCodeEntry);
  }
  if (window && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', stopApprovalWatch);
    window.addEventListener('beforeunload', stopApprovalWatch);
  }

  function fillFromString(raw, startIndex) {
    var digits = String(raw || '').replace(/[^0-9]/g, '');
    if (!digits) return;
    var cursor = startIndex;
    for (var i = 0; i < digits.length && cursor < inputs.length; i++) {
      inputs[cursor].value = digits.charAt(i);
      cursor++;
    }
    var nextFocus = Math.min(cursor, inputs.length - 1);
    inputs[nextFocus].focus();
    updateButton();
  }

  inputs.forEach(function (input, idx) {
    input.addEventListener('input', function (e) {
      var val = String(e.target.value || '').replace(/[^0-9]/g, '');
      if (val.length > 1) {
        fillFromString(val, idx);
        return;
      }
      e.target.value = val;
      if (val && idx < inputs.length - 1) {
        inputs[idx + 1].focus();
      }
      updateButton();
    });

    input.addEventListener('keydown', function (e) {
      if (e.key === 'Backspace' && !input.value && idx > 0) {
        inputs[idx - 1].value = '';
        inputs[idx - 1].focus();
        updateButton();
      } else if (e.key === 'ArrowLeft' && idx > 0) {
        e.preventDefault();
        inputs[idx - 1].focus();
      } else if (e.key === 'ArrowRight' && idx < inputs.length - 1) {
        e.preventDefault();
        inputs[idx + 1].focus();
      }
    });

    input.addEventListener('paste', function (e) {
      var text = (e.clipboardData || window.clipboardData).getData('text');
      if (text) {
        e.preventDefault();
        fillFromString(text, idx);
      }
    });
  });

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var code = getCode();
    if (code.length === 6) {
      redeemCode(code);
    }
  });
})();`;

const publicDir =
  process.env.AIRBRIDGE_PUBLIC_DIR || path.join(__dirname, 'public');

app.get('/join', apiLimiter, (req, res) => {
  if (!extractVerifiedDeviceToken(req)) {
    const assignedId = generateDeviceId();
    setDeviceIdentityCookie(res, issueDeviceToken(assignedId));
  }
  res.setHeader(
    'Cache-Control',
    'no-store, no-cache, must-revalidate, private',
  );
  const publicIndexPath = path.join(publicDir, 'index.html');
  if (fs.existsSync(publicIndexPath)) {
    return res.sendFile('index.html', { root: path.resolve(publicDir) });
  }
  return res.type('text/html; charset=utf-8').send(JOIN_PAGE_HTML);
});

app.get('/join.js', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.type('application/javascript; charset=utf-8').send(JOIN_PAGE_SCRIPT);
});

// Serve frontend in production (static build)
if (fs.existsSync(publicDir)) {
  const resolvedPublicDir = path.resolve(publicDir);
  const resolvedAssetsDir = path.join(resolvedPublicDir, 'assets');
  const noCacheStaticFiles = new Set([
    'index.html',
    'sw.js',
    'boot.js',
    'manifest.webmanifest',
  ]);
  const setStaticAssetCacheHeaders = (res, filePath) => {
    const relativeToAssets = path.relative(resolvedAssetsDir, filePath);
    if (
      relativeToAssets &&
      !relativeToAssets.startsWith('..') &&
      !path.isAbsolute(relativeToAssets)
    ) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return;
    }
    const relativeToPublic = path.relative(resolvedPublicDir, filePath);
    if (noCacheStaticFiles.has(relativeToPublic)) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  };

  app.use((req, res, next) => {
    if (
      req.method === 'GET' &&
      !req.path.startsWith('/api') &&
      !extractVerifiedDeviceToken(req)
    ) {
      const assignedId = generateDeviceId();
      setDeviceIdentityCookie(res, issueDeviceToken(assignedId));
    }
    next();
  });
  app.use(
    express.static(publicDir, {
      setHeaders: setStaticAssetCacheHeaders,
    }),
  );
  app.use((req, res, next) => {
    if (req.method === 'GET' && !req.path.startsWith('/api')) {
      if (req.path.startsWith('/sw-download/')) {
        return res
          .status(404)
          .type('text/plain')
          .send('Service worker download stream unavailable');
      }
      res.setHeader('Cache-Control', 'no-cache');
      return res.sendFile('index.html', {
        root: path.resolve(publicDir),
        cacheControl: false,
      });
    }
    next();
  });
}

// Global Express error handler
app.use((err, req, res, _next) => {
  if (
    err &&
    (err.status === 403 ||
      err.status === 410 ||
      err.status === 400 ||
      err.status === 413)
  ) {
    return res.status(err.status).json({ error: err.message });
  }
  if (
    err &&
    (err.message === 'Request aborted' ||
      err.code === 'ECONNRESET' ||
      err.type === 'request.aborted')
  ) {
    return res.status(499).end();
  }
  console.error('[Express Error]', err);
  if (!res.headersSent) {
    res.status(500).json({ error: err?.message || 'Server error' });
  }
});

// Graceful shutdown helper
let isShuttingDown = false;
function gracefulShutdown(exitCode = 1) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log('[AirBridge Server] Initiating clean shutdown...');
  try {
    trayController.stop();
  } catch {}
  // Force exit if close or flush hangs
  setTimeout(() => {
    process.exit(exitCode);
  }, 3000).unref();

  const flushAndExit = () => {
    try {
      removeHostRuntimeToken({
        appDataDir: stateStore.appDataDir,
        port: activeHttpPort,
        pid: process.pid,
      });
    } catch {}
    Promise.resolve()
      .then(() =>
        Promise.all([
          stateStore.flush(),
          typeof filesRouter?.flushDigestCache === 'function'
            ? filesRouter.flushDigestCache()
            : Promise.resolve(),
          flushLockouts(),
        ]),
      )
      .catch((err) => {
        console.error(
          '[AirBridge Server] Error flushing state store during shutdown:',
          err && err.message ? err.message : err,
        );
      })
      .finally(() => {
        process.exit(exitCode);
      });
  };

  try {
    if (server.listening) {
      server.close(() => {
        console.log('[AirBridge Server] HTTP server closed.');
        flushAndExit();
      });
    } else {
      flushAndExit();
    }
  } catch {
    flushAndExit();
  }
}

// Global safety guards: Do NOT swallow arbitrary errors and run in zombie state!
process.on('uncaughtException', (err) => {
  console.error('[AirBridge Server] Fatal Uncaught Exception:', err);
  gracefulShutdown(1);
});

process.on('unhandledRejection', (reason) => {
  console.error('[AirBridge Server] Fatal Unhandled Rejection:', reason);
  gracefulShutdown(1);
});

function failToStart(err) {
  if (serverLifecycle.isRebinding()) {
    return;
  }
  if (err && err.code === 'EADDRINUSE') {
    const req = http.get(`http://localhost:${PORT}/api/info`, (res) => {
      let raw = '';
      res.on('data', (chunk) => {
        raw += chunk;
      });
      res.on('end', () => {
        try {
          const info = JSON.parse(raw);
          const localUrl = `http://localhost:${PORT}`;
          const mobileUrl = info.url || `http://${info.primaryIp}:${PORT}`;
          const defaultUrl =
            info.primaryIp && info.primaryIp !== '127.0.0.1'
              ? mobileUrl
              : localUrl;
          console.log(
            '\n============================================================',
          );
          console.log(
            '   AirBridge is ALREADY running in the background!          ',
          );
          console.log(
            '============================================================',
          );
          console.log(`\n  Default (LAN IP):        ${defaultUrl}`);
          console.log(
            `  Localhost (${isMac ? 'macOS' : isWindows ? 'Windows' : 'Linux'}): ${localUrl}`,
          );
          console.log(
            `  Save Directory:          ${info.downloadsDir || '~/Downloads/AirBridge'}\n`,
          );
          if (!serverCliFlags.hidden) {
            console.log('  Opening AirBridge in your browser now...\n');
          }
          console.log(
            '============================================================\n',
          );

          if (!serverCliFlags.hidden) {
            openBrowserUrl(defaultUrl);
          }
          process.exit(0);
        } catch {
          console.error(
            `\n[AirBridge Error] Port ${PORT} is already in use by another application.\n`,
          );
          process.exit(1);
        }
      });
    });
    req.on('error', () => {
      console.error(
        `\n[AirBridge Error] Port ${PORT} is already in use by another application.`,
      );
      console.error(`To use another port, run: PORT=5051 npm start\n`);
      process.exit(1);
    });
    return;
  }
  console.error(
    `[AirBridge Server] Failed to start on port ${PORT}:`,
    err && err.message ? err.message : err,
  );
  process.exit(1);
}

server.on('listening', () => {
  const addr = server.address();
  if (addr && typeof addr === 'object' && addr.port) {
    activeHttpPort = addr.port;
    setAllowedOriginPorts({
      httpPort: activeHttpPort,
      httpsPort: activeHttpsPort,
    });
    try {
      writeHostRuntimeToken({
        appDataDir: stateStore.appDataDir,
        port: activeHttpPort,
        token: BOOT_HOST_SECRET,
        pid: process.pid,
      });
      writtenRuntimeTokenPort = activeHttpPort;
    } catch {}
  }
});

server.on('close', () => {
  if (serverLifecycle.isRebinding()) {
    return;
  }
  mdnsResponder.stop().catch(() => {});
  if (writtenRuntimeTokenPort !== null) {
    try {
      removeHostRuntimeToken({
        appDataDir: stateStore.appDataDir,
        port: writtenRuntimeTokenPort,
        pid: process.pid,
      });
    } catch {}
    writtenRuntimeTokenPort = null;
  }
});

server.on('error', failToStart);

// Start Server if invoked directly or from standalone SEA entry
if (require.main === module || process.env.AIRBRIDGE_STANDALONE === '1') {
  let shuttingDown = false;
  const handleShutdownSignal = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      trayController.stop();
    } catch {}
    if (autoUpdateTimer) {
      clearTimeout(autoUpdateTimer);
      autoUpdateTimer = null;
    }
    try {
      autoUpdater.stop();
    } catch {}
    if (osClipboardPoller) {
      osClipboardPoller.stop();
    }
    if (osMediaPoller) {
      osMediaPoller.stop();
    }
    try {
      getOsInputController().shutdown();
    } catch {}
    const forceExit = setTimeout(() => process.exit(0), 1500);
    forceExit.unref?.();
    Promise.resolve(mdnsResponder.stop())
      .catch(() => {})
      .finally(() => {
        try {
          httpsServer?.close();
        } catch {}
        try {
          server.close(() => process.exit(0));
        } catch {
          process.exit(0);
        }
      });
  };
  process.once('SIGINT', handleShutdownSignal);
  process.once('SIGTERM', handleShutdownSignal);

  try {
    server.listen(PORT, '0.0.0.0', () => {
      const net = getNetworkIps();
      mdnsResponder.start();
      const localHostname = mdnsResponder.localHostname;
      const allIpAddrs = [
        net.primaryIp,
        ...(net.allIps || []).map((a) => a.address),
      ].filter(Boolean);
      const creds = !HTTPS_ENABLED ? null : ensureSelfSignedCert(allIpAddrs);
      const tlsStatus = HTTPS_ENABLED ? getTlsStatus() : null;
      if (creds && tlsStatus?.generator === 'in_process_fallback') {
        console.log(
          `  TLS Certificate:         Generated via in-process Node.js fallback (${tlsStatus.fallbackReason || 'openssl unavailable'})`,
        );
      } else if (HTTPS_ENABLED && !creds) {
        console.warn(
          `[TLS] HTTPS could not start: ${tlsStatus?.errorCode || 'TLS_CERT_GENERATION_FAILED'} - ${tlsStatus?.errorMessage || 'Failed to initialize self-signed TLS certificate'}. Continuing on HTTP only.`,
        );
      }
      if (creds && REQUESTED_HTTPS_PORT > 0 && REQUESTED_HTTPS_PORT <= 65535) {
        try {
          httpsServer = createConfiguredHttpsServer({
            app,
            creds,
            handleUpgradeRequest,
          });
          httpsServer.on('error', (httpsErr) => {
            console.warn(
              `[TLS] HTTPS listener failed on port ${REQUESTED_HTTPS_PORT}: ${httpsErr && httpsErr.code ? httpsErr.code : 'UNKNOWN'} - ${httpsErr && httpsErr.message ? httpsErr.message : String(httpsErr)}`,
            );
            activeHttpsPort = null;
            setAllowedOriginPorts({
              httpPort: activeHttpPort,
              httpsPort: null,
            });
          });
          httpsServer.listen(REQUESTED_HTTPS_PORT, '0.0.0.0', () => {
            const httpsAddr = httpsServer.address();
            activeHttpsPort =
              httpsAddr && typeof httpsAddr === 'object' && httpsAddr.port
                ? httpsAddr.port
                : REQUESTED_HTTPS_PORT;
            setAllowedOriginPorts({
              httpPort: activeHttpPort,
              httpsPort: activeHttpsPort,
            });
            mdnsResponder.refresh();
            console.log(
              `  Secure HTTPS URL:        https://${net.primaryIp}:${activeHttpsPort}`,
            );
            if (localHostname) {
              console.log(
                `  Secure mDNS URL:         https://${localHostname}:${activeHttpsPort}`,
              );
            }
          });
        } catch (httpsErr) {
          console.warn(
            `[TLS] HTTPS could not start on port ${REQUESTED_HTTPS_PORT}: ${httpsErr && httpsErr.code ? httpsErr.code : 'UNKNOWN'} - ${httpsErr && httpsErr.message ? httpsErr.message : String(httpsErr)}`,
          );
          activeHttpsPort = null;
          setAllowedOriginPorts({ httpPort: activeHttpPort, httpsPort: null });
        }
      }

      const publicUrl = getPublicUrl();
      const advertisedHttpsPort =
        HTTPS_ENABLED && REQUESTED_HTTPS_PORT ? REQUESTED_HTTPS_PORT : null;
      const primaryUrl = advertisedHttpsPort
        ? `https://${net.primaryIp}:${advertisedHttpsPort}`
        : `http://${net.primaryIp}:${PORT}`;
      const mdnsUrl = localHostname
        ? advertisedHttpsPort
          ? `https://${localHostname}:${advertisedHttpsPort}`
          : `http://${localHostname}:${PORT}`
        : null;
      const localUrl = advertisedHttpsPort
        ? `https://localhost:${advertisedHttpsPort}`
        : `http://localhost:${PORT}`;
      const defaultUrl =
        publicUrl ||
        (net.primaryIp && net.primaryIp !== '127.0.0.1'
          ? primaryUrl
          : localUrl);
      const hostPlatform = isWindows ? 'Windows' : isMac ? 'macOS' : 'Linux';

      console.log(
        '\n============================================================',
      );
      console.log(
        '   AirBridge: Multi-Device LAN & Office Connection Running  ',
      );
      console.log(
        '============================================================',
      );
      if (publicUrl) {
        console.log(`\n  Public URL:              ${publicUrl}`);
        console.log(`  Container/LAN IP:        ${primaryUrl}`);
      } else {
        console.log(`\n  Default (LAN IP):        ${defaultUrl}`);
      }
      console.log(`  Localhost (${hostPlatform}): ${localUrl}`);
      if (mdnsUrl) {
        console.log(`  Stable .local URL:       ${mdnsUrl}`);
      }
      console.log(`  Save Directory:          ${getUploadsDir()}\n`);
      console.log('  Scan this QR Code with your phone camera to connect:\n');

      qrcodeTerminal.generate(defaultUrl, { small: true });

      console.log(
        '\n============================================================\n',
      );

      if (isMac) {
        void migrateLegacyMacLaunchAgent().catch(() => {});
      }

      trayController.start();

      if (!serverCliFlags.autoOpenDisabled) {
        openBrowserUrl(defaultUrl);
      }

      if (isStandaloneSea() && !isAutoUpdateWorkerArgv(process.argv)) {
        autoUpdateTimer = setTimeout(() => {
          autoUpdateTimer = null;
          void autoUpdater.checkAndUpdate();
        }, 3000);
        autoUpdateTimer.unref?.();
      }
    });
  } catch (err) {
    failToStart(err);
  }
}

module.exports = {
  app,
  get server() {
    return server;
  },
  broadcast,
  broadcastFilesUploaded,
  stateStore,
  BOOT_HOST_SECRET,
  get UPLOADS_DIR() {
    return getUploadsDir();
  },
  ensureSelfSignedCert,
  createOsClipboardPoller,
};
