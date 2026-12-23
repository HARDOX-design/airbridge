const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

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
  try {
    if (fs.existsSync(oldPath)) {
      fs.unlinkSync(oldPath);
      return true;
    }
  } catch {}
  return false;
}

async function cleanupOldBinaryAsync(execPath = process.execPath) {
  if (!execPath || typeof execPath !== 'string') return false;
  const oldPath = `${execPath}.old`;
  try {
    await fs.promises.unlink(oldPath);
    return true;
  } catch {
    return false;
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

function createAutoUpdater(options = {}) {
  const currentVersion = String(options.currentVersion || '1.0.0')
    .trim()
    .replace(/^v/, '');
  const repo = options.repo || DEFAULT_REPO;
  const execPath = options.execPath || process.execPath;
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const execFileImpl = options.execFileImpl || execFile;
  const logger = options.logger || console;
  const isStandalone =
    typeof options.isStandalone === 'boolean'
      ? options.isStandalone
      : isStandaloneSea();

  const disabled =
    env.AIRBRIDGE_DISABLE_AUTO_UPDATE === '1' ||
    env.AIRBRIDGE_AUTO_UPDATE === '0';
  const enabled = Boolean(isStandalone && !disabled);
  const canCheckMetadata = Boolean(!disabled);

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

  function getStatus() {
    return { ...state };
  }

  async function performCheckAndUpdate({ allowMetadataOnly = false } = {}) {
    if (typeof fetchImpl !== 'function') {
      return getStatus();
    }
    const canDownload = enabled;
    if (!canDownload && !(allowMetadataOnly && canCheckMetadata)) {
      return getStatus();
    }

    const target = resolvePlatformTarget(platform, arch);
    if (canDownload && !target) {
      state.status = 'unsupported';
      return getStatus();
    }

    const previousStatus = state.status;
    state.status = 'checking';
    state.checkedAt = new Date().toISOString();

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
        state.status = previousStatus === 'ready' ? 'ready' : 'idle';
        return getStatus();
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
        state.status = previousStatus === 'ready' ? 'ready' : 'idle';
        return getStatus();
      }
      state.latestVersion = latestVersion;
      state.releaseUrl = resolveReleaseNotesUrl(
        releaseData?.html_url,
        latestVersion,
        repo,
      );

      if (compareSemver(latestVersion, currentVersion) <= 0) {
        state.status = 'up_to_date';
        return getStatus();
      }

      if (
        state.downloadedVersion &&
        compareSemver(latestVersion, state.downloadedVersion) <= 0
      ) {
        state.status = 'ready';
        return getStatus();
      }

      if (!canDownload) {
        state.status = 'available';
        return getStatus();
      }

      const assetName = resolvePlatformAssetName(latestVersion, platform, arch);
      state.assetName = assetName;
      const assets = Array.isArray(releaseData?.assets)
        ? releaseData.assets
        : [];
      const archiveAsset = assets.find((entry) => entry?.name === assetName);
      const sumsAsset = assets.find(
        (entry) => entry?.name === 'SHA256SUMS.txt',
      );
      if (!archiveAsset || !sumsAsset) {
        state.status = 'available';
        return getStatus();
      }

      const archiveUrl = archiveAsset.browser_download_url;
      const sumsUrl = sumsAsset.browser_download_url;
      if (!isAllowedDownloadUrl(archiveUrl) || !isAllowedDownloadUrl(sumsUrl)) {
        throw new Error('Release asset URL failed origin verification');
      }

      state.status = 'downloading';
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
              ...process.env,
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
      } else {
        const oldPath = `${execPath}.old`;
        await cleanupOldBinaryAsync(execPath);
        await fs.promises.rename(execPath, oldPath);
        await fs.promises.rename(stagedPath, execPath);
      }

      state.downloadedVersion = latestVersion;
      state.status = 'ready';
      logger.log(
        `[AirBridge Update] Installed v${latestVersion}. Restart AirBridge to use the new version.`,
      );
      return getStatus();
    } catch (err) {
      state.status = previousStatus === 'ready' ? 'ready' : 'error';
      if (env.AIRBRIDGE_DEBUG_UPDATE === '1') {
        logger.warn(
          '[AirBridge Update] Update check skipped:',
          err && err.message ? err.message : err,
        );
      }
      return getStatus();
    } finally {
      if (tempDir) {
        try {
          await fs.promises.rm(tempDir, { recursive: true, force: true });
        } catch {}
      }
    }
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
  };
}

module.exports = {
  DEFAULT_REPO,
  ALLOWED_UPDATE_HOSTS,
  MAX_DOWNLOAD_BYTES,
  isStandaloneSea,
  parseSemver,
  compareSemver,
  resolvePlatformTarget,
  resolvePlatformAssetName,
  isAllowedDownloadUrl,
  buildReleasesBaseUrl,
  isAllowedReleaseNotesUrl,
  resolveReleaseNotesUrl,
  parseSha256Sums,
  cleanupOldBinary,
  createAutoUpdater,
};
