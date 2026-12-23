const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { cleanupOldBinary } = require('../server/lib/autoUpdater');

function getCacheBase() {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Caches', 'AirBridge');
  }
  if (process.platform === 'win32') {
    return path.join(
      process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
      'AirBridge',
    );
  }
  return path.join(
    process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
    'airbridge',
  );
}

let sea = null;
try {
  sea = require('node:sea');
} catch {}

if (sea && typeof sea.isSea === 'function' && sea.isSea()) {
  cleanupOldBinary(process.execPath);

  const keys = sea
    .getAssetKeys()
    .filter((key) => key.startsWith('public/') && !key.includes('..'));
  const hash = crypto.createHash('sha256');
  for (const key of [...keys].sort()) {
    hash.update(key);
    hash.update(Buffer.from(sea.getRawAsset(key)));
  }
  const digest = hash.digest('hex').slice(0, 12);
  const webRoot = path.join(getCacheBase(), 'web', digest);
  const markerPath = path.join(webRoot, '.ready');

  if (!fs.existsSync(markerPath)) {
    fs.rmSync(webRoot, { recursive: true, force: true });
    for (const key of keys) {
      const targetPath = path.join(webRoot, key);
      const resolved = path.resolve(targetPath);
      if (!resolved.startsWith(path.resolve(webRoot) + path.sep)) {
        continue;
      }
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      fs.writeFileSync(resolved, Buffer.from(sea.getRawAsset(key)));
    }
    fs.writeFileSync(markerPath, digest);
  }

  process.env.AIRBRIDGE_PUBLIC_DIR = path.join(webRoot, 'public');
  process.env.AIRBRIDGE_FALLBACK_UPLOADS_DIR = path.join(
    os.homedir(),
    'Downloads',
    'AirBridge',
  );
  process.env.AIRBRIDGE_STANDALONE = '1';
}

require('../server/index.js');
