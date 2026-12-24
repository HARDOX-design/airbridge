'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createBandwidthLimiter } = require('../../server/lib/bandwidthLimiter');
const { mapWithConcurrency } = require('../../server/lib/concurrency');
const {
  writeChunkWithBackpressure,
  openOutputFileStream,
  closeOutputFileStream,
  cleanupOutputFileStream,
  extractZipStream,
} = require('./zipExtract');
const { SerializableSha256 } = require('./serializableSha256');
const { buildAuthHeaders, parseErrorResponse } = require('./httpHelpers');

const DEFAULT_CONCURRENCY = 6;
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
      const err = new Error('Download cancelled.');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      throw err;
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

async function downloadUrlToStream(options) {
  const {
    url,
    pin = null,
    destinationStream,
    fetchImpl = fetch,
    progress = null,
    label = '',
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
    signal = null,
  } = options;

  const limiter = resolveReceiveLimiter(bandwidthLimiter, throttleBytesPerSec);

  const response = await fetchImpl(url, {
    method: 'GET',
    headers: buildAuthHeaders(pin),
    ...(signal ? { signal } : {}),
  });

  if (!response.ok) {
    throw await parseErrorResponse(response, 'Download failed');
  }

  const contentLength = parseContentLength(response.headers);
  if (progress && contentLength !== null) {
    progress.addTotalBytes(contentLength);
  }

  const bytesWritten = await pipeResponseBodyToStream(
    response,
    destinationStream,
    progress ? (delta) => progress.addBytes(delta, label) : null,
    { bandwidthLimiter: limiter, signal },
  );
  return { bytesWritten, contentLength };
}

async function downloadUrlToFile(options) {
  const {
    url,
    destPath,
    overwrite = false,
    rename = false,
    resume = false,
    pin = null,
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
  } = options;

  if (rename && overwrite) {
    throw new Error('Cannot combine --rename with --overwrite.');
  }
  if (rename && resume) {
    throw new Error('Cannot combine --rename with --resume.');
  }

  const limiter = resolveReceiveLimiter(bandwidthLimiter, throttleBytesPerSec);
  const sidecarPath = getResumeSidecarPath(destPath);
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

  const extraHeaders = {};
  if (resume) {
    extraHeaders['X-Request-Content-SHA256'] = '1';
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
  const rawResponseResumeToken = getHeader('x-airbridge-resume-token');
  const responseResumeToken =
    typeof rawResponseResumeToken === 'string' && rawResponseResumeToken.trim()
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
        const { fileStream } = await openOutputFileStream(destPath, overwrite, {
          flags: overwrite ? 'w' : 'wx',
          isAppend: false,
        });
        await closeOutputFileStream(fileStream);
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

      if (serverSha256) {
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
          const checksumErr = new Error(
            'Source file changed on host during pause (SHA-256 mismatch). Discarded stale partial file; please restart download from 0%.',
          );
          checksumErr.code = 'ECHECKSUM';
          throw checksumErr;
        }
      }
      await removeResumeSidecar(sidecarPath);
      await removeSha256Checkpoint(destPath);
      if (progress) {
        if (addTotalFromHeader && existingSize > 0) {
          progress.addTotalBytes(existingSize);
        }
        if (
          existingSize > 0 &&
          typeof progress.addPreexistingBytes === 'function'
        ) {
          progress.addPreexistingBytes(existingSize, label);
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

  const isPartialAppend = resume && existingSize > 0 && response.status === 206;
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
      throw new Error(
        `Server returned unexpected Content-Range "${contentRange}" for resume offset ${existingSize}.`,
      );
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
        throw new Error(
          `Server returned unexpected Content-Range "${contentRange}" for resume offset 0.`,
        );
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
    if (resume) {
      if (isPartialAppend) {
        hasher = await loadSha256Checkpoint(destPath, existingStat, {
          expectedSize: expectedTotalSize,
          serverSha256,
        });
        if (!hasher && serverSha256) {
          hasher = await hashFilePrefix(destPath, existingSize);
        }
      } else {
        await removeSha256Checkpoint(destPath);
        hasher = crypto.createHash('sha256');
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
      if (addTotalFromHeader) {
        if (isPartialAppend) {
          const fullTotal =
            contentLength !== null
              ? existingSize + contentLength
              : expectedTotalSize;
          if (fullTotal !== null && fullTotal > 0) {
            progress.addTotalBytes(fullTotal);
          }
        } else if (contentLength !== null) {
          progress.addTotalBytes(contentLength);
        }
      }
      if (
        isPartialAppend &&
        existingSize > 0 &&
        typeof progress.addPreexistingBytes === 'function'
      ) {
        progress.addPreexistingBytes(existingSize, label);
      }
    }

    const bytesWritten = await pipeResponseBodyToStream(
      response,
      fileStream,
      (delta) => {
        bytesWrittenThisAttempt += delta;
        if (progress) {
          progress.addBytes(delta, label);
        }
      },
      { bandwidthLimiter: limiter, signal, hasher },
    );
    await closeOutputFileStream(fileStream);

    if (resume && serverSha256) {
      const localSha256 = hasher
        ? hasher.digest('hex')
        : await computeLocalFileSha256(localPath);
      if (localSha256 !== serverSha256) {
        try {
          await fs.promises.unlink(localPath);
        } catch {
          // Ignore cleanup failures
        }
        await removeResumeSidecar(sidecarPath);
        await removeSha256Checkpoint(destPath);
        const checksumErr = new Error(
          'Source file changed on host during pause (SHA-256 mismatch). Discarded stale partial file; please restart download from 0%.',
        );
        checksumErr.code = 'ECHECKSUM';
        throw checksumErr;
      }
    }

    if (resume) {
      await removeResumeSidecar(sidecarPath);
      await removeSha256Checkpoint(destPath);
    }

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
      preservePartial: resume,
    });
    if (
      resume &&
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
}

async function downloadArchiveToDir(options) {
  const {
    url,
    outDir,
    overwrite = false,
    rename = false,
    pin = null,
    createdDirs = null,
    inFlightDirs = null,
    fetchImpl = fetch,
    progress = null,
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
    signal = null,
  } = options;

  const limiter = resolveReceiveLimiter(bandwidthLimiter, throttleBytesPerSec);

  const response = await fetchImpl(url, {
    method: 'GET',
    headers: buildAuthHeaders(pin),
    ...(signal ? { signal } : {}),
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

  let stream = response.body;
  if (!stream) {
    if (typeof response.arrayBuffer === 'function') {
      const buf = Buffer.from(await response.arrayBuffer());
      stream = Readable.from([buf]);
    } else {
      throw new Error('Archive response has no readable body.');
    }
  }

  let throttleTransform = null;
  if (limiter && limiter.getRate() > 0) {
    const nodeStream =
      typeof stream.getReader === 'function'
        ? Readable.fromWeb(stream)
        : stream;
    throttleTransform = limiter.createThrottleTransform({ signal });
    nodeStream.pipe(throttleTransform);
    stream = throttleTransform;
  }

  try {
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
  } catch (err) {
    if (throttleTransform && !throttleTransform.destroyed) {
      throttleTransform.destroy();
    }
    if (response.body && typeof response.body.cancel === 'function') {
      response.body.cancel().catch(() => {});
    }
    throw err;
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
    concurrency = DEFAULT_CONCURRENCY,
    pin = null,
    createdDirs = new Set(),
    inFlightDirs = new Map(),
    fetchImpl = fetch,
    progress = null,
    bandwidthLimiter = null,
    signal = null,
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

  const downloaded = await mapWithConcurrency(
    manifest.files,
    normalizeConcurrency(concurrency),
    async (entry) => {
      const safeEntryRel = normalizeSafeRelativePath(
        entry && entry.relativePath,
      );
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

      const res = await downloadUrlToFile({
        url: fileUrl,
        destPath,
        overwrite,
        rename,
        resume,
        pin,
        createdDirs,
        inFlightDirs,
        fetchImpl,
        progress,
        label: combinedRel,
        addTotalFromHeader: manifest.totalBytes <= 0,
        bandwidthLimiter,
        signal,
      });
      return {
        remotePath: combinedRel,
        localPath: res.path,
        size: res.bytesWritten,
        ...(res.resumed ? { resumed: true } : {}),
        ...(res.alreadyComplete ? { alreadyComplete: true } : {}),
      };
    },
    { abortOnError: true },
  );

  return downloaded;
}

async function downloadFolder(options) {
  const {
    baseUrl,
    remotePath,
    outDir,
    overwrite = false,
    rename = false,
    resume = false,
    concurrency = DEFAULT_CONCURRENCY,
    archiveStream = true,
    pin = null,
    createdDirs = new Set(),
    inFlightDirs = new Map(),
    fetchImpl = fetch,
    progress = null,
    bandwidthLimiter = null,
    signal = null,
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
    concurrency,
    pin,
    createdDirs,
    inFlightDirs,
    fetchImpl,
    progress,
    bandwidthLimiter,
    signal,
  });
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
    concurrency = DEFAULT_CONCURRENCY,
    archiveStream = true,
    pin = null,
    stdout = process.stdout,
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

  const activeProgress = toStdout ? null : progress;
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

  const downloadTargetFolder = (remotePath, useArchiveStream = archiveStream) =>
    downloadFolder({
      baseUrl,
      remotePath,
      outDir,
      overwrite,
      rename,
      resume,
      concurrency,
      archiveStream: useArchiveStream,
      pin,
      createdDirs,
      inFlightDirs,
      fetchImpl,
      progress: activeProgress,
      bandwidthLimiter: limiter,
      signal,
    });

  try {
    if (all) {
      if (zip) {
        const url = `${baseUrl}/api/download-zip`;
        if (toStdout) {
          const res = await downloadUrlToStream({
            url,
            pin,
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
          const extracted = await downloadArchiveToDir({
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
          });
          const totalBytes = extracted.reduce(
            (sum, f) => sum + (Number(f.size) || 0),
            0,
          );
          return {
            mode: 'files',
            outDir: path.resolve(outDir),
            files: extracted,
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
          const res = await downloadUrlToFile({
            url,
            destPath,
            overwrite,
            rename,
            resume,
            pin,
            createdDirs,
            inFlightDirs,
            fetchImpl,
            progress: activeProgress,
            label: safeName,
            addTotalFromHeader: true,
            bandwidthLimiter: limiter,
            signal,
          });
          return [
            {
              remotePath: safeName,
              localPath: res.path,
              size: res.bytesWritten,
              ...(res.resumed ? { resumed: true } : {}),
              ...(res.alreadyComplete ? { alreadyComplete: true } : {}),
            },
          ];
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
        const res = await downloadUrlToStream({
          url: fileUrl,
          pin,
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
          const res = await downloadUrlToFile({
            url: fileUrl,
            destPath,
            overwrite,
            rename,
            resume,
            pin,
            createdDirs,
            inFlightDirs,
            fetchImpl,
            progress: activeProgress,
            label: safeTarget,
            addTotalFromHeader: !hasPreseededSize,
            bandwidthLimiter: limiter,
            signal,
          });
          return [
            {
              remotePath: safeTarget,
              localPath: res.path,
              size: res.bytesWritten,
              ...(res.resumed ? { resumed: true } : {}),
              ...(res.alreadyComplete ? { alreadyComplete: true } : {}),
            },
          ];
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
  normalizeSafeRelativePath,
  resolveSafeOutputPath,
  encodeRemotePath,
  ensureDirCached,
  listRemoteFiles,
  statRemoteTargets,
  downloadUrlToFile,
  downloadTargets,
};
