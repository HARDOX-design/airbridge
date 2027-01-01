import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  HTTPS_PROBE_MAX_TIMEOUT_MS,
  buildPhoneTlsCertInstallUrls,
  buildTlsCertInstallTarget,
  detectTlsTrustPlatform,
  probeHttpsReachability,
} from '../src/utils/tlsTrust.ts';

describe('tlsTrust platform detection and install routing', () => {
  it('detects iOS, iPadOS desktop-mode, Android, and desktop user agents', () => {
    assert.equal(
      detectTlsTrustPlatform(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
        5,
      ),
      'ios',
    );
    assert.equal(
      detectTlsTrustPlatform(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
        5,
      ),
      'ios',
    );
    assert.equal(
      detectTlsTrustPlatform(
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36',
        5,
      ),
      'android',
    );
    assert.equal(
      detectTlsTrustPlatform(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
        0,
      ),
      'desktop',
    );
    assert.equal(
      detectTlsTrustPlatform(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
        0,
      ),
      'desktop',
    );
  });

  it('routes iOS to .mobileconfig profile and Android/desktop to inline Root CA cert', () => {
    const iosTarget = buildTlsCertInstallTarget('ios', '/api/office/tls-cert');
    assert.equal(iosTarget.isIosProfile, true);
    assert.equal(iosTarget.href, '/api/office/tls-cert?format=mobileconfig');
    assert.equal(iosTarget.caCertHref, '/api/office/tls-cert');

    const androidTarget = buildTlsCertInstallTarget('android', '/api/office/tls-cert');
    assert.equal(androidTarget.isIosProfile, false);
    assert.equal(androidTarget.href, '/api/office/tls-cert');
    assert.equal(androidTarget.profileHref, '/api/office/tls-cert?format=mobileconfig');

    const desktopTarget = buildTlsCertInstallTarget(
      'desktop',
      'https://192.168.1.42:5443/api/office/tls-cert',
      'https://192.168.1.42:5443/api/office/tls-cert?format=mobileconfig',
    );
    assert.equal(desktopTarget.isIosProfile, false);
    assert.equal(desktopTarget.href, 'https://192.168.1.42:5443/api/office/tls-cert');
    assert.equal(
      desktopTarget.profileHref,
      'https://192.168.1.42:5443/api/office/tls-cert?format=mobileconfig',
    );
  });

  it('builds LAN-reachable phone cert install URLs from a pairing base URL', () => {
    const urls = buildPhoneTlsCertInstallUrls('http://192.168.1.42:5050/');
    assert.deepEqual(urls, {
      caCertUrl: 'http://192.168.1.42:5050/api/office/tls-cert',
      profileUrl: 'http://192.168.1.42:5050/api/office/tls-cert?format=mobileconfig',
    });

    assert.equal(buildPhoneTlsCertInstallUrls(''), null);
    assert.equal(buildPhoneTlsCertInstallUrls('not-a-url'), null);
    assert.equal(buildPhoneTlsCertInstallUrls('ftp://192.168.1.42:21'), null);
  });

  it('probes HTTPS reachability with no-cors and handles reachable, untrusted, timeout, invalid URL, and abort states', async () => {
    assert.ok(HTTPS_PROBE_MAX_TIMEOUT_MS <= 3000, 'HTTPS probe timeout cap must be 3s or less');

    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const reachable = await probeHttpsReachability('https://192.168.1.42:5443/?tab=files', {
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = String(input);
        capturedInit = init;
        return new Response(null, { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(reachable.status, 'reachable');
    assert.equal(reachable.targetOrigin, 'https://192.168.1.42:5443');
    assert.equal(capturedUrl, 'https://192.168.1.42:5443/api/info');
    assert.equal(capturedInit?.mode, 'no-cors');
    assert.equal(capturedInit?.cache, 'no-store');

    const untrusted = await probeHttpsReachability('https://192.168.1.42:5443/', {
      fetchImpl: (async () => {
        throw new TypeError('Failed to fetch');
      }) as typeof fetch,
    });
    assert.equal(untrusted.status, 'untrusted_or_unreachable');
    assert.equal(untrusted.errorMessage, 'Failed to fetch');

    const timedOut = await probeHttpsReachability('https://192.168.1.42:5443/', {
      timeoutMs: 250,
      fetchImpl: ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        })) as typeof fetch,
    });
    assert.equal(timedOut.status, 'timeout');

    const nonHttps = await probeHttpsReachability('http://192.168.1.42:5050/');
    assert.equal(nonHttps.status, 'untrusted_or_unreachable');

    const invalidUrl = await probeHttpsReachability(':::not-a-url:::');
    assert.equal(invalidUrl.status, 'untrusted_or_unreachable');

    const abortController = new AbortController();
    abortController.abort();
    const aborted = await probeHttpsReachability('https://192.168.1.42:5443/', {
      signal: abortController.signal,
    });
    assert.equal(aborted.aborted, true);
  });
});
