import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

const HARNESS_HTML = `<!doctype html>
<html lang="en" class="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Remote Input Modifiers Harness</title>
  </head>
  <body class="bg-[#0B0B0C] text-white p-6">
    <div id="root" style="max-width: 460px; margin: 0 auto;"></div>
    <script type="module" src="/@remote-input-modifiers-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '/src/index.css';
import { RemoteInputCard } from '/src/components/RemoteInputCard.tsx';
import { I18nProvider } from '/src/i18n/I18nProvider.tsx';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';

window.__sentPayloads = [];

function Harness() {
  const [state, setState] = useState({
    isConnected: true,
    allowRemoteInput: true,
    capabilities: {
      pointer: true,
      keyboard: true,
      presenter: true,
      permissionRequired: false,
      platform: 'darwin',
      backend: 'quartz',
    },
  });

  window.__setHarnessProps = (next) => {
    setState((prev) => ({
      ...prev,
      ...next,
      capabilities: next.capabilities
        ? { ...prev.capabilities, ...next.capabilities }
        : prev.capabilities,
    }));
  };

  return React.createElement(
    I18nProvider,
    null,
    React.createElement(
      'div',
      {
        className: 'rounded-2xl border',
        style: {
          background: 'var(--surface)',
          borderColor: 'var(--border)',
        },
      },
      React.createElement(RemoteInputCard, {
        isConnected: state.isConnected,
        isHost: false,
        hostLabel: 'Studio Mac',
        allowRemoteInput: state.allowRemoteInput,
        canUpdateRoomSettings: false,
        capabilities: state.capabilities,
        onSendRemoteInput: (payload) => {
          window.__sentPayloads.push(payload);
          return true;
        },
      })
    )
  );
}

loadLocaleCatalog('en').then(() => {
  createRoot(document.getElementById('root')).render(React.createElement(Harness));
});
`;

async function run() {
  const vite = await createServer({
    root: frontendRoot,
    configFile: path.join(frontendRoot, 'vite.config.ts'),
    logLevel: 'error',
    server: { port: 0, host: '127.0.0.1', strictPort: false },
    plugins: [
      {
        name: 'remote-input-modifiers-harness',
        resolveId(id) {
          if (id === '/@remote-input-modifiers-harness') return '\0remote-input-modifiers-harness';
          return null;
        },
        load(id) {
          if (id === '\0remote-input-modifiers-harness') return HARNESS_ENTRY;
          return null;
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/' || req.url === '/index.html') {
              const html = await server.transformIndexHtml(req.url, HARNESS_HTML);
              res.statusCode = 200;
              res.setHeader('Content-Type', 'text/html');
              res.end(html);
              return;
            }
            next();
          });
        },
      },
    ],
  });

  await vite.listen();
  const address = vite.httpServer.address();
  const url = `http://127.0.0.1:${address.port}/`;

  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined;
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 520, height: 640 },
      serviceWorkers: 'block',
    });
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' });

    // Switch to keyboard tab
    await page.getByTestId('remote-input-tab-keyboard').click();
    await page.getByTestId('remote-input-keyboard-panel').waitFor({ state: 'visible' });

    // 1. Platform-aware meta pill label (darwin -> Cmd, win32 -> Win, linux -> Super)
    const metaBtn = page.getByTestId('remote-input-mod-meta');
    assert.equal((await metaBtn.textContent())?.trim(), 'Cmd');

    // Toggle Cmd + enter 'c' for optional screenshot capture before submit
    await metaBtn.click();
    assert.equal(await metaBtn.getAttribute('aria-pressed'), 'true');
    const input = page.getByTestId('remote-input-keyboard-input');
    await input.fill('c');

    if (process.env.CAPTURE_SCREENSHOT_PATH) {
      await page.screenshot({
        path: process.env.CAPTURE_SCREENSHOT_PATH,
        animations: 'disabled',
      });
    }

    // 2. Submit shortcut -> dispatches meta+c and auto-releases activeModifiers
    await page.getByTestId('remote-input-keyboard-send').click();
    assert.equal(await metaBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(await input.inputValue(), '');

    let payloads = await page.evaluate(() => window.__sentPayloads);
    assert.deepEqual(payloads, [
      { type: 'input_keyboard', text: 'c', modifiers: ['meta'] },
    ]);

    // 3. Special key also auto-releases activeModifiers
    const ctrlBtn = page.getByTestId('remote-input-mod-ctrl');
    const shiftBtn = page.getByTestId('remote-input-mod-shift');
    await ctrlBtn.click();
    await shiftBtn.click();
    assert.equal(await ctrlBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(await shiftBtn.getAttribute('aria-pressed'), 'true');

    await page.getByRole('button', { name: 'Tab' }).click();
    assert.equal(await ctrlBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(await shiftBtn.getAttribute('aria-pressed'), 'false');

    payloads = await page.evaluate(() => window.__sentPayloads);
    assert.deepEqual(payloads[1], {
      type: 'input_keyboard',
      key: 'tab',
      modifiers: ['ctrl', 'shift'],
    });

    // 4. Platform labels for win32 and linux
    await page.evaluate(() =>
      window.__setHarnessProps({ capabilities: { platform: 'win32', backend: 'sendinput' } })
    );
    await page.waitForFunction(
      () => document.querySelector('[data-testid="remote-input-mod-meta"]')?.textContent?.trim() === 'Win',
      { timeout: 5000 }
    );
    assert.equal((await metaBtn.textContent())?.trim(), 'Win');

    await page.evaluate(() =>
      window.__setHarnessProps({ capabilities: { platform: 'linux', backend: 'xdotool' } })
    );
    await page.waitForFunction(
      () => document.querySelector('[data-testid="remote-input-mod-meta"]')?.textContent?.trim() === 'Super',
      { timeout: 5000 }
    );
    assert.equal((await metaBtn.textContent())?.trim(), 'Super');

    // 5. Disconnect disables all modifier pills and clears active state
    await ctrlBtn.click();
    assert.equal(await ctrlBtn.getAttribute('aria-pressed'), 'true');
    await page.evaluate(() => window.__setHarnessProps({ isConnected: false }));
    await page.waitForFunction(
      () => Boolean(document.querySelector('[data-testid="remote-input-mod-ctrl"]')?.hasAttribute('disabled')),
      { timeout: 5000 }
    );
    for (const mod of ['ctrl', 'alt', 'shift', 'meta']) {
      const btn = page.getByTestId(`remote-input-mod-${mod}`);
      assert.equal(await btn.isDisabled(), true, `expected ${mod} pill to be disabled when disconnected`);
    }
    await page.evaluate(() => window.__setHarnessProps({ isConnected: true }));
    await page.waitForFunction(
      () => !document.querySelector('[data-testid="remote-input-mod-ctrl"]')?.hasAttribute('disabled'),
      { timeout: 5000 }
    );
    assert.equal(await ctrlBtn.getAttribute('aria-pressed'), 'false');

    // 6. canKeyboard: false disables all modifier pills and clears active state
    await shiftBtn.click();
    assert.equal(await shiftBtn.getAttribute('aria-pressed'), 'true');
    await page.evaluate(() =>
      window.__setHarnessProps({ capabilities: { keyboard: false } })
    );
    await page.waitForFunction(
      () => Boolean(document.querySelector('[data-testid="remote-input-mod-shift"]')?.hasAttribute('disabled')),
      { timeout: 5000 }
    );
    for (const mod of ['ctrl', 'alt', 'shift', 'meta']) {
      const btn = page.getByTestId(`remote-input-mod-${mod}`);
      assert.equal(await btn.isDisabled(), true, `expected ${mod} pill to be disabled when canKeyboard is false`);
    }
    await page.evaluate(() =>
      window.__setHarnessProps({ capabilities: { keyboard: true } })
    );
    await page.waitForFunction(
      () => !document.querySelector('[data-testid="remote-input-mod-shift"]')?.hasAttribute('disabled'),
      { timeout: 5000 }
    );
    assert.equal(await shiftBtn.getAttribute('aria-pressed'), 'false');

    // 7. Closing expanded panel clears activeModifiers
    await page.getByTestId('remote-input-expand-btn').click();
    const expandedModal = page.getByTestId('remote-input-expanded-modal');
    await expandedModal.waitFor({ state: 'visible' });
    const modalMetaBtn = expandedModal.getByTestId('remote-input-mod-meta');
    await modalMetaBtn.click();
    assert.equal(await modalMetaBtn.getAttribute('aria-pressed'), 'true');

    await page.getByTestId('remote-input-expanded-close').click();
    await expandedModal.waitFor({ state: 'hidden' });
    assert.equal(await metaBtn.getAttribute('aria-pressed'), 'false');

    console.log('remoteInputModifiers Playwright test passed');
  } finally {
    await browser.close();
    await vite.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
