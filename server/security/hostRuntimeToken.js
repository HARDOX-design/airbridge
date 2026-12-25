const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HOST_TOKEN_PREFIX = 'host-token-';
const HOST_TOKEN_SUFFIX = '.json';
const HOST_TOKEN_HEX_RE = /^[0-9a-f]{32,128}$/i;

function isValidHostRuntimeToken(token) {
  return typeof token === 'string' && HOST_TOKEN_HEX_RE.test(token);
}

function normalizePortNumber(port) {
  const num = Number(port);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    return null;
  }
  return num;
}

function getHostTokenFilePath(appDataDir, port) {
  const safePort = normalizePortNumber(port);
  if (!appDataDir || !safePort) return null;
  const resolvedDir = path.resolve(appDataDir);
  const filePath = path.resolve(
    resolvedDir,
    `${HOST_TOKEN_PREFIX}${safePort}${HOST_TOKEN_SUFFIX}`,
  );
  if (!filePath.startsWith(resolvedDir + path.sep)) {
    return null;
  }
  return filePath;
}

function writeHostRuntimeToken({ appDataDir, port, token, pid = process.pid }) {
  const filePath = getHostTokenFilePath(appDataDir, port);
  if (!filePath || typeof token !== 'string' || !token) {
    return null;
  }

  const resolvedDir = path.resolve(appDataDir);
  fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(resolvedDir, 0o700);
  } catch {}

  const payload =
    JSON.stringify({
      version: 1,
      pid,
      port: normalizePortNumber(port),
      token,
      updatedAt: Date.now(),
    }) + '\n';

  const tmpPath = path.resolve(
    resolvedDir,
    `.host-token-${normalizePortNumber(port)}-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  if (!tmpPath.startsWith(resolvedDir + path.sep)) {
    return null;
  }

  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.writeFileSync(fd, payload, 'utf8');
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {}
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }

  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {}
  return filePath;
}

function readJsonFileSync(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const raw = fs.readFileSync(fd, 'utf8');
    return JSON.parse(raw);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function removeHostRuntimeToken({ appDataDir, port, pid = process.pid }) {
  const filePath = getHostTokenFilePath(appDataDir, port);
  if (!filePath) return false;

  try {
    const parsed = readJsonFileSync(filePath);
    if (parsed && parsed.pid !== undefined && parsed.pid !== pid) {
      return false;
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return false;
    }
  }

  try {
    fs.unlinkSync(filePath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    return false;
  }
}

function readHostRuntimeTokenRecord(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;

  try {
    const parsed = readJsonFileSync(filePath);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return {
      port: normalizePortNumber(parsed.port),
      pid: Number.isInteger(parsed.pid) ? parsed.pid : null,
      token: isValidHostRuntimeToken(parsed.token) ? parsed.token : null,
      updatedAt: Number(parsed.updatedAt) || 0,
      filePath,
    };
  } catch {
    return null;
  }
}

function readHostRuntimeToken({ appDataDir, port }) {
  const filePath = getHostTokenFilePath(appDataDir, port);
  if (!filePath) return null;

  try {
    const parsed = readJsonFileSync(filePath);
    if (
      !parsed ||
      typeof parsed.token !== 'string' ||
      parsed.token.length === 0
    ) {
      return null;
    }
    return {
      token: parsed.token,
      port: normalizePortNumber(parsed.port) || normalizePortNumber(port),
      pid: typeof parsed.pid === 'number' ? parsed.pid : null,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : null,
      filePath,
    };
  } catch {
    return null;
  }
}

module.exports = {
  getHostTokenFilePath,
  isValidHostRuntimeToken,
  readHostRuntimeTokenRecord,
  writeHostRuntimeToken,
  readHostRuntimeToken,
  removeHostRuntimeToken,
};
