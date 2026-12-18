const fs = require('fs');
const path = require('path');
const os = require('os');
const { detectCaseInsensitiveFilesystem } = require('./stateStore');

function expandHomeDir(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (trimmed === '~') {
    return os.homedir();
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function sanitizeDisplayPath(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return '~/Downloads/AirBridge';
  const home = os.homedir();
  const homeCandidates = [];
  if (home) {
    homeCandidates.push(home);
    try {
      const realHome = fs.realpathSync(home);
      if (realHome && realHome !== home) {
        homeCandidates.push(realHome);
      }
    } catch (_) {
      // Fall back to raw os.homedir()
    }
  }
  for (const candidateHome of homeCandidates) {
    if (dirPath === candidateHome || dirPath.startsWith(candidateHome + path.sep)) {
      return '~' + dirPath.slice(candidateHome.length);
    }
  }
  return dirPath;
}

function isUsableDirectorySync(dirPath) {
  if (!dirPath || typeof dirPath !== 'string' || dirPath.includes('\0')) return false;
  try {
    const resolved = path.resolve(dirPath);
    const lstat = fs.lstatSync(resolved);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) return false;
    fs.accessSync(resolved, fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function validateWritableDirectory(rawPath) {
  if (typeof rawPath !== 'string') {
    return { ok: false, status: 400, error: 'Destination folder path is required' };
  }
  const expanded = expandHomeDir(rawPath);
  if (!expanded || expanded.includes('\0')) {
    return { ok: false, status: 400, error: 'Invalid destination folder path' };
  }

  const resolved = path.resolve(expanded);
  let lstat;
  try {
    lstat = await fs.promises.lstat(resolved);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { ok: false, status: 400, error: 'Selected folder does not exist' };
    }
    if (err && err.code === 'EACCES') {
      return { ok: false, status: 400, error: 'Selected folder is not accessible' };
    }
    return { ok: false, status: 400, error: 'Failed to inspect selected folder' };
  }

  if (lstat.isSymbolicLink()) {
    return { ok: false, status: 400, error: 'Symbolic links cannot be used as the save folder' };
  }
  if (!lstat.isDirectory()) {
    return { ok: false, status: 400, error: 'Selected path is not a folder' };
  }

  try {
    await fs.promises.access(resolved, fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    return { ok: false, status: 400, error: 'Selected folder is not writable' };
  }

  let canonicalDir = resolved;
  try {
    canonicalDir = await fs.promises.realpath(resolved);
  } catch {
    canonicalDir = resolved;
  }

  return { ok: true, dirPath: canonicalDir };
}

function createStorageManager({ defaultDir, fallbackDir, stateStore }) {
  const listeners = new Set();

  function ensureFallbackReady() {
    if (!fs.existsSync(defaultDir)) {
      try {
        fs.mkdirSync(defaultDir, { recursive: true });
      } catch (err) {
        console.error('Failed to create default AirBridge directory, falling back to local uploads', err);
      }
    }
    const candidate = fs.existsSync(defaultDir) ? defaultDir : fallbackDir;
    if (!fs.existsSync(candidate)) {
      fs.mkdirSync(candidate, { recursive: true });
    }
    try {
      return fs.realpathSync(candidate);
    } catch {
      return path.resolve(candidate);
    }
  }

  const persisted = stateStore && typeof stateStore.getState === 'function'
    ? stateStore.getState().vaultDestination
    : null;

  let activeDir;
  if (typeof persisted === 'string' && persisted.trim() && isUsableDirectorySync(persisted)) {
    try {
      activeDir = fs.realpathSync(path.resolve(persisted));
    } catch {
      activeDir = path.resolve(persisted);
    }
  } else {
    activeDir = ensureFallbackReady();
  }

  if (stateStore && typeof stateStore.setCaseInsensitive === 'function') {
    stateStore.setCaseInsensitive(detectCaseInsensitiveFilesystem(activeDir));
  }

  return {
    getUploadsDir() {
      return activeDir;
    },

    getSanitizedDownloadsDir() {
      return sanitizeDisplayPath(activeDir);
    },

    onChange(listener) {
      if (typeof listener === 'function') {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }
      return () => {};
    },

    async setUploadsDir(rawPath) {
      const validation = await validateWritableDirectory(rawPath);
      if (!validation.ok) {
        return validation;
      }

      const previousDir = activeDir;
      const nextDir = validation.dirPath;
      activeDir = nextDir;

      if (stateStore && typeof stateStore.getState === 'function') {
        const state = stateStore.getState();
        state.vaultDestination = nextDir;
        if (typeof stateStore.setCaseInsensitive === 'function') {
          stateStore.setCaseInsensitive(detectCaseInsensitiveFilesystem(nextDir));
        }
        if (typeof stateStore.save === 'function') {
          await stateStore.save();
        }
      }

      for (const listener of listeners) {
        try {
          listener(nextDir, previousDir);
        } catch (err) {
          console.warn('[StorageManager] Listener error on destination switch:', err?.message || err);
        }
      }

      return {
        ok: true,
        previousDir,
        dirPath: nextDir,
        downloadsDir: sanitizeDisplayPath(nextDir),
      };
    },
  };
}

module.exports = {
  createStorageManager,
  validateWritableDirectory,
  expandHomeDir,
  sanitizeDisplayPath,
};
