import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import {
  SUPPORTED_LOCALES,
  loadLocaleCatalog,
  translate,
} from '../src/i18n/locale.ts';
import {
  probeTargetOriginReachable,
  resolveRestartTarget,
} from '../src/utils/serverLifecycleTransition.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

describe('network settings saved-state sync and inline HTTPS fallback', () => {
  let vite: ViteDevServer;

  before(async () => {
    vite = await createServer({
      root: frontendRoot,
      logLevel: 'silent',
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
    });
  });

  after(async () => {
    await vite?.close();
  });

  it('formats protocol-aware restart redirect toasts across all 8 locales', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));

    for (const locale of SUPPORTED_LOCALES) {
      const httpsToast = translate(locale, 'networkSettings.restartRedirectingHttps', {
        httpsPort: 5444,
      });
      const httpToast = translate(locale, 'networkSettings.restartRedirecting', {
        httpPort: 5055,
      });

      assert.ok(
        httpsToast.includes('HTTPS') && httpsToast.includes('5444'),
        `${locale} HTTPS redirect toast must include HTTPS and port 5444, got: ${httpsToast}`
      );
      assert.ok(
        !httpsToast.includes('{httpsPort}') && !httpsToast.includes('{httpPort}'),
        `${locale} HTTPS redirect toast must not contain uninterpolated placeholders: ${httpsToast}`
      );
      assert.ok(
        httpToast.includes('HTTP') && httpToast.includes('5055'),
        `${locale} HTTP redirect toast must include HTTP and port 5055, got: ${httpToast}`
      );
      assert.ok(
        !httpToast.includes('{httpPort}'),
        `${locale} HTTP redirect toast must not contain uninterpolated placeholders: ${httpToast}`
      );
    }

    assert.equal(
      translate('en', 'networkSettings.restartRedirectingHttps', { httpsPort: 5444 }),
      'Server restarted on HTTPS 5444. Redirecting...'
    );
    assert.equal(
      translate('en', 'networkSettings.restartRedirecting', { httpPort: 5055 }),
      'Server restarted on HTTP 5055. Redirecting...'
    );
  });

  it('renders polite inline HTTPS recovery card with HTTPS and HTTP fallback links in NetworkTabPanel', async () => {
    const localeMod = (await vite.ssrLoadModule('/src/i18n/locale.ts')) as typeof import('../src/i18n/locale.ts');
    await localeMod.loadLocaleCatalog('en');
    const { I18nProvider } = (await vite.ssrLoadModule('/src/i18n/index.ts')) as {
      I18nProvider: React.ComponentType<{ children?: React.ReactNode }>;
    };
    const { LazyMotion, domAnimation } = (await vite.ssrLoadModule('framer-motion')) as {
      LazyMotion: React.ComponentType<{ features: unknown; children?: React.ReactNode }>;
      domAnimation: unknown;
    };
    const { NetworkTabPanel } = (await vite.ssrLoadModule('/src/components/NetworkTabPanel.tsx')) as {
      NetworkTabPanel: React.ComponentType<Record<string, unknown>>;
    };

    const baseProps = {
      tabPanelProps: {
        id: 'host-tab-panel-network',
        role: 'tabpanel',
        'aria-labelledby': 'host-tab-network',
        tabIndex: 0,
      },
      shouldReduceMotion: true,
      netHttpPort: '5055',
      netHttpsEnabled: true,
      netHttpsPort: '5444',
      netSpeedPreset: 'unlimited',
      netCustomSpeedMBs: '',
      customSpeedInputRef: { current: null },
      netFilterMode: 'none',
      netPatterns: [],
      netPatternInput: '',
      netActiveRuntime: { httpPort: 5055, httpsEnabled: true, httpsPort: 5444 },
      adapterPreview: {
        primaryIp: '192.168.1.42',
        allIgnored: false,
        adapters: [{ interface: 'en0', address: '192.168.1.42', ignored: false, isPrimary: true }],
      },
      showRestartBanner: false,
      parsedPendingHttp: 5055,
      parsedPendingHttps: 5444,
      networkInputsDisabled: false,
      loadingNetwork: false,
      refreshingAdapters: false,
      netLoadFailed: false,
      netError: '',
      isRestartingServer: false,
      isSavingNetwork: false,
      isStoppingServer: false,
      onHttpPortChange: () => {},
      onHttpsEnabledChange: () => {},
      onHttpsPortChange: () => {},
      onSelectSpeedPreset: () => {},
      onCustomSpeedChange: () => {},
      onFilterModeChange: () => {},
      onPatternInputChange: () => {},
      onAddPattern: () => {},
      onRemovePattern: () => {},
      onRefreshAdapters: () => {},
      onRetryLoad: () => {},
      onApplyAndRestart: () => {},
    };

    const withFallbackHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(
          LazyMotion,
          { features: domAnimation },
          React.createElement(NetworkTabPanel, {
            ...baseProps,
            manualRedirectFallback: {
              targetUrl: 'https://192.168.1.42:5444/?tab=files',
              targetOrigin: 'https://192.168.1.42:5444',
              fallbackHttpUrl: 'http://192.168.1.42:5055/?tab=files',
              httpPort: 5055,
            },
          })
        )
      )
    );

    assert.match(withFallbackHtml, /data-testid="network-https-fallback"/);
    assert.match(withFallbackHtml, /aria-live="polite"/);
    assert.ok(withFallbackHtml.includes('Server Restarting on Updated Port'));
    assert.ok(withFallbackHtml.includes('https://192.168.1.42:5444'));
    assert.ok(
      withFallbackHtml.includes(
        'If your browser blocks the self-signed HTTPS certificate on the new port, open the link directly to trust it or switch to HTTP.'
      )
    );
    assert.ok(withFallbackHtml.includes('href="https://192.168.1.42:5444/?tab=files"'));
    assert.ok(withFallbackHtml.includes('Open New Address'));
    assert.ok(withFallbackHtml.includes('href="http://192.168.1.42:5055/?tab=files"'));
    assert.ok(withFallbackHtml.includes('Open HTTP (5055)'));

    const withoutFallbackHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(
          LazyMotion,
          { features: domAnimation },
          React.createElement(NetworkTabPanel, {
            ...baseProps,
            manualRedirectFallback: null,
          })
        )
      )
    );

    assert.match(withoutFallbackHtml, /data-testid="network-https-fallback"/);
    assert.ok(!withoutFallbackHtml.includes('Open New Address'));
    assert.ok(!withoutFallbackHtml.includes('Open HTTP (5055)'));
  });

  it('probes staged HTTPS targets and resolves fallback URLs when unreachable', async () => {
    const resolved = resolveRestartTarget(
      {
        protocol: 'https:',
        hostname: '192.168.1.42',
        origin: 'https://192.168.1.42:5443',
        pathname: '/',
        search: '?tab=files',
        hash: '',
      },
      { httpPort: 5055, httpsEnabled: true, httpsPort: 5444 }
    );

    assert.equal(resolved.isHttpsTarget, true);
    assert.equal(resolved.httpsPort, 5444);
    assert.equal(resolved.httpPort, 5055);
    assert.equal(resolved.targetOrigin, 'https://192.168.1.42:5444');
    assert.equal(resolved.targetUrl, 'https://192.168.1.42:5444/?tab=files');
    assert.equal(resolved.fallbackHttpUrl, 'http://192.168.1.42:5055/?tab=files');

    const probedUrls: string[] = [];
    const unreachable = await probeTargetOriginReachable(resolved.targetOrigin, {
      timeoutMs: 120,
      intervalMs: 40,
      fetchImpl: (async (input: string | URL | Request) => {
        probedUrls.push(String(input));
        throw new TypeError('Failed to fetch');
      }) as typeof fetch,
    });
    assert.equal(unreachable, false);
    assert.ok(probedUrls.length >= 1);
    assert.equal(probedUrls[0], 'https://192.168.1.42:5444/api/info');

    const reachable = await probeTargetOriginReachable(resolved.targetOrigin, {
      timeoutMs: 200,
      intervalMs: 20,
      fetchImpl: (async () => new Response('', { status: 200 })) as typeof fetch,
    });
    assert.equal(reachable, true);
  });

  it('syncs saved state before restart and guards staged HTTPS redirects in OfficeSecuritySettingsModal', () => {
    const modalSource = fs.readFileSync(
      path.join(frontendRoot, 'src/components/OfficeSecuritySettingsModal.tsx'),
      'utf8'
    );

    // Saved-state sync helper exists, persistNetworkSettingsDraft calls it after /api/network-settings,
    // and handleApplyAndRestart invokes persistNetworkSettingsDraft before /restart
    assert.match(modalSource, /const syncSavedNetworkState\s*=/);
    const persistStart = modalSource.indexOf('const persistNetworkSettingsDraft = async');
    const saveFetch = modalSource.indexOf("'/api/network-settings'", persistStart);
    const syncInPersist = modalSource.indexOf('syncSavedNetworkState(data, validation.settings)', persistStart);
    const applyStart = modalSource.indexOf('const handleApplyAndRestart = async () =>');
    const persistInApply = modalSource.indexOf('persistNetworkSettingsDraft(', applyStart);
    const restartFetch = modalSource.indexOf("'/api/network-settings/restart'", applyStart);
    assert.ok(
      persistStart > -1 &&
        saveFetch > -1 &&
        syncInPersist > -1 &&
        applyStart > -1 &&
        persistInApply > -1 &&
        restartFetch > -1
    );
    assert.ok(
      saveFetch < syncInPersist && syncInPersist < applyStart,
      'persistNetworkSettingsDraft must invoke syncSavedNetworkState after /api/network-settings succeeds'
    );
    assert.ok(
      persistInApply < restartFetch,
      'handleApplyAndRestart must invoke persistNetworkSettingsDraft before /api/network-settings/restart'
    );

    // HTTP-only staged rebinds stay immediate; HTTPS targets always probe
    assert.ok(modalSource.includes('if (isBoundSynchronously && !resolved.isHttpsTarget)'));
    assert.ok(modalSource.includes("t('networkSettings.restartRedirectingHttps'"));
    assert.ok(modalSource.includes('setManualRedirectFallback({'));
  });
});
