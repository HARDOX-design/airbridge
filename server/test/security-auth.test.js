const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const {
  isHostRequest,
  AIRBRIDGE_EXTENSION_ORIGIN,
  isAllowedBrowserOrigin,
  recordFailedPinAttempt,
  resetPinAttempts,
  getPinLockoutInfo,
  generateRoomPin,
  issueSession,
  verifySessionToken,
  BOOT_HOST_SECRET,
  isAuthorizedRequest,
  rotateSessions,
} = require('../middleware/auth');
const { createOfficeRouter } = require('../routes/office');

describe('Security & Auth Unit Tests', () => {
  describe('isHostRequest', () => {
    it('accepts genuine loopback IPv4 and IPv6 addresses', () => {
      assert.equal(isHostRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: {} }), true);
      assert.equal(isHostRequest({ socket: { remoteAddress: '::1' }, headers: {} }), true);
      assert.equal(isHostRequest({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: {} }), true);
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
      return isAllowedBrowserOrigin({ headers: { origin }, socket: { remoteAddress } }, ports);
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
      assert.equal(allowed('http://localhost:8080', '127.0.0.1', { httpPort: 8080, httpsPort: null }), true);
      assert.equal(allowed('http://localhost:5050', '127.0.0.1', { httpPort: 8080, httpsPort: null }), false);
      assert.equal(allowed('https://127.0.0.1:5443', '127.0.0.1', { httpPort: 8080, httpsPort: null }), false);
      assert.equal(allowed('http://localhost', '127.0.0.1', { httpPort: 80, httpsPort: 443 }), true);
      assert.equal(allowed('https://127.0.0.1', '127.0.0.1', { httpPort: 80, httpsPort: 443 }), true);
    });

    it('rejects malicious third-party external origins', () => {
      assert.equal(allowed('https://evil.example.com'), false);
    });

    it('allows the packaged extension on loopback only', () => {
      assert.equal(allowed(AIRBRIDGE_EXTENSION_ORIGIN, '::ffff:127.0.0.1'), true);
      assert.equal(allowed(AIRBRIDGE_EXTENSION_ORIGIN, '::1'), true);
      assert.equal(allowed(AIRBRIDGE_EXTENSION_ORIGIN, '192.168.1.23'), false);
      assert.equal(allowed('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), false);
    });
  });

  describe('PIN Limiter & Lockout', () => {
    it('locks out direct PIN attempts on protected routes', () => {
      const ip = '10.0.0.43';
      const state = { officeSecurity: { enabled: true, pin: '1234', requireApproval: false } };
      const req = { socket: { remoteAddress: ip }, headers: { 'x-airbridge-pin': '0000' }, query: {} };
      resetPinAttempts(ip);
      for (let i = 0; i < 5; i++) assert.equal(isAuthorizedRequest(req, state), false);
      req.headers['x-airbridge-pin'] = '1234';
      assert.equal(isAuthorizedRequest(req, state), false);
      assert.equal(getPinLockoutInfo(ip).locked, true);
      resetPinAttempts(ip);
    });

    it('invalidates sessions when security settings change', () => {
      const token = issueSession('10.0.0.44', 'device');
      const req = { socket: { remoteAddress: '10.0.0.44' }, headers: { authorization: `Bearer ${token}` }, query: {} };
      const state = { officeSecurity: { enabled: true, pin: '1234', requireApproval: false } };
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
    it('generateRoomPin returns 4-digit strings in 1000-9999 independently of Math.random()', () => {
      const originalRandom = Math.random;
      Math.random = () => 0.1372; // Would deterministically produce '2234' with Math.random
      try {
        const pins = [];
        for (let i = 0; i < 50; i++) {
          const pin = generateRoomPin();
          assert.equal(typeof pin, 'string');
          assert.match(pin, /^[1-9]\d{3}$/);
          const numericPin = Number(pin);
          assert.ok(numericPin >= 1000 && numericPin <= 9999);
          pins.push(pin);
        }
        assert.ok(pins.some((p) => p !== '2234'), 'generateRoomPin should not depend on Math.random()');
        assert.ok(new Set(pins).size > 1, 'generateRoomPin should produce varying PINs');
      } finally {
        Math.random = originalRandom;
      }
    });

    it('POST /api/office/configure regenerates 4-digit PINs independently of Math.random()', async () => {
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
      app.use('/api/office', createOfficeRouter({
        stateStore: mockStateStore,
        broadcast: () => {},
      }));

      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();

      const originalRandom = Math.random;
      Math.random = () => 0.1372;
      try {
        const pins = [];
        for (let i = 0; i < 10; i++) {
          const res = await fetch(`http://127.0.0.1:${port}/api/office/configure`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-airbridge-host-token': BOOT_HOST_SECRET,
            },
            body: JSON.stringify({ regenerate: true }),
          });
          assert.equal(res.status, 200);
          const data = await res.json();
          const pin = data.officeSecurity.pin;
          assert.equal(typeof pin, 'string');
          assert.match(pin, /^[1-9]\d{3}$/);
          const numericPin = Number(pin);
          assert.ok(numericPin >= 1000 && numericPin <= 9999);
          pins.push(pin);
        }

        assert.ok(pins.some((p) => p !== '2234'), 'Regenerated PINs should not depend on Math.random()');
        assert.ok(new Set(pins).size > 1, 'Regenerated PINs should vary across calls');
      } finally {
        Math.random = originalRandom;
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });
});
