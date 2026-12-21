'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');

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

function buildAuthHeaders(pin, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (pin) {
    headers['X-AirBridge-Pin'] = pin;
  }
  return headers;
}

async function parseErrorResponse(response, fallbackMessage) {
  let payload = null;
  try {
    const contentType =
      response.headers && typeof response.headers.get === 'function'
        ? response.headers.get('content-type') || ''
        : '';
    if (contentType.includes('application/json')) {
      payload = await response.json();
    } else {
      const text = await response.text();
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = { error: text.trim().slice(0, 200) };
        }
      }
    }
  } catch {
    payload = null;
  }

  const reason =
    (payload && payload.error) ||
    `${fallbackMessage} (HTTP ${response.status})`;
  const err = new Error(reason);
  err.statusCode = response.status;
  return err;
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

async function writeChunkWithBackpressure(stream, chunk) {
  const canContinue = stream.write(chunk);
  if (canContinue) {
    return;
  }
  await new Promise((resolve, reject) => {
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      stream.off('drain', onDrain);
      stream.off('error', onError);
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
  });
}

async function pipeResponseBodyToStream(response, destinationStream) {
  let bytesWritten = 0;

  if (!response.body) {
    if (typeof response.arrayBuffer === 'function') {
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.length > 0) {
        await writeChunkWithBackpressure(destinationStream, buf);
        bytesWritten += buf.length;
      }
    }
    return bytesWritten;
  }

  const iterable =
    typeof response.body.getReader === 'function'
      ? Readable.fromWeb(response.body)
      : response.body;

  for await (const chunk of iterable) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.length > 0) {
      await writeChunkWithBackpressure(destinationStream, buf);
      bytesWritten += buf.length;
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
  const { url, pin = null, destinationStream, fetchImpl = fetch } = options;

  const response = await fetchImpl(url, {
    method: 'GET',
    headers: buildAuthHeaders(pin),
  });

  if (!response.ok) {
    throw await parseErrorResponse(response, 'Download failed');
  }

  const bytesWritten = await pipeResponseBodyToStream(
    response,
    destinationStream,
  );
  return { bytesWritten };
}

async function downloadUrlToFile(options) {
  const {
    url,
    destPath,
    overwrite = false,
    pin = null,
    fetchImpl = fetch,
  } = options;

  const response = await fetchImpl(url, {
    method: 'GET',
    headers: buildAuthHeaders(pin),
  });

  if (!response.ok) {
    throw await parseErrorResponse(response, 'Download failed');
  }

  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });

  let createdFile = false;
  let fileStream;
  try {
    fileStream = fs.createWriteStream(destPath, {
      flags: overwrite ? 'w' : 'wx',
    });

    await new Promise((resolve, reject) => {
      const onOpen = () => {
        createdFile = true;
        cleanup();
        resolve();
      };
      const onError = (err) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        fileStream.off('open', onOpen);
        fileStream.off('error', onError);
      };
      fileStream.once('open', onOpen);
      fileStream.once('error', onError);
    });

    const bytesWritten = await pipeResponseBodyToStream(response, fileStream);

    await new Promise((resolve, reject) => {
      fileStream.once('error', reject);
      fileStream.end(() => resolve());
    });

    return {
      path: destPath,
      bytesWritten,
    };
  } catch (err) {
    if (fileStream && !fileStream.destroyed) {
      fileStream.destroy();
    }
    if (createdFile && !overwrite) {
      try {
        await fs.promises.unlink(destPath);
      } catch {
        // Ignore cleanup failures
      }
    }
    if (err && err.code === 'EEXIST') {
      const existsErr = new Error(
        `Destination file already exists: ${destPath}. Pass --overwrite to replace it.`,
      );
      existsErr.code = 'EEXIST';
      throw existsErr;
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
    pin = null,
    fetchImpl = fetch,
  } = options;

  const manifest = await fetchFolderManifest({
    baseUrl,
    remotePath,
    pin,
    fetchImpl,
  });

  const safeFolderName = normalizeSafeRelativePath(
    manifest.folderName || remotePath,
  );
  const downloaded = [];

  for (const entry of manifest.files) {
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

    const res = await downloadUrlToFile({
      url: fileUrl,
      destPath,
      overwrite,
      pin,
      fetchImpl,
    });
    downloaded.push({
      remotePath: combinedRel,
      localPath: res.path,
      size: res.bytesWritten,
    });
  }

  return downloaded;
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
    pin = null,
    stdout = process.stdout,
    fetchImpl = fetch,
  } = options;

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

  const downloaded = [];

  if (all) {
    if (zip) {
      const url = `${baseUrl}/api/download-zip`;
      if (toStdout) {
        const res = await downloadUrlToStream({
          url,
          pin,
          destinationStream: stdout,
          fetchImpl,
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
      const { destPath } = resolveSafeOutputPath(outDir, 'AirBridge_Files.zip');
      const res = await downloadUrlToFile({
        url,
        destPath,
        overwrite,
        pin,
        fetchImpl,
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

    const { files } = await listRemoteFiles({ baseUrl, pin, fetchImpl });
    for (const item of files) {
      const safeName = normalizeSafeRelativePath(item.name);
      if (item.isDirectory) {
        const folderFiles = await downloadFolderViaManifest({
          baseUrl,
          remotePath: safeName,
          outDir,
          overwrite,
          pin,
          fetchImpl,
        });
        downloaded.push(...folderFiles);
      } else {
        const { destPath } = resolveSafeOutputPath(outDir, safeName);
        const url = `${baseUrl}/api/files/${encodeRemotePath(safeName)}`;
        const res = await downloadUrlToFile({
          url,
          destPath,
          overwrite,
          pin,
          fetchImpl,
        });
        downloaded.push({
          remotePath: safeName,
          localPath: res.path,
          size: res.bytesWritten,
        });
      }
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

  // Fetch top-level listing to detect top-level directories cleanly before downloading
  let topLevelMap = null;
  try {
    const { files } = await listRemoteFiles({ baseUrl, pin, fetchImpl });
    topLevelMap = new Map(files.map((item) => [item.name, item]));
  } catch {
    topLevelMap = null;
  }

  for (const rawTarget of targets) {
    const safeTarget = normalizeSafeRelativePath(rawTarget);
    const encodedTarget = encodeRemotePath(safeTarget);
    const topLevelEntry =
      topLevelMap && !safeTarget.includes('/')
        ? topLevelMap.get(safeTarget)
        : null;

    const isKnownDir = Boolean(topLevelEntry && topLevelEntry.isDirectory);

    if (isKnownDir) {
      if (zip) {
        const url = `${baseUrl}/api/download-folder/${encodedTarget}`;
        const zipName = `${path.posix.basename(safeTarget)}.zip`;
        if (toStdout) {
          const res = await downloadUrlToStream({
            url,
            pin,
            destinationStream: stdout,
            fetchImpl,
          });
          return {
            mode: 'stdout',
            files: [
              {
                remotePath: safeTarget,
                localPath: '-',
                size: res.bytesWritten,
              },
            ],
            totalBytes: res.bytesWritten,
          };
        }
        const { destPath } = resolveSafeOutputPath(outDir, zipName);
        const res = await downloadUrlToFile({
          url,
          destPath,
          overwrite,
          pin,
          fetchImpl,
        });
        downloaded.push({
          remotePath: safeTarget,
          localPath: res.path,
          size: res.bytesWritten,
        });
        continue;
      }

      if (toStdout) {
        throw new Error(
          `Cannot stream directory "${safeTarget}" to stdout without --zip.`,
        );
      }

      const folderFiles = await downloadFolderViaManifest({
        baseUrl,
        remotePath: safeTarget,
        outDir,
        overwrite,
        pin,
        fetchImpl,
      });
      downloaded.push(...folderFiles);
      continue;
    }

    // Target is either a file or a nested path (could be a nested file or nested directory)
    if (zip) {
      const url = `${baseUrl}/api/download-folder/${encodedTarget}`;
      const zipName = `${path.posix.basename(safeTarget)}.zip`;
      if (toStdout) {
        const res = await downloadUrlToStream({
          url,
          pin,
          destinationStream: stdout,
          fetchImpl,
        });
        return {
          mode: 'stdout',
          files: [
            { remotePath: safeTarget, localPath: '-', size: res.bytesWritten },
          ],
          totalBytes: res.bytesWritten,
        };
      }
      const { destPath } = resolveSafeOutputPath(outDir, zipName);
      const res = await downloadUrlToFile({
        url,
        destPath,
        overwrite,
        pin,
        fetchImpl,
      });
      downloaded.push({
        remotePath: safeTarget,
        localPath: res.path,
        size: res.bytesWritten,
      });
      continue;
    }

    const fileUrl = `${baseUrl}/api/files/${encodedTarget}`;
    if (toStdout) {
      try {
        const res = await downloadUrlToStream({
          url: fileUrl,
          pin,
          destinationStream: stdout,
          fetchImpl,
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

    const { destPath } = resolveSafeOutputPath(outDir, safeTarget);
    try {
      const res = await downloadUrlToFile({
        url: fileUrl,
        destPath,
        overwrite,
        pin,
        fetchImpl,
      });
      downloaded.push({
        remotePath: safeTarget,
        localPath: res.path,
        size: res.bytesWritten,
      });
    } catch (err) {
      if (err && err.statusCode === 400 && /not a file/i.test(err.message)) {
        const folderFiles = await downloadFolderViaManifest({
          baseUrl,
          remotePath: safeTarget,
          outDir,
          overwrite,
          pin,
          fetchImpl,
        });
        downloaded.push(...folderFiles);
      } else {
        throw err;
      }
    }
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

module.exports = {
  normalizeSafeRelativePath,
  resolveSafeOutputPath,
  encodeRemotePath,
  listRemoteFiles,
  fetchFolderManifest,
  downloadUrlToStream,
  downloadUrlToFile,
  downloadTargets,
};
