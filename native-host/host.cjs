#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');

const runFile = promisify(execFile);
const SERVICE_LABEL = 'com.airbridge.server';
const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_INFO_BYTES = 1024 * 1024;
const DEADLINE_MS = 20000;

function isAirBridgeInfo(info) {
  return Boolean(
    info &&
    typeof info === 'object' &&
    Number(info.port) === 5050 &&
    info.isHost === true &&
    typeof info.hostname === 'string' &&
    info.hostname.length > 0 &&
    typeof info.primaryIp === 'string' &&
    Array.isArray(info.allIps) &&
    typeof info.hostToken === 'string' &&
    /^[a-f\d]{64}$/i.test(info.hostToken) &&
    typeof info.downloadsDir === 'string' &&
    ['darwin', 'linux', 'win32'].includes(info.platform) &&
    info.officeSecurity &&
    typeof info.officeSecurity.enabled === 'boolean' &&
    info.roomSettings &&
    typeof info.roomSettings.roomName === 'string',
  );
}

function checkDeadline(deadline) {
  if (Date.now() >= deadline)
    throw new Error(
      'AirBridge took too long to start. Try opening the extension again.',
    );
}

function probeAirBridge(deadline) {
  checkDeadline(deadline);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (state) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(state);
    };
    const request = http.get(
      {
        host: '127.0.0.1',
        port: 5050,
        path: '/api/info',
        agent: false,
        headers: { Accept: 'application/json' },
      },
      (response) => {
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_INFO_BYTES) {
            finish('occupied');
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          try {
            const info = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            finish(
              response.statusCode === 200 && isAirBridgeInfo(info)
                ? 'ready'
                : 'occupied',
            );
          } catch {
            finish('occupied');
          }
        });
        response.on('error', () => finish('occupied'));
        response.on('close', () => {
          if (!response.complete) finish('occupied');
        });
      },
    );
    const timeout = setTimeout(
      () => {
        finish('occupied');
        request.destroy();
      },
      Math.max(1, Math.min(1000, deadline - Date.now())),
    );
    request.on('error', (error) =>
      finish(error.code === 'ECONNREFUSED' ? 'absent' : 'occupied'),
    );
  });
}

function readConfig() {
  const configPath = path.join(__dirname, 'config.json');
  let config;
  let configFd;
  try {
    // Open once and validate/read the same file descriptor to avoid a path
    // replacement between the size check and the read.
    configFd = fs.openSync(
      configPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0),
    );
    const configStats = fs.fstatSync(configFd);
    const maxConfigBytes = 16 * 1024;
    if (!configStats.isFile() || configStats.size > maxConfigBytes)
      throw new Error('Invalid config');

    const chunks = [];
    const buffer = Buffer.alloc(4096);
    let totalBytes = 0;
    while (totalBytes <= maxConfigBytes) {
      const bytesRead = fs.readSync(
        configFd,
        buffer,
        0,
        Math.min(buffer.length, maxConfigBytes + 1 - totalBytes),
        null,
      );
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxConfigBytes) throw new Error('Invalid config');
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    config = JSON.parse(Buffer.concat(chunks, totalBytes).toString('utf8'));
    const expectedPlist = path.join(
      os.homedir(),
      'Library',
      'LaunchAgents',
      `${SERVICE_LABEL}.plist`,
    );
    if (
      !config ||
      config.serviceLabel !== SERVICE_LABEL ||
      typeof config.projectDir !== 'string' ||
      !path.isAbsolute(config.projectDir) ||
      typeof config.nodePath !== 'string' ||
      !path.isAbsolute(config.nodePath) ||
      (process.platform === 'darwin' &&
        config.servicePlist !== expectedPlist) ||
      typeof config.extensionOrigin !== 'string' ||
      !/^chrome-extension:\/\/[a-p]{32}\/$/.test(config.extensionOrigin)
    )
      throw new Error('Invalid config');
    fs.accessSync(
      config.nodePath,
      process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK,
    );
    if (
      !fs.statSync(path.join(config.projectDir, 'server', 'index.js')).isFile()
    )
      throw new Error('Missing server');
    if (
      process.platform === 'darwin' &&
      !fs.statSync(config.servicePlist).isFile()
    )
      throw new Error('Missing service');
  } catch {
    throw new Error(
      'AirBridge helper setup is incomplete. Run the AirBridge extension setup again.',
    );
  } finally {
    if (configFd !== undefined) {
      try {
        fs.closeSync(configFd);
      } catch {
        /* The config read result is already determined. */
      }
    }
  }
  return config;
}

async function launchctl(args, deadline) {
  checkDeadline(deadline);
  return runFile('/bin/launchctl', args, {
    timeout: Math.max(1, Math.min(3500, deadline - Date.now())),
    maxBuffer: 128 * 1024,
    encoding: 'utf8',
  });
}

async function validateService(config, deadline) {
  let service;
  try {
    const { stdout } = await runFile(
      '/usr/bin/plutil',
      ['-convert', 'json', '-o', '-', config.servicePlist],
      {
        timeout: Math.max(1, Math.min(2000, deadline - Date.now())),
        maxBuffer: 32 * 1024,
        encoding: 'utf8',
      },
    );
    service = JSON.parse(stdout);
  } catch {
    throw new Error(
      'AirBridge background service setup is invalid. Run the extension setup again.',
    );
  }
  const args = service.ProgramArguments;
  const samePath = (left, right) => {
    try {
      return (
        typeof left === 'string' &&
        fs.realpathSync(left) === fs.realpathSync(right)
      );
    } catch {
      return false;
    }
  };
  if (
    service.Label !== SERVICE_LABEL ||
    !samePath(service.WorkingDirectory, config.projectDir) ||
    !Array.isArray(args) ||
    args.length !== 2 ||
    !samePath(args[0], config.nodePath) ||
    typeof args[1] !== 'string' ||
    !samePath(
      path.resolve(service.WorkingDirectory, args[1]),
      path.join(config.projectDir, 'server', 'index.js'),
    )
  )
    throw new Error(
      'AirBridge background service setup has changed. Run the extension setup again.',
    );
}

async function printService(target, deadline) {
  try {
    return (await launchctl(['print', target], deadline)).stdout;
  } catch {
    return null;
  }
}

async function getServerStatus(deadline = Date.now() + DEADLINE_MS) {
  const state = await probeAirBridge(deadline);
  if (state === 'occupied') {
    throw new Error(
      'Port 5050 is being used by another app or an unresponsive service.',
    );
  }
  return { running: state === 'ready' };
}

function getPidFile(config) {
  return typeof config.pidFile === 'string' && path.isAbsolute(config.pidFile)
    ? config.pidFile
    : path.join(__dirname, 'server.pid');
}

function readManagedPid(pidFile) {
  try {
    const parsed = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

async function stopServer(deadline = Date.now() + DEADLINE_MS) {
  const config = readConfig();

  if (process.platform !== 'darwin' || typeof process.getuid !== 'function') {
    const state = await probeAirBridge(deadline);
    if (state === 'occupied') {
      throw new Error(
        'Port 5050 is being used by another app or an unresponsive service.',
      );
    }
    const pidFile = getPidFile(config);
    const pid = readManagedPid(pidFile);
    if (state === 'ready' && !pid) {
      throw new Error(
        'AirBridge was started outside the extension. Stop it from the terminal or app that started it.',
      );
    }
    if (pid) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* Process may have already exited. */
      }
      fs.rmSync(pidFile, { force: true });
    }
    while (Date.now() < deadline) {
      const currentState = await probeAirBridge(deadline);
      if (currentState === 'absent') return { running: false };
      if (currentState === 'occupied') {
        throw new Error('Port 5050 is now being used by another app.');
      }
      await delay(Math.min(200, Math.max(1, deadline - Date.now())));
    }
    throw new Error('AirBridge did not stop before the timeout.');
  }

  await validateService(config, deadline);
  const domain = `gui/${process.getuid()}`;
  const target = `${domain}/${SERVICE_LABEL}`;
  const state = await probeAirBridge(deadline);
  if (state === 'occupied') {
    throw new Error(
      'Port 5050 is being used by another app or an unresponsive service.',
    );
  }

  const service = await printService(target, deadline);
  if (state === 'ready' && service === null) {
    throw new Error(
      'AirBridge was started outside the extension. Stop it from the app or terminal that started it.',
    );
  }

  await launchctl(['disable', target], deadline);
  if (service !== null) {
    try {
      await launchctl(['bootout', target], deadline);
    } catch {
      if ((await probeAirBridge(deadline)) !== 'absent') {
        throw new Error('Unable to stop the AirBridge background service.');
      }
    }
  }

  while (Date.now() < deadline) {
    const currentState = await probeAirBridge(deadline);
    if (currentState === 'absent') return { running: false };
    if (currentState === 'occupied') {
      throw new Error('Port 5050 is now being used by another app.');
    }
    await delay(Math.min(200, Math.max(1, deadline - Date.now())));
  }
  throw new Error('AirBridge did not stop before the timeout.');
}

async function ensureServer(deadline = Date.now() + DEADLINE_MS) {
  const config = readConfig();

  if (process.platform !== 'darwin' || typeof process.getuid !== 'function') {
    const initialState = await probeAirBridge(deadline);
    if (initialState === 'ready') return;
    if (initialState === 'occupied') {
      throw new Error(
        'Port 5050 is being used by another app or an unresponsive service. Close that app and try again.',
      );
    }
    const extensionId = config.extensionOrigin.replace(
      /^chrome-extension:\/\/|\/$/g,
      '',
    );
    const serverPath = path.join(config.projectDir, 'server', 'index.js');
    const child = spawn(config.nodePath, [serverPath], {
      cwd: config.projectDir,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        PORT: '5050',
        AUTO_OPEN: 'false',
        AIRBRIDGE_EXTENSION_ID: extensionId,
      },
    });
    child.unref();
    if (child.pid) {
      try {
        fs.writeFileSync(getPidFile(config), `${child.pid}\n`, { mode: 0o600 });
      } catch {
        /* Non-fatal if pid file cannot be written. */
      }
    }
    while (true) {
      checkDeadline(deadline);
      const state = await probeAirBridge(deadline);
      if (state === 'ready') return;
      if (state === 'occupied') {
        throw new Error(
          'Port 5050 is being used by another app or an unresponsive service. Close that app and try again.',
        );
      }
      await delay(Math.min(200, Math.max(1, deadline - Date.now())));
    }
  }

  await validateService(config, deadline);
  const domain = `gui/${process.getuid()}`;
  const target = `${domain}/${SERVICE_LABEL}`;
  await launchctl(['enable', target], deadline);
  const initialState = await probeAirBridge(deadline);
  if (initialState === 'ready') return;
  if (initialState === 'occupied')
    throw new Error(
      'Port 5050 is being used by another app or an unresponsive service. Close that app and try again.',
    );
  let service = await printService(target, deadline);
  if (service === null) {
    try {
      await launchctl(['bootstrap', domain, config.servicePlist], deadline);
    } catch {
      // Another extension window may have bootstrapped this same service first.
      service = await printService(target, deadline);
      if (service === null)
        throw new Error(
          'Unable to load the AirBridge background service. Run the extension setup again.',
        );
    }
  } else if (!/^\s*pid = \d+\s*$/m.test(service)) {
    try {
      // Without -k, launchd starts a stopped service and preserves a running one.
      await launchctl(['kickstart', target], deadline);
    } catch {
      // A concurrent request or KeepAlive may already be starting the service.
    }
  }

  while (true) {
    checkDeadline(deadline);
    const state = await probeAirBridge(deadline);
    if (state === 'ready') return;
    if (state === 'occupied')
      throw new Error(
        'Port 5050 is being used by another app or an unresponsive service. Close that app and try again.',
      );
    await delay(Math.min(200, Math.max(1, deadline - Date.now())));
  }
}

function runNativeHost() {
  const deadline = Date.now() + DEADLINE_MS;
  let completed = false;
  let requestStarted = false;
  let received = Buffer.alloc(0);
  let expectedLength;
  const answer = (message) => {
    if (completed) return;
    completed = true;
    clearTimeout(timer);
    process.stdin.pause();
    const payload = Buffer.from(JSON.stringify(message));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length);
    process.stdout.write(Buffer.concat([header, payload]), () =>
      process.exit(0),
    );
  };
  const timer = setTimeout(
    () =>
      answer({
        ok: false,
        error:
          'AirBridge took too long to start. Try opening the extension again.',
      }),
    DEADLINE_MS,
  );
  process.stdout.on('error', () => process.exit(1));
  const origin = process.argv[2];
  let authorizedOrigin;
  try {
    authorizedOrigin = readConfig().extensionOrigin;
  } catch {
    answer({
      ok: false,
      error:
        'AirBridge helper setup is incomplete. Run the AirBridge extension setup again.',
    });
    return;
  }
  if (origin !== authorizedOrigin && origin !== authorizedOrigin.slice(0, -1)) {
    answer({
      ok: false,
      error: 'This extension is not authorized to control AirBridge.',
    });
    return;
  }
  process.stdin.on('error', () =>
    answer({ ok: false, error: 'Unable to read the AirBridge request.' }),
  );
  process.stdin.on('end', () => {
    if (
      !completed &&
      (expectedLength === undefined || received.length < expectedLength + 4)
    ) {
      answer({ ok: false, error: 'The AirBridge request was incomplete.' });
    }
  });
  process.stdin.on('data', (chunk) => {
    if (completed || requestStarted) return;
    received = Buffer.concat([received, chunk]);
    if (received.length > MAX_MESSAGE_BYTES + 4) {
      answer({ ok: false, error: 'The AirBridge request is too large.' });
      return;
    }
    if (expectedLength === undefined && received.length >= 4) {
      expectedLength = received.readUInt32LE(0);
      if (expectedLength === 0 || expectedLength > MAX_MESSAGE_BYTES) {
        answer({
          ok: false,
          error: 'The AirBridge request has an invalid length.',
        });
        return;
      }
    }
    if (expectedLength === undefined || received.length < expectedLength + 4)
      return;
    process.stdin.pause();
    if (received.length !== expectedLength + 4) {
      answer({ ok: false, error: 'Only one AirBridge request is supported.' });
      return;
    }
    let request;
    try {
      request = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(received.subarray(4)),
      );
    } catch {
      answer({ ok: false, error: 'The AirBridge request is not valid JSON.' });
      return;
    }
    if (
      !request ||
      typeof request !== 'object' ||
      Array.isArray(request) ||
      !['ensureServer', 'getStatus', 'stopServer'].includes(request.action)
    ) {
      answer({ ok: false, error: 'Unsupported AirBridge request.' });
      return;
    }
    requestStarted = true;
    const operation =
      request.action === 'ensureServer'
        ? ensureServer(deadline)
        : request.action === 'getStatus'
          ? getServerStatus(deadline)
          : stopServer(deadline);
    operation.then(
      (result) => answer({ ok: true, ...result }),
      (error) =>
        answer({
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : 'Unable to start AirBridge.',
        }),
    );
  });
}

if (require.main === module) runNativeHost();

module.exports = { ensureServer, isAirBridgeInfo };
