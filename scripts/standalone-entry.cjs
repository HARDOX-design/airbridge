const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  INTERNAL_WORKER_FLAG,
  cleanupOldBinary,
  runAutoUpdaterWorker,
} = require('../server/lib/autoUpdater');

if (process.argv.includes(INTERNAL_WORKER_FLAG)) {
  runAutoUpdaterWorker()
    .then((exitCode) => {
      process.exitCode = typeof exitCode === 'number' ? exitCode : 0;
    })
    .catch((err) => {
      if (process.env.AIRBRIDGE_DEBUG_UPDATE === '1') {
        console.error(
          '[AirBridge Update] Worker failed:',
          err && err.message ? err.message : err,
        );
      }
      process.exitCode = 1;
    });
} else {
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

    const manifest = JSON.parse(sea.getAsset('asset-manifest.json', 'utf8'));
    const keys = manifest.filter(
      (key) =>
        typeof key === 'string' &&
        key.startsWith('public/') &&
        !key.includes('..'),
    );
    const hash = crypto.createHash('sha256');
    for (const key of [...keys].sort()) {
      hash.update(key);
      hash.update(Buffer.from(sea.getRawAsset(key)));
    }
    const digest = hash.digest('hex').slice(0, 12);
    const cacheParent = path.join(getCacheBase(), 'web');
    const webRoot = path.join(cacheParent, digest);
    const markerPath = path.join(webRoot, '.ready');
    let activeWebRoot = webRoot;

    try {
      fs.accessSync(markerPath, fs.constants.R_OK);
    } catch {
      fs.mkdirSync(cacheParent, { recursive: true });
      const stagingDir = fs.mkdtempSync(path.join(cacheParent, `${digest}-`));
      const resolvedStaging = path.resolve(stagingDir);
      for (const key of keys) {
        const targetPath = path.join(stagingDir, key);
        const resolved = path.resolve(targetPath);
        if (!resolved.startsWith(resolvedStaging + path.sep)) {
          continue;
        }
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        fs.writeFileSync(resolved, Buffer.from(sea.getRawAsset(key)));
      }
      fs.writeFileSync(path.join(stagingDir, '.ready'), digest);
      try {
        fs.renameSync(stagingDir, webRoot);
      } catch {
        activeWebRoot = stagingDir;
      }
    }

    process.env.AIRBRIDGE_PUBLIC_DIR = path.join(activeWebRoot, 'public');
    process.env.AIRBRIDGE_FALLBACK_UPLOADS_DIR = path.join(
      os.homedir(),
      'Downloads',
      'AirBridge',
    );
    process.env.AIRBRIDGE_STANDALONE = '1';
  }

  require('../server/index.js');
}
