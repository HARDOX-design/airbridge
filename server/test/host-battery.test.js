const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const {
  createHostBatteryProvider,
  DEFAULT_MAC_TIMEOUT_MS,
  DEFAULT_WINDOWS_TIMEOUT_MS,
} = require('../lib/hostBattery');
const { createInfoRouter } = require('../routes/info');

const MAC_CHARGING_OUTPUT = [
  "Now drawing from 'AC Power'",
  ' -InternalBattery-0 (id=1234567)\t84%; charging; 0:42 remaining present: true',
].join('\n');

const MAC_DISCHARGING_OUTPUT = [
  "Now drawing from 'Battery Power'",
  ' -InternalBattery-0 (id=1234567)\t63%; discharging; 4:15 remaining present: true',
].join('\n');

const WINDOWS_CHARGING_OUTPUT = JSON.stringify({
  EstimatedChargeRemaining: 91,
  BatteryStatus: 2,
});

const WINDOWS_DISCHARGING_OUTPUT = JSON.stringify({
  EstimatedChargeRemaining: 47,
  BatteryStatus: 1,
});

describe('Host Battery Provider', () => {
  it('coalesces 20 concurrent calls into one execFile invocation, serves cache within ttlMs, and refreshes after ttlMs', async () => {
    let currentTime = 1000;
    let execCalls = 0;
    const seenOptions = [];
    const pendingCallbacks = [];

    const provider = createHostBatteryProvider({
      platform: 'darwin',
      now: () => currentTime,
      ttlMs: 30000,
      errorTtlMs: 5000,
      execFile: (cmd, args, opts, cb) => {
        execCalls += 1;
        seenOptions.push({ cmd, args, opts });
        pendingCallbacks.push(cb);
      },
    });

    const burst1 = Promise.all(
      Array.from({ length: 20 }, () => provider.getHostBattery()),
    );
    assert.equal(
      execCalls,
      1,
      'Expected 20 concurrent calls to invoke execFile once',
    );
    assert.equal(seenOptions[0].cmd, 'pmset');
    assert.deepEqual(seenOptions[0].args, ['-g', 'batt']);
    assert.equal(seenOptions[0].opts.timeout, DEFAULT_MAC_TIMEOUT_MS);

    pendingCallbacks.shift()(null, MAC_CHARGING_OUTPUT);
    const results1 = await burst1;
    assert.equal(results1.length, 20);
    for (const reading of results1) {
      assert.deepEqual(reading, { level: 84, charging: true });
    }

    // Mutating a returned object must not corrupt cached readings
    results1[0].level = 1;
    results1[0].charging = false;

    // Within TTL: hits cache without invoking execFile again
    currentTime += 29999;
    const cachedResult = await provider.getHostBattery();
    assert.deepEqual(cachedResult, { level: 84, charging: true });
    assert.equal(execCalls, 1);

    // At/after TTL: triggers a fresh lookup
    currentTime += 1;
    const refreshPromise = provider.getHostBattery();
    assert.equal(execCalls, 2);
    pendingCallbacks.shift()(null, MAC_DISCHARGING_OUTPUT);
    const refreshed = await refreshPromise;
    assert.deepEqual(refreshed, { level: 63, charging: false });
  });

  it('parses Windows powershell output and passes 5000ms timeout by default', async () => {
    let currentTime = 0;
    let execCalls = 0;
    const seenCalls = [];

    const provider = createHostBatteryProvider({
      platform: 'win32',
      now: () => currentTime,
      execFile: (cmd, args, opts, cb) => {
        execCalls += 1;
        seenCalls.push({ cmd, args, opts });
        cb(
          null,
          execCalls === 1
            ? WINDOWS_CHARGING_OUTPUT
            : WINDOWS_DISCHARGING_OUTPUT,
        );
      },
    });

    const first = await provider.getHostBattery();
    assert.deepEqual(first, { level: 91, charging: true });
    assert.equal(seenCalls[0].cmd, 'powershell');
    assert.equal(seenCalls[0].opts.timeout, DEFAULT_WINDOWS_TIMEOUT_MS);

    currentTime += 30000;
    const second = await provider.getHostBattery();
    assert.deepEqual(second, { level: 47, charging: false });
    assert.equal(execCalls, 2);
  });

  it('supports injectable timeoutMs overrides', async () => {
    const capturedTimeouts = [];
    const provider = createHostBatteryProvider({
      platform: 'darwin',
      timeoutMs: 1234,
      execFile: (cmd, args, opts, cb) => {
        capturedTimeouts.push(opts.timeout);
        cb(null, MAC_CHARGING_OUTPUT);
      },
    });

    const reading = await provider.getHostBattery();
    assert.deepEqual(reading, { level: 84, charging: true });
    assert.deepEqual(capturedTimeouts, [1234]);
  });

  it('resolves to null on execFile errors, timeouts, invalid output, and synchronous throws without wedging', async () => {
    let currentTime = 0;
    let callIndex = 0;
    const behaviors = [
      (cb) => cb(new Error('ENOENT')),
      (cb) => {
        const timeoutErr = new Error('Command timed out');
        timeoutErr.killed = true;
        timeoutErr.signal = 'SIGTERM';
        cb(timeoutErr, '');
      },
      (cb) => cb(null, 'unexpected output without percentage'),
      () => {
        throw new Error('sync spawn failure');
      },
      (cb) => cb(null, MAC_CHARGING_OUTPUT),
    ];

    const provider = createHostBatteryProvider({
      platform: 'darwin',
      now: () => currentTime,
      ttlMs: 30000,
      errorTtlMs: 5000,
      execFile: (cmd, args, opts, cb) => {
        const behavior = behaviors[callIndex++];
        behavior(cb);
      },
    });

    // 1. Error resolves to null and is cached for errorTtlMs (5000ms)
    assert.equal(await provider.getHostBattery(), null);
    assert.equal(callIndex, 1);

    currentTime += 4999;
    assert.equal(await provider.getHostBattery(), null);
    assert.equal(
      callIndex,
      1,
      'Expected null result to be served from errorTtlMs cache',
    );

    // 2. Timeout error after errorTtlMs clears in-flight promise and resolves to null
    currentTime += 1;
    assert.equal(await provider.getHostBattery(), null);
    assert.equal(callIndex, 2);

    // 3. Invalid stdout after errorTtlMs resolves to null
    currentTime += 5000;
    assert.equal(await provider.getHostBattery(), null);
    assert.equal(callIndex, 3);

    // 4. Synchronous execFile throw resolves to null and does not reject
    currentTime += 5000;
    assert.equal(await provider.getHostBattery(), null);
    assert.equal(callIndex, 4);

    // 5. Recovery after errorTtlMs succeeds
    currentTime += 5000;
    assert.deepEqual(await provider.getHostBattery(), {
      level: 84,
      charging: true,
    });
    assert.equal(callIndex, 5);
  });

  it('resolves to null for invalid Windows JSON output', async () => {
    let calls = 0;
    const provider = createHostBatteryProvider({
      platform: 'win32',
      execFile: (cmd, args, opts, cb) => {
        calls += 1;
        cb(null, 'not-valid-json');
      },
    });

    const reading = await provider.getHostBattery();
    assert.equal(reading, null);
    assert.equal(calls, 1);
  });

  it('returns null without invoking execFile on non-macOS and non-Windows platforms', async () => {
    let execCalls = 0;
    const provider = createHostBatteryProvider({
      platform: 'linux',
      execFile: () => {
        execCalls += 1;
      },
    });

    assert.equal(provider.getCachedHostBattery(), null);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => provider.getHostBattery()),
    );
    assert.deepEqual(results, [null, null, null, null, null]);
    assert.equal(execCalls, 0);
  });

  it('exposes getCachedHostBattery() returning undefined when cold, cloned reading when warm, and null when error-cached', async () => {
    let currentTime = 1000;
    let mode = 'ok';
    const provider = createHostBatteryProvider({
      platform: 'darwin',
      now: () => currentTime,
      ttlMs: 30000,
      errorTtlMs: 5000,
      execFile: (_cmd, _args, _opts, cb) => {
        if (mode === 'ok') {
          cb(null, MAC_CHARGING_OUTPUT);
        } else {
          cb(new Error('pmset failed'));
        }
      },
    });

    // Cold cache returns undefined
    assert.equal(provider.getCachedHostBattery(), undefined);

    // Populate cache
    await provider.getHostBattery();
    const cached = provider.getCachedHostBattery();
    assert.deepEqual(cached, { level: 84, charging: true });
    cached.level = 5;
    assert.deepEqual(provider.getCachedHostBattery(), {
      level: 84,
      charging: true,
    });

    // After TTL expires, cache is cold again
    currentTime += 30000;
    assert.equal(provider.getCachedHostBattery(), undefined);

    // Error lookup caches null for errorTtlMs
    mode = 'err';
    assert.equal(await provider.getHostBattery(), null);
    assert.equal(provider.getCachedHostBattery(), null);

    currentTime += 5000;
    assert.equal(provider.getCachedHostBattery(), undefined);
  });

  it('spawns 1 subprocess across 2 bursts of 20 concurrent GET /api/battery requests', async () => {
    let execCalls = 0;
    const provider = createHostBatteryProvider({
      platform: 'darwin',
      ttlMs: 30000,
      errorTtlMs: 5000,
      execFile: (cmd, args, opts, cb) => {
        execCalls += 1;
        setTimeout(() => cb(null, MAC_CHARGING_OUTPUT), 25);
      },
    });

    const testApp = express();
    testApp.use(
      '/api',
      createInfoRouter({
        getNetworkIps: () => ({
          primaryIp: '127.0.0.1',
          ips: ['127.0.0.1'],
          allInterfaces: [],
        }),
        PORT: 5050,
        getHttpPort: () => 5050,
        getHttpsPort: () => null,
        getCertInfo: () => ({ available: false }),
        getMdnsInfo: () => ({ enabled: false }),
        getSanitizedHostname: () => 'TestHost',
        isWindows: false,
        isMac: true,
        isLinux: false,
        getSanitizedDownloadsDir: () => '~/Downloads/AirBridge',
        getUniqueDevices: () => [],
        getWsClientCount: () => 0,
        maxWsClients: 100,
        stateStore: { getState: () => ({}) },
        getHostBattery: () => provider.getHostBattery(),
        getDiskSpaceInfo: () => null,
      }),
    );

    const server = http.createServer(testApp);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const url = `http://127.0.0.1:${port}/api/battery`;

    try {
      const burst1 = await Promise.all(
        Array.from({ length: 20 }, () => fetch(url).then((r) => r.json())),
      );
      const burst2 = await Promise.all(
        Array.from({ length: 20 }, () => fetch(url).then((r) => r.json())),
      );

      for (const body of [...burst1, ...burst2]) {
        assert.deepEqual(body, { battery: { level: 84, charging: true } });
      }
      assert.equal(
        execCalls,
        1,
        `Expected 1 subprocess spawn across 2 bursts of 20 requests, got ${execCalls}`,
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
