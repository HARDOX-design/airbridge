const fs = require('fs');

const MAX_VALID_MTIME_MS = 8640000000000000;

function parseValidMtimeMs(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'boolean') return null;
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(num) || num < 0 || num > MAX_VALID_MTIME_MS) {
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

module.exports = {
  MAX_VALID_MTIME_MS,
  parseValidMtimeMs,
  parseUploadedMtimesList,
  applyFileMtimeBestEffort,
};
