import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  DEFAULT_FEATURE_UNAVAILABLE_MESSAGE,
  FEATURE_UNAVAILABLE_CODE,
  formatApiError,
  isCapabilitySupported,
  isFeatureUnavailableResponse,
  type ServerCapabilityKey,
} from '../src/utils/serverCapabilities.ts';
import { requestHostAction } from '../src/utils/hostActions.ts';
import { runNetworkDiagnostics } from '../src/utils/networkDiagnostics.ts';
import { mintJoinTicket } from '../src/utils/pairing.ts';

const ALL_CAPABILITY_KEYS: ServerCapabilityKey[] = [
  'qrJoinTickets',
  'pairingEvents',
  'roomSettings',
  'vaultDestination',
  'updateApplyRestart',
  'networkSettings',
  'autostart',
  'hostDiagnostics',
  'openFirewall',
  'applyFirewallRule',
  'openInFinder',
  'folderPicker',
  'openUrl',
  'iosShortcutShare',
];

describe('serverCapabilities defaults and lookup', () => {
  it('defaults all capabilities to true when capabilities object is omitted or null', () => {
    for (const key of ALL_CAPABILITY_KEYS) {
      assert.equal(isCapabilitySupported(undefined, key), true);
      assert.equal(isCapabilitySupported(null, key), true);
      assert.equal(isCapabilitySupported({}, key), true);
    }
  });

  it('respects explicit false flags while keeping omitted flags enabled', () => {
    const partial = {
      qrJoinTickets: false,
      applyFirewallRule: false,
      openInFinder: false,
      openUrl: false,
      hostDiagnostics: true,
    };
    assert.equal(isCapabilitySupported(partial, 'qrJoinTickets'), false);
    assert.equal(isCapabilitySupported(partial, 'applyFirewallRule'), false);
    assert.equal(isCapabilitySupported(partial, 'openInFinder'), false);
    assert.equal(isCapabilitySupported(partial, 'openUrl'), false);
    assert.equal(isCapabilitySupported(partial, 'hostDiagnostics'), true);
    assert.equal(isCapabilitySupported(partial, 'roomSettings'), true);
    assert.equal(isCapabilitySupported(partial, 'networkSettings'), true);
  });
});

describe('HTTP 501 / FEATURE_UNAVAILABLE detection and formatting', () => {
  it('detects HTTP 501 and FEATURE_UNAVAILABLE payloads', () => {
    assert.equal(isFeatureUnavailableResponse(501, null), true);
    assert.equal(isFeatureUnavailableResponse(501, { error: 'Not supported' }), true);
    assert.equal(
      isFeatureUnavailableResponse(404, { code: FEATURE_UNAVAILABLE_CODE, error: 'raw' }),
      true
    );
    assert.equal(isFeatureUnavailableResponse(404, { error: 'File not found' }), false);
    assert.equal(isFeatureUnavailableResponse(500, { code: 'INTERNAL_ERROR' }), false);
  });

  it('maps HTTP 501 and FEATURE_UNAVAILABLE to localized fallback instead of raw backend text', () => {
    const localized = 'Localized unavailable message';

    assert.equal(
      formatApiError({
        status: 501,
        data: { code: FEATURE_UNAVAILABLE_CODE, error: 'Raw backend error' },
        fallback: 'Generic failure',
        unavailableMessage: localized,
      }),
      localized
    );

    assert.equal(
      formatApiError({
        status: 501,
        data: { error: 'Not implemented yet in Go server' },
        fallback: 'Generic failure',
      }),
      DEFAULT_FEATURE_UNAVAILABLE_MESSAGE
    );

    assert.equal(
      formatApiError({
        status: 404,
        data: { error: 'Not implemented yet in Go server' },
        fallback: 'Generic failure',
        unavailableMessage: localized,
      }),
      localized
    );
  });

  it('preserves normal user-facing server errors and falls back when body has no error', () => {
    assert.equal(
      formatApiError({
        status: 400,
        data: { error: 'Invalid directory path' },
        fallback: 'Generic failure',
        unavailableMessage: 'Unavailable',
      }),
      'Invalid directory path'
    );

    assert.equal(
      formatApiError({
        status: 500,
        data: null,
        fallback: 'Generic failure',
      }),
      'Generic failure'
    );
  });
});

describe('capability-gated utilities', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    (globalThis as unknown as { window: { location: { protocol: string; origin: string } } }).window = {
      location: { protocol: 'http:', origin: 'http://localhost:5050' },
    };
  });

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as unknown as { window?: unknown }).window;
    } else {
      globalThis.window = originalWindow;
    }
  });

  it('requestHostAction maps HTTP 501 FEATURE_UNAVAILABLE to unavailableError', async () => {
    const result = await requestHostAction(
      '/api/open-in-finder',
      { filename: 'report.pdf' },
      {
        fallbackError: 'Failed to reveal',
        networkError: 'Network error',
        unavailableError: 'Reveal in Finder is unavailable on this server.',
        headers: { 'Content-Type': 'application/json' },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              code: FEATURE_UNAVAILABLE_CODE,
              error: 'This action is not available on this server.',
            }),
            { status: 501, headers: { 'Content-Type': 'application/json' } }
          ),
      }
    );

    assert.equal(result.ok, false);
    assert.equal(result.status, 501);
    assert.equal(result.error, 'Reveal in Finder is unavailable on this server.');

    const openUrlResult = await requestHostAction(
      '/api/open-url',
      { url: 'https://example.com' },
      {
        fallbackError: 'Failed to open URL',
        networkError: 'Network error',
        unavailableError: 'This action is not available on this server.',
        headers: { 'Content-Type': 'application/json' },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              code: FEATURE_UNAVAILABLE_CODE,
              error: 'This action is not available on this server.',
            }),
            { status: 501, headers: { 'Content-Type': 'application/json' } }
          ),
      }
    );

    assert.equal(openUrlResult.ok, false);
    assert.equal(openUrlResult.status, 501);
    assert.equal(openUrlResult.error, 'This action is not available on this server.');
  });

  it('mintJoinTicket short-circuits without network request when qrJoinTickets is false', async () => {
    let fetchCalled = false;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      throw new Error('fetch should not be called');
    }) as typeof fetch;

    try {
      const result = await mintJoinTicket(undefined, Date.now(), { qrJoinTickets: false });
      assert.equal(result.ok, false);
      assert.equal(fetchCalled, false);
      assert.equal(result.error, DEFAULT_FEATURE_UNAVAILABLE_MESSAGE);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('runNetworkDiagnostics skips /api/diagnostics when /api/info reports hostDiagnostics: false', async () => {
    const requestedUrls: string[] = [];
    const controller = new AbortController();

    const result = await runNetworkDiagnostics({
      isConnected: true,
      connectionState: 'connected',
      lastCloseEvent: null,
      signal: controller.signal,
      isBrowserOnline: () => true,
      resolveUrl: (p) => `http://127.0.0.1:5050${p}`,
      getHeaders: () => ({}),
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        requestedUrls.push(url);
        if (url.endsWith('/api/info')) {
          return new Response(
            JSON.stringify({
              primaryIp: '127.0.0.1',
              port: 5050,
              capabilities: { hostDiagnostics: false },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ code: FEATURE_UNAVAILABLE_CODE }), { status: 501 });
      },
    });

    assert.equal(result.aborted, false);
    assert.equal(requestedUrls.some((u) => u.includes('/api/diagnostics')), false);
    const diagProbe = result.probes.find((p) => p.id === 'host_diagnostics');
    assert.equal(diagProbe?.status, 'pass');
    assert.match(diagProbe?.summary || '', /not available/i);
  });
});
