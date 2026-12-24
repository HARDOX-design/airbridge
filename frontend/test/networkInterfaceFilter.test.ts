import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadLocaleCatalog, translate } from '../src/i18n/locale.ts';
import type { TranslationKey, TranslationParams } from '../src/i18n/types.ts';
import {
  BYTES_PER_MB,
  evaluateAdapterPreview,
  flushPendingInterfacePattern,
  formatRestartSummary,
  formatTransferSpeedMBs,
  isNetworkDraftDirty,
  isPortRestartRequired,
  isValidInterfacePattern,
  isValidNetworkPort,
  isValidTransferRateLimitBytes,
  matchWildcard,
  parseCustomTransferSpeedMBs,
  resolveTransferSpeedPreset,
  validateNetworkSettingsDraft,
} from '../src/utils/networkInterfaceFilter.ts';

const ADAPTERS = [
  { interface: 'en0', address: '192.168.1.42', isWifi: true, isVirtual: false },
  { interface: 'eth0', address: '10.0.0.15', isEthernet: true, isVirtual: false },
  { interface: 'docker0', address: '172.17.0.1', isVirtual: true },
  { interface: 'utun3', address: '100.64.0.8', isVirtual: true, isVpn: true },
];

describe('networkInterfaceFilter', () => {
  before(async () => {
    await Promise.all([
      loadLocaleCatalog('en'),
      loadLocaleCatalog('ar'),
      loadLocaleCatalog('de'),
      loadLocaleCatalog('ja'),
    ]);
  });
  it('matches wildcards and adapter names case-insensitively', () => {
    assert.equal(matchWildcard('172.17.0.1', '172.17.*'), true);
    assert.equal(matchWildcard('172.18.0.1', '172.17.*'), false);
    assert.equal(matchWildcard('docker0', 'DOCKER*'), true);
    assert.equal(matchWildcard('utun3', 'utun3'), true);
  });

  it('validates ports and interface patterns', () => {
    assert.equal(isValidNetworkPort('5055'), true);
    assert.equal(isValidNetworkPort(1024), true);
    assert.equal(isValidNetworkPort(65535), true);
    assert.equal(isValidNetworkPort(80), false);
    assert.equal(isValidNetworkPort(''), false);

    assert.equal(isValidInterfacePattern('172.17.*'), true);
    assert.equal(isValidInterfacePattern('utun3'), true);
    assert.equal(isValidInterfacePattern('**'), false);
    assert.equal(isValidInterfacePattern('172.17.[0-9]+'), false);

    const samePort = validateNetworkSettingsDraft({
      httpPort: '5055',
      httpsEnabled: true,
      httpsPort: '5055',
      interfaceFilterMode: 'none',
      interfacePatterns: [],
    });
    assert.equal(samePort.ok, false);

    const valid = validateNetworkSettingsDraft({
      httpPort: '5055',
      httpsEnabled: false,
      httpsPort: '5443',
      interfaceFilterMode: 'blocklist',
      interfacePatterns: ['172.17.*', 'utun3'],
    });
    assert.equal(valid.ok, true);
  });

  it('evaluates blocklist and allowlist live previews with all-ignored fallback', () => {
    const blocked = evaluateAdapterPreview(ADAPTERS, 'blocklist', ['172.17.*', 'utun3']);
    assert.equal(blocked.primaryIp, '192.168.1.42');
    assert.equal(blocked.allIgnored, false);
    assert.equal(blocked.adapters.find((a) => a.interface === 'en0')?.isPrimary, true);
    assert.equal(blocked.adapters.find((a) => a.interface === 'docker0')?.ignored, true);
    assert.equal(blocked.adapters.find((a) => a.interface === 'utun3')?.ignored, true);

    const allowed = evaluateAdapterPreview(ADAPTERS, 'allowlist', ['eth0']);
    assert.equal(allowed.primaryIp, '10.0.0.15');
    assert.equal(allowed.allIgnored, false);
    assert.equal(allowed.adapters.find((a) => a.interface === 'eth0')?.isPrimary, true);
    assert.equal(allowed.adapters.find((a) => a.interface === 'en0')?.ignored, true);

    const allExcluded = evaluateAdapterPreview(ADAPTERS, 'allowlist', ['198.51.100.*']);
    assert.equal(allExcluded.allIgnored, true);
    assert.equal(allExcluded.primaryIp, '192.168.1.42');
  });

  it('detects restart requirements and formats restart summary with active and pending ports', () => {
    const runtime = { httpPort: 5050, httpsPort: 5443, httpsEnabled: true };
    assert.equal(isPortRestartRequired({ httpPort: 5050, httpsEnabled: true, httpsPort: 5443 }, runtime), false);
    assert.equal(isPortRestartRequired({ httpPort: 5055, httpsEnabled: true, httpsPort: 5443 }, runtime), true);
    assert.equal(isPortRestartRequired({ httpPort: 5050, httpsEnabled: false, httpsPort: 5443 }, runtime), true);

    const msg = formatRestartSummary({ httpPort: 5055, httpsEnabled: false, httpsPort: 5443 }, runtime, '192.168.1.42');
    assert.match(msg, /HTTP 5050/);
    assert.match(msg, /HTTP 5055/);
    assert.match(msg, /http:\/\/192\.168\.1\.42:5055/);
    assert.match(msg, /HTTPS disabled/);
  });

  it('supports localized validation errors and restart summaries via translator callback', () => {
    const arT = (key: TranslationKey, params?: TranslationParams) => translate('ar', key, params);
    const deT = (key: TranslationKey, params?: TranslationParams) => translate('de', key, params);
    const jaT = (key: TranslationKey, params?: TranslationParams) => translate('ja', key, params);

    const arInvalidPort = validateNetworkSettingsDraft(
      {
        httpPort: '80',
        httpsEnabled: true,
        httpsPort: '5443',
        interfaceFilterMode: 'none',
        interfacePatterns: [],
      },
      arT
    );
    assert.equal(arInvalidPort.ok, false);
    if (!arInvalidPort.ok) {
      assert.match(arInvalidPort.error, /1024/);
      assert.match(arInvalidPort.error, /65535/);
      assert.match(arInvalidPort.error, /منفذ HTTP/);
    }

    const deSamePorts = validateNetworkSettingsDraft(
      {
        httpPort: '5055',
        httpsEnabled: true,
        httpsPort: '5055',
        interfaceFilterMode: 'none',
        interfacePatterns: [],
      },
      deT
    );
    assert.equal(deSamePorts.ok, false);
    if (!deSamePorts.ok) {
      assert.match(deSamePorts.error, /HTTP-Port und HTTPS-Port/);
    }

    const jaInvalidPattern = validateNetworkSettingsDraft(
      {
        httpPort: '5055',
        httpsEnabled: true,
        httpsPort: '5443',
        interfaceFilterMode: 'blocklist',
        interfacePatterns: ['**'],
      },
      jaT
    );
    assert.equal(jaInvalidPattern.ok, false);
    if (!jaInvalidPattern.ok) {
      assert.match(jaInvalidPattern.error, /\*\*/);
      assert.match(jaInvalidPattern.error, /インターフェースパターン/);
    }

    const runtime = { httpPort: 5050, httpsPort: 5443, httpsEnabled: true };
    const arSummary = formatRestartSummary(
      { httpPort: 5055, httpsEnabled: true, httpsPort: 5444 },
      runtime,
      '192.168.1.42',
      arT
    );
    assert.match(arSummary, /النشط: HTTP 5050/);
    assert.match(arSummary, /http:\/\/192\.168\.1\.42:5055/);
    assert.match(arSummary, /HTTPS 5444/);

    const deSummary = formatRestartSummary(
      { httpPort: 5055, httpsEnabled: false, httpsPort: 5443 },
      runtime,
      '192.168.1.42',
      deT
    );
    assert.match(deSummary, /Aktiv: HTTP 5050/);
    assert.match(deSummary, /deaktiviertem HTTPS/);
    assert.match(deSummary, /Adapterfilter gelten sofort/);
  });

  it('flushes pending interface pattern input identically for save and apply-and-restart', () => {
    const empty = flushPendingInterfacePattern(['docker0'], '   ');
    assert.deepEqual(empty, { ok: true, patterns: ['docker0'], flushed: false });

    const appended = flushPendingInterfacePattern(['docker0'], ' 172.17.* ');
    assert.deepEqual(appended, { ok: true, patterns: ['docker0', '172.17.*'], flushed: true });

    const deduped = flushPendingInterfacePattern(['Docker0'], 'docker0');
    assert.deepEqual(deduped, { ok: true, patterns: ['Docker0'], flushed: true });

    const invalid = flushPendingInterfacePattern(['docker0'], '**');
    assert.equal(invalid.ok, false);
  });

  it('validates and formats transfer speed limit presets and custom MB/s values', () => {
    assert.equal(resolveTransferSpeedPreset(0), 'unlimited');
    assert.equal(resolveTransferSpeedPreset(2 * BYTES_PER_MB), '2');
    assert.equal(resolveTransferSpeedPreset(10 * BYTES_PER_MB), '10');
    assert.equal(resolveTransferSpeedPreset(25 * BYTES_PER_MB), '25');
    assert.equal(resolveTransferSpeedPreset(15 * BYTES_PER_MB), 'custom');

    assert.equal(formatTransferSpeedMBs(10 * BYTES_PER_MB), '10');
    assert.equal(formatTransferSpeedMBs(2.5 * BYTES_PER_MB), '2.5');
    assert.equal(formatTransferSpeedMBs(0), '');

    assert.equal(parseCustomTransferSpeedMBs('12.5'), Math.round(12.5 * BYTES_PER_MB));
    assert.equal(parseCustomTransferSpeedMBs('0'), 0);
    assert.equal(parseCustomTransferSpeedMBs('0.0'), 0);
    assert.equal(parseCustomTransferSpeedMBs(''), 0);
    assert.equal(parseCustomTransferSpeedMBs('   '), 0);
    assert.equal(parseCustomTransferSpeedMBs('-5'), null);
    assert.equal(parseCustomTransferSpeedMBs('abc'), null);
    assert.equal(parseCustomTransferSpeedMBs('99999'), null);

    assert.equal(isValidTransferRateLimitBytes(0), true);
    assert.equal(isValidTransferRateLimitBytes(10 * BYTES_PER_MB), true);
    assert.equal(isValidTransferRateLimitBytes(-1), false);

    const validResult = validateNetworkSettingsDraft({
      httpPort: '5050',
      httpsEnabled: true,
      httpsPort: '5443',
      interfaceFilterMode: 'blocklist',
      interfacePatterns: [],
      transferRateLimitBytesPerSec: 10 * BYTES_PER_MB,
    });
    assert.equal(validResult.ok, true);
    if (validResult.ok) {
      assert.equal(validResult.settings.transferRateLimitBytesPerSec, 10 * BYTES_PER_MB);
    }

    const invalidResult = validateNetworkSettingsDraft({
      httpPort: '5050',
      httpsEnabled: true,
      httpsPort: '5443',
      interfaceFilterMode: 'blocklist',
      interfacePatterns: [],
      transferRateLimitBytesPerSec: -1,
    });
    assert.equal(invalidResult.ok, false);
  });

  it('tracks dirty network draft state against the last saved server snapshot', () => {
    const saved = {
      httpPort: '5050',
      httpsEnabled: true,
      httpsPort: '5443',
      interfaceFilterMode: 'none' as const,
      interfacePatterns: ['docker0'],
    };

    assert.equal(isNetworkDraftDirty(saved, null), false);
    assert.equal(isNetworkDraftDirty({ ...saved, interfacePatterns: ['docker0'] }, saved), false);
    assert.equal(isNetworkDraftDirty({ ...saved, httpPort: '5051' }, saved), true);
    assert.equal(isNetworkDraftDirty({ ...saved, httpsEnabled: false }, saved), true);
    assert.equal(isNetworkDraftDirty({ ...saved, httpsPort: '5444' }, saved), true);
    assert.equal(isNetworkDraftDirty({ ...saved, interfaceFilterMode: 'blocklist' }, saved), true);
    assert.equal(isNetworkDraftDirty({ ...saved, interfacePatterns: ['docker0', 'utun*'] }, saved), true);
    assert.equal(isNetworkDraftDirty({ ...saved, interfacePatterns: [] }, saved), true);
  });
});
