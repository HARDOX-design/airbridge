const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const {
  getNormalizedRemoteAddress,
  isHostRequest,
  isAllowedBrowserOrigin,
  recordFailedPinAttempt,
  resetPinAttempts,
  getPinLockoutInfo,
  flushLockouts,
  generateRoomPin,
  issueSession,
  issueJoinTicket,
  consumeJoinTicket,
  extractVerifiedSession,
  verifySessionToken,
  BOOT_HOST_SECRET,
  isAuthorizedRequest,
  rotateSessions,
  recordSecurityEvent,
  getSecurityEvents,
  clearSecurityEvents,
  registerActiveDeviceIp,
  unregisterActiveDeviceIp,
} = require('../middleware/auth');
const { createOfficeRouter } = require('../routes/office');

describe('Security & Auth Unit Tests', () => {
  describe('getNormalizedRemoteAddress', () => {
    it('normalizes IPv4, IPv6, and IPv4-mapped IPv6 addresses from req.socket', () => {
      assert.equal(
        getNormalizedRemoteAddress({ socket: { remoteAddress: '127.0.0.1' } }),
        '127.0.0.1',
      );
      assert.equal(
        getNormalizedRemoteAddress({ socket: { remoteAddress: '::1' } }),
        '::1',
      );
      assert.equal(
        getNormalizedRemoteAddress({
          socket: { remoteAddress: '::ffff:192.168.1.42' },
        }),
        '192.168.1.42',
      );
    });

    it('returns an empty string when req.socket or req.socket.remoteAddress is absent', () => {
      assert.equal(getNormalizedRemoteAddress({}), '');
      assert.equal(getNormalizedRemoteAddress({ socket: {} }), '');
      assert.equal(getNormalizedRemoteAddress({ socket: null }), '');
    });

    it('does not fall back to deprecated req.connection.remoteAddress', () => {
      assert.equal(
        getNormalizedRemoteAddress({
          connection: { remoteAddress: '127.0.0.1' },
        }),
        '',
      );
      assert.equal(
        getNormalizedRemoteAddress({
          socket: {},
          connection: { remoteAddress: '192.168.1.10' },
        }),
        '',
      );
    });
  });

  describe('isHostRequest', () => {
    it('accepts genuine loopback IPv4 and IPv6 addresses', () => {
      assert.equal(
        isHostRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: {} }),
        true,
      );
      assert.equal(
        isHostRequest({ socket: { remoteAddress: '::1' }, headers: {} }),
        true,
      );
      assert.equal(
        isHostRequest({
          socket: { remoteAddress: '::ffff:127.0.0.1' },
          headers: {},
        }),
        true,
      );
    });

    it('rejects spoofed Host or X-Forwarded-Host from remote LAN/external IPs', () => {
      const spoofedReq = {
        socket: { remoteAddress: '192.168.1.100' },
        hostname: 'localhost',
        headers: {
          host: 'localhost:5050',
          'x-forwarded-host': 'localhost',
          'x-forwarded-for': '127.0.0.1',
        },
      };
      assert.equal(isHostRequest(spoofedReq), false);
    });

    it('validates per-boot host token when token is required', () => {
      const reqWithValidToken = {
        socket: { remoteAddress: '127.0.0.1' },
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      };
      assert.equal(isHostRequest(reqWithValidToken, true), true);

      const reqWithInvalidToken = {
        socket: { remoteAddress: '127.0.0.1' },
        headers: { 'x-airbridge-host-token': 'wrong-token' },
      };
      assert.equal(isHostRequest(reqWithInvalidToken, true), false);

      const reqWithoutToken = {
        socket: { remoteAddress: '127.0.0.1' },
        headers: {},
      };
      assert.equal(isHostRequest(reqWithoutToken, true), false);

      // Multi-byte UTF-8 string with same JS string length as BOOT_HOST_SECRET must not throw
      const multiByteToken = 'é'.repeat(BOOT_HOST_SECRET.length);
      const reqWithMultiByteToken = {
        socket: { remoteAddress: '127.0.0.1' },
        headers: { 'x-airbridge-host-token': multiByteToken },
      };
      assert.equal(isHostRequest(reqWithMultiByteToken, true), false);
    });
  });

  describe('CORS Origin Validator', () => {
    function allowed(origin, remoteAddress = '127.0.0.1', ports = null) {
      return isAllowedBrowserOrigin(
        { headers: { origin }, socket: { remoteAddress } },
        ports,
      );
    }

    it('allows requests with missing origin (same-origin / native apps)', () => {
      assert.equal(allowed(null), true);
    });

    it('allows localhost and local IP origins', () => {
      assert.equal(allowed('http://localhost:5050'), true);
      assert.equal(allowed('https://127.0.0.1:5443'), true);
    });

    it('rejects cross-port localhost and local IP origins', () => {
      assert.equal(allowed('http://localhost:3000'), false);
      assert.equal(allowed('http://127.0.0.1:6050'), false);
      assert.equal(allowed('https://127.0.0.1:8443'), false);
      assert.equal(allowed('https://localhost:5050'), false);
      assert.equal(allowed('http://127.0.0.1:5443'), false);
      assert.equal(allowed('http://localhost'), false);
      assert.equal(allowed('https://127.0.0.1'), false);
    });

    it('validates custom active HTTP/HTTPS ports and implicit default ports 80/443', () => {
      assert.equal(
        allowed('http://localhost:8080', '127.0.0.1', {
          httpPort: 8080,
          httpsPort: null,
        }),
        true,
      );
      assert.equal(
        allowed('http://localhost:5050', '127.0.0.1', {
          httpPort: 8080,
          httpsPort: null,
        }),
        false,
      );
      assert.equal(
        allowed('https://127.0.0.1:5443', '127.0.0.1', {
          httpPort: 8080,
          httpsPort: null,
        }),
        false,
      );
      assert.equal(
        allowed('http://localhost', '127.0.0.1', {
          httpPort: 80,
          httpsPort: 443,
        }),
        true,
      );
      assert.equal(
        allowed('https://127.0.0.1', '127.0.0.1', {
          httpPort: 80,
          httpsPort: 443,
        }),
        true,
      );
    });

    it('rejects malicious third-party external origins', () => {
      assert.equal(allowed('https://evil.example.com'), false);
    });

    it('rejects chrome-extension origins', () => {
      assert.equal(
        allowed(
          'chrome-extension://mmcdohjcjbkehiabglfbjoppdlclnndc',
          '::ffff:127.0.0.1',
        ),
        false,
      );
      assert.equal(
        allowed('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),
        false,
      );
    });
  });

  describe('PIN Limiter & Lockout', () => {
    it('locks out direct PIN attempts on protected routes', () => {
      const ip = '10.0.0.43';
      const state = {
        officeSecurity: { enabled: true, pin: '1234', requireApproval: false },
      };
      const req = {
        socket: { remoteAddress: ip },
        headers: { 'x-airbridge-pin': '0000' },
        query: {},
      };
      resetPinAttempts(ip);
      for (let i = 0; i < 5; i++)
        assert.equal(isAuthorizedRequest(req, state), false);
      req.headers['x-airbridge-pin'] = '1234';
      assert.equal(isAuthorizedRequest(req, state), false);
      assert.equal(getPinLockoutInfo(ip).locked, true);
      resetPinAttempts(ip);
    });

    it('invalidates sessions when security settings change', () => {
      const token = issueSession('10.0.0.44', 'device');
      const req = {
        socket: { remoteAddress: '10.0.0.44' },
        headers: { authorization: `Bearer ${token}` },
        query: {},
      };
      const state = {
        officeSecurity: { enabled: true, pin: '1234', requireApproval: false },
      };
      assert.equal(isAuthorizedRequest(req, state), true);
      rotateSessions();
      assert.equal(isAuthorizedRequest(req, state), false);
    });
    it('progressively locks out after 5 failed attempts', () => {
      const testIp = '10.0.0.42';
      resetPinAttempts(testIp);

      for (let i = 1; i <= 4; i++) {
        const info = recordFailedPinAttempt(testIp);
        assert.equal(info.failedAttempts, i);
        assert.equal(getPinLockoutInfo(testIp).locked, false);
      }

      // 5th attempt triggers lockout
      const fifth = recordFailedPinAttempt(testIp);
      assert.equal(fifth.failedAttempts, 5);
      const lockout = getPinLockoutInfo(testIp);
      assert.equal(lockout.locked, true);
      assert.ok(lockout.waitSeconds > 0);

      // Reset works
      resetPinAttempts(testIp);
      assert.equal(getPinLockoutInfo(testIp).locked, false);
    });

    it('namespaces lockout counters by scope and records scope in audit events', () => {
      const ip = '10.0.0.45';
      const scopeA = 'share:linkA';
      const scopeB = 'share:linkB';
      clearSecurityEvents();
      resetPinAttempts(ip, 'office');
      resetPinAttempts(ip, scopeA);
      resetPinAttempts(ip, scopeB);

      // 4 failed office attempts + valid share link A reset must NOT clear office attempts
      for (let i = 1; i <= 4; i++) {
        recordFailedPinAttempt(ip, 'office');
      }
      assert.equal(getPinLockoutInfo(ip, 'office').remainingAttempts, 1);
      resetPinAttempts(ip, scopeA);
      assert.equal(getPinLockoutInfo(ip, 'office').remainingAttempts, 1);
      recordFailedPinAttempt(ip, 'office');
      assert.equal(getPinLockoutInfo(ip, 'office').locked, true);
      assert.equal(getPinLockoutInfo(ip, scopeA).locked, false);
      assert.equal(getPinLockoutInfo(ip, scopeA).remainingAttempts, 5);

      // 4 failed share link B attempts + office & link A resets must NOT clear link B attempts
      for (let i = 1; i <= 4; i++) {
        recordFailedPinAttempt(ip, scopeB);
      }
      resetPinAttempts(ip, 'office');
      resetPinAttempts(ip, scopeA);
      assert.equal(getPinLockoutInfo(ip, scopeB).remainingAttempts, 1);
      recordFailedPinAttempt(ip, scopeB);
      assert.equal(getPinLockoutInfo(ip, scopeB).locked, true);

      // Verify progressive 8-attempt (30m) and 12-attempt (60m) durations are preserved
      for (let i = 6; i <= 8; i++) {
        recordFailedPinAttempt(ip, scopeB);
      }
      const eightInfo = getPinLockoutInfo(ip, scopeB);
      assert.equal(eightInfo.locked, true);
      assert.ok(
        eightInfo.waitSeconds > 15 * 60 && eightInfo.waitSeconds <= 30 * 60,
      );

      for (let i = 9; i <= 12; i++) {
        recordFailedPinAttempt(ip, scopeB);
      }
      const twelveInfo = getPinLockoutInfo(ip, scopeB);
      assert.equal(twelveInfo.locked, true);
      assert.ok(
        twelveInfo.waitSeconds > 30 * 60 && twelveInfo.waitSeconds <= 60 * 60,
      );

      // Audit events include scope for both pin_failed and ip_locked
      const events = getSecurityEvents(50);
      assert.ok(
        events.some(
          (e) =>
            e.type === 'pin_failed' && e.detail.includes('(scope: office)'),
        ),
      );
      assert.ok(
        events.some(
          (e) => e.type === 'ip_locked' && e.detail.includes('(scope: office)'),
        ),
      );
      assert.ok(
        events.some(
          (e) =>
            e.type === 'pin_failed' &&
            e.detail.includes('(scope: share:linkB)'),
        ),
      );
      assert.ok(
        events.some(
          (e) =>
            e.type === 'ip_locked' && e.detail.includes('(scope: share:linkB)'),
        ),
      );

      resetPinAttempts(ip, 'office');
      resetPinAttempts(ip, scopeA);
      resetPinAttempts(ip, scopeB);
    });

    function loadPersistentDeviceRegistry(tmpDir) {
      const envKeys = [
        'NODE_TEST_CONTEXT',
        'NODE_ENV',
        'AIRBRIDGE_DATA_DIR',
        'XDG_CONFIG_HOME',
        'HOME',
        'APPDATA',
      ];
      const savedEnv = Object.fromEntries(
        envKeys.map((key) => [key, process.env[key]]),
      );
      const modulePath = require.resolve('../security/deviceRegistry');
      const savedCache = require.cache[modulePath];
      const { getAppDataDir } = require('../lib/stateStore');

      try {
        delete process.env.NODE_TEST_CONTEXT;
        delete process.env.NODE_ENV;
        delete process.env.AIRBRIDGE_DATA_DIR;
        process.env.XDG_CONFIG_HOME = tmpDir;
        process.env.HOME = tmpDir;
        process.env.APPDATA = tmpDir;

        const lockoutsFile = path.join(
          getAppDataDir(),
          '.airbridge_lockouts.json',
        );
        delete require.cache[modulePath];
        const registry = require(modulePath);
        return { registry, lockoutsFile };
      } finally {
        for (const key of envKeys) {
          if (savedEnv[key] === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = savedEnv[key];
          }
        }
        if (savedCache) {
          require.cache[modulePath] = savedCache;
        } else {
          delete require.cache[modulePath];
        }
      }
    }

    it('exports flushLockouts across deviceRegistry, security index, and auth middleware', async () => {
      const securityIndex = require('../security');
      const deviceRegistry = require('../security/deviceRegistry');
      assert.equal(typeof flushLockouts, 'function');
      assert.equal(securityIndex.flushLockouts, deviceRegistry.flushLockouts);
      assert.equal(flushLockouts, deviceRegistry.flushLockouts);
      await flushLockouts();
    });

    it('skips disk writes for unlocked resetPinAttempts and persists locked transitions asynchronously', async () => {
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'airbridge-lockouts-noop-'),
      );
      const origWriteFile = fs.promises.writeFile;
      const origRename = fs.promises.rename;
      const origWriteFileSync = fs.writeFileSync;
      const origRenameSync = fs.renameSync;
      let asyncWrites = 0;
      let asyncRenames = 0;
      let syncWrites = 0;
      let syncRenames = 0;

      try {
        const { registry, lockoutsFile } = loadPersistentDeviceRegistry(tmpDir);
        fs.promises.writeFile = async (...args) => {
          asyncWrites += 1;
          return origWriteFile.apply(fs.promises, args);
        };
        fs.promises.rename = async (...args) => {
          asyncRenames += 1;
          return origRename.apply(fs.promises, args);
        };
        fs.writeFileSync = (...args) => {
          syncWrites += 1;
          return origWriteFileSync.apply(fs, args);
        };
        fs.renameSync = (...args) => {
          syncRenames += 1;
          return origRenameSync.apply(fs, args);
        };

        const ip = '10.10.0.1';
        for (let i = 0; i < 4; i++) {
          registry.recordFailedPinAttempt(ip);
        }
        registry.resetPinAttempts(ip);
        await registry.flushLockouts();

        assert.equal(asyncWrites, 0);
        assert.equal(asyncRenames, 0);
        assert.equal(syncWrites, 0);
        assert.equal(syncRenames, 0);
        assert.equal(fs.existsSync(lockoutsFile), false);

        for (let i = 0; i < 5; i++) {
          registry.recordFailedPinAttempt(ip);
        }
        assert.equal(registry.getPinLockoutInfo(ip).locked, true);
        await registry.flushLockouts();

        assert.ok(asyncWrites >= 1);
        assert.ok(asyncRenames >= 1);
        assert.equal(syncWrites, 0);
        assert.equal(syncRenames, 0);

        const persistedLocked = JSON.parse(
          fs.readFileSync(lockoutsFile, 'utf8'),
        );
        assert.equal(persistedLocked[`office:${ip}`].failedAttempts, 5);
        assert.ok(persistedLocked[`office:${ip}`].lockedUntil > Date.now());

        const writesBeforeReset = asyncWrites;
        registry.resetPinAttempts(ip);
        await registry.flushLockouts();

        assert.ok(asyncWrites > writesBeforeReset);
        assert.equal(syncWrites, 0);
        assert.equal(syncRenames, 0);

        const persistedAfterReset = JSON.parse(
          fs.readFileSync(lockoutsFile, 'utf8'),
        );
        assert.deepEqual(persistedAfterReset, {});
      } finally {
        fs.promises.writeFile = origWriteFile;
        fs.promises.rename = origRename;
        fs.writeFileSync = origWriteFileSync;
        fs.renameSync = origRenameSync;
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('coalesces burst lockout updates and rapid lockout-then-reset transitions cleanly onto disk', async () => {
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'airbridge-lockouts-burst-'),
      );
      const origWriteFile = fs.promises.writeFile;
      let asyncWrites = 0;

      try {
        const { registry, lockoutsFile } = loadPersistentDeviceRegistry(tmpDir);
        fs.promises.writeFile = async (...args) => {
          asyncWrites += 1;
          return origWriteFile.apply(fs.promises, args);
        };

        for (let idx = 1; idx <= 50; idx++) {
          const ip = `10.20.0.${idx}`;
          for (let attempt = 0; attempt < 5; attempt++) {
            registry.recordFailedPinAttempt(ip);
          }
        }
        await registry.flushLockouts();

        assert.ok(
          asyncWrites >= 1 && asyncWrites <= 2,
          `expected burst of 50 lockouts to coalesce into <= 2 writes, got ${asyncWrites}`,
        );
        const persisted = JSON.parse(fs.readFileSync(lockoutsFile, 'utf8'));
        assert.equal(Object.keys(persisted).length, 50);

        const transientIp = '10.20.1.99';
        for (let attempt = 0; attempt < 5; attempt++) {
          registry.recordFailedPinAttempt(transientIp);
        }
        registry.resetPinAttempts(transientIp);
        await registry.flushLockouts();

        const afterTransient = JSON.parse(
          fs.readFileSync(lockoutsFile, 'utf8'),
        );
        assert.equal(afterTransient[`office:${transientIp}`], undefined);
        assert.equal(Object.keys(afterTransient).length, 50);
      } finally {
        fs.promises.writeFile = origWriteFile;
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('persists expired-lockout pruning asynchronously from getPinLockoutInfo', async () => {
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'airbridge-lockouts-prune-'),
      );
      const origNow = Date.now;
      const origWriteFileSync = fs.writeFileSync;
      let syncWrites = 0;

      try {
        const { registry, lockoutsFile } = loadPersistentDeviceRegistry(tmpDir);
        fs.writeFileSync = (...args) => {
          syncWrites += 1;
          return origWriteFileSync.apply(fs, args);
        };

        const ip = '10.30.0.1';
        for (let attempt = 0; attempt < 5; attempt++) {
          registry.recordFailedPinAttempt(ip);
        }
        await registry.flushLockouts();

        const persistedBefore = JSON.parse(
          fs.readFileSync(lockoutsFile, 'utf8'),
        );
        assert.ok(persistedBefore[`office:${ip}`]);

        const futureNow = origNow() + 16 * 60 * 1000;
        Date.now = () => futureNow;

        const info = registry.getPinLockoutInfo(ip);
        assert.deepEqual(info, { locked: false, remainingAttempts: 5 });
        assert.equal(syncWrites, 0);

        await registry.flushLockouts();
        const persistedAfter = JSON.parse(
          fs.readFileSync(lockoutsFile, 'utf8'),
        );
        assert.deepEqual(persistedAfter, {});
      } finally {
        Date.now = origNow;
        fs.writeFileSync = origWriteFileSync;
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('recovers from async filesystem errors without unhandled rejections', async () => {
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'airbridge-lockouts-err-'),
      );
      const origWriteFile = fs.promises.writeFile;
      let failedOnce = false;

      try {
        const { registry, lockoutsFile } = loadPersistentDeviceRegistry(tmpDir);
        fs.promises.writeFile = async (...args) => {
          if (!failedOnce) {
            failedOnce = true;
            const err = new Error('Simulated disk full');
            err.code = 'ENOSPC';
            throw err;
          }
          return origWriteFile.apply(fs.promises, args);
        };

        for (let attempt = 0; attempt < 5; attempt++) {
          registry.recordFailedPinAttempt('10.40.0.1');
        }
        await registry.flushLockouts();
        assert.equal(failedOnce, true);

        for (let attempt = 0; attempt < 5; attempt++) {
          registry.recordFailedPinAttempt('10.40.0.2');
        }
        await registry.flushLockouts();

        const persisted = JSON.parse(fs.readFileSync(lockoutsFile, 'utf8'));
        assert.ok(persisted['office:10.40.0.1']);
        assert.ok(persisted['office:10.40.0.2']);
      } finally {
        fs.promises.writeFile = origWriteFile;
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('Session Token Issuance & Verification', () => {
    it('issues signed tokens that can be verified and detects tampering', () => {
      const token = issueSession('192.168.1.50');
      assert.ok(token);

      const payload = verifySessionToken(token);
      assert.ok(payload);
      assert.equal(payload.sub, 'office_user');
      assert.equal(payload.ip, '192.168.1.50');

      // Tampered token fails
      const tampered = token.slice(0, -3) + 'abc';
      assert.equal(verifySessionToken(tampered), null);
    });
  });

  describe('CSPRNG Room PIN Generation', () => {
    it('generateRoomPin returns 6-digit strings in 100000-999999 independently of Math.random()', () => {
      const originalRandom = Math.random;
      Math.random = () => 0.1372; // Would deterministically produce '2234' with Math.random
      try {
        const pins = [];
        for (let i = 0; i < 50; i++) {
          const pin = generateRoomPin();
          assert.equal(typeof pin, 'string');
          assert.match(pin, /^[1-9]\d{5}$/);
          const numericPin = Number(pin);
          assert.ok(numericPin >= 100000 && numericPin <= 999999);
          pins.push(pin);
        }
        assert.ok(
          pins.some((p) => p !== '2234'),
          'generateRoomPin should not depend on Math.random()',
        );
        assert.ok(
          new Set(pins).size > 1,
          'generateRoomPin should produce varying PINs',
        );
      } finally {
        Math.random = originalRandom;
      }
    });

    it('POST /api/office/configure regenerates 6-digit PINs independently of Math.random()', async () => {
      const state = {
        officeSecurity: { enabled: true, pin: '1234', requireApproval: false },
        approvedDevices: [],
        pendingApprovalRequests: [],
      };
      const mockStateStore = {
        getState: () => state,
        save: async () => {},
      };

      const app = express();
      app.use(express.json());
      app.use(
        '/api/office',
        createOfficeRouter({
          stateStore: mockStateStore,
          broadcast: () => {},
        }),
      );

      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();

      const originalRandom = Math.random;
      Math.random = () => 0.1372;
      try {
        const pins = [];
        for (let i = 0; i < 10; i++) {
          const res = await fetch(
            `http://127.0.0.1:${port}/api/office/configure`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-airbridge-host-token': BOOT_HOST_SECRET,
              },
              body: JSON.stringify({ regenerate: true }),
            },
          );
          assert.equal(res.status, 200);
          const data = await res.json();
          const pin = data.officeSecurity.pin;
          assert.equal(typeof pin, 'string');
          assert.match(pin, /^[1-9]\d{5}$/);
          const numericPin = Number(pin);
          assert.ok(numericPin >= 100000 && numericPin <= 999999);
          pins.push(pin);
        }

        assert.ok(
          pins.some((p) => p !== '2234'),
          'Regenerated PINs should not depend on Math.random()',
        );
        assert.ok(
          new Set(pins).size > 1,
          'Regenerated PINs should vary across calls',
        );
      } finally {
        Math.random = originalRandom;
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  describe('Security Layer Exports & Headers', () => {
    it('re-exports identical security primitives from middleware/auth and lib/uploadPaths', () => {
      const securityLayer = require('../security');
      const authFacade = require('../middleware/auth');
      const uploadPathsFacade = require('../lib/uploadPaths');

      for (const [key, val] of Object.entries(authFacade)) {
        assert.strictEqual(
          securityLayer[key],
          val,
          `Expected security/${key} to match middleware/auth`,
        );
      }
      for (const [key, val] of Object.entries(uploadPathsFacade)) {
        assert.strictEqual(
          securityLayer[key],
          val,
          `Expected security/${key} to match lib/uploadPaths`,
        );
      }
    });

    it('applies expected response hardening headers via applySecurityHeaders', () => {
      const {
        applySecurityHeaders,
        applyNoStoreHeaders,
      } = require('../security');
      const headers = {};
      let nextCalled = false;
      applySecurityHeaders(
        {},
        {
          setHeader: (k, v) => {
            headers[k] = v;
          },
        },
        () => {
          nextCalled = true;
        },
      );
      assert.equal(nextCalled, true);
      assert.equal(headers['X-Content-Type-Options'], 'nosniff');
      assert.equal(headers['X-Frame-Options'], 'SAMEORIGIN');
      assert.equal(headers['Referrer-Policy'], 'no-referrer');
      assert.equal(headers['Cross-Origin-Opener-Policy'], 'same-origin');
      assert.equal(headers['X-Permitted-Cross-Domain-Policies'], 'none');
      assert.match(headers['Permissions-Policy'], /camera=\(self\)/);
      assert.match(headers['Content-Security-Policy'], /script-src 'self'/);
      assert.equal(
        /script-src[^;]*'unsafe-inline'/.test(
          headers['Content-Security-Policy'],
        ),
        false,
      );
      assert.match(headers['Content-Security-Policy'], /object-src 'none'/);

      const noStoreHeaders = {};
      let noStoreNext = false;
      applyNoStoreHeaders(
        {},
        {
          setHeader: (k, v) => {
            noStoreHeaders[k] = v;
          },
        },
        () => {
          noStoreNext = true;
        },
      );
      assert.equal(noStoreNext, true);
      assert.match(noStoreHeaders['Cache-Control'], /no-store/);
    });

    it('issues and validates IP-bound scoped download tokens only when explicitly allowed on download routes', () => {
      const {
        issueDownloadToken,
        verifyDownloadToken,
        isAuthorizedRequest,
        isDownloadTokenAllowedRoute,
        getClientDeviceId,
        rotateSessions,
      } = require('../security');

      const token = issueDownloadToken('10.0.0.55', 'dev_dl_1', true, 60000);
      assert.ok(token);
      assert.equal(
        verifyDownloadToken(token, '10.0.0.55').deviceId,
        'dev_dl_1',
      );
      assert.equal(verifyDownloadToken(token, '10.0.0.99'), null);
      assert.equal(
        verifyDownloadToken(token.slice(0, -3) + 'xyz', '10.0.0.55'),
        null,
      );

      const state = {
        officeSecurity: { enabled: true, pin: '5555', requireApproval: true },
        approvedDevices: ['dev_dl_1'],
      };
      const getReq = {
        method: 'GET',
        baseUrl: '/api',
        path: '/files/report.pdf',
        socket: { remoteAddress: '10.0.0.55' },
        headers: {},
        query: { dlToken: token },
      };
      // Default behavior rejects dlToken unless explicitly opted in
      assert.equal(isAuthorizedRequest(getReq, state), false);
      assert.equal(
        isAuthorizedRequest(getReq, state, { allowDownloadToken: true }),
        true,
      );
      assert.equal(
        isAuthorizedRequest(getReq, state, {
          allowDownloadToken: isDownloadTokenAllowedRoute,
        }),
        true,
      );

      const infoReq = {
        method: 'GET',
        baseUrl: '/api',
        path: '/info',
        socket: { remoteAddress: '10.0.0.55' },
        headers: {},
        query: { dlToken: token },
      };
      assert.equal(isAuthorizedRequest(infoReq, state), false);
      assert.equal(
        isAuthorizedRequest(infoReq, state, {
          allowDownloadToken: isDownloadTokenAllowedRoute,
        }),
        false,
      );
      // getClientDeviceId must not extract dlToken deviceId on non-download routes
      assert.equal(getClientDeviceId(infoReq), null);
      assert.equal(getClientDeviceId(getReq), 'dev_dl_1');
      assert.equal(
        getClientDeviceId(infoReq, { allowDownloadToken: true }),
        'dev_dl_1',
      );

      const postReq = {
        method: 'POST',
        baseUrl: '/api',
        path: '/files/report.pdf',
        socket: { remoteAddress: '10.0.0.55' },
        headers: {},
        query: { dlToken: token },
      };
      assert.equal(
        isAuthorizedRequest(postReq, state, { allowDownloadToken: true }),
        false,
      );
      assert.equal(
        isAuthorizedRequest(postReq, state, {
          allowDownloadToken: isDownloadTokenAllowedRoute,
        }),
        false,
      );

      const wrongIpReq = {
        method: 'GET',
        baseUrl: '/api',
        path: '/files/report.pdf',
        socket: { remoteAddress: '10.0.0.77' },
        headers: {},
        query: { dlToken: token },
      };
      assert.equal(
        isAuthorizedRequest(wrongIpReq, state, { allowDownloadToken: true }),
        false,
      );

      rotateSessions();
      assert.equal(verifyDownloadToken(token, '10.0.0.55'), null);
      assert.equal(
        isAuthorizedRequest(getReq, state, { allowDownloadToken: true }),
        false,
      );
    });

    it('matches only canonicalized GET/HEAD file download and preview routes in isDownloadTokenAllowedRoute', () => {
      const { isDownloadTokenAllowedRoute } = require('../security');

      const allowedCases = [
        { method: 'GET', baseUrl: '/api', path: '/files/report.pdf' },
        { method: 'HEAD', baseUrl: '/api', path: '/files/nested/report.pdf' },
        { method: 'GET', baseUrl: '/api', path: '/files-ranged/video.mp4' },
        { method: 'HEAD', baseUrl: '/api', path: '/files-raw/photo.png' },
        { method: 'GET', baseUrl: '/api', path: '/thumbnails/photo.jpg' },
        { method: 'GET', baseUrl: '/api', path: '/download-folder/MyFolder' },
        { method: 'GET', baseUrl: '/api', path: '/download-zip' },
        { method: 'HEAD', baseUrl: '/api', path: '/download-zip' },
      ];
      for (const reqCase of allowedCases) {
        assert.equal(
          isDownloadTokenAllowedRoute(reqCase),
          true,
          `Expected allowed: ${reqCase.method} ${reqCase.baseUrl}${reqCase.path}`,
        );
      }

      const disallowedCases = [
        { method: 'GET', baseUrl: '/api', path: '/info' },
        { method: 'GET', baseUrl: '/api', path: '/chat' },
        { method: 'GET', baseUrl: '/api', path: '/clipboard' },
        { method: 'GET', baseUrl: '/api', path: '/diagnostics' },
        { method: 'GET', baseUrl: '/api', path: '/share-links' },
        { method: 'GET', baseUrl: '/api', path: '/share-links/abc123' },
        { method: 'GET', baseUrl: '/api', path: '/files' },
        { method: 'GET', baseUrl: '/api', path: '/files/' },
        { method: 'GET', baseUrl: '/api', path: '/files///' },
        { method: 'GET', baseUrl: '/api', path: '/files/.' },
        { method: 'GET', baseUrl: '/api', path: '/files/../info' },
        { method: 'GET', baseUrl: '/api', path: '/files/sub/../../chat' },
        { method: 'GET', baseUrl: '/api', path: '/files-raw/' },
        { method: 'GET', baseUrl: '/api', path: '/files-ranged/' },
        { method: 'GET', baseUrl: '/api', path: '/thumbnails/' },
        { method: 'GET', baseUrl: '/api', path: '/download-folder/' },
        { method: 'GET', baseUrl: '/api', path: '/download-zip/extra' },
        { method: 'GET', baseUrl: '/api', path: '/folder-manifest' },
        { method: 'GET', baseUrl: '/api', path: '/folder-manifest/MyFolder' },
        {
          method: 'GET',
          baseUrl: '/api',
          path: '/upload-preflight/sess1/status',
        },
        {
          method: 'GET',
          baseUrl: '/api',
          path: '/upload-parallel/file1/status',
        },
        { method: 'POST', baseUrl: '/api', path: '/files/report.pdf' },
        { method: 'DELETE', baseUrl: '/api', path: '/files/report.pdf' },
        { method: 'POST', baseUrl: '/api', path: '/download-zip' },
        { method: 'GET', baseUrl: '', path: '' },
      ];
      for (const reqCase of disallowedCases) {
        assert.equal(
          isDownloadTokenAllowedRoute(reqCase),
          false,
          `Expected rejected: ${reqCase.method} ${reqCase.baseUrl}${reqCase.path}`,
        );
      }
    });

    it('protects POST /api/office/download-token with office authentication', async () => {
      const state = {
        officeSecurity: { enabled: true, pin: '6789', requireApproval: false },
        approvedDevices: [],
        pendingApprovalRequests: [],
      };
      const mockStateStore = { getState: () => state, save: async () => {} };
      const app = express();
      app.use(express.json());
      app.use(
        '/api/office',
        createOfficeRouter({ stateStore: mockStateStore, broadcast: () => {} }),
      );

      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const port = server.address().port;
        const unauth = await fetch(
          `http://127.0.0.1:${port}/api/office/download-token`,
          {
            method: 'POST',
            headers: { 'x-airbridge-simulated-peer': '1' },
          },
        );
        assert.equal(unauth.status, 401);

        const authed = await fetch(
          `http://127.0.0.1:${port}/api/office/download-token`,
          {
            method: 'POST',
            headers: {
              'x-airbridge-simulated-peer': '1',
              'x-airbridge-pin': '6789',
            },
          },
        );
        assert.equal(authed.status, 200);
        const body = await authed.json();
        assert.equal(body.success, true);
        assert.ok(body.token);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it('enforces per-socket WebSocket rate limiting via createSocketRateLimiter', () => {
      const { createSocketRateLimiter } = require('../security');
      const allow = createSocketRateLimiter({
        maxMessages: 3,
        windowMs: 10000,
      });
      const ws1 = {};
      const ws2 = {};
      assert.equal(allow(ws1), true);
      assert.equal(allow(ws1), true);
      assert.equal(allow(ws1), true);
      assert.equal(allow(ws1), false);
      assert.equal(allow(ws2), true);
    });

    it('issues single-use QR join tickets, rejects replay/cross-token misuse, and invalidates on rotation', () => {
      const ticket = issueJoinTicket(60_000);
      assert.ok(ticket);

      // A join ticket must never be accepted as a session Bearer token
      assert.equal(
        extractVerifiedSession({
          headers: { authorization: `Bearer ${ticket}` },
        }),
        null,
      );

      const first = consumeJoinTicket(ticket);
      assert.ok(first);
      assert.equal(first.sub, 'qr_join_ticket');

      // Second use of the exact same ticket must fail (single-use enforcement)
      assert.equal(consumeJoinTicket(ticket), null);

      // Rotation invalidates any unconsumed ticket immediately
      const ticketBeforeRotation = issueJoinTicket(60_000);
      rotateSessions();
      assert.equal(consumeJoinTicket(ticketBeforeRotation), null);
    });

    it('blocks Sec-Fetch-Site: cross-site on /api including chrome-extension origins and logs audit events', async () => {
      clearSecurityEvents();
      const {
        enforceSameSiteFetch,
        applySecurityHeaders,
      } = require('../security');
      const app = express();
      app.use(express.json());
      app.use(applySecurityHeaders);
      app.use('/api', enforceSameSiteFetch);
      app.get('/api/ping', (_req, res) => res.json({ ok: true }));

      const state = {
        officeSecurity: { enabled: true, pin: '7341', requireApproval: false },
        approvedDevices: [],
        pendingApprovalRequests: [],
      };
      const mockStateStore = { getState: () => state, save: async () => {} };
      app.use(
        '/api/office',
        createOfficeRouter({
          stateStore: mockStateStore,
          broadcast: () => {},
          getCertInfo: () => ({
            fingerprint256: '11:22:33:44',
            validTo: '2029-01-01',
            certPem:
              '-----BEGIN CERTIFICATE-----\nMOCK\n-----END CERTIFICATE-----\n',
          }),
        }),
      );

      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const port = server.address().port;

        // Cross-site request from an untrusted webpage is blocked with 403
        const blocked = await fetch(`http://127.0.0.1:${port}/api/ping`, {
          headers: {
            'Sec-Fetch-Site': 'cross-site',
            Origin: 'https://evil.example',
          },
        });
        assert.equal(blocked.status, 403);

        // Chrome extension origins are also blocked as cross-site now
        const extBlocked = await fetch(`http://127.0.0.1:${port}/api/ping`, {
          headers: {
            'Sec-Fetch-Site': 'cross-site',
            Origin: 'chrome-extension://mmcdohjcjbkehiabglfbjoppdlclnndc',
          },
        });
        assert.equal(extBlocked.status, 403);

        // Non-host peer cannot mint QR join tickets or read audit log
        const peerMint = await fetch(
          `http://127.0.0.1:${port}/api/office/join-ticket`,
          {
            method: 'POST',
            headers: { 'x-airbridge-simulated-peer': '1' },
          },
        );
        assert.equal(peerMint.status, 403);

        const peerAudit = await fetch(
          `http://127.0.0.1:${port}/api/office/security-audit`,
          {
            headers: { 'x-airbridge-simulated-peer': '1' },
          },
        );
        assert.equal(peerAudit.status, 403);

        // Host can mint single-use join ticket and peer can redeem it exactly once
        const hostMint = await fetch(
          `http://127.0.0.1:${port}/api/office/join-ticket`,
          {
            method: 'POST',
            headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
          },
        );
        assert.equal(hostMint.status, 200);
        const { ticket } = await hostMint.json();
        assert.ok(ticket);

        const redeem1 = await fetch(
          `http://127.0.0.1:${port}/api/office/redeem-ticket`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-airbridge-simulated-peer': '1',
              'x-airbridge-device-id': 'dev_ticket_peer',
            },
            body: JSON.stringify({
              ticket,
              deviceId: 'dev_ticket_peer',
              deviceName: 'Phone',
            }),
          },
        );
        assert.equal(redeem1.status, 200);
        const redeem1Data = await redeem1.json();
        assert.equal(redeem1Data.success, true);
        assert.ok(redeem1Data.token);

        const redeem2 = await fetch(
          `http://127.0.0.1:${port}/api/office/redeem-ticket`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-airbridge-simulated-peer': '1',
              'x-airbridge-device-id': 'dev_ticket_peer_2',
            },
            body: JSON.stringify({
              ticket,
              deviceId: 'dev_ticket_peer_2',
              deviceName: 'Attacker',
            }),
          },
        );
        assert.equal(redeem2.status, 401);

        // Host can inspect live security audit log
        const auditRes = await fetch(
          `http://127.0.0.1:${port}/api/office/security-audit`,
          {
            headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
          },
        );
        assert.equal(auditRes.status, 200);
        const auditBody = await auditRes.json();
        assert.ok(Array.isArray(auditBody.events));
        assert.ok(auditBody.events.some((e) => e.type === 'sec_fetch_blocked'));
        assert.ok(auditBody.events.some((e) => e.type === 'ticket_redeemed'));
        assert.ok(auditBody.events.some((e) => e.type === 'ticket_rejected'));

        // Public TLS certificate endpoint exposes cert.pem + fingerprint, never private key
        const certRes = await fetch(
          `http://127.0.0.1:${port}/api/office/tls-cert`,
        );
        assert.equal(certRes.status, 200);
        assert.equal(
          certRes.headers.get('x-certificate-sha256'),
          '11:22:33:44',
        );
        const certText = await certRes.text();
        assert.ok(certText.includes('BEGIN CERTIFICATE'));
        assert.equal(certText.includes('PRIVATE KEY'), false);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it('enforces lockout, deviceId length, and IP-bound spoofing guards on /api/office/redeem-ticket without consuming the ticket', async () => {
      const app = express();
      app.use(express.json());
      const state = {
        officeSecurity: { enabled: true, pin: '7341', requireApproval: false },
        approvedDevices: [],
        pendingApprovalRequests: [],
      };
      const mockStateStore = { getState: () => state, save: async () => {} };
      app.use(
        '/api/office',
        createOfficeRouter({
          stateStore: mockStateStore,
          broadcast: () => {},
        }),
      );

      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;
      const victimDeviceId = 'dev_victim_redeem_ticket_guard';
      const ticket = issueJoinTicket(60_000);

      try {
        // 1. Lockout 429 must reject with verification lockout text without consuming ticket
        for (let i = 0; i < 5; i++) {
          recordFailedPinAttempt('127.0.0.1', 'office');
        }
        const lockedRes = await fetch(
          `http://127.0.0.1:${port}/api/office/redeem-ticket`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-airbridge-simulated-peer': '1',
            },
            body: JSON.stringify({
              ticket,
              deviceId: 'dev_locked_peer',
              deviceName: 'Locked Peer',
            }),
          },
        );
        assert.equal(lockedRes.status, 429);
        const lockedBody = await lockedRes.json();
        assert.equal(lockedBody.locked, true);
        assert.ok(lockedBody.waitSeconds > 0);
        assert.match(
          lockedBody.error,
          /^Too many verification attempts\. Please wait \d+ seconds\.$/,
        );
        resetPinAttempts('127.0.0.1', 'office');

        // 2. Oversized deviceId 400 must reject without consuming ticket
        const oversizedRes = await fetch(
          `http://127.0.0.1:${port}/api/office/redeem-ticket`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-airbridge-simulated-peer': '1',
            },
            body: JSON.stringify({
              ticket,
              deviceId: 'd'.repeat(129),
              deviceName: 'Oversized Peer',
            }),
          },
        );
        assert.equal(oversizedRes.status, 400);
        const oversizedBody = await oversizedRes.json();
        assert.equal(
          oversizedBody.error,
          'Device ID must be at most 128 characters',
        );

        // 3. IP-bound deviceId spoofing 403 must reject without consuming ticket
        registerActiveDeviceIp(victimDeviceId, '10.9.9.42');
        const spoofRes = await fetch(
          `http://127.0.0.1:${port}/api/office/redeem-ticket`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-airbridge-simulated-peer': '1',
            },
            body: JSON.stringify({
              ticket,
              deviceId: victimDeviceId,
              deviceName: 'Spoofing Peer',
            }),
          },
        );
        assert.equal(spoofRes.status, 403);
        const spoofBody = await spoofRes.json();
        assert.equal(
          spoofBody.error,
          'Device ID is bound to another IP address',
        );

        // 4. Ticket must still be unconsumed and redeemable once by a valid peer
        const validRes = await fetch(
          `http://127.0.0.1:${port}/api/office/redeem-ticket`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-airbridge-simulated-peer': '1',
              'x-airbridge-device-id': 'dev_valid_redeem_peer',
            },
            body: JSON.stringify({
              ticket,
              deviceId: 'dev_valid_redeem_peer',
              deviceName: 'Valid Peer',
            }),
          },
        );
        assert.equal(validRes.status, 200);
        const validBody = await validRes.json();
        assert.equal(validBody.success, true);
        assert.ok(validBody.token);

        // Replaying the now-consumed ticket must fail with 401
        const replayRes = await fetch(
          `http://127.0.0.1:${port}/api/office/redeem-ticket`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-airbridge-simulated-peer': '1',
              'x-airbridge-device-id': 'dev_valid_redeem_peer_2',
            },
            body: JSON.stringify({
              ticket,
              deviceId: 'dev_valid_redeem_peer_2',
              deviceName: 'Replay Peer',
            }),
          },
        );
        assert.equal(replayRes.status, 401);
      } finally {
        resetPinAttempts('127.0.0.1', 'office');
        unregisterActiveDeviceIp(victimDeviceId, '10.9.9.42');
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it('bounds security audit log entries cleanly without retaining secret values', () => {
      clearSecurityEvents();
      for (let i = 0; i < 120; i++) {
        recordSecurityEvent('pin_failed', {
          ip: `10.0.0.${i % 50}`,
          detail: `Attempt ${i}`,
        });
      }
      const events = getSecurityEvents(100);
      assert.equal(events.length, 100);
      assert.equal(events[0].detail, 'Attempt 119');
    });

    it('verifies ABENC1 PBKDF2 + AES-256-GCM E2EE wire format roundtrip and tamper rejection', async () => {
      const { webcrypto } = require('crypto');
      const subtle = webcrypto.subtle;
      const magic = new Uint8Array([0x41, 0x42, 0x45, 0x4e, 0x43, 0x31]);
      const salt = webcrypto.getRandomValues(new Uint8Array(16));
      const iv = webcrypto.getRandomValues(new Uint8Array(12));
      const header = new Uint8Array(34);
      header.set(magic, 0);
      header.set(salt, 6);
      header.set(iv, 22);

      const meta = Buffer.from(
        JSON.stringify({ name: 'secret.txt', mimeType: 'text/plain' }),
      );
      const payload = Buffer.from('zero-knowledge-airbridge-payload', 'utf8');
      const frame = new Uint8Array(4 + meta.length + payload.length);
      new DataView(frame.buffer).setUint32(0, meta.length, false);
      frame.set(meta, 4);
      frame.set(payload, 4 + meta.length);

      const baseKey = await subtle.importKey(
        'raw',
        Buffer.from('correct-passphrase'),
        'PBKDF2',
        false,
        ['deriveKey'],
      );
      const aesKey = await subtle.deriveKey(
        { name: 'PBKDF2', salt, iterations: 310000, hash: 'SHA-256' },
        baseKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      );

      const cipherBuf = await subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: header, tagLength: 128 },
        aesKey,
        frame,
      );
      const plainBuf = await subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: header, tagLength: 128 },
        aesKey,
        cipherBuf,
      );
      const decoded = new Uint8Array(plainBuf);
      const decodedMetaLen = new DataView(decoded.buffer).getUint32(0, false);
      const decodedMeta = JSON.parse(
        Buffer.from(decoded.slice(4, 4 + decodedMetaLen)).toString('utf8'),
      );
      const decodedText = Buffer.from(
        decoded.slice(4 + decodedMetaLen),
      ).toString('utf8');
      assert.equal(decodedMeta.name, 'secret.txt');
      assert.equal(decodedText, 'zero-knowledge-airbridge-payload');

      const wrongBase = await subtle.importKey(
        'raw',
        Buffer.from('wrong-passphrase'),
        'PBKDF2',
        false,
        ['deriveKey'],
      );
      const wrongKey = await subtle.deriveKey(
        { name: 'PBKDF2', salt, iterations: 310000, hash: 'SHA-256' },
        wrongBase,
        { name: 'AES-GCM', length: 256 },
        false,
        ['decrypt'],
      );
      await assert.rejects(() =>
        subtle.decrypt(
          { name: 'AES-GCM', iv, additionalData: header, tagLength: 128 },
          wrongKey,
          cipherBuf,
        ),
      );
    });
  });

  describe('API Rate Limiter Path Matching', () => {
    it('blocks query-string bypass attempts and counts non-allowlisted or mutating routes while skipping allowlisted transfers and host requests', async () => {
      const { createApiRateLimiter } = require('../security');
      const app = express();
      app.use('/api', createApiRateLimiter());
      app.all('/api/{*splat}', (_req, res) =>
        res.status(200).json({ ok: true }),
      );

      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;
      const peerHeaders = { 'x-airbridge-simulated-peer': '1' };

      try {
        // Baseline requests decrement RateLimit-Remaining
        const b1 = await fetch(`${base}/api/info`, { headers: peerHeaders });
        assert.equal(b1.status, 200);
        assert.equal(b1.headers.get('ratelimit-limit'), '50000');
        const rem1 = Number(b1.headers.get('ratelimit-remaining'));

        const b2 = await fetch(`${base}/api/info`, { headers: peerHeaders });
        assert.equal(b2.status, 200);
        const rem2 = Number(b2.headers.get('ratelimit-remaining'));
        assert.equal(rem2, rem1 - 1);

        // Query-string bypass attempts must still be counted and receive RateLimit-* headers
        for (const bypassPath of [
          '/api/info?/upload',
          '/api/info?/files',
          '/api/info?/download',
        ]) {
          const res = await fetch(`${base}${bypassPath}`, {
            headers: peerHeaders,
          });
          assert.equal(res.status, 200);
          assert.equal(
            res.headers.get('ratelimit-limit'),
            '50000',
            `Expected RateLimit-Limit on ${bypassPath}`,
          );
          assert.notEqual(
            res.headers.get('ratelimit-remaining'),
            null,
            `Expected RateLimit-Remaining on ${bypassPath}`,
          );
        }

        const b3 = await fetch(`${base}/api/info`, { headers: peerHeaders });
        assert.equal(b3.status, 200);
        assert.equal(Number(b3.headers.get('ratelimit-remaining')), rem2 - 4);
        let expectedRemaining = rem2 - 4;

        // Non-allowlisted routes, mutating file routes, and prefix tricks must remain rate-limited
        const countedRequests = [
          { method: 'POST', path: '/api/office/download-token' },
          { method: 'POST', path: '/api/files/delete' },
          { method: 'POST', path: '/api/files/bulk-delete' },
          { method: 'DELETE', path: '/api/files/sample.txt' },
          { method: 'POST', path: '/api/files/rename' },
          { method: 'GET', path: '/api/share/tok123/meta' },
          { method: 'GET', path: '/api/share/tok123/meta?/download' },
          { method: 'GET', path: '/api/share/tok123/download/extra' },
          { method: 'POST', path: '/api/upload-evil' },
          { method: 'GET', path: '/api/files-other/doc.txt' },
          { method: 'GET', path: '/api/download-zip-extra' },
        ];

        for (const { method, path: reqPath } of countedRequests) {
          const res = await fetch(`${base}${reqPath}`, {
            method,
            headers: peerHeaders,
          });
          assert.equal(res.status, 200);
          assert.equal(
            res.headers.get('ratelimit-limit'),
            '50000',
            `Expected RateLimit-Limit on ${method} ${reqPath}`,
          );
          expectedRemaining -= 1;
          assert.equal(
            Number(res.headers.get('ratelimit-remaining')),
            expectedRemaining,
            `Expected ${method} ${reqPath} to decrement RateLimit-Remaining`,
          );
        }

        // Raw HTTP dot-segment path traversal must not bypass rate limiting
        const traversalStatusAndHeaders = await new Promise(
          (resolve, reject) => {
            const req = http.request(
              {
                hostname: '127.0.0.1',
                port: server.address().port,
                method: 'GET',
                path: '/api/files/../info',
                headers: peerHeaders,
              },
              (res) => {
                res.resume();
                res.on('end', () =>
                  resolve({ status: res.statusCode, headers: res.headers }),
                );
              },
            );
            req.on('error', reject);
            req.end();
          },
        );
        assert.equal(traversalStatusAndHeaders.status, 200);
        expectedRemaining -= 1;
        assert.equal(
          Number(traversalStatusAndHeaders.headers['ratelimit-remaining']),
          expectedRemaining,
        );

        // Allowlisted high-volume transfer routes must skip the global API rate limiter
        const exemptRequests = [
          { method: 'POST', path: '/api/upload' },
          { method: 'POST', path: '/api/upload/' },
          { method: 'POST', path: '/api/upload-snap' },
          { method: 'POST', path: '/api/upload-parallel' },
          { method: 'GET', path: '/api/upload-parallel/file123/status' },
          { method: 'POST', path: '/api/upload-preflight' },
          { method: 'GET', path: '/api/upload-preflight/sess123/status' },
          { method: 'GET', path: '/api/files' },
          { method: 'HEAD', path: '/api/files/report.pdf' },
          { method: 'GET', path: '/api/files-ranged/video.mp4' },
          { method: 'GET', path: '/api/files-raw/photo.png' },
          { method: 'POST', path: '/api/download-batch-zip' },
          { method: 'GET', path: '/api/download-folder/project' },
          { method: 'GET', path: '/api/download-zip' },
          { method: 'GET', path: '/api/share/tok123/download' },
          { method: 'HEAD', path: '/api/share/tok123/download' },
          { method: 'POST', path: '/api/share/tok123/upload' },
        ];

        for (const { method, path: reqPath } of exemptRequests) {
          const res = await fetch(`${base}${reqPath}`, {
            method,
            headers: peerHeaders,
          });
          assert.equal(res.status, 200);
          assert.equal(
            res.headers.get('ratelimit-remaining'),
            null,
            `Expected ${method} ${reqPath} to skip global API rate limiter`,
          );
        }

        // Local host requests must remain exempt
        const hostRes = await fetch(`${base}/api/info`);
        assert.equal(hostRes.status, 200);
        assert.equal(hostRes.headers.get('ratelimit-remaining'), null);

        // Confirm none of the exempt or host requests decremented the peer quota
        const afterExempt = await fetch(`${base}/api/info`, {
          headers: peerHeaders,
        });
        assert.equal(afterExempt.status, 200);
        assert.equal(
          Number(afterExempt.headers.get('ratelimit-remaining')),
          expectedRemaining - 1,
        );
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  describe('iOS Shortcut tokens & POST /api/shortcut-share', () => {
    it('issues and verifies scoped shortcut tokens and invalidates them on authVersion rotation or device revocation', () => {
      const {
        issueShortcutToken,
        verifyShortcutToken,
        revokeDeviceSessions,
        issueDownloadToken,
      } = require('../security');

      const token = issueShortcutToken('192.168.1.55', 'ios-device-1', true);
      const verified = verifyShortcutToken(token, '192.168.1.55');
      assert.ok(verified);
      assert.equal(verified.sub, 'shortcut_share');
      assert.equal(verified.deviceId, 'ios-device-1');
      assert.equal(verified.approved, true);

      // Rejects IP mismatch
      assert.equal(verifyShortcutToken(token, '192.168.1.99'), null);

      // Rejects download tokens used as shortcut tokens
      const dlToken = issueDownloadToken('192.168.1.55', 'ios-device-1', true);
      assert.equal(verifyShortcutToken(dlToken, '192.168.1.55'), null);

      // Rejects expired tokens
      const expiredToken = issueShortcutToken(
        '192.168.1.55',
        'ios-device-1',
        true,
        -1000,
      );
      assert.equal(verifyShortcutToken(expiredToken, '192.168.1.55'), null);

      // Revoking the specific device immediately invalidates its shortcut token
      revokeDeviceSessions('ios-device-1');
      assert.equal(verifyShortcutToken(token, '192.168.1.55'), null);

      // Issuing a new token after device revocation succeeds, then authVersion rotation revokes it
      const freshToken = issueShortcutToken(
        '192.168.1.55',
        'ios-device-1',
        true,
      );
      assert.ok(verifyShortcutToken(freshToken, '192.168.1.55'));
      rotateSessions();
      assert.equal(verifyShortcutToken(freshToken, '192.168.1.55'), null);
    });

    it('restricts isShortcutTokenAllowedRoute strictly to POST /api/shortcut-share', () => {
      const { isShortcutTokenAllowedRoute } = require('../security');
      assert.equal(
        isShortcutTokenAllowedRoute({
          method: 'POST',
          baseUrl: '/api',
          path: '/shortcut-share',
        }),
        true,
      );

      const disallowed = [
        { method: 'GET', baseUrl: '/api', path: '/shortcut-share' },
        { method: 'DELETE', baseUrl: '/api', path: '/shortcut-share' },
        { method: 'POST', baseUrl: '/api', path: '/upload' },
        { method: 'POST', baseUrl: '/api', path: '/shortcut-share/extra' },
        { method: 'POST', baseUrl: '/api', path: '/shortcut-share/../upload' },
        { method: 'POST', baseUrl: '/api/office', path: '/shortcut-token' },
        { method: 'POST', baseUrl: '', path: '' },
      ];
      for (const reqCase of disallowed) {
        assert.equal(
          isShortcutTokenAllowedRoute(reqCase),
          false,
          `Expected rejected: ${reqCase.method} ${reqCase.baseUrl}${reqCase.path}`,
        );
      }
    });

    it('accepts shortcut tokens in isAuthorizedRequest only on POST /api/shortcut-share and enforces approval', () => {
      const {
        issueShortcutToken,
        isShortcutTokenAllowedRoute,
      } = require('../security');

      const state = {
        officeSecurity: { enabled: true, pin: '4321', requireApproval: true },
        approvedDevices: ['iphone-approved'],
        pendingApprovalRequests: [],
      };
      const approvedToken = issueShortcutToken(
        '192.168.1.80',
        'iphone-approved',
        true,
      );
      const unapprovedToken = issueShortcutToken(
        '192.168.1.80',
        'iphone-pending',
        false,
      );

      const makeReq = (method, reqPath, token) => ({
        method,
        baseUrl: '/api',
        path: reqPath,
        socket: { remoteAddress: '192.168.1.80' },
        headers: { 'x-airbridge-shortcut-token': token },
        query: {},
        body: {},
      });

      assert.equal(
        isAuthorizedRequest(
          makeReq('POST', '/shortcut-share', approvedToken),
          state,
          { allowShortcutToken: isShortcutTokenAllowedRoute },
        ),
        true,
      );

      // Rejected on other routes even with valid shortcut token
      assert.equal(
        isAuthorizedRequest(makeReq('POST', '/upload', approvedToken), state, {
          allowShortcutToken: isShortcutTokenAllowedRoute,
        }),
        false,
      );

      // Rejected when device is not approved
      assert.equal(
        isAuthorizedRequest(
          makeReq('POST', '/shortcut-share', unapprovedToken),
          state,
          { allowShortcutToken: isShortcutTokenAllowedRoute },
        ),
        false,
      );

      // Rejected if host removes device from approvedDevices
      state.approvedDevices = [];
      assert.equal(
        isAuthorizedRequest(
          makeReq('POST', '/shortcut-share', approvedToken),
          state,
          { allowShortcutToken: isShortcutTokenAllowedRoute },
        ),
        false,
      );
    });

    it('protects POST /api/office/shortcut-token and POST /api/shortcut-token with Office PIN and handles POST /api/shortcut-share payloads', async () => {
      const multer = require('multer');
      const { createFilesRouter } = require('../routes/files');
      const { createShortcutTokenHandler } = require('../routes/office');
      const {
        createApiRateLimiter,
        createRequireOfficeAuth,
        isShortcutTokenAllowedRoute,
      } = require('../security');

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-shortcut-'));
      const uploadsDir = path.join(tmpDir, 'uploads');
      const chunksDir = path.join(tmpDir, 'chunks');
      fs.mkdirSync(uploadsDir, { recursive: true });
      fs.mkdirSync(chunksDir, { recursive: true });

      const state = {
        officeSecurity: { enabled: true, pin: '2468', requireApproval: false },
        roomSettings: { allowUploads: true, allowClipboard: true },
        approvedDevices: [],
        pendingApprovalRequests: [],
        targetedFiles: {},
      };
      const mockStateStore = {
        getState: () => state,
        save: async () => {},
        caseInsensitive: false,
      };
      const broadcasted = [];
      const upload = multer({
        storage: multer.diskStorage({
          destination: (_req, _file, cb) => cb(null, uploadsDir),
          filename: (_req, file, cb) => cb(null, file.originalname),
        }),
      });

      const app = express();
      app.use(express.json());
      app.use('/api', createApiRateLimiter());
      app.use(
        '/api/office',
        createOfficeRouter({ stateStore: mockStateStore, broadcast: () => {} }),
      );
      app.post(
        '/api/shortcut-token',
        createShortcutTokenHandler(mockStateStore),
      );
      app.use(
        '/api',
        createRequireOfficeAuth(() => state, {
          allowShortcutToken: isShortcutTokenAllowedRoute,
        }),
        createFilesRouter({
          getUploadsDir: () => uploadsDir,
          storageManager: { getUploadsDir: () => uploadsDir },
          CHUNKS_TEMP_DIR: chunksDir,
          upload,
          stateStore: mockStateStore,
          invalidateCache: () => {},
          broadcastFilesUploaded: (files, sender) => {
            broadcasted.push({ files, sender });
          },
          broadcast: () => {},
        }),
      );

      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const base = `http://127.0.0.1:${server.address().port}`;

        // 1. Unauthenticated minting fails with 401
        const unauthMint = await fetch(`${base}/api/shortcut-token`, {
          method: 'POST',
          headers: { 'x-airbridge-simulated-peer': '1' },
        });
        assert.equal(unauthMint.status, 401);

        // 2. Authenticated minting succeeds and does not expose Room PIN
        const authedMint = await fetch(`${base}/api/office/shortcut-token`, {
          method: 'POST',
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-pin': '2468',
          },
        });
        assert.equal(authedMint.status, 200);
        const mintBody = await authedMint.json();
        assert.equal(mintBody.success, true);
        assert.ok(mintBody.token);
        assert.equal(String(mintBody.token).includes('2468'), false);

        // 3. Shortcut share rejects unauthenticated peer
        const unauthShare = await fetch(`${base}/api/shortcut-share`, {
          method: 'POST',
          headers: {
            'x-airbridge-simulated-peer': '1',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ text: 'hello' }),
        });
        assert.equal(unauthShare.status, 401);

        // 4. Shortcut share accepts text + URL payload and returns deepLink
        const textShare = await fetch(`${base}/api/shortcut-share`, {
          method: 'POST',
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-shortcut-token': mintBody.token,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            title: 'Docs',
            text: 'Check this out',
            url: 'https://example.com/guide',
          }),
        });
        assert.equal(textShare.status, 200);
        const textBody = await textShare.json();
        assert.equal(textBody.success, true);
        assert.equal(textBody.kind, 'text');
        assert.ok(textBody.deepLink.startsWith('/?'));
        const textParams = new URLSearchParams(textBody.deepLink.slice(2));
        assert.equal(textParams.get('share_target'), 'text');
        assert.equal(textParams.get('share_title'), 'Docs');
        assert.equal(textParams.get('share_text'), 'Check this out');
        assert.equal(textParams.get('share_url'), 'https://example.com/guide');

        // 5. Shortcut share accepts multipart file upload and returns deepLink
        const form = new FormData();
        form.append(
          'files',
          new Blob(['hello from ios shortcut'], { type: 'text/plain' }),
          'ios-note.txt',
        );
        const fileShare = await fetch(`${base}/api/shortcut-share`, {
          method: 'POST',
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-shortcut-token': mintBody.token,
          },
          body: form,
        });
        assert.equal(fileShare.status, 200);
        const fileBody = await fileShare.json();
        assert.equal(fileBody.success, true);
        assert.equal(fileBody.kind, 'files');
        assert.equal(fileBody.uploadedCount, 1);
        assert.equal(fileBody.files[0].originalName, 'ios-note.txt');
        assert.equal(
          fileBody.deepLink,
          '/?share_target=files&shortcut_uploaded=1',
        );
        assert.equal(broadcasted.length, 1);
        assert.equal(
          fs.readFileSync(path.join(uploadsDir, 'ios-note.txt'), 'utf8'),
          'hello from ios shortcut',
        );

        // 6. Empty payload returns 400
        const emptyShare = await fetch(`${base}/api/shortcut-share`, {
          method: 'POST',
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-shortcut-token': mintBody.token,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        });
        assert.equal(emptyShare.status, 400);

        // 7. Disabling peer uploads enforces 403 via checkUploadAllowedMiddleware
        state.roomSettings.allowUploads = false;
        const blockedShare = await fetch(`${base}/api/shortcut-share`, {
          method: 'POST',
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-shortcut-token': mintBody.token,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ text: 'blocked' }),
        });
        assert.equal(blockedShare.status, 403);
      } finally {
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('handles collision-skip files in POST /api/shortcut-share, cleans skipped temp files, and preserves default sender fallback', async () => {
      const multer = require('multer');
      const { createFilesRouter } = require('../routes/files');

      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'ab-shortcut-skip-'),
      );
      const uploadsDir = path.join(tmpDir, 'uploads');
      const chunksDir = path.join(tmpDir, 'chunks');
      fs.mkdirSync(uploadsDir, { recursive: true });
      fs.mkdirSync(chunksDir, { recursive: true });

      const existingPath = path.join(uploadsDir, 'existing.txt');
      fs.writeFileSync(existingPath, 'keep-existing-content');

      const uploadCollisionMeta = new WeakMap();
      const broadcasted = [];
      let skipCounter = 0;

      const upload = multer({
        storage: multer.diskStorage({
          destination: (req, file, cb) => {
            if (file.originalname === 'existing.txt') {
              return cb(null, chunksDir);
            }
            return cb(null, uploadsDir);
          },
          filename: (req, file, cb) => {
            let metaMap = uploadCollisionMeta.get(req);
            if (!metaMap) {
              metaMap = new Map();
              uploadCollisionMeta.set(req, metaMap);
            }
            if (file.originalname === 'existing.txt') {
              const tempName = `skip-tmp-${++skipCounter}.tmp`;
              metaMap.set(tempName, {
                skipped: true,
                existingRelPath: 'existing.txt',
                existingFileName: 'existing.txt',
              });
              return cb(null, tempName);
            }
            const resolvedDest = path.resolve(uploadsDir, file.originalname);
            metaMap.set(resolvedDest, {
              uploadsRoot: uploadsDir,
              policy: 'skip',
            });
            return cb(null, file.originalname);
          },
        }),
      });

      const app = express();
      app.use(express.json());
      app.use(
        '/api',
        createFilesRouter({
          UPLOADS_DIR: uploadsDir,
          getUploadsDir: () => uploadsDir,
          storageManager: { getUploadsDir: () => uploadsDir },
          uploadCollisionMeta,
          CHUNKS_TEMP_DIR: chunksDir,
          upload,
          stateStore: {
            getState: () => ({
              roomSettings: { allowUploads: true },
              targetedFiles: {},
            }),
            save: async () => {},
            caseInsensitive: false,
          },
          invalidateCache: () => {},
          broadcastFilesUploaded: (files, sender) => {
            broadcasted.push({ files, sender });
          },
          broadcast: () => {},
        }),
      );

      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const base = `http://127.0.0.1:${server.address().port}`;

        // Mixed batch: one colliding file (skipped) and one new file (uploaded), with whitespace-only sender
        const mixedForm = new FormData();
        mixedForm.append('sender', '   ');
        mixedForm.append(
          'files',
          new Blob(['duplicate payload'], { type: 'text/plain' }),
          'existing.txt',
        );
        mixedForm.append(
          'files',
          new Blob(['fresh payload'], { type: 'text/plain' }),
          'fresh.txt',
        );
        const mixedRes = await fetch(`${base}/api/shortcut-share`, {
          method: 'POST',
          body: mixedForm,
        });
        assert.equal(mixedRes.status, 200);
        const mixedBody = await mixedRes.json();
        assert.equal(mixedBody.success, true);
        assert.equal(mixedBody.kind, 'files');
        assert.equal(mixedBody.uploadedCount, 1);
        assert.equal(mixedBody.files.length, 1);
        assert.equal(mixedBody.files[0].originalName, 'fresh.txt');
        assert.equal(mixedBody.files[0].collisionAction, 'skip');
        assert.deepEqual(mixedBody.skippedFiles, [
          {
            name: 'existing.txt',
            originalName: 'existing.txt',
            relativePath: 'existing.txt',
            skipped: true,
            collisionAction: 'skip',
          },
        ]);
        assert.equal(
          mixedBody.deepLink,
          '/?share_target=files&shortcut_uploaded=1',
        );
        assert.equal(
          fs.readFileSync(existingPath, 'utf8'),
          'keep-existing-content',
        );
        assert.equal(
          fs.readFileSync(path.join(uploadsDir, 'fresh.txt'), 'utf8'),
          'fresh payload',
        );
        assert.deepEqual(fs.readdirSync(chunksDir), []);
        assert.equal(broadcasted.length, 1);
        assert.equal(broadcasted[0].sender, 'iOS Shortcut');
        assert.deepEqual(
          broadcasted[0].files.map((f) => f.originalName),
          ['fresh.txt'],
        );

        // Skipped-only batch: no broadcast and uploadedCount === 0
        broadcasted.length = 0;
        const skipOnlyForm = new FormData();
        skipOnlyForm.append(
          'files',
          new Blob(['duplicate again'], { type: 'text/plain' }),
          'existing.txt',
        );
        const skipOnlyRes = await fetch(`${base}/api/shortcut-share`, {
          method: 'POST',
          body: skipOnlyForm,
        });
        assert.equal(skipOnlyRes.status, 200);
        const skipOnlyBody = await skipOnlyRes.json();
        assert.equal(skipOnlyBody.success, true);
        assert.equal(skipOnlyBody.kind, 'files');
        assert.equal(skipOnlyBody.uploadedCount, 0);
        assert.deepEqual(skipOnlyBody.files, []);
        assert.equal(skipOnlyBody.skippedFiles.length, 1);
        assert.equal(
          skipOnlyBody.deepLink,
          '/?share_target=files&shortcut_uploaded=0',
        );
        assert.deepEqual(fs.readdirSync(chunksDir), []);
        assert.equal(broadcasted.length, 0);
      } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
