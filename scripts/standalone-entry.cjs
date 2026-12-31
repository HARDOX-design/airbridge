const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  INTERNAL_WORKER_FLAG,
  cleanupOldBinary,
  runAutoUpdaterWorker,
} = require('../server/lib/autoUpdater');

const SERVER_ONLY_FLAGS = new Set(['--hidden', '--no-tray']);

function isServerInvocation(args) {
  return args.every((arg) => SERVER_ONLY_FLAGS.has(arg));
}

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
} else if (!isServerInvocation(process.argv.slice(2))) {
  const cliArgs = process.argv.slice(2);
  const { runCli } = require('../bin/airbridge.js');
  Promise.resolve()
    .then(() => runCli(cliArgs))
    .then((exitCode) => {
      process.exitCode = typeof exitCode === 'number' ? exitCode : 0;
    })
    .catch((err) => {
      const message = err && err.message ? err.message : String(err);
      process.stderr.write(`Error: ${message}\n`);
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

  function filterManifestKeys(manifest, prefix) {
    return manifest.filter(
      (key) =>
        typeof key === 'string' &&
        key.startsWith(prefix) &&
        !key.includes('..'),
    );
  }

  function extractSeaAssetCache(sea, cacheSubdir, keys) {
    const hash = crypto.createHash('sha256');
    for (const key of [...keys].sort()) {
      hash.update(key);
      hash.update(Buffer.from(sea.getRawAsset(key)));
    }
    const digest = hash.digest('hex').slice(0, 12);
    const cacheParent = path.join(getCacheBase(), cacheSubdir);
    const cacheRoot = path.join(cacheParent, digest);
    const markerPath = path.join(cacheRoot, '.ready');
    let activeRoot = cacheRoot;

    try {
      fs.accessSync(markerPath, fs.constants.R_OK);
    } catch {
      fs.mkdirSync(cacheParent, { recursive: true });
      const stagingDir = fs.mkdtempSync(path.join(cacheParent, `${digest}-`));
      const resolvedStaging = path.resolve(stagingDir);
      let wroteAnyFile = false;
      for (const key of keys) {
        const resolved = path.resolve(stagingDir, key);
        if (!resolved.startsWith(resolvedStaging + path.sep)) {
          continue;
        }
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        fs.writeFileSync(resolved, Buffer.from(sea.getRawAsset(key)));
        wroteAnyFile = true;
      }
      if (keys.length === 0 || wroteAnyFile) {
        fs.writeFileSync(path.join(stagingDir, '.ready'), digest);
        try {
          fs.renameSync(stagingDir, cacheRoot);
        } catch {
          activeRoot = stagingDir;
        }
      }
    }

    return activeRoot;
  }

  const cliArgs = process.argv.slice(2);
  if (cliArgs.includes('--hidden')) {
    process.env.AIRBRIDGE_HIDDEN = '1';
    process.env.AUTO_OPEN = 'false';
  }
  if (cliArgs.includes('--no-tray')) {
    process.env.AIRBRIDGE_NO_TRAY = '1';
  }

  let sea = null;
  try {
    sea = require('node:sea');
  } catch {}

  if (sea && typeof sea.isSea === 'function' && sea.isSea()) {
    cleanupOldBinary(process.execPath);

    const manifest = JSON.parse(sea.getAsset('asset-manifest.json', 'utf8'));
    const keys = filterManifestKeys(manifest, 'public/');
    const activeWebRoot = extractSeaAssetCache(sea, 'web', keys);

    const trayKeys = filterManifestKeys(manifest, 'tray/');
    if (trayKeys.length > 0) {
      const trayKey = trayKeys[0];
      const activeTrayRoot = extractSeaAssetCache(sea, 'tray', [trayKey]);

      const extractedTrayPath = path.resolve(activeTrayRoot, trayKey);
      if (
        extractedTrayPath.startsWith(path.resolve(activeTrayRoot) + path.sep)
      ) {
        if (process.platform !== 'win32') {
          try {
            fs.chmodSync(extractedTrayPath, 0o755);
          } catch {}
        }
        process.env.AIRBRIDGE_TRAY_HELPER_PATH = extractedTrayPath;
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
