import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import { requestHostAction } from '../src/utils/hostActions.ts';

describe('hostActions shared helper and host-only Finder gating', () => {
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
  it('returns parsed data on 2xx responses', async () => {
    const mockFetch = (async () =>
      new Response(JSON.stringify({ success: true, platform: 'macos' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    const res = await requestHostAction(
      '/api/open-in-finder',
      { filename: 'report.pdf' },
      {
        fallbackError: 'Failed to reveal',
        networkError: 'Network failure',
        fetchImpl: mockFetch,
        headers: { 'Content-Type': 'application/json' },
      }
    );
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.deepEqual(res.data, { success: true, platform: 'macos' });
  });

  it('surfaces parsed server JSON error messages for 403 and other non-2xx responses', async () => {
    const forbiddenFetch = (async () =>
      new Response(
        JSON.stringify({ error: 'Only the host machine can reveal files in local file manager' }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    const res403 = await requestHostAction(
      '/api/open-in-finder',
      {},
      {
        forbiddenError: 'Fallback 403',
        fallbackError: 'Fallback error',
        networkError: 'Network error',
        fetchImpl: forbiddenFetch,
        headers: {},
      }
    );
    assert.equal(res403.ok, false);
    assert.equal(res403.status, 403);
    assert.equal(res403.error, 'Only the host machine can reveal files in local file manager');

    const nonJson403 = (async () => new Response('Forbidden', { status: 403 })) as typeof fetch;
    const resFallback403 = await requestHostAction(
      '/api/open-url',
      { url: 'https://example.com' },
      {
        forbiddenError: 'Only Mac can open URLs',
        fallbackError: 'Failed to open',
        networkError: 'Network error',
        fetchImpl: nonJson403,
        headers: {},
      }
    );
    assert.equal(resFallback403.ok, false);
    assert.equal(resFallback403.error, 'Only Mac can open URLs');

    const nonJson500 = (async () => new Response('Internal Error', { status: 500 })) as typeof fetch;
    const res500 = await requestHostAction(
      '/api/open-in-finder',
      {},
      {
        fallbackError: 'Failed to reveal in Finder',
        networkError: 'Network error',
        fetchImpl: nonJson500,
        headers: {},
      }
    );
    assert.equal(res500.ok, false);
    assert.equal(res500.status, 500);
    assert.equal(res500.error, 'Failed to reveal in Finder');
  });

  it('returns networkError when fetch throws', async () => {
    const throwingFetch = (async () => {
      throw new Error('offline');
    }) as typeof fetch;

    const res = await requestHostAction(
      '/api/open-in-finder',
      {},
      {
        fallbackError: 'Failed to reveal',
        networkError: 'Failed to open file manager',
        fetchImpl: throwingFetch,
        headers: {},
      }
    );
    assert.deepEqual(res, {
      ok: false,
      status: 0,
      error: 'Failed to open file manager',
    });
  });

  it('gates header and row Finder/Explorer buttons on serverInfo?.isHost and preserves Grid View thumbnail auth', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const fileTransferSrc = fs.readFileSync(
      path.resolve(testDir, '../src/components/FileTransfer.tsx'),
      'utf8'
    );
    const clipboardSrc = fs.readFileSync(
      path.resolve(testDir, '../src/components/UniversalClipboard.tsx'),
      'utf8'
    );
    const remoteToolsSrc = fs.readFileSync(
      path.resolve(testDir, '../src/components/DeviceRemoteTools.tsx'),
      'utf8'
    );
    const peerChatSrc = fs.readFileSync(
      path.resolve(testDir, '../src/components/PeerChat.tsx'),
      'utf8'
    );

    assert.ok(
      fileTransferSrc.includes('serverInfo?.isHost && (isMac || isWindows || serverInfo?.isWindows)'),
      'FileTransfer must gate Finder/Explorer controls behind serverInfo?.isHost'
    );
    assert.ok(
      fileTransferSrc.includes("requestHostAction(\n      '/api/open-in-finder'"),
      'FileTransfer must route /api/open-in-finder through requestHostAction'
    );
    for (const [name, src] of [
      ['UniversalClipboard', clipboardSrc],
      ['DeviceRemoteTools', remoteToolsSrc],
      ['PeerChat', peerChatSrc],
    ] as const) {
      assert.ok(
        src.includes("requestHostAction(\n      '/api/open-url'"),
        `${name} must route /api/open-url through requestHostAction`
      );
      assert.ok(
        src.includes("isCapabilitySupported(serverInfo?.capabilities, 'openUrl')"),
        `${name} must gate host open-url controls on capabilities.openUrl`
      );
      assert.ok(
        src.includes("unavailableError: t('errors.featureUnavailable')"),
        `${name} must pass localized errors.featureUnavailable for HTTP 501 responses`
      );
    }
    // Guardrail: PR #171 Grid View thumbnail logic must remain intact
    assert.ok(fileTransferSrc.includes('appendAuthQueryParams(serverUrl(file.path))'));
    assert.ok(fileTransferSrc.includes('buildGridThumbnailPath('));
    assert.ok(fileTransferSrc.includes('canFallbackToRawThumbnail('));
  });
});
