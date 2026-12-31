'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createBandwidthLimiter } = require('../../server/lib/bandwidthLimiter');
const {
  mapWithConcurrency,
  createConcurrencyLimiter,
} = require('../../server/lib/concurrency');
const {
  DEFAULT_MAX_RENAME_ATTEMPTS,
  buildRenamedCandidatePath,
  writeChunkWithBackpressure,
  openOutputFileStream,
  closeOutputFileStream,
  cleanupOutputFileStream,
  extractZipStream,
} = require('./zipExtract');
const { SerializableSha256 } = require('./serializableSha256');
const { buildAuthHeaders, parseErrorResponse } = require('./httpHelpers');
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
  unlinkQuietly,
} = require('./transferHelpers');
const {
  isEncryptedPayloadFilename,
  decryptFileAesGcm,
  promptHiddenInput,
  createCachedPassphraseResolver,
} = require('./e2ee');

const DEFAULT_CONCURRENCY = 6;
const DEFAULT_APPROVAL_POLL_INTERVAL_MS = 1000;
const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;
const RESUME_DECRYPT_ERROR_MESSAGE =
  'Cannot combine --resume with decryption (resumable decryption of encrypted payloads is not currently supported). Omit --resume, or pass --keep-encrypted to resume raw ciphertext.';
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const RESUME_SIDECAR_SUFFIX = '.airbridge-resume.json';
const CHECKPOINT_VERSION = 1;
const CHECKPOINT_SUFFIX = '.airbridge-sha256.json';

function resolveReceiveLimiter(bandwidthLimiter, throttleBytesPerSec) {
  if (bandwidthLimiter) return bandwidthLimiter;
  const rate = Number(throttleBytesPerSec) || 0;
  return rate > 0 ? createBandwidthLimiter(rate) : null;
}

function getResumeSidecarPath(destPath) {
  const dir = path.dirname(destPath);
  const base = path.basename(destPath);
  return path.join(dir, `.${base}${RESUME_SIDECAR_SUFFIX}`);
}

async function readResumeSidecar(sidecarPath, expectedUrl) {
  try {
    const raw = await fs.promises.readFile(sidecarPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.resumeToken !== 'string' || !parsed.resumeToken.trim()) {
      return null;
    }
    if (typeof parsed.url === 'string' && parsed.url !== expectedUrl) {
      return null;
    }
    return {
      url: typeof parsed.url === 'string' ? parsed.url : null,
      resumeToken: parsed.resumeToken.trim(),
      sha256: normalizeSha256Header(parsed.sha256),
    };
  } catch {
    return null;
  }
}

async function writeResumeSidecar(sidecarPath, { url, resumeToken, sha256 }) {
  if (typeof resumeToken !== 'string' || !resumeToken.trim()) return;
  const payload = {
    version: 1,
    url: String(url || ''),
    resumeToken: resumeToken.trim(),
    sha256: normalizeSha256Header(sha256),
    updatedAt: new Date().toISOString(),
  };
  await fs.promises.writeFile(sidecarPath, JSON.stringify(payload), {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    await fs.promises.chmod(sidecarPath, 0o600);
  } catch {
    // Ignore chmod failures on filesystems without POSIX permissions
  }
}

async function removeResumeSidecar(sidecarPath) {
  try {
    await fs.promises.unlink(sidecarPath);
  } catch {
    // Ignore ENOENT or cleanup failures
  }
}

function normalizeSha256Header(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return SHA256_HEX_RE.test(trimmed) ? trimmed : null;
}

function computeLocalFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function getSha256CheckpointPath(destPath) {
  return `${destPath}${CHECKPOINT_SUFFIX}`;
}

async function removeSha256Checkpoint(destPath) {
  try {
    await fs.promises.unlink(getSha256CheckpointPath(destPath));
  } catch {
    // Ignore ENOENT and cleanup failures
  }
}

async function writeSha256Checkpoint(
  destPath,
  { hasher, expectedSize = null, serverSha256 = null },
) {
  if (!hasher || typeof hasher.exportState !== 'function') {
    return false;
  }
  const checkpointPath = getSha256CheckpointPath(destPath);
  let tmpPath = null;
  try {
    const st = await fs.promises.stat(destPath);
    if (!st.isFile() || st.size <= 0 || st.size !== hasher.totalBytes) {
      await removeSha256Checkpoint(destPath);
      return false;
    }

    const exportedState = hasher.exportState();
    const payload = {
      version: CHECKPOINT_VERSION,
      size: st.size,
      mtimeMs: st.mtimeMs,
      expectedSize:
        typeof expectedSize === 'number' &&
        Number.isSafeInteger(expectedSize) &&
        expectedSize >= 0
          ? expectedSize
          : null,
      serverSha256: normalizeSha256Header(serverSha256),
      state: {
        h: exportedState.h,
        buffer: exportedState.buffer,
        totalBytes: st.size,
      },
    };

    tmpPath = `${checkpointPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fs.promises.writeFile(tmpPath, JSON.stringify(payload), {
      encoding: 'utf8',
      mode: 0o600,
    });
    await fs.promises.rename(tmpPath, checkpointPath);
    tmpPath = null;
    return true;
  } catch {
    if (tmpPath) {
      try {
        await fs.promises.unlink(tmpPath);
      } catch {
        // Ignore temp file cleanup failures
      }
    }
    return false;
  }
}

async function loadSha256Checkpoint(
  destPath,
  fileStat,
  { expectedSize = null, serverSha256 = null } = {},
) {
  if (!fileStat || !fileStat.isFile() || fileStat.size <= 0) {
    return null;
  }
  const checkpointPath = getSha256CheckpointPath(destPath);
  let raw = null;
  try {
    raw = await fs.promises.readFile(checkpointPath, 'utf8');
  } catch {
    return null;
  }

  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  if (parsed.version !== CHECKPOINT_VERSION) {
    return null;
  }
  if (
    typeof parsed.size !== 'number' ||
    !Number.isSafeInteger(parsed.size) ||
    parsed.size <= 0 ||
    parsed.size !== fileStat.size
  ) {
    return null;
  }
  if (
    typeof parsed.mtimeMs !== 'number' ||
    !Number.isFinite(parsed.mtimeMs) ||
    parsed.mtimeMs !== fileStat.mtimeMs
  ) {
    return null;
  }
  if (
    parsed.expectedSize !== null &&
    (typeof parsed.expectedSize !== 'number' ||
      !Number.isSafeInteger(parsed.expectedSize) ||
      parsed.expectedSize < 0)
  ) {
    return null;
  }
  if (
    parsed.expectedSize !== null &&
    typeof expectedSize === 'number' &&
    Number.isSafeInteger(expectedSize) &&
    parsed.expectedSize !== expectedSize
  ) {
    return null;
  }
  if (
    parsed.serverSha256 !== null &&
    (typeof parsed.serverSha256 !== 'string' ||
      !SHA256_HEX_RE.test(parsed.serverSha256))
  ) {
    return null;
  }
  if (
    parsed.serverSha256 !== null &&
    serverSha256 !== null &&
    parsed.serverSha256 !== serverSha256
  ) {
    return null;
  }

  try {
    const hasher = SerializableSha256.fromState(parsed.state);
    if (hasher.totalBytes !== fileStat.size) {
      return null;
    }
    return hasher;
  } catch {
    return null;
  }
}

function hashFilePrefix(filePath, byteLength) {
  return new Promise((resolve, reject) => {
    const hasher = new SerializableSha256();
    if (!Number.isSafeInteger(byteLength) || byteLength <= 0) {
      resolve(hasher);
      return;
    }
    const stream = fs.createReadStream(filePath, {
      start: 0,
      end: byteLength - 1,
    });
    stream.on('data', (chunk) => {
      hasher.update(chunk);
    });
    stream.on('error', reject);
    stream.on('end', () => {
      if (hasher.totalBytes !== byteLength) {
        reject(
          new Error(
            `Expected ${byteLength} prefix bytes in "${filePath}", read ${hasher.totalBytes}.`,
          ),
        );
        return;
      }
      resolve(hasher);
    });
  });
}

function normalizeConcurrency(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 1) {
    return DEFAULT_CONCURRENCY;
  }
  return Math.max(1, Math.floor(num));
}

function getDefaultDecryptConcurrency() {
  const uvPool = Number.parseInt(process.env.UV_THREADPOOL_SIZE || '', 10);
  const threadpoolSize =
    Number.isFinite(uvPool) && uvPool > 0 ? Math.min(uvPool, 1024) : 4;
  const cpuCount =
    typeof os.availableParallelism === 'function'
      ? os.availableParallelism()
      : Array.isArray(os.cpus()) && os.cpus().length > 0
        ? os.cpus().length
        : 1;
  return Math.max(1, Math.min(cpuCount, threadpoolSize));
}

function resolveDecryptConcurrency(value = null) {
  const num = Number(value);
  if (Number.isFinite(num) && num >= 1) {
    return Math.max(1, Math.floor(num));
  }
  return getDefaultDecryptConcurrency();
}

function resolveMaxPendingDecryptions(value, workerLimit) {
  const num = Number(value);
  if (Number.isFinite(num) && num >= 1) {
    return Math.max(1, Math.floor(num));
  }
  return Math.max(workerLimit, workerLimit * 2);
}

async function ensureDirCached(
  dirPath,
  createdDirs = null,
  inFlightDirs = null,
) {
  const resolvedDir = path.resolve(dirPath);
  if (createdDirs && createdDirs.has(resolvedDir)) {
    return;
  }
  if (inFlightDirs && inFlightDirs.has(resolvedDir)) {
    await inFlightDirs.get(resolvedDir);
    return;
  }
  const mkdirPromise = fs.promises.mkdir(resolvedDir, { recursive: true });
  if (inFlightDirs) {
    inFlightDirs.set(resolvedDir, mkdirPromise);
  }
  try {
    await mkdirPromise;
    if (createdDirs) {
      createdDirs.add(resolvedDir);
    }
  } finally {
    if (inFlightDirs) {
      inFlightDirs.delete(resolvedDir);
    }
  }
}

function parseShareLinkUrl(rawTarget) {
  if (typeof rawTarget !== 'string') return null;
  const trimmed = rawTarget.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;

  let urlObj;
  try {
    urlObj = new URL(trimmed);
  } catch {
    return null;
  }

  if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
    return null;
  }

  const match = /^\/s\/([^/]+)\/?$/.exec(urlObj.pathname);
  if (!match) return null;

  let token;
  try {
    token = decodeURIComponent(match[1]).trim();
  } catch {
    return null;
  }

  if (
    !token ||
    token.includes('/') ||
    token.includes('\\') ||
    token.includes('\0') ||
    token === '.' ||
    token === '..'
  ) {
    return null;
  }

  const port = urlObj.port
    ? Number(urlObj.port)
    : urlObj.protocol === 'https:'
      ? 443
      : 80;

  return {
    baseUrl: urlObj.origin,
    host: urlObj.hostname,
    port,
    token,
    url: trimmed,
  };
}

function shouldDecryptTarget(
  filename,
  { decrypt = false, keepEncrypted = false } = {},
) {
  if (keepEncrypted) return false;
  if (decrypt) return true;
  return isEncryptedPayloadFilename(filename);
}

function makeTempPath(dir, prefix) {
  const id = crypto.randomBytes(8).toString('hex');
  return path.join(dir, `.airbridge-${prefix}-${process.pid}-${id}.tmp`);
}

async function commitTempFile(
  tempPath,
  destPath,
  overwrite,
  { rename = false } = {},
) {
  if (overwrite) {
    await fs.promises.rename(tempPath, destPath);
    return { path: destPath, renamed: false };
  }
  const maxAttempts = rename ? DEFAULT_MAX_RENAME_ATTEMPTS : 0;
  for (let attempt = 0; attempt <= maxAttempts; attempt += 1) {
    const candidatePath =
      attempt === 0 ? destPath : buildRenamedCandidatePath(destPath, attempt);
    try {
      await fs.promises.link(tempPath, candidatePath);
      await unlinkQuietly(tempPath);
      return { path: candidatePath, renamed: attempt > 0 };
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        if (rename && attempt < maxAttempts) {
          continue;
        }
        const existsErr = new Error(
          rename
            ? `Unable to allocate unique filename for ${destPath} after ${maxAttempts} rename attempts.`
            : `File already exists: ${destPath} (pass --overwrite to replace or --rename to save with a numbered suffix)`,
        );
        existsErr.code = 'EEXIST';
        throw existsErr;
      }
      throw err;
    }
  }
  throw new Error(`Failed to commit decrypted file to ${destPath}`);
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(createAbortError('Download cancelled.'));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError('Download cancelled.'));
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function normalizeSafeRelativePath(rawPath) {
  if (typeof rawPath !== 'string') {
    throw new Error('Invalid relative path: expected a non-empty string.');
  }
  if (rawPath.includes('\0')) {
    throw new Error('Invalid relative path: null bytes are not allowed.');
  }

  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error('Invalid relative path: path cannot be empty.');
  }
  if (
    /^[a-zA-Z]:/.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\')
  ) {
    throw new Error(`Unsafe absolute path rejected: ${rawPath}`);
  }

  const unified = trimmed.replace(/\\/g, '/');
  const rawSegments = unified.split('/');
  const cleanSegments = [];

  for (const segment of rawSegments) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      throw new Error(`Unsafe path traversal segment rejected: ${rawPath}`);
    }
    cleanSegments.push(segment);
  }

  if (cleanSegments.length === 0) {
    throw new Error(`Invalid relative path: ${rawPath}`);
  }

  return cleanSegments.join('/');
}

function resolveSafeOutputPath(outDir, relPath) {
  const safeRel = normalizeSafeRelativePath(relPath);
  const resolvedRoot = path.resolve(outDir);
  const targetPath = path.resolve(resolvedRoot, ...safeRel.split('/'));
  const relativeCheck = path.relative(resolvedRoot, targetPath);

  if (
    !relativeCheck ||
    relativeCheck.startsWith('..') ||
    path.isAbsolute(relativeCheck)
  ) {
    throw new Error(
      `Unsafe output path escapes destination directory: ${relPath}`,
    );
  }

  return {
    safeRel,
    destPath: targetPath,
  };
}

function encodeRemotePath(rawPath) {
  const safeRel = normalizeSafeRelativePath(rawPath);
  return safeRel.split('/').map(encodeURIComponent).join('/');
}

function resolveSameOriginApiUrl(baseUrl, rawUrlPath) {
  if (typeof rawUrlPath !== 'string' || !rawUrlPath.startsWith('/api/')) {
    throw new Error(`Unsafe server download URL rejected: ${rawUrlPath}`);
  }
  const base = new URL(baseUrl);
  const resolved = new URL(rawUrlPath, base);
  if (resolved.origin !== base.origin) {
    throw new Error(`Cross-origin server download URL rejected: ${rawUrlPath}`);
  }
  return resolved.toString();
}

function parseContentLength(headers) {
  if (!headers || typeof headers.get !== 'function') return null;
  const raw = headers.get('content-length');
  if (!raw) return null;
  const num = Number(String(raw).trim());
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.floor(num);
}

async function pipeResponseBodyToStream(
  response,
  destinationStream,
  onBytes = null,
  options = {},
) {
  const isLegacyHasher =
    options && typeof options.update === 'function' && !options.hasher;
  const hasher = isLegacyHasher
    ? options
    : options && options.hasher
      ? options.hasher
      : null;
  const bandwidthLimiter =
    !isLegacyHasher && options && options.bandwidthLimiter
      ? options.bandwidthLimiter
      : null;
  const signal =
    !isLegacyHasher && options && options.signal ? options.signal : null;
  let bytesWritten = 0;

  const writeBufferPaced = async (buf) => {
    if (!buf || buf.length === 0) return;
    if (!bandwidthLimiter || bandwidthLimiter.getRate() <= 0) {
      await writeChunkWithBackpressure(destinationStream, buf);
      if (hasher) {
        hasher.update(buf);
      }
      bytesWritten += buf.length;
      if (typeof onBytes === 'function') {
        onBytes(buf.length);
      }
      return;
    }

    let offset = 0;
    while (offset < buf.length) {
      const sliceSize =
        typeof bandwidthLimiter.getSliceSize === 'function'
          ? bandwidthLimiter.getSliceSize()
          : 64 * 1024;
      const end = Math.min(buf.length, offset + sliceSize);
      const slice =
        offset === 0 && end === buf.length ? buf : buf.subarray(offset, end);
      await bandwidthLimiter.consume(slice.length, signal);
      await writeChunkWithBackpressure(destinationStream, slice);
      if (hasher) {
        hasher.update(slice);
      }
      bytesWritten += slice.length;
      if (typeof onBytes === 'function') {
        onBytes(slice.length);
      }
      offset = end;
    }
  };

  if (!response.body) {
    if (typeof response.arrayBuffer === 'function') {
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.length > 0) {
        await writeBufferPaced(buf);
      }
    }
    return bytesWritten;
  }

  const iterable =
    typeof response.body.getReader === 'function'
      ? Readable.fromWeb(response.body)
      : response.body;

  for await (const chunk of iterable) {
    if (signal && signal.aborted) {
      throw createAbortError('Download cancelled.');
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.length > 0) {
      await writeBufferPaced(buf);
    }
  }

  return bytesWritten;
}

async function listRemoteFiles(options) {
  const { baseUrl, pin = null, fetchImpl = fetch } = options;

  const response = await fetchImpl(`${baseUrl}/api/files`, {
    method: 'GET',
    headers: buildAuthHeaders(pin, { Accept: 'application/json' }),
  });

  if (!response.ok) {
    throw await parseErrorResponse(response, 'Failed to list remote files');
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    throw new Error('Server returned invalid JSON for file listing.');
  }

  const files = Array.isArray(payload && payload.files) ? payload.files : [];
  return { files };
}

const MAX_STAT_BATCH_SIZE = 200;

async function statRemoteTargets(options) {
  const {
    baseUrl,
    paths = [],
    pin = null,
    fetchImpl = fetch,
    signal = null,
  } = options;

  const uniquePaths = Array.from(new Set(paths));
  const statMap = new Map();
  if (uniquePaths.length === 0) {
    return statMap;
  }

  for (let i = 0; i < uniquePaths.length; i += MAX_STAT_BATCH_SIZE) {
    const chunk = uniquePaths.slice(i, i + MAX_STAT_BATCH_SIZE);
    const response = await fetchImpl(`${baseUrl}/api/files/stat`, {
      method: 'POST',
      headers: buildAuthHeaders(pin, {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      }),
      body: JSON.stringify({ paths: chunk }),
      ...(signal ? { signal } : {}),
    });

    if (!response.ok) {
      throw await parseErrorResponse(response, 'Failed to stat remote targets');
    }

    let payload = null;
    try {
      payload = await response.json();
    } catch {
      throw new Error('Server returned invalid JSON for target metadata.');
    }

    const entries = Array.isArray(payload && payload.entries)
      ? payload.entries
      : [];
    for (const entry of entries) {
      if (entry && typeof entry.path === 'string') {
        statMap.set(entry.path, {
          path: entry.path,
          exists: Boolean(entry.exists),
          isDirectory: Boolean(entry.isDirectory),
          size: Number.isFinite(Number(entry.size)) ? Number(entry.size) : 0,
        });
      }
    }
  }

  return statMap;
}

async function fetchFolderManifest(options) {
  const { baseUrl, remotePath, pin = null, fetchImpl = fetch } = options;

  const encoded = encodeRemotePath(remotePath);
  const response = await fetchImpl(
    `${baseUrl}/api/folder-manifest/${encoded}`,
    {
      method: 'GET',
      headers: buildAuthHeaders(pin, { Accept: 'application/json' }),
    },
  );

  if (!response.ok) {
    throw await parseErrorResponse(
      response,
      `Failed to read folder manifest for "${remotePath}"`,
    );
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    throw new Error(
      `Server returned invalid JSON for folder manifest "${remotePath}".`,
    );
  }

  return {
    folderName:
      typeof payload?.folderName === 'string'
        ? payload.folderName
        : path.posix.basename(normalizeSafeRelativePath(remotePath)),
    totalBytes: Number(payload?.totalBytes) || 0,
    files: Array.isArray(payload?.files) ? payload.files : [],
  };
}

function createChecksumMismatchError({
  isResume = false,
  isStdout = false,
  filename = '',
  expected = null,
  actual = null,
} = {}) {
  let message;
  if (isStdout) {
    message =
      'SHA-256 verification failed (ECHECKSUM): downloaded stream did not match server checksum.';
    if (expected && actual) {
      message += ` Expected ${expected}, got ${actual}.`;
    }
    message +=
      ' Bytes already written to stdout may be corrupted; retry the download or pass --no-verify to skip verification.';
  } else if (isResume) {
    message =
      'Source file changed on host during pause (SHA-256 mismatch, ECHECKSUM). Discarded stale partial file; please restart download from 0% or pass --no-verify to skip verification.';
  } else {
    const label = filename ? ` for "${filename}"` : '';
    message = `SHA-256 verification failed (ECHECKSUM)${label}: downloaded file did not match server checksum.`;
    if (expected && actual) {
      message += ` Expected ${expected}, got ${actual}.`;
    }
    message +=
      ' Deleted corrupted local file; retry the download or pass --no-verify to skip verification.';
  }
  const err = new Error(message);
  err.code = 'ECHECKSUM';
  return err;
}

async function downloadUrlToStream(options) {
  const {
    url,
    pin = null,
    extraHeaders = {},
    verify = true,
    destinationStream,
    fetchImpl = fetch,
    progress = null,
    label = '',
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
    signal = null,
  } = options;

  const limiter = resolveReceiveLimiter(bandwidthLimiter, throttleBytesPerSec);
  const requestHeaders = { ...extraHeaders };
  if (verify) {
    requestHeaders['X-Request-Content-SHA256'] = '1';
  }

  const response = await fetchImpl(url, {
    method: 'GET',
    headers: buildAuthHeaders(pin, requestHeaders),
    ...(signal ? { signal } : {}),
  });

  if (!response.ok) {
    throw await parseErrorResponse(response, 'Download failed');
  }

  const getHeader = (name) =>
    response.headers && typeof response.headers.get === 'function'
      ? response.headers.get(name)
      : null;
  const serverSha256 = verify
    ? normalizeSha256Header(getHeader('x-content-sha256'))
    : null;
  const hasher = verify && serverSha256 ? crypto.createHash('sha256') : null;

  const contentLength = parseContentLength(response.headers);
  if (progress && contentLength !== null) {
    progress.addTotalBytes(contentLength);
  }

  const bytesWritten = await pipeResponseBodyToStream(
    response,
    destinationStream,
    progress ? (delta) => progress.addBytes(delta, label) : null,
    { bandwidthLimiter: limiter, signal, hasher },
  );

  if (verify && serverSha256 && hasher) {
    const localSha256 = hasher.digest('hex');
    if (localSha256 !== serverSha256) {
      throw createChecksumMismatchError({
        isStdout: true,
        expected: serverSha256,
        actual: localSha256,
      });
    }
  }

  return { bytesWritten, contentLength };
}

function parseLastModifiedHeader(rawValue) {
  if (typeof rawValue !== 'string') return null;
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms < 0) return null;
  return new Date(ms);
}

async function applyFileMtimeBestEffort(filePath, mtimeDate) {
  if (
    !filePath ||
    !(mtimeDate instanceof Date) ||
    Number.isNaN(mtimeDate.getTime())
  ) {
    return;
  }
  try {
    await fs.promises.utimes(filePath, mtimeDate, mtimeDate);
  } catch {
    // Ignore utimes errors on filesystems that do not support timestamp updates
  }
}

async function downloadUrlToFile(options) {
  const {
    url,
    destPath,
    overwrite = false,
    rename = false,
    resume = false,
    verify = true,
    pin = null,
    extraHeaders: callerExtraHeaders = {},
    resumeToken = null,
    createdDirs = null,
    inFlightDirs = null,
    fetchImpl = fetch,
    progress = null,
    label = '',
    addTotalFromHeader = false,
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
    signal = null,
    maxRetries = DEFAULT_TRANSFER_MAX_RETRIES,
    retryBaseMs = DEFAULT_TRANSFER_RETRY_BASE_MS,
    retryMaxMs = DEFAULT_TRANSFER_RETRY_MAX_MS,
  } = options;

  if (rename && overwrite) {
    throw new Error('Cannot combine --rename with --overwrite.');
  }
  if (rename && resume) {
    throw new Error('Cannot combine --rename with --resume.');
  }

  const limiter = resolveReceiveLimiter(bandwidthLimiter, throttleBytesPerSec);
  const sidecarPath = getResumeSidecarPath(destPath);
  const retryPolicy = normalizeRetryOptions({
    maxRetries,
    retryBaseMs,
    retryMaxMs,
  });

  let initialExistingSize = 0;
  if (resume) {
    try {
      const initialStat = await fs.promises.stat(destPath);
      if (initialStat.isFile() && initialStat.size > 0) {
        initialExistingSize = initialStat.size;
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        throw err;
      }
    }
  }

  let totalBytesAdded = false;
  let preexistingBytesAdded = initialExistingSize === 0;
  let maxReportedBytes = 0;

  for (let attempt = 0; ; attempt += 1) {
    if (signal && signal.aborted) {
      throw createAbortError('Download cancelled.');
    }

    try {
      let existingSize = 0;
      let existingFileExists = false;
      let existingStat = null;
      if (resume) {
        try {
          const st = await fs.promises.stat(destPath);
          if (st.isFile()) {
            existingFileExists = true;
            if (st.size > 0) {
              existingSize = st.size;
              existingStat = st;
            }
          }
        } catch (err) {
          if (!err || err.code !== 'ENOENT') {
            throw err;
          }
        }
      }

      let effectiveResumeToken =
        typeof resumeToken === 'string' && resumeToken.trim()
          ? resumeToken.trim()
          : null;
      if (resume && !effectiveResumeToken && existingSize > 0) {
        const sidecar = await readResumeSidecar(sidecarPath, url);
        if (sidecar && sidecar.resumeToken) {
          effectiveResumeToken = sidecar.resumeToken;
        }
      }

      const extraHeaders = { ...callerExtraHeaders };
      if (verify) {
        extraHeaders['X-Request-Content-SHA256'] = '1';
      }
      if (resume) {
        extraHeaders.Range = `bytes=${existingSize}-`;
        if (effectiveResumeToken) {
          extraHeaders['X-AirBridge-Resume-Token'] = effectiveResumeToken;
        }
      }

      const response = await fetchImpl(url, {
        method: 'GET',
        headers: buildAuthHeaders(pin, extraHeaders),
        ...(signal ? { signal } : {}),
      });

      const getHeader = (name) =>
        response.headers && typeof response.headers.get === 'function'
          ? response.headers.get(name)
          : null;

      const serverSha256 = normalizeSha256Header(getHeader('x-content-sha256'));
      const lastModifiedDate = parseLastModifiedHeader(
        getHeader('last-modified'),
      );
      const rawResponseResumeToken = getHeader('x-airbridge-resume-token');
      const responseResumeToken =
        typeof rawResponseResumeToken === 'string' &&
        rawResponseResumeToken.trim()
          ? rawResponseResumeToken.trim()
          : null;

      if (resume && response.status === 416) {
        const contentRange = getHeader('content-range') || '';
        const match = /^bytes \*\/(\d+)$/i.exec(contentRange.trim());
        if (match && Number(match[1]) === existingSize) {
          if (existingSize === 0 && !existingFileExists) {
            await ensureDirCached(
              path.dirname(destPath),
              createdDirs,
              inFlightDirs,
            );
            const { fileStream } = await openOutputFileStream(
              destPath,
              overwrite,
              {
                flags: overwrite ? 'w' : 'wx',
                isAppend: false,
              },
            );
            await closeOutputFileStream(fileStream);
            await applyFileMtimeBestEffort(destPath, lastModifiedDate);
            await removeResumeSidecar(sidecarPath);
            await removeSha256Checkpoint(destPath);
            if (progress) {
              progress.incrementFiles(label);
            }
            return {
              path: destPath,
              bytesWritten: 0,
              contentLength: 0,
            };
          }

          if (verify && serverSha256) {
            const checkpointHasher = await loadSha256Checkpoint(
              destPath,
              existingStat,
              {
                expectedSize: existingSize,
                serverSha256,
              },
            );
            const localSha256 = checkpointHasher
              ? checkpointHasher.digest('hex')
              : await computeLocalFileSha256(destPath);
            if (localSha256 !== serverSha256) {
              try {
                await fs.promises.unlink(destPath);
              } catch {
                // Ignore cleanup failures
              }
              await removeResumeSidecar(sidecarPath);
              await removeSha256Checkpoint(destPath);
              throw createChecksumMismatchError({
                isResume: true,
                filename: path.basename(destPath),
                expected: serverSha256,
                actual: localSha256,
              });
            }
          }
          await removeResumeSidecar(sidecarPath);
          await removeSha256Checkpoint(destPath);
          if (progress) {
            if (addTotalFromHeader && !totalBytesAdded && existingSize > 0) {
              progress.addTotalBytes(existingSize);
              totalBytesAdded = true;
            }
            if (
              !preexistingBytesAdded &&
              initialExistingSize > 0 &&
              typeof progress.addPreexistingBytes === 'function'
            ) {
              progress.addPreexistingBytes(initialExistingSize, label);
              preexistingBytesAdded = true;
            }
            progress.incrementFiles(label);
          }
          return {
            path: destPath,
            bytesWritten: existingSize,
            contentLength: existingSize,
            resumed: true,
            alreadyComplete: true,
          };
        }
        await removeResumeSidecar(sidecarPath);
        await removeSha256Checkpoint(destPath);
        const rangeErr = new Error(
          `Local partial file (${existingSize} bytes) does not match remote file; source file may have changed. Restart from 0% with --overwrite.`,
        );
        rangeErr.statusCode = 416;
        throw rangeErr;
      }

      if (!response.ok) {
        throw await parseErrorResponse(response, 'Download failed');
      }

      const isPartialAppend =
        resume && existingSize > 0 && response.status === 206;
      const isZeroByteResume206 =
        resume &&
        existingSize === 0 &&
        existingFileExists &&
        response.status === 206;
      let expectedTotalSize = null;

      if (isPartialAppend) {
        const contentRange = getHeader('content-range') || '';
        const rangeMatch = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(
          contentRange.trim(),
        );
        if (!rangeMatch || Number(rangeMatch[1]) !== existingSize) {
          const rangeErr = new Error(
            `Server returned unexpected Content-Range "${contentRange}" for resume offset ${existingSize}.`,
          );
          rangeErr.retryable = false;
          throw rangeErr;
        }
        if (rangeMatch[3] !== '*') {
          const parsedTotal = Number(rangeMatch[3]);
          if (Number.isSafeInteger(parsedTotal) && parsedTotal >= 0) {
            expectedTotalSize = parsedTotal;
          }
        }
      } else if (resume && existingSize === 0 && response.status === 206) {
        const contentRange = getHeader('content-range') || '';
        if (contentRange.trim()) {
          const rangeMatch = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(
            contentRange.trim(),
          );
          if (!rangeMatch || Number(rangeMatch[1]) !== 0) {
            const rangeErr = new Error(
              `Server returned unexpected Content-Range "${contentRange}" for resume offset 0.`,
            );
            rangeErr.retryable = false;
            throw rangeErr;
          }
          if (rangeMatch[3] !== '*') {
            const parsedTotal = Number(rangeMatch[3]);
            if (Number.isSafeInteger(parsedTotal) && parsedTotal >= 0) {
              expectedTotalSize = parsedTotal;
            }
          }
        }
      }

      const contentLength = parseContentLength(response.headers);
      if (
        !isPartialAppend &&
        expectedTotalSize === null &&
        contentLength !== null
      ) {
        expectedTotalSize = contentLength;
      }

      await ensureDirCached(path.dirname(destPath), createdDirs, inFlightDirs);

      const flags =
        isPartialAppend || isZeroByteResume206 ? 'a' : overwrite ? 'w' : 'wx';
      const { fileStream, createdFile, localPath } = await openOutputFileStream(
        destPath,
        overwrite,
        { flags, isAppend: isPartialAppend || isZeroByteResume206, rename },
      );
      let hasher = null;
      let bytesWrittenThisAttempt = 0;
      try {
        if (verify) {
          if (resume && isPartialAppend) {
            hasher = await loadSha256Checkpoint(destPath, existingStat, {
              expectedSize: expectedTotalSize,
              serverSha256,
            });
            if (!hasher && serverSha256) {
              hasher = await hashFilePrefix(destPath, existingSize);
            }
          } else {
            if (resume) {
              await removeSha256Checkpoint(destPath);
            }
            if (serverSha256 || resume) {
              hasher = crypto.createHash('sha256');
            }
          }
        }

        if (resume && responseResumeToken) {
          await writeResumeSidecar(sidecarPath, {
            url,
            resumeToken: responseResumeToken,
            sha256: serverSha256,
          });
        }

        if (progress) {
          if (addTotalFromHeader && !totalBytesAdded) {
            if (isPartialAppend) {
              const fullTotal =
                contentLength !== null
                  ? existingSize + contentLength
                  : expectedTotalSize;
              if (fullTotal !== null && fullTotal > 0) {
                progress.addTotalBytes(fullTotal);
                totalBytesAdded = true;
              }
            } else if (contentLength !== null) {
              progress.addTotalBytes(contentLength);
              totalBytesAdded = true;
            }
          }
          if (
            isPartialAppend &&
            !preexistingBytesAdded &&
            initialExistingSize > 0 &&
            typeof progress.addPreexistingBytes === 'function'
          ) {
            progress.addPreexistingBytes(initialExistingSize, label);
            preexistingBytesAdded = true;
          }
        }

        const bytesWritten = await pipeResponseBodyToStream(
          response,
          fileStream,
          (delta) => {
            bytesWrittenThisAttempt += delta;
            if (progress) {
              if (resume) {
                progress.addBytes(delta, label);
              } else if (bytesWrittenThisAttempt > maxReportedBytes) {
                const reportDelta = bytesWrittenThisAttempt - maxReportedBytes;
                maxReportedBytes = bytesWrittenThisAttempt;
                progress.addBytes(reportDelta, label);
              }
            }
          },
          { bandwidthLimiter: limiter, signal, hasher },
        );
        await closeOutputFileStream(fileStream);

        if (verify && serverSha256) {
          const localSha256 = hasher
            ? hasher.digest('hex')
            : await computeLocalFileSha256(localPath);
          if (localSha256 !== serverSha256) {
            try {
              await fs.promises.unlink(localPath);
            } catch {
              // Ignore cleanup failures
            }
            if (resume) {
              await removeResumeSidecar(sidecarPath);
              await removeSha256Checkpoint(destPath);
            }
            throw createChecksumMismatchError({
              isResume: resume,
              filename: path.basename(localPath),
              expected: serverSha256,
              actual: localSha256,
            });
          }
        }

        if (resume) {
          await removeResumeSidecar(sidecarPath);
          await removeSha256Checkpoint(destPath);
        }

        await applyFileMtimeBestEffort(localPath, lastModifiedDate);

        if (progress) {
          progress.incrementFiles(label);
        }

        return {
          path: localPath,
          bytesWritten: isPartialAppend
            ? existingSize + bytesWritten
            : bytesWritten,
          contentLength,
          ...(isPartialAppend ? { resumed: true } : {}),
        };
      } catch (err) {
        await cleanupOutputFileStream(fileStream, localPath, {
          createdFile,
          overwrite,
          preservePartial:
            resume &&
            bytesWrittenThisAttempt > 0 &&
            (!err || err.code !== 'ECHECKSUM'),
        });
        if (
          resume &&
          verify &&
          bytesWrittenThisAttempt > 0 &&
          (!err || err.code !== 'ECHECKSUM')
        ) {
          let checkpointHasher =
            hasher && typeof hasher.exportState === 'function' ? hasher : null;
          if (!checkpointHasher) {
            try {
              const st = await fs.promises.stat(destPath);
              if (st.isFile() && st.size > 0) {
                checkpointHasher = await hashFilePrefix(destPath, st.size);
              }
            } catch {
              checkpointHasher = null;
            }
          }
          if (checkpointHasher) {
            await writeSha256Checkpoint(destPath, {
              hasher: checkpointHasher,
              expectedSize: expectedTotalSize,
              serverSha256,
            });
          }
        }
        throw err;
      }
    } catch (err) {
      if (isAbortError(err, signal)) {
        throw createAbortError('Download cancelled.');
      }
      if (
        attempt < retryPolicy.maxRetries &&
        isRetryableTransferError(err, signal)
      ) {
        const waitMs = computeRetryDelayMs(attempt, err, retryPolicy);
        await sleepWithSignal(waitMs, signal, 'Download cancelled.');
        continue;
      }
      throw err;
    }
  }
}

async function downloadArchiveToDir(options) {
  const {
    url,
    outDir,
    overwrite = false,
    rename = false,
    pin = null,
    extraHeaders = {},
    createdDirs = null,
    inFlightDirs = null,
    fetchImpl = fetch,
    progress = null,
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
    signal = null,
    decrypt = false,
    keepEncrypted = false,
    getPassphrase = null,
    eagerPassphrase = false,
    decryptConcurrency = null,
    maxPendingDecryptions = null,
  } = options;

  const limiter = resolveReceiveLimiter(bandwidthLimiter, throttleBytesPerSec);
  const pipelineDecrypt = !keepEncrypted && typeof getPassphrase === 'function';

  if (signal && signal.aborted) {
    throw createAbortError();
  }

  const resolveArchivePassphrase =
    createCachedPassphraseResolver(getPassphrase);

  if (pipelineDecrypt && (decrypt || eagerPassphrase)) {
    await resolveArchivePassphrase();
  }

  const pipelineController = new AbortController();
  let throttleTransform = null;
  let nodeStream = null;
  let response = null;
  let stream = null;
  let streamCancelled = false;
  let capacityWaiter = null;

  const notifyCapacity = () => {
    if (capacityWaiter) {
      const wake = capacityWaiter;
      capacityWaiter = null;
      wake();
    }
  };

  const cancelArchiveStream = () => {
    if (streamCancelled) return;
    streamCancelled = true;
    if (throttleTransform && !throttleTransform.destroyed) {
      throttleTransform.destroy();
    }
    if (nodeStream && !nodeStream.destroyed) {
      nodeStream.destroy();
    } else if (
      response &&
      response.body &&
      typeof response.body.cancel === 'function'
    ) {
      response.body.cancel().catch(() => {});
    } else if (
      stream &&
      typeof stream.destroy === 'function' &&
      !stream.destroyed
    ) {
      stream.destroy();
    }
  };

  const activeTasks = new Set();
  const queuedEncryptedPaths = new Set();
  let pipelineError = null;

  const failPipeline = (err) => {
    if (!pipelineError) {
      pipelineError = err;
      if (!pipelineController.signal.aborted) {
        pipelineController.abort(err);
      }
      cancelArchiveStream();
      notifyCapacity();
    }
  };

  let onExternalAbort = null;
  if (signal) {
    if (signal.aborted) {
      failPipeline(createAbortError());
    } else {
      onExternalAbort = () => {
        failPipeline(createAbortError());
      };
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: buildAuthHeaders(pin, extraHeaders),
      signal: pipelineController.signal,
    });

    if (!response.ok) {
      const err = await parseErrorResponse(response, 'Archive download failed');
      if (
        response.status === 404 ||
        response.status === 405 ||
        response.status === 501
      ) {
        err.archiveStreamUnsupported = true;
      }
      throw err;
    }

    const contentType =
      response.headers && typeof response.headers.get === 'function'
        ? (response.headers.get('content-type') || '').toLowerCase()
        : '';
    if (
      contentType &&
      !contentType.includes('application/zip') &&
      !contentType.includes('application/octet-stream') &&
      !contentType.includes('application/x-zip')
    ) {
      if (response.body && typeof response.body.cancel === 'function') {
        response.body.cancel().catch(() => {});
      }
      const err = new Error(
        `Archive endpoint returned unexpected content-type: ${contentType}`,
      );
      err.archiveStreamUnsupported = true;
      throw err;
    }

    const contentLength = parseContentLength(response.headers);
    if (progress && contentLength !== null) {
      progress.addTotalBytes(contentLength);
    }

    stream = response.body;
    if (!stream) {
      if (typeof response.arrayBuffer === 'function') {
        const buf = Buffer.from(await response.arrayBuffer());
        stream = Readable.from([buf]);
      } else {
        throw new Error('Archive response has no readable body.');
      }
    }

    if (typeof stream.getReader === 'function') {
      nodeStream = Readable.fromWeb(stream);
      stream = nodeStream;
    }

    if (limiter && limiter.getRate() > 0) {
      throttleTransform = limiter.createThrottleTransform({
        signal: pipelineController.signal,
      });
      stream.pipe(throttleTransform);
      stream = throttleTransform;
    }

    if (!pipelineDecrypt) {
      return await extractZipStream({
        stream,
        outDir,
        overwrite,
        rename,
        ensureDir: (dirPath) =>
          ensureDirCached(dirPath, createdDirs, inFlightDirs),
        normalizeSafeRelativePath,
        resolveSafeOutputPath,
        onBytes: progress ? (delta) => progress.addBytes(delta) : null,
        onEntry: progress
          ? (entry) => progress.incrementFiles(entry.remotePath)
          : null,
      });
    }

    const workerLimit = resolveDecryptConcurrency(decryptConcurrency);
    const maxPending = resolveMaxPendingDecryptions(
      maxPendingDecryptions,
      workerLimit,
    );
    const runDecryptLimited = createConcurrencyLimiter(workerLimit);
    const results = [];
    let pendingDecryptions = 0;

    const waitForDecryptCapacity = async () => {
      while (
        pendingDecryptions >= maxPending &&
        !pipelineError &&
        !pipelineController.signal.aborted
      ) {
        await new Promise((resolve) => {
          capacityWaiter = resolve;
        });
      }
      if (pipelineError) {
        throw pipelineError;
      }
      if (pipelineController.signal.aborted) {
        throw createAbortError();
      }
    };

    await extractZipStream({
      stream,
      outDir,
      overwrite,
      rename,
      ensureDir: (dirPath) =>
        ensureDirCached(dirPath, createdDirs, inFlightDirs),
      normalizeSafeRelativePath,
      resolveSafeOutputPath,
      onBytes: progress ? (delta) => progress.addBytes(delta) : null,
      onEntry: async (entry) => {
        if (progress) {
          progress.incrementFiles(entry.remotePath);
        }
        if (pipelineError) {
          throw pipelineError;
        }
        if (pipelineController.signal.aborted) {
          throw createAbortError();
        }

        const entryIndex = results.length;
        results.push({
          remotePath: entry.remotePath,
          localPath: entry.localPath,
          size: entry.size,
        });

        if (
          !entry.localPath ||
          !shouldDecryptTarget(entry.remotePath, { decrypt, keepEncrypted })
        ) {
          return;
        }

        let activePassphrase;
        try {
          activePassphrase = await resolveArchivePassphrase();
        } catch (err) {
          await unlinkQuietly(entry.localPath);
          failPipeline(err);
          throw err;
        }

        if (pipelineError) {
          await unlinkQuietly(entry.localPath);
          throw pipelineError;
        }
        if (pipelineController.signal.aborted) {
          await unlinkQuietly(entry.localPath);
          throw createAbortError();
        }

        pendingDecryptions += 1;
        queuedEncryptedPaths.add(entry.localPath);

        const taskPromise = runDecryptLimited(async () => {
          queuedEncryptedPaths.delete(entry.localPath);
          if (pipelineError || pipelineController.signal.aborted) {
            await unlinkQuietly(entry.localPath);
            return;
          }
          const decrypted = await decryptDownloadedFile({
            encryptedPath: entry.localPath,
            removeEncryptedSource: true,
            targetDir: path.dirname(entry.localPath),
            outDir,
            fallbackName: path.basename(entry.localPath),
            overwrite,
            passphrase: activePassphrase,
            createdDirs,
            inFlightDirs,
            signal: pipelineController.signal,
          });
          results[entryIndex] = {
            remotePath: decrypted.remotePath,
            localPath: decrypted.localPath,
            size: decrypted.size,
            decrypted: true,
          };
        })
          .catch((err) => {
            failPipeline(err);
          })
          .finally(() => {
            pendingDecryptions -= 1;
            activeTasks.delete(taskPromise);
            notifyCapacity();
          });

        activeTasks.add(taskPromise);

        if (pendingDecryptions >= maxPending) {
          await waitForDecryptCapacity();
        }
      },
    });

    if (activeTasks.size > 0) {
      await Promise.allSettled(Array.from(activeTasks));
    }

    if (pipelineError) {
      throw pipelineError;
    }
    if (pipelineController.signal.aborted) {
      throw createAbortError();
    }

    return results;
  } catch (err) {
    failPipeline(err);
    if (activeTasks.size > 0) {
      await Promise.allSettled(Array.from(activeTasks));
    }
    if (queuedEncryptedPaths.size > 0) {
      await Promise.allSettled(
        Array.from(queuedEncryptedPaths, (filePath) => unlinkQuietly(filePath)),
      );
      queuedEncryptedPaths.clear();
    }
    throw pipelineError || err;
  } finally {
    if (signal && onExternalAbort) {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

async function downloadFolderViaManifest(options) {
  const {
    baseUrl,
    remotePath,
    outDir,
    overwrite = false,
    rename = false,
    resume = false,
    verify = true,
    concurrency = DEFAULT_CONCURRENCY,
    pin = null,
    createdDirs = new Set(),
    inFlightDirs = new Map(),
    fetchImpl = fetch,
    progress = null,
    bandwidthLimiter = null,
    signal = null,
    decrypt = false,
    keepEncrypted = false,
    getPassphrase = null,
    eagerPassphrase = false,
    decryptConcurrency = null,
  } = options;

  const manifest = await fetchFolderManifest({
    baseUrl,
    remotePath,
    pin,
    fetchImpl,
  });

  if (progress) {
    if (manifest.totalBytes > 0) {
      progress.addTotalBytes(manifest.totalBytes);
    }
    if (manifest.files.length > 0) {
      progress.update({ totalFiles: manifest.files.length }, false);
    }
  }

  const safeFolderName = normalizeSafeRelativePath(
    manifest.folderName || remotePath,
  );

  const normalizedEntries = manifest.files.map((entry) => {
    const safeEntryRel = normalizeSafeRelativePath(entry && entry.relativePath);
    const combinedRel =
      safeEntryRel === safeFolderName ||
      safeEntryRel.startsWith(`${safeFolderName}/`)
        ? safeEntryRel
        : `${safeFolderName}/${safeEntryRel}`;
    const { destPath } = resolveSafeOutputPath(outDir, combinedRel);
    const fileUrl =
      entry && typeof entry.url === 'string'
        ? resolveSameOriginApiUrl(baseUrl, entry.url)
        : `${baseUrl}/api/files/${encodeRemotePath(combinedRel)}`;
    const needsDecrypt = shouldDecryptTarget(combinedRel, {
      decrypt,
      keepEncrypted,
    });
    return { combinedRel, destPath, fileUrl, needsDecrypt };
  });

  if (
    resume &&
    !keepEncrypted &&
    normalizedEntries.some((item) => item.needsDecrypt)
  ) {
    throw new Error(RESUME_DECRYPT_ERROR_MESSAGE);
  }

  const shouldDecryptManifest =
    !keepEncrypted && typeof getPassphrase === 'function';
  let resolvedPassphrase = null;
  if (
    shouldDecryptManifest &&
    (decrypt ||
      eagerPassphrase ||
      normalizedEntries.some((item) => item.needsDecrypt))
  ) {
    resolvedPassphrase = await getPassphrase();
  }

  const workerLimit = resolveDecryptConcurrency(
    decryptConcurrency ??
      Math.min(
        normalizeConcurrency(concurrency),
        getDefaultDecryptConcurrency(),
      ),
  );
  const runDecryptLimited = shouldDecryptManifest
    ? createConcurrencyLimiter(workerLimit)
    : null;

  const folderController = new AbortController();
  let onExternalAbort = null;
  if (signal) {
    if (signal.aborted) {
      folderController.abort(signal.reason);
    } else {
      onExternalAbort = () => folderController.abort(signal.reason);
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  try {
    const downloaded = await mapWithConcurrency(
      normalizedEntries,
      normalizeConcurrency(concurrency),
      async ({ combinedRel, destPath, fileUrl, needsDecrypt }) => {
        if (!shouldDecryptManifest || !needsDecrypt) {
          const res = await downloadUrlToFile({
            url: fileUrl,
            destPath,
            overwrite,
            rename,
            resume,
            verify,
            pin,
            createdDirs,
            inFlightDirs,
            fetchImpl,
            progress,
            label: combinedRel,
            addTotalFromHeader: manifest.totalBytes <= 0,
            bandwidthLimiter,
            signal: folderController.signal,
          });
          return {
            remotePath: combinedRel,
            localPath: res.path,
            size: res.bytesWritten,
            ...(res.resumed ? { resumed: true } : {}),
            ...(res.alreadyComplete ? { alreadyComplete: true } : {}),
          };
        }

        const targetDir = path.dirname(destPath);
        await ensureDirCached(targetDir, createdDirs, inFlightDirs);
        const tempEncPath = makeTempPath(targetDir, 'enc');

        try {
          await downloadUrlToFile({
            url: fileUrl,
            destPath: tempEncPath,
            overwrite: true,
            resume: false,
            verify,
            pin,
            createdDirs,
            inFlightDirs,
            fetchImpl,
            progress,
            label: combinedRel,
            addTotalFromHeader: manifest.totalBytes <= 0,
            bandwidthLimiter,
            signal: folderController.signal,
          });

          const passphrase =
            resolvedPassphrase !== null
              ? resolvedPassphrase
              : await getPassphrase();
          const decrypted = await runDecryptLimited(() =>
            decryptDownloadedFile({
              encryptedPath: tempEncPath,
              removeEncryptedSource: true,
              targetDir,
              outDir,
              fallbackName: path.basename(destPath),
              overwrite,
              passphrase,
              createdDirs,
              inFlightDirs,
              signal: folderController.signal,
            }),
          );

          return {
            remotePath: decrypted.remotePath,
            localPath: decrypted.localPath,
            size: decrypted.size,
            decrypted: true,
          };
        } catch (err) {
          await unlinkQuietly(tempEncPath);
          if (!folderController.signal.aborted) {
            folderController.abort(err);
          }
          throw err;
        }
      },
      { abortOnError: true },
    );

    return downloaded;
  } finally {
    if (signal && onExternalAbort) {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

async function downloadFolder(options) {
  const {
    baseUrl,
    remotePath,
    outDir,
    overwrite = false,
    rename = false,
    resume = false,
    verify = true,
    concurrency = DEFAULT_CONCURRENCY,
    archiveStream = true,
    pin = null,
    createdDirs = new Set(),
    inFlightDirs = new Map(),
    fetchImpl = fetch,
    progress = null,
    bandwidthLimiter = null,
    signal = null,
    decrypt = false,
    keepEncrypted = false,
    getPassphrase = null,
    eagerPassphrase = false,
    decryptConcurrency = null,
    maxPendingDecryptions = null,
  } = options;

  if (archiveStream && !resume) {
    const archiveUrl = `${baseUrl}/api/download-folder/${encodeRemotePath(remotePath)}?compress=0`;
    try {
      return await downloadArchiveToDir({
        url: archiveUrl,
        outDir,
        overwrite,
        rename,
        pin,
        createdDirs,
        inFlightDirs,
        fetchImpl,
        progress,
        bandwidthLimiter,
        signal,
        decrypt,
        keepEncrypted,
        getPassphrase,
        eagerPassphrase,
        decryptConcurrency,
        maxPendingDecryptions,
      });
    } catch (err) {
      if (!err || !err.archiveStreamUnsupported) {
        throw err;
      }
    }
  }

  return downloadFolderViaManifest({
    baseUrl,
    remotePath,
    outDir,
    overwrite,
    rename,
    resume,
    verify,
    concurrency,
    pin,
    createdDirs,
    inFlightDirs,
    fetchImpl,
    progress,
    bandwidthLimiter,
    signal,
    decrypt,
    keepEncrypted,
    getPassphrase,
    eagerPassphrase,
    decryptConcurrency,
  });
}

async function decryptDownloadedFile(options) {
  const {
    encryptedPath,
    removeEncryptedSource = true,
    targetDir,
    outDir,
    fallbackName,
    overwrite = false,
    rename = false,
    passphrase,
    createdDirs = null,
    inFlightDirs = null,
    signal = null,
  } = options;

  const resolvedTargetDir = path.resolve(targetDir);
  const resolvedOutDir = path.resolve(outDir);
  await ensureDirCached(resolvedTargetDir, createdDirs, inFlightDirs);

  const tempDecryptedPath = makeTempPath(resolvedTargetDir, 'dec');
  try {
    const decrypted = await decryptFileAesGcm({
      inputPath: encryptedPath,
      tempOutputPath: tempDecryptedPath,
      passphrase,
      fallbackName,
      signal,
    });

    const { destPath: finalDestPath } = resolveSafeOutputPath(
      resolvedTargetDir,
      decrypted.name,
    );

    const relativeFromOut = path.relative(resolvedOutDir, finalDestPath);
    if (
      !relativeFromOut ||
      relativeFromOut.startsWith('..') ||
      path.isAbsolute(relativeFromOut)
    ) {
      throw new Error(
        `Unsafe output path escapes destination directory: ${decrypted.name}`,
      );
    }

    await ensureDirCached(
      path.dirname(finalDestPath),
      createdDirs,
      inFlightDirs,
    );
    const committed = await commitTempFile(
      tempDecryptedPath,
      finalDestPath,
      overwrite,
      { rename },
    );

    if (removeEncryptedSource) {
      await unlinkQuietly(encryptedPath);
    }

    const committedRelativeFromOut = path.relative(
      resolvedOutDir,
      committed.path,
    );

    return {
      remotePath: committedRelativeFromOut.split(path.sep).join('/'),
      localPath: committed.path,
      size: decrypted.bytesWritten,
      mimeType: decrypted.mimeType,
      decrypted: true,
      renamed: committed.renamed,
    };
  } catch (err) {
    await unlinkQuietly(tempDecryptedPath);
    if (removeEncryptedSource) {
      await unlinkQuietly(encryptedPath);
    }
    throw err;
  }
}

async function streamFileToWritable(
  filePath,
  destinationStream,
  signal = null,
) {
  const readStream = fs.createReadStream(filePath);
  for await (const chunk of readStream) {
    if (signal && signal.aborted) {
      readStream.destroy();
      throw createAbortError('Download cancelled.');
    }
    await writeChunkWithBackpressure(destinationStream, chunk);
  }
}

async function downloadAndDecryptToStdout(options) {
  const {
    url,
    pin = null,
    extraHeaders = {},
    verify = true,
    fallbackName = 'decrypted-file',
    passphrase,
    stdout = process.stdout,
    fetchImpl = fetch,
    bandwidthLimiter = null,
    signal = null,
  } = options;

  const tempDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'airbridge-e2ee-'),
  );
  const tempEncPath = makeTempPath(tempDir, 'enc-stdout');
  const tempDecPath = makeTempPath(tempDir, 'dec-stdout');

  try {
    await downloadUrlToFile({
      url,
      destPath: tempEncPath,
      overwrite: true,
      resume: false,
      verify,
      pin,
      extraHeaders,
      fetchImpl,
      bandwidthLimiter,
      signal,
    });

    const decrypted = await decryptFileAesGcm({
      inputPath: tempEncPath,
      tempOutputPath: tempDecPath,
      passphrase,
      fallbackName,
      signal,
    });

    await streamFileToWritable(tempDecPath, stdout, signal);
    return {
      name: decrypted.name,
      mimeType: decrypted.mimeType,
      bytesWritten: decrypted.bytesWritten,
      decrypted: true,
    };
  } finally {
    await unlinkQuietly(tempEncPath);
    await unlinkQuietly(tempDecPath);
    try {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore temp directory cleanup failures
    }
  }
}

async function downloadAndMaybeDecryptFile(options) {
  const {
    url,
    destPath,
    remotePath,
    outDir,
    overwrite = false,
    rename = false,
    resume = false,
    verify = true,
    pin = null,
    extraHeaders = {},
    decrypt = false,
    keepEncrypted = false,
    getPassphrase = null,
    createdDirs = null,
    inFlightDirs = null,
    fetchImpl = fetch,
    progress = null,
    label = '',
    addTotalFromHeader = false,
    bandwidthLimiter = null,
    signal = null,
    maxRetries,
    retryBaseMs,
    retryMaxMs,
  } = options;

  const shouldDecrypt = shouldDecryptTarget(remotePath, {
    decrypt,
    keepEncrypted,
  });

  if (!shouldDecrypt) {
    const res = await downloadUrlToFile({
      url,
      destPath,
      overwrite,
      rename,
      resume,
      verify,
      pin,
      extraHeaders,
      createdDirs,
      inFlightDirs,
      fetchImpl,
      progress,
      label,
      addTotalFromHeader,
      bandwidthLimiter,
      signal,
      ...(maxRetries !== undefined ? { maxRetries } : {}),
      ...(retryBaseMs !== undefined ? { retryBaseMs } : {}),
      ...(retryMaxMs !== undefined ? { retryMaxMs } : {}),
    });
    return {
      remotePath,
      localPath: res.path,
      size: res.bytesWritten,
      ...(res.resumed ? { resumed: true } : {}),
      ...(res.alreadyComplete ? { alreadyComplete: true } : {}),
    };
  }

  if (resume) {
    throw new Error(RESUME_DECRYPT_ERROR_MESSAGE);
  }

  const targetDir = path.dirname(destPath);
  await ensureDirCached(targetDir, createdDirs, inFlightDirs);
  const tempEncPath = makeTempPath(targetDir, 'enc');

  try {
    await downloadUrlToFile({
      url,
      destPath: tempEncPath,
      overwrite: true,
      resume: false,
      verify,
      pin,
      extraHeaders,
      createdDirs,
      inFlightDirs,
      fetchImpl,
      progress,
      label,
      addTotalFromHeader,
      bandwidthLimiter,
      signal,
      ...(maxRetries !== undefined ? { maxRetries } : {}),
      ...(retryBaseMs !== undefined ? { retryBaseMs } : {}),
      ...(retryMaxMs !== undefined ? { retryMaxMs } : {}),
    });

    const passphrase = await getPassphrase();
    const decrypted = await decryptDownloadedFile({
      encryptedPath: tempEncPath,
      removeEncryptedSource: true,
      targetDir,
      outDir,
      fallbackName: path.basename(destPath),
      overwrite,
      rename,
      passphrase,
      createdDirs,
      inFlightDirs,
      signal,
    });

    return {
      remotePath: decrypted.remotePath,
      localPath: decrypted.localPath,
      size: decrypted.size,
      decrypted: true,
      ...(decrypted.renamed ? { renamed: true } : {}),
    };
  } catch (err) {
    await unlinkQuietly(tempEncPath);
    throw err;
  }
}

async function fetchShareLinkMeta({
  baseUrl,
  token,
  fetchImpl = fetch,
  signal = null,
}) {
  const metaUrl = `${baseUrl}/api/share/${encodeURIComponent(token)}/meta`;
  const response = await fetchImpl(metaUrl, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    ...(signal ? { signal } : {}),
  });

  if (!response.ok) {
    throw await parseErrorResponse(
      response,
      'Failed to fetch share link metadata',
    );
  }

  let meta;
  try {
    meta = await response.json();
  } catch {
    throw new Error('Server returned invalid JSON for share link metadata.');
  }

  if (!meta || typeof meta !== 'object') {
    throw new Error('Server returned empty share link metadata.');
  }

  if (meta.mode === 'receive') {
    throw new Error(
      'This share link is configured for receiving uploads only (mode: receive) and cannot be downloaded.',
    );
  }

  return meta;
}

async function verifyShareLinkPin({
  baseUrl,
  token,
  pin = null,
  promptPin = null,
  stdin = process.stdin,
  stderr = process.stderr,
  allowInteractive = true,
  fetchImpl = fetch,
  signal = null,
}) {
  let resolvedPin =
    typeof pin === 'string' && pin.trim().length > 0 ? pin.trim() : null;

  if (!resolvedPin) {
    const nonInteractiveError =
      'This share link requires a PIN. Pass --pin <pin> or set AIRBRIDGE_PIN.';
    let entered;
    if (typeof promptPin === 'function') {
      entered = await promptPin({
        prompt: 'Enter share link PIN: ',
        signal,
      });
    } else {
      if (!allowInteractive) {
        throw new Error(nonInteractiveError);
      }
      entered = await promptHiddenInput({
        prompt: 'Enter share link PIN: ',
        stdin,
        stderr,
        signal,
        nonInteractiveError,
      });
    }
    resolvedPin = typeof entered === 'string' ? entered.trim() : '';
  }

  if (!resolvedPin) {
    throw new Error('A PIN is required to access this share link.');
  }

  const verifyUrl = `${baseUrl}/api/share/${encodeURIComponent(token)}/verify`;
  const response = await fetchImpl(verifyUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ pin: resolvedPin }),
    ...(signal ? { signal } : {}),
  });

  if (!response.ok) {
    throw await parseErrorResponse(
      response,
      'Share link PIN verification failed',
    );
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error('Server returned invalid JSON for PIN verification.');
  }

  if (!payload || !payload.verified) {
    throw new Error('Incorrect PIN');
  }

  return typeof payload.accessToken === 'string' && payload.accessToken.trim()
    ? payload.accessToken.trim()
    : null;
}

async function requestShareLinkApproval({
  baseUrl,
  token,
  shareAccessToken = null,
  deviceLabel = null,
  pollIntervalMs = DEFAULT_APPROVAL_POLL_INTERVAL_MS,
  timeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS,
  stderr = process.stderr,
  json = false,
  fetchImpl = fetch,
  signal = null,
}) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (shareAccessToken) {
    headers['x-airbridge-share-access'] = shareAccessToken;
  }

  const label =
    typeof deviceLabel === 'string' && deviceLabel.trim()
      ? deviceLabel.trim()
      : `${os.hostname() || 'AirBridge'} CLI`;

  const reqUrl = `${baseUrl}/api/share/${encodeURIComponent(token)}/request-access`;
  const response = await fetchImpl(reqUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ deviceLabel: label }),
    ...(signal ? { signal } : {}),
  });

  if (!response.ok) {
    throw await parseErrorResponse(
      response,
      'Failed to request host approval for share link',
    );
  }

  let reqData;
  try {
    reqData = await response.json();
  } catch {
    throw new Error('Server returned invalid JSON for access request.');
  }

  if (reqData && reqData.status === 'approved' && reqData.approvalToken) {
    return reqData.approvalToken;
  }

  if (!reqData || reqData.status !== 'pending' || !reqData.requestId) {
    throw new Error(
      `Share link access request was not approved (status: ${reqData?.status || 'unknown'}).`,
    );
  }

  if (!json && stderr && typeof stderr.write === 'function') {
    stderr.write('Waiting for host approval...\n');
  }

  const statusUrl = `${baseUrl}/api/share/${encodeURIComponent(token)}/request-status/${encodeURIComponent(reqData.requestId)}`;
  const pollHeaders = { Accept: 'application/json' };
  if (shareAccessToken) {
    pollHeaders['x-airbridge-share-access'] = shareAccessToken;
  }

  const now = Date.now();
  const maxDeadline =
    now + Math.max(1000, Number(timeoutMs) || DEFAULT_APPROVAL_TIMEOUT_MS);
  const serverExpiry =
    typeof reqData.expiresAt === 'number' && Number.isFinite(reqData.expiresAt)
      ? reqData.expiresAt
      : maxDeadline;
  const deadline = Math.min(maxDeadline, serverExpiry + 1000);
  const interval = Math.max(
    10,
    Number(pollIntervalMs) || DEFAULT_APPROVAL_POLL_INTERVAL_MS,
  );

  while (true) {
    await sleepAbortable(interval, signal);

    const pollResp = await fetchImpl(statusUrl, {
      method: 'GET',
      headers: pollHeaders,
      ...(signal ? { signal } : {}),
    });

    if (!pollResp.ok) {
      throw await parseErrorResponse(
        pollResp,
        'Failed to check share link approval status',
      );
    }

    let statusData;
    try {
      statusData = await pollResp.json();
    } catch {
      throw new Error('Server returned invalid JSON for approval status.');
    }

    if (statusData && statusData.status === 'approved') {
      if (!statusData.approvalToken) {
        throw new Error(
          'Host approved request but server omitted approval token.',
        );
      }
      return statusData.approvalToken;
    }

    if (
      statusData &&
      (statusData.status === 'declined' ||
        statusData.status === 'denied' ||
        statusData.status === 'rejected')
    ) {
      throw new Error('Host declined the share link download request.');
    }

    if (statusData && statusData.status === 'expired') {
      throw new Error(
        'Share link approval request expired before the host responded.',
      );
    }

    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for host approval.');
    }
  }
}

async function downloadShareLink(options) {
  const {
    shareLink,
    outDir,
    toStdout = false,
    zip = false,
    overwrite = false,
    rename = false,
    resume = false,
    verify = true,
    pin = null,
    sender = null,
    decrypt = false,
    keepEncrypted = false,
    getPassphrase = null,
    concurrency = DEFAULT_CONCURRENCY,
    eagerPassphrase = false,
    decryptConcurrency = null,
    maxPendingDecryptions = null,
    promptPin = null,
    stdin = process.stdin,
    stderr = process.stderr,
    stdout = process.stdout,
    json = false,
    createdDirs = null,
    inFlightDirs = null,
    fetchImpl = fetch,
    progress = null,
    bandwidthLimiter = null,
    signal = null,
    approvalPollIntervalMs = DEFAULT_APPROVAL_POLL_INTERVAL_MS,
    approvalTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS,
  } = options;

  const { baseUrl, token } = shareLink;
  const meta = await fetchShareLinkMeta({ baseUrl, token, fetchImpl, signal });

  const needsPin = Boolean(meta.requirePin && !meta.verified);
  const needsApproval = !meta.autoAccept;
  const hasProgressPause = Boolean(
    progress &&
    typeof progress.pause === 'function' &&
    typeof progress.resume === 'function',
  );

  let shareAccessToken = null;
  let shareApprovalToken = null;
  if (needsPin || needsApproval) {
    if (hasProgressPause) {
      progress.pause();
    }
    try {
      if (needsPin) {
        shareAccessToken = await verifyShareLinkPin({
          baseUrl,
          token,
          pin,
          promptPin,
          stdin,
          stderr,
          allowInteractive: !json,
          fetchImpl,
          signal,
        });
      }

      if (needsApproval) {
        shareApprovalToken = await requestShareLinkApproval({
          baseUrl,
          token,
          shareAccessToken,
          deviceLabel: sender,
          pollIntervalMs: approvalPollIntervalMs,
          timeoutMs: approvalTimeoutMs,
          stderr,
          json,
          fetchImpl,
          signal,
        });
      }
    } finally {
      if (hasProgressPause) {
        progress.resume();
      }
    }
  }

  const shareHeaders = {};
  if (shareAccessToken) {
    shareHeaders['x-airbridge-share-access'] = shareAccessToken;
  }
  if (shareApprovalToken) {
    shareHeaders['x-airbridge-share-approval'] = shareApprovalToken;
  }

  const downloadUrl = `${baseUrl}/api/share/${encodeURIComponent(token)}/download`;
  const isZipResponse =
    (Boolean(meta.isBundle) &&
      Array.isArray(meta.items) &&
      meta.items.length > 1) ||
    Boolean(meta.isDirectory) ||
    Boolean(
      Array.isArray(meta.items) && meta.items[0] && meta.items[0].isDirectory,
    );

  if (isZipResponse) {
    const rawZipBase = String(meta.name || `AirBridge_Share_${token}`)
      .replace(/\.zip$/i, '')
      .trim();
    const safeZipBase = normalizeSafeRelativePath(
      path.posix.basename(rawZipBase) || `AirBridge_Share_${token}`,
    );
    const zipFilename = `${safeZipBase}.zip`;

    if (toStdout) {
      if (!zip) {
        throw new Error(
          'Cannot stream a shared folder or bundle to stdout without --zip.',
        );
      }
      const res = await downloadUrlToStream({
        url: downloadUrl,
        extraHeaders: shareHeaders,
        verify,
        destinationStream: stdout,
        fetchImpl,
        bandwidthLimiter,
        signal,
      });
      return [
        {
          remotePath: zipFilename,
          localPath: '-',
          size: res.bytesWritten,
        },
      ];
    }

    if (zip) {
      if (resume) {
        throw new Error(
          'Cannot combine --resume with --zip (ZIP archives are streamed dynamically and do not support byte-range resumption). Omit --zip to resume individual files, or pass --overwrite without --resume to replace an existing archive.',
        );
      }
      const { destPath } = resolveSafeOutputPath(outDir, zipFilename);
      const res = await downloadUrlToFile({
        url: downloadUrl,
        destPath,
        overwrite,
        rename,
        resume: false,
        verify,
        extraHeaders: shareHeaders,
        createdDirs,
        inFlightDirs,
        fetchImpl,
        progress,
        label: zipFilename,
        addTotalFromHeader: true,
        bandwidthLimiter,
        signal,
      });
      return [
        {
          remotePath: zipFilename,
          localPath: res.path,
          size: res.bytesWritten,
        },
      ];
    }

    if (resume) {
      throw new Error(
        'Cannot combine --resume with a shared folder or bundle ZIP download.',
      );
    }

    const hasEncryptedItems =
      Array.isArray(meta.items) &&
      meta.items.some((item) => item && isEncryptedPayloadFilename(item.name));

    return downloadArchiveToDir({
      url: downloadUrl,
      outDir,
      overwrite,
      rename,
      extraHeaders: shareHeaders,
      createdDirs,
      inFlightDirs,
      fetchImpl,
      progress,
      bandwidthLimiter,
      signal,
      decrypt,
      keepEncrypted,
      getPassphrase,
      eagerPassphrase: Boolean(eagerPassphrase || hasEncryptedItems),
      decryptConcurrency:
        decryptConcurrency !== null && decryptConcurrency !== undefined
          ? decryptConcurrency
          : Math.min(
              normalizeConcurrency(concurrency),
              getDefaultDecryptConcurrency(),
            ),
      maxPendingDecryptions,
    });
  }

  const rawFileName =
    (Array.isArray(meta.items) && meta.items[0] && meta.items[0].name) ||
    meta.name ||
    token;
  const safeFileName = normalizeSafeRelativePath(rawFileName);

  if (toStdout) {
    if (shouldDecryptTarget(safeFileName, { decrypt, keepEncrypted })) {
      const passphrase = await getPassphrase();
      const res = await downloadAndDecryptToStdout({
        url: downloadUrl,
        extraHeaders: shareHeaders,
        verify,
        fallbackName: safeFileName,
        passphrase,
        stdout,
        fetchImpl,
        bandwidthLimiter,
        signal,
      });
      return [
        {
          remotePath: res.name,
          localPath: '-',
          size: res.bytesWritten,
          decrypted: true,
        },
      ];
    }

    const res = await downloadUrlToStream({
      url: downloadUrl,
      extraHeaders: shareHeaders,
      verify,
      destinationStream: stdout,
      fetchImpl,
      bandwidthLimiter,
      signal,
    });
    return [
      {
        remotePath: safeFileName,
        localPath: '-',
        size: res.bytesWritten,
      },
    ];
  }

  const { destPath } = resolveSafeOutputPath(outDir, safeFileName);
  const fileEntry = await downloadAndMaybeDecryptFile({
    url: downloadUrl,
    destPath,
    remotePath: safeFileName,
    outDir,
    overwrite,
    rename,
    resume,
    verify,
    extraHeaders: shareHeaders,
    decrypt,
    keepEncrypted,
    getPassphrase,
    createdDirs,
    inFlightDirs,
    fetchImpl,
    progress,
    label: safeFileName,
    addTotalFromHeader: true,
    bandwidthLimiter,
    signal,
  });

  return [fileEntry];
}

async function downloadTargets(options) {
  const {
    baseUrl,
    targets = [],
    outDir = process.cwd(),
    toStdout = false,
    zip = false,
    all = false,
    overwrite = false,
    rename = false,
    resume = false,
    verify = true,
    concurrency = DEFAULT_CONCURRENCY,
    archiveStream = true,
    pin = null,
    sender = null,
    decrypt = false,
    keepEncrypted = false,
    passphrase = null,
    passphraseEnv = null,
    passphraseFile = null,
    env = process.env,
    cwd = process.cwd(),
    stdin = process.stdin,
    stderr = process.stderr,
    stdout = process.stdout,
    json = false,
    promptPassphrase = null,
    promptPin = null,
    approvalPollIntervalMs = DEFAULT_APPROVAL_POLL_INTERVAL_MS,
    approvalTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS,
    fetchImpl = fetch,
    progress = null,
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
    signal = null,
  } = options;

  if (rename && overwrite) {
    throw new Error('Cannot combine --rename with --overwrite.');
  }

  if (rename && resume) {
    throw new Error('Cannot combine --rename with --resume.');
  }

  const limiter = resolveReceiveLimiter(bandwidthLimiter, throttleBytesPerSec);

  if (decrypt && keepEncrypted) {
    throw new Error('Cannot combine --decrypt with --keep-encrypted.');
  }

  if (
    resume &&
    !keepEncrypted &&
    (decrypt ||
      passphrase !== null ||
      passphraseEnv !== null ||
      passphraseFile !== null)
  ) {
    throw new Error(RESUME_DECRYPT_ERROR_MESSAGE);
  }

  if (all && targets.length > 0) {
    throw new Error('Cannot specify both --all and explicit remote paths.');
  }

  if (!all && targets.length === 0) {
    throw new Error(
      'At least one remote file or folder path is required (or pass --all).',
    );
  }

  if (toStdout && !all && targets.length > 1) {
    throw new Error('Cannot stream multiple targets to stdout.');
  }

  if (toStdout && all && !zip) {
    throw new Error('Cannot stream --all to stdout without --zip.');
  }

  if (resume && zip) {
    throw new Error(
      'Cannot combine --resume with --zip (ZIP archives are streamed dynamically and do not support byte-range resumption). Omit --zip to resume individual files, or pass --overwrite without --resume to replace an existing archive.',
    );
  }

  const parsedShareLinks = targets.map((t) => parseShareLinkUrl(t));
  const hasShareLinks = parsedShareLinks.some(Boolean);
  const hasNonShareTargets = parsedShareLinks.some((item) => !item);
  if (hasShareLinks && hasNonShareTargets) {
    throw new Error(
      'Cannot mix share-link URLs and vault paths in a single "get" command.',
    );
  }

  const activeProgress = toStdout ? null : progress;
  const hasActiveProgressPause = Boolean(
    activeProgress &&
    typeof activeProgress.pause === 'function' &&
    typeof activeProgress.resume === 'function',
  );

  const wrappedPromptPassphrase =
    typeof promptPassphrase === 'function'
      ? async (promptOpts) => {
          if (hasActiveProgressPause) {
            activeProgress.pause();
          }
          try {
            return await promptPassphrase(promptOpts);
          } finally {
            if (hasActiveProgressPause) {
              activeProgress.resume();
            }
          }
        }
      : hasActiveProgressPause && !json
        ? async ({ prompt, signal: promptSignal, nonInteractiveError }) => {
            activeProgress.pause();
            try {
              return await promptHiddenInput({
                prompt,
                stdin,
                stderr,
                signal: promptSignal,
                nonInteractiveError,
              });
            } finally {
              activeProgress.resume();
            }
          }
        : undefined;

  const getPassphrase = createCachedPassphraseResolver({
    passphrase,
    passphraseEnv,
    passphraseFile,
    env,
    cwd,
    promptPassphrase: wrappedPromptPassphrase,
    stdin,
    stderr,
    signal,
    allowInteractive: !json,
  });

  if (activeProgress) {
    activeProgress.start({
      phase: 'Downloading',
      totalBytes: null,
      totalFiles: null,
    });
  }

  const createdDirs = new Set();
  const inFlightDirs = new Map();
  const downloaded = [];

  const eagerPassphrase = Boolean(
    decrypt ||
    passphrase !== null ||
    passphraseEnv !== null ||
    passphraseFile !== null,
  );
  const effectiveDecryptConcurrency = Math.min(
    normalizeConcurrency(concurrency),
    getDefaultDecryptConcurrency(),
  );

  const downloadTargetFolder = async (
    remotePath,
    useArchiveStream = archiveStream,
  ) => {
    return downloadFolder({
      baseUrl,
      remotePath,
      outDir,
      overwrite,
      rename,
      resume,
      verify,
      concurrency,
      archiveStream: useArchiveStream,
      pin,
      createdDirs,
      inFlightDirs,
      fetchImpl,
      progress: activeProgress,
      bandwidthLimiter: limiter,
      signal,
      decrypt,
      keepEncrypted,
      getPassphrase,
      eagerPassphrase,
      decryptConcurrency: effectiveDecryptConcurrency,
    });
  };

  try {
    if (hasShareLinks) {
      if (toStdout) {
        const entries = await downloadShareLink({
          shareLink: parsedShareLinks[0],
          outDir,
          toStdout: true,
          zip,
          overwrite,
          resume,
          verify,
          pin,
          sender,
          decrypt,
          keepEncrypted,
          getPassphrase,
          concurrency,
          promptPin,
          stdin,
          stderr,
          stdout,
          json,
          createdDirs,
          inFlightDirs,
          fetchImpl,
          progress: null,
          bandwidthLimiter: limiter,
          signal,
          approvalPollIntervalMs,
          approvalTimeoutMs,
        });
        const totalBytes = entries.reduce(
          (sum, f) => sum + (Number(f.size) || 0),
          0,
        );
        return {
          mode: 'stdout',
          files: entries,
          totalBytes,
        };
      }

      for (const shareLink of parsedShareLinks) {
        const entries = await downloadShareLink({
          shareLink,
          outDir,
          toStdout: false,
          zip,
          overwrite,
          rename,
          resume,
          verify,
          pin,
          sender,
          decrypt,
          keepEncrypted,
          getPassphrase,
          concurrency,
          eagerPassphrase,
          decryptConcurrency: effectiveDecryptConcurrency,
          promptPin,
          stdin,
          stderr,
          stdout,
          json,
          createdDirs,
          inFlightDirs,
          fetchImpl,
          progress: activeProgress,
          bandwidthLimiter: limiter,
          signal,
          approvalPollIntervalMs,
          approvalTimeoutMs,
        });
        downloaded.push(...entries);
      }

      const totalBytes = downloaded.reduce(
        (sum, f) => sum + (Number(f.size) || 0),
        0,
      );
      return {
        mode: 'files',
        outDir: path.resolve(outDir),
        files: downloaded,
        totalBytes,
      };
    }

    if (all) {
      if (zip) {
        const url = `${baseUrl}/api/download-zip`;
        if (toStdout) {
          const res = await downloadUrlToStream({
            url,
            pin,
            verify,
            destinationStream: stdout,
            fetchImpl,
            bandwidthLimiter: limiter,
            signal,
          });
          return {
            mode: 'stdout',
            files: [
              {
                remotePath: 'AirBridge_Files.zip',
                localPath: '-',
                size: res.bytesWritten,
              },
            ],
            totalBytes: res.bytesWritten,
          };
        }
        const { destPath } = resolveSafeOutputPath(
          outDir,
          'AirBridge_Files.zip',
        );
        const res = await downloadUrlToFile({
          url,
          destPath,
          overwrite,
          rename,
          resume,
          verify,
          pin,
          createdDirs,
          inFlightDirs,
          fetchImpl,
          progress: activeProgress,
          label: 'AirBridge_Files.zip',
          addTotalFromHeader: true,
          bandwidthLimiter: limiter,
          signal,
        });
        downloaded.push({
          remotePath: 'AirBridge_Files.zip',
          localPath: res.path,
          size: res.bytesWritten,
        });
        return {
          mode: 'files',
          outDir: path.resolve(outDir),
          files: downloaded,
          totalBytes: res.bytesWritten,
        };
      }

      if (archiveStream && !resume) {
        try {
          const processed = await downloadArchiveToDir({
            url: `${baseUrl}/api/download-zip?compress=0`,
            outDir,
            overwrite,
            rename,
            pin,
            createdDirs,
            inFlightDirs,
            fetchImpl,
            progress: activeProgress,
            bandwidthLimiter: limiter,
            signal,
            decrypt,
            keepEncrypted,
            getPassphrase,
            eagerPassphrase,
            decryptConcurrency: effectiveDecryptConcurrency,
          });
          const totalBytes = processed.reduce(
            (sum, f) => sum + (Number(f.size) || 0),
            0,
          );
          return {
            mode: 'files',
            outDir: path.resolve(outDir),
            files: processed,
            totalBytes,
          };
        } catch (err) {
          if (!err || !err.archiveStreamUnsupported) {
            throw err;
          }
        }
      }

      const { files } = await listRemoteFiles({ baseUrl, pin, fetchImpl });
      const perItemResults = await mapWithConcurrency(
        files,
        normalizeConcurrency(concurrency),
        async (item) => {
          const safeName = normalizeSafeRelativePath(item.name);
          if (item.isDirectory) {
            return downloadTargetFolder(safeName, false);
          }
          const { destPath } = resolveSafeOutputPath(outDir, safeName);
          const url = `${baseUrl}/api/files/${encodeRemotePath(safeName)}`;
          const fileEntry = await downloadAndMaybeDecryptFile({
            url,
            destPath,
            remotePath: safeName,
            outDir,
            overwrite,
            rename,
            resume,
            verify,
            pin,
            decrypt,
            keepEncrypted,
            getPassphrase,
            createdDirs,
            inFlightDirs,
            fetchImpl,
            progress: activeProgress,
            label: safeName,
            addTotalFromHeader: true,
            bandwidthLimiter: limiter,
            signal,
          });
          return [fileEntry];
        },
        { abortOnError: true },
      );

      for (const batch of perItemResults) {
        downloaded.push(...batch);
      }

      const totalBytes = downloaded.reduce(
        (sum, f) => sum + (Number(f.size) || 0),
        0,
      );
      return {
        mode: 'files',
        outDir: path.resolve(outDir),
        files: downloaded,
        totalBytes,
      };
    }

    if (toStdout) {
      const safeTarget = normalizeSafeRelativePath(targets[0]);
      const encodedTarget = encodeRemotePath(safeTarget);

      if (zip) {
        const url = `${baseUrl}/api/download-folder/${encodedTarget}`;
        const res = await downloadUrlToStream({
          url,
          pin,
          verify,
          destinationStream: stdout,
          fetchImpl,
          bandwidthLimiter: limiter,
          signal,
        });
        return {
          mode: 'stdout',
          files: [
            { remotePath: safeTarget, localPath: '-', size: res.bytesWritten },
          ],
          totalBytes: res.bytesWritten,
        };
      }

      const fileUrl = `${baseUrl}/api/files/${encodedTarget}`;
      try {
        if (shouldDecryptTarget(safeTarget, { decrypt, keepEncrypted })) {
          const passphraseValue = await getPassphrase();
          const res = await downloadAndDecryptToStdout({
            url: fileUrl,
            pin,
            verify,
            fallbackName: safeTarget,
            passphrase: passphraseValue,
            stdout,
            fetchImpl,
            bandwidthLimiter: limiter,
            signal,
          });
          return {
            mode: 'stdout',
            files: [
              {
                remotePath: res.name,
                localPath: '-',
                size: res.bytesWritten,
                decrypted: true,
              },
            ],
            totalBytes: res.bytesWritten,
          };
        }

        const res = await downloadUrlToStream({
          url: fileUrl,
          pin,
          verify,
          destinationStream: stdout,
          fetchImpl,
          bandwidthLimiter: limiter,
          signal,
        });
        return {
          mode: 'stdout',
          files: [
            { remotePath: safeTarget, localPath: '-', size: res.bytesWritten },
          ],
          totalBytes: res.bytesWritten,
        };
      } catch (err) {
        if (err && err.statusCode === 400 && /not a file/i.test(err.message)) {
          throw new Error(
            `Cannot stream directory "${safeTarget}" to stdout without --zip.`,
          );
        }
        throw err;
      }
    }

    const normalizedTargets = targets.map((rawTarget) =>
      normalizeSafeRelativePath(rawTarget),
    );

    // For multi-target non-zip downloads, query targeted batch metadata once instead of scanning the vault
    let targetStatMap = null;
    if (!zip && normalizedTargets.length > 1) {
      try {
        targetStatMap = await statRemoteTargets({
          baseUrl,
          paths: normalizedTargets,
          pin,
          fetchImpl,
          signal,
        });
      } catch (err) {
        if (err && (err.statusCode === 404 || err.statusCode === 405)) {
          targetStatMap = null;
        } else {
          throw err;
        }
      }

      if (targetStatMap && activeProgress) {
        let preseededBytes = 0;
        for (const safeTarget of normalizedTargets) {
          const entry = targetStatMap.get(safeTarget);
          if (entry && entry.exists && !entry.isDirectory && entry.size > 0) {
            preseededBytes += entry.size;
          }
        }
        if (preseededBytes > 0) {
          activeProgress.addTotalBytes(preseededBytes);
        }
      }
    }

    const perTargetResults = await mapWithConcurrency(
      normalizedTargets,
      normalizeConcurrency(concurrency),
      async (safeTarget) => {
        const encodedTarget = encodeRemotePath(safeTarget);

        if (zip) {
          const url = `${baseUrl}/api/download-folder/${encodedTarget}`;
          const zipName = `${path.posix.basename(safeTarget)}.zip`;
          const { destPath } = resolveSafeOutputPath(outDir, zipName);
          const res = await downloadUrlToFile({
            url,
            destPath,
            overwrite,
            rename,
            resume,
            verify,
            pin,
            createdDirs,
            inFlightDirs,
            fetchImpl,
            progress: activeProgress,
            label: zipName,
            addTotalFromHeader: true,
            bandwidthLimiter: limiter,
            signal,
          });
          return [
            {
              remotePath: safeTarget,
              localPath: res.path,
              size: res.bytesWritten,
            },
          ];
        }

        const statEntry = targetStatMap ? targetStatMap.get(safeTarget) : null;
        const isKnownDir = Boolean(
          statEntry && statEntry.exists && statEntry.isDirectory,
        );

        if (isKnownDir) {
          return downloadTargetFolder(safeTarget);
        }

        const hasPreseededSize = Boolean(
          statEntry &&
          statEntry.exists &&
          !statEntry.isDirectory &&
          statEntry.size > 0,
        );

        // Target is either a file or a directory (top-level or nested, resolved via HTTP 400 fallback when stat is skipped/unsupported)
        const fileUrl = `${baseUrl}/api/files/${encodedTarget}`;
        const { destPath } = resolveSafeOutputPath(outDir, safeTarget);
        try {
          const fileEntry = await downloadAndMaybeDecryptFile({
            url: fileUrl,
            destPath,
            remotePath: safeTarget,
            outDir,
            overwrite,
            rename,
            resume,
            verify,
            pin,
            decrypt,
            keepEncrypted,
            getPassphrase,
            createdDirs,
            inFlightDirs,
            fetchImpl,
            progress: activeProgress,
            label: safeTarget,
            addTotalFromHeader: !hasPreseededSize,
            bandwidthLimiter: limiter,
            signal,
          });
          return [fileEntry];
        } catch (err) {
          if (
            err &&
            err.statusCode === 400 &&
            /not a file/i.test(err.message)
          ) {
            return downloadTargetFolder(safeTarget);
          }
          throw err;
        }
      },
      { abortOnError: true },
    );

    for (const batch of perTargetResults) {
      downloaded.push(...batch);
    }

    const totalBytes = downloaded.reduce(
      (sum, f) => sum + (Number(f.size) || 0),
      0,
    );
    return {
      mode: 'files',
      outDir: path.resolve(outDir),
      files: downloaded,
      totalBytes,
    };
  } finally {
    if (activeProgress) {
      activeProgress.finish();
    }
  }
}

module.exports = {
  DEFAULT_CONCURRENCY,
  getResumeSidecarPath,
  getSha256CheckpointPath,
  parseShareLinkUrl,
  shouldDecryptTarget,
  normalizeSafeRelativePath,
  resolveSafeOutputPath,
  encodeRemotePath,
  ensureDirCached,
  listRemoteFiles,
  statRemoteTargets,
  downloadUrlToFile,
  downloadAndMaybeDecryptFile,
  downloadArchiveToDir,
  downloadFolderViaManifest,
  resolveDecryptConcurrency,
  downloadShareLink,
  downloadTargets,
};
