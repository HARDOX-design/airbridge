'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function walkDirectory(dirPath, prefixPosix, items, skippedHidden) {
  const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (entry.name.startsWith('.')) {
      skippedHidden.push(`${prefixPosix}/${entry.name}`);
      continue;
    }
    if (entry.isSymbolicLink()) {
      continue;
    }

    const fullPath = path.join(dirPath, entry.name);
    const relPosix = `${prefixPosix}/${entry.name}`;

    if (entry.isDirectory()) {
      await walkDirectory(fullPath, relPosix, items, skippedHidden);
    } else if (entry.isFile()) {
      const stat = await fs.promises.stat(fullPath);
      items.push({
        fullPath,
        relativePath: relPosix,
        filename: entry.name,
        size: stat.size,
      });
    }
  }
}

async function collectUploadItems(inputPaths, cwd = process.cwd()) {
  if (!Array.isArray(inputPaths) || inputPaths.length === 0) {
    throw new Error('At least one file or folder path is required.');
  }

  const items = [];
  const skippedHidden = [];

  for (const rawInput of inputPaths) {
    const resolved = path.resolve(cwd, rawInput);
    let stat;
    try {
      stat = await fs.promises.stat(resolved);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        throw new Error(`Path not found: ${rawInput}`);
      }
      throw new Error(`Unable to read path "${rawInput}": ${err.message}`);
    }

    const baseName = path.basename(resolved);
    if (stat.isDirectory()) {
      if (baseName.startsWith('.')) {
        throw new Error(`Hidden dot-prefixed directories are not supported by AirBridge: ${rawInput}`);
      }
      await walkDirectory(resolved, baseName, items, skippedHidden);
    } else if (stat.isFile()) {
      if (baseName.startsWith('.')) {
        throw new Error(`Hidden dot-prefixed files are not supported by AirBridge: ${rawInput}`);
      }
      items.push({
        fullPath: resolved,
        relativePath: baseName,
        filename: baseName,
        size: stat.size,
      });
    } else {
      throw new Error(`Unsupported file type: ${rawInput}`);
    }
  }

  if (items.length === 0) {
    throw new Error('No transferable files found in the specified path(s).');
  }

  return { items, skippedHidden };
}

async function openFileBlob(filePath) {
  if (typeof fs.openAsBlob === 'function') {
    return fs.openAsBlob(filePath);
  }
  const buffer = await fs.promises.readFile(filePath);
  return new Blob([buffer]);
}

async function uploadItems(options) {
  const {
    baseUrl,
    items,
    recipients = [],
    sender = os.hostname(),
    pin = null,
    fetchImpl = fetch,
  } = options;

  const form = new FormData();
  form.append('paths', JSON.stringify(items.map((item) => item.relativePath)));
  form.append('sender', sender || os.hostname());

  if (Array.isArray(recipients) && recipients.length > 0) {
    form.append('recipients', JSON.stringify(recipients));
  }

  for (const item of items) {
    const blob = await openFileBlob(item.fullPath);
    form.append('files', blob, item.filename);
  }

  const headers = {};
  if (pin) {
    headers['X-AirBridge-Pin'] = pin;
  }

  const response = await fetchImpl(`${baseUrl}/api/upload`, {
    method: 'POST',
    headers,
    body: form,
  });

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const reason = (payload && payload.error) || `Upload failed with HTTP ${response.status}`;
    const err = new Error(reason);
    err.statusCode = response.status;
    throw err;
  }

  return payload;
}

module.exports = {
  collectUploadItems,
  uploadItems,
};
