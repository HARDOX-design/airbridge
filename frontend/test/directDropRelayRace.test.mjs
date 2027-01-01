import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const SCREENSHOT_DIR = process.env.DIRECT_DROP_RELAY_SCREENSHOT_DIR || '';

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge DirectDropManager Live Relay Race Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@direct-drop-relay-race-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';
import { DirectDropManager } from '/src/components/DirectDropManager.tsx';

window.__toasts = [];
window.__signals = [];
window.__uploads = [];
window.__declines = [];
window.__savedBlobs = [];
window.__nativeDownloads = [];
window.__downloadHandlers = new Map();
let offerCounter = 0;

const OriginalCreateObjectURL = URL.createObjectURL.bind(URL);
URL.createObjectURL = (obj) => {
  if (obj instanceof Blob) {
    window.__savedBlobs.push(obj);
  }
  return OriginalCreateObjectURL(obj);
};

const OriginalAnchorClick = HTMLAnchorElement.prototype.click;
HTMLAnchorElement.prototype.click = function () {
  if (this.href && this.href.includes('/api/direct-pipe/') && this.href.includes('/download')) {
    window.__nativeDownloads.push({ href: this.href, download: this.download });
    return;
  }
  return OriginalAnchorClick.call(this);
};

const OriginalFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input.url;
  const downloadMatch = /\\/api\\/direct-pipe\\/([^/?]+)\\/download/.exec(url);
  if (downloadMatch) {
    const pipeId = decodeURIComponent(downloadMatch[1]);
    const handler = window.__downloadHandlers.get(pipeId);
    if (handler) {
      return handler(init);
    }
  }
  if (url.includes('/api/direct-pipe/offer')) {
    offerCounter += 1;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const pipeId = 'pipe-race-' + offerCounter;
    return new Response(
      JSON.stringify({
        offer: {
          pipeId,
          senderId: 'peer-local',
          senderName: body.senderName || 'Test MacBook',
          targetId: body.targetId || 'peer-mobile',
          filename: body.filename || 'file.bin',
          size: body.size || 0,
          contentType: body.contentType || 'application/octet-stream',
          expiresAt: Date.now() + 60000,
          batchId: body.batchId,
          batchIndex: body.batchIndex,
          batchTotal: body.batchTotal,
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }
  if (url.includes('/api/direct-pipe/') && url.includes('/decline')) {
    window.__declines.push(url);
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return OriginalFetch(input, init);
};

class ControlledXHR {
  constructor() {
    this.upload = { onprogress: null };
    this.onload = null;
    this.onerror = null;
    this.onabort = null;
    this.status = 0;
    this.headers = {};
    this.aborted = false;
    this.settled = false;
    this.url = '';
    this.pipeId = '';
    this.filename = '';
    this.size = 0;
  }
  open(_method, url) {
    this.url = url;
    const match = /\\/api\\/direct-pipe\\/([^/]+)\\/upload/.exec(url);
    this.pipeId = match ? decodeURIComponent(match[1]) : '';
  }
  setRequestHeader(k, v) {
    this.headers[k] = v;
  }
  send(file) {
    this.filename = file?.name || '';
    this.size = file?.size || 0;
    window.__uploads.push(this);
  }
  complete(status = 200) {
    if (this.settled) return;
    this.settled = true;
    this.status = status;
    this.onload?.();
  }
  abort() {
    if (this.settled) return;
    this.settled = true;
    this.aborted = true;
    this.onabort?.();
  }
}
window.XMLHttpRequest = ControlledXHR;

window.__dispatchDirectEvent = (detail) => {
  window.dispatchEvent(new CustomEvent('airbridge_direct_event', { detail }));
};

let nonceCounter = 0;

window.__resetHarness = () => {
  window.__toasts = [];
  window.__signals = [];
  window.__uploads = [];
  window.__declines = [];
  window.__savedBlobs = [];
  window.__nativeDownloads = [];
  window.__downloadHandlers.clear();
  offerCounter = 0;
};

function RelayRaceHarness() {
  const [pendingSend, setPendingSend] = useState(null);
  const [composerRequest, setComposerRequest] = useState(null);

  useEffect(() => {
    window.__startPendingSend = (peerId, peerName, fileSpecs) => {
      nonceCounter += 1;
      const files = fileSpecs.map((spec) => {
        const buf = new Uint8Array(spec.size);
        return new File([buf], spec.name, { type: spec.type || 'application/octet-stream' });
      });
      setPendingSend({ peerId, peerName, files, nonce: nonceCounter });
    };
    window.__openBatchComposer = (peerId, peerName, fileSpecs) => {
      nonceCounter += 1;
      const items = fileSpecs.map((spec) => {
        const buf = new Uint8Array(spec.size);
        return {
          file: new File([buf], spec.name, { type: spec.type || 'application/octet-stream' }),
          relativePath: spec.name,
        };
      });
      setComposerRequest({ peerId, peerName, items, nonce: nonceCounter });
    };
    return () => {
      delete window.__startPendingSend;
      delete window.__openBatchComposer;
    };
  }, []);

  return React.createElement(
    React.StrictMode,
    null,
    React.createElement(
      LazyMotion,
      { features: domAnimation, strict: true },
      React.createElement(
        'main',
        {
          className: 'min-h-screen p-6',
          style: { background: 'var(--surface)', color: 'var(--text-primary)' },
        },
        React.createElement('h1', { className: 'sr-only' }, 'Direct Drop Live Relay Race Harness'),
        React.createElement(DirectDropManager, {
          myDeviceName: 'Test MacBook',
          sendDirectSignal: (targetId, signal) => {
            window.__signals.push({ targetId, signal });
            if (signal.kind === 'invite' && window.__autoAcceptMobile !== false) {
              window.setTimeout(() => {
                window.__dispatchDirectEvent({
                  type: 'direct_signal',
                  fromId: targetId,
                  fromName: 'Pixel 9',
                  signal: {
                    kind: 'accept',
                    sessionId: signal.sessionId,
                    mobile: true,
                  },
                });
              }, 20);
            }
            return true;
          },
          pendingSend,
          onClearPendingSend: () => setPendingSend(null),
          composerRequest,
          onClearComposerRequest: () => setComposerRequest(null),
          showToast: (msg, type) => {
            window.__toasts.push({ msg, type });
          },
        })
      )
    )
  );
}

loadLocaleCatalog('en').then(() => {
  createRoot(document.getElementById('root')).render(React.createElement(RelayRaceHarness));
});
`;

async function startHarnessServer() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'error',
    server: { port: 0, host: '127.0.0.1' },
    plugins: [
      {
        name: 'direct-drop-relay-race-harness',
        resolveId(id) {
          if (id === '/@direct-drop-relay-race-harness') return '\0direct-drop-relay-race-harness';
          return null;
        },
        load(id) {
          if (id === '\0direct-drop-relay-race-harness') return HARNESS_ENTRY;
          return null;
        },
        configureServer(viteServer) {
          viteServer.middlewares.use(async (req, res, next) => {
            if (req.url?.startsWith('/direct-drop-relay-race.html')) {
              const html = await viteServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(html);
              return;
            }
            if (req.url?.startsWith('/api/direct-pipe/')) {
              res.statusCode = 200;
              res.setHeader('Content-Type', 'application/octet-stream');
              res.end('');
              return;
            }
            next();
          });
        },
      },
    ],
  });
  await server.listen();
  const addr = server.httpServer.address();
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  try {
    const bundled = chromium.executablePath();
    if (bundled && fs.existsSync(bundled)) {
      return bundled;
    }
  } catch {
    // Fall through to system browsers
  }
  for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function maybeScreenshot(page, filename) {
  if (!SCREENSHOT_DIR) return;
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, filename) });
}

async function runTests(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    acceptDownloads: false,
  });

  try {
    const page = await context.newPage();
    await page.route('**/api/direct-pipe/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/octet-stream', body: '' });
    });

    await page.goto(`${baseUrl}/direct-drop-relay-race.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window.__startPendingSend === 'function');

    const dialog = page.locator('[role="dialog"]');
    const statusRegion = dialog.locator('[data-testid="direct-drop-status"]');

    // -------------------------------------------------------------------------
    // 1. 3-file Live Relay batch where direct_pipe_done arrives BEFORE xhr.onload
    // -------------------------------------------------------------------------
    console.log('1. Testing 3-file Live Relay batch with direct_pipe_done before xhr.onload...');
    await page.evaluate(() => {
      window.__resetHarness();
      window.__autoAcceptMobile = true;
      window.__startPendingSend('peer-mobile', 'Pixel 9', [
        { name: 'batch-1.bin', size: 1024 * 128, type: 'application/octet-stream' },
        { name: 'batch-2.bin', size: 1024 * 256, type: 'application/octet-stream' },
        { name: 'batch-3.bin', size: 1024 * 512, type: 'application/octet-stream' },
      ]);
    });

    const batchSpeeds = [25 * 1024 * 1024, 30 * 1024 * 1024, 42 * 1024 * 1024];
    for (let i = 0; i < 3; i += 1) {
      await page.waitForFunction((expectedCount) => window.__uploads.length === expectedCount, i + 1, {
        timeout: 5000,
      });
      await dialog.waitFor({ state: 'visible', timeout: 5000 });
      await page.waitForTimeout(30);

      // Dispatch direct_pipe_done BEFORE xhr.onload settles
      const uploadMeta = await page.evaluate(
        ({ idx, speedBps }) => {
          const xhr = window.__uploads[idx];
          window.__dispatchDirectEvent({
            type: 'direct_pipe_done',
            pipeId: xhr.pipeId,
            transferred: xhr.size,
            total: xhr.size,
            speedBps,
          });
          return { pipeId: xhr.pipeId, filename: xhr.filename, aborted: xhr.aborted };
        },
        { idx: i, speedBps: batchSpeeds[i] }
      );
      assert.equal(uploadMeta.filename, `batch-${i + 1}.bin`);
      assert.equal(uploadMeta.aborted, false, `Upload #${i + 1} must not be aborted immediately`);

      // Wait briefly so any erroneous COMPLETE -> teardown effect would have fired
      await page.waitForTimeout(60);

      const postRaceState = await page.evaluate((idx) => {
        const xhr = window.__uploads[idx];
        return {
          aborted: xhr.aborted,
          toasts: window.__toasts.slice(),
          statusText: document.querySelector('[data-testid="direct-drop-status"]')?.textContent || '',
        };
      }, i);
      assert.equal(postRaceState.aborted, false, `Upload #${i + 1} must stay active after direct_pipe_done`);
      assert.equal(postRaceState.toasts.length, 0, `No completion toast before xhr.onload on file #${i + 1}`);
      assert.match(
        postRaceState.statusText,
        new RegExp(`Live Relay \\(native speed\\).*${i + 1}/3`),
        `Sender must remain in transferring_pipe for file ${i + 1}/3`
      );

      // Now settle xhr.onload with HTTP 200
      await page.evaluate((idx) => {
        window.__uploads[idx].complete(200);
      }, i);
    }

    // Verify final completed state and single batch toast
    await page.waitForFunction(
      () => {
        const text = document.querySelector('[data-testid="direct-drop-status"]')?.textContent || '';
        return text.includes('Complete') && text.includes('3/3');
      },
      undefined,
      { timeout: 5000 }
    );

    const batchSummary = await page.evaluate(() => ({
      filenames: window.__uploads.map((u) => u.filename),
      anyAborted: window.__uploads.some((u) => u.aborted),
      toasts: window.__toasts.slice(),
      dialogText: document.querySelector('[role="dialog"]')?.textContent || '',
    }));

    assert.deepEqual(batchSummary.filenames, ['batch-1.bin', 'batch-2.bin', 'batch-3.bin']);
    assert.equal(batchSummary.anyAborted, false);
    assert.equal(batchSummary.toasts.length, 1, 'Expected exactly one completion toast after final batch file');
    assert.equal(batchSummary.toasts[0].type, 'success');
    assert.match(batchSummary.toasts[0].msg, /3 files.*Live Relay/i);
    assert.match(batchSummary.dialogText, /42\.0 MB\/s/, 'Final modal must preserve server-reported speed');

    await maybeScreenshot(page, 'direct-drop-batch-complete.png');

    // Close modal before next test
    await dialog.getByRole('button', { name: 'Done' }).click();
    await dialog.waitFor({ state: 'detached' });

    // -------------------------------------------------------------------------
    // 2. Single-file Live Relay transfer with direct_pipe_done before xhr.onload
    // -------------------------------------------------------------------------
    console.log('2. Testing single-file Live Relay with direct_pipe_done before xhr.onload...');
    await page.evaluate(() => {
      window.__resetHarness();
      window.__startPendingSend('peer-mobile', 'Pixel 9', [
        { name: 'solo-video.mp4', size: 1024 * 640, type: 'video/mp4' },
      ]);
    });

    await page.waitForFunction(() => window.__uploads.length === 1, undefined, { timeout: 5000 });
    await page.waitForTimeout(30);

    await page.evaluate(() => {
      const xhr = window.__uploads[0];
      window.__dispatchDirectEvent({
        type: 'direct_pipe_done',
        pipeId: xhr.pipeId,
        transferred: xhr.size,
        total: xhr.size,
        speedBps: 18.5 * 1024 * 1024,
      });
    });

    await page.waitForTimeout(60);
    const singleBeforeLoad = await page.evaluate(() => ({
      aborted: window.__uploads[0].aborted,
      statusText: document.querySelector('[data-testid="direct-drop-status"]')?.textContent || '',
      toasts: window.__toasts.slice(),
    }));
    assert.equal(singleBeforeLoad.aborted, false);
    assert.match(singleBeforeLoad.statusText, /Live Relay \(native speed\)/);
    assert.equal(singleBeforeLoad.toasts.length, 0);

    await page.evaluate(() => {
      window.__uploads[0].complete(200);
    });

    await page.waitForFunction(
      () => (document.querySelector('[data-testid="direct-drop-status"]')?.textContent || '').trim() === 'Complete',
      undefined,
      { timeout: 5000 }
    );

    const singleSummary = await page.evaluate(() => ({
      toasts: window.__toasts.slice(),
      dialogText: document.querySelector('[role="dialog"]')?.textContent || '',
    }));
    assert.equal(singleSummary.toasts.length, 1);
    assert.equal(singleSummary.toasts[0].type, 'success');
    assert.match(singleSummary.toasts[0].msg, /solo-video\.mp4.*Live Relay/i);
    assert.match(singleSummary.dialogText, /18\.5 MB\/s/);

    await maybeScreenshot(page, 'direct-drop-single-complete.png');

    await dialog.getByRole('button', { name: 'Done' }).click();
    await dialog.waitFor({ state: 'detached' });

    // -------------------------------------------------------------------------
    // 3. Receiver Live Relay native download completes on direct_pipe_done
    // -------------------------------------------------------------------------
    console.log('3. Testing receiver Live Relay native download completion on direct_pipe_done...');
    await page.evaluate(() => {
      window.__resetHarness();
      window.__origEstimate = navigator.storage?.estimate?.bind(navigator.storage);
      if (navigator.storage) {
        Object.defineProperty(navigator.storage, 'estimate', {
          configurable: true,
          value: async () => ({ quota: 1024 * 1024, usage: 1024 * 1024 }),
        });
      }
      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        offer: {
          pipeId: 'pipe-recv-1',
          senderId: 'peer-alice',
          senderName: 'Alice MacBook',
          targetId: 'peer-local',
          filename: 'incoming-archive.zip',
          size: 5 * 1024 * 1024,
          contentType: 'application/zip',
          expiresAt: Date.now() + 60000,
        },
      });
    });

    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.getByRole('button', { name: 'Accept' }).click();
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="direct-drop-status"]')?.textContent || '').includes('Live Relay (native speed)'),
      undefined,
      { timeout: 5000 }
    );
    await page.waitForFunction(() => window.__nativeDownloads.length === 1, undefined, { timeout: 5000 });

    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_done',
        pipeId: 'pipe-recv-1',
        transferred: 5 * 1024 * 1024,
        total: 5 * 1024 * 1024,
        speedBps: 21 * 1024 * 1024,
      });
    });

    await page.waitForFunction(
      () => (document.querySelector('[data-testid="direct-drop-status"]')?.textContent || '').trim() === 'Complete',
      undefined,
      { timeout: 5000 }
    );
    const recvDialogText = await dialog.textContent();
    assert.match(recvDialogText || '', /21\.0 MB\/s/);

    await page.evaluate(() => {
      if (navigator.storage && window.__origEstimate) {
        Object.defineProperty(navigator.storage, 'estimate', {
          configurable: true,
          value: window.__origEstimate,
        });
      }
    });

    await dialog.getByRole('button', { name: 'Done' }).click();
    await dialog.waitFor({ state: 'detached' });

    // -------------------------------------------------------------------------
    // 4. User cancel during active Live Relay upload aborts XHR and clears queue
    // -------------------------------------------------------------------------
    console.log('4. Testing user cancel during active multi-file Live Relay upload...');
    await page.evaluate(() => {
      window.__resetHarness();
      window.__startPendingSend('peer-mobile', 'Pixel 9', [
        { name: 'cancel-1.bin', size: 1024 * 128, type: 'application/octet-stream' },
        { name: 'cancel-2.bin', size: 1024 * 128, type: 'application/octet-stream' },
        { name: 'cancel-3.bin', size: 1024 * 128, type: 'application/octet-stream' },
      ]);
    });

    await page.waitForFunction(() => window.__uploads.length === 1, undefined, { timeout: 5000 });
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    assert.match((await statusRegion.textContent()) || '', /Live Relay \(native speed\)/);

    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached', timeout: 5000 });

    // Wait longer than QUEUE_ADVANCE_DELAY_MS (250ms) to confirm remaining files are never started
    await page.waitForTimeout(400);

    const cancelSummary = await page.evaluate(() => ({
      uploadCount: window.__uploads.length,
      firstAborted: window.__uploads[0]?.aborted,
      inviteCount: window.__signals.filter((s) => s.signal.kind === 'invite').length,
      toasts: window.__toasts.slice(),
      declines: window.__declines.slice(),
    }));
    assert.equal(cancelSummary.uploadCount, 1);
    assert.equal(cancelSummary.firstAborted, true, 'User cancel must abort active XHR');
    assert.equal(cancelSummary.inviteCount, 1, 'User cancel must clear queueRef so file 2 is never invited');
    assert.equal(cancelSummary.toasts.length, 0, 'User cancel must not show completion toast');
    assert.equal(cancelSummary.declines.length, 1, 'User cancel must notify server decline endpoint');

    // -------------------------------------------------------------------------
    // 5. Untrusted single-file Direct Pipe staged pause & resume completes with full integrity
    // -------------------------------------------------------------------------
    console.log('5. Testing untrusted single-file Direct Pipe staged pause & resume...');
    await page.evaluate(() => {
      window.__resetHarness();
      const totalSize = 16384;
      const firstHalf = new Uint8Array(8192).fill(0x41);
      const secondHalf = new Uint8Array(8192).fill(0x42);
      window.__stagedChunkSent = false;

      window.__downloadHandlers.set('pipe-staged-1', (init) => {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(firstHalf);
            window.__stagedChunkSent = true;
            init?.signal?.addEventListener('abort', () => {
              try {
                controller.error(new DOMException('Aborted', 'AbortError'));
              } catch {
                // ignore
              }
            });
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        });
      });

      window.__downloadHandlers.set('pipe-staged-2', () => {
        return new Response(secondHalf, {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-AirBridge-Start-Offset': '8192',
          },
        });
      });

      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        offer: {
          pipeId: 'pipe-staged-1',
          senderId: 'peer-untrusted',
          senderName: 'Untrusted Laptop',
          targetId: 'peer-local',
          filename: 'staged-resume.bin',
          size: totalSize,
          contentType: 'application/octet-stream',
          expiresAt: Date.now() + 60000,
        },
      });
    });

    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.getByRole('button', { name: 'Accept' }).click();
    await page.waitForFunction(() => window.__stagedChunkSent === true, undefined, { timeout: 5000 });
    // Give OPFS/IDB appendChunk a brief moment to commit the first 8192 bytes
    await page.waitForTimeout(150);

    await dialog.getByRole('button', { name: 'Pause' }).click();
    await page.waitForFunction(
      () => window.__signals.some((s) => s.signal.kind === 'pause'),
      undefined,
      { timeout: 5000 }
    );
    const pauseSig = await page.evaluate(() => window.__signals.find((s) => s.signal.kind === 'pause'));
    assert.equal(pauseSig.signal.offset, 8192, 'Pause must report exact staged byte offset');

    await dialog.getByRole('button', { name: 'Resume' }).click();
    await page.waitForFunction(
      () => window.__signals.some((s) => s.signal.kind === 'resume'),
      undefined,
      { timeout: 5000 }
    );
    const resumeSig = await page.evaluate(() => window.__signals.find((s) => s.signal.kind === 'resume'));
    assert.equal(resumeSig.signal.offset, 8192, 'Resume must report exact staged byte offset');

    // Sender emits resumed offer from the same untrusted peer while receiver is in transferring_pipe
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        offer: {
          pipeId: 'pipe-staged-2',
          senderId: 'peer-untrusted',
          senderName: 'Untrusted Laptop',
          targetId: 'peer-local',
          filename: 'staged-resume.bin',
          size: 16384,
          startOffset: 8192,
          contentType: 'application/octet-stream',
          expiresAt: Date.now() + 60000,
        },
      });
    });

    // Must complete WITHOUT re-prompting (no Accept button) and save a full 16384-byte verified file
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="direct-drop-status"]')?.textContent || '').trim() === 'Complete',
      undefined,
      { timeout: 5000 }
    );
    const stagedResult = await page.evaluate(async () => {
      const blob = window.__savedBlobs[0];
      const bytes = blob ? new Uint8Array(await blob.arrayBuffer()) : new Uint8Array(0);
      return {
        savedCount: window.__savedBlobs.length,
        size: bytes.byteLength,
        firstByte: bytes[0],
        midByte: bytes[8191],
        secondHalfStart: bytes[8192],
        lastByte: bytes[bytes.byteLength - 1],
      };
    });
    assert.equal(stagedResult.savedCount, 1);
    assert.equal(stagedResult.size, 16384);
    assert.equal(stagedResult.firstByte, 0x41);
    assert.equal(stagedResult.midByte, 0x41);
    assert.equal(stagedResult.secondHalfStart, 0x42);
    assert.equal(stagedResult.lastByte, 0x42);

    await maybeScreenshot(page, 'direct-drop-staged-resume-complete.png');
    await dialog.getByRole('button', { name: 'Done' }).click();
    await dialog.waitFor({ state: 'detached' });

    // -------------------------------------------------------------------------
    // 6. Browser offline and online events auto-pause and auto-resume staged Direct Pipe
    // -------------------------------------------------------------------------
    console.log('6. Testing browser offline/online auto-pause and auto-resume...');
    await page.evaluate(() => {
      window.__resetHarness();
      const part1 = new Uint8Array(4096).fill(0x55);
      const part2 = new Uint8Array(4096).fill(0x66);
      window.__offlinePartSent = false;

      window.__downloadHandlers.set('pipe-net-1', (init) => {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(part1);
            window.__offlinePartSent = true;
            init?.signal?.addEventListener('abort', () => {
              try {
                controller.error(new DOMException('Aborted', 'AbortError'));
              } catch {
                // ignore
              }
            });
          },
        });
        return new Response(stream, { status: 200 });
      });

      window.__downloadHandlers.set('pipe-net-2', () => {
        return new Response(part2, {
          status: 200,
          headers: { 'X-AirBridge-Start-Offset': '4096' },
        });
      });

      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        offer: {
          pipeId: 'pipe-net-1',
          senderId: 'peer-net',
          senderName: 'Network Peer',
          targetId: 'peer-local',
          filename: 'offline-recovery.bin',
          size: 8192,
          contentType: 'application/octet-stream',
          expiresAt: Date.now() + 60000,
        },
      });
    });

    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.getByRole('button', { name: 'Accept' }).click();
    await page.waitForFunction(() => window.__offlinePartSent === true, undefined, { timeout: 5000 });
    await page.waitForTimeout(150);

    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await page.waitForFunction(
      () => window.__signals.some((s) => s.signal.kind === 'pause' && s.signal.reason === 'offline'),
      undefined,
      { timeout: 5000 }
    );
    const offlinePause = await page.evaluate(() =>
      window.__signals.find((s) => s.signal.kind === 'pause' && s.signal.reason === 'offline')
    );
    assert.equal(offlinePause.signal.offset, 4096);

    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForFunction(
      () => window.__signals.some((s) => s.signal.kind === 'resume'),
      undefined,
      { timeout: 5000 }
    );
    const onlineResume = await page.evaluate(() => window.__signals.find((s) => s.signal.kind === 'resume'));
    assert.equal(onlineResume.signal.offset, 4096);

    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        offer: {
          pipeId: 'pipe-net-2',
          senderId: 'peer-net',
          senderName: 'Network Peer',
          targetId: 'peer-local',
          filename: 'offline-recovery.bin',
          size: 8192,
          startOffset: 4096,
          contentType: 'application/octet-stream',
          expiresAt: Date.now() + 60000,
        },
      });
    });

    await page.waitForFunction(
      () => (document.querySelector('[data-testid="direct-drop-status"]')?.textContent || '').trim() === 'Complete',
      undefined,
      { timeout: 5000 }
    );
    const netBlobSize = await page.evaluate(() => window.__savedBlobs[0]?.size ?? 0);
    assert.equal(netBlobSize, 8192);

    await dialog.getByRole('button', { name: 'Done' }).click();
    await dialog.waitFor({ state: 'detached' });

    // -------------------------------------------------------------------------
    // 7. Unavailable persistent staging falls back to native download and reports offset: 0
    // -------------------------------------------------------------------------
    console.log('7. Testing native fallback with offset: 0 when persistent staging is unavailable...');
    await page.evaluate(() => {
      window.__resetHarness();
      window.__origEstimate2 = navigator.storage?.estimate?.bind(navigator.storage);
      if (navigator.storage) {
        Object.defineProperty(navigator.storage, 'estimate', {
          configurable: true,
          value: async () => ({ quota: 1024, usage: 1024 }),
        });
      }
      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        offer: {
          pipeId: 'pipe-native-1',
          senderId: 'peer-native',
          senderName: 'Native Peer',
          targetId: 'peer-local',
          filename: 'native-fallback.bin',
          size: 1024 * 1024,
          contentType: 'application/octet-stream',
          expiresAt: Date.now() + 60000,
        },
      });
    });

    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.getByRole('button', { name: 'Accept' }).click();
    await page.waitForFunction(() => window.__nativeDownloads.length === 1, undefined, { timeout: 5000 });

    // Simulate server progress arriving before pause (must NOT inflate receiver's authoritative offset!)
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_progress',
        pipeId: 'pipe-native-1',
        transferred: 512 * 1024,
        total: 1024 * 1024,
        speedBps: 1024 * 1024,
      });
    });

    await dialog.getByRole('button', { name: 'Pause' }).click();
    await page.waitForFunction(
      () => window.__signals.some((s) => s.signal.kind === 'pause'),
      undefined,
      { timeout: 5000 }
    );
    await dialog.getByRole('button', { name: 'Resume' }).click();
    await page.waitForFunction(
      () => window.__signals.some((s) => s.signal.kind === 'resume'),
      undefined,
      { timeout: 5000 }
    );

    const nativeSigs = await page.evaluate(() => ({
      pauseOffset: window.__signals.find((s) => s.signal.kind === 'pause')?.signal?.offset,
      resumeOffset: window.__signals.find((s) => s.signal.kind === 'resume')?.signal?.offset,
    }));
    assert.equal(nativeSigs.pauseOffset, 0, 'Native fallback must report offset 0 on pause');
    assert.equal(nativeSigs.resumeOffset, 0, 'Native fallback must report offset 0 on resume');

    // Resumed offer from byte 0 triggers a fresh native download without re-prompting
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        offer: {
          pipeId: 'pipe-native-2',
          senderId: 'peer-native',
          senderName: 'Native Peer',
          targetId: 'peer-local',
          filename: 'native-fallback.bin',
          size: 1024 * 1024,
          contentType: 'application/octet-stream',
          expiresAt: Date.now() + 60000,
        },
      });
    });
    await page.waitForFunction(() => window.__nativeDownloads.length === 2, undefined, { timeout: 5000 });
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="direct-drop-status"]')?.textContent || '').includes('Live Relay (native speed)'),
      undefined,
      { timeout: 5000 }
    );
    await page.waitForTimeout(50);
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_done',
        pipeId: 'pipe-native-2',
        transferred: 1024 * 1024,
        total: 1024 * 1024,
        speedBps: 10 * 1024 * 1024,
      });
      if (navigator.storage && window.__origEstimate2) {
        Object.defineProperty(navigator.storage, 'estimate', {
          configurable: true,
          value: window.__origEstimate2,
        });
      }
    });
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="direct-drop-status"]')?.textContent || '').trim() === 'Complete',
      undefined,
      { timeout: 5000 }
    );
    await dialog.getByRole('button', { name: 'Done' }).click();
    await dialog.waitFor({ state: 'detached' });

    // -------------------------------------------------------------------------
    // 8. Pausing a sending batch between files and clicking Resume starts next queued row
    // -------------------------------------------------------------------------
    console.log('8. Testing inter-file batch pause and resume scheduling sendNextBatchRow...');
    await page.evaluate(() => {
      window.__resetHarness();
      window.__openBatchComposer('peer-mobile', 'Pixel 9', [
        { name: 'inter-1.bin', size: 65536, type: 'application/octet-stream' },
        { name: 'inter-2.bin', size: 65536, type: 'application/octet-stream' },
      ]);
    });

    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('[data-testid="direct-composer-submit"]').click();
    await page.waitForFunction(
      () => window.__signals.some((s) => s.signal.kind === 'batch_offer'),
      undefined,
      { timeout: 5000 }
    );

    // Peer accepts batch (mobile: true -> Direct Pipe)
    await page.evaluate(() => {
      const offerSig = window.__signals.find((s) => s.signal.kind === 'batch_offer').signal;
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-mobile',
        fromName: 'Pixel 9',
        signal: {
          kind: 'batch_accept',
          batchId: offerSig.batchId,
          sessionId: offerSig.sessionId,
          acceptedFileIds: offerSig.files.map((f) => f.fileId),
          mobile: true,
        },
      });
    });

    // Wait for file 1 upload to start, complete it, and pause immediately during the inter-file gap
    await page.waitForFunction(() => window.__uploads.length === 1, undefined, { timeout: 5000 });
    await page.evaluate(() => {
      window.__uploads[0].complete(200);
      window.setTimeout(() => {
        const pauseBtn = Array.from(document.querySelectorAll('[role="dialog"] button')).find(
          (b) => b.textContent?.trim() === 'Pause'
        );
        pauseBtn?.click();
      }, 20);
    });

    await dialog.getByRole('button', { name: 'Resume' }).waitFor({ state: 'visible', timeout: 5000 });
    await page.waitForTimeout(300);
    const uploadsWhilePaused = await page.evaluate(() => window.__uploads.length);
    assert.equal(uploadsWhilePaused, 1, 'File 2 must not start while batch is paused');

    // Click Resume -> must immediately schedule sendNextBatchRow and start file 2
    await dialog.getByRole('button', { name: 'Resume' }).click();
    await page.waitForFunction(() => window.__uploads.length === 2, undefined, { timeout: 5000 });
    await page.evaluate(() => {
      window.__uploads[1].complete(200);
    });
    await page.waitForFunction(
      () => window.__toasts.some((t) => /2 files/i.test(t.msg)),
      undefined,
      { timeout: 5000 }
    );

    await maybeScreenshot(page, 'direct-drop-batch-interfile-resume-complete.png');
    await dialog.getByRole('button', { name: 'Done' }).click();
    await dialog.waitFor({ state: 'detached' });

    console.log('All DirectDropManager Live Relay race & staged resume browser tests passed!');
  } finally {
    await context.close();
  }
}

async function run() {
  const { server, baseUrl } = await startHarnessServer();
  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  try {
    await runTests(browser, baseUrl);
  } finally {
    await browser.close();
    await server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
