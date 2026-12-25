import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge Wizard &amp; Room Limit Accessibility Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@wizard-room-limit-a11y-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { OnTheGoModal } from '/src/components/OnTheGoModal.tsx';
import { SecurityTabPanel } from '/src/components/SecurityTabPanel.tsx';

function WizardHarness() {
  const [isOpen, setIsOpen] = useState(true);
  return React.createElement(
    'main',
    {
      className: 'min-h-screen p-6',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement(OnTheGoModal, {
      isOpen,
      onClose: () => setIsOpen(false),
      deferredPrompt: null,
      onInstallPwa: () => {},
    })
  );
}

function SecurityLimitHarness({ initialIsHost, initialLimit }) {
  const [maxParticipants, setMaxParticipants] = useState(initialLimit);
  const [customLimit, setCustomLimit] = useState(String(initialLimit));

  const handleSelectPreset = (val) => {
    setMaxParticipants(val);
    setCustomLimit(String(val));
  };

  const handleCustomLimitBlur = () => {
    const parsed = Number.parseInt(customLimit, 10);
    if (!Number.isNaN(parsed) && parsed >= 0 && parsed <= 100) {
      setMaxParticipants(parsed);
    }
  };

  return React.createElement(
    'main',
    {
      className: 'min-h-screen p-6 max-w-lg mx-auto',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement(SecurityTabPanel, {
      shouldReduceMotion: true,
      isHost: initialIsHost,
      serverInfo: {
        pendingApprovalRequests: [],
        approvedDevices: [],
      },
      roomSettings: {
        roomName: 'AirBridge Room',
        maxParticipants,
        allowUploads: true,
        allowChat: true,
        allowClipboard: true,
      },
      officePin: '1234',
      customPin: '',
      localEnabled: false,
      localRequireApproval: false,
      localRequireReceiveReview: false,
      defaultFolderInput: '~/Downloads/AirBridge',
      isSavingDefaultFolder: false,
      defaultFolderError: '',
      customLimit,
      approvingId: null,
      isGeneratingPin: false,
      copiedPin: false,
      copiedLink: false,
      copiedFingerprint: false,
      auditState: { loading: false, error: '', events: [] },
      auditViewState: 'empty',
      expandedAuditIds: new Set(),
      installedVersionTag: 'v1.1.0',
      hasUpdateVaultDestination: false,
      hasUpdateRoomSettings: true,
      hasApproveDevice: false,
      onToggleProtection: () => {},
      onDefaultFolderInputChange: () => {},
      onSaveDefaultFolder: (e) => e.preventDefault(),
      onToggleReceiveReview: () => {},
      onCustomLimitChange: (val) => setCustomLimit(val),
      onCustomLimitBlur: handleCustomLimitBlur,
      onSelectRoomLimitPreset: handleSelectPreset,
      onToggleRequireApproval: () => {},
      onApproveDeviceDecision: async () => {},
      onGenerateNewPin: () => {},
      onCopyPin: () => {},
      onCopyLink: () => {},
      onCopyFingerprint: () => {},
      onRefreshAuditEvents: () => {},
      onToggleExpandedAuditId: () => {},
    })
  );
}

function HarnessApp() {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get('mode') || 'wizard';
  const isHost = params.get('isHost') !== 'false';
  const limit = Number.parseInt(params.get('limit') || '0', 10) || 0;

  if (mode === 'security') {
    return React.createElement(SecurityLimitHarness, {
      initialIsHost: isHost,
      initialLimit: limit,
    });
  }
  return React.createElement(WizardHarness);
}

createRoot(document.getElementById('root')).render(
  React.createElement(
    I18nProvider,
    null,
    React.createElement(
      LazyMotion,
      { features: domAnimation, strict: true },
      React.createElement(HarnessApp)
    )
  )
);
`;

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
  const fallbacks = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const candidate of fallbacks) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function maybeScreenshot(page, filename) {
  const dir = process.env.A11Y_SCREENSHOT_DIR;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, filename) });
}

async function testOnTheGoModalStepSemantics(browser, baseUrl) {
  console.log('Testing OnTheGoModal wizard step ARIA semantics...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
  });

  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/wizard-room-limit-a11y.html?mode=wizard`);

    const dialog = page.getByRole('dialog');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });

    const nav = dialog.getByRole('navigation', { name: 'Setup progress' });
    await nav.waitFor({ state: 'visible', timeout: 5000 });

    // Verify ordered list structure: 2 accessible step items + 1 aria-hidden connector
    const listStructure = await nav.evaluate((el) => {
      const ol = el.querySelector('ol');
      if (!ol) return null;
      const children = Array.from(ol.children);
      return {
        childTags: children.map((c) => c.tagName),
        accessibleItems: children.filter((c) => c.getAttribute('aria-hidden') !== 'true').length,
        hiddenConnectors: children.filter((c) => c.getAttribute('aria-hidden') === 'true').length,
      };
    });

    assert.ok(listStructure, 'Wizard stepper nav must contain an <ol> element');
    assert.deepEqual(
      listStructure.childTags,
      ['LI', 'LI', 'LI'],
      'Ordered list must only directly contain <li> elements'
    );
    assert.equal(listStructure.accessibleItems, 2, 'Wizard stepper must expose exactly 2 accessible list items');
    assert.equal(listStructure.hiddenConnectors, 1, 'Visual connector between steps must have aria-hidden="true"');

    // Step 1: "Devices" must have aria-current="step", "Setup" must be a button without aria-current
    const step1Current = nav.locator('[aria-current="step"]');
    assert.equal(await step1Current.count(), 1, 'Exactly one step must have aria-current="step" on step 1');
    assert.match(await step1Current.textContent(), /Devices/, 'Step 1 active element must be Devices');

    const step2Button = nav.getByRole('button', { name: /Setup/ });
    assert.equal(await step2Button.isVisible(), true, 'Step 2 must be an interactive button while on step 1');
    assert.equal(await step2Button.getAttribute('aria-current'), null, 'Inactive step 2 button must not have aria-current');

    await maybeScreenshot(page, 'on-the-go-wizard-step-1.png');

    // Axe check on Step 1 dialog
    const step1Axe = await new AxeBuilder({ page }).include('[role="dialog"]').analyze();
    assert.deepEqual(
      step1Axe.violations,
      [],
      `Expected 0 axe violations on OnTheGoModal step 1, got: ${JSON.stringify(step1Axe.violations)}`
    );

    // Advance to Step 2 via "Continue to Setup" button
    await dialog.getByRole('button', { name: /Continue to Setup/i }).click();

    await page.waitForFunction(
      () => {
        const current = document.querySelector('[role="dialog"] nav [aria-current="step"]');
        return Boolean(current && current.textContent && current.textContent.includes('Setup'));
      },
      null,
      { timeout: 5000 }
    );

    // Step 2: "Setup" must have aria-current="step", "Devices" must be a button without aria-current
    const step2Current = nav.locator('[aria-current="step"]');
    assert.equal(await step2Current.count(), 1, 'Exactly one step must have aria-current="step" on step 2');
    assert.match(await step2Current.textContent(), /Setup/, 'Step 2 active element must be Setup');

    const step1Button = nav.getByRole('button', { name: /Devices/ });
    assert.equal(await step1Button.isVisible(), true, 'Step 1 must become an interactive button while on step 2');
    assert.equal(await step1Button.getAttribute('aria-current'), null, 'Inactive step 1 button must not have aria-current');

    // Wait for AnimatePresence transition to finish rendering Step 2 content
    await dialog.getByRole('button', { name: /Back to Devices/i }).waitFor({ state: 'visible', timeout: 5000 });
    await maybeScreenshot(page, 'on-the-go-wizard-step-2.png');

    // Axe check on Step 2 dialog
    const step2Axe = await new AxeBuilder({ page }).include('[role="dialog"]').analyze();
    assert.deepEqual(
      step2Axe.violations,
      [],
      `Expected 0 axe violations on OnTheGoModal step 2, got: ${JSON.stringify(step2Axe.violations)}`
    );

    // Navigate back to Step 1 via the stepper button and verify aria-current moves back
    await step1Button.click();
    await page.waitForFunction(
      () => {
        const current = document.querySelector('[role="dialog"] nav [aria-current="step"]');
        return Boolean(current && current.textContent && current.textContent.includes('Devices'));
      },
      null,
      { timeout: 5000 }
    );
    assert.equal(await nav.locator('[aria-current="step"]').count(), 1, 'Exactly one step must have aria-current="step" after returning to step 1');

    console.log('  [PASS] OnTheGoModal wizard step ARIA semantics');
  } finally {
    await context.close();
  }
}

async function readPresetStates(group) {
  return group.locator('button').evaluateAll((buttons) =>
    buttons.map((btn) => ({
      label: btn.textContent?.trim() ?? '',
      pressed: btn.getAttribute('aria-pressed'),
      disabled: btn.disabled,
    }))
  );
}

async function testSecurityTabPanelRoomLimitSemantics(browser, baseUrl) {
  console.log('Testing SecurityTabPanel room limit preset group ARIA semantics...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
  });

  try {
    // 1. Host mode: preset switching & custom non-preset value
    const page = await context.newPage();
    await page.goto(`${baseUrl}/wizard-room-limit-a11y.html?mode=security&isHost=true&limit=0`);

    const group = page.getByRole('group', { name: 'People Limit' });
    await group.waitFor({ state: 'visible', timeout: 5000 });

    const initialStates = await readPresetStates(group);
    assert.equal(initialStates.length, 5, 'People Limit group must render 5 preset buttons');
    assert.deepEqual(
      initialStates,
      [
        { label: 'Unlimited', pressed: 'true', disabled: false },
        { label: '2', pressed: 'false', disabled: false },
        { label: '5', pressed: 'false', disabled: false },
        { label: '10', pressed: 'false', disabled: false },
        { label: '20', pressed: 'false', disabled: false },
      ],
      'Initial preset states must mark Unlimited as aria-pressed="true" and others as "false"'
    );

    // Click preset "5"
    await group.getByRole('button', { name: '5', exact: true }).click();
    const afterPresetClick = await readPresetStates(group);
    assert.deepEqual(
      afterPresetClick,
      [
        { label: 'Unlimited', pressed: 'false', disabled: false },
        { label: '2', pressed: 'false', disabled: false },
        { label: '5', pressed: 'true', disabled: false },
        { label: '10', pressed: 'false', disabled: false },
        { label: '20', pressed: 'false', disabled: false },
      ],
      'Clicking preset 5 must update aria-pressed="true" exclusively on 5'
    );
    await maybeScreenshot(page, 'security-room-limit-host-preset-5.png');

    // Enter a custom non-preset value (7) in the number input and blur
    const numberInput = page.locator('input[type="number"]');
    await numberInput.fill('7');
    await numberInput.blur();

    const afterCustomValue = await readPresetStates(group);
    assert.deepEqual(
      afterCustomValue,
      [
        { label: 'Unlimited', pressed: 'false', disabled: false },
        { label: '2', pressed: 'false', disabled: false },
        { label: '5', pressed: 'false', disabled: false },
        { label: '10', pressed: 'false', disabled: false },
        { label: '20', pressed: 'false', disabled: false },
      ],
      'Entering a custom non-preset value (7) must set aria-pressed="false" on all 5 preset buttons'
    );

    // Axe check scoped to the People Limit group
    const groupAxe = await new AxeBuilder({ page })
      .include('[role="group"][aria-label="People Limit"]')
      .analyze();
    assert.deepEqual(
      groupAxe.violations,
      [],
      `Expected 0 axe violations on People Limit group, got: ${JSON.stringify(groupAxe.violations)}`
    );

    // 2. Non-host mode: disabled preset buttons must still expose aria-pressed={active}
    await page.goto(`${baseUrl}/wizard-room-limit-a11y.html?mode=security&isHost=false&limit=10`);
    const readonlyGroup = page.getByRole('group', { name: 'People Limit' });
    await readonlyGroup.waitFor({ state: 'visible', timeout: 5000 });

    const nonHostStates = await readPresetStates(readonlyGroup);
    assert.deepEqual(
      nonHostStates,
      [
        { label: 'Unlimited', pressed: 'false', disabled: true },
        { label: '2', pressed: 'false', disabled: true },
        { label: '5', pressed: 'false', disabled: true },
        { label: '10', pressed: 'true', disabled: true },
        { label: '20', pressed: 'false', disabled: true },
      ],
      'Non-host disabled preset buttons must still expose aria-pressed="true" for the active limit (10)'
    );
    await maybeScreenshot(page, 'security-room-limit-non-host-preset-10.png');

    console.log('  [PASS] SecurityTabPanel room limit preset group ARIA semantics');
  } finally {
    await context.close();
  }
}

async function main() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'error',
    server: {
      host: '127.0.0.1',
      port: 0,
      strictPort: false,
    },
    plugins: [
      {
        name: 'airbridge-wizard-room-limit-a11y-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            const urlPath = req.url ? req.url.split('?')[0] : '';
            if (urlPath === '/wizard-room-limit-a11y.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@wizard-room-limit-a11y-harness') return '\0wizard-room-limit-a11y-harness';
          return null;
        },
        load(id) {
          if (id === '\0wizard-room-limit-a11y-harness') return HARNESS_ENTRY;
          return null;
        },
      },
    ],
  });

  await server.listen();
  const address = server.httpServer?.address();
  const port = typeof address === 'object' && address ? address.port : 5173;
  const baseUrl = `http://127.0.0.1:${port}`;

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  try {
    await testOnTheGoModalStepSemantics(browser, baseUrl);
    await testSecurityTabPanelRoomLimitSemantics(browser, baseUrl);
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\nAll wizard and room limit accessibility tests passed.');
}

main().catch((err) => {
  console.error('Wizard and room limit accessibility test failed:', err);
  process.exit(1);
});
