'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { getAppDataDir } = require('../../server/lib/stateStore');
const {
  resolveStartupNetworkConfig,
} = require('../../server/lib/networkSettings');

function resolveConfiguredPort(options = {}) {
  const env = options.env || process.env;
  const appDataDir =
    options.appDataDir || getAppDataDir(env, options.platform, options.homeDir);
  let persistedSettings;
  try {
    const statePath = path.join(appDataDir, '.airbridge_state.json');
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    persistedSettings = raw && raw.networkSettings;
  } catch {}
  return resolveStartupNetworkConfig(env, persistedSettings).httpPort;
}

module.exports = {
  resolveConfiguredPort,
};
