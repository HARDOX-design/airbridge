const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { normalizeTargetedFileKey } = require('./stateStore');

const PERSISTENT_DIGEST_CACHE_MAX = 2048;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const DEFAULT_SAVE_DEBOUNCE_MS = 250;

function normalizeSha256(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return SHA256_HEX_RE.test(trimmed) ? trimmed : null;
}

function isValidStat(stat) {
  return Boolean(
    stat &&
    typeof stat === 'object' &&
    Number.isInteger(stat.size) &&
    stat.size >= 0 &&
    typeof stat.mtimeMs === 'number' &&
    Number.isFinite(stat.mtimeMs),
  );
}

/**
 * Bounded, persistent SHA-256 digest index stored alongside StateStore in appDataDir.
 * Entries are keyed by normalized vault-relative path and validated against (size, mtimeMs)
 * on every read so external file modifications never return stale hashes.
 */
class FileDigestCache {
  constructor(options = {}) {
    this.dataDir =
      typeof options.dataDir === 'string' && options.dataDir.trim()
        ? path.resolve(options.dataDir)
        : null;
    this.cacheFilePath = this.dataDir
      ? path.join(this.dataDir, '.airbridge_sha256_cache.json')
      : null;
    this.caseInsensitive = Boolean(options.caseInsensitive);
    this.maxEntries =
      Number.isInteger(options.maxEntries) && options.maxEntries > 0
        ? options.maxEntries
        : PERSISTENT_DIGEST_CACHE_MAX;
    this.saveDebounceMs =
      Number.isFinite(options.saveDebounceMs) && options.saveDebounceMs >= 0
        ? options.saveDebounceMs
        : DEFAULT_SAVE_DEBOUNCE_MS;

    this.entriesMap = new Map();
    this._saveTimer = null;
    this._dirty = false;
    this._writeInFlight = null;
    this._writeQueued = false;

    this._load();
  }

  setCaseInsensitive(flag) {
    this.caseInsensitive = Boolean(flag);
  }

  normalizeKey(relPath) {
    return normalizeTargetedFileKey(relPath, {
      caseInsensitive: this.caseInsensitive,
    });
  }

  get size() {
    return this.entriesMap.size;
  }

  _load() {
    if (!this.cacheFilePath) return;
    try {
      const raw = fs.readFileSync(this.cacheFilePath, 'utf8');
      const parsed = JSON.parse(raw);
      const rawEntries = Array.isArray(parsed?.entries) ? parsed.entries : [];
      for (const item of rawEntries) {
        if (!item || typeof item !== 'object') continue;
        const key = this.normalizeKey(item.path);
        const sha256 = normalizeSha256(item.sha256);
        const size = Number(item.size);
        const mtimeMs = Number(item.mtimeMs);
        if (
          !key ||
          !sha256 ||
          !Number.isInteger(size) ||
          size < 0 ||
          !Number.isFinite(mtimeMs)
        ) {
          continue;
        }
        const updatedAt = Number.isFinite(Number(item.updatedAt))
          ? Number(item.updatedAt)
          : Date.now();
        if (this.entriesMap.has(key)) {
          this.entriesMap.delete(key);
        }
        this.entriesMap.set(key, { sha256, size, mtimeMs, updatedAt });
      }
      this._enforceCap();
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        console.warn(
          '[DigestCache] Error loading persisted digest cache, starting fresh:',
          err.message,
        );
      }
    }
  }

  _enforceCap() {
    let evicted = false;
    while (this.entriesMap.size > this.maxEntries) {
      const oldestKey = this.entriesMap.keys().next().value;
      if (oldestKey === undefined) break;
      this.entriesMap.delete(oldestKey);
      evicted = true;
    }
    return evicted;
  }

  /**
   * Look up a cached digest for relPath validated against stat.size and stat.mtimeMs.
   * Returns the lowercase hex SHA-256 on hit, or null on miss.
   * Automatically invalidates and schedules persistence if an entry exists with stale size/mtimeMs.
   */
  get(relPath, stat) {
    if (!isValidStat(stat)) return null;
    const key = this.normalizeKey(relPath);
    if (!key) return null;
    const entry = this.entriesMap.get(key);
    if (!entry) return null;

    if (entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs) {
      this.entriesMap.delete(key);
      this._scheduleSave();
      return null;
    }

    // Refresh LRU order
    this.entriesMap.delete(key);
    this.entriesMap.set(key, entry);
    return entry.sha256;
  }

  /**
   * Store a verified digest for (relPath, stat.size, stat.mtimeMs) and schedule atomic persistence.
   */
  set(relPath, stat, sha256) {
    if (!isValidStat(stat)) return false;
    const key = this.normalizeKey(relPath);
    const normalized = normalizeSha256(sha256);
    if (!key || !normalized) return false;

    const existing = this.entriesMap.get(key);
    if (
      existing &&
      existing.sha256 === normalized &&
      existing.size === stat.size &&
      existing.mtimeMs === stat.mtimeMs
    ) {
      // Refresh LRU order without rewriting disk unnecessarily
      this.entriesMap.delete(key);
      this.entriesMap.set(key, existing);
      return true;
    }

    if (this.entriesMap.has(key)) {
      this.entriesMap.delete(key);
    }
    this.entriesMap.set(key, {
      sha256: normalized,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      updatedAt: Date.now(),
    });
    this._enforceCap();
    this._scheduleSave();
    return true;
  }

  /**
   * Delete a single relative path or directory prefix from the persistent index.
   */
  delete(relPath) {
    return this.deletePaths([relPath]);
  }

  /**
   * Delete multiple relative paths (exact matches and nested children under directory prefixes).
   */
  deletePaths(relPaths) {
    if (
      !relPaths ||
      typeof relPaths[Symbol.iterator] !== 'function' ||
      this.entriesMap.size === 0
    ) {
      return false;
    }
    const keysToRemove = new Set();
    for (const relPath of relPaths) {
      const key = this.normalizeKey(relPath);
      if (key) keysToRemove.add(key);
    }
    if (keysToRemove.size === 0) return false;

    let removed = false;
    for (const key of keysToRemove) {
      if (this.entriesMap.delete(key)) {
        removed = true;
      }
    }

    if (this.entriesMap.size > 0) {
      for (const existingKey of Array.from(this.entriesMap.keys())) {
        let slashIdx = existingKey.indexOf('/');
        while (slashIdx !== -1) {
          if (keysToRemove.has(existingKey.slice(0, slashIdx))) {
            this.entriesMap.delete(existingKey);
            removed = true;
            break;
          }
          slashIdx = existingKey.indexOf('/', slashIdx + 1);
        }
      }
    }

    if (removed) {
      this._scheduleSave();
    }
    return removed;
  }

  /**
   * Migrate cached digests when a file or directory is renamed/moved.
   */
  rename(oldRelPath, newRelPath) {
    const oldKey = this.normalizeKey(oldRelPath);
    const newKey = this.normalizeKey(newRelPath);
    if (!oldKey || !newKey || oldKey === newKey || this.entriesMap.size === 0) {
      return false;
    }

    let migrated = false;
    const direct = this.entriesMap.get(oldKey);
    if (direct) {
      this.entriesMap.delete(oldKey);
      this.entriesMap.delete(newKey);
      this.entriesMap.set(newKey, direct);
      migrated = true;
    }

    const oldPrefix = `${oldKey}/`;
    const newPrefix = `${newKey}/`;
    for (const [existingKey, entry] of Array.from(this.entriesMap.entries())) {
      if (existingKey.startsWith(oldPrefix)) {
        const migratedKey = `${newPrefix}${existingKey.slice(oldPrefix.length)}`;
        this.entriesMap.delete(existingKey);
        this.entriesMap.delete(migratedKey);
        this.entriesMap.set(migratedKey, entry);
        migrated = true;
      }
    }

    if (migrated) {
      this._enforceCap();
      this._scheduleSave();
    }
    return migrated;
  }

  /**
   * Returns a snapshot array of [normalizedRelPath, { sha256, size, mtimeMs }] pairs
   * in LRU order (oldest first, most recent last).
   */
  entries() {
    return Array.from(this.entriesMap.entries()).map(([key, entry]) => [
      key,
      { sha256: entry.sha256, size: entry.size, mtimeMs: entry.mtimeMs },
    ]);
  }

  /**
   * Asynchronously prunes entries whose backing files no longer exist under uploadsDir.
   */
  async pruneMissingFiles(uploadsDir) {
    if (
      !uploadsDir ||
      typeof uploadsDir !== 'string' ||
      this.entriesMap.size === 0
    ) {
      return 0;
    }
    const resolvedRoot = path.resolve(uploadsDir);
    let removed = 0;
    for (const [key, entry] of Array.from(this.entriesMap.entries())) {
      const targetPath = path.resolve(resolvedRoot, key);
      if (!targetPath.startsWith(resolvedRoot + path.sep)) {
        this.entriesMap.delete(key);
        removed++;
        continue;
      }
      try {
        const st = await fs.promises.stat(targetPath);
        if (
          !st.isFile() ||
          st.size !== entry.size ||
          st.mtimeMs !== entry.mtimeMs
        ) {
          this.entriesMap.delete(key);
          removed++;
        }
      } catch (err) {
        if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
          this.entriesMap.delete(key);
          removed++;
        }
      }
    }
    if (removed > 0) {
      this._scheduleSave();
    }
    return removed;
  }

  _clearSaveTimer() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
  }

  _scheduleSave() {
    if (!this.cacheFilePath) return;
    this._dirty = true;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._triggerWrite();
    }, this.saveDebounceMs);
    if (typeof this._saveTimer.unref === 'function') {
      this._saveTimer.unref();
    }
  }

  _serialize() {
    const entries = [];
    for (const [key, entry] of this.entriesMap.entries()) {
      entries.push({
        path: key,
        sha256: entry.sha256,
        size: entry.size,
        mtimeMs: entry.mtimeMs,
        updatedAt: entry.updatedAt,
      });
    }
    return JSON.stringify({ version: 1, entries });
  }

  async _writeAtomic() {
    if (!this.cacheFilePath || !this.dataDir) return;
    await fs.promises.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const serialized = this._serialize();
    const tempFile = path.join(
      this.dataDir,
      `.airbridge_sha256_cache_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.tmp`,
    );
    await fs.promises.writeFile(tempFile, serialized, { mode: 0o600 });
    try {
      if (process.platform !== 'win32') {
        await fs.promises.chmod(tempFile, 0o600);
      }
    } catch {}
    await fs.promises.rename(tempFile, this.cacheFilePath);
    try {
      if (process.platform !== 'win32') {
        await fs.promises.chmod(this.cacheFilePath, 0o600);
      }
    } catch {}
  }

  _triggerWrite() {
    if (!this.cacheFilePath) return Promise.resolve();
    if (this._writeInFlight) {
      this._writeQueued = true;
      return this._writeInFlight;
    }

    const run = (async () => {
      try {
        do {
          this._writeQueued = false;
          this._dirty = false;
          await this._writeAtomic();
        } while (this._writeQueued || this._dirty);
      } catch (err) {
        if (err && err.code !== 'ENOENT') {
          console.warn(
            '[DigestCache] Error persisting digest cache:',
            err.message,
          );
        }
      } finally {
        this._writeInFlight = null;
      }
    })();

    this._writeInFlight = run;
    return run;
  }

  /**
   * Immediately flushes any pending digest cache writes to disk.
   */
  async flush() {
    this._clearSaveTimer();
    if (!this.cacheFilePath) return;
    if (this._dirty || this._writeInFlight) {
      await this._triggerWrite();
    }
  }
}

module.exports = {
  FileDigestCache,
  PERSISTENT_DIGEST_CACHE_MAX,
  normalizeSha256,
};
