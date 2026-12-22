const { execFile: defaultExecFile } = require('child_process');

const DEFAULT_TTL_MS = 30000;
const DEFAULT_ERROR_TTL_MS = 5000;
const DEFAULT_MAC_TIMEOUT_MS = 3000;
const DEFAULT_WINDOWS_TIMEOUT_MS = 5000;

const WINDOWS_BATTERY_COMMAND =
  'Get-CimInstance -ClassName Win32_Battery | Select-Object -First 1 -Property EstimatedChargeRemaining, BatteryStatus | ConvertTo-Json';

function resolvePositiveMs(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

function resolveNonNegativeMs(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

function cloneBattery(battery) {
  if (!battery) return null;
  return {
    level: battery.level,
    charging: battery.charging,
  };
}

function createHostBatteryProvider(options = {}) {
  const execFileFn =
    typeof options.execFile === 'function' ? options.execFile : defaultExecFile;
  const platform =
    typeof options.platform === 'string' ? options.platform : process.platform;
  const nowFn = typeof options.now === 'function' ? options.now : Date.now;
  const ttlMs = resolveNonNegativeMs(options.ttlMs, DEFAULT_TTL_MS);
  const errorTtlMs = resolveNonNegativeMs(
    options.errorTtlMs,
    DEFAULT_ERROR_TTL_MS,
  );

  const timeoutOption = options.timeoutMs;
  const macTimeoutMs =
    typeof timeoutOption === 'object' && timeoutOption !== null
      ? resolvePositiveMs(timeoutOption.darwin, DEFAULT_MAC_TIMEOUT_MS)
      : resolvePositiveMs(timeoutOption, DEFAULT_MAC_TIMEOUT_MS);
  const windowsTimeoutMs =
    typeof timeoutOption === 'object' && timeoutOption !== null
      ? resolvePositiveMs(timeoutOption.win32, DEFAULT_WINDOWS_TIMEOUT_MS)
      : resolvePositiveMs(timeoutOption, DEFAULT_WINDOWS_TIMEOUT_MS);

  const isMac = platform === 'darwin';
  const isWindows = platform === 'win32';

  let hasCache = false;
  let cachedValue = null;
  let cacheExpiresAt = 0;
  let cacheGeneration = 0;
  let inFlightPromise = null;

  function getMacBattery() {
    return new Promise((resolve) => {
      if (!isMac) return resolve(null);
      try {
        execFileFn(
          'pmset',
          ['-g', 'batt'],
          { timeout: macTimeoutMs },
          (err, stdout) => {
            if (err || !stdout) return resolve(null);
            const output = typeof stdout === 'string' ? stdout : String(stdout);
            const match = output.match(/(\d+)%/);
            const isDischarging = /discharging/i.test(output);
            const isCharging =
              !isDischarging && /charging|AC Power/i.test(output);
            if (match) {
              resolve({
                level: parseInt(match[1], 10),
                charging: isCharging,
              });
            } else {
              resolve(null);
            }
          },
        );
      } catch {
        resolve(null);
      }
    });
  }

  function getWindowsBattery() {
    return new Promise((resolve) => {
      if (!isWindows) return resolve(null);
      try {
        execFileFn(
          'powershell',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            WINDOWS_BATTERY_COMMAND,
          ],
          { timeout: windowsTimeoutMs },
          (err, stdout) => {
            if (err || !stdout) return resolve(null);
            try {
              const output =
                typeof stdout === 'string' ? stdout : String(stdout);
              const parsed = JSON.parse(output);
              if (
                parsed &&
                typeof parsed === 'object' &&
                !Array.isArray(parsed)
              ) {
                const level = parseInt(parsed.EstimatedChargeRemaining, 10);
                const status = parseInt(parsed.BatteryStatus, 10);
                const charging =
                  status === 2 || status === 6 || status === 7 || status === 8;
                if (!Number.isNaN(level)) {
                  return resolve({ level, charging });
                }
              }
            } catch {}
            resolve(null);
          },
        );
      } catch {
        resolve(null);
      }
    });
  }

  function getHostBattery() {
    if (!isMac && !isWindows) {
      return Promise.resolve(null);
    }

    if (hasCache && nowFn() < cacheExpiresAt) {
      return Promise.resolve(cloneBattery(cachedValue));
    }

    if (inFlightPromise) {
      return inFlightPromise.then(cloneBattery);
    }

    const generation = cacheGeneration;
    const lookupPromise = (async () => {
      try {
        const result = isMac
          ? await getMacBattery()
          : await getWindowsBattery();
        const normalized = result
          ? Object.freeze({
              level: result.level,
              charging: Boolean(result.charging),
            })
          : null;
        if (generation === cacheGeneration) {
          cachedValue = normalized;
          cacheExpiresAt = nowFn() + (normalized ? ttlMs : errorTtlMs);
          hasCache = true;
        }
        return normalized;
      } catch {
        if (generation === cacheGeneration) {
          cachedValue = null;
          cacheExpiresAt = nowFn() + errorTtlMs;
          hasCache = true;
        }
        return null;
      } finally {
        if (inFlightPromise === lookupPromise) {
          inFlightPromise = null;
        }
      }
    })();

    inFlightPromise = lookupPromise;
    return lookupPromise.then(cloneBattery);
  }

  function getCachedHostBattery() {
    if (!isMac && !isWindows) {
      return null;
    }

    if (hasCache && nowFn() < cacheExpiresAt) {
      return cloneBattery(cachedValue);
    }

    return undefined;
  }

  function clearCache() {
    cacheGeneration += 1;
    hasCache = false;
    cachedValue = null;
    cacheExpiresAt = 0;
  }

  return {
    getHostBattery,
    getCachedHostBattery,
    getMacBattery,
    getWindowsBattery,
    clearCache,
  };
}

module.exports = {
  createHostBatteryProvider,
  DEFAULT_TTL_MS,
  DEFAULT_ERROR_TTL_MS,
  DEFAULT_MAC_TIMEOUT_MS,
  DEFAULT_WINDOWS_TIMEOUT_MS,
};
