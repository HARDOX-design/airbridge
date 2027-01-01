import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const bundled = chromium.executablePath();
  if (bundled && fs.existsSync(bundled)) {
    return undefined;
  }
  const fallbacks = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const candidate of fallbacks) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function parseRgb(colorStr) {
  const match = String(colorStr || '').match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/);
  if (!match) return null;
  return {
    r: Number(match[1]),
    g: Number(match[2]),
    b: Number(match[3]),
    a: match[4] === undefined ? 1 : Number(match[4]),
  };
}

function relativeLuminance(rgb) {
  const channel = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b);
}

function contrastRatio(fgStr, bgStr) {
  const fg = parseRgb(fgStr);
  const bg = parseRgb(bgStr);
  assert.ok(fg && bg, `Unable to parse colors: fg="${fgStr}", bg="${bgStr}"`);
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

async function createJoinContext(browser, theme, viewport = { width: 320, height: 568 }) {
  const context = await browser.newContext({
    viewport,
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  await context.addInitScript((selectedTheme) => {
    localStorage.setItem('airbridge_theme', selectedTheme);
    document.documentElement.classList.toggle('dark', selectedTheme === 'dark');
    document.documentElement.classList.toggle('light', selectedTheme === 'light');
  }, theme);
  return context;
}

async function auditJoinTheme(browser, baseUrl, theme, screenshotDir) {
  const context = await createJoinContext(browser, theme, { width: 320, height: 568 });
  try {
    const page = await context.newPage();

    let redeemCalls = 0;
    let mode = 'error';
    await page.route('**/api/office/redeem-code', async (route) => {
      redeemCalls += 1;
      if (mode === 'error') {
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Invalid or expired pairing code.' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          pendingApproval: true,
          deviceId: 'dev_join_audit_1',
          token: 'sess_join_audit_1',
          deviceToken: 'dtok_join_audit_1',
          message: 'Code verified. Waiting for host approval...',
        }),
      });
    });

    await page.route('**/api/office/pairing-events', async (route) => {
      await route.fulfill({ status: 503, contentType: 'text/plain', body: 'SSE unavailable' });
    });

    await page.route('**/api/office/approval-status', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ approved: false }),
      });
    });

    await page.goto(`${baseUrl}/join`, { waitUntil: 'networkidle' });
    await page.waitForSelector('h1:has-text("Enter 6-digit pairing code")', { timeout: 10000 });

    // 1. WCAG 2.2 SC 1.4.10 Reflow at 320x568 CSS px
    const layoutMetrics = await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('.digit-input'));
      const card = document.querySelector('main');
      const cardStyle = card ? window.getComputedStyle(card) : null;
      const backLink = document.querySelector('a[href="/"]');
      const backLinkRect = backLink ? backLink.getBoundingClientRect() : null;
      const submitBtn = document.querySelector('#join-submit');
      const submitRect = submitBtn ? submitBtn.getBoundingClientRect() : null;
      return {
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        cardBg: cardStyle?.backgroundColor || '',
        inputCount: inputs.length,
        inputs: inputs.map((el) => {
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          return {
            left: rect.left,
            right: rect.right,
            width: rect.width,
            height: rect.height,
            borderColor: style.borderTopColor,
            backgroundColor: style.backgroundColor,
          };
        }),
        backLinkRect: backLinkRect
          ? { width: backLinkRect.width, height: backLinkRect.height }
          : null,
        submitRect: submitRect
          ? { width: submitRect.width, height: submitRect.height }
          : null,
      };
    });

    assert.equal(layoutMetrics.inputCount, 6, `${theme}: expected 6 .digit-input fields`);
    assert.ok(
      layoutMetrics.scrollWidth <= 320,
      `${theme}: expected scrollWidth <= 320 at 320px viewport, got ${layoutMetrics.scrollWidth}`
    );
    for (let i = 0; i < layoutMetrics.inputs.length; i += 1) {
      const box = layoutMetrics.inputs[i];
      assert.ok(
        box.left >= 0 && box.right <= 320.5,
        `${theme}: digit input ${i} overflows 320px viewport (left=${box.left}, right=${box.right})`
      );
      assert.ok(
        box.width >= 24 && box.height >= 24,
        `${theme}: digit input ${i} smaller than 24x24px (${box.width}x${box.height})`
      );

      // 2. WCAG 2.2 SC 1.4.11 Non-text contrast (>= 3:1 border vs card background)
      const borderContrast = contrastRatio(box.borderColor, layoutMetrics.cardBg);
      assert.ok(
        borderContrast >= 3.0,
        `${theme}: digit input ${i} border contrast ${borderContrast.toFixed(2)}:1 (< 3:1) (${box.borderColor} on ${layoutMetrics.cardBg})`
      );
    }

    // 3. WCAG 2.2 SC 2.5.8 Target Size (>= 24x24px for back link and submit button)
    assert.ok(layoutMetrics.backLinkRect, `${theme}: expected back link a[href="/"]`);
    assert.ok(
      layoutMetrics.backLinkRect.width >= 24 && layoutMetrics.backLinkRect.height >= 24,
      `${theme}: Open AirBridge directly link measures ${layoutMetrics.backLinkRect.width.toFixed(1)}x${layoutMetrics.backLinkRect.height.toFixed(1)}px (< 24x24px)`
    );
    assert.ok(
      layoutMetrics.submitRect && layoutMetrics.submitRect.width >= 24 && layoutMetrics.submitRect.height >= 24,
      `${theme}: Join Room submit button must be >= 24x24px`
    );

    // 4. WCAG 2.2 SC 1.4.11 Keyboard :focus-visible outline check
    await page.locator('h1').click();
    await page.keyboard.press('Tab');
    const focusStyle = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el) return null;
      const style = window.getComputedStyle(el);
      const card = document.querySelector('main');
      const cardBg = card ? window.getComputedStyle(card).backgroundColor : '';
      return {
        isDigitInput: el.classList.contains('digit-input'),
        outlineStyle: style.outlineStyle,
        outlineWidth: parseFloat(style.outlineWidth),
        outlineColor: style.outlineColor,
        cardBg,
      };
    });
    assert.ok(focusStyle && focusStyle.isDigitInput, `${theme}: expected Tab to focus first .digit-input`);
    assert.notEqual(focusStyle.outlineStyle, 'none', `${theme}: .digit-input must not suppress :focus-visible outline`);
    assert.ok(
      focusStyle.outlineWidth >= 2,
      `${theme}: expected :focus-visible outlineWidth >= 2px, got ${focusStyle.outlineWidth}px`
    );
    const focusContrast = contrastRatio(focusStyle.outlineColor, focusStyle.cardBg);
    assert.ok(
      focusContrast >= 3.0,
      `${theme}: :focus-visible outline contrast ${focusContrast.toFixed(2)}:1 (< 3:1)`
    );

    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({
        path: path.join(screenshotDir, `join-320-${theme}-focus.png`),
        fullPage: true,
      });
    }

    // Baseline axe-core check (full WCAG + color-contrast) and idle ARIA state
    const idleAria = await page.locator('.digit-input').evaluateAll((els) =>
      els.map((el) => ({
        invalid: el.getAttribute('aria-invalid'),
        describedBy: el.getAttribute('aria-describedby'),
        autoComplete: el.getAttribute('autocomplete'),
      }))
    );
    assert.equal(idleAria[0].autoComplete, 'one-time-code', `${theme}: first digit input must keep autocomplete="one-time-code"`);
    for (let i = 0; i < idleAria.length; i += 1) {
      assert.equal(idleAria[i].invalid, 'false', `${theme}: idle digit ${i} should not have aria-invalid="true"`);
      assert.equal(idleAria[i].describedBy, null, `${theme}: idle digit ${i} should not have aria-describedby`);
    }

    const baseAxe = await new AxeBuilder({ page }).analyze();
    assert.deepEqual(
      baseAxe.violations,
      [],
      `${theme}: axe violations on /join default state: ${JSON.stringify(baseAxe.violations)}`
    );

    // 4b. Preserve keyboard navigation (ArrowRight, ArrowLeft, Backspace)
    await page.locator('.digit-input').first().focus();
    await page.keyboard.type('12');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-index')), '2');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-index')), '1');
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-index')), '2');
    await page.keyboard.press('Backspace');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-index')), '1');
    assert.equal(await page.locator('.digit-input').nth(1).inputValue(), '');
    await page.keyboard.press('Backspace');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-index')), '0');
    assert.equal(await page.locator('.digit-input').nth(0).inputValue(), '');

    // 5. WCAG 2.2 SC 3.2.2 On Input: typing 6 digits must NOT auto-submit
    await page.keyboard.type('123456');
    await page.waitForTimeout(200);
    assert.equal(redeemCalls, 0, `${theme}: typing 6 digits must not auto-submit /api/office/redeem-code`);
    assert.equal(await page.locator('#join-submit').isDisabled(), false, `${theme}: Join Room button should be enabled after 6 digits`);

    // Explicit click submits -> error state -> verify SC 1.4.3 (>= 4.5:1)
    await page.locator('#join-submit').click();
    await page.waitForSelector('[data-testid="join-status"]:has-text("Invalid or expired pairing code.")', { timeout: 5000 });
    assert.equal(redeemCalls, 1, `${theme}: clicking Join Room should submit once`);

    const errorContrast = await page.evaluate(() => {
      const status = document.querySelector('[data-testid="join-status"]');
      const card = document.querySelector('main');
      const inputs = Array.from(document.querySelectorAll('.digit-input'));
      return {
        fg: status ? window.getComputedStyle(status).color : '',
        bg: card ? window.getComputedStyle(card).backgroundColor : '',
        id: status?.getAttribute('id'),
        role: status?.getAttribute('role'),
        live: status?.getAttribute('aria-live'),
        inputAria: inputs.map((el) => ({
          invalid: el.getAttribute('aria-invalid'),
          describedBy: el.getAttribute('aria-describedby'),
        })),
      };
    });
    assert.equal(errorContrast.id, 'join-status');
    assert.equal(errorContrast.role, 'alert');
    assert.equal(errorContrast.live, 'assertive');
    for (let i = 0; i < errorContrast.inputAria.length; i += 1) {
      assert.equal(
        errorContrast.inputAria[i].invalid,
        'true',
        `${theme}: error state digit ${i} must have aria-invalid="true"`
      );
      assert.equal(
        errorContrast.inputAria[i].describedBy,
        'join-status',
        `${theme}: error state digit ${i} must have aria-describedby="join-status"`
      );
    }
    const errorRatio = contrastRatio(errorContrast.fg, errorContrast.bg);
    assert.ok(
      errorRatio >= 4.5,
      `${theme}: error status contrast ${errorRatio.toFixed(2)}:1 (< 4.5:1) (${errorContrast.fg} on ${errorContrast.bg})`
    );

    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({
        path: path.join(screenshotDir, `join-320-${theme}-error.png`),
        fullPage: true,
      });
    }

    const errorAxe = await new AxeBuilder({ page }).analyze();
    assert.deepEqual(errorAxe.violations, [], `${theme}: axe violations on error state: ${JSON.stringify(errorAxe.violations)}`);

    // 6. Paste 6 digits must NOT auto-submit; explicit Enter submits -> pendingApproval success state
    mode = 'pending';
    await page.locator('.digit-input').first().focus();
    await page.evaluate(() => {
      const first = document.querySelector('.digit-input');
      const dt = new DataTransfer();
      dt.setData('text/plain', '654-321');
      first.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await page.waitForTimeout(200);
    assert.equal(redeemCalls, 1, `${theme}: pasting 6 digits must not auto-submit /api/office/redeem-code`);

    const pastedValues = await page.locator('.digit-input').evaluateAll((els) => els.map((el) => el.value));
    assert.deepEqual(pastedValues, ['6', '5', '4', '3', '2', '1']);
    assert.equal(await page.locator('#join-submit').isDisabled(), false);

    // Submit via Enter key
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="join-status"]:has-text("Code verified. Waiting for host approval...")', {
      timeout: 5000,
    });
    assert.equal(redeemCalls, 2, `${theme}: pressing Enter should submit once`);

    const successContrast = await page.evaluate(() => {
      const status = document.querySelector('[data-testid="join-status"]');
      const card = document.querySelector('main');
      const inputs = Array.from(document.querySelectorAll('.digit-input'));
      return {
        fg: status ? window.getComputedStyle(status).color : '',
        bg: card ? window.getComputedStyle(card).backgroundColor : '',
        role: status?.getAttribute('role'),
        live: status?.getAttribute('aria-live'),
        deviceId: localStorage.getItem('airbridge_device_id'),
        sessionToken: sessionStorage.getItem('airbridge_session_token'),
        deviceToken: sessionStorage.getItem('airbridge_device_token'),
        inputAria: inputs.map((el) => ({
          invalid: el.getAttribute('aria-invalid'),
          describedBy: el.getAttribute('aria-describedby'),
        })),
      };
    });
    assert.equal(successContrast.role, 'status');
    assert.equal(successContrast.live, 'polite');
    for (let i = 0; i < successContrast.inputAria.length; i += 1) {
      assert.equal(
        successContrast.inputAria[i].invalid,
        'false',
        `${theme}: success/verifying digit ${i} must clear aria-invalid`
      );
      assert.equal(
        successContrast.inputAria[i].describedBy,
        null,
        `${theme}: success/verifying digit ${i} must clear aria-describedby`
      );
    }
    assert.equal(successContrast.deviceId, 'dev_join_audit_1');
    assert.equal(successContrast.sessionToken, 'sess_join_audit_1');
    assert.equal(successContrast.deviceToken, 'dtok_join_audit_1');

    const successRatio = contrastRatio(successContrast.fg, successContrast.bg);
    assert.ok(
      successRatio >= 4.5,
      `${theme}: success status contrast ${successRatio.toFixed(2)}:1 (< 4.5:1) (${successContrast.fg} on ${successContrast.bg})`
    );

    const successAxe = await new AxeBuilder({ page }).analyze();
    assert.deepEqual(successAxe.violations, [], `${theme}: axe violations on success state: ${JSON.stringify(successAxe.violations)}`);

    const cancelRect = await page.evaluate(() => {
      const btn = document.querySelector('[data-testid="join-cancel"]');
      if (!btn) return null;
      const rect = btn.getBoundingClientRect();
      return { width: rect.width, height: rect.height };
    });
    assert.ok(cancelRect, `${theme}: expected inline cancel button [data-testid="join-cancel"] during pendingApproval`);
    assert.ok(
      cancelRect.width >= 24 && cancelRect.height >= 24,
      `${theme}: cancel button measures ${cancelRect.width.toFixed(1)}x${cancelRect.height.toFixed(1)}px (< 24x24px)`
    );

    if (screenshotDir) {
      await page.screenshot({
        path: path.join(screenshotDir, `join-320-${theme}-success.png`),
        fullPage: true,
      });
    }

    console.log(
      `  [PASS] /join (${theme} @ 320x568): scrollWidth=${layoutMetrics.scrollWidth}px, ` +
        `focus=${focusContrast.toFixed(2)}:1, error=${errorRatio.toFixed(2)}:1, success=${successRatio.toFixed(2)}:1, ` +
        `backLink=${layoutMetrics.backLinkRect.width.toFixed(1)}x${layoutMetrics.backLinkRect.height.toFixed(1)}px`
    );
  } finally {
    await context.close();
  }
}

async function testApprovalPollingAndRedirect(browser, baseUrl) {
  const context = await createJoinContext(browser, 'light', { width: 390, height: 844 });
  try {
    const page = await context.newPage();
    let pollCount = 0;
    let seenDeviceIdHeader = '';

    await page.route('**/api/office/redeem-code', async (route) => {
      const payload = route.request().postDataJSON();
      assert.equal(payload.code, '987654');
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          pendingApproval: true,
          deviceId: 'dev_poll_1',
          token: 'sess_poll_1',
          deviceToken: 'dtok_poll_1',
        }),
      });
    });

    await page.route('**/api/office/pairing-events', async (route) => {
      await route.fulfill({ status: 503, contentType: 'text/plain', body: 'SSE unavailable' });
    });

    await page.route('**/api/office/approval-status', async (route) => {
      pollCount += 1;
      seenDeviceIdHeader = route.request().headers()['x-airbridge-device-id'] || '';
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ approved: pollCount >= 1 }),
      });
    });

    // Stub root navigation so redirect completes cleanly without needing backend WS
    await page.route(`${baseUrl}/`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<!doctype html><html><body><div id="redirected-home">Home</div></body></html>',
      });
    });

    await page.goto(`${baseUrl}/join`, { waitUntil: 'networkidle' });
    await page.waitForSelector('h1:has-text("Enter 6-digit pairing code")', { timeout: 10000 });
    await page.locator('.digit-input').first().focus();
    await page.keyboard.type('987654');
    await page.locator('#join-submit').click();

    await page.waitForSelector('#redirected-home', { timeout: 6000 });
    assert.ok(pollCount >= 1, 'Expected approval-status polling before redirect');
    assert.equal(seenDeviceIdHeader, 'dev_poll_1', 'Expected x-airbridge-device-id header on fallback poll');
    console.log('  [PASS] /join pendingApproval polls /api/office/approval-status with x-airbridge-device-id and redirects to /');
  } finally {
    await context.close();
  }
}

async function addMockEventSource(context) {
  await context.addInitScript(() => {
    const instances = [];
    class MockEventSource {
      constructor(url) {
        this.url = url;
        this.closed = false;
        this.listeners = new Map();
        this.onerror = null;
        instances.push(this);
      }
      addEventListener(type, cb) {
        if (!this.listeners.has(type)) {
          this.listeners.set(type, new Set());
        }
        this.listeners.get(type).add(cb);
      }
      removeEventListener(type, cb) {
        this.listeners.get(type)?.delete(cb);
      }
      close() {
        this.closed = true;
      }
      __emit(type, data) {
        const event = { type, data: typeof data === 'string' ? data : JSON.stringify(data) };
        for (const cb of this.listeners.get(type) || []) {
          cb(event);
        }
      }
      __triggerError() {
        if (typeof this.onerror === 'function') {
          this.onerror(new Event('error'));
        }
      }
    }
    window.__mockEventSources = instances;
    window.EventSource = MockEventSource;
  });
}

async function testSseApprovalDenied(browser, baseUrl, screenshotDir) {
  const context = await createJoinContext(browser, 'dark', { width: 1024, height: 768 });
  await addMockEventSource(context);
  try {
    const page = await context.newPage();
    let pollCount = 0;

    await page.route('**/api/office/redeem-code', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          pendingApproval: true,
          deviceId: 'dev_sse_denied_1',
          token: 'sess_sse_1',
          deviceToken: 'dtok_sse_1',
          message: 'Code verified. Waiting for host approval...',
        }),
      });
    });

    await page.route('**/api/office/approval-status', async (route) => {
      pollCount += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'pending', approved: false, pending: true, denied: false, expired: false }),
      });
    });

    await page.goto(`${baseUrl}/join`, { waitUntil: 'networkidle' });
    await page.waitForSelector('h1:has-text("Enter 6-digit pairing code")', { timeout: 10000 });
    await page.locator('.digit-input').first().focus();
    await page.keyboard.type('112233');
    await page.locator('#join-submit').click();

    await page.waitForSelector('[data-testid="join-cancel"]', { timeout: 5000 });
    const sseState = await page.evaluate(() => ({
      count: window.__mockEventSources.length,
      url: window.__mockEventSources[0]?.url || '',
      closed: window.__mockEventSources[0]?.closed ?? true,
      inputsDisabled: Array.from(document.querySelectorAll('.digit-input')).every((el) => el.disabled),
    }));
    assert.equal(sseState.count, 1, 'Expected EventSource to open once on pendingApproval');
    assert.ok(sseState.url.endsWith('/api/office/pairing-events'), `Unexpected SSE url: ${sseState.url}`);
    assert.equal(sseState.closed, false, 'Expected EventSource to remain open while waiting');
    assert.equal(sseState.inputsDisabled, true, 'Expected digit inputs to stay disabled while waiting');
    assert.equal(pollCount, 0, 'Expected no fallback polling while SSE is healthy');

    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({
        path: path.join(screenshotDir, 'join-desktop-dark-waiting.png'),
      });
    }

    // Host denies access over SSE
    await page.evaluate(() => {
      window.__mockEventSources[0].__emit('approval_resolved', {
        deviceId: 'dev_sse_denied_1',
        approved: false,
        status: 'denied',
      });
    });

    await page.waitForSelector(
      '[data-testid="join-status"]:has-text("Access denied by host. Ask the host for a new 6-digit code.")',
      { timeout: 5000 }
    );
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-index') === '0', { timeout: 2000 });

    const deniedState = await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('.digit-input'));
      const status = document.querySelector('[data-testid="join-status"]');
      return {
        sseClosed: window.__mockEventSources[0]?.closed ?? false,
        cancelVisible: Boolean(document.querySelector('[data-testid="join-cancel"]')),
        allEnabled: inputs.every((el) => !el.disabled),
        allEmpty: inputs.every((el) => el.value === ''),
        allInvalid: inputs.every((el) => el.getAttribute('aria-invalid') === 'true'),
        allDescribedByStatus: inputs.every((el) => el.getAttribute('aria-describedby') === 'join-status'),
        activeIndex: document.activeElement?.getAttribute('data-index') ?? null,
        role: status?.getAttribute('role'),
        live: status?.getAttribute('aria-live'),
      };
    });
    assert.equal(deniedState.sseClosed, true, 'Expected EventSource to close on denial');
    assert.equal(deniedState.cancelVisible, false, 'Expected cancel button to hide after denial');
    assert.equal(deniedState.allEnabled, true, 'Expected all 6 inputs to re-enable after denial');
    assert.equal(deniedState.allEmpty, true, 'Expected all 6 inputs to clear after denial');
    assert.equal(deniedState.allInvalid, true, 'Expected all 6 inputs to set aria-invalid="true" on denial');
    assert.equal(deniedState.allDescribedByStatus, true, 'Expected all 6 inputs to reference join-status on denial');
    assert.equal(deniedState.activeIndex, '0', 'Expected focus to move to digit 1 after denial');
    assert.equal(deniedState.role, 'alert');
    assert.equal(deniedState.live, 'assertive');

    const deniedAxe = await new AxeBuilder({ page }).analyze();
    assert.deepEqual(deniedAxe.violations, [], `Desktop dark denied state axe violations: ${JSON.stringify(deniedAxe.violations)}`);

    if (screenshotDir) {
      await page.screenshot({
        path: path.join(screenshotDir, 'join-desktop-dark-denied.png'),
      });
    }

    console.log('  [PASS] /join SSE approval_resolved (denied) unlocks/clears inputs, focuses digit 1, and announces alert');
  } finally {
    await context.close();
  }
}

async function testFallbackPollingExpired(browser, baseUrl) {
  const context = await createJoinContext(browser, 'light', { width: 390, height: 844 });
  await addMockEventSource(context);
  try {
    const page = await context.newPage();
    let pollCount = 0;
    let seenDeviceId = '';

    await page.route('**/api/office/redeem-code', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          pendingApproval: true,
          deviceId: 'dev_poll_expired_1',
          message: 'Code verified. Waiting for host approval...',
        }),
      });
    });

    await page.route('**/api/office/approval-status', async (route) => {
      pollCount += 1;
      seenDeviceId = route.request().headers()['x-airbridge-device-id'] || '';
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'expired',
          approved: false,
          pending: false,
          denied: false,
          expired: true,
          deviceId: 'dev_poll_expired_1',
        }),
      });
    });

    await page.goto(`${baseUrl}/join`, { waitUntil: 'networkidle' });
    await page.waitForSelector('h1:has-text("Enter 6-digit pairing code")', { timeout: 10000 });
    await page.locator('.digit-input').first().focus();
    await page.keyboard.type('445566');
    await page.locator('#join-submit').click();
    await page.waitForSelector('[data-testid="join-cancel"]', { timeout: 5000 });

    // Trigger SSE error to force fallback polling
    await page.evaluate(() => {
      window.__mockEventSources[0].__triggerError();
    });

    await page.waitForSelector(
      '[data-testid="join-status"]:has-text("Approval request expired. Ask the host for a new 6-digit code.")',
      { timeout: 5000 }
    );
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-index') === '0', { timeout: 2000 });

    assert.equal(seenDeviceId, 'dev_poll_expired_1', 'Expected x-airbridge-device-id on fallback poll');
    const expiredState = await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('.digit-input'));
      const status = document.querySelector('[data-testid="join-status"]');
      return {
        sseClosed: window.__mockEventSources[0]?.closed ?? false,
        allEnabled: inputs.every((el) => !el.disabled),
        allEmpty: inputs.every((el) => el.value === ''),
        allInvalid: inputs.every((el) => el.getAttribute('aria-invalid') === 'true'),
        allDescribedByStatus: inputs.every((el) => el.getAttribute('aria-describedby') === 'join-status'),
        activeIndex: document.activeElement?.getAttribute('data-index') ?? null,
        role: status?.getAttribute('role'),
        live: status?.getAttribute('aria-live'),
      };
    });
    assert.equal(expiredState.sseClosed, true);
    assert.equal(expiredState.allEnabled, true);
    assert.equal(expiredState.allEmpty, true);
    assert.equal(expiredState.allInvalid, true);
    assert.equal(expiredState.allDescribedByStatus, true);
    assert.equal(expiredState.activeIndex, '0');
    assert.equal(expiredState.role, 'alert');
    assert.equal(expiredState.live, 'assertive');

    const countAfterResolve = pollCount;
    await page.waitForTimeout(2300);
    assert.equal(pollCount, countAfterResolve, 'Expected fallback polling to stop after expiration');
    console.log('  [PASS] /join SSE error falls back to /api/office/approval-status with x-airbridge-device-id and handles expired');
  } finally {
    await context.close();
  }
}

async function testCancelWaitingStopsSseAndPolling(browser, baseUrl) {
  const context = await createJoinContext(browser, 'light', { width: 390, height: 844 });
  await addMockEventSource(context);
  try {
    const page = await context.newPage();
    let pollCount = 0;

    await page.route('**/api/office/redeem-code', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          pendingApproval: true,
          deviceId: 'dev_cancel_1',
          message: 'Code verified. Waiting for host approval...',
        }),
      });
    });

    await page.route('**/api/office/approval-status', async (route) => {
      pollCount += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'pending', approved: false, pending: true, denied: false, expired: false }),
      });
    });

    await page.goto(`${baseUrl}/join`, { waitUntil: 'networkidle' });
    await page.waitForSelector('h1:has-text("Enter 6-digit pairing code")', { timeout: 10000 });
    await page.locator('.digit-input').first().focus();
    await page.keyboard.type('778899');
    await page.locator('#join-submit').click();
    await page.waitForSelector('[data-testid="join-cancel"]', { timeout: 5000 });

    await page.locator('[data-testid="join-cancel"]').click();

    await page.waitForFunction(
      () => !document.querySelector('[data-testid="join-cancel"]') &&
        Array.from(document.querySelectorAll('.digit-input')).every((el) => !el.disabled) &&
        document.activeElement?.getAttribute('data-index') === '0',
      { timeout: 5000 }
    );

    const cancelState = await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('.digit-input'));
      return {
        sseClosed: window.__mockEventSources[0]?.closed ?? false,
        allEmpty: inputs.every((el) => el.value === ''),
        activeIndex: document.activeElement?.getAttribute('data-index') ?? null,
        statusText: document.querySelector('[data-testid="join-status"]')?.textContent?.trim() || '',
      };
    });
    assert.equal(cancelState.sseClosed, true, 'Expected cancel button to close EventSource');
    assert.equal(cancelState.allEmpty, true, 'Expected cancel button to clear all 6 digits');
    assert.equal(cancelState.activeIndex, '0', 'Expected cancel button to focus digit 1');
    assert.equal(cancelState.statusText, '', 'Expected cancel button to clear waiting status');

    await page.waitForTimeout(2300);
    assert.equal(pollCount, 0, 'Expected no polling after clicking cancel');
    console.log('  [PASS] /join inline cancel closes SSE, stops polling, unlocks/clears digits, and focuses digit 1');
  } finally {
    await context.close();
  }
}

async function testOfficeLockModalFallbackDeniedAndExpired(browser, baseUrl) {
  for (const scenario of [
    {
      name: 'denied',
      payload: { status: 'denied', approved: false, pending: false, denied: true, expired: false },
      expectedError: 'Access denied by host. Enter the PIN again to request access.',
    },
    {
      name: 'expired',
      payload: { status: 'expired', approved: false, pending: false, denied: false, expired: true },
      expectedError: 'Approval request expired. Enter the PIN again to request access.',
    },
  ]) {
    const context = await createJoinContext(browser, 'dark', { width: 1024, height: 768 });
    try {
      const page = await context.newPage();
      let pollCount = 0;

      const mockServerInfo = {
        primaryIp: '192.168.1.42',
        allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
        port: 3000,
        isHost: false,
        officeSecurity: {
          enabled: true,
          authenticated: false,
          requiresAuth: true,
          requireApproval: true,
          isPendingApproval: true,
          isApproved: false,
        },
        approvedDevices: [],
        pendingApprovalRequests: [],
      };

      // Deliver initial locked/pending state over WebSocket, then disconnect once waiting UI is visible
      let activeWs = null;
      let allowConnect = true;
      await page.routeWebSocket(/\/ws/, (ws) => {
        if (!allowConnect) {
          try {
            ws.close();
          } catch {}
          return;
        }
        activeWs = ws;
        setTimeout(() => {
          try {
            ws.send(
              JSON.stringify({
                type: 'auth_required',
                officeSecurity: true,
              })
            );
          } catch {}
        }, 50);
      });

      await page.route('**/api/info', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(mockServerInfo),
        })
      );

      await page.route('**/api/room-settings', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            roomName: 'AirBridge Room',
            maxParticipants: 0,
            allowUploads: true,
            allowChat: true,
            allowClipboard: true,
          }),
        })
      );

      await page.route('**/api/share-links', (route) =>
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ links: [] }) })
      );

      await page.route('**/api/update/status', (route) =>
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ updateAvailable: false }) })
      );

      await page.route('**/api/files', (route) =>
        route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'Locked' }) })
      );

      await page.route('**/api/office/approval-status', (route) => {
        pollCount += 1;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(scenario.payload),
        });
      });

      await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('text=Waiting for Host Approval', { timeout: 20000 });
      assert.equal(pollCount, 0, `OfficeLockModal (${scenario.name}): expected no fallback polling while WebSocket is connected`);

      // Simulate WebSocket drop so OfficeLockModal switches to fallback polling
      allowConnect = false;
      try {
        activeWs?.close();
      } catch {}

      await page.waitForSelector(`#office-pin-error:has-text("${scenario.expectedError}")`, { timeout: 6000 });
      const errorMeta = await page.evaluate(() => {
        const el = document.querySelector('#office-pin-error');
        const pinInput = document.querySelector('input[aria-label="4-digit Office Room PIN"]');
        return {
          role: el?.getAttribute('role'),
          hasPinInput: Boolean(pinInput),
        };
      });
      assert.equal(errorMeta.role, 'alert', `OfficeLockModal (${scenario.name}): expected role="alert" on #office-pin-error`);
      assert.equal(errorMeta.hasPinInput, true, `OfficeLockModal (${scenario.name}): expected PIN input to return after exiting waiting mode`);
      assert.ok(pollCount >= 1, `OfficeLockModal (${scenario.name}): expected fallback poll to /api/office/approval-status`);

      const countAfterResolve = pollCount;
      await page.waitForTimeout(2300);
      assert.equal(pollCount, countAfterResolve, `OfficeLockModal (${scenario.name}): expected polling to stop after ${scenario.name}`);
      console.log(`  [PASS] OfficeLockModal fallback poll (${scenario.name}) exits waiting mode, stops polling, and shows assertive error`);
    } finally {
      await context.close();
    }
  }
}

async function testCustomDeviceNameSubmission(browser, baseUrl) {
  const context = await createJoinContext(browser, 'light', { width: 390, height: 844 });
  await addMockEventSource(context);
  try {
    const page = await context.newPage();
    const submittedPayloads = [];

    await page.route('**/api/office/redeem-code', async (route) => {
      submittedPayloads.push(route.request().postDataJSON());
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          pendingApproval: true,
          deviceId: 'dev_custom_name_1',
          message: 'Code verified. Waiting for host approval...',
        }),
      });
    });

    await page.goto(`${baseUrl}/join`, { waitUntil: 'networkidle' });
    await page.waitForSelector('h1:has-text("Enter 6-digit pairing code")', { timeout: 10000 });

    const nameInput = page.locator('#join-device-name');
    const initialName = await nameInput.inputValue();
    assert.match(initialName, /.+-[A-Z0-9]{4}$/, `Expected distinctive default device name, got "${initialName}"`);

    // Submit with a custom device name
    await nameInput.fill('  Studio iPad  ');
    await page.locator('.digit-input').first().focus();
    await page.keyboard.type('246810');
    await page.locator('#join-submit').click();

    await page.waitForSelector('[data-testid="join-cancel"]', { timeout: 5000 });
    assert.equal(submittedPayloads.length, 1);
    assert.equal(submittedPayloads[0].deviceName, 'Studio iPad');
    assert.equal(await nameInput.isDisabled(), true, 'Expected device name input to disable while waiting');
    assert.equal(await nameInput.inputValue(), 'Studio iPad');
    assert.equal(
      await page.evaluate(() => localStorage.getItem('airbridge_device_name')),
      'Studio iPad'
    );

    // Cancel waiting and submit with a blank name -> should fall back to distinctive default
    await page.locator('[data-testid="join-cancel"]').click();
    await page.waitForFunction(
      () =>
        !document.querySelector('#join-device-name')?.disabled &&
        document.activeElement === document.querySelector('.digit-input'),
      { timeout: 5000 }
    );
    await nameInput.fill('   ');
    await page.locator('.digit-input').first().focus();
    await page.keyboard.type('135790');
    await page.locator('#join-submit').click();

    await page.waitForSelector('[data-testid="join-cancel"]', { timeout: 5000 });
    assert.equal(submittedPayloads.length, 2);
    assert.match(
      submittedPayloads[1].deviceName,
      /.+-[A-Z0-9]{4}$/,
      `Expected blank device name to fall back to distinctive default, got "${submittedPayloads[1].deviceName}"`
    );
    assert.equal(
      await page.evaluate(() => localStorage.getItem('airbridge_device_name')),
      null,
      'Expected blank device name not to persist empty string in localStorage'
    );
    console.log('  [PASS] /join submits custom deviceName, persists it, disables while waiting, and falls back when cleared');
  } finally {
    await context.close();
  }
}

async function testOfficeLockModalCustomDeviceName(browser, baseUrl, screenshotDir) {
  const context = await createJoinContext(browser, 'dark', { width: 1024, height: 768 });
  try {
    const page = await context.newPage();
    let verifyPayload = null;

    const mockServerInfo = {
      primaryIp: '192.168.1.42',
      allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
      port: 3000,
      isHost: false,
      officeSecurity: {
        enabled: true,
        authenticated: false,
        requiresAuth: true,
        requireApproval: true,
        isPendingApproval: false,
        isApproved: false,
      },
      approvedDevices: [],
      pendingApprovalRequests: [],
    };

    await page.routeWebSocket(/\/ws/, (ws) => {
      setTimeout(() => {
        try {
          ws.send(JSON.stringify({ type: 'auth_required', officeSecurity: true }));
        } catch {}
      }, 50);
    });

    await page.route('**/api/info', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(mockServerInfo),
      })
    );

    await page.route('**/api/room-settings', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          roomName: 'AirBridge Room',
          maxParticipants: 0,
          allowUploads: true,
          allowChat: true,
          allowClipboard: true,
        }),
      })
    );

    await page.route('**/api/share-links', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ links: [] }) })
    );

    await page.route('**/api/update/status', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ updateAvailable: false }) })
    );

    await page.route('**/api/files', (route) =>
      route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'Locked' }) })
    );

    await page.route('**/api/office/verify-pin', async (route) => {
      verifyPayload = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          pendingApproval: true,
          deviceId: 'dev_office_custom_1',
          token: 'sess_office_1',
          deviceToken: 'dtok_office_1',
        }),
      });
    });

    await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('text=Office Room Protected', { timeout: 20000 });

    const nameInput = page.locator('#office-device-name');
    const initialName = await nameInput.inputValue();
    assert.match(initialName, /.+-[A-Z0-9]{4}$/, `OfficeLockModal: expected distinctive default name, got "${initialName}"`);

    await page.fill('input[aria-label="4-digit Office Room PIN"]', '4321');
    await nameInput.fill('  Alex MacBook Pro  ');

    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({
        path: path.join(screenshotDir, 'office-lock-dark-pin.png'),
      });
    }

    await page.getByRole('button', { name: 'Unlock Workspace' }).click();
    await page.waitForSelector('text=Waiting for Host Approval', { timeout: 10000 });

    assert.ok(verifyPayload, 'Expected /api/office/verify-pin to be called');
    assert.equal(verifyPayload.pin, '4321');
    assert.equal(verifyPayload.deviceName, 'Alex MacBook Pro');
    assert.equal(verifyPayload.name, 'Alex MacBook Pro');
    assert.equal(
      await page.evaluate(() => localStorage.getItem('airbridge_device_name')),
      'Alex MacBook Pro'
    );
    await page.waitForSelector('text=Alex MacBook Pro', { timeout: 5000 });

    if (screenshotDir) {
      await page.screenshot({
        path: path.join(screenshotDir, 'office-lock-dark-waiting.png'),
      });
    }

    console.log('  [PASS] OfficeLockModal submits custom deviceName to /api/office/verify-pin and displays it while waiting');
  } finally {
    await context.close();
  }
}

async function testOfficeLockModalPairingCodeMode(browser, baseUrl, screenshotDir) {
  const context = await createJoinContext(browser, 'dark', { width: 1024, height: 768 });
  try {
    const page = await context.newPage();
    const redeemCalls = [];
    const wsSentMessages = [];
    let redeemBehavior = 'invalid';

    const mockServerInfo = {
      primaryIp: '192.168.1.42',
      allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
      port: 3000,
      isHost: false,
      officeSecurity: {
        enabled: true,
        authenticated: false,
        requiresAuth: true,
        requireApproval: false,
        isPendingApproval: false,
        isApproved: false,
      },
      approvedDevices: [],
      pendingApprovalRequests: [],
    };

    await page.routeWebSocket(/\/ws/, (ws) => {
      ws.onMessage((msg) => {
        try {
          wsSentMessages.push(JSON.parse(String(msg)));
        } catch {}
      });
      setTimeout(() => {
        try {
          ws.send(JSON.stringify({ type: 'auth_required', officeSecurity: true }));
        } catch {}
      }, 50);
    });

    await page.route('**/api/info', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(mockServerInfo),
      })
    );

    await page.route('**/api/room-settings', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          roomName: 'AirBridge Room',
          maxParticipants: 0,
          allowUploads: true,
          allowChat: true,
          allowClipboard: true,
        }),
      })
    );

    await page.route('**/api/share-links', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ links: [] }) })
    );

    await page.route('**/api/update/status', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ updateAvailable: false }) })
    );

    await page.route('**/api/files', (route) =>
      route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'Locked' }) })
    );

    await page.route('**/api/office/verify-pin', (route) =>
      route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Invalid Room PIN', errorCode: 'OFFICE_PIN_INCORRECT' }),
      })
    );

    await page.route('**/api/office/redeem-code', async (route) => {
      const headers = route.request().headers();
      redeemCalls.push({
        body: route.request().postDataJSON(),
        deviceIdHeader: headers['x-airbridge-device-id'] || '',
      });

      if (redeemBehavior === 'invalid') {
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({
            error: 'Pairing code is invalid, expired, or already used',
            errorCode: 'OFFICE_PAIRING_CODE_INVALID',
          }),
        });
        return;
      }

      if (redeemBehavior === 'rate_limited') {
        await route.fulfill({
          status: 429,
          contentType: 'application/json',
          body: JSON.stringify({
            error: 'Too many attempts. Please wait 45 seconds.',
            errorCode: 'OFFICE_PIN_LOCKED',
            waitSeconds: 45,
          }),
        });
        return;
      }

      if (redeemBehavior === 'pending') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            pendingApproval: true,
            deviceId: 'dev_code_pending_1',
            token: 'sess_code_pending_1',
            deviceToken: 'dtok_code_pending_1',
            message: 'Code verified. Waiting for host approval...',
          }),
        });
        return;
      }

      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          pendingApproval: false,
          deviceId: 'dev_code_unlocked_1',
          token: 'sess_code_unlocked_1',
          deviceToken: 'dtok_code_unlocked_1',
        }),
      });
    });

    await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('text=Office Room Protected', { timeout: 20000 });

    // 1. Trigger a stale Room PIN error and enter a custom device name
    const nameInput = page.locator('#office-device-name');
    await nameInput.fill('Guest Pixel 9');
    await page.fill('input[aria-label="4-digit Office Room PIN"]', '9999');
    await page.getByRole('button', { name: 'Unlock Workspace' }).click();
    await page.waitForSelector('#office-pin-error', { timeout: 5000 });

    // 2. Switch to 6-Digit Code tab -> clears stale error, keeps device name, renders 6 segmented inputs
    const codeTab = page.getByRole('tab', { name: '6-Digit Code' });
    const pinTab = page.getByRole('tab', { name: 'Room PIN' });
    await codeTab.click();
    assert.equal(await codeTab.getAttribute('aria-selected'), 'true');
    assert.equal(await pinTab.getAttribute('aria-selected'), 'false');
    assert.equal(await page.locator('#office-pin-error').count(), 0, 'Expected tab switch to clear stale PIN error');
    assert.equal(await nameInput.inputValue(), 'Guest Pixel 9', 'Expected tab switch to preserve typed device name');
    assert.equal(await page.locator('.digit-input').count(), 6, 'Expected 6 segmented digit inputs in code mode');

    // Submit button must stay disabled until all 6 digits are entered
    const submitBtn = page.getByRole('button', { name: 'Unlock Workspace' });
    assert.equal(await submitBtn.isDisabled(), true, 'Expected submit disabled when 6-digit code is empty');

    // 3. Typing 6 digits must NOT auto-submit
    await page.locator('.digit-input').first().focus();
    await page.keyboard.type('654321');
    await page.waitForTimeout(250);
    assert.equal(redeemCalls.length, 0, 'Expected typing 6 digits not to auto-submit');
    assert.equal(await submitBtn.isDisabled(), false, 'Expected submit enabled after 6 digits entered');

    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({
        path: path.join(screenshotDir, 'office-lock-dark-code.png'),
      });
    }

    // 4. Invalid/expired code clears all 6 digits and displays localized errorCode feedback
    redeemBehavior = 'invalid';
    await submitBtn.click();
    await page.waitForSelector('#office-pin-error', { timeout: 5000 });
    const invalidErrorText = await page.locator('#office-pin-error').textContent();
    assert.match(invalidErrorText || '', /invalid|expired/i);
    const digitsAfterInvalid = await page.locator('.digit-input').evaluateAll((els) => els.map((el) => el.value));
    assert.deepEqual(digitsAfterInvalid, ['', '', '', '', '', ''], 'Expected invalid code to clear all 6 digits');

    // 5. HTTP 429 rate-limited response clears all 6 digits and shows localized waitSeconds error
    redeemBehavior = 'rate_limited';
    await page.locator('.digit-input').first().focus();
    await page.keyboard.type('112233');
    await submitBtn.click();
    await page.waitForSelector('#office-pin-error:has-text("45")', { timeout: 5000 });
    const digitsAfter429 = await page.locator('.digit-input').evaluateAll((els) => els.map((el) => el.value));
    assert.deepEqual(digitsAfter429, ['', '', '', '', '', ''], 'Expected HTTP 429 to clear all 6 digits');

    // 6. Pending approval enters waiting state and back button restores 6-Digit Code mode
    redeemBehavior = 'pending';
    await page.locator('.digit-input').first().focus();
    await page.keyboard.type('246810');
    await submitBtn.click();
    await page.waitForSelector('text=Waiting for Host Approval', { timeout: 5000 });
    const backBtn = page.getByRole('button', { name: 'Enter a different code' });
    assert.equal(await backBtn.count(), 1, 'Expected code-mode back button in waiting state');
    await backBtn.click();
    await page.waitForSelector('.digit-input', { timeout: 5000 });
    assert.equal(await page.getByRole('tab', { name: '6-Digit Code' }).getAttribute('aria-selected'), 'true', 'Expected returning from waiting state to restore 6-Digit Code mode');
    assert.equal(await page.locator('#office-device-name').inputValue(), 'Guest Pixel 9');

    // 7. Immediate unlock stores tokens, authenticates WebSocket, and closes OfficeLockModal
    redeemBehavior = 'unlock';
    await page.locator('.digit-input').first().focus();
    await page.keyboard.type('987654');
    await page.getByRole('button', { name: 'Unlock Workspace' }).click();
    await page.waitForSelector('text=Office Room Protected', { state: 'detached', timeout: 5000 });

    const lastCall = redeemCalls[redeemCalls.length - 1];
    assert.equal(lastCall.body.code, '987654');
    assert.equal(lastCall.body.deviceName, 'Guest Pixel 9');
    assert.ok(lastCall.deviceIdHeader.length > 0, 'Expected x-airbridge-device-id header on redeem-code request');

    const storedAuth = await page.evaluate(() => ({
      deviceId: localStorage.getItem('airbridge_device_id'),
      sessionToken: sessionStorage.getItem('airbridge_session_token'),
      deviceToken: sessionStorage.getItem('airbridge_device_token'),
    }));
    assert.equal(storedAuth.deviceId, 'dev_code_unlocked_1');
    assert.equal(storedAuth.sessionToken, 'sess_code_unlocked_1');
    assert.equal(storedAuth.deviceToken, 'dtok_code_unlocked_1');

    const authMsg = wsSentMessages.find((m) => m.type === 'authenticate');
    assert.ok(authMsg, 'Expected WebSocket authenticate message after 6-digit code unlock');
    assert.equal(authMsg.token, 'sess_code_unlocked_1');
    assert.equal(authMsg.deviceId, 'dev_code_unlocked_1');

    console.log('  [PASS] OfficeLockModal 6-digit pairing code mode supports tab switching, explicit submit, error handling, waiting return, and immediate unlock');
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

  const screenshotDir = process.env.JOIN_SCREENSHOT_DIR || '';

  try {
    console.log('\nRunning /join WCAG 2.2 accessibility & pairing flow tests:');
    await auditJoinTheme(browser, baseUrl, 'light', screenshotDir);
    await auditJoinTheme(browser, baseUrl, 'dark', screenshotDir);
    await testApprovalPollingAndRedirect(browser, baseUrl);
    await testSseApprovalDenied(browser, baseUrl, screenshotDir);
    await testFallbackPollingExpired(browser, baseUrl);
    await testCancelWaitingStopsSseAndPolling(browser, baseUrl);
    await testOfficeLockModalFallbackDeniedAndExpired(browser, baseUrl);
    await testCustomDeviceNameSubmission(browser, baseUrl);
    await testOfficeLockModalCustomDeviceName(browser, baseUrl, screenshotDir);
    await testOfficeLockModalPairingCodeMode(browser, baseUrl, screenshotDir);
    console.log('\nAll /join reflow, contrast, target-size, explicit-submit, SSE recovery, and OfficeLockModal tests passed.');
  } finally {
    await browser.close();
    await server.close();
  }
}

main().catch((err) => {
  console.error('joinRoom test failed:', err);
  process.exit(1);
});
