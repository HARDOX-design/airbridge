import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge Share Folder Navigation & Unlock Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@share-folder-nav-unlock-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { ShareDownloadPage } from '/src/components/ShareDownloadPage.tsx';
import { encryptFileAesGcm } from '/src/utils/e2ee.ts';

window.__encryptAbenc2Payload = async (filename, text, passphrase) => {
  const file = new File([text], filename, { type: 'text/plain' });
  const encrypted = await encryptFileAesGcm(file, passphrase, 1024);
  return Array.from(new Uint8Array(await encrypted.arrayBuffer()));
};

function HarnessApp() {
  const initialToken = new URLSearchParams(window.location.search).get('token') || 'tok-root';
  const [token, setToken] = useState(initialToken);

  useEffect(() => {
    window.__setShareToken = (nextToken) => setToken(nextToken);
    return () => {
      delete window.__setShareToken;
    };
  }, []);

  return React.createElement(
    I18nProvider,
    null,
    React.createElement(ShareDownloadPage, { token })
  );
}

createRoot(document.getElementById('root')).render(
  React.createElement(
    LazyMotion,
    { features: domAnimation, strict: true },
    React.createElement(HarnessApp)
  )
);
`;

function createHarnessPlugin() {
  return {
    name: 'share-folder-nav-unlock-harness',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const reqPath = (req.url || '').split('?')[0];
        if (reqPath === '/share-folder-nav-unlock.html') {
          const transformed = await server.transformIndexHtml(req.url, HARNESS_HTML);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(transformed);
          return;
        }
        if (/^\/api\/share\/[^/]+\/download$/.test(reqPath)) {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/octet-stream');
          res.setHeader('Content-Disposition', 'attachment; filename="download.bin"');
          res.end('ok');
          return;
        }
        next();
      });
    },
    resolveId(id) {
      if (id === '/@share-folder-nav-unlock-harness') {
        return '\0share-folder-nav-unlock-harness';
      }
      return null;
    },
    load(id) {
      if (id === '\0share-folder-nav-unlock-harness') {
        return HARNESS_ENTRY;
      }
      return null;
    },
  };
}

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  if (fs.existsSync('/usr/bin/google-chrome')) {
    return '/usr/bin/google-chrome';
  }
  return undefined;
}

const SCREENSHOT_DIR = process.env.SHARE_FOLDER_SCREENSHOT_DIR || '';

async function maybeScreenshot(page, filename) {
  if (!SCREENSHOT_DIR) return;
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, filename), fullPage: true });
}

async function testRootFolderApprovalAndTokenReset(browser, baseUrl) {
  console.log('Testing root folder subfolder preservation across approvals and token reset...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });

  try {
    const page = await context.newPage();
    let requestCounter = 0;
    let nextApprovalOutcome = 'pending';

    const treeByToken = {
      'tok-root': {
        '': [
          { name: 'docs', path: 'docs', isDirectory: true, size: 4096, fileCount: 2 },
        ],
        docs: [
          { name: 'nested', path: 'docs/nested', isDirectory: true, size: 2048, fileCount: 2 },
        ],
        'docs/nested': [
          { name: 'report.pdf', path: 'docs/nested/report.pdf', isDirectory: false, size: 1024, fileCount: null },
          { name: 'secret.txt.abenc', path: 'docs/nested/secret.txt.abenc', isDirectory: false, size: 512, fileCount: null },
        ],
      },
      'tok-root-2': {
        '': [
          { name: 'readme.txt', path: 'readme.txt', isDirectory: false, size: 128, fileCount: null },
        ],
      },
    };

    await page.route('**/api/share/*/events**', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: ': connected\n\n',
      });
    });

    await page.route('**/api/share/*/meta', async (route) => {
      const url = new URL(route.request().url());
      const tok = url.pathname.split('/')[3];
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'send',
          name: tok === 'tok-root-2' ? 'SecondFolder' : 'ProjectArchive',
          isDirectory: true,
          isBundle: false,
          size: 4096,
          fileCount: 2,
          items: [],
          expiresAt: Date.now() + 3600000,
          requirePin: false,
          singleUse: false,
          autoAccept: false,
          downloadCount: 0,
          uploadCount: 0,
          verified: true,
        }),
      });
    });

    await page.route('**/api/share/*/entries**', async (route) => {
      const url = new URL(route.request().url());
      const tok = url.pathname.split('/')[3];
      const subPath = url.searchParams.get('path') || '';
      const entries = treeByToken[tok]?.[subPath] ?? [];
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          itemIndex: null,
          rootName: tok === 'tok-root-2' ? 'SecondFolder' : 'ProjectArchive',
          path: subPath,
          entries,
        }),
      });
    });

    await page.route('**/api/share/*/request-access', async (route) => {
      requestCounter += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ requestId: `req-${requestCounter}`, status: 'pending' }),
      });
    });

    await page.route('**/api/share/*/request-status/*', async (route) => {
      if (nextApprovalOutcome === 'approved') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'approved', approvalToken: 'appr-ok-1' }),
        });
        return;
      }
      if (nextApprovalOutcome === 'declined') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'declined' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'pending' }),
      });
    });

    await page.route('**/api/share/*/download**', async (route) => {
      if (route.request().method() === 'HEAD') {
        await route.fulfill({ status: 200 });
        return;
      }
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
        body: 'pdf-bytes',
      });
    });

    await page.goto(`${baseUrl}/share-folder-nav-unlock.html?token=tok-root`, {
      waitUntil: 'domcontentloaded',
    });

    // Navigate into docs -> nested
    await page.getByTestId('share-folder-dir-docs').click();
    await page.getByTestId('share-folder-dir-docs/nested').click();
    await page.getByTestId('share-folder-file-docs/nested/report.pdf').waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('share-folder-crumb-0').textContent(), 'docs');
    assert.equal(await page.getByTestId('share-folder-crumb-1').textContent(), 'nested');

    // 1) Trigger host approval and cancel -> restores docs/nested
    nextApprovalOutcome = 'pending';
    await page.getByTestId('share-folder-download-docs/nested/report.pdf').click();
    await page.getByTestId('share-pending-approval-status').waitFor({ state: 'visible' });
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByTestId('share-folder-file-docs/nested/report.pdf').waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('share-folder-crumb-0').textContent(), 'docs');
    assert.equal(await page.getByTestId('share-folder-crumb-1').textContent(), 'nested');

    // 2) Trigger host approval and approve -> restores docs/nested
    nextApprovalOutcome = 'approved';
    await page.getByTestId('share-folder-download-docs/nested/report.pdf').click();
    await page.getByTestId('share-pending-approval-status').waitFor({ state: 'visible' });
    await page.getByTestId('share-pending-approval-status').waitFor({ state: 'hidden' });
    await page.getByTestId('share-folder-file-docs/nested/report.pdf').waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('share-folder-crumb-0').textContent(), 'docs');
    assert.equal(await page.getByTestId('share-folder-crumb-1').textContent(), 'nested');
    await maybeScreenshot(page, 'share-folder-nested-after-approval.png');

    // 3) Expand encrypted file, submit passphrase for approval, host declines -> returns to docs/nested with passphrase cleared
    nextApprovalOutcome = 'declined';
    await page.getByTestId('share-folder-unlock-docs/nested/secret.txt.abenc').click();
    const secretInput = page.getByTestId('share-folder-passphrase-docs/nested/secret.txt.abenc');
    await secretInput.fill('temporary-secret');
    await page.getByTestId('share-folder-unlock-submit-docs/nested/secret.txt.abenc').click();
    await page.getByTestId('share-pending-approval-status').waitFor({ state: 'visible' });
    await page.getByTestId('share-pending-approval-status').waitFor({ state: 'hidden' });
    await page.getByTestId('share-folder-file-docs/nested/secret.txt.abenc').waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('share-folder-crumb-1').textContent(), 'nested');
    // Form collapsed and passphrase cleared on declined approval
    assert.equal(await page.getByTestId('share-folder-decrypt-form-docs/nested/secret.txt.abenc').count(), 0);
    await page.getByTestId('share-folder-unlock-docs/nested/secret.txt.abenc').click();
    assert.equal(await secretInput.inputValue(), '');

    // 4) Switch share link token -> resets stored subfolder paths and active unlock state
    await page.evaluate(() => window.__setShareToken('tok-root-2'));
    await page.getByTestId('share-folder-file-readme.txt').waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('share-folder-crumb-0').count(), 0);
    assert.equal(await page.getByTestId('share-folder-decrypt-form-docs/nested/secret.txt.abenc').count(), 0);

    console.log('  [PASS] Root folder approval preservation & token reset');
  } finally {
    await context.close();
  }
}

async function testBundleFolderIndependentSubpathsAcrossApproval(browser, baseUrl) {
  console.log('Testing bundle folder independent subfolder paths across host approval...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });

  try {
    const page = await context.newPage();

    const bundleEntries = {
      '0': {
        '': [{ name: 'alpha', path: 'alpha', isDirectory: true, size: 1024, fileCount: 1 }],
        alpha: [{ name: 'a.txt', path: 'alpha/a.txt', isDirectory: false, size: 256, fileCount: null }],
      },
      '1': {
        '': [{ name: 'beta', path: 'beta', isDirectory: true, size: 1024, fileCount: 1 }],
        beta: [{ name: 'b.txt', path: 'beta/b.txt', isDirectory: false, size: 256, fileCount: null }],
      },
    };

    await page.route('**/api/share/tok-bundle/events**', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: ': connected\n\n',
      });
    });

    await page.route('**/api/share/tok-bundle/meta', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'send',
          name: 'MultiBundle',
          isDirectory: false,
          isBundle: true,
          size: 2048,
          fileCount: 2,
          items: [
            { index: 0, name: 'FolderA', isDirectory: true, size: 1024, fileCount: 1 },
            { index: 1, name: 'FolderB', isDirectory: true, size: 1024, fileCount: 1 },
          ],
          expiresAt: Date.now() + 3600000,
          requirePin: false,
          singleUse: false,
          autoAccept: false,
          downloadCount: 0,
          uploadCount: 0,
          verified: true,
        }),
      });
    });

    await page.route('**/api/share/tok-bundle/entries**', async (route) => {
      const url = new URL(route.request().url());
      const itemIndex = url.searchParams.get('item') || '0';
      const subPath = url.searchParams.get('path') || '';
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          itemIndex: Number(itemIndex),
          rootName: itemIndex === '0' ? 'FolderA' : 'FolderB',
          path: subPath,
          entries: bundleEntries[itemIndex]?.[subPath] ?? [],
        }),
      });
    });

    await page.route('**/api/share/tok-bundle/request-access', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ requestId: 'bundle-req-1', status: 'pending' }),
      });
    });

    await page.route('**/api/share/tok-bundle/request-status/*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'approved', approvalToken: 'bundle-appr-1' }),
      });
    });

    await page.route('**/api/share/tok-bundle/download**', async (route) => {
      if (route.request().method() === 'HEAD') {
        await route.fulfill({ status: 200 });
        return;
      }
      await route.fulfill({ status: 200, body: 'file-bytes' });
    });

    await page.goto(`${baseUrl}/share-folder-nav-unlock.html?token=tok-bundle`, {
      waitUntil: 'domcontentloaded',
    });

    // Expand FolderA -> enter alpha
    await page.getByTestId('share-bundle-browse-0').click();
    await page.getByTestId('share-folder-dir-alpha').click();
    await page.getByTestId('share-folder-file-alpha/a.txt').waitFor({ state: 'visible' });

    // Expand FolderB -> enter beta -> trigger approval download
    await page.getByTestId('share-bundle-browse-1').click();
    await page.getByTestId('share-folder-dir-beta').click();
    await page.getByTestId('share-folder-file-beta/b.txt').waitFor({ state: 'visible' });

    await page.getByTestId('share-folder-download-beta/b.txt').click();
    await page.getByTestId('share-pending-approval-status').waitFor({ state: 'visible' });
    await page.getByTestId('share-pending-approval-status').waitFor({ state: 'hidden' });

    // After approval finishes, FolderB stays open at beta
    await page.getByTestId('share-folder-file-beta/b.txt').waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('share-folder-crumb-0').textContent(), 'beta');

    // Switching back to FolderA restores alpha independently
    await page.getByTestId('share-bundle-browse-0').click();
    await page.getByTestId('share-folder-file-alpha/a.txt').waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('share-folder-crumb-0').textContent(), 'alpha');

    console.log('  [PASS] Bundle folder independent subfolder paths preserved');
  } finally {
    await context.close();
  }
}

async function testEncryptedFolderUnlockDismissCancelAndAutoCollapse(browser, baseUrl) {
  console.log('Testing encrypted folder unlock idle dismiss, active cancel, and auto-collapse on success...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });

  try {
    const page = await context.newPage();

    await page.addInitScript(() => {
      window.showSaveFilePicker = async () => ({
        createWritable: async () => ({
          write: async () => {},
          close: async () => {},
          abort: async () => {},
        }),
      });

      const originalFetch = window.fetch.bind(window);
      window.__decryptDownloadMode = 'valid';
      window.__validCiphertextBytes = [];
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
        if (url.includes('/api/share/tok-enc-folder/download')) {
          if (window.__decryptDownloadMode === 'hold') {
            const half = new Uint8Array(32).fill(7);
            const stream = new ReadableStream({
              start(controller) {
                controller.enqueue(half);
                if (init?.signal) {
                  init.signal.addEventListener('abort', () => {
                    try {
                      controller.error(new DOMException('Aborted', 'AbortError'));
                    } catch {}
                  });
                }
              },
            });
            return new Response(stream, {
              status: 200,
              headers: {
                'Content-Type': 'application/octet-stream',
                'Content-Length': '64',
              },
            });
          }

          const payload = new Uint8Array(window.__validCiphertextBytes || []);
          return new Response(payload, {
            status: 200,
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(payload.byteLength),
            },
          });
        }
        return originalFetch(input, init);
      };
    });

    await page.route('**/api/share/tok-enc-folder/events**', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: ': connected\n\n',
      });
    });

    await page.route('**/api/share/tok-enc-folder/meta', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'send',
          name: 'EncryptedVault',
          isDirectory: true,
          isBundle: false,
          size: 2048,
          fileCount: 2,
          items: [],
          expiresAt: Date.now() + 3600000,
          requirePin: false,
          singleUse: false,
          autoAccept: true,
          downloadCount: 0,
          uploadCount: 0,
          verified: true,
        }),
      });
    });

    await page.route('**/api/share/tok-enc-folder/entries**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          itemIndex: null,
          rootName: 'EncryptedVault',
          path: '',
          entries: [
            { name: 'secret.txt.abenc', path: 'secret.txt.abenc', isDirectory: false, size: 512, fileCount: null },
            { name: 'other.txt.abenc', path: 'other.txt.abenc', isDirectory: false, size: 512, fileCount: null },
          ],
        }),
      });
    });

    await page.route('**/api/share/tok-enc-folder/encrypted-header**', async (route) => {
      await route.fulfill({
        status: 415,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Fallback to full download' }),
      });
    });

    await page.goto(`${baseUrl}/share-folder-nav-unlock.html?token=tok-enc-folder`, {
      waitUntil: 'domcontentloaded',
    });

    await page.getByTestId('share-folder-unlock-secret.txt.abenc').waitFor({ state: 'visible' });

    // Generate a real ABENC2 encrypted payload in-page
    await page.evaluate(async () => {
      window.__validCiphertextBytes = await window.__encryptAbenc2Payload(
        'secret.txt',
        'hello from encrypted shared folder',
        'correct-passphrase'
      );
    });

    // 1) Expanding one encrypted file shows idle Cancel button; expanding another keeps only one open
    await page.getByTestId('share-folder-unlock-secret.txt.abenc').click();
    await page.getByTestId('share-folder-decrypt-form-secret.txt.abenc').waitFor({ state: 'visible' });
    const idleCancelBtn = page.getByTestId('share-folder-decrypt-cancel-secret.txt.abenc');
    await idleCancelBtn.waitFor({ state: 'visible' });
    assert.equal(await idleCancelBtn.isDisabled(), false);
    await maybeScreenshot(page, 'share-folder-unlock-idle-cancel.png');

    await page.getByTestId('share-folder-unlock-other.txt.abenc').click();
    await page.getByTestId('share-folder-decrypt-form-other.txt.abenc').waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('share-folder-decrypt-form-secret.txt.abenc').count(), 0);

    // 2) Submit wrong passphrase -> error shown -> idle Cancel collapses form, clears decryptError & passphrase
    await page.getByTestId('share-folder-unlock-secret.txt.abenc').click();
    const passphraseInput = page.getByTestId('share-folder-passphrase-secret.txt.abenc');
    await passphraseInput.fill('wrong-passphrase');
    await page.getByTestId('share-folder-unlock-submit-secret.txt.abenc').click();
    const errorRegion = page.getByTestId('share-folder-decrypt-error-secret.txt.abenc');
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="share-folder-decrypt-error-secret.txt.abenc"]');
      return el && !el.classList.contains('sr-only') && (el.textContent || '').trim().length > 0;
    });
    assert.equal(await errorRegion.evaluate((el) => el.classList.contains('sr-only')), false);

    await page.getByTestId('share-folder-decrypt-cancel-secret.txt.abenc').click();
    assert.equal(await page.getByTestId('share-folder-decrypt-form-secret.txt.abenc').count(), 0);

    // Re-opening confirms passphrase and decryptError were cleared
    await page.getByTestId('share-folder-unlock-secret.txt.abenc').click();
    assert.equal(await passphraseInput.inputValue(), '');
    assert.equal(await errorRegion.evaluate((el) => el.classList.contains('sr-only')), true);

    // 3) Active decryption cancel aborts transfer without stranding form in disabled state
    await page.evaluate(() => {
      window.__decryptDownloadMode = 'hold';
    });
    await passphraseInput.fill('correct-passphrase');
    await page.getByTestId('share-folder-unlock-submit-secret.txt.abenc').click();
    await page.getByTestId('share-folder-decrypt-progressbar-secret.txt.abenc').waitFor({ state: 'visible' });
    await page.getByTestId('share-folder-decrypt-cancel-secret.txt.abenc').click();
    await page.waitForFunction(() => {
      const input = document.querySelector('[data-testid="share-folder-passphrase-secret.txt.abenc"]');
      return input && !input.hasAttribute('disabled');
    });
    assert.equal(await passphraseInput.isDisabled(), false);
    assert.equal(await page.getByTestId('share-folder-decrypt-cancel-secret.txt.abenc').isDisabled(), false);
    assert.equal(await page.getByTestId('share-folder-unlock-submit-secret.txt.abenc').isDisabled(), false);

    // 4) Valid passphrase completes decryption -> auto-collapses form and marks file unlocked
    await page.evaluate(() => {
      window.__decryptDownloadMode = 'valid';
    });
    await page.getByTestId('share-folder-unlock-submit-secret.txt.abenc').click();
    await page.waitForFunction(
      () => !document.querySelector('[data-testid="share-folder-decrypt-form-secret.txt.abenc"]')
    );
    await page.getByTestId('share-folder-unlock-secret.txt.abenc').waitFor({ state: 'visible' });
    const fileRow = page.getByTestId('share-folder-file-secret.txt.abenc');
    // Unlocked state renders CheckCircle2 icon inside the encrypted badge
    assert.equal(await fileRow.locator('svg.lucide-circle-check').count(), 1);

    console.log('  [PASS] Encrypted folder unlock dismiss, active cancel, and auto-collapse');
  } finally {
    await context.close();
  }
}

async function main() {
  const vite = await createServer({
    root: frontendRoot,
    configFile: path.join(frontendRoot, 'vite.config.ts'),
    server: { port: 0, strictPort: false, host: '127.0.0.1' },
    plugins: [createHarnessPlugin()],
    logLevel: 'error',
  });

  await vite.listen();
  const address = vite.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  try {
    await testRootFolderApprovalAndTokenReset(browser, baseUrl);
    await testBundleFolderIndependentSubpathsAcrossApproval(browser, baseUrl);
    await testEncryptedFolderUnlockDismissCancelAndAutoCollapse(browser, baseUrl);
    console.log('All ShareFolderBrowser navigation & unlock tests passed.');
  } finally {
    await browser.close();
    await vite.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
