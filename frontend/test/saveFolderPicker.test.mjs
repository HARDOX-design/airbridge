import assert from 'node:assert/strict';
import fs from 'node:fs';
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
    <title>Save Folder Picker Harness</title>
  </head>
  <body class="bg-[#0B0B0C] text-white">
    <div id="root"></div>
    <script type="module" src="/@save-folder-picker-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { OfficeSecuritySettingsModal } from '/src/components/OfficeSecuritySettingsModal.tsx';
import { IncomingTransferModal } from '/src/components/IncomingTransferModal.tsx';
import { VaultFolderModal } from '/src/components/VaultFolderModal.tsx';

function SecurityFolderHarness({ folderPickerEnabled, pickMode, expandSavedPath }) {
  const [savedFolders, setSavedFolders] = useState([]);
  const [pickCalls, setPickCalls] = useState([]);
  const [downloadsDir, setDownloadsDir] = useState(
    expandSavedPath ? '/Users/alex/Downloads/AirBridge' : '~/Downloads/AirBridge'
  );

  const handleUpdateVaultDestination = async (destination) => {
    setSavedFolders((prev) => [...prev, destination]);
    const resolved = expandSavedPath && destination.startsWith('~/')
      ? '/Users/alex/' + destination.slice(2)
      : destination;
    setDownloadsDir(resolved);
    return { ok: true, downloadsDir: resolved };
  };

  const handlePickVaultFolder = async (initialPath) => {
    setPickCalls((prev) => [...prev, initialPath ?? '']);
    if (pickMode === 'cancel') {
      return { ok: true, cancelled: true };
    }
    return { ok: true, cancelled: false, path: '~/Documents/ClientDrop' };
  };

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6' },
    React.createElement('div', { 'data-testid': 'saved-folders-json', className: 'sr-only' }, JSON.stringify(savedFolders)),
    React.createElement('div', { 'data-testid': 'pick-calls-json', className: 'sr-only' }, JSON.stringify(pickCalls)),
    React.createElement(OfficeSecuritySettingsModal, {
      isOpen: true,
      onClose: () => {},
      officeSecurityEnabled: false,
      officePin: '4821',
      serverUrl: 'http://127.0.0.1:5050',
      serverInfo: {
        isHost: true,
        downloadsDir,
        port: 5050,
        capabilities: {
          vaultDestination: true,
          roomSettings: true,
          folderPicker: folderPickerEnabled,
          networkSettings: false,
          autostart: false,
        },
      },
      roomSettings: {
        roomName: 'Studio',
        maxParticipants: 0,
        allowUploads: true,
        allowChat: true,
        allowClipboard: true,
        requireReceiveReview: false,
        collisionPolicy: 'auto_suffix',
      },
      onUpdateVaultDestination: handleUpdateVaultDestination,
      onPickVaultFolder: handlePickVaultFolder,
      onConfigureSecurity: async () => true,
      showToast: () => {},
    })
  );
}

function IncomingFolderHarness({ folderPickerEnabled, pickMode }) {
  const [previewCalls, setPreviewCalls] = useState([]);
  const [pickCalls, setPickCalls] = useState([]);

  const session = {
    sessionId: 'sess-picker-1',
    sender: 'iPhone 16 Pro',
    senderDeviceId: 'dev-iphone-16',
    createdAt: Date.now(),
    expiresAt: Date.now() + 60000,
    defaultDestinationDisplay: '~/Downloads/AirBridge',
    totalBytes: 2097152,
    collisionCount: 1,
    requireReceiveReview: true,
    files: [
      {
        relativePath: 'Photos/sunset.png',
        name: 'sunset.png',
        size: 2097152,
        hasCollision: true,
      },
    ],
  };

  const handlePickFolder = async (initialPath) => {
    setPickCalls((prev) => [...prev, initialPath ?? '']);
    if (pickMode === 'delayed') {
      return await new Promise((resolve) => {
        window.__resolvePendingPick = resolve;
      });
    }
    if (pickMode === 'cancel') {
      return { ok: true, cancelled: true };
    }
    return { ok: true, cancelled: false, path: '~/Desktop/DesignDrop' };
  };

  const handlePreview = async (sessionId, payload) => {
    setPreviewCalls((prev) => [...prev, { sessionId, payload }]);
    const override = payload.destinationOverride || '';
    const hasCollision = !override;
    return {
      ok: true,
      destinationDisplay: override || session.defaultDestinationDisplay,
      collisionCount: hasCollision ? 1 : 0,
      files: session.files.map((f) => ({ ...f, hasCollision })),
    };
  };

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6' },
    React.createElement('div', { 'data-testid': 'previews-json', className: 'sr-only' }, JSON.stringify(previewCalls)),
    React.createElement('div', { 'data-testid': 'pick-calls-json', className: 'sr-only' }, JSON.stringify(pickCalls)),
    React.createElement(IncomingTransferModal, {
      session,
      queueCount: 1,
      canPickFolder: folderPickerEnabled,
      onPickFolder: handlePickFolder,
      onPreview: handlePreview,
      onRespond: async () => ({ ok: true, status: 'approved' }),
    })
  );
}

function VaultFolderHarness({ folderPickerEnabled, pickMode, initialFolder }) {
  const [savedFolders, setSavedFolders] = useState([]);
  const [pickCalls, setPickCalls] = useState([]);
  const [closedCount, setClosedCount] = useState(0);

  const handleUpdateVaultDestination = async (destination) => {
    setSavedFolders((prev) => [...prev, destination]);
    const resolved = destination.startsWith('~/')
      ? '/Users/alex/' + destination.slice(2)
      : destination;
    return { ok: true, downloadsDir: resolved };
  };

  const handlePickVaultFolder = async (initialPath) => {
    setPickCalls((prev) => [...prev, initialPath ?? '']);
    if (pickMode === 'cancel') {
      return { ok: true, cancelled: true };
    }
    if (pickMode === 'error') {
      return { ok: false, error: 'Native folder picker timed out' };
    }
    return { ok: true, cancelled: false, path: '/Users/alex/Documents/ClientDrop' };
  };

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6' },
    React.createElement('div', { 'data-testid': 'saved-folders-json', className: 'sr-only' }, JSON.stringify(savedFolders)),
    React.createElement('div', { 'data-testid': 'pick-calls-json', className: 'sr-only' }, JSON.stringify(pickCalls)),
    React.createElement('div', { 'data-testid': 'closed-count', className: 'sr-only' }, String(closedCount)),
    React.createElement(VaultFolderModal, {
      initialFolder: initialFolder || '/Users/alex/Downloads/AirBridge',
      canPickFolder: folderPickerEnabled,
      onPickVaultFolder: handlePickVaultFolder,
      onUpdateVaultDestination: handleUpdateVaultDestination,
      onSaved: () => {},
      onClose: () => setClosedCount((c) => c + 1),
    })
  );
}

function App() {
  const params = new URLSearchParams(window.location.search);
  const view = params.get('view') || 'security';
  const folderPickerEnabled = params.get('folderPicker') !== 'false';
  const pickMode = params.get('pickMode') || 'select';
  const expandSavedPath = params.get('expandSavedPath') === 'true';
  const initialFolder = params.get('initialFolder') || undefined;
  const theme = params.get('theme');
  if (theme === 'light') {
    document.documentElement.classList.remove('dark');
    document.body.className = 'bg-[#F8FAFC] text-[#0F1115]';
  }
  if (view === 'incoming') {
    return React.createElement(IncomingFolderHarness, { folderPickerEnabled, pickMode });
  }
  if (view === 'vault') {
    return React.createElement(VaultFolderHarness, { folderPickerEnabled, pickMode, initialFolder });
  }
  return React.createElement(SecurityFolderHarness, { folderPickerEnabled, pickMode, expandSavedPath });
}

createRoot(document.getElementById('root')).render(
  React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(App))
);
`;

function createHarnessPlugin() {
  return {
    name: 'save-folder-picker-harness',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const reqPath = (req.url || '').split('?')[0];
        if (reqPath === '/__save_folder_picker_harness') {
          const transformed = await server.transformIndexHtml(req.url, HARNESS_HTML);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(transformed);
          return;
        }
        next();
      });
    },
    resolveId(id) {
      if (id === '/@save-folder-picker-harness') {
        return '\0save-folder-picker-harness';
      }
      return null;
    },
    load(id) {
      if (id === '\0save-folder-picker-harness') {
        return HARNESS_ENTRY;
      }
      return null;
    },
  };
}

async function run() {
  const viteServer = await createServer({
    root: frontendRoot,
    configFile: path.join(frontendRoot, 'vite.config.ts'),
    plugins: [createHarnessPlugin()],
    server: { host: '127.0.0.1', port: 0, strictPort: false },
    logLevel: 'silent',
  });
  await viteServer.listen();
  const address = viteServer.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const defaultExec = chromium.executablePath();
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    : fs.existsSync(defaultExec)
      ? undefined
      : fs.existsSync('/usr/bin/google-chrome')
        ? '/usr/bin/google-chrome'
        : undefined;
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath, args: ['--no-sandbox', '--disable-gpu'] } : {}),
  });
  const captureScreenshots = process.env.CAPTURE_SCREENSHOTS === '1';

  try {
    // 1. SecurityTabPanel: Browse selection + quick presets
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.route('**/api/**', (route) =>
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ events: [] }) })
      );
      await page.goto(`${baseUrl}/__save_folder_picker_harness?view=security&folderPicker=true&pickMode=select`, {
        waitUntil: 'domcontentloaded',
      });

      const folderInput = page.getByLabel('Save Folder', { exact: true });
      await folderInput.waitFor({ state: 'visible' });

      // Quick preset chips are visible
      const presetsGroup = page.getByRole('group', { name: 'Quick save folder presets' });
      await presetsGroup.waitFor({ state: 'visible' });
      for (const preset of ['~/Downloads/AirBridge', '~/Downloads', '~/Desktop', '~/Documents']) {
        assert.equal(await presetsGroup.getByRole('button', { name: preset, exact: true }).count(), 1);
      }

      if (captureScreenshots) {
        await page.waitForTimeout(250);
        await page.screenshot({ path: '/tmp/security-tab-folder-picker.png' });
      }

      // Click Browse -> selects ~/Documents/ClientDrop and saves it
      await page.getByRole('button', { name: 'Browse for save folder' }).click();
      await page.waitForFunction(
        () => document.querySelector('[aria-label="Save Folder"]')?.value === '~/Documents/ClientDrop'
      );
      const savedAfterBrowse = JSON.parse(await page.getByTestId('saved-folders-json').textContent());
      assert.deepEqual(savedAfterBrowse, ['~/Documents/ClientDrop']);

      // Click quick preset ~/Desktop -> updates input and saves
      await presetsGroup.getByRole('button', { name: '~/Desktop', exact: true }).click();
      await page.waitForFunction(
        () => document.querySelector('[aria-label="Save Folder"]')?.value === '~/Desktop'
      );
      const savedAfterPreset = JSON.parse(await page.getByTestId('saved-folders-json').textContent());
      assert.deepEqual(savedAfterPreset, ['~/Documents/ClientDrop', '~/Desktop']);

      await page.close();
      console.log('PASS: SecurityTabPanel Browse selection and quick presets');
    }

    // 2. SecurityTabPanel: Browse cancellation leaves folder unchanged with no error
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.route('**/api/**', (route) =>
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ events: [] }) })
      );
      await page.goto(`${baseUrl}/__save_folder_picker_harness?view=security&folderPicker=true&pickMode=cancel`, {
        waitUntil: 'domcontentloaded',
      });

      const folderInput = page.getByLabel('Save Folder', { exact: true });
      await folderInput.waitFor({ state: 'visible' });
      await page.getByRole('button', { name: 'Browse for save folder' }).click();
      await page.waitForFunction(
        () => JSON.parse(document.querySelector('[data-testid="pick-calls-json"]')?.textContent || '[]').length === 1
      );

      assert.equal(await folderInput.inputValue(), '~/Downloads/AirBridge');
      assert.deepEqual(JSON.parse(await page.getByTestId('saved-folders-json').textContent()), []);
      assert.equal((await page.getByTestId('default-folder-error').textContent()).trim(), '');

      await page.close();
      console.log('PASS: SecurityTabPanel Browse cancellation');
    }

    // 3. SecurityTabPanel: folderPicker: false hides Browse while keeping input, Save, and presets
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.route('**/api/**', (route) =>
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ events: [] }) })
      );
      await page.goto(`${baseUrl}/__save_folder_picker_harness?view=security&folderPicker=false`, {
        waitUntil: 'domcontentloaded',
      });

      await page.getByLabel('Save Folder', { exact: true }).waitFor({ state: 'visible' });
      assert.equal(await page.getByRole('button', { name: 'Browse for save folder' }).count(), 0);
      assert.equal(await page.getByRole('button', { name: 'Save', exact: true }).count(), 1);
      assert.equal(await page.getByRole('group', { name: 'Quick save folder presets' }).count(), 1);

      await page.close();
      console.log('PASS: SecurityTabPanel hides Browse when folderPicker is false');
    }

    // 4. IncomingTransferModal: Browse selection triggers runCollisionPreview and clears conflict
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.goto(`${baseUrl}/__save_folder_picker_harness?view=incoming&folderPicker=true&pickMode=select`, {
        waitUntil: 'domcontentloaded',
      });

      const browseBtn = page.getByRole('button', { name: 'Browse', exact: true });
      await browseBtn.waitFor({ state: 'visible' });
      const describedById = await browseBtn.getAttribute('aria-describedby');
      assert.ok(describedById, 'Browse button must expose supplemental context via aria-describedby');
      const describedText = await page.evaluate(
        (id) => document.getElementById(id)?.textContent?.trim() || '',
        describedById
      );
      assert.equal(describedText, 'Browse for destination folder');
      assert.equal(await page.getByText('Conflict', { exact: true }).count(), 1);

      if (captureScreenshots) {
        await page.waitForTimeout(250);
        await page.screenshot({ path: '/tmp/incoming-transfer-folder-picker.png' });
      }

      await browseBtn.click();
      await page.getByText('~/Desktop/DesignDrop', { exact: true }).waitFor({ state: 'visible' });
      await page.getByText('Conflict', { exact: true }).waitFor({ state: 'hidden' });

      const previews = JSON.parse(await page.getByTestId('previews-json').textContent());
      assert.equal(previews.length, 1);
      assert.equal(previews[0].payload.destinationOverride, '~/Desktop/DesignDrop');

      await page.close();
      console.log('PASS: IncomingTransferModal Browse selection triggers collision preview');
    }

    // 4b. IncomingTransferModal: Browse retains focus with aria-busy/aria-disabled (no native disabled) and ignores repeat clicks while picking
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.goto(`${baseUrl}/__save_folder_picker_harness?view=incoming&folderPicker=true&pickMode=delayed`, {
        waitUntil: 'domcontentloaded',
      });

      const browseBtn = page.getByRole('button', { name: 'Browse', exact: true });
      await browseBtn.waitFor({ state: 'visible' });
      await browseBtn.focus();
      await page.keyboard.press('Enter');

      const browsingBtn = page.getByRole('button', { name: 'Browsing...', exact: true });
      await browsingBtn.waitFor({ state: 'visible' });

      assert.equal(await browsingBtn.getAttribute('aria-busy'), 'true', 'Browse button must set aria-busy="true" while picking');
      assert.equal(await browsingBtn.getAttribute('aria-disabled'), 'true', 'Browse button must set aria-disabled="true" while picking');
      const hasNativeDisabled = await browsingBtn.evaluate((el) => el.hasAttribute('disabled') || el.disabled);
      assert.equal(hasNativeDisabled, false, 'Browse button must not set native disabled while picking');

      const focusRetained = await browsingBtn.evaluate((el) => document.activeElement === el);
      assert.equal(focusRetained, true, 'Browse button must retain keyboard focus while native folder picker is open');

      // Repeat click while busy must be ignored
      await browsingBtn.evaluate((el) => el.click());
      const pickCallsWhileBusy = JSON.parse(await page.getByTestId('pick-calls-json').textContent());
      assert.equal(pickCallsWhileBusy.length, 1, 'Repeat clicks while picking must be ignored');

      // Resolve picker and verify recovery
      await page.evaluate(() => {
        window.__resolvePendingPick({ ok: true, cancelled: false, path: '~/Desktop/DesignDrop' });
      });
      await page.getByRole('button', { name: 'Browse', exact: true }).waitFor({ state: 'visible' });
      await page.getByText('~/Desktop/DesignDrop', { exact: true }).waitFor({ state: 'visible' });

      await page.close();
      console.log('PASS: IncomingTransferModal Browse retains focus with aria-busy/aria-disabled and ignores repeat clicks');
    }

    // 5. IncomingTransferModal: Browse cancellation leaves destination unchanged
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.goto(`${baseUrl}/__save_folder_picker_harness?view=incoming&folderPicker=true&pickMode=cancel`, {
        waitUntil: 'domcontentloaded',
      });

      await page.getByRole('button', { name: 'Browse', exact: true }).click();
      await page.waitForFunction(
        () => JSON.parse(document.querySelector('[data-testid="pick-calls-json"]')?.textContent || '[]').length === 1
      );

      assert.deepEqual(JSON.parse(await page.getByTestId('previews-json').textContent()), []);
      assert.equal(await page.getByText('Conflict', { exact: true }).count(), 1);

      await page.close();
      console.log('PASS: IncomingTransferModal Browse cancellation');
    }

    // 6. IncomingTransferModal: folderPicker: false hides Browse button
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.goto(`${baseUrl}/__save_folder_picker_harness?view=incoming&folderPicker=false`, {
        waitUntil: 'domcontentloaded',
      });

      await page.getByRole('button', { name: 'Override folder' }).waitFor({ state: 'visible' });
      assert.equal(await page.getByRole('button', { name: 'Browse', exact: true }).count(), 0);

      await page.close();
      console.log('PASS: IncomingTransferModal hides Browse when folderPicker is false');
    }

    // 7. SecurityTabPanel: expanded absolute server downloadsDir preserves active preset highlight
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.route('**/api/**', (route) =>
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ events: [] }) })
      );
      await page.goto(
        `${baseUrl}/__save_folder_picker_harness?view=security&folderPicker=true&expandSavedPath=true`,
        { waitUntil: 'domcontentloaded' }
      );

      const folderInput = page.getByLabel('Save Folder', { exact: true });
      await folderInput.waitFor({ state: 'visible' });
      assert.equal(await folderInput.inputValue(), '/Users/alex/Downloads/AirBridge');

      const presetsGroup = page.getByRole('group', { name: 'Quick save folder presets' });
      assert.equal(
        await presetsGroup.getByRole('button', { name: '~/Downloads/AirBridge', exact: true }).getAttribute('aria-pressed'),
        'true'
      );

      await presetsGroup.getByRole('button', { name: '~/Desktop', exact: true }).click();
      await page.waitForFunction(
        () => document.querySelector('[aria-label="Save Folder"]')?.value === '/Users/alex/Desktop'
      );
      assert.equal(
        await presetsGroup.getByRole('button', { name: '~/Desktop', exact: true }).getAttribute('aria-pressed'),
        'true'
      );
      assert.equal(
        await presetsGroup.getByRole('button', { name: '~/Downloads/AirBridge', exact: true }).getAttribute('aria-pressed'),
        'false'
      );

      await page.close();
      console.log('PASS: SecurityTabPanel keeps active preset highlight for expanded server paths');
    }

    // 8. VaultFolderModal: expanded path active chip, Browse selection without auto-save, preset click, explicit Save
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.goto(
        `${baseUrl}/__save_folder_picker_harness?view=vault&folderPicker=true&pickMode=select&theme=light`,
        { waitUntil: 'domcontentloaded' }
      );

      const folderInput = page.getByTestId('vault-folder-input');
      await folderInput.waitFor({ state: 'visible' });
      assert.equal(await folderInput.inputValue(), '/Users/alex/Downloads/AirBridge');

      const presetsGroup = page.getByTestId('vault-folder-presets');
      assert.equal(
        await presetsGroup.getByRole('button', { name: '~/Downloads/AirBridge', exact: true }).getAttribute('aria-pressed'),
        'true'
      );

      if (captureScreenshots) {
        await page.waitForTimeout(250);
        await page.screenshot({ path: '/tmp/vault-folder-modal-light.png' });
      }

      // Click Browse -> populates input without auto-saving
      await page.getByTestId('vault-folder-browse').click();
      await page.waitForFunction(
        () => document.querySelector('[data-testid="vault-folder-input"]')?.value === '/Users/alex/Documents/ClientDrop'
      );
      assert.deepEqual(JSON.parse(await page.getByTestId('saved-folders-json').textContent()), []);
      assert.equal(
        await presetsGroup.getByRole('button', { name: '~/Downloads/AirBridge', exact: true }).getAttribute('aria-pressed'),
        'false'
      );

      // Click preset ~/Documents -> updates input and active state without auto-saving
      await presetsGroup.getByRole('button', { name: '~/Documents', exact: true }).click();
      assert.equal(await folderInput.inputValue(), '~/Documents');
      assert.equal(
        await presetsGroup.getByRole('button', { name: '~/Documents', exact: true }).getAttribute('aria-pressed'),
        'true'
      );
      assert.deepEqual(JSON.parse(await page.getByTestId('saved-folders-json').textContent()), []);

      // Click Save Folder -> explicitly submits
      await page.getByTestId('vault-folder-save').click();
      await page.waitForFunction(
        () => JSON.parse(document.querySelector('[data-testid="saved-folders-json"]')?.textContent || '[]').length === 1
      );
      assert.deepEqual(JSON.parse(await page.getByTestId('saved-folders-json').textContent()), ['~/Documents']);

      await page.close();
      console.log('PASS: VaultFolderModal Browse, presets, normalized matching, and explicit Save');
    }

    // 9. VaultFolderModal: Browse cancellation preserves input; Browse error displays in LiveStatusRegion
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.goto(
        `${baseUrl}/__save_folder_picker_harness?view=vault&folderPicker=true&pickMode=cancel`,
        { waitUntil: 'domcontentloaded' }
      );

      const folderInput = page.getByTestId('vault-folder-input');
      await folderInput.waitFor({ state: 'visible' });
      await page.getByTestId('vault-folder-browse').click();
      await page.waitForFunction(
        () => JSON.parse(document.querySelector('[data-testid="pick-calls-json"]')?.textContent || '[]').length === 1
      );
      assert.equal(await folderInput.inputValue(), '/Users/alex/Downloads/AirBridge');
      assert.equal((await page.getByTestId('vault-folder-error').textContent()).trim(), '');
      await page.close();

      const errorPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await errorPage.goto(
        `${baseUrl}/__save_folder_picker_harness?view=vault&folderPicker=true&pickMode=error`,
        { waitUntil: 'domcontentloaded' }
      );
      await errorPage.getByTestId('vault-folder-browse').click();
      await errorPage.waitForFunction(
        () => (document.querySelector('[data-testid="vault-folder-error"]')?.textContent || '').includes('Native folder picker timed out')
      );
      assert.equal(await errorPage.getByTestId('vault-folder-input').inputValue(), '/Users/alex/Downloads/AirBridge');
      await errorPage.close();
      console.log('PASS: VaultFolderModal Browse cancellation and error reporting');
    }

    // 10. VaultFolderModal: canPickFolder=false hides Browse while keeping input, presets, and Save
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.goto(
        `${baseUrl}/__save_folder_picker_harness?view=vault&folderPicker=false`,
        { waitUntil: 'domcontentloaded' }
      );

      await page.getByTestId('vault-folder-input').waitFor({ state: 'visible' });
      assert.equal(await page.getByTestId('vault-folder-browse').count(), 0);
      assert.equal(await page.getByTestId('vault-folder-presets').count(), 1);
      assert.equal(await page.getByTestId('vault-folder-save').count(), 1);

      if (captureScreenshots) {
        await page.waitForTimeout(250);
        await page.screenshot({ path: '/tmp/vault-folder-modal-dark-no-picker.png' });
      }

      await page.close();
      console.log('PASS: VaultFolderModal hides Browse when folderPicker is false');
    }
  } finally {
    await browser.close();
    await viteServer.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
