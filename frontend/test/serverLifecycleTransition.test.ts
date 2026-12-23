import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  WS_CLOSE_SERVER_RESTARTING,
  WS_CLOSE_SERVER_STOPPING,
  probeTargetOriginReachable,
  resolveRestartTarget,
} from '../src/utils/serverLifecycleTransition.ts';

describe('serverLifecycleTransition', () => {
  it('exports explicit lifecycle WebSocket close codes 4005 and 4006', () => {
    assert.equal(WS_CLOSE_SERVER_RESTARTING, 4005);
    assert.equal(WS_CLOSE_SERVER_STOPPING, 4006);
  });

  it('resolves HTTP target origin and preserves pathname, search, and hash', () => {
    const target = resolveRestartTarget(
      {
        protocol: 'http:',
        hostname: '192.168.1.42',
        origin: 'http://192.168.1.42:5050',
        pathname: '/room',
        search: '?tab=chat',
        hash: '#bottom',
      },
      { httpPort: 5055, httpsEnabled: true, httpsPort: 5444 }
    );

    assert.equal(target.isHttpsTarget, false);
    assert.equal(target.isSameOrigin, false);
    assert.equal(target.targetOrigin, 'http://192.168.1.42:5055');
    assert.equal(target.targetUrl, 'http://192.168.1.42:5055/room?tab=chat#bottom');
    assert.equal(target.fallbackHttpUrl, 'http://192.168.1.42:5055/room?tab=chat#bottom');
  });

  it('resolves HTTPS target origin when peer is on HTTPS and target HTTPS is enabled', () => {
    const target = resolveRestartTarget(
      {
        protocol: 'https:',
        hostname: '192.168.1.42',
        origin: 'https://192.168.1.42:5443',
        pathname: '/',
        search: '',
        hash: '',
      },
      { httpPort: 5055, httpsEnabled: true, httpsPort: 5444 }
    );

    assert.equal(target.isHttpsTarget, true);
    assert.equal(target.isSameOrigin, false);
    assert.equal(target.targetOrigin, 'https://192.168.1.42:5444');
    assert.equal(target.targetUrl, 'https://192.168.1.42:5444/');
    assert.equal(target.fallbackHttpOrigin, 'http://192.168.1.42:5055');
    assert.equal(target.fallbackHttpUrl, 'http://192.168.1.42:5055/');
  });

  it('falls back to HTTP target when peer is on HTTPS and host disables HTTPS', () => {
    const target = resolveRestartTarget(
      {
        protocol: 'https:',
        hostname: 'localhost',
        origin: 'https://localhost:5443',
        pathname: '/',
        search: '',
        hash: '',
      },
      { httpPort: 5055, httpsEnabled: false, httpsPort: null }
    );

    assert.equal(target.isHttpsTarget, false);
    assert.equal(target.targetOrigin, 'http://localhost:5055');
    assert.equal(target.targetUrl, 'http://localhost:5055/');
  });

  it('detects same-origin restarts and brackets bare IPv6 hostnames', () => {
    const same = resolveRestartTarget(
      {
        protocol: 'http:',
        hostname: 'localhost',
        origin: 'http://localhost:5050',
        pathname: '/',
        search: '',
        hash: '',
      },
      { httpPort: 5050, httpsEnabled: true, httpsPort: 5443 }
    );
    assert.equal(same.isSameOrigin, true);

    const ipv6 = resolveRestartTarget(
      {
        protocol: 'http:',
        hostname: '::1',
        origin: 'http://[::1]:5050',
        pathname: '/',
        search: '',
        hash: '',
      },
      { httpPort: 5051, httpsEnabled: false, httpsPort: null }
    );
    assert.equal(ipv6.targetOrigin, 'http://[::1]:5051');
  });

  it('probes target origin reachability without blind redirect on failure', async () => {
    let attempts = 0;
    const ok = await probeTargetOriginReachable('http://127.0.0.1:5055', {
      timeoutMs: 500,
      intervalMs: 20,
      fetchImpl: (async () => {
        attempts += 1;
        if (attempts < 2) {
          throw new Error('ECONNREFUSED');
        }
        return new Response('', { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(ok, true);
    assert.equal(attempts, 2);

    const unreachable = await probeTargetOriginReachable('https://127.0.0.1:5444', {
      timeoutMs: 120,
      intervalMs: 30,
      fetchImpl: (async () => {
        throw new TypeError('Failed to fetch');
      }) as typeof fetch,
    });
    assert.equal(unreachable, false);
  });
});
