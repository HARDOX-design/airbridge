const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const {
  BOOT_HOST_SECRET,
  resolveWsRequestAuth,
  issueSession,
  issueDeviceToken,
  registerActiveDeviceIp,
  unregisterActiveDeviceIp,
  getPinLockoutInfo,
  resetPinAttempts,
  recordFailedPinAttempt,
} = require('../middleware/auth');

function makeReq({
  url = '/ws',
  headers = {},
  remoteAddress = '192.0.2.50',
} = {}) {
  return {
    url,
    headers,
    socket: { remoteAddress },
  };
}

const activeRegistrations = [];

afterEach(() => {
  while (activeRegistrations.length > 0) {
    const { deviceId, ip } = activeRegistrations.pop();
    unregisterActiveDeviceIp(deviceId, ip);
  }
  resetPinAttempts('192.0.2.50');
  resetPinAttempts('192.0.2.51');
});

describe('resolveWsRequestAuth', () => {
  it('parses query params and falls back gracefully on malformed URLs', () => {
    const req = makeReq({
      url: '/ws?id=%20dev_abc%20&name=Laptop&pin=4321&simulatePeer=1',
      remoteAddress: '::ffff:192.0.2.50',
    });
    const res = resolveWsRequestAuth(req, {
      officeSecurity: { enabled: false, pin: '4321' },
    });

    assert.equal(res.remoteIp, '192.0.2.50');
    assert.equal(res.cleanQueryId, 'dev_abc');
    assert.equal(res.queryName, 'Laptop');
    assert.equal(res.queryPin, null);
    assert.equal(res.isSimulatedPeer, true);
    assert.equal(res.isHost, false);
    assert.equal(res.wsSession, null);
    assert.equal(res.hasCookieAuth, false);
    assert.equal(res.hasValidQueryPin, false);
    assert.equal(res.isDeviceBoundToOtherIp, false);
    assert.equal(res.verifiedDeviceId, null);

    const badUrlRes = resolveWsRequestAuth(
      makeReq({ url: 'http://[::1', remoteAddress: '' }),
      { officeSecurity: { enabled: false } },
    );
    assert.equal(badUrlRes.remoteIp, 'local');
    assert.equal(badUrlRes.cleanQueryId, null);
    assert.equal(badUrlRes.queryName, null);
    assert.equal(badUrlRes.queryPin, null);
  });

  it('recognizes host via hostToken or loopback IP unless simulatePeer is active', () => {
    const state = { officeSecurity: { enabled: true, pin: '9876' } };

    const tokenHost = resolveWsRequestAuth(
      makeReq({
        url: '/ws?id=host_1',
        remoteAddress: '192.0.2.50',
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      }),
      state,
    );
    assert.equal(tokenHost.isHost, true);
    assert.equal(tokenHost.isSimulatedPeer, false);

    const queryTokenHost = resolveWsRequestAuth(
      makeReq({
        url: `/ws?hostToken=${encodeURIComponent(BOOT_HOST_SECRET)}&id=host_query`,
        remoteAddress: '192.0.2.50',
      }),
      state,
    );
    assert.equal(queryTokenHost.isHost, false);

    const loopbackHost = resolveWsRequestAuth(
      makeReq({ url: '/ws?id=host_2', remoteAddress: '127.0.0.1' }),
      state,
    );
    assert.equal(loopbackHost.isHost, true);

    const simulatedByHeader = resolveWsRequestAuth(
      makeReq({
        url: `/ws?hostToken=${encodeURIComponent(BOOT_HOST_SECRET)}`,
        headers: { 'x-airbridge-simulated-peer': '1' },
        remoteAddress: '127.0.0.1',
      }),
      state,
    );
    assert.equal(simulatedByHeader.isSimulatedPeer, true);
    assert.equal(simulatedByHeader.isHost, false);

    const simulatedByQuery = resolveWsRequestAuth(
      makeReq({
        url: `/ws?hostToken=${encodeURIComponent(BOOT_HOST_SECRET)}&simulatePeer=1`,
        remoteAddress: '127.0.0.1',
      }),
      state,
    );
    assert.equal(simulatedByQuery.isSimulatedPeer, true);
    assert.equal(simulatedByQuery.isHost, false);
  });

  it('verifies airbridge_session cookie and resolves verifiedDeviceId', () => {
    const state = { officeSecurity: { enabled: true, pin: '5555' } };
    const sessionToken = issueSession('192.0.2.50', 'dev_cookie_user');
    const res = resolveWsRequestAuth(
      makeReq({
        url: '/ws?id=spoofed_id&pin=0000',
        headers: {
          cookie: `airbridge_session=${encodeURIComponent(sessionToken)}`,
        },
        remoteAddress: '192.0.2.50',
      }),
      state,
    );

    assert.equal(res.hasCookieAuth, true);
    assert.equal(res.wsSession?.deviceId, 'dev_cookie_user');
    assert.equal(res.verifiedDeviceId, 'dev_cookie_user');
    assert.equal(res.hasValidQueryPin, false);
  });

  it('evaluates header PIN purely without mutating PIN lockout counters', () => {
    const state = { officeSecurity: { enabled: true, pin: '2468' } };
    const ip = '192.0.2.50';

    // Seed 2 failed attempts before calling resolveWsRequestAuth
    recordFailedPinAttempt(ip);
    recordFailedPinAttempt(ip);
    const before = getPinLockoutInfo(ip);
    assert.equal(before.remainingAttempts, 3);

    const queryRes = resolveWsRequestAuth(
      makeReq({ url: '/ws?pin=2468', remoteAddress: ip }),
      state,
    );
    assert.equal(queryRes.hasValidQueryPin, false);

    // Wrong PIN must not increment failedAttempts
    const wrongRes = resolveWsRequestAuth(
      makeReq({
        url: '/ws',
        remoteAddress: ip,
        headers: { 'x-airbridge-pin': '0000' },
      }),
      state,
    );
    assert.equal(wrongRes.hasValidQueryPin, false);
    assert.equal(getPinLockoutInfo(ip).remainingAttempts, 3);

    // Valid PIN must not reset failedAttempts
    const validRes = resolveWsRequestAuth(
      makeReq({
        url: '/ws',
        remoteAddress: ip,
        headers: { 'x-airbridge-pin': '2468' },
      }),
      state,
    );
    assert.equal(validRes.hasValidQueryPin, true);
    assert.equal(getPinLockoutInfo(ip).remainingAttempts, 3);
  });

  it('flags cross-IP device ID conflicts for unverified peers but bypasses host and verified device tokens', () => {
    const state = { officeSecurity: { enabled: false } };
    const boundId = 'dev_bound_peer_ws_auth_test';
    registerActiveDeviceIp(boundId, '192.0.2.50');
    activeRegistrations.push({ deviceId: boundId, ip: '192.0.2.50' });

    const conflictingPeer = resolveWsRequestAuth(
      makeReq({ url: `/ws?id=${boundId}`, remoteAddress: '192.0.2.51' }),
      state,
    );
    assert.equal(conflictingPeer.isDeviceBoundToOtherIp, true);

    const sameIpPeer = resolveWsRequestAuth(
      makeReq({ url: `/ws?id=${boundId}`, remoteAddress: '192.0.2.50' }),
      state,
    );
    assert.equal(sameIpPeer.isDeviceBoundToOtherIp, false);

    const verifiedPeer = resolveWsRequestAuth(
      makeReq({
        url: `/ws?id=${boundId}`,
        headers: { 'x-airbridge-device-token': issueDeviceToken(boundId) },
        remoteAddress: '192.0.2.51',
      }),
      state,
    );
    assert.equal(verifiedPeer.verifiedDeviceId, boundId);
    assert.equal(verifiedPeer.isDeviceBoundToOtherIp, false);

    const hostPeer = resolveWsRequestAuth(
      makeReq({
        url: `/ws?id=${boundId}`,
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
        remoteAddress: '192.0.2.51',
      }),
      state,
    );
    assert.equal(hostPeer.isHost, true);
    assert.equal(hostPeer.isDeviceBoundToOtherIp, false);
  });
});
