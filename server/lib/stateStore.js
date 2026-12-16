const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { generateRoomPin } = require('../middleware/auth');

/**
 * Resolves standard OS Application Support directory for AirBridge
 * macOS: ~/Library/Application Support/AirBridge
 * Windows: %APPDATA%/AirBridge (or ~/AppData/Roaming/AirBridge)
 * Linux: ~/.config/airbridge (or $XDG_CONFIG_HOME/airbridge)
 */
function getAppDataDir() {
  if (process.env.AIRBRIDGE_DATA_DIR) {
    return path.resolve(process.env.AIRBRIDGE_DATA_DIR);
  }

  const home = os.homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'AirBridge');
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'AirBridge');
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(xdgConfig, 'airbridge');
}

/**
 * Normalizes a targeted file key to a canonical POSIX vault-relative path
 * (forward slashes, no leading/trailing slash, no parent-directory traversal).
 * Returns '' for invalid or empty paths.
 */
function normalizeTargetedFileKey(filePath) {
  if (!filePath || typeof filePath !== 'string') return '';
  const posixRaw = filePath.replace(/\\/g, '/');
  let normalized = path.posix.normalize(posixRaw);
  let start = 0;
  let end = normalized.length;
  while (start < end && normalized[start] === '/') start++;
  while (end > start && normalized[end - 1] === '/') end--;
  normalized = normalized.slice(start, end);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    return '';
  }
  return normalized;
}

class StateStore {
  constructor(options = {}) {
    this.appDataDir = options.appDataDir || getAppDataDir();
    this.stateFilePath = path.join(this.appDataDir, '.airbridge_state.json');
    this.legacyUploadsDir = options.legacyUploadsDir || null;

    this.state = {
      chatHistory: [],
      clipboardHistory: [],
      knownDevices: [],
      officeSecurity: {
        enabled: false,
        pin: generateRoomPin(),
        requireApproval: false, // When true, host must explicitly approve each non-host peer
      },
      roomSettings: {
        roomName: 'AirBridge Room',
        maxParticipants: 0, // 0 = Unlimited, 1-100 = cap on connected unique devices
        allowUploads: true,
        allowChat: true,
        allowClipboard: true,
      },
      approvedDevices: [], // Array of approved device IDs: ['dev_xxx', ...]
      pendingApprovalRequests: [], // Array of pending requests: [{ id, name, ip, os, requestedAt }]
    };

    this.targetedFiles = new Map(); // Immune to prototype pollution / remote property injection
    this.writeQueue = Promise.resolve();
    this.init();
  }

  setTargetedFile(filename, meta) {
    const key = normalizeTargetedFileKey(filename);
    if (!key) return;
    this.targetedFiles.set(key, meta);
  }

  getTargetedFile(filename) {
    const key = normalizeTargetedFileKey(filename);
    if (!key) return null;
    return this.targetedFiles.get(key) || null;
  }

  removeTargetedFile(filename) {
    const key = normalizeTargetedFileKey(filename);
    if (!key) return false;
    let removed = this.targetedFiles.delete(key);
    const childPrefix = `${key}/`;
    for (const existingKey of Array.from(this.targetedFiles.keys())) {
      if (existingKey.startsWith(childPrefix)) {
        this.targetedFiles.delete(existingKey);
        removed = true;
      }
    }
    return removed;
  }

  init() {
    try {
      if (!fs.existsSync(this.appDataDir)) {
        fs.mkdirSync(this.appDataDir, { recursive: true, mode: 0o700 });
      }
    } catch (e) {
      console.error('[StateStore] Failed to create appDataDir:', e.message);
    }

    // One-time automatic migration from legacy uploads directory if present
    if (this.legacyUploadsDir) {
      const legacyPath = path.join(this.legacyUploadsDir, '.airbridge_state.json');
      try {
        const rawLegacy = fs.readFileSync(legacyPath, 'utf8');
        fs.writeFileSync(this.stateFilePath, rawLegacy, { mode: 0o600, flag: 'wx' });
        try {
          fs.unlinkSync(legacyPath);
        } catch (_) {}
        console.log('[StateStore] Migrated legacy state file from uploads directory to:', this.stateFilePath);
      } catch (err) {
        if (err.code !== 'ENOENT' && err.code !== 'EEXIST') {
          console.warn('[StateStore] Failed to migrate legacy state:', err.message);
        }
      }
    }

    // Load state from file
    try {
      const raw = fs.readFileSync(this.stateFilePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.chatHistory)) this.state.chatHistory = parsed.chatHistory;
      if (Array.isArray(parsed.clipboardHistory)) this.state.clipboardHistory = parsed.clipboardHistory;
      if (Array.isArray(parsed.knownDevices)) this.state.knownDevices = parsed.knownDevices;
      if (Array.isArray(parsed.approvedDevices)) this.state.approvedDevices = parsed.approvedDevices;
      if (Array.isArray(parsed.targetedFiles)) {
        this.targetedFiles = new Map();
        for (const entry of parsed.targetedFiles) {
          if (Array.isArray(entry) && entry.length >= 2) {
            this.setTargetedFile(entry[0], entry[1]);
          }
        }
      } else if (parsed.targetedFiles && typeof parsed.targetedFiles === 'object') {
        this.targetedFiles = new Map();
        for (const [rawKey, meta] of Object.entries(parsed.targetedFiles)) {
          this.setTargetedFile(rawKey, meta);
        }
      }
      if (parsed.officeSecurity && typeof parsed.officeSecurity === 'object') {
        this.state.officeSecurity.enabled = Boolean(parsed.officeSecurity.enabled);
        if (parsed.officeSecurity.pin) {
          this.state.officeSecurity.pin = String(parsed.officeSecurity.pin);
        }
        this.state.officeSecurity.requireApproval = Boolean(parsed.officeSecurity.requireApproval);
      }
      if (parsed.roomSettings && typeof parsed.roomSettings === 'object') {
        if (typeof parsed.roomSettings.roomName === 'string' && parsed.roomSettings.roomName.trim()) {
          this.state.roomSettings.roomName = parsed.roomSettings.roomName.trim().slice(0, 40);
        }
        const maxP = parseInt(parsed.roomSettings.maxParticipants, 10);
        if (!isNaN(maxP) && maxP >= 0 && maxP <= 100) {
          this.state.roomSettings.maxParticipants = maxP;
        }
        if (typeof parsed.roomSettings.allowUploads === 'boolean') {
          this.state.roomSettings.allowUploads = parsed.roomSettings.allowUploads;
        }
        if (typeof parsed.roomSettings.allowChat === 'boolean') {
          this.state.roomSettings.allowChat = parsed.roomSettings.allowChat;
        }
        if (typeof parsed.roomSettings.allowClipboard === 'boolean') {
          this.state.roomSettings.allowClipboard = parsed.roomSettings.allowClipboard;
        }
      }
      console.log(`[StateStore] Loaded state: ${this.state.chatHistory.length} chats, ${this.state.clipboardHistory.length} clipboard items, ${this.state.approvedDevices.length} approved devices.`);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.warn('[StateStore] Error reading state file, starting fresh:', err.message);
      }
    }
  }

  getState() {
    return this.state;
  }

  /**
   * Serialized atomic async write
   */
  async save() {
    this.writeQueue = this.writeQueue.then(async () => {
      try {
        if (!fs.existsSync(this.appDataDir)) {
          fs.mkdirSync(this.appDataDir, { recursive: true, mode: 0o700 });
        }

        const serialized = JSON.stringify({
          chatHistory: Array.isArray(this.state.chatHistory) ? this.state.chatHistory : [],
          clipboardHistory: Array.isArray(this.state.clipboardHistory) ? this.state.clipboardHistory : [],
          knownDevices: Array.isArray(this.state.knownDevices) ? this.state.knownDevices : [],
          approvedDevices: Array.isArray(this.state.approvedDevices) ? this.state.approvedDevices : [],
          targetedFiles: Array.from(this.targetedFiles.entries()),
          officeSecurity: {
            enabled: Boolean(this.state.officeSecurity?.enabled),
            pin: String(this.state.officeSecurity?.pin || ''),
            requireApproval: Boolean(this.state.officeSecurity?.requireApproval),
          },
          roomSettings: {
            roomName: String(this.state.roomSettings?.roomName || 'AirBridge Room'),
            maxParticipants: Number(this.state.roomSettings?.maxParticipants) || 0,
            allowUploads: this.state.roomSettings?.allowUploads !== false,
            allowChat: this.state.roomSettings?.allowChat !== false,
            allowClipboard: this.state.roomSettings?.allowClipboard !== false,
          },
        }, null, 2);

        const tempFile = path.join(
          this.appDataDir,
          `.airbridge_state_${Date.now()}_${crypto.randomBytes(8).toString('hex')}.tmp`
        );

        await fs.promises.writeFile(tempFile, serialized, { mode: 0o600 });
        try {
          if (process.platform !== 'win32') {
            await fs.promises.chmod(tempFile, 0o600);
          }
        } catch (_) {}

        await fs.promises.rename(tempFile, this.stateFilePath);

        try {
          if (process.platform !== 'win32') {
            await fs.promises.chmod(this.stateFilePath, 0o600);
          }
        } catch (_) {}
      } catch (err) {
        console.error('[StateStore] Error saving persistent state:', err.message);
      }
    }).catch((err) => {
      console.error('[StateStore] Uncaught error in write queue:', err);
    });

    return this.writeQueue;
  }
}

module.exports = {
  StateStore,
  getAppDataDir,
  normalizeTargetedFileKey,
};
