import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildTlsCertInstallTarget,
  detectTlsTrustPlatform,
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
});
