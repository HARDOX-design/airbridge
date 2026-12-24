import assert from 'node:assert/strict';
import { afterEach, before, beforeEach, describe, it } from 'node:test';
import { SUPPORTED_LOCALES, loadLocaleCatalog } from '../src/i18n/locale.ts';
import {
  DEFAULT_JOIN_TICKET_TTL_MS,
  TICKET_AUTO_REFRESH_LEAD_MS,
  appendJoinTicket,
  buildJoinPathUrl,
  buildPairingBaseUrl,
  computeAutoRefreshDelayMs,
  computeRemainingSeconds,
  derivePairingTicketStatus,
  formatNetworkIpOptionLabel,
  formatPairingCode,
  formatPairingQrLabel,
  formatTicketCountdown,
  mintJoinTicket,
  mintPairingCode,
  resolveActiveIp,
  resolveDefaultAddressMode,
  resolvePairingUrl,
  type PairingServerInfo,
} from '../src/utils/pairing.ts';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe('pairing utilities', () => {
  const sampleServerInfo: PairingServerInfo = {
    primaryIp: '192.168.1.42',
    allIps: [
      { interface: 'en0', address: '192.168.1.42', isWifi: true },
      { interface: 'bridge100', address: '172.20.10.1', isWifi: false, isHotspot: true },
      { interface: 'en7', address: '10.0.0.15', isWifi: false, isEthernet: true },
      { interface: 'utun3', address: '10.8.0.2', isWifi: false },
    ],
    port: 5050,
    httpsPort: 5443,
  };

  describe('resolveActiveIp', () => {
    it('returns selectedIp when present in serverInfo.allIps', () => {
      assert.equal(resolveActiveIp(sampleServerInfo, '172.20.10.1'), '172.20.10.1');
    });

    it('falls back to primaryIp when selectedIp is empty or not in allIps', () => {
      assert.equal(resolveActiveIp(sampleServerInfo, ''), '192.168.1.42');
      assert.equal(resolveActiveIp(sampleServerInfo, '192.168.99.99'), '192.168.1.42');
      assert.equal(resolveActiveIp(sampleServerInfo), '192.168.1.42');
    });

    it('returns empty string when serverInfo is null or undefined', () => {
      assert.equal(resolveActiveIp(null, '192.168.1.42'), '');
      assert.equal(resolveActiveIp(undefined), '');
    });
  });

  describe('buildPairingBaseUrl', () => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

    afterEach(() => {
      if (originalWindow) {
        Object.defineProperty(globalThis, 'window', originalWindow);
      } else {
        delete (globalThis as Record<string, unknown>).window;
      }
    });

    it('builds HTTP and HTTPS URLs from serverInfo and selectedIp', () => {
      assert.equal(buildPairingBaseUrl(sampleServerInfo), 'http://192.168.1.42:5050');
      assert.equal(
        buildPairingBaseUrl(sampleServerInfo, { selectedIp: '10.0.0.15', protocol: 'http' }),
        'http://10.0.0.15:5050'
      );
      assert.equal(
        buildPairingBaseUrl(sampleServerInfo, { selectedIp: '172.20.10.1', protocol: 'https' }),
        'https://172.20.10.1:5443'
      );
    });

    it('falls back to HTTP when protocol is https but httpsPort is absent', () => {
      const httpOnlyInfo: PairingServerInfo = {
        ...sampleServerInfo,
        httpsPort: null,
      };
      assert.equal(
        buildPairingBaseUrl(httpOnlyInfo, { protocol: 'https' }),
        'http://192.168.1.42:5050'
      );
    });

    it('defaults to mdns when mdnsActive is true and allows explicit switching to ip', () => {
      const mdnsInfo: PairingServerInfo = {
        ...sampleServerInfo,
        localHostname: 'macbook-pro.local',
        mdnsUrl: 'http://macbook-pro.local:5050',
        mdnsHttpsUrl: 'https://macbook-pro.local:5443',
        mdnsActive: true,
      };

      assert.equal(resolveDefaultAddressMode(mdnsInfo), 'mdns');
      assert.equal(resolveDefaultAddressMode({ ...mdnsInfo, mdnsActive: false }), 'ip');
      assert.equal(resolveDefaultAddressMode(sampleServerInfo), 'ip');

      assert.equal(buildPairingBaseUrl(mdnsInfo), 'http://macbook-pro.local:5050');
      assert.equal(
        buildPairingBaseUrl(mdnsInfo, { protocol: 'https' }),
        'https://macbook-pro.local:5443'
      );
      assert.equal(
        buildPairingBaseUrl(mdnsInfo, { addressMode: 'ip', protocol: 'http' }),
        'http://192.168.1.42:5050'
      );
      assert.equal(
        buildPairingBaseUrl(mdnsInfo, { addressMode: 'ip', selectedIp: '10.0.0.15', protocol: 'https' }),
        'https://10.0.0.15:5443'
      );

      // Falls back to IP when mdnsActive is false
      const inactiveMdnsInfo: PairingServerInfo = { ...mdnsInfo, mdnsActive: false };
      assert.equal(buildPairingBaseUrl(inactiveMdnsInfo), 'http://192.168.1.42:5050');

      // Builds .local URL from localHostname even if mdnsUrl/mdnsHttpsUrl are omitted
      const hostOnlyMdns: PairingServerInfo = {
        ...sampleServerInfo,
        localHostname: 'studio.local',
        mdnsActive: true,
      };
      assert.equal(buildPairingBaseUrl(hostOnlyMdns), 'http://studio.local:5050');
      assert.equal(buildPairingBaseUrl(hostOnlyMdns, { protocol: 'https' }), 'https://studio.local:5443');
    });

    it('falls back to fallbackOrigin, window origin, or empty string when serverInfo is unavailable', () => {
      assert.equal(
        buildPairingBaseUrl(null, { fallbackOrigin: 'http://127.0.0.1:5050' }),
        'http://127.0.0.1:5050'
      );

      delete (globalThis as Record<string, unknown>).window;
      assert.equal(buildPairingBaseUrl(null), '');

      Object.defineProperty(globalThis, 'window', {
        value: { location: { protocol: 'http:', origin: 'http://localhost:5050' } },
        configurable: true,
        writable: true,
      });
      assert.equal(buildPairingBaseUrl(null), 'http://localhost:5050');
    });
  });

  describe('appendJoinTicket', () => {
    it('appends URL-encoded ?ticket= query parameter and normalizes trailing slashes', () => {
      assert.equal(
        appendJoinTicket('http://192.168.1.42:5050', 'tkt+a/b=c&d 1'),
        'http://192.168.1.42:5050/?ticket=tkt%2Ba%2Fb%3Dc%26d%201'
      );
      assert.equal(
        appendJoinTicket('https://192.168.1.42:5443/', 'simple_ticket'),
        'https://192.168.1.42:5443/?ticket=simple_ticket'
      );
    });

    it('returns baseUrl unchanged when ticket or baseUrl is missing', () => {
      assert.equal(appendJoinTicket('http://192.168.1.42:5050', ''), 'http://192.168.1.42:5050');
      assert.equal(appendJoinTicket('http://192.168.1.42:5050', null), 'http://192.168.1.42:5050');
      assert.equal(appendJoinTicket('http://192.168.1.42:5050'), 'http://192.168.1.42:5050');
      assert.equal(appendJoinTicket('', 'simple_ticket'), '');
    });
  });

  describe('formatPairingQrLabel', () => {
    before(async () => {
      await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));
    });

    it('formats accessible label with or without a URL', () => {
      assert.equal(
        formatPairingQrLabel('http://192.168.1.42:5050/?ticket=abc'),
        'QR code to connect to AirBridge at http://192.168.1.42:5050/?ticket=abc'
      );
      assert.equal(formatPairingQrLabel(''), 'QR code to connect to AirBridge');
      assert.equal(formatPairingQrLabel(), 'QR code to connect to AirBridge');
    });

    it('localizes accessible QR labels across all 8 locales', () => {
      const sampleUrl = 'http://192.168.1.42:5050/?ticket=abc';
      const enWithUrl = formatPairingQrLabel(sampleUrl, 'en');
      const enWithoutUrl = formatPairingQrLabel('', 'en');

      for (const locale of SUPPORTED_LOCALES) {
        const withUrl = formatPairingQrLabel(sampleUrl, locale);
        const withoutUrl = formatPairingQrLabel('', locale);

        assert.ok(withUrl.includes(sampleUrl), `${locale}: QR label must include URL`);
        assert.ok(withoutUrl.trim().length > 0, `${locale}: fallback QR label must be non-empty`);
        if (locale !== 'en') {
          assert.notEqual(withUrl, enWithUrl, `${locale}: QR label with URL should be localized`);
          assert.notEqual(withoutUrl, enWithoutUrl, `${locale}: fallback QR label should be localized`);
        }
      }
    });
  });

  describe('formatNetworkIpOptionLabel', () => {
    it('formats Hotspot, Wi-Fi, USB/LAN, and untyped interface options cleanly', () => {
      assert.equal(
        formatNetworkIpOptionLabel({ interface: 'bridge100', address: '172.20.10.1', isWifi: true, isHotspot: true }),
        '172.20.10.1 (bridge100) Hotspot'
      );
      assert.equal(
        formatNetworkIpOptionLabel({ interface: 'en0', address: '192.168.1.42', isWifi: true, isEthernet: true }),
        '192.168.1.42 (en0) Wi-Fi'
      );
      assert.equal(
        formatNetworkIpOptionLabel({ interface: 'en7', address: '10.0.0.15', isWifi: false, isEthernet: true }),
        '10.0.0.15 (en7) USB/LAN'
      );
      assert.equal(
        formatNetworkIpOptionLabel({ interface: 'utun3', address: '10.8.0.2', isWifi: false }),
        '10.8.0.2 (utun3)'
      );
    });
  });

  describe('mintJoinTicket', () => {
    const originalFetch = globalThis.fetch;
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const originalSessionStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');

    beforeEach(() => {
      const ls = createMemoryStorage();
      const ss = createMemoryStorage();
      ls.setItem('airbridge_device_id', 'dev_pair_test');
      Object.defineProperty(globalThis, 'localStorage', {
        value: ls,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'sessionStorage', {
        value: ss,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'window', {
        value: { location: { protocol: 'http:', origin: 'http://localhost:5050' } },
        configurable: true,
        writable: true,
      });
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
      if (originalWindow) {
        Object.defineProperty(globalThis, 'window', originalWindow);
      } else {
        delete (globalThis as Record<string, unknown>).window;
      }
      if (originalLocalStorage) {
        Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
      } else {
        delete (globalThis as Record<string, unknown>).localStorage;
      }
      if (originalSessionStorage) {
        Object.defineProperty(globalThis, 'sessionStorage', originalSessionStorage);
      } else {
        delete (globalThis as Record<string, unknown>).sessionStorage;
      }
    });

    it('posts to /api/office/join-ticket with auth headers and signal and preserves expiresInMs', async () => {
      let capturedUrl = '';
      let capturedInit: RequestInit | undefined;
      const controller = new AbortController();
      const fixedNow = 1_700_000_000_000;

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = String(input);
        capturedInit = init;
        return new Response(JSON.stringify({ success: true, ticket: 'ticket_xyz_123', expiresInMs: 180_000 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;

      const result = await mintJoinTicket(controller.signal, fixedNow);

      assert.deepEqual(result, {
        ok: true,
        ticket: 'ticket_xyz_123',
        expiresInMs: 180_000,
        expiresAt: fixedNow + 180_000,
      });
      assert.equal(capturedUrl, 'http://localhost:5050/api/office/join-ticket');
      assert.equal(capturedInit?.method, 'POST');
      assert.equal(capturedInit?.signal, controller.signal);
      const headers = capturedInit?.headers as Record<string, string>;
      assert.equal(headers['Content-Type'], 'application/json');
      assert.equal(headers['x-airbridge-device-id'], 'dev_pair_test');
    });

    it('falls back to default 5-minute TTL when expiresInMs is omitted or invalid', async () => {
      const fixedNow = 1_700_000_000_000;
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ ticket: 'ticket_no_ttl' }), { status: 200 })) as typeof fetch;

      const result = await mintJoinTicket(undefined, fixedNow);
      assert.deepEqual(result, {
        ok: true,
        ticket: 'ticket_no_ttl',
        expiresInMs: DEFAULT_JOIN_TICKET_TTL_MS,
        expiresAt: fixedNow + DEFAULT_JOIN_TICKET_TTL_MS,
      });
    });

    it('returns failure result for non-string ticket payloads or malformed JSON', async () => {
      for (const payload of [{ ticket: 12345 }, { ticket: true }, { ticket: null }, { ticket: '' }, { ticket: {} }, {}]) {
        globalThis.fetch = (async () =>
          new Response(JSON.stringify(payload), { status: 200 })) as typeof fetch;
        const result = await mintJoinTicket();
        assert.equal(result.ok, false);
        assert.equal(result.ticket, '');
        assert.equal(result.expiresAt, null);
        assert.ok(result.error.length > 0);
      }

      globalThis.fetch = (async () => new Response('not json', { status: 200 })) as typeof fetch;
      const malformed = await mintJoinTicket();
      assert.equal(malformed.ok, false);
      assert.equal(malformed.ticket, '');
      assert.equal(malformed.expiresAt, null);
    });

    it('returns failure result on non-OK HTTP responses, network errors, and aborts', async () => {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: 'Host only', ticket: 'should_ignore' }), { status: 403 })) as typeof fetch;
      const forbidden = await mintJoinTicket();
      assert.equal(forbidden.ok, false);
      assert.equal(forbidden.ticket, '');
      assert.equal(forbidden.error, 'Host only');

      globalThis.fetch = (async () => {
        throw new Error('Network unreachable');
      }) as typeof fetch;
      const networkErr = await mintJoinTicket();
      assert.equal(networkErr.ok, false);
      assert.equal(networkErr.ticket, '');
      assert.equal(networkErr.error, 'Network unreachable');

      const controller = new AbortController();
      controller.abort();
      globalThis.fetch = (async () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
      }) as typeof fetch;
      const aborted = await mintJoinTicket(controller.signal);
      assert.equal(aborted.ok, false);
      assert.equal(aborted.aborted, true);
    });

    it('omits fetch body and preserves untrimmed ticket strings while rejecting whitespace-only tickets', async () => {
      let capturedInit: RequestInit | undefined;
      const fixedNow = 1_700_000_000_000;

      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedInit = init;
        return new Response(
          JSON.stringify({ ticket: '  ticket_with_spaces  ', expiresInMs: 60_000, expiresAt: fixedNow + 999_999 }),
          { status: 200 }
        );
      }) as typeof fetch;

      const untrimmed = await mintJoinTicket(undefined, fixedNow);
      assert.equal('body' in (capturedInit ?? {}), false);
      assert.deepEqual(untrimmed, {
        ok: true,
        ticket: '  ticket_with_spaces  ',
        expiresInMs: 60_000,
        expiresAt: fixedNow + 60_000,
      });

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ ticket: '   ' }), { status: 200 })) as typeof fetch;
      const blank = await mintJoinTicket(undefined, fixedNow);
      assert.deepEqual(blank, {
        ok: false,
        ticket: '',
        expiresInMs: 0,
        expiresAt: null,
        error: 'Invalid join ticket response',
      });
    });
  });

  describe('ticket countdown, status, auto-refresh, and URL resolution', () => {
    it('formats countdowns in M:SS format', () => {
      assert.equal(formatTicketCountdown(300), '5:00');
      assert.equal(formatTicketCountdown(272), '4:32');
      assert.equal(formatTicketCountdown(65), '1:05');
      assert.equal(formatTicketCountdown(5), '0:05');
      assert.equal(formatTicketCountdown(0), '0:00');
      assert.equal(formatTicketCountdown(-10), '0:00');
    });

    it('computes remaining seconds and auto-refresh delay accurately', () => {
      const now = 1_700_000_000_000;
      const expiresAt = now + 300_000;
      assert.equal(computeRemainingSeconds(expiresAt, now), 300);
      assert.equal(computeRemainingSeconds(expiresAt, now + 299_100), 1);
      assert.equal(computeRemainingSeconds(expiresAt, now + 300_000), 0);
      assert.equal(computeRemainingSeconds(null, now), 0);

      assert.equal(
        computeAutoRefreshDelayMs(expiresAt, now, TICKET_AUTO_REFRESH_LEAD_MS, 300_000),
        270_000
      );
      assert.equal(
        computeAutoRefreshDelayMs(expiresAt, now + 280_000, TICKET_AUTO_REFRESH_LEAD_MS, 300_000),
        0
      );
      assert.equal(
        computeAutoRefreshDelayMs(now + 10_000, now, TICKET_AUTO_REFRESH_LEAD_MS, 10_000),
        5_000
      );
      assert.equal(computeAutoRefreshDelayMs(null, now), null);
    });

    it('derives pairing ticket statuses across lifecycle states', () => {
      assert.equal(
        derivePairingTicketStatus({
          enabled: false,
          loading: false,
          ticket: '',
          expiresAt: null,
          remainingSeconds: 0,
          error: null,
        }),
        'idle'
      );
      assert.equal(
        derivePairingTicketStatus({
          enabled: true,
          loading: true,
          ticket: '',
          expiresAt: null,
          remainingSeconds: 0,
          error: null,
        }),
        'loading'
      );
      assert.equal(
        derivePairingTicketStatus({
          enabled: true,
          loading: false,
          ticket: 'tkt_1',
          expiresAt: 1000,
          remainingSeconds: 120,
          error: null,
        }),
        'ready'
      );
      assert.equal(
        derivePairingTicketStatus({
          enabled: true,
          loading: false,
          ticket: 'tkt_1',
          expiresAt: 1000,
          remainingSeconds: 25,
          error: null,
        }),
        'expiring'
      );
      assert.equal(
        derivePairingTicketStatus({
          enabled: true,
          loading: false,
          ticket: 'tkt_1',
          expiresAt: 1000,
          remainingSeconds: 0,
          error: null,
        }),
        'expired'
      );
      assert.equal(
        derivePairingTicketStatus({
          enabled: true,
          loading: false,
          ticket: '',
          expiresAt: null,
          remainingSeconds: 0,
          error: 'HTTP 500',
        }),
        'error'
      );
    });

    it('blocks bare baseUrl when requiresTicket is true and no ticket is available', () => {
      assert.equal(
        resolvePairingUrl('http://192.168.1.42:5050', { requiresTicket: true, ticket: '' }),
        ''
      );
      assert.equal(
        resolvePairingUrl('http://192.168.1.42:5050', { requiresTicket: true, ticket: '   ' }),
        ''
      );
      assert.equal(
        resolvePairingUrl('http://192.168.1.42:5050', { requiresTicket: true, ticket: 'abc_123' }),
        'http://192.168.1.42:5050/?ticket=abc_123'
      );
      assert.equal(
        resolvePairingUrl('http://192.168.1.42:5050', { requiresTicket: false, ticket: '' }),
        'http://192.168.1.42:5050'
      );
    });
  });

  describe('6-digit pairing code helpers', () => {
    const originalFetch = globalThis.fetch;
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const originalSessionStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');

    beforeEach(() => {
      const ls = createMemoryStorage();
      const ss = createMemoryStorage();
      Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true, writable: true });
      Object.defineProperty(globalThis, 'sessionStorage', { value: ss, configurable: true, writable: true });
      Object.defineProperty(globalThis, 'window', {
        value: { location: { protocol: 'http:', origin: 'http://localhost:5050' } },
        configurable: true,
        writable: true,
      });
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
      else delete (globalThis as Record<string, unknown>).window;
      if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
      else delete (globalThis as Record<string, unknown>).localStorage;
      if (originalSessionStorage) Object.defineProperty(globalThis, 'sessionStorage', originalSessionStorage);
      else delete (globalThis as Record<string, unknown>).sessionStorage;
    });

    it('formats 6-digit pairing codes with a midpoint space and builds /join URLs', () => {
      assert.equal(formatPairingCode('482917'), '482 917');
      assert.equal(formatPairingCode('482-917'), '482 917');
      assert.equal(formatPairingCode('123'), '123');
      assert.equal(buildJoinPathUrl('https://airbridge.local:5443/'), 'https://airbridge.local:5443/join');
      assert.equal(buildJoinPathUrl('http://192.168.1.42:5050'), 'http://192.168.1.42:5050/join');
      assert.equal(buildJoinPathUrl(''), '');
    });

    it('mints 6-digit pairing codes via POST /api/office/pairing-code and handles errors', async () => {
      const seenBodies: string[] = [];
      globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
        seenBodies.push(String(init?.body || ''));
        return new Response(
          JSON.stringify({ success: true, code: '482917', expiresInMs: 300000, expiresAt: 1_700_000_300_000 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch;

      const res = await mintPairingCode({ force: true, now: 1_700_000_000_000 });
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.code, '482917');
        assert.equal(res.expiresInMs, 300000);
        assert.equal(res.expiresAt, 1_700_000_300_000);
      }
      assert.equal(seenBodies[0], '{"force":true}');

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: 'Host only' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch;

      const failed = await mintPairingCode();
      assert.equal(failed.ok, false);
      if (!failed.ok) {
        assert.equal(failed.error, 'Host only');
      }
    });

    it('sends default {} body, auth headers, and signal, and strips non-digits from 6-digit codes', async () => {
      localStorage.setItem('airbridge_device_id', 'dev_code_test');
      let capturedUrl = '';
      let capturedInit: RequestInit | undefined;
      const controller = new AbortController();
      const fixedNow = 1_700_000_000_000;

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = String(input);
        capturedInit = init;
        return new Response(
          JSON.stringify({ success: true, code: '482-917', expiresInMs: 120_000, expiresAt: fixedNow + 120_000 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch;

      const res = await mintPairingCode({ signal: controller.signal, now: fixedNow });
      assert.deepEqual(res, {
        ok: true,
        code: '482917',
        expiresInMs: 120_000,
        expiresAt: fixedNow + 120_000,
      });
      assert.equal(capturedUrl, 'http://localhost:5050/api/office/pairing-code');
      assert.equal(capturedInit?.method, 'POST');
      assert.equal(capturedInit?.body, '{}');
      assert.equal(capturedInit?.signal, controller.signal);
      const headers = capturedInit?.headers as Record<string, string>;
      assert.equal(headers['Content-Type'], 'application/json');
      assert.equal(headers['x-airbridge-device-id'], 'dev_code_test');
    });

    it('falls back to default TTL and computed expiresAt when server TTL or expiresAt is invalid', async () => {
      const fixedNow = 1_700_000_000_000;

      // Missing expiresInMs and missing expiresAt
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ code: '123456' }), { status: 200 })) as typeof fetch;
      assert.deepEqual(await mintPairingCode({ now: fixedNow }), {
        ok: true,
        code: '123456',
        expiresInMs: DEFAULT_JOIN_TICKET_TTL_MS,
        expiresAt: fixedNow + DEFAULT_JOIN_TICKET_TTL_MS,
      });

      // Invalid expiresInMs and expiresAt not after timestamp (equal and in the past)
      for (const badExpiresAt of [fixedNow, fixedNow - 1000, 'invalid', null]) {
        globalThis.fetch = (async () =>
          new Response(
            JSON.stringify({ code: '654321', expiresInMs: 90_000, expiresAt: badExpiresAt }),
            { status: 200 }
          )) as typeof fetch;
        assert.deepEqual(await mintPairingCode({ now: fixedNow }), {
          ok: true,
          code: '654321',
          expiresInMs: 90_000,
          expiresAt: fixedNow + 90_000,
        });
      }

      // Non-finite server expiresAt (represented via custom json() response)
      globalThis.fetch = (async () =>
        ({
          ok: true,
          status: 200,
          json: async () => ({ code: '111222', expiresInMs: -5, expiresAt: Number.POSITIVE_INFINITY }),
        }) as unknown as Response) as typeof fetch;
      assert.deepEqual(await mintPairingCode({ now: fixedNow }), {
        ok: true,
        code: '111222',
        expiresInMs: DEFAULT_JOIN_TICKET_TTL_MS,
        expiresAt: fixedNow + DEFAULT_JOIN_TICKET_TTL_MS,
      });
    });

    it('returns failure result for invalid pairing code payloads or malformed JSON', async () => {
      for (const payload of [
        { code: 482917 },
        { code: '12345' },
        { code: '1234567' },
        { code: 'abcdef' },
        { code: '' },
        { code: null },
        {},
      ]) {
        globalThis.fetch = (async () =>
          new Response(JSON.stringify(payload), { status: 200 })) as typeof fetch;
        const result = await mintPairingCode();
        assert.deepEqual(result, {
          ok: false,
          code: '',
          expiresInMs: 0,
          expiresAt: null,
          error: 'Invalid pairing code response',
        });
      }

      globalThis.fetch = (async () => new Response('not json', { status: 200 })) as typeof fetch;
      const malformed = await mintPairingCode();
      assert.deepEqual(malformed, {
        ok: false,
        code: '',
        expiresInMs: 0,
        expiresAt: null,
        error: 'Invalid pairing code response',
      });
    });

    it('returns failure result on HTTP status fallback, network errors, and AbortSignal aborts', async () => {
      globalThis.fetch = (async () =>
        new Response('Server error', { status: 503 })) as typeof fetch;
      const httpFallback = await mintPairingCode();
      assert.deepEqual(httpFallback, {
        ok: false,
        code: '',
        expiresInMs: 0,
        expiresAt: null,
        error: 'HTTP 503',
      });

      globalThis.fetch = (async () => {
        throw new Error('Network unreachable');
      }) as typeof fetch;
      const networkErr = await mintPairingCode();
      assert.deepEqual(networkErr, {
        ok: false,
        code: '',
        expiresInMs: 0,
        expiresAt: null,
        error: 'Network unreachable',
      });

      globalThis.fetch = (async () => {
        throw 'unexpected failure';
      }) as typeof fetch;
      const unknownErr = await mintPairingCode();
      assert.deepEqual(unknownErr, {
        ok: false,
        code: '',
        expiresInMs: 0,
        expiresAt: null,
        error: 'Network error',
      });

      const controller = new AbortController();
      controller.abort();
      globalThis.fetch = (async () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
      }) as typeof fetch;
      const aborted = await mintPairingCode({ signal: controller.signal });
      assert.deepEqual(aborted, {
        ok: false,
        code: '',
        expiresInMs: 0,
        expiresAt: null,
        error: 'Request aborted',
        aborted: true,
      });
    });
  });
});
