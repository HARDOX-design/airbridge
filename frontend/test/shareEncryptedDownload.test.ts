import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

describe('useShareEncryptedDownload HTTP response handling', () => {
  let vite: ViteDevServer;
  let shareHookMod: typeof import('../src/hooks/useShareEncryptedDownload.ts');
  let decryptHookMod: typeof import('../src/hooks/useEncryptedFileDecrypt.ts');

  before(async () => {
    vite = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'error',
    });
    shareHookMod = (await vite.ssrLoadModule(
      '/src/hooks/useShareEncryptedDownload.ts'
    )) as typeof import('../src/hooks/useShareEncryptedDownload.ts');
    decryptHookMod = (await vite.ssrLoadModule(
      '/src/hooks/useEncryptedFileDecrypt.ts'
    )) as typeof import('../src/hooks/useEncryptedFileDecrypt.ts');
  });

  after(async () => {
    await vite.close();
  });

  function createContext(overrides?: { allowUnsupportedHeader?: boolean }) {
    const calls = {
      beforeAbortOrThrow: 0,
      clearPassphrase: 0,
      unauthorized: [] as string[],
      forbidden: [] as string[],
      unavailable: [] as Array<{
        status: string;
        message: string;
        mode?: string;
        isFallback?: boolean;
      }>,
    };

    const t = (key: string, params?: Record<string, string | number>) => {
      if (params && 'status' in params) {
        return `${key}:${params.status}`;
      }
      return key;
    };

    return {
      calls,
      context: {
        locale: 'en' as const,
        metaMode: 'send' as const,
        t: t as Parameters<typeof shareHookMod.handleShareEncryptedHttpResponse>[1]['t'],
        allowUnsupportedHeader: overrides?.allowUnsupportedHeader,
        onBeforeAbortOrThrow: () => {
          calls.beforeAbortOrThrow += 1;
        },
        clearPassphrase: () => {
          calls.clearPassphrase += 1;
        },
        onUnauthorized: (message: string) => {
          calls.unauthorized.push(message);
        },
        onForbidden: (message: string) => {
          calls.forbidden.push(message);
        },
        onUnavailable: (error: {
          status: string;
          message: string;
          mode?: string;
          isFallback?: boolean;
        }) => {
          calls.unavailable.push(error);
        },
      },
    };
  }

  it('aborts on HTTP 401 without clearing passphrase', async () => {
    const { calls, context } = createContext();
    const res = new Response(null, { status: 401 });

    const outcome = await shareHookMod.handleShareEncryptedHttpResponse(res, context);

    assert.equal(outcome, decryptHookMod.DECRYPT_FETCH_ABORT);
    assert.equal(calls.beforeAbortOrThrow, 1);
    assert.equal(calls.clearPassphrase, 0);
    assert.deepEqual(calls.unauthorized, ['shareDownload.pinRequired']);
    assert.equal(calls.forbidden.length, 0);
    assert.equal(calls.unavailable.length, 0);
  });

  it('aborts on HTTP 403 and clears passphrase', async () => {
    const { calls, context } = createContext();
    const res = new Response(null, { status: 403 });

    const outcome = await shareHookMod.handleShareEncryptedHttpResponse(res, context);

    assert.equal(outcome, decryptHookMod.DECRYPT_FETCH_ABORT);
    assert.equal(calls.beforeAbortOrThrow, 1);
    assert.equal(calls.clearPassphrase, 1);
    assert.deepEqual(calls.forbidden, ['shareDownload.hostApprovalRequired']);
    assert.equal(calls.unauthorized.length, 0);
    assert.equal(calls.unavailable.length, 0);
  });

  it('aborts on HTTP 404 and maps fallback status to not_found', async () => {
    const { calls, context } = createContext();
    const res = new Response(JSON.stringify({ error: 'Not found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });

    const outcome = await shareHookMod.handleShareEncryptedHttpResponse(res, context);

    assert.equal(outcome, decryptHookMod.DECRYPT_FETCH_ABORT);
    assert.equal(calls.beforeAbortOrThrow, 1);
    assert.equal(calls.clearPassphrase, 1);
    assert.equal(calls.unavailable.length, 1);
    assert.equal(calls.unavailable[0].status, 'not_found');
    assert.equal(calls.unavailable[0].mode, 'send');
  });

  it('aborts on HTTP 410 and preserves server status payload', async () => {
    const { calls, context } = createContext();
    const res = new Response(
      JSON.stringify({ status: 'revoked', errorCode: 'SHARE_REVOKED', mode: 'send' }),
      {
        status: 410,
        headers: { 'Content-Type': 'application/json' },
      }
    );

    const outcome = await shareHookMod.handleShareEncryptedHttpResponse(res, context);

    assert.equal(outcome, decryptHookMod.DECRYPT_FETCH_ABORT);
    assert.equal(calls.beforeAbortOrThrow, 1);
    assert.equal(calls.clearPassphrase, 1);
    assert.equal(calls.unavailable.length, 1);
    assert.equal(calls.unavailable[0].status, 'revoked');
    assert.equal(calls.unavailable[0].mode, 'send');
  });

  it('returns DECRYPT_HEADER_UNSUPPORTED on HTTP 415 when allowUnsupportedHeader is enabled', async () => {
    const { calls, context } = createContext({ allowUnsupportedHeader: true });
    const res = new Response(null, { status: 415 });

    const outcome = await shareHookMod.handleShareEncryptedHttpResponse(res, context);

    assert.equal(outcome, decryptHookMod.DECRYPT_HEADER_UNSUPPORTED);
    assert.equal(calls.beforeAbortOrThrow, 0);
    assert.equal(calls.clearPassphrase, 0);
  });

  it('throws and invokes onBeforeAbortOrThrow on HTTP 415 when allowUnsupportedHeader is disabled', async () => {
    const { calls, context } = createContext({ allowUnsupportedHeader: false });
    const res = new Response(null, { status: 415 });

    await assert.rejects(
      () => shareHookMod.handleShareEncryptedHttpResponse(res, context),
      /shareDownload\.encryptedDownloadFailed:415/
    );
    assert.equal(calls.beforeAbortOrThrow, 1);
  });

  it('throws formatted status error on non-OK responses', async () => {
    const { calls, context } = createContext();
    const res = new Response(null, { status: 503 });

    await assert.rejects(
      () => shareHookMod.handleShareEncryptedHttpResponse(res, context),
      /shareDownload\.encryptedDownloadFailed:503/
    );
    assert.equal(calls.beforeAbortOrThrow, 1);
  });

  it('returns ok for successful HTTP 200 responses', async () => {
    const { calls, context } = createContext();
    const res = new Response('ok', { status: 200 });

    const outcome = await shareHookMod.handleShareEncryptedHttpResponse(res, context);

    assert.equal(outcome, 'ok');
    assert.equal(calls.beforeAbortOrThrow, 0);
    assert.equal(calls.clearPassphrase, 0);
    assert.equal(calls.unauthorized.length, 0);
    assert.equal(calls.forbidden.length, 0);
    assert.equal(calls.unavailable.length, 0);
  });

  it('resolves HTTPS recovery mode for WebCrypto ready, switch URL available, and manual guidance fallback', () => {
    assert.equal(shareHookMod.resolveShareHttpsRecoveryMode(true, null), 'none');
    assert.equal(
      shareHookMod.resolveShareHttpsRecoveryMode(true, 'https://192.168.1.10:5443/s/tok'),
      'none'
    );
    assert.equal(
      shareHookMod.resolveShareHttpsRecoveryMode(false, 'https://192.168.1.10:5443/s/tok'),
      'switch'
    );
    assert.equal(shareHookMod.resolveShareHttpsRecoveryMode(false, null), 'manual');
  });
});
