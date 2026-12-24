const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');

const DEFAULT_REPO = 'ursishant/airbridge';
const ALLOWED_UPDATE_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);
const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 256 * 1024;
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 10000;
const METADATA_TIMEOUT_MS = 5000;
const DEFAULT_WORKER_TIMEOUT_MS = 120000;
const WORKER_KILL_GRACE_MS = 2000;
const MAX_WORKER_STDOUT_BUFFER = 64 * 1024;

const INTERNAL_WORKER_FLAG = '--internal-auto-update-worker';
const WORKER_CONFIG_ENV = 'AIRBRIDGE_UPDATE_WORKER_CONFIG';
const WORKER_EVENT_PREFIX = '__AIRBRIDGE_UPDATE_EVENT__:';

const WINDOWS_LOCK_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const WINDOWS_SWAP_RETRY_DELAYS_MS = [50, 100, 200];

const ALLOWED_STATUS_VALUES = new Set([
  'idle',
  'disabled',
  'unsupported',
  'checking',
  'up_to_date',
  'available',
  'downloading',
  'ready',
  'error',
]);

const TARGET_MAP = {
  'darwin-arm64': { ext: '.tar.xz', binName: 'AirBridge-macos-arm64' },
  'darwin-x64': { ext: '.tar.xz', binName: 'AirBridge-macos-x64' },
  'linux-x64': { ext: '.tar.xz', binName: 'AirBridge-linux-x64' },
  'win32-x64': { ext: '.zip', binName: 'AirBridge-windows-x64.exe' },
};

function isStandaloneSea() {
  try {
    const sea = require('node:sea');
    return Boolean(sea && typeof sea.isSea === 'function' && sea.isSea());
  } catch {
    return false;
  }
}

function isAutoUpdateWorkerArgv(argv = process.argv) {
  return Array.isArray(argv) && argv.includes(INTERNAL_WORKER_FLAG);
}

function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/^v/, '');
  const match = cleaned.match(
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/,
  );
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || '',
  };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  if (pa.prerelease === pb.prerelease) return 0;
  return pa.prerelease > pb.prerelease ? 1 : -1;
}

function resolvePlatformTarget(
  platform = process.platform,
  arch = process.arch,
) {
  const key = `${platform}-${arch}`;
  const spec = TARGET_MAP[key];
  if (!spec) return null;
  const label =
    platform === 'darwin'
      ? `macos-${arch}`
      : platform === 'win32'
        ? `windows-${arch}`
        : `${platform}-${arch}`;
  return { label, ext: spec.ext, binName: spec.binName };
}

function resolvePlatformAssetName(
  version,
  platform = process.platform,
  arch = process.arch,
) {
  const parsed = parseSemver(version);
  const target = resolvePlatformTarget(platform, arch);
  if (!parsed || !target) return null;
  const cleanVer = String(version).trim().replace(/^v/, '');
  return `AirBridge-v${cleanVer}-${target.label}${target.ext}`;
}

function isAllowedDownloadUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    return ALLOWED_UPDATE_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function buildReleasesBaseUrl(repo = DEFAULT_REPO) {
  const safeRepo =
    typeof repo === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)
      ? repo
      : DEFAULT_REPO;
  return `https://github.com/${safeRepo}/releases`;
}

function isAllowedReleaseNotesUrl(rawUrl, repo = DEFAULT_REPO) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  const safeRepo =
    typeof repo === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)
      ? repo
      : DEFAULT_REPO;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.hostname.toLowerCase() !== 'github.com') return false;
    const expectedBase = `/${safeRepo}/releases`;
    return (
      parsed.pathname === expectedBase ||
      parsed.pathname.startsWith(`${expectedBase}/`)
    );
  } catch {
    return false;
  }
}

function resolveReleaseNotesUrl(rawUrl, version, repo = DEFAULT_REPO) {
  if (isAllowedReleaseNotesUrl(rawUrl, repo)) {
    return rawUrl;
  }
  const baseUrl = buildReleasesBaseUrl(repo);
  const parsed = parseSemver(version);
  if (parsed) {
    const cleanVer = String(version).trim().replace(/^v/, '');
    return `${baseUrl}/tag/v${cleanVer}`;
  }
  return baseUrl;
}

function parseSha256Sums(text) {
  const map = new Map();
  if (typeof text !== 'string') return map;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (!match) continue;
    const digest = match[1].toLowerCase();
    const filename = path.basename(match[2].trim());
    if (filename) {
      map.set(filename, digest);
    }
  }
  return map;
}

function cleanupOldBinary(execPath = process.execPath) {
  if (!execPath || typeof execPath !== 'string') return false;
  const oldPath = `${execPath}.old`;
  let removed = false;
  try {
    if (fs.existsSync(oldPath)) {
      fs.unlinkSync(oldPath);
      removed = true;
    }
  } catch {}
  try {
    const dir = path.dirname(execPath);
    const prefix = `${path.basename(execPath)}.old.`;
    for (const entry of fs.readdirSync(dir)) {
      if (entry.startsWith(prefix)) {
        try {
          fs.unlinkSync(path.join(dir, entry));
          removed = true;
        } catch {}
      }
    }
  } catch {}
  return removed;
}

async function cleanupOldBinaryAsync(
  execPath = process.execPath,
  fsPromises = fs.promises,
) {
  if (!execPath || typeof execPath !== 'string') return false;
  const oldPath = `${execPath}.old`;
  let removed = false;
  try {
    await fsPromises.unlink(oldPath);
    removed = true;
  } catch {}
  try {
    const dir = path.dirname(execPath);
    const prefix = `${path.basename(execPath)}.old.`;
    const entries = await fsPromises.readdir(dir);
    for (const entry of entries) {
      if (entry.startsWith(prefix)) {
        try {
          await fsPromises.unlink(path.join(dir, entry));
          removed = true;
        } catch {}
      }
    }
  } catch {}
  return removed;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function renameWithRetry(
  src,
  dest,
  fsPromises = fs.promises,
  retryDelays = WINDOWS_SWAP_RETRY_DELAYS_MS,
) {
  let attempt = 0;
  while (true) {
    try {
      await fsPromises.rename(src, dest);
      return;
    } catch (err) {
      if (
        attempt < retryDelays.length &&
        err &&
        WINDOWS_LOCK_ERROR_CODES.has(err.code)
      ) {
        await sleep(retryDelays[attempt]);
        attempt += 1;
        continue;
      }
      throw err;
    }
  }
}

async function swapWindowsBinary(execPath, stagedPath, options = {}) {
  const fsPromises = options.fsPromises || fs.promises;
  const retryDelays = options.retryDelays || WINDOWS_SWAP_RETRY_DELAYS_MS;

  await cleanupOldBinaryAsync(execPath, fsPromises);

  let backupPath = `${execPath}.old`;
  try {
    await fsPromises.lstat(backupPath);
    // Existing .old is still present (e.g. locked by another handle); use a unique backup path
    backupPath = `${execPath}.old.${process.pid}.${Date.now()}`;
  } catch {}

  await renameWithRetry(execPath, backupPath, fsPromises, retryDelays);
  try {
    await renameWithRetry(stagedPath, execPath, fsPromises, retryDelays);
  } catch (err) {
    try {
      await renameWithRetry(backupPath, execPath, fsPromises, retryDelays);
    } catch {}
    throw err;
  }
}

async function fetchWithAllowedRedirects(
  url,
  headers,
  timeoutMs,
  fetchImpl,
  redirectsLeft = MAX_REDIRECTS,
) {
  if (!isAllowedDownloadUrl(url)) {
    throw new Error('Disallowed update URL');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: controller.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location || redirectsLeft <= 0) {
        throw new Error('Too many redirects while checking for updates');
      }
      const nextUrl = new URL(location, url).toString();
      return fetchWithAllowedRedirects(
        nextUrl,
        headers,
        timeoutMs,
        fetchImpl,
        redirectsLeft - 1,
      );
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}

async function readBoundedBuffer(res, maxBytes) {
  const contentLength = Number(res.headers.get('content-length') || '0');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error('Update payload exceeds maximum allowed size');
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error('Update payload exceeds maximum allowed size');
    }
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = Buffer.from(value);
    total += chunk.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error('Update payload exceeds maximum allowed size');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

async function writeAndHashChunk(fileHandle, hash, chunk) {
  for (let offset = 0; offset < chunk.length; offset += STREAM_CHUNK_BYTES) {
    const slice =
      offset === 0 && chunk.length <= STREAM_CHUNK_BYTES
        ? chunk
        : chunk.subarray(offset, offset + STREAM_CHUNK_BYTES);
    hash.update(slice);
    let written = 0;
    while (written < slice.length) {
      const { bytesWritten } = await fileHandle.write(
        slice,
        written,
        slice.length - written,
      );
      if (bytesWritten <= 0) {
        throw new Error('Failed to write update archive');
      }
      written += bytesWritten;
    }
  }
}

async function downloadToFileWithSha256(res, destPath, maxBytes) {
  const contentLength = Number(res.headers?.get?.('content-length') || '0');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    if (res.body && typeof res.body.cancel === 'function') {
      await res.body.cancel().catch(() => {});
    }
    throw new Error('Update payload exceeds maximum allowed size');
  }

  const hash = crypto.createHash('sha256');
  const fileHandle = await fs.promises.open(destPath, 'w');
  let reader = null;
  let doneReading = false;
  try {
    if (!res.body || typeof res.body.getReader !== 'function') {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) {
        throw new Error('Update payload exceeds maximum allowed size');
      }
      await writeAndHashChunk(fileHandle, hash, buf);
      return hash.digest('hex');
    }

    reader = res.body.getReader();
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        doneReading = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      const chunk = Buffer.isBuffer(value)
        ? value
        : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      total += chunk.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        doneReading = true;
        throw new Error('Update payload exceeds maximum allowed size');
      }
      await writeAndHashChunk(fileHandle, hash, chunk);
    }
    return hash.digest('hex');
  } catch (err) {
    if (reader && !doneReading) {
      await reader.cancel().catch(() => {});
    }
    throw err;
  } finally {
    await fileHandle.close().catch(() => {});
  }
}

function runExecFile(cmd, args, options, execFileImpl) {
  return new Promise((resolve, reject) => {
    execFileImpl(cmd, args, options, (err) => {
      if (err) return reject(err);
      return resolve();
    });
  });
}

function applyStatusPatch(state, patch) {
  if (!patch || typeof patch !== 'object') return;
  if (
    typeof patch.status === 'string' &&
    ALLOWED_STATUS_VALUES.has(patch.status)
  ) {
    state.status = patch.status;
  }
  if (patch.checkedAt === null || typeof patch.checkedAt === 'string') {
    state.checkedAt = patch.checkedAt;
  }
  if (patch.latestVersion === null || typeof patch.latestVersion === 'string') {
    state.latestVersion = patch.latestVersion;
  }
  if (patch.assetName === null || typeof patch.assetName === 'string') {
    state.assetName = patch.assetName;
  }
  if (
    patch.downloadedVersion === null ||
    typeof patch.downloadedVersion === 'string'
  ) {
    state.downloadedVersion = patch.downloadedVersion;
  }
  if (typeof patch.releaseUrl === 'string') {
    state.releaseUrl = patch.releaseUrl;
  }
}

async function runUpdatePipeline(config, callbacks = {}) {
  const {
    currentVersion,
    repo,
    execPath,
    platform,
    arch,
    env = process.env,
    fetchImpl = globalThis.fetch,
    execFileImpl = execFile,
    deferWindowsSwap = false,
    canDownload = true,
    previousStatus = 'idle',
    downloadedVersion = null,
  } = config;

  const onStatus =
    typeof callbacks.onStatus === 'function' ? callbacks.onStatus : () => {};
  const onLog =
    typeof callbacks.onLog === 'function' ? callbacks.onLog : () => {};
  const onWindowsStaged =
    typeof callbacks.onWindowsStaged === 'function'
      ? callbacks.onWindowsStaged
      : null;

  if (typeof fetchImpl !== 'function') {
    return;
  }

  const target = resolvePlatformTarget(platform, arch);
  if (canDownload && !target) {
    onStatus({ status: 'unsupported' });
    return;
  }

  onStatus({
    status: 'checking',
    checkedAt: new Date().toISOString(),
  });

  let tempDir = null;
  try {
    const apiUrl = `https://api.github.com/repos/${repo}/releases/latest`;
    const headers = {
      Accept: 'application/vnd.github+json',
      'User-Agent': `AirBridge/${currentVersion}`,
    };
    const releaseRes = await fetchWithAllowedRedirects(
      apiUrl,
      headers,
      METADATA_TIMEOUT_MS,
      fetchImpl,
    );
    if (!releaseRes.ok) {
      onStatus({ status: previousStatus === 'ready' ? 'ready' : 'idle' });
      return;
    }
    const releaseData = JSON.parse(
      (await readBoundedBuffer(releaseRes, MAX_METADATA_BYTES)).toString(
        'utf8',
      ),
    );
    const rawTag =
      typeof releaseData?.tag_name === 'string' ? releaseData.tag_name : '';
    const latestVersion = rawTag.trim().replace(/^v/, '');
    if (!parseSemver(latestVersion)) {
      onStatus({ status: previousStatus === 'ready' ? 'ready' : 'idle' });
      return;
    }
    const releaseUrl = resolveReleaseNotesUrl(
      releaseData?.html_url,
      latestVersion,
      repo,
    );
    onStatus({ latestVersion, releaseUrl });

    if (compareSemver(latestVersion, currentVersion) <= 0) {
      onStatus({ status: 'up_to_date', latestVersion, releaseUrl });
      return;
    }

    if (
      downloadedVersion &&
      compareSemver(latestVersion, downloadedVersion) <= 0
    ) {
      onStatus({ status: 'ready', latestVersion, releaseUrl });
      return;
    }

    if (!canDownload) {
      onStatus({ status: 'available', latestVersion, releaseUrl });
      return;
    }

    const assetName = resolvePlatformAssetName(latestVersion, platform, arch);
    onStatus({ assetName });
    const assets = Array.isArray(releaseData?.assets) ? releaseData.assets : [];
    const archiveAsset = assets.find((entry) => entry?.name === assetName);
    const sumsAsset = assets.find((entry) => entry?.name === 'SHA256SUMS.txt');
    if (!archiveAsset || !sumsAsset) {
      onStatus({ status: 'available', latestVersion, assetName });
      return;
    }

    const archiveUrl = archiveAsset.browser_download_url;
    const sumsUrl = sumsAsset.browser_download_url;
    if (!isAllowedDownloadUrl(archiveUrl) || !isAllowedDownloadUrl(sumsUrl)) {
      throw new Error('Release asset URL failed origin verification');
    }

    onStatus({ status: 'downloading', latestVersion, assetName });
    const sumsRes = await fetchWithAllowedRedirects(
      sumsUrl,
      headers,
      METADATA_TIMEOUT_MS,
      fetchImpl,
    );
    if (!sumsRes.ok) {
      throw new Error(`Checksum download failed (HTTP ${sumsRes.status})`);
    }
    const sumsText = (
      await readBoundedBuffer(sumsRes, MAX_METADATA_BYTES)
    ).toString('utf8');
    const expectedDigest = parseSha256Sums(sumsText).get(assetName);
    if (!expectedDigest) {
      throw new Error('Missing SHA-256 entry for platform archive');
    }

    const archiveRes = await fetchWithAllowedRedirects(
      archiveUrl,
      headers,
      REQUEST_TIMEOUT_MS,
      fetchImpl,
    );
    if (!archiveRes.ok) {
      throw new Error(`Update download failed (HTTP ${archiveRes.status})`);
    }

    tempDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'airbridge-update-'),
    );
    const archivePath = path.join(tempDir, assetName);
    const actualDigest = await downloadToFileWithSha256(
      archiveRes,
      archivePath,
      MAX_DOWNLOAD_BYTES,
    );
    if (actualDigest !== expectedDigest) {
      throw new Error('SHA-256 verification failed for downloaded update');
    }

    const extractDir = path.join(tempDir, 'extract');
    await fs.promises.mkdir(extractDir, { recursive: true });

    if (target.ext === '.tar.xz') {
      await runExecFile(
        'tar',
        ['-xJf', archivePath, '-C', extractDir],
        { timeout: 30000 },
        execFileImpl,
      );
    } else {
      await runExecFile(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Expand-Archive -LiteralPath $env:AB_ARCHIVE -DestinationPath $env:AB_DEST -Force',
        ],
        {
          timeout: 30000,
          env: {
            ...env,
            AB_ARCHIVE: archivePath,
            AB_DEST: extractDir,
          },
        },
        execFileImpl,
      );
    }

    const extractedBin = path.join(extractDir, target.binName);
    const stat = await fs.promises.lstat(extractedBin);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error('Extracted update binary is invalid');
    }

    const stagedPath = `${execPath}.new`;
    await fs.promises.copyFile(extractedBin, stagedPath);
    if (platform !== 'win32') {
      await fs.promises.chmod(stagedPath, 0o755);
      await fs.promises.rename(stagedPath, execPath);
      onStatus({ downloadedVersion: latestVersion, status: 'ready' });
      onLog(
        'log',
        `[AirBridge Update] Installed v${latestVersion}. Restart AirBridge to use the new version.`,
      );
    } else if (deferWindowsSwap && onWindowsStaged) {
      onWindowsStaged({ stagedPath, version: latestVersion });
    } else {
      try {
        await swapWindowsBinary(execPath, stagedPath);
      } catch (swapErr) {
        await fs.promises.rm(stagedPath, { force: true }).catch(() => {});
        throw swapErr;
      }
      onStatus({ downloadedVersion: latestVersion, status: 'ready' });
      onLog(
        'log',
        `[AirBridge Update] Installed v${latestVersion}. Restart AirBridge to use the new version.`,
      );
    }
  } catch (err) {
    onStatus({ status: previousStatus === 'ready' ? 'ready' : 'error' });
    if (env.AIRBRIDGE_DEBUG_UPDATE === '1') {
      onLog(
        'warn',
        `[AirBridge Update] Update check skipped: ${err && err.message ? err.message : err}`,
      );
    }
  } finally {
    if (tempDir) {
      try {
        await fs.promises.rm(tempDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

function emitWorkerEvent(stdout, event) {
  if (!stdout || typeof stdout.write !== 'function') return;
  stdout.write(`${WORKER_EVENT_PREFIX}${JSON.stringify(event)}\n`);
}

async function runAutoUpdaterWorker(options = {}) {
  const env = options.env || process.env;
  const stdout = options.stdout || process.stdout;
  let rawConfig = options.config;
  if (!rawConfig) {
    const serialized = env[WORKER_CONFIG_ENV];
    if (typeof serialized !== 'string' || !serialized.trim()) {
      emitWorkerEvent(stdout, { type: 'status', patch: { status: 'error' } });
      return 1;
    }
    try {
      rawConfig = JSON.parse(serialized);
    } catch {
      emitWorkerEvent(stdout, { type: 'status', patch: { status: 'error' } });
      return 1;
    }
  }

  const config = {
    currentVersion: String(rawConfig.currentVersion || '1.0.0')
      .trim()
      .replace(/^v/, ''),
    repo:
      typeof rawConfig.repo === 'string' && rawConfig.repo.trim()
        ? rawConfig.repo.trim()
        : DEFAULT_REPO,
    execPath:
      typeof rawConfig.execPath === 'string' && rawConfig.execPath
        ? rawConfig.execPath
        : process.execPath,
    platform:
      typeof rawConfig.platform === 'string' && rawConfig.platform
        ? rawConfig.platform
        : process.platform,
    arch:
      typeof rawConfig.arch === 'string' && rawConfig.arch
        ? rawConfig.arch
        : process.arch,
    env,
    fetchImpl: options.fetchImpl || globalThis.fetch,
    execFileImpl: options.execFileImpl || execFile,
    deferWindowsSwap: (rawConfig.platform || process.platform) === 'win32',
    canDownload: rawConfig.canDownload !== false,
    previousStatus:
      typeof rawConfig.previousStatus === 'string'
        ? rawConfig.previousStatus
        : 'idle',
    downloadedVersion:
      typeof rawConfig.downloadedVersion === 'string'
        ? rawConfig.downloadedVersion
        : null,
  };

  await runUpdatePipeline(config, {
    onStatus(patch) {
      emitWorkerEvent(stdout, { type: 'status', patch });
    },
    onLog(level, message) {
      emitWorkerEvent(stdout, { type: 'log', level, message });
    },
    onWindowsStaged({ stagedPath, version }) {
      emitWorkerEvent(stdout, { type: 'staged', stagedPath, version });
    },
  });

  return 0;
}

function createAutoUpdater(options = {}) {
  const currentVersion = String(options.currentVersion || '1.0.0')
    .trim()
    .replace(/^v/, '');
  const repo = options.repo || DEFAULT_REPO;
  const execPath = options.execPath || process.execPath;
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const env = options.env || process.env;
  const argv = options.argv || process.argv;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const execFileImpl = options.execFileImpl || execFile;
  const spawnImpl = options.spawnImpl || spawn;
  const logger = options.logger || console;
  const workerExecPath = options.workerExecPath || execPath;
  const workerArgs = Array.isArray(options.workerArgs)
    ? options.workerArgs
    : [INTERNAL_WORKER_FLAG];
  const workerTimeoutMs =
    typeof options.workerTimeoutMs === 'number' && options.workerTimeoutMs > 0
      ? options.workerTimeoutMs
      : DEFAULT_WORKER_TIMEOUT_MS;
  const isStandalone =
    typeof options.isStandalone === 'boolean'
      ? options.isStandalone
      : isStandaloneSea();

  const isWorkerProcess = isAutoUpdateWorkerArgv(argv);
  const disabled =
    env.AIRBRIDGE_DISABLE_AUTO_UPDATE === '1' ||
    env.AIRBRIDGE_AUTO_UPDATE === '0' ||
    isWorkerProcess;
  const enabled = Boolean(isStandalone && !disabled);
  const canCheckMetadata = Boolean(!disabled);

  const shouldUseHelperProcess =
    typeof options.useHelperProcess === 'boolean'
      ? options.useHelperProcess
      : !options.fetchImpl && !options.execFileImpl;

  const state = {
    currentVersion,
    latestVersion: null,
    downloadedVersion: null,
    assetName: resolvePlatformAssetName(currentVersion, platform, arch),
    status: enabled ? 'idle' : 'disabled',
    enabled,
    isStandalone: Boolean(isStandalone),
    releaseUrl: buildReleasesBaseUrl(repo),
    checkedAt: null,
  };

  let inFlight = null;
  let activeChild = null;
  let activeKillTimer = null;
  let activeTimeoutTimer = null;
  let stopped = false;

  function getStatus() {
    return { ...state };
  }

  function clearActiveTimers() {
    if (activeTimeoutTimer) {
      clearTimeout(activeTimeoutTimer);
      activeTimeoutTimer = null;
    }
    if (activeKillTimer) {
      clearTimeout(activeKillTimer);
      activeKillTimer = null;
    }
  }

  function terminateChild(child) {
    if (!child || child.killed) return;
    try {
      child.kill('SIGTERM');
    } catch {}
    if (!activeKillTimer) {
      activeKillTimer = setTimeout(() => {
        activeKillTimer = null;
        try {
          if (child && !child.killed && child.exitCode === null) {
            child.kill('SIGKILL');
          }
        } catch {}
      }, WORKER_KILL_GRACE_MS);
      activeKillTimer.unref?.();
    }
  }

  function stop() {
    stopped = true;
    clearActiveTimers();
    if (activeChild) {
      terminateChild(activeChild);
    }
  }

  function runInHelperProcess(previousStatus = state.status) {
    return new Promise((resolve) => {
      if (!enabled) {
        resolve(getStatus());
        return;
      }
      const target = resolvePlatformTarget(platform, arch);
      if (!target) {
        state.status = 'unsupported';
        resolve(getStatus());
        return;
      }

      stopped = false;
      state.status = 'checking';
      state.checkedAt = new Date().toISOString();

      const workerConfig = {
        currentVersion,
        repo,
        execPath,
        platform,
        arch,
        canDownload: true,
        previousStatus,
        downloadedVersion: state.downloadedVersion,
      };
      const childEnv = {
        ...env,
        AIRBRIDGE_DISABLE_AUTO_UPDATE: '1',
        [WORKER_CONFIG_ENV]: JSON.stringify(workerConfig),
      };

      let child;
      try {
        child = spawnImpl(workerExecPath, workerArgs, {
          env: childEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (err) {
        state.status = previousStatus === 'ready' ? 'ready' : 'error';
        if (env.AIRBRIDGE_DEBUG_UPDATE === '1') {
          logger.warn(
            '[AirBridge Update] Failed to spawn update helper:',
            err && err.message ? err.message : err,
          );
        }
        resolve(getStatus());
        return;
      }

      activeChild = child;
      let settled = false;
      let timedOut = false;
      let stdoutRemainder = '';
      let pendingWindowsSwap = null;

      const handleLine = (line) => {
        if (!line.startsWith(WORKER_EVENT_PREFIX)) return;
        const jsonPart = line.slice(WORKER_EVENT_PREFIX.length);
        let event;
        try {
          event = JSON.parse(jsonPart);
        } catch {
          return;
        }
        if (!event || typeof event !== 'object') return;
        if (event.type === 'status') {
          applyStatusPatch(state, event.patch);
        } else if (event.type === 'log' && typeof event.message === 'string') {
          if (event.level === 'warn') {
            logger.warn(event.message);
          } else {
            logger.log(event.message);
          }
        } else if (
          event.type === 'staged' &&
          platform === 'win32' &&
          typeof event.stagedPath === 'string' &&
          event.stagedPath === `${execPath}.new` &&
          typeof event.version === 'string' &&
          parseSemver(event.version)
        ) {
          pendingWindowsSwap = {
            stagedPath: event.stagedPath,
            version: event.version,
          };
        }
      };

      if (child.stdout && typeof child.stdout.on === 'function') {
        child.stdout.setEncoding?.('utf8');
        child.stdout.on('data', (chunk) => {
          const text =
            typeof chunk === 'string' ? chunk : chunk.toString('utf8');
          stdoutRemainder += text;
          if (stdoutRemainder.length > MAX_WORKER_STDOUT_BUFFER) {
            stdoutRemainder = stdoutRemainder.slice(-MAX_WORKER_STDOUT_BUFFER);
          }
          const lines = stdoutRemainder.split(/\r?\n/);
          stdoutRemainder = lines.pop() || '';
          for (const line of lines) {
            if (line) handleLine(line);
          }
        });
      }

      if (child.stderr && typeof child.stderr.on === 'function') {
        child.stderr.on('data', () => {
          // Drain stderr so child never blocks on a full pipe buffer
        });
      }

      activeTimeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateChild(child);
      }, workerTimeoutMs);
      activeTimeoutTimer.unref?.();

      const finalize = async (code, signal, spawnErr) => {
        if (settled) return;
        settled = true;
        clearActiveTimers();
        if (activeChild === child) {
          activeChild = null;
        }
        if (stdoutRemainder) {
          handleLine(stdoutRemainder);
          stdoutRemainder = '';
        }

        if (spawnErr || timedOut || stopped || signal || code !== 0) {
          if (pendingWindowsSwap) {
            await fs.promises
              .rm(pendingWindowsSwap.stagedPath, { force: true })
              .catch(() => {});
          }
          state.status = previousStatus === 'ready' ? 'ready' : 'error';
          if (env.AIRBRIDGE_DEBUG_UPDATE === '1') {
            const reason = spawnErr
              ? spawnErr.message || spawnErr
              : timedOut
                ? `helper timed out after ${workerTimeoutMs}ms`
                : stopped
                  ? 'helper stopped'
                  : signal
                    ? `helper killed by ${signal}`
                    : `helper exited with code ${code}`;
            logger.warn('[AirBridge Update] Update check skipped:', reason);
          }
          resolve(getStatus());
          return;
        }

        if (pendingWindowsSwap) {
          try {
            await swapWindowsBinary(execPath, pendingWindowsSwap.stagedPath);
            state.downloadedVersion = pendingWindowsSwap.version;
            state.status = 'ready';
            logger.log(
              `[AirBridge Update] Installed v${pendingWindowsSwap.version}. Restart AirBridge to use the new version.`,
            );
          } catch (err) {
            await fs.promises
              .rm(pendingWindowsSwap.stagedPath, { force: true })
              .catch(() => {});
            state.status = previousStatus === 'ready' ? 'ready' : 'error';
            if (env.AIRBRIDGE_DEBUG_UPDATE === '1') {
              logger.warn(
                '[AirBridge Update] Windows binary swap failed:',
                err && err.message ? err.message : err,
              );
            }
          }
          resolve(getStatus());
          return;
        }

        if (state.status === 'checking' || state.status === 'downloading') {
          state.status = previousStatus === 'ready' ? 'ready' : 'error';
        }
        resolve(getStatus());
      };

      child.once('error', (err) => {
        void finalize(1, null, err);
      });
      child.once('close', (code, signal) => {
        void finalize(code, signal, null);
      });
    });
  }

  async function performCheckAndUpdate({ allowMetadataOnly = false } = {}) {
    const canDownload = enabled;
    if (!canDownload && !(allowMetadataOnly && canCheckMetadata)) {
      return getStatus();
    }

    const previousStatus = state.status;

    if (typeof options.runner === 'function') {
      await options.runner({
        config: {
          currentVersion,
          repo,
          execPath,
          platform,
          arch,
          env,
          canDownload,
          previousStatus,
          downloadedVersion: state.downloadedVersion,
        },
        onStatus: (patch) => applyStatusPatch(state, patch),
        onLog: (level, message) => {
          if (level === 'warn') logger.warn(message);
          else logger.log(message);
        },
      });
      return getStatus();
    }

    if (canDownload && shouldUseHelperProcess) {
      return runInHelperProcess(previousStatus);
    }

    await runUpdatePipeline(
      {
        currentVersion,
        repo,
        execPath,
        platform,
        arch,
        env,
        fetchImpl,
        execFileImpl,
        deferWindowsSwap: false,
        canDownload,
        previousStatus,
        downloadedVersion: state.downloadedVersion,
      },
      {
        onStatus: (patch) => applyStatusPatch(state, patch),
        onLog: (level, message) => {
          if (level === 'warn') logger.warn(message);
          else logger.log(message);
        },
      },
    );
    return getStatus();
  }

  function checkAndUpdate(checkOptions = {}) {
    if (!inFlight) {
      inFlight = performCheckAndUpdate(checkOptions).finally(() => {
        inFlight = null;
      });
    }
    return inFlight;
  }

  function checkForUpdates() {
    return checkAndUpdate({ allowMetadataOnly: true });
  }

  return {
    getStatus,
    checkAndUpdate,
    checkForUpdates,
    stop,
  };
}

module.exports = {
  MAX_DOWNLOAD_BYTES,
  DEFAULT_WORKER_TIMEOUT_MS,
  INTERNAL_WORKER_FLAG,
  WORKER_CONFIG_ENV,
  WORKER_EVENT_PREFIX,
  isStandaloneSea,
  isAutoUpdateWorkerArgv,
  parseSemver,
  compareSemver,
  resolvePlatformAssetName,
  isAllowedDownloadUrl,
  buildReleasesBaseUrl,
  isAllowedReleaseNotesUrl,
  resolveReleaseNotesUrl,
  parseSha256Sums,
  cleanupOldBinary,
  cleanupOldBinaryAsync,
  swapWindowsBinary,
  runAutoUpdaterWorker,
  createAutoUpdater,
};
