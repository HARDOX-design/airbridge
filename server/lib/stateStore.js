const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const {
  DEFAULT_NETWORK_SETTINGS,
  normalizeNetworkSettings,
} = require('./networkSettings');
const {
  deleteHierarchicalKeys,
  renameHierarchicalKeys,
} = require('./pathMapUtils');
const {
  DEFAULT_REMOTE_HOST_COMMAND_PRESETS,
  normalizeRemoteHostCommandPresets,
} = require('./osHostCommands');

const MAX_PERSISTED_KNOWN_DEVICE_IPS = 1000;
const MAX_IPS_PER_DEVICE = 16;
const MAX_ROOM_DIRECTORY_ENTRIES = 100;
const MAX_ROOM_ALIAS_LENGTH = 40;
const MAX_PINNED_CLIPS = 20;
const MAX_UNPINNED_CLIPS = 100;
const FORBIDDEN_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_COLLISION_POLICIES = new Set(['auto_suffix', 'overwrite', 'skip']);
const DEFAULT_COLLISION_POLICY = 'auto_suffix';
const DEFAULT_HOST_CLIPBOARD_SYNC = Object.freeze({
  paused: false,
  excludePasswords: true,
});
const normalizedRoomDirectoryEntries = new WeakSet();

function normalizeHostClipboardSync(
  raw,
  fallback = DEFAULT_HOST_CLIPBOARD_SYNC,
) {
  const base =
    fallback && typeof fallback === 'object'
      ? fallback
      : DEFAULT_HOST_CLIPBOARD_SYNC;
  if (!raw || typeof raw !== 'object') {
    return {
      paused: Boolean(base.paused === true),
      excludePasswords: base.excludePasswords !== false,
    };
  }
  return {
    paused:
      typeof raw.paused === 'boolean'
        ? raw.paused
        : Boolean(base.paused === true),
    excludePasswords:
      typeof raw.excludePasswords === 'boolean'
        ? raw.excludePasswords
        : base.excludePasswords !== false,
  };
}

function sanitizeRoomAlias(value) {
  if (typeof value !== 'string') return null;
  // Strip ASCII and C1 control characters before trimming and capping length
  let stripped = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
      continue;
    }
    stripped += value[i];
  }
  const trimmed = stripped.trim().slice(0, MAX_ROOM_ALIAS_LENGTH).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function mergeRoomDirectoryMetadata(payload, existing) {
  return {
    roomAlias: Object.hasOwn(payload, 'roomAlias')
      ? sanitizeRoomAlias(payload.roomAlias)
      : existing
        ? sanitizeRoomAlias(existing.roomAlias)
        : null,
    isPinned: Object.hasOwn(payload, 'isPinned')
      ? Boolean(payload.isPinned)
      : Boolean(existing?.isPinned),
  };
}

function normalizeRoomDirectoryEntry(raw, fallbackNow = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const rawId =
    typeof raw.deviceId === 'string' && raw.deviceId.trim()
      ? raw.deviceId.trim()
      : typeof raw.id === 'string' && raw.id.trim()
        ? raw.id.trim()
        : '';
  if (!rawId || !isSafeDeviceKey(rawId)) return null;

  const rawName =
    typeof raw.lastKnownName === 'string' && raw.lastKnownName.trim()
      ? raw.lastKnownName.trim().slice(0, 80)
      : typeof raw.name === 'string' && raw.name.trim()
        ? raw.name.trim().slice(0, 80)
        : 'Office Device';
  const rawOs =
    typeof raw.os === 'string' && raw.os.trim()
      ? raw.os.trim().slice(0, 40)
      : 'Browser';
  const rawLastSeen = Number.isFinite(Number(raw.lastSeenAt))
    ? Number(raw.lastSeenAt)
    : Number.isFinite(Number(raw.lastSeen))
      ? Number(raw.lastSeen)
      : fallbackNow;
  const roomAlias = sanitizeRoomAlias(raw.roomAlias);
  const isPinned = Boolean(raw.isPinned);

  const normalized = {
    ...raw,
    id: rawId,
    deviceId: rawId,
    name: rawName,
    lastKnownName: rawName,
    os: rawOs,
    lastSeen: rawLastSeen,
    lastSeenAt: rawLastSeen,
    roomAlias,
    isPinned,
  };
  normalizedRoomDirectoryEntries.add(normalized);
  return normalized;
}

function pruneRoomDirectoryEntries(
  entries,
  maxEntries = MAX_ROOM_DIRECTORY_ENTRIES,
) {
  if (!Array.isArray(entries) || entries.length <= maxEntries) return entries;
  // Evict oldest unpinned entries first; if still over cap, evict oldest pinned entries
  const indexed = entries.map((entry, idx) => ({
    entry,
    idx,
    isPinned: Boolean(entry && entry.isPinned),
    lastSeenAt: Number.isFinite(Number(entry?.lastSeenAt))
      ? Number(entry.lastSeenAt)
      : Number.isFinite(Number(entry?.lastSeen))
        ? Number(entry.lastSeen)
        : 0,
  }));
  const excess = entries.length - maxEntries;
  const evictionOrder = [...indexed].sort((a, b) => {
    if (a.isPinned !== b.isPinned) return a.isPinned ? 1 : -1;
    if (a.lastSeenAt !== b.lastSeenAt) return a.lastSeenAt - b.lastSeenAt;
    return a.idx - b.idx;
  });
  const toEvict = new Set(
    evictionOrder.slice(0, excess).map((item) => item.idx),
  );
  return entries.filter((_, idx) => !toEvict.has(idx));
}

function normalizeStoredIp(ip) {
  if (!ip || typeof ip !== 'string') return '';
  const trimmed = ip.trim().toLowerCase();
  if (!trimmed) return '';
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
}

function isSafeDeviceKey(deviceId) {
  if (typeof deviceId !== 'string') return false;
  const clean = deviceId.trim();
  return (
    clean.length > 0 && clean.length <= 128 && !FORBIDDEN_MAP_KEYS.has(clean)
  );
}

function generateRoomPin() {
  return crypto.randomInt(100000, 1000000).toString();
}

/**
 * Resolves standard OS Application Support directory for AirBridge
 * macOS: ~/Library/Application Support/AirBridge
 * Windows: %APPDATA%/AirBridge (or ~/AppData/Roaming/AirBridge)
 * Linux: ~/.config/airbridge (or $XDG_CONFIG_HOME/airbridge)
 */
function getAppDataDir(
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
) {
  if (env && env.AIRBRIDGE_DATA_DIR) {
    return path.resolve(env.AIRBRIDGE_DATA_DIR);
  }

  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'AirBridge');
  }
  if (platform === 'win32') {
    const appData =
      (env && env.APPDATA) || path.join(homeDir, 'AppData', 'Roaming');
    return path.join(appData, 'AirBridge');
  }
  const xdgConfig =
    (env && env.XDG_CONFIG_HOME) || path.join(homeDir, '.config');
  return path.join(xdgConfig, 'airbridge');
}

/**
 * Probes whether dirPath resides on a case-insensitive filesystem by creating
 * a temporary file with a lowercase marker and checking if the uppercase variant
 * resolves. Falls back to platform heuristic (macOS/Windows) on error.
 */
function detectCaseInsensitiveFilesystem(dirPath) {
  const platformFallback =
    process.platform === 'darwin' || process.platform === 'win32';
  if (!dirPath || typeof dirPath !== 'string') {
    return platformFallback;
  }

  const token = crypto.randomBytes(8).toString('hex');
  const lowerPath = path.join(
    dirPath,
    `.airbridge_case_probe_${process.pid}_${token}_a.tmp`,
  );
  const upperPath = path.join(
    dirPath,
    `.airbridge_case_probe_${process.pid}_${token}_A.tmp`,
  );
  let created = false;

  try {
    fs.writeFileSync(lowerPath, '', { flag: 'wx', mode: 0o600 });
    created = true;
    try {
      fs.lstatSync(upperPath);
      return true;
    } catch (statErr) {
      if (statErr && statErr.code === 'ENOENT') {
        return false;
      }
      return platformFallback;
    }
  } catch {
    return platformFallback;
  } finally {
    if (created) {
      try {
        fs.unlinkSync(lowerPath);
      } catch {}
    }
  }
}

/**
 * Normalizes a targeted file key to a canonical POSIX vault-relative path
 * (forward slashes, no leading/trailing slash, no parent-directory traversal).
 * When caseInsensitive is enabled, applies Unicode NFC normalization and
 * lowercase folding. Returns '' for invalid or empty paths.
 */
function normalizeTargetedFileKey(filePath, options = {}) {
  if (!filePath || typeof filePath !== 'string') return '';
  const caseInsensitive =
    typeof options === 'boolean'
      ? options
      : Boolean(options && options.caseInsensitive);
  const posixRaw = filePath.replace(/\\/g, '/');
  let normalized = path.posix.normalize(posixRaw);
  let start = 0;
  let end = normalized.length;
  while (start < end && normalized[start] === '/') start++;
  while (end > start && normalized[end - 1] === '/') end--;
  normalized = normalized.slice(start, end);
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../')
  ) {
    return '';
  }
  if (caseInsensitive) {
    normalized = normalized.normalize('NFC').toLowerCase();
  }
  return normalized;
}

function mergeTargetedFileMeta(existing, incoming) {
  if (!existing || typeof existing !== 'object') return incoming;
  if (!incoming || typeof incoming !== 'object') return existing;

  const existingRecipients = Array.isArray(existing.recipientIds)
    ? existing.recipientIds
    : [];
  const incomingRecipients = Array.isArray(incoming.recipientIds)
    ? incoming.recipientIds
    : [];
  const recipientIds = Array.from(
    new Set([...existingRecipients, ...incomingRecipients]),
  );

  const existingDownloads = Number.isFinite(Number(existing.downloadCount))
    ? Number(existing.downloadCount)
    : 0;
  const incomingDownloads = Number.isFinite(Number(incoming.downloadCount))
    ? Number(incoming.downloadCount)
    : 0;
  const downloadCount = Math.max(existingDownloads, incomingDownloads);

  const existingMax =
    typeof existing.maxDownloads === 'number' &&
    Number.isFinite(existing.maxDownloads) &&
    existing.maxDownloads > 0
      ? existing.maxDownloads
      : null;
  const incomingMax =
    typeof incoming.maxDownloads === 'number' &&
    Number.isFinite(incoming.maxDownloads) &&
    incoming.maxDownloads > 0
      ? incoming.maxDownloads
      : null;
  const maxDownloads =
    existingMax !== null && incomingMax !== null
      ? Math.min(existingMax, incomingMax)
      : (existingMax ?? incomingMax);

  const existingExpires =
    typeof existing.expiresAt === 'number' &&
    Number.isFinite(existing.expiresAt)
      ? existing.expiresAt
      : null;
  const incomingExpires =
    typeof incoming.expiresAt === 'number' &&
    Number.isFinite(incoming.expiresAt)
      ? incoming.expiresAt
      : null;
  const expiresAt =
    existingExpires !== null && incomingExpires !== null
      ? Math.min(existingExpires, incomingExpires)
      : (existingExpires ?? incomingExpires);

  return {
    ...existing,
    ...incoming,
    recipientIds,
    downloadCount,
    maxDownloads,
    expiresAt,
  };
}

class StateStore {
  constructor(options = {}) {
    this.appDataDir = options.appDataDir || getAppDataDir();
    this.stateFilePath = path.join(this.appDataDir, '.airbridge_state.json');
    this.walFilePath = path.join(this.appDataDir, '.airbridge_state.wal');
    this.walCompactingPath = path.join(
      this.appDataDir,
      '.airbridge_state.wal.compacting',
    );
    this.legacyUploadsDir = options.legacyUploadsDir || null;
    this.migrateLegacyOfficeSecurity =
      typeof options.migrateLegacyOfficeSecurity === 'boolean'
        ? options.migrateLegacyOfficeSecurity
        : !(process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test');
    this.officeSecurityMigrated = false;
    this.caseInsensitive =
      typeof options.caseInsensitive === 'boolean'
        ? options.caseInsensitive
        : options.uploadsDir
          ? detectCaseInsensitiveFilesystem(options.uploadsDir)
          : this.legacyUploadsDir
            ? detectCaseInsensitiveFilesystem(this.legacyUploadsDir)
            : false;
    this.compactDebounceMs =
      Number.isFinite(options.compactDebounceMs) &&
      options.compactDebounceMs >= 0
        ? options.compactDebounceMs
        : 500;
    this.compactMaxWalEntries =
      Number.isInteger(options.compactMaxWalEntries) &&
      options.compactMaxWalEntries > 0
        ? options.compactMaxWalEntries
        : 100;

    this.state = {
      chatHistory: [],
      clipboardHistory: [],
      knownDevices: [],
      officeSecurity: {
        enabled: !(
          process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test'
        ),
        pin: generateRoomPin(),
        requireApproval: false, // When true, host must explicitly approve each non-host peer
        schemaVersion: 2,
      },
      roomSettings: {
        roomName: 'AirBridge Room',
        maxParticipants: 0, // 0 = Unlimited, 1-100 = cap on connected unique devices
        allowUploads: true,
        allowChat: true,
        allowClipboard: true,
        collisionPolicy: DEFAULT_COLLISION_POLICY,
        requireReceiveReview: false,
        allowRemoteMediaControl: false,
        allowRemoteHostCommands: false,
        remoteHostCommandPresets: { ...DEFAULT_REMOTE_HOST_COMMAND_PRESETS },
        allowRemoteInput: false,
      },
      networkSettings: {
        ...DEFAULT_NETWORK_SETTINGS,
        interfacePatterns: [],
      },
      hostClipboardSync: {
        ...DEFAULT_HOST_CLIPBOARD_SYNC,
      },
      vaultDestination: null, // Optional custom absolute save directory persisted by host
      approvedDevices: [], // Array of approved device IDs: ['dev_xxx', ...]
      pendingApprovalRequests: [], // Array of pending requests: [{ id, name, ip, os, requestedAt }]
    };

    this.targetedFiles = new Map(); // Immune to prototype pollution / remote property injection
    this.knownDeviceIps = new Map(); // Persisted deviceId -> Set<normalizedIp> bindings
    this._roomDirectoryCache = null;
    this._roomDirectorySourceRef = null;
    this._onTargetedRecipientsPruned = null;
    this._deviceIdentitySecret = null;
    this.mutationSeq = 0;
    this.walEntryCount = 0;

    this._pendingWalLines = [];
    this._walBatchPromise = null;
    this._walWritePromise = Promise.resolve();
    this._walRotating = false;
    this._walRotatePromise = Promise.resolve();
    this._walModeEnsured = false;

    this._compactTimer = null;
    this._compactInFlight = null;
    this._compactQueued = false;
    this._pendingSavePromise = null;
    this._snapshotDirty = false;
    this._flushHooks = new Set();

    this.writeQueue = Promise.resolve();
    this.init();
  }

  setCaseInsensitive(flag) {
    this.caseInsensitive = Boolean(flag);
  }

  normalizeTargetedKey(filename) {
    return normalizeTargetedFileKey(filename, {
      caseInsensitive: this.caseInsensitive,
    });
  }

  setTargetedFile(filename, meta) {
    const key = this.normalizeTargetedKey(filename);
    if (!key) return;
    this.targetedFiles.set(key, meta);
  }

  getTargetedFile(filename) {
    if (this.targetedFiles.size === 0) return null;
    const key = this.normalizeTargetedKey(filename);
    if (!key) return null;
    return this.targetedFiles.get(key) || null;
  }

  getActiveTargetedRecipientIds(now = Date.now()) {
    const recipientIds = new Set();
    for (const meta of this.targetedFiles.values()) {
      if (!meta || typeof meta !== 'object') continue;
      if (
        typeof meta.expiresAt === 'number' &&
        Number.isFinite(meta.expiresAt) &&
        meta.expiresAt <= now
      ) {
        continue;
      }
      if (
        typeof meta.maxDownloads === 'number' &&
        meta.maxDownloads > 0 &&
        (meta.downloadCount || 0) >= meta.maxDownloads
      ) {
        continue;
      }
      if (Array.isArray(meta.recipientIds)) {
        for (const id of meta.recipientIds) {
          if (isSafeDeviceKey(id)) {
            recipientIds.add(id.trim());
          }
        }
      }
    }
    return recipientIds;
  }

  getKnownDeviceIps() {
    return this.knownDeviceIps;
  }

  setKnownDeviceIp(deviceId, ip) {
    if (!isSafeDeviceKey(deviceId)) return false;
    const cleanId = deviceId.trim();
    const cleanIp = normalizeStoredIp(ip);
    if (!cleanIp) return false;

    let ips = this.knownDeviceIps.get(cleanId);
    if (!ips) {
      if (this.knownDeviceIps.size >= MAX_PERSISTED_KNOWN_DEVICE_IPS) {
        const pinnedIds = this.getActiveTargetedRecipientIds();
        for (const existingKey of this.knownDeviceIps.keys()) {
          if (!pinnedIds.has(existingKey)) {
            this.knownDeviceIps.delete(existingKey);
            break;
          }
        }
      }
      ips = new Set();
      this.knownDeviceIps.set(cleanId, ips);
    }
    if (!ips.has(cleanIp)) {
      if (ips.size >= MAX_IPS_PER_DEVICE) {
        const oldestIp = ips.values().next().value;
        if (oldestIp !== undefined) ips.delete(oldestIp);
      }
      ips.add(cleanIp);
    }
    return true;
  }

  removeKnownDeviceIp(deviceId) {
    if (!isSafeDeviceKey(deviceId)) return false;
    return this.knownDeviceIps.delete(deviceId.trim());
  }

  _pruneUnreferencedRecipients(candidateIds, now = Date.now()) {
    if (!candidateIds || candidateIds.size === 0) return [];
    const activeIds = this.getActiveTargetedRecipientIds(now);
    const unreferenced = [];
    for (const id of candidateIds) {
      if (!activeIds.has(id)) {
        unreferenced.push(id);
        this.knownDeviceIps.delete(id);
      }
    }
    if (
      unreferenced.length > 0 &&
      typeof this._onTargetedRecipientsPruned === 'function'
    ) {
      try {
        this._onTargetedRecipientsPruned(unreferenced);
      } catch {}
    }
    return unreferenced;
  }

  pruneExpiredTargetedFiles(now = Date.now()) {
    const candidateRecipients = new Set();
    let expiredCount = 0;
    for (const [key, meta] of Array.from(this.targetedFiles.entries())) {
      if (
        meta &&
        typeof meta.expiresAt === 'number' &&
        Number.isFinite(meta.expiresAt) &&
        meta.expiresAt > 0 &&
        meta.expiresAt <= now
      ) {
        if (Array.isArray(meta.recipientIds)) {
          for (const id of meta.recipientIds) {
            if (isSafeDeviceKey(id)) candidateRecipients.add(id.trim());
          }
        }
        const isDenyMarker =
          Array.isArray(meta.recipientIds) &&
          meta.recipientIds.length === 0 &&
          meta.maxDownloads === null &&
          !meta.downloadCount &&
          !meta.senderId;
        if (!isDenyMarker) {
          this.targetedFiles.set(key, {
            recipientIds: [],
            maxDownloads: null,
            downloadCount: 0,
            expiresAt: meta.expiresAt,
          });
          expiredCount++;
        }
      }
    }
    if (candidateRecipients.size > 0) {
      this._pruneUnreferencedRecipients(candidateRecipients, now);
    }
    return expiredCount;
  }

  removeTargetedFile(filename) {
    return this.removeTargetedFiles([filename]);
  }

  removeTargetedFiles(filenames) {
    const removedRecipients = new Set();
    const collectRecipients = (_key, meta) => {
      if (meta && Array.isArray(meta.recipientIds)) {
        for (const id of meta.recipientIds) {
          if (isSafeDeviceKey(id)) removedRecipients.add(id.trim());
        }
      }
    };

    const removed = deleteHierarchicalKeys(this.targetedFiles, filenames, {
      normalizeKey: (filename) => this.normalizeTargetedKey(filename),
      onDelete: collectRecipients,
    });

    if (removed && removedRecipients.size > 0) {
      this._pruneUnreferencedRecipients(removedRecipients);
    }
    return removed;
  }

  renameTargetedFile(oldPath, newPath) {
    return renameHierarchicalKeys(this.targetedFiles, oldPath, newPath, {
      normalizeKey: (key) => this.normalizeTargetedKey(key),
      writeEntry: (targetKey, meta, existingTarget) => {
        this.targetedFiles.set(
          targetKey,
          existingTarget ? mergeTargetedFileMeta(existingTarget, meta) : meta,
        );
      },
    });
  }

  _applyMutation(op, payload) {
    switch (op) {
      case 'chat_add': {
        if (!payload || typeof payload !== 'object') return;
        this.state.chatHistory.push(payload);
        if (this.state.chatHistory.length > 500) {
          this.state.chatHistory = this.state.chatHistory.slice(-500);
        }
        break;
      }
      case 'chat_clear': {
        if (payload && payload.scope === 'broadcast') {
          this.state.chatHistory = this.state.chatHistory.filter(
            (m) =>
              m &&
              typeof m.targetId === 'string' &&
              m.targetId.trim().length > 0,
          );
        } else {
          this.state.chatHistory = [];
        }
        break;
      }
      case 'clipboard_add': {
        if (!payload || typeof payload !== 'object') return;
        if (
          typeof payload.id === 'string' &&
          payload.id.length > 0 &&
          this.state.clipboardHistory.some((c) => c && c.id === payload.id)
        ) {
          return;
        }
        const combined = [payload, ...this.state.clipboardHistory];
        const pinned = combined
          .filter((c) => c && c.pinned === true)
          .slice(0, MAX_PINNED_CLIPS);
        const unpinned = combined
          .filter((c) => c && c.pinned !== true)
          .slice(0, MAX_UNPINNED_CLIPS);
        this.state.clipboardHistory = [...pinned, ...unpinned];
        break;
      }
      case 'clipboard_pin': {
        if (!payload || typeof payload !== 'object') return;
        const id = typeof payload.id === 'string' ? payload.id.trim() : '';
        if (!id) return;
        const nextPinned = Boolean(payload.pinned);
        const idx = this.state.clipboardHistory.findIndex(
          (c) => c && c.id === id,
        );
        if (idx === -1) return;
        const existing = this.state.clipboardHistory[idx];
        if (nextPinned && existing.pinned !== true) {
          const currentPinnedCount = this.state.clipboardHistory.reduce(
            (acc, c) => acc + (c && c.pinned === true ? 1 : 0),
            0,
          );
          if (currentPinnedCount >= MAX_PINNED_CLIPS) return;
        }
        const updated = { ...existing };
        if (nextPinned) {
          updated.pinned = true;
          updated.pinnedAt =
            typeof payload.pinnedAt === 'number' &&
            Number.isFinite(payload.pinnedAt)
              ? payload.pinnedAt
              : Date.now();
        } else {
          updated.pinned = false;
          delete updated.pinnedAt;
        }
        const nextList = [...this.state.clipboardHistory];
        nextList[idx] = updated;
        const pinned = nextList
          .filter((c) => c && c.pinned === true)
          .slice(0, MAX_PINNED_CLIPS);
        const unpinned = nextList
          .filter((c) => c && c.pinned !== true)
          .slice(0, MAX_UNPINNED_CLIPS);
        this.state.clipboardHistory = [...pinned, ...unpinned];
        break;
      }
      case 'clipboard_delete': {
        const id =
          typeof payload === 'string'
            ? payload
            : payload &&
                typeof payload === 'object' &&
                typeof payload.id === 'string'
              ? payload.id
              : '';
        if (!id) return;
        this.state.clipboardHistory = this.state.clipboardHistory.filter(
          (c) => c && c.id !== id,
        );
        break;
      }
      case 'clipboard_delete_batch': {
        const rawIds = Array.isArray(payload)
          ? payload
          : payload && typeof payload === 'object' && Array.isArray(payload.ids)
            ? payload.ids
            : [];
        const idSet = new Set(
          rawIds
            .map((id) => (typeof id === 'string' ? id.trim() : ''))
            .filter(Boolean),
        );
        if (idSet.size === 0) return;
        this.state.clipboardHistory = this.state.clipboardHistory.filter(
          (c) => c && !idSet.has(c.id),
        );
        break;
      }
      case 'clipboard_clear': {
        const includePinned = Boolean(
          payload && typeof payload === 'object' && payload.includePinned,
        );
        if (includePinned) {
          this.state.clipboardHistory = [];
        } else {
          this.state.clipboardHistory = this.state.clipboardHistory.filter(
            (c) => c && c.pinned === true,
          );
        }
        break;
      }
      case 'device_upsert': {
        if (!payload || typeof payload !== 'object') return;
        const incomingId =
          typeof payload.deviceId === 'string' && payload.deviceId.trim()
            ? payload.deviceId.trim()
            : typeof payload.id === 'string' && payload.id.trim()
              ? payload.id.trim()
              : '';
        const existingIdx = this.state.knownDevices.findIndex((d) => {
          const existingId = d.deviceId || d.id;
          if (incomingId && existingId) return existingId === incomingId;
          if (incomingId || existingId) return false;
          return Boolean(
            payload.ip &&
            payload.os &&
            d.ip === payload.ip &&
            d.os === payload.os,
          );
        });
        const existing =
          existingIdx >= 0 ? this.state.knownDevices[existingIdx] : null;
        const mergedRaw = {
          ...existing,
          ...payload,
          ...mergeRoomDirectoryMetadata(payload, existing),
        };
        if (typeof payload.name === 'string' && payload.name.trim()) {
          mergedRaw.lastKnownName = payload.name.trim().slice(0, 80);
        }
        if (Number.isFinite(Number(payload.lastSeen))) {
          mergedRaw.lastSeenAt = Number(payload.lastSeen);
        }
        this._commitRoomDirectoryEntry(mergedRaw, existingIdx);
        break;
      }
      case 'room_directory_update': {
        if (!payload || typeof payload !== 'object') return;
        const targetId =
          typeof payload.deviceId === 'string' ? payload.deviceId.trim() : '';
        if (!targetId || !isSafeDeviceKey(targetId)) return;
        const existingIdx = this.state.knownDevices.findIndex(
          (d) => (d.deviceId || d.id) === targetId,
        );
        const existing =
          existingIdx >= 0 ? this.state.knownDevices[existingIdx] : null;
        const mergedRaw = {
          ...existing,
          id: targetId,
          deviceId: targetId,
          name:
            existing?.name ||
            payload.lastKnownName ||
            payload.name ||
            'Office Device',
          lastKnownName:
            existing?.lastKnownName ||
            payload.lastKnownName ||
            payload.name ||
            'Office Device',
          os: existing?.os || payload.os || 'Browser',
          ...(payload.ip && !existing?.ip ? { ip: payload.ip } : {}),
          lastSeen: existing?.lastSeen || payload.lastSeenAt || Date.now(),
          lastSeenAt: existing?.lastSeenAt || payload.lastSeenAt || Date.now(),
          ...mergeRoomDirectoryMetadata(payload, existing),
        };
        this._commitRoomDirectoryEntry(mergedRaw, existingIdx);
        break;
      }
      case 'room_directory_remove': {
        if (!payload || typeof payload !== 'object') return;
        const targetId =
          typeof payload.deviceId === 'string' ? payload.deviceId.trim() : '';
        if (!targetId) return;
        this.state.knownDevices = this.state.knownDevices.filter(
          (d) => (d.deviceId || d.id) !== targetId,
        );
        this._invalidateRoomDirectoryCache();
        break;
      }
      case 'targeted_download': {
        if (!payload || typeof payload !== 'object') return;
        const rawKey =
          typeof payload.key === 'string' ? payload.key : payload.filename;
        const key = this.normalizeTargetedKey(rawKey);
        if (!key) return;
        const existing = this.targetedFiles.get(key);
        if (existing && typeof existing === 'object') {
          if (
            typeof payload.downloadCount === 'number' &&
            Number.isFinite(payload.downloadCount)
          ) {
            existing.downloadCount = payload.downloadCount;
          } else {
            existing.downloadCount = (existing.downloadCount || 0) + 1;
          }
        }
        break;
      }
      default:
        break;
    }
  }

  _replayWalFile(filePath, snapshotSeq) {
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        console.warn('[StateStore] Error reading WAL file:', err.message);
      }
      return 0;
    }

    if (!raw) return 0;

    const lines = raw.split('\n');
    let replayed = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch (err) {
        // Ignore truncated trailing line from a mid-write crash
        if (
          i === lines.length - 1 ||
          (i === lines.length - 2 && lines[lines.length - 1] === '')
        ) {
          console.warn(
            '[StateStore] Ignoring truncated trailing WAL entry:',
            err.message,
          );
          break;
        }
        console.warn('[StateStore] Skipping corrupt WAL entry:', err.message);
        continue;
      }

      if (!entry || typeof entry !== 'object' || typeof entry.op !== 'string') {
        continue;
      }

      if (typeof entry.seq === 'number' && Number.isFinite(entry.seq)) {
        if (entry.seq <= snapshotSeq || entry.seq <= this.mutationSeq) {
          continue;
        }
        this.mutationSeq = entry.seq;
      }

      this._applyMutation(entry.op, entry.payload);
      replayed++;
    }

    return replayed;
  }

  init() {
    try {
      fs.mkdirSync(this.appDataDir, { recursive: true, mode: 0o700 });
    } catch (e) {
      console.error('[StateStore] Failed to create appDataDir:', e.message);
    }

    // One-time automatic migration from legacy uploads directory if present
    if (this.legacyUploadsDir) {
      const legacyPath = path.join(
        this.legacyUploadsDir,
        '.airbridge_state.json',
      );
      try {
        const rawLegacy = fs.readFileSync(legacyPath, 'utf8');
        fs.writeFileSync(this.stateFilePath, rawLegacy, {
          mode: 0o600,
          flag: 'wx',
        });
        try {
          fs.unlinkSync(legacyPath);
        } catch {}
        console.log(
          '[StateStore] Migrated legacy state file from uploads directory to:',
          this.stateFilePath,
        );
      } catch (err) {
        if (err.code !== 'ENOENT' && err.code !== 'EEXIST') {
          console.warn(
            '[StateStore] Failed to migrate legacy state:',
            err.message,
          );
        }
      }
    }

    let snapshotSeq = 0;
    let loadedDeviceIdentitySecret = false;

    // Load state from snapshot file
    try {
      const raw = fs.readFileSync(this.stateFilePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Number.isInteger(parsed.walSeq) && parsed.walSeq >= 0) {
        snapshotSeq = parsed.walSeq;
        this.mutationSeq = snapshotSeq;
      }
      if (
        typeof parsed.deviceIdentitySecret === 'string' &&
        /^[0-9a-f]{64}$/i.test(parsed.deviceIdentitySecret)
      ) {
        this._deviceIdentitySecret = parsed.deviceIdentitySecret;
        loadedDeviceIdentitySecret = true;
      }
      if (Array.isArray(parsed.chatHistory))
        this.state.chatHistory = parsed.chatHistory;
      if (Array.isArray(parsed.clipboardHistory))
        this.state.clipboardHistory = parsed.clipboardHistory;
      const rawDirectory = Array.isArray(parsed.roomDirectory)
        ? parsed.roomDirectory
        : Array.isArray(parsed.knownDevices)
          ? parsed.knownDevices
          : null;
      if (rawDirectory) {
        const hydrated = [];
        const seenIds = new Set();
        for (const entry of rawDirectory) {
          const normalized = normalizeRoomDirectoryEntry(entry);
          if (!normalized || seenIds.has(normalized.deviceId)) continue;
          seenIds.add(normalized.deviceId);
          hydrated.push(normalized);
        }
        this.state.knownDevices = pruneRoomDirectoryEntries(
          hydrated,
          MAX_ROOM_DIRECTORY_ENTRIES,
        );
        this._invalidateRoomDirectoryCache();
      }
      if (Array.isArray(parsed.approvedDevices))
        this.state.approvedDevices = parsed.approvedDevices;
      if (Array.isArray(parsed.targetedFiles)) {
        this.targetedFiles = new Map();
        for (const entry of parsed.targetedFiles) {
          if (Array.isArray(entry) && entry.length >= 2) {
            const normalizedKey = this.normalizeTargetedKey(entry[0]);
            if (!normalizedKey) continue;
            const existing = this.targetedFiles.get(normalizedKey);
            this.targetedFiles.set(
              normalizedKey,
              existing ? mergeTargetedFileMeta(existing, entry[1]) : entry[1],
            );
          }
        }
      } else if (
        parsed.targetedFiles &&
        typeof parsed.targetedFiles === 'object'
      ) {
        this.targetedFiles = new Map();
        for (const [rawKey, meta] of Object.entries(parsed.targetedFiles)) {
          const normalizedKey = this.normalizeTargetedKey(rawKey);
          if (!normalizedKey) continue;
          const existing = this.targetedFiles.get(normalizedKey);
          this.targetedFiles.set(
            normalizedKey,
            existing ? mergeTargetedFileMeta(existing, meta) : meta,
          );
        }
      }
      if (Array.isArray(parsed.knownDeviceIps)) {
        this.knownDeviceIps = new Map();
        for (const entry of parsed.knownDeviceIps) {
          if (!Array.isArray(entry) || entry.length < 2) continue;
          const [rawDeviceId, rawIps] = entry;
          if (!isSafeDeviceKey(rawDeviceId) || !Array.isArray(rawIps)) continue;
          for (const rawIp of rawIps) {
            this.setKnownDeviceIp(rawDeviceId, rawIp);
          }
        }
      }
      this.pruneExpiredTargetedFiles();
      if (parsed.officeSecurity && typeof parsed.officeSecurity === 'object') {
        this.state.officeSecurity.enabled = Boolean(
          parsed.officeSecurity.enabled,
        );
        if (parsed.officeSecurity.pin) {
          this.state.officeSecurity.pin = String(parsed.officeSecurity.pin);
        }
        this.state.officeSecurity.requireApproval = Boolean(
          parsed.officeSecurity.requireApproval,
        );
        this.state.officeSecurity.schemaVersion = Number.isInteger(
          parsed.officeSecurity.schemaVersion,
        )
          ? parsed.officeSecurity.schemaVersion
          : 1;
      }
      if (parsed.roomSettings && typeof parsed.roomSettings === 'object') {
        if (
          typeof parsed.roomSettings.roomName === 'string' &&
          parsed.roomSettings.roomName.trim()
        ) {
          this.state.roomSettings.roomName = parsed.roomSettings.roomName
            .trim()
            .slice(0, 40);
        }
        const maxP = parseInt(parsed.roomSettings.maxParticipants, 10);
        if (!isNaN(maxP) && maxP >= 0 && maxP <= 100) {
          this.state.roomSettings.maxParticipants = maxP;
        }
        if (typeof parsed.roomSettings.allowUploads === 'boolean') {
          this.state.roomSettings.allowUploads =
            parsed.roomSettings.allowUploads;
        }
        if (typeof parsed.roomSettings.allowChat === 'boolean') {
          this.state.roomSettings.allowChat = parsed.roomSettings.allowChat;
        }
        if (typeof parsed.roomSettings.allowClipboard === 'boolean') {
          this.state.roomSettings.allowClipboard =
            parsed.roomSettings.allowClipboard;
        }
        if (
          typeof parsed.roomSettings.collisionPolicy === 'string' &&
          VALID_COLLISION_POLICIES.has(
            parsed.roomSettings.collisionPolicy.trim().toLowerCase(),
          )
        ) {
          this.state.roomSettings.collisionPolicy =
            parsed.roomSettings.collisionPolicy.trim().toLowerCase();
        }
        if (typeof parsed.roomSettings.requireReceiveReview === 'boolean') {
          this.state.roomSettings.requireReceiveReview =
            parsed.roomSettings.requireReceiveReview;
        }
        if (typeof parsed.roomSettings.allowRemoteMediaControl === 'boolean') {
          this.state.roomSettings.allowRemoteMediaControl =
            parsed.roomSettings.allowRemoteMediaControl;
        }
        if (typeof parsed.roomSettings.allowRemoteHostCommands === 'boolean') {
          this.state.roomSettings.allowRemoteHostCommands =
            parsed.roomSettings.allowRemoteHostCommands;
        }
        if (
          parsed.roomSettings.remoteHostCommandPresets &&
          typeof parsed.roomSettings.remoteHostCommandPresets === 'object'
        ) {
          this.state.roomSettings.remoteHostCommandPresets =
            normalizeRemoteHostCommandPresets(
              parsed.roomSettings.remoteHostCommandPresets,
            );
        }
        if (typeof parsed.roomSettings.allowRemoteInput === 'boolean') {
          this.state.roomSettings.allowRemoteInput =
            parsed.roomSettings.allowRemoteInput;
        }
      }
      if (
        parsed.networkSettings &&
        typeof parsed.networkSettings === 'object'
      ) {
        this.state.networkSettings = normalizeNetworkSettings(
          parsed.networkSettings,
        );
      }
      if (
        parsed.hostClipboardSync &&
        typeof parsed.hostClipboardSync === 'object'
      ) {
        this.state.hostClipboardSync = normalizeHostClipboardSync(
          parsed.hostClipboardSync,
        );
      }
      if (
        typeof parsed.vaultDestination === 'string' &&
        parsed.vaultDestination.trim()
      ) {
        this.state.vaultDestination = parsed.vaultDestination.trim();
      }
      console.log(
        `[StateStore] Loaded state: ${this.state.chatHistory.length} chats, ${this.state.clipboardHistory.length} clipboard items, ${this.state.approvedDevices.length} approved devices.`,
      );
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.warn(
          '[StateStore] Error reading state file, starting fresh:',
          err.message,
        );
      }
    }

    // Ensure a persistent 32-byte HMAC key exists for signed device identity tokens
    if (!loadedDeviceIdentitySecret) {
      this._deviceIdentitySecret = crypto.randomBytes(32).toString('hex');
      try {
        const tempFile = path.join(
          this.appDataDir,
          `.airbridge_state_init_${Date.now()}_${crypto.randomBytes(8).toString('hex')}.tmp`,
        );
        fs.writeFileSync(tempFile, this._serializeState(snapshotSeq), {
          mode: 0o600,
        });
        if (process.platform !== 'win32') {
          try {
            fs.chmodSync(tempFile, 0o600);
          } catch {}
        }
        fs.renameSync(tempFile, this.stateFilePath);
        if (process.platform !== 'win32') {
          try {
            fs.chmodSync(this.stateFilePath, 0o600);
          } catch {}
        }
      } catch (err) {
        console.warn(
          '[StateStore] Failed to persist initial device identity secret:',
          err.message,
        );
      }
    }

    // Replay any uncompacted WAL entries (compacting WAL first, then active WAL)
    const replayedCompacting = this._replayWalFile(
      this.walCompactingPath,
      snapshotSeq,
    );
    const replayedActive = this._replayWalFile(this.walFilePath, snapshotSeq);
    this.walEntryCount = replayedCompacting + replayedActive;
    if (this.walEntryCount > 0) {
      console.log(
        `[StateStore] Replayed ${this.walEntryCount} WAL mutation(s) on startup.`,
      );
    }

    this._migrateLegacyOfficeSecurity();
  }

  _isSixDigitRoomPin(pin) {
    return typeof pin === 'string' && /^[1-9]\d{5}$/.test(pin);
  }

  _migrateLegacyOfficeSecurity() {
    if (
      !this.state.officeSecurity ||
      typeof this.state.officeSecurity !== 'object'
    ) {
      return;
    }
    const currentVersion = Number(this.state.officeSecurity.schemaVersion) || 1;
    if (!this.migrateLegacyOfficeSecurity || currentVersion >= 2) {
      this.state.officeSecurity.schemaVersion = Math.max(currentVersion, 2);
      return;
    }

    const pin = String(this.state.officeSecurity.pin || '');
    const legacyFourDigit = /^\d{4}$/.test(pin);
    let changed = false;

    // Pre-hardening installs defaulted Office Security off and used 4-digit PINs.
    // A later explicit opt-out keeps a 6-digit PIN, so leave that choice intact.
    if (!this.state.officeSecurity.enabled && legacyFourDigit) {
      this.state.officeSecurity.enabled = true;
      changed = true;
    }
    if (!this._isSixDigitRoomPin(pin)) {
      this.state.officeSecurity.pin = generateRoomPin();
      changed = true;
    }
    this.state.officeSecurity.schemaVersion = 2;
    this.officeSecurityMigrated = changed;
    if (changed) {
      console.log(
        '[StateStore] Migrated legacy Office Security defaults to a 6-digit Room PIN.',
      );
      void this.save();
    }
  }

  getState() {
    return this.state;
  }

  getDeviceIdentitySecret() {
    return this._deviceIdentitySecret;
  }

  /**
   * Append an incremental mutation to the WAL and schedule debounced compaction.
   */
  appendMutation(op, payload = null) {
    this._applyMutation(op, payload);
    const seq = ++this.mutationSeq;
    const record = JSON.stringify({ seq, op, payload, ts: Date.now() }) + '\n';
    this._pendingWalLines.push(record);
    this.walEntryCount++;

    const writePromise = this._enqueueWalFlush();
    this._scheduleCompaction();
    return writePromise;
  }

  recordChatMessage(chatMsg) {
    return this.appendMutation('chat_add', chatMsg);
  }

  recordChatClear(options = null) {
    const payload = options && typeof options === 'object' ? options : null;
    return this.appendMutation('chat_clear', payload);
  }

  recordClipboardItem(clipItem) {
    return this.appendMutation('clipboard_add', clipItem);
  }

  recordClipboardPin(id, pinned, pinnedAt = Date.now()) {
    if (typeof id !== 'string' || !id.trim()) return Promise.resolve();
    const nextPinned = Boolean(pinned);
    return this.appendMutation('clipboard_pin', {
      id: id.trim(),
      pinned: nextPinned,
      ...(nextPinned ? { pinnedAt } : {}),
    });
  }

  recordClipboardDelete(id) {
    if (typeof id !== 'string' || !id.trim()) return Promise.resolve();
    return this.appendMutation('clipboard_delete', { id: id.trim() });
  }

  recordClipboardDeleteBatch(ids) {
    if (!Array.isArray(ids)) return Promise.resolve();
    const uniqueIds = Array.from(
      new Set(
        ids
          .map((id) => (typeof id === 'string' ? id.trim() : ''))
          .filter(Boolean),
      ),
    );
    if (uniqueIds.length === 0) return Promise.resolve();
    return this.appendMutation('clipboard_delete_batch', { ids: uniqueIds });
  }

  recordClipboardClear(options = null) {
    const payload =
      options && typeof options === 'object' && options.includePinned
        ? { includePinned: true }
        : null;
    return this.appendMutation('clipboard_clear', payload);
  }

  recordDeviceUpdate(device) {
    return this.appendMutation('device_upsert', device);
  }

  _invalidateRoomDirectoryCache() {
    this._roomDirectoryCache = null;
    this._roomDirectorySourceRef = null;
  }

  _commitRoomDirectoryEntry(mergedRaw, existingIdx) {
    const normalized = normalizeRoomDirectoryEntry(mergedRaw);
    if (!normalized) return;
    if (existingIdx >= 0) {
      this.state.knownDevices[existingIdx] = normalized;
    } else {
      this.state.knownDevices.push(normalized);
    }
    if (this.state.knownDevices.length > MAX_ROOM_DIRECTORY_ENTRIES) {
      this.state.knownDevices = pruneRoomDirectoryEntries(
        this.state.knownDevices,
        MAX_ROOM_DIRECTORY_ENTRIES,
      );
    }
    this._invalidateRoomDirectoryCache();
  }

  getRoomDirectory() {
    const source = this.state.knownDevices;
    if (!Array.isArray(source)) {
      this._invalidateRoomDirectoryCache();
      return [];
    }
    if (this._roomDirectoryCache && this._roomDirectorySourceRef === source) {
      return this._roomDirectoryCache;
    }
    const results = [];
    for (const raw of source) {
      const entry =
        raw &&
        typeof raw === 'object' &&
        normalizedRoomDirectoryEntries.has(raw)
          ? raw
          : normalizeRoomDirectoryEntry(raw);
      if (!entry) continue;
      results.push({
        deviceId: entry.deviceId,
        roomAlias: entry.roomAlias,
        isPinned: entry.isPinned,
        lastKnownName: entry.lastKnownName,
        os: entry.os,
        lastSeenAt: entry.lastSeenAt,
      });
    }
    this._roomDirectoryCache = results;
    this._roomDirectorySourceRef = source;
    return results;
  }

  updateRoomDirectoryEntry(deviceId, updates = {}) {
    if (!isSafeDeviceKey(deviceId)) return Promise.resolve();
    const cleanId = deviceId.trim();
    const payload = { deviceId: cleanId };
    if (Object.hasOwn(updates, 'roomAlias')) {
      payload.roomAlias = sanitizeRoomAlias(updates.roomAlias);
    }
    if (Object.hasOwn(updates, 'isPinned')) {
      payload.isPinned = Boolean(updates.isPinned);
    }
    if (
      typeof updates.lastKnownName === 'string' &&
      updates.lastKnownName.trim()
    ) {
      payload.lastKnownName = updates.lastKnownName.trim().slice(0, 80);
    }
    if (typeof updates.os === 'string' && updates.os.trim()) {
      payload.os = updates.os.trim().slice(0, 40);
    }
    if (typeof updates.ip === 'string' && updates.ip.trim()) {
      payload.ip = updates.ip.trim();
    }
    if (Number.isFinite(Number(updates.lastSeenAt))) {
      payload.lastSeenAt = Number(updates.lastSeenAt);
    }
    return this.appendMutation('room_directory_update', payload);
  }

  removeRoomDirectoryEntry(deviceId) {
    if (!isSafeDeviceKey(deviceId)) return Promise.resolve();
    return this.appendMutation('room_directory_remove', {
      deviceId: deviceId.trim(),
    });
  }

  recordTargetedDownload(key, downloadCount) {
    const normalizedKey = this.normalizeTargetedKey(key);
    if (!normalizedKey) return Promise.resolve();
    return this.appendMutation('targeted_download', {
      key: normalizedKey,
      downloadCount,
    });
  }

  _enqueueWalFlush() {
    if (!this._walBatchPromise) {
      this._walBatchPromise = Promise.resolve().then(() =>
        this._drainWalBuffer(),
      );
      this.writeQueue = this.writeQueue
        .catch(() => {})
        .then(() => this._walBatchPromise);
    }
    return this._walBatchPromise;
  }

  async _drainWalBuffer() {
    this._walBatchPromise = null;
    const lines = this._pendingWalLines.splice(0);
    if (lines.length === 0) return;

    const chunk = lines.join('');

    while (this._walRotating) {
      await this._walRotatePromise;
    }

    const doAppend = async () => {
      try {
        await fs.promises.appendFile(this.walFilePath, chunk, { mode: 0o600 });
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          fs.mkdirSync(this.appDataDir, { recursive: true, mode: 0o700 });
          await fs.promises.appendFile(this.walFilePath, chunk, {
            mode: 0o600,
          });
        } else {
          throw err;
        }
      }
      if (process.platform !== 'win32' && !this._walModeEnsured) {
        try {
          await fs.promises.chmod(this.walFilePath, 0o600);
          this._walModeEnsured = true;
        } catch {}
      }
    };

    this._walWritePromise = this._walWritePromise
      .catch(() => {})
      .then(doAppend)
      .catch((err) => {
        console.error('[StateStore] Error appending to WAL:', err.message);
      });

    await this._walWritePromise;
  }

  _clearCompactTimer() {
    if (this._compactTimer) {
      clearTimeout(this._compactTimer);
      this._compactTimer = null;
    }
  }

  _scheduleCompaction() {
    if (this.walEntryCount >= this.compactMaxWalEntries) {
      this._clearCompactTimer();
      const pendingBatch = this._walBatchPromise;
      if (pendingBatch) {
        const trigger = pendingBatch
          .catch(() => {})
          .then(() => this._runCompaction())
          .catch((err) => {
            console.error(
              '[StateStore] Background compaction failed:',
              err.message,
            );
          });
        this.writeQueue = this.writeQueue.catch(() => {}).then(() => trigger);
      } else {
        this._triggerBackgroundCompaction();
      }
      return;
    }
    this._clearCompactTimer();
    this._compactTimer = setTimeout(() => {
      this._compactTimer = null;
      this._triggerBackgroundCompaction();
    }, this.compactDebounceMs);
    if (typeof this._compactTimer.unref === 'function') {
      this._compactTimer.unref();
    }
  }

  _triggerBackgroundCompaction() {
    this._runCompaction().catch((err) => {
      console.error('[StateStore] Background compaction failed:', err.message);
    });
  }

  _serializeKnownDeviceIps() {
    const pinnedIds = this.getActiveTargetedRecipientIds();
    const entries = [];
    const seen = new Set();

    // Prioritize all active targeted recipient bindings first
    for (const id of pinnedIds) {
      const ips = this.knownDeviceIps.get(id);
      if (!ips || ips.size === 0) continue;
      entries.push([id, Array.from(ips).slice(-MAX_IPS_PER_DEVICE)]);
      seen.add(id);
    }

    // Include remaining known bindings up to the bounded persistence cap
    for (const [id, ips] of this.knownDeviceIps.entries()) {
      if (entries.length >= MAX_PERSISTED_KNOWN_DEVICE_IPS) break;
      if (seen.has(id) || !ips || ips.size === 0) continue;
      entries.push([id, Array.from(ips).slice(-MAX_IPS_PER_DEVICE)]);
      seen.add(id);
    }

    return entries;
  }

  _serializeState(walSeq) {
    return JSON.stringify({
      walSeq,
      deviceIdentitySecret: this._deviceIdentitySecret,
      chatHistory: Array.isArray(this.state.chatHistory)
        ? this.state.chatHistory
        : [],
      clipboardHistory: Array.isArray(this.state.clipboardHistory)
        ? this.state.clipboardHistory
        : [],
      knownDevices: Array.isArray(this.state.knownDevices)
        ? this.state.knownDevices
        : [],
      roomDirectory: this.getRoomDirectory(),
      approvedDevices: Array.isArray(this.state.approvedDevices)
        ? this.state.approvedDevices
        : [],
      targetedFiles: Array.from(this.targetedFiles.entries()),
      knownDeviceIps: this._serializeKnownDeviceIps(),
      officeSecurity: {
        enabled: Boolean(this.state.officeSecurity?.enabled),
        pin: String(this.state.officeSecurity?.pin || ''),
        requireApproval: Boolean(this.state.officeSecurity?.requireApproval),
        schemaVersion: Number(this.state.officeSecurity?.schemaVersion) || 2,
      },
      roomSettings: {
        roomName: String(this.state.roomSettings?.roomName || 'AirBridge Room'),
        maxParticipants: Number(this.state.roomSettings?.maxParticipants) || 0,
        allowUploads: this.state.roomSettings?.allowUploads !== false,
        allowChat: this.state.roomSettings?.allowChat !== false,
        allowClipboard: this.state.roomSettings?.allowClipboard !== false,
        collisionPolicy: VALID_COLLISION_POLICIES.has(
          this.state.roomSettings?.collisionPolicy,
        )
          ? this.state.roomSettings.collisionPolicy
          : DEFAULT_COLLISION_POLICY,
        requireReceiveReview: Boolean(
          this.state.roomSettings?.requireReceiveReview,
        ),
        allowRemoteMediaControl: Boolean(
          this.state.roomSettings?.allowRemoteMediaControl,
        ),
        allowRemoteHostCommands: Boolean(
          this.state.roomSettings?.allowRemoteHostCommands,
        ),
        remoteHostCommandPresets: normalizeRemoteHostCommandPresets(
          this.state.roomSettings?.remoteHostCommandPresets,
        ),
        allowRemoteInput: Boolean(this.state.roomSettings?.allowRemoteInput),
      },
      networkSettings: normalizeNetworkSettings(this.state.networkSettings),
      hostClipboardSync: normalizeHostClipboardSync(
        this.state.hostClipboardSync,
      ),
      vaultDestination:
        typeof this.state.vaultDestination === 'string' &&
        this.state.vaultDestination.trim()
          ? this.state.vaultDestination.trim()
          : null,
    });
  }

  async _rotateWalForCompaction() {
    let resolveRotate;
    this._walRotating = true;
    this._walRotatePromise = new Promise((resolve) => {
      resolveRotate = resolve;
    });

    try {
      await this._walWritePromise.catch(() => {});

      const snapshotSeq = this.mutationSeq;
      const serialized = this._serializeState(snapshotSeq);
      this.walEntryCount = this._pendingWalLines.length;

      // Atomically rotate active WAL to .wal.compacting without overwriting any prior uncompacted WAL
      try {
        try {
          await fs.promises.link(this.walFilePath, this.walCompactingPath);
          await fs.promises.unlink(this.walFilePath);
        } catch (err) {
          if (
            err &&
            (err.code === 'EEXIST' ||
              err.code === 'EXDEV' ||
              err.code === 'EPERM' ||
              err.code === 'ENOTSUP')
          ) {
            const activeRaw = await fs.promises.readFile(
              this.walFilePath,
              'utf8',
            );
            if (activeRaw) {
              await fs.promises.appendFile(this.walCompactingPath, activeRaw, {
                mode: 0o600,
              });
            }
            await fs.promises.unlink(this.walFilePath);
          } else {
            throw err;
          }
        }
        this._walModeEnsured = false;
      } catch (err) {
        if (err && err.code !== 'ENOENT') {
          console.warn('[StateStore] Error rotating WAL:', err.message);
        }
      }

      return serialized;
    } finally {
      this._walRotating = false;
      resolveRotate();
    }
  }

  async _compactSnapshot() {
    await fs.promises.mkdir(this.appDataDir, { recursive: true, mode: 0o700 });

    const serialized = await this._rotateWalForCompaction();

    const tempFile = path.join(
      this.appDataDir,
      `.airbridge_state_${Date.now()}_${crypto.randomBytes(8).toString('hex')}.tmp`,
    );

    await fs.promises.writeFile(tempFile, serialized, { mode: 0o600 });
    try {
      if (process.platform !== 'win32') {
        await fs.promises.chmod(tempFile, 0o600);
      }
    } catch {}

    await fs.promises.rename(tempFile, this.stateFilePath);

    try {
      if (process.platform !== 'win32') {
        await fs.promises.chmod(this.stateFilePath, 0o600);
      }
    } catch {}

    try {
      await fs.promises.unlink(this.walCompactingPath);
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        console.warn('[StateStore] Error removing compacted WAL:', err.message);
      }
    }

    if (this.walEntryCount > 0 && !this._compactTimer) {
      this._scheduleCompaction();
    }
  }

  _runCompaction() {
    if (this._compactInFlight) {
      this._compactQueued = true;
      return this._compactInFlight;
    }

    const run = (async () => {
      try {
        do {
          this._compactQueued = false;
          this._snapshotDirty = false;
          await this._compactSnapshot();
        } while (this._compactQueued || this._snapshotDirty);
      } catch (err) {
        console.error(
          '[StateStore] Error saving persistent state:',
          err.message,
        );
      } finally {
        this._compactInFlight = null;
      }
    })();

    this._compactInFlight = run;
    this.writeQueue = this.writeQueue.catch(() => {}).then(() => run);
    return run;
  }

  getHostClipboardSync() {
    return normalizeHostClipboardSync(this.state.hostClipboardSync);
  }

  async updateHostClipboardSync(patch = {}) {
    const next = normalizeHostClipboardSync(
      patch,
      this.state.hostClipboardSync,
    );
    this.state.hostClipboardSync = next;
    await this.save();
    return { ...next };
  }

  /**
   * Compatibility method: coalesces concurrent calls into an atomic snapshot and truncates the WAL.
   */
  save() {
    this._clearCompactTimer();
    this._snapshotDirty = true;
    if (!this._pendingSavePromise) {
      this._pendingSavePromise = Promise.resolve().then(() => {
        this._pendingSavePromise = null;
        return this._runCompaction();
      });
      this.writeQueue = this.writeQueue
        .catch(() => {})
        .then(() => this._pendingSavePromise);
    }
    return this._pendingSavePromise;
  }

  registerFlushHook(fn) {
    if (typeof fn === 'function') {
      this._flushHooks.add(fn);
    }
  }

  /**
   * Flushes any pending WAL entries and compacts the state snapshot cleanly (e.g. on shutdown).
   */
  async flush() {
    this._clearCompactTimer();
    if (this._walBatchPromise) {
      await this._walBatchPromise.catch(() => {});
    }
    if (this._pendingSavePromise) {
      await this._pendingSavePromise.catch(() => {});
    }
    const hasWalFile =
      fs.existsSync(this.walFilePath) || fs.existsSync(this.walCompactingPath);
    if (
      this._compactInFlight ||
      this._snapshotDirty ||
      this.walEntryCount > 0 ||
      this._pendingWalLines.length > 0 ||
      hasWalFile
    ) {
      this._snapshotDirty = true;
      await this._runCompaction();
    }
    await this._walWritePromise.catch(() => {});
    if (this._flushHooks && this._flushHooks.size > 0) {
      await Promise.all(
        Array.from(this._flushHooks).map((fn) =>
          Promise.resolve()
            .then(() => fn())
            .catch(() => {}),
        ),
      );
    }
  }
}

module.exports = {
  StateStore,
  getAppDataDir,
  detectCaseInsensitiveFilesystem,
  normalizeTargetedFileKey,
  sanitizeRoomAlias,
  MAX_ROOM_DIRECTORY_ENTRIES,
  MAX_PINNED_CLIPS,
};
