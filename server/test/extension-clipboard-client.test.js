const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const clipboardClient = require('../../extension/clipboard-client.js');

describe('extension/clipboard-client.js', () => {
  it('exports expected constants and attaches to globalThis in browser/worker scopes', () => {
    assert.equal(clipboardClient.API_BASE, 'http://localhost:5050');
    assert.equal(clipboardClient.NATIVE_HOST_NAME, 'com.airbridge.host');
    assert.equal(clipboardClient.MAX_CLIPBOARD_BYTES, 256 * 1024);

    const scriptPath = path.resolve(
      __dirname,
      '../../extension/clipboard-client.js',
    );
    const code = fs.readFileSync(scriptPath, 'utf8');
    const sandbox = { TextEncoder };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox, { filename: 'clipboard-client.js' });

    assert.ok(sandbox.AirBridgeClipboardClient);
    assert.equal(
      sandbox.AirBridgeClipboardClient.API_BASE,
      clipboardClient.API_BASE,
    );
    assert.equal(
      sandbox.AirBridgeClipboardClient.NATIVE_HOST_NAME,
      clipboardClient.NATIVE_HOST_NAME,
    );
    assert.equal(
      sandbox.AirBridgeClipboardClient.MAX_CLIPBOARD_BYTES,
      clipboardClient.MAX_CLIPBOARD_BYTES,
    );
    assert.equal(
      typeof sandbox.AirBridgeClipboardClient.sendClipboardWithAutoStart,
      'function',
    );
  });

  it('loads clipboard-client.js before popup.js with defer in popup.html', () => {
    const popupHtmlPath = path.resolve(__dirname, '../../extension/popup.html');
    const html = fs.readFileSync(popupHtmlPath, 'utf8');
    const clientIdx = html.indexOf(
      '<script defer src="clipboard-client.js"></script>',
    );
    const popupIdx = html.indexOf('<script defer src="popup.js"></script>');

    assert.ok(clientIdx >= 0, 'popup.html should load clipboard-client.js');
    assert.ok(popupIdx >= 0, 'popup.html should load popup.js');
    assert.ok(
      clientIdx < popupIdx,
      'clipboard-client.js must load before popup.js',
    );
  });

  it('supports MV3 service-worker importScripts and browser global loading', async () => {
    const extDir = path.resolve(__dirname, '../../extension');
    const clientCode = fs.readFileSync(
      path.join(extDir, 'clipboard-client.js'),
      'utf8',
    );
    const backgroundCode = fs.readFileSync(
      path.join(extDir, 'background.js'),
      'utf8',
    );
    const popupCode = fs.readFileSync(path.join(extDir, 'popup.js'), 'utf8');

    // Simulate MV3 classic service worker scope (importScripts, no module/require)
    const importedFiles = [];
    const swSandbox = {
      TextEncoder,
      setTimeout,
      clearTimeout,
      importScripts: (...files) => {
        for (const file of files) {
          importedFiles.push(file);
          const code = fs.readFileSync(path.join(extDir, file), 'utf8');
          vm.runInContext(code, swContext, { filename: file });
        }
      },
    };
    swSandbox.globalThis = swSandbox;
    const swContext = vm.createContext(swSandbox);
    vm.runInContext(backgroundCode, swContext, { filename: 'background.js' });

    assert.deepEqual(importedFiles, ['clipboard-client.js']);
    assert.ok(swSandbox.AirBridgeClipboardClient);
    await assert.rejects(
      () => swSandbox.sendTextToAirBridge('   '),
      /^Error: Clipboard text is required\.|Clipboard text is required\./,
    );
    await assert.rejects(
      () =>
        swSandbox.sendTextToAirBridge('hello', {
          fetchImpl: async () => ({
            ok: false,
            status: 500,
            json: async () => ({}),
          }),
        }),
      (err) => err.message === 'Failed to send (500)' && err.status === 500,
    );

    // Simulate browser popup scope (clipboard-client.js then popup.js, no module/require)
    const browserSandbox = { TextEncoder };
    browserSandbox.globalThis = browserSandbox;
    const browserContext = vm.createContext(browserSandbox);
    vm.runInContext(clientCode, browserContext, {
      filename: 'clipboard-client.js',
    });
    vm.runInContext(popupCode, browserContext, { filename: 'popup.js' });

    assert.deepEqual(
      { ...browserSandbox.validateClipboardText('') },
      {
        valid: false,
        error: 'Enter a link or note to send.',
      },
    );
    assert.deepEqual(
      { ...browserSandbox.validateClipboardText('a'.repeat(256 * 1024 + 1)) },
      {
        valid: false,
        error: 'Text exceeds the 256 KiB limit.',
      },
    );
    await assert.rejects(
      () =>
        browserSandbox.postClipboardPayload('hello', {
          fetchImpl: async () => ({
            ok: false,
            status: 500,
            json: async () => ({}),
          }),
        }),
      (err) => err.message === 'Could not send (500).' && err.status === 500,
    );
  });

  it('measures UTF-8 byte length and validates boundary cases', () => {
    assert.equal(clipboardClient.getUtf8ByteLength('hello'), 5);
    assert.equal(clipboardClient.getUtf8ByteLength('😀'), 4);

    assert.deepEqual(clipboardClient.validateClipboardText(''), {
      valid: false,
      error: 'Clipboard text is required.',
    });
    assert.deepEqual(clipboardClient.validateClipboardText('   \t\n '), {
      valid: false,
      error: 'Clipboard text is required.',
    });
    assert.deepEqual(clipboardClient.validateClipboardText(null), {
      valid: false,
      error: 'Clipboard text is required.',
    });

    assert.deepEqual(
      clipboardClient.validateClipboardText(
        'a'.repeat(clipboardClient.MAX_CLIPBOARD_BYTES),
      ),
      { valid: true, error: '' },
    );
    assert.deepEqual(
      clipboardClient.validateClipboardText(
        'a'.repeat(clipboardClient.MAX_CLIPBOARD_BYTES + 1),
      ),
      {
        valid: false,
        error: 'Clipboard text exceeds the 256 KiB limit.',
      },
    );

    // 64 * 1024 four-byte emoji = exact 256 KiB
    assert.deepEqual(
      clipboardClient.validateClipboardText('😀'.repeat(64 * 1024)),
      { valid: true, error: '' },
    );
    assert.deepEqual(
      clipboardClient.validateClipboardText('😀'.repeat(64 * 1024 + 1)),
      {
        valid: false,
        error: 'Clipboard text exceeds the 256 KiB limit.',
      },
    );

    assert.deepEqual(
      clipboardClient.validateClipboardText('', {
        emptyMessage: 'Custom empty',
      }),
      { valid: false, error: 'Custom empty' },
    );
    assert.deepEqual(
      clipboardClient.validateClipboardText('hello', {
        maxBytes: 4,
        tooLongMessage: 'Custom too long',
      }),
      { valid: false, error: 'Custom too long' },
    );
  });

  it('posts clipboard payloads and propagates HTTP status codes and error messages', async () => {
    const calls = [];
    const okResult = await clipboardClient.postClipboardText('hello', {
      apiBase: 'http://127.0.0.1:5050',
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, id: 'clip_1' }),
        };
      },
    });
    assert.deepEqual(okResult, { ok: true, id: 'clip_1' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://127.0.0.1:5050/api/clipboard');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.body, JSON.stringify({ text: 'hello' }));

    await assert.rejects(
      () =>
        clipboardClient.postClipboardText('hello', {
          fetchImpl: async () => ({
            ok: false,
            status: 413,
            json: async () => ({ error: 'Payload too large' }),
          }),
        }),
      (err) => err.message === 'Payload too large' && err.status === 413,
    );

    await assert.rejects(
      () =>
        clipboardClient.postClipboardText('hello', {
          fetchImpl: async () => ({
            ok: false,
            status: 502,
            json: async () => {
              throw new SyntaxError('Unexpected token');
            },
          }),
        }),
      (err) => err.message === 'Failed to send (502)' && err.status === 502,
    );

    await assert.rejects(
      () =>
        clipboardClient.postClipboardText('hello', {
          formatFallbackError: (status) => `Could not send (${status}).`,
          fetchImpl: async () => ({
            ok: false,
            status: 503,
            json: async () => ({}),
          }),
        }),
      (err) => err.message === 'Could not send (503).' && err.status === 503,
    );
  });

  it('handles native-host messaging availability, transport errors, and response checks', async () => {
    await assert.rejects(
      () =>
        clipboardClient.sendNativeHostMessage('ensureServer', {
          chromeApi: null,
        }),
      /Native host unavailable\./,
    );

    await assert.rejects(
      () =>
        clipboardClient.sendNativeHostMessage('getStatus', {
          chromeApi: {},
          unavailableMessage: 'Custom unavailable',
        }),
      /Custom unavailable/,
    );

    const transportErr = new Error('Specified native messaging host not found');
    await assert.rejects(
      () =>
        clipboardClient.sendNativeHostMessage('ensureServer', {
          chromeApi: {
            runtime: {
              sendNativeMessage: async () => {
                throw transportErr;
              },
            },
          },
        }),
      (err) => err === transportErr,
    );

    await assert.rejects(
      () =>
        clipboardClient.sendNativeHostMessage('getStatus', {
          chromeApi: {
            runtime: {
              id: 'abc123',
              sendNativeMessage: async () => {
                throw transportErr;
              },
            },
          },
          formatTransportError: (_err, api) => `Setup ${api.runtime.id}`,
        }),
      /^Error: Setup abc123$|Setup abc123/,
    );

    await assert.rejects(
      () =>
        clipboardClient.sendNativeHostMessage('ensureServer', {
          chromeApi: {
            runtime: {
              sendNativeMessage: async () => ({
                ok: false,
                error: 'Port busy',
              }),
            },
          },
        }),
      /Port busy/,
    );

    await assert.rejects(
      () =>
        clipboardClient.sendNativeHostMessage('ensureServer', {
          chromeApi: {
            runtime: {
              sendNativeMessage: async () => ({ ok: false }),
            },
          },
          fallbackErrorMessage: 'Could not start AirBridge server.',
        }),
      /Could not start AirBridge server\./,
    );

    const received = [];
    const okRes = await clipboardClient.sendNativeHostMessage('ensureServer', {
      chromeApi: {
        runtime: {
          sendNativeMessage: async (host, payload) => {
            received.push({ host, payload });
            return { ok: true, running: true };
          },
        },
      },
    });
    assert.deepEqual(okRes, { ok: true, running: true });
    assert.deepEqual(received, [
      { host: 'com.airbridge.host', payload: { action: 'ensureServer' } },
    ]);
  });

  it('orchestrates validation, HTTP error passthrough, and single-retry auto-start', async () => {
    let fetchCalls = 0;
    await assert.rejects(
      () =>
        clipboardClient.sendClipboardWithAutoStart('   ', {
          fetchImpl: async () => {
            fetchCalls += 1;
            return { ok: true, json: async () => ({}) };
          },
        }),
      /Clipboard text is required\./,
    );
    assert.equal(fetchCalls, 0);

    // Immediate success
    const direct = await clipboardClient.sendClipboardWithAutoStart('note', {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
      }),
    });
    assert.deepEqual(direct, { data: { ok: true }, startedServer: false });

    // HTTP status error does not trigger onStartingServer or ensureServer
    let startingCalled = 0;
    let ensureCalled = 0;
    await assert.rejects(
      () =>
        clipboardClient.sendClipboardWithAutoStart('note', {
          fetchImpl: async () => ({
            ok: false,
            status: 400,
            json: async () => ({ error: 'Bad request' }),
          }),
          onStartingServer: () => {
            startingCalled += 1;
          },
          ensureServer: async () => {
            ensureCalled += 1;
          },
        }),
      (err) => err.message === 'Bad request' && err.status === 400,
    );
    assert.equal(startingCalled, 0);
    assert.equal(ensureCalled, 0);

    // Network failure without ensureServer throws default offline message
    await assert.rejects(
      () =>
        clipboardClient.sendClipboardWithAutoStart('note', {
          fetchImpl: async () => {
            throw new TypeError('fetch failed');
          },
        }),
      /AirBridge server is offline\./,
    );

    // Network failure triggers onStartingServer, ensureServer, and retries exactly once
    const events = [];
    let attempt = 0;
    const retried = await clipboardClient.sendClipboardWithAutoStart('note', {
      fetchImpl: async () => {
        attempt += 1;
        events.push(`fetch:${attempt}`);
        if (attempt === 1) {
          throw new TypeError('fetch failed');
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, attempt }),
        };
      },
      onStartingServer: () => {
        events.push('starting');
      },
      ensureServer: async () => {
        events.push('ensure');
      },
    });
    assert.deepEqual(retried, {
      data: { ok: true, attempt: 2 },
      startedServer: true,
    });
    assert.deepEqual(events, ['fetch:1', 'starting', 'ensure', 'fetch:2']);

    // Retry failure stops after 2 total fetch attempts
    let retryFailAttempts = 0;
    let retryEnsureCalls = 0;
    await assert.rejects(
      () =>
        clipboardClient.sendClipboardWithAutoStart('note', {
          fetchImpl: async () => {
            retryFailAttempts += 1;
            throw new TypeError(`fetch failed #${retryFailAttempts}`);
          },
          ensureServer: async () => {
            retryEnsureCalls += 1;
          },
        }),
      /fetch failed #2/,
    );
    assert.equal(retryFailAttempts, 2);
    assert.equal(retryEnsureCalls, 1);
  });
});
