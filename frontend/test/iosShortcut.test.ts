import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SHORTCUT_TOKEN_HEADER_NAME,
  SHORTCUT_UPLOAD_FIELD_NAME,
  mintShortcutToken,
  resolveShortcutEndpointUrl,
} from '../src/utils/iosShortcut.ts';
import { FEATURE_UNAVAILABLE_CODE } from '../src/utils/serverCapabilities.ts';
import { SUPPORTED_LOCALES, loadLocaleCatalog, translate } from '../src/i18n/locale.ts';
import type { TranslationKey } from '../src/i18n/types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PWA_BANNER_PATH = path.resolve(__dirname, '../src/components/PwaInstallBanner.tsx');
const DEVICE_TOOLS_PATH = path.resolve(__dirname, '../src/components/DeviceRemoteTools.tsx');
const SHORTCUT_GUIDE_PATH = path.resolve(__dirname, '../src/components/IosShortcutGuide.tsx');

describe('iOS Shortcut token minting and capability gating', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    (globalThis as unknown as { window: { location: { protocol: string; origin: string } } }).window = {
      location: { protocol: 'http:', origin: 'http://192.168.1.10:5050' },
    };
  });

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as unknown as { window?: unknown }).window;
    } else {
      globalThis.window = originalWindow;
    }
  });

  it('resolves default and custom shortcut share URLs', () => {
    assert.equal(
      resolveShortcutEndpointUrl(),
      'http://192.168.1.10:5050/api/shortcut-share',
    );
    assert.equal(
      resolveShortcutEndpointUrl('https://airbridge.local:5443/api/shortcut-share'),
      'https://airbridge.local:5443/api/shortcut-share',
    );
    assert.equal(SHORTCUT_TOKEN_HEADER_NAME, 'X-AirBridge-Shortcut-Token');
    assert.equal(SHORTCUT_UPLOAD_FIELD_NAME, 'files');
  });

  it('short-circuits without calling POST /api/shortcut-token when capabilities.iosShortcutShare is false', async () => {
    let fetchCalled = false;
    const result = await mintShortcutToken({
      capabilities: { iosShortcutShare: false },
      unavailableError: 'Shortcut unavailable on this server.',
      fetchImpl: async () => {
        fetchCalled = true;
        throw new Error('fetch must not be called');
      },
    });

    assert.equal(fetchCalled, false);
    assert.equal(result.ok, false);
    assert.equal(result.unavailable, true);
    assert.equal(result.status, 501);
    assert.equal(result.error, 'Shortcut unavailable on this server.');
  });

  it('mints a scoped token when capabilities are omitted (legacy server default-true) or iosShortcutShare is true', async () => {
    let calledUrl = '';
    let calledMethod = '';
    const result = await mintShortcutToken({
      capabilities: undefined,
      headers: { 'Content-Type': 'application/json' },
      fetchImpl: async (input, init) => {
        calledUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        calledMethod = init?.method || 'GET';
        return new Response(
          JSON.stringify({
            success: true,
            token: 'sc_tok_abc123',
            expiresInMs: 7 * 24 * 60 * 60 * 1000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    assert.equal(calledMethod, 'POST');
    assert.ok(calledUrl.endsWith('/api/shortcut-token'));
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.token, 'sc_tok_abc123');
      assert.equal(result.expiresInMs, 7 * 24 * 60 * 60 * 1000);
    }
  });

  it('routes HTTP 501 and FEATURE_UNAVAILABLE through formatApiError with unavailable: true', async () => {
    const res501 = await mintShortcutToken({
      capabilities: { iosShortcutShare: true },
      headers: { 'Content-Type': 'application/json' },
      unavailableError: 'iOS Share Sheet shortcut is not available on this server.',
      fallbackError: 'Could not mint shortcut token.',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            code: FEATURE_UNAVAILABLE_CODE,
            error: 'Not implemented yet in Go server',
          }),
          { status: 501, headers: { 'Content-Type': 'application/json' } },
        ),
    });

    assert.equal(res501.ok, false);
    assert.equal(res501.unavailable, true);
    assert.equal(res501.status, 501);
    assert.equal(res501.error, 'iOS Share Sheet shortcut is not available on this server.');

    const res500 = await mintShortcutToken({
      capabilities: { iosShortcutShare: true },
      headers: { 'Content-Type': 'application/json' },
      unavailableError: 'iOS Share Sheet shortcut is not available on this server.',
      fallbackError: 'Could not mint shortcut token.',
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: 'Temporary error' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }),
    });

    assert.equal(res500.ok, false);
    assert.equal(res500.unavailable, false);
    assert.equal(res500.error, 'Temporary error');
  });

  it('wires capability gating in PwaInstallBanner and persistent Tools card in DeviceRemoteTools', () => {
    const bannerSource = fs.readFileSync(PWA_BANNER_PATH, 'utf8');
    const toolsSource = fs.readFileSync(DEVICE_TOOLS_PATH, 'utf8');
    const guideSource = fs.readFileSync(SHORTCUT_GUIDE_PATH, 'utf8');

    assert.ok(
      bannerSource.includes("isCapabilitySupported(\n    capabilities,\n    'iosShortcutShare'") ||
        bannerSource.includes("isCapabilitySupported(capabilities, 'iosShortcutShare')"),
      'PwaInstallBanner must gate Share Sheet UI on iosShortcutShare capability',
    );
    assert.ok(
      bannerSource.includes('<IosShortcutGuide'),
      'PwaInstallBanner must reuse IosShortcutGuide',
    );

    assert.ok(
      toolsSource.includes("'iosShortcutShare'"),
      'DeviceRemoteTools must check iosShortcutShare capability',
    );
    assert.ok(
      toolsSource.includes('<IosShortcutToolsCard'),
      'DeviceRemoteTools must render persistent IosShortcutToolsCard',
    );

    assert.ok(
      guideSource.includes('data-ios-shortcut-advanced="true"'),
      'IosShortcutGuide must place optional deepLink instructions in a collapsed advanced section',
    );
    assert.ok(
      guideSource.includes('!isUnavailable &&'),
      'IosShortcutGuide must suppress retry loop when server reports feature unavailable',
    );
  });

  it('provides plain Apple Shortcuts copy and all new keys across all 8 locales', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));

    const keys: readonly TranslationKey[] = [
      'app.iosShortcutUrlLabel',
      'app.iosShortcutHeaderLabel',
      'app.iosShortcutFieldLabel',
      'app.iosShortcutTokenLabel',
      'app.iosShortcutUnavailable',
      'app.iosShortcutStep1',
      'app.iosShortcutStep2',
      'app.iosShortcutStep3',
      'app.iosShortcutAdvancedTitle',
      'app.iosShortcutAdvancedDesc',
      'tools.iosShortcutSetupToggle',
      'tools.iosShortcutHideToggle',
    ];

    for (const locale of SUPPORTED_LOCALES) {
      for (const key of keys) {
        const value = translate(locale, key);
        assert.ok(value.trim().length > 0, `${locale}.${key} must be non-empty`);
        assert.notEqual(value, key, `${locale}.${key} must exist in catalog`);
      }
    }

    // English primary steps must not contain raw JSON / deepLink jargon
    const enStep1 = translate('en', 'app.iosShortcutStep1');
    const enStep2 = translate('en', 'app.iosShortcutStep2');
    const enStep3 = translate('en', 'app.iosShortcutStep3');
    const enAdvanced = translate('en', 'app.iosShortcutAdvancedDesc');

    assert.equal(enStep1.includes('JSON'), false);
    assert.equal(enStep2.includes('JSON'), false);
    assert.equal(enStep3.includes('JSON'), false);
    assert.equal(enStep3.includes('deepLink'), false);
    assert.ok(enAdvanced.includes('deepLink'), 'optional deepLink guidance should live in advanced section');
  });
});
