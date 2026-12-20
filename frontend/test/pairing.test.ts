import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  appendJoinTicket,
  buildPairingBaseUrl,
  formatNetworkIpOptionLabel,
  formatPairingQrLabel,
  mintJoinTicket,
  resolveActiveIp,
  resolveDefaultAddressMode,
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
    it('formats accessible label with or without a URL', () => {
      assert.equal(
        formatPairingQrLabel('http://192.168.1.42:5050/?ticket=abc'),
        'QR code to connect to AirBridge at http://192.168.1.42:5050/?ticket=abc'
      );
      assert.equal(formatPairingQrLabel(''), 'QR code to connect to AirBridge');
      assert.equal(formatPairingQrLabel(), 'QR code to connect to AirBridge');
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

    it('posts to /api/office/join-ticket with auth headers and signal and returns string ticket', async () => {
      let capturedUrl = '';
      let capturedInit: RequestInit | undefined;
      const controller = new AbortController();

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = String(input);
        capturedInit = init;
        return new Response(JSON.stringify({ ticket: 'ticket_xyz_123' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;

      const ticket = await mintJoinTicket(controller.signal);

      assert.equal(ticket, 'ticket_xyz_123');
      assert.equal(capturedUrl, 'http://localhost:5050/api/office/join-ticket');
      assert.equal(capturedInit?.method, 'POST');
      assert.equal(capturedInit?.signal, controller.signal);
      const headers = capturedInit?.headers as Record<string, string>;
      assert.equal(headers['Content-Type'], 'application/json');
      assert.equal(headers['x-airbridge-device-id'], 'dev_pair_test');
    });

    it('returns empty string for non-string ticket payloads or malformed JSON', async () => {
      for (const payload of [{ ticket: 12345 }, { ticket: true }, { ticket: null }, { ticket: {} }, {}]) {
        globalThis.fetch = (async () =>
          new Response(JSON.stringify(payload), { status: 200 })) as typeof fetch;
        assert.equal(await mintJoinTicket(), '');
      }

      globalThis.fetch = (async () => new Response('not json', { status: 200 })) as typeof fetch;
      assert.equal(await mintJoinTicket(), '');
    });

    it('returns empty string on non-OK HTTP responses and network/abort errors', async () => {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ ticket: 'should_ignore' }), { status: 403 })) as typeof fetch;
      assert.equal(await mintJoinTicket(), '');

      globalThis.fetch = (async () => {
        throw new Error('Network unreachable');
      }) as typeof fetch;
      assert.equal(await mintJoinTicket(), '');
    });
  });
});
