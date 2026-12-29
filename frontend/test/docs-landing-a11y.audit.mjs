import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const docsRoot = path.resolve(repoRoot, 'docs');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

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

function startDocsServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      let pathname = decodeURIComponent(reqUrl.pathname);
      if (pathname === '/' || pathname === '') {
        pathname = '/index.html';
      }
      const relativePath = pathname.replace(/^\/+/, '');
      const filePath = path.resolve(docsRoot, relativePath);
      if (filePath !== docsRoot && !filePath.startsWith(`${docsRoot}${path.sep}`)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function setupOfflineRoutes(page) {
  await page.route('https://api.github.com/**', (route) => route.abort('failed'));
}

async function runAxeFocusChecks(page, label, failures) {
  const result = await new AxeBuilder({ page })
    .withRules(['aria-hidden-focus', 'scrollable-region-focusable'])
    .analyze();

  if (result.violations.length > 0) {
    for (const violation of result.violations) {
      for (const node of violation.nodes) {
        failures.push({
          label,
          reason: `axe ${violation.id}: ${node.target.join(' > ')} - ${node.failureSummary || violation.help}`,
        });
      }
    }
    console.error(`  [FAIL] ${label}: ${result.violations.length} axe violation(s)`);
    return false;
  }
  return true;
}

async function verifyDrawerInertAndEscape(page, label, failures) {
  const initialState = await page.evaluate(() => {
    const drawer = document.getElementById('island-drawer');
    const expand = document.getElementById('island-expand');
    return {
      inert: drawer?.inert,
      ariaHidden: drawer?.getAttribute('aria-hidden'),
      ariaExpanded: expand?.getAttribute('aria-expanded'),
      childCount: drawer ? drawer.querySelectorAll('button, a').length : 0,
    };
  });

  if (
    initialState.inert !== true ||
    initialState.ariaHidden !== 'true' ||
    initialState.ariaExpanded !== 'false' ||
    initialState.childCount < 17
  ) {
    failures.push({
      label,
      reason: `Unexpected collapsed drawer state: ${JSON.stringify(initialState)}`,
    });
    return;
  }

  // Tabbing from #island-expand must skip #island-drawer and land inside #main
  await page.focus('#island-expand');
  await page.keyboard.press('Tab');
  const nextFocus = await page.evaluate(() => {
    const active = document.activeElement;
    return {
      inDrawer: Boolean(active?.closest('#island-drawer')),
      inMain: Boolean(active?.closest('#main')),
      id: active?.id || active?.tagName,
    };
  });
  if (nextFocus.inDrawer || !nextFocus.inMain) {
    failures.push({
      label,
      reason: `Tab from collapsed #island-expand landed unexpectedly: ${JSON.stringify(nextFocus)}`,
    });
    return;
  }

  // Expanding drawer removes inert and allows Tab into drawer controls
  await page.click('#island-expand');
  const expandedState = await page.evaluate(() => {
    const drawer = document.getElementById('island-drawer');
    const expand = document.getElementById('island-expand');
    return {
      inert: drawer?.inert,
      ariaHidden: drawer?.getAttribute('aria-hidden'),
      ariaExpanded: expand?.getAttribute('aria-expanded'),
    };
  });
  if (expandedState.inert !== false || expandedState.ariaHidden !== 'false' || expandedState.ariaExpanded !== 'true') {
    failures.push({
      label,
      reason: `Unexpected expanded drawer state: ${JSON.stringify(expandedState)}`,
    });
    return;
  }

  await page.keyboard.press('Tab');
  const insideDrawer = await page.evaluate(() => Boolean(document.activeElement?.closest('#island-drawer')));
  if (!insideDrawer) {
    failures.push({
      label,
      reason: 'Expected Tab after expanding #island-drawer to focus a drawer control',
    });
    return;
  }

  // Pressing Escape collapses drawer, restores inert + aria-hidden, and returns focus to #island-expand
  await page.keyboard.press('Escape');
  const afterEscape = await page.evaluate(() => {
    const drawer = document.getElementById('island-drawer');
    const expand = document.getElementById('island-expand');
    return {
      inert: drawer?.inert,
      ariaHidden: drawer?.getAttribute('aria-hidden'),
      ariaExpanded: expand?.getAttribute('aria-expanded'),
      activeId: document.activeElement?.id,
    };
  });
  if (
    afterEscape.inert !== true ||
    afterEscape.ariaHidden !== 'true' ||
    afterEscape.ariaExpanded !== 'false' ||
    afterEscape.activeId !== 'island-expand'
  ) {
    failures.push({
      label,
      reason: `Unexpected drawer state after Escape: ${JSON.stringify(afterEscape)}`,
    });
    return;
  }

  console.log(`  [PASS] ${label}: #island-drawer inert & Escape focus restoration`);
}

async function verifyModalLifecycle(page, { dialogSelector, triggerSelector, closeSelector, expectedLabelledBy, label, screenshotPath, testCopyFeedback = false }, failures) {
  const trigger = page.locator(triggerSelector).first();
  await trigger.scrollIntoViewIfNeeded();
  await trigger.focus();
  await trigger.click();

  try {
    const openInfo = await page.evaluate((sel) => {
      const dialog = document.querySelector(sel);
      return {
        tagName: dialog?.tagName,
        open: dialog?.open,
        isModal: dialog?.matches(':modal'),
        ariaLabelledBy: dialog?.getAttribute('aria-labelledby'),
        activeInside: Boolean(dialog && dialog.contains(document.activeElement)),
      };
    }, dialogSelector);

    if (
      openInfo.tagName !== 'DIALOG' ||
      openInfo.open !== true ||
      openInfo.isModal !== true ||
      openInfo.ariaLabelledBy !== expectedLabelledBy ||
      !openInfo.activeInside
    ) {
      const reason = `Modal ${dialogSelector} did not open as native modal dialog with focus inside: ${JSON.stringify(openInfo)}`;
      failures.push({ label, reason });
      console.error(`  [FAIL] ${label}: ${reason}`);
      return;
    }

    if (screenshotPath) {
      fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
      await page.screenshot({ path: screenshotPath });
    }

    // Verify Tab and Shift+Tab remain confined inside the native modal dialog
    for (let i = 0; i < 12; i += 1) {
      await page.keyboard.press('Tab');
      const escaped = await page.evaluate((sel) => {
        const dialog = document.querySelector(sel);
        const active = document.activeElement;
        if (!active || active === document.body) return false;
        return Boolean(dialog && !dialog.contains(active));
      }, dialogSelector);
      if (escaped) {
        const reason = `Tab escaped ${dialogSelector} to background element`;
        failures.push({ label, reason });
        console.error(`  [FAIL] ${label}: ${reason}`);
        return;
      }
    }
    for (let i = 0; i < 4; i += 1) {
      await page.keyboard.press('Shift+Tab');
      const escaped = await page.evaluate((sel) => {
        const dialog = document.querySelector(sel);
        const active = document.activeElement;
        if (!active || active === document.body) return false;
        return Boolean(dialog && !dialog.contains(active));
      }, dialogSelector);
      if (escaped) {
        const reason = `Shift+Tab escaped ${dialogSelector} to background element`;
        failures.push({ label, reason });
        console.error(`  [FAIL] ${label}: ${reason}`);
        return;
      }
    }

    // Clicking inside .modal-box must NOT dismiss the dialog
    const modalBox = page.locator(`${dialogSelector} .modal-box`);
    const box = await modalBox.boundingBox();
    if (box) {
      await page.mouse.click(box.x + 12, box.y + 12);
      const stillOpen = await page.evaluate((sel) => Boolean(document.querySelector(sel)?.open), dialogSelector);
      if (!stillOpen) {
        const reason = `Clicking inside ${dialogSelector} .modal-box unexpectedly closed the dialog`;
        failures.push({ label, reason });
        console.error(`  [FAIL] ${label}: ${reason}`);
        return;
      }
    }

    // Optional: verify copy feedback stays visible/announced while modal is open
    if (testCopyFeedback) {
      await page.click('#pair-copy-btn');
      await page
        .waitForFunction(
          () => Boolean((document.getElementById('pair-copy-status')?.textContent || '').trim()),
          { timeout: 1000 },
        )
        .catch(() => {});
      const copyState = await page.evaluate(() => {
        const status = document.getElementById('pair-copy-status')?.textContent || '';
        const toast = document.getElementById('toast');
        return {
          status,
          toastVisible: Boolean(toast?.classList.contains('is-visible')),
          toastPopoverOpen: Boolean(toast?.matches(':popover-open')),
        };
      });
      if (!copyState.status.includes('Copied') || !copyState.toastVisible || !copyState.toastPopoverOpen) {
        const reason = `Copy feedback inside ${dialogSelector} was not announced/visible in top layer: ${JSON.stringify(copyState)}`;
        failures.push({ label, reason });
        console.error(`  [FAIL] ${label}: ${reason}`);
        return;
      }
    }

    // 1. Dismiss via close button -> restores focus to trigger
    await page.click(closeSelector);
    const afterCloseBtn = await page.evaluate(({ dSel, tSel }) => {
      const dialog = document.querySelector(dSel);
      const trig = document.querySelector(tSel);
      return {
        open: dialog?.open,
        restored: Boolean(trig && document.activeElement === trig),
      };
    }, { dSel: dialogSelector, tSel: triggerSelector });
    if (afterCloseBtn.open || !afterCloseBtn.restored) {
      const reason = `Close button did not close ${dialogSelector} and restore focus: ${JSON.stringify(afterCloseBtn)}`;
      failures.push({ label, reason });
      console.error(`  [FAIL] ${label}: ${reason}`);
      return;
    }

    // 2. Dismiss via backdrop click -> restores focus to trigger
    await trigger.click();
    await page.mouse.click(8, 8);
    const afterBackdrop = await page.evaluate(({ dSel, tSel }) => {
      const dialog = document.querySelector(dSel);
      const trig = document.querySelector(tSel);
      return {
        open: dialog?.open,
        restored: Boolean(trig && document.activeElement === trig),
      };
    }, { dSel: dialogSelector, tSel: triggerSelector });
    if (afterBackdrop.open || !afterBackdrop.restored) {
      const reason = `Backdrop click did not close ${dialogSelector} and restore focus: ${JSON.stringify(afterBackdrop)}`;
      failures.push({ label, reason });
      console.error(`  [FAIL] ${label}: ${reason}`);
      return;
    }

    // 3. Dismiss via Escape -> restores focus to trigger
    await trigger.click();
    await page.keyboard.press('Escape');
    const afterEscape = await page.evaluate(({ dSel, tSel }) => {
      const dialog = document.querySelector(dSel);
      const trig = document.querySelector(tSel);
      return {
        open: dialog?.open,
        restored: Boolean(trig && document.activeElement === trig),
      };
    }, { dSel: dialogSelector, tSel: triggerSelector });
    if (afterEscape.open || !afterEscape.restored) {
      const reason = `Escape key did not close ${dialogSelector} and restore focus: ${JSON.stringify(afterEscape)}`;
      failures.push({ label, reason });
      console.error(`  [FAIL] ${label}: ${reason}`);
      return;
    }

    console.log(`  [PASS] ${label}: ${dialogSelector} native dialog lifecycle`);
  } finally {
    await page.evaluate((sel) => {
      const dialog = document.querySelector(sel);
      if (dialog?.open) dialog.close();
    }, dialogSelector);
  }
}

async function verifyRemovedVaultRowFallback(page, label, failures) {
  const trigger = page.locator('#demo-vault .demo-vact', { hasText: 'Preview' }).first();
  await trigger.scrollIntoViewIfNeeded();
  await trigger.click();

  // Remove the triggering vault row while #preview-modal is open
  await page.evaluate(() => {
    const firstRow = document.querySelector('#demo-vault .demo-vrow');
    firstRow?.remove();
  });

  await page.keyboard.press('Escape');
  await page.waitForFunction(() => {
    const dialog = document.getElementById('preview-modal');
    const active = document.activeElement;
    return Boolean(dialog && !dialog.open && active && active.closest('#demo'));
  }, { timeout: 1000 }).catch(() => {});
  const fallbackState = await page.evaluate(() => {
    const active = document.activeElement;
    return {
      open: document.getElementById('preview-modal')?.open,
      isBody: active === document.body,
      inDemo: Boolean(active?.closest('#demo')),
      tagName: active?.tagName,
      activeId: active?.id || '',
      activeClass: active?.className || '',
    };
  });

  if (fallbackState.open || fallbackState.isBody || !fallbackState.inDemo) {
    const reason = `Fallback focus restoration failed when triggering vault row was removed: ${JSON.stringify(fallbackState)}`;
    failures.push({ label, reason });
    console.error(`  [FAIL] ${label}: ${reason}`);
    return;
  }

  console.log(`  [PASS] ${label}: #preview-modal removed-row focus fallback`);
}

async function verifyQuickstartFocusIndicators(page, theme, failures, screenshotDir) {
  const accents = ['blue', 'emerald', 'rose', 'amber'];
  for (const accent of accents) {
    await page.evaluate((acc) => {
      document.documentElement.setAttribute('data-accent', acc);
    }, accent);

    for (const id of ['qs-ip', 'qs-port']) {
      await page.locator(`#${id}`).scrollIntoViewIfNeeded();
      await page.focus('#toggle-beta-checksums');
      // Tab forward until reaching target input so :focus-visible is triggered via keyboard
      let reached = false;
      for (let i = 0; i < 12; i += 1) {
        await page.keyboard.press('Tab');
        const currentId = await page.evaluate(() => document.activeElement?.id);
        if (currentId === id) {
          reached = true;
          break;
        }
      }
      if (!reached) {
        failures.push({
          label: `${theme}/${accent}`,
          reason: `Could not reach #${id} via Tab`,
        });
        return;
      }

      const style = await page.evaluate((targetId) => {
        const inp = document.getElementById(targetId);
        const lbl = inp?.closest('label');
        const inpStyle = inp ? window.getComputedStyle(inp) : null;
        const lblStyle = lbl ? window.getComputedStyle(lbl) : null;
        return {
          focusVisible: inp?.matches(':focus-visible'),
          outlineStyle: inpStyle?.outlineStyle,
          outlineWidth: inpStyle?.outlineWidth,
          labelBoxShadow: lblStyle?.boxShadow,
        };
      }, id);

      if (
        !style.focusVisible ||
        style.outlineStyle === 'none' ||
        style.outlineWidth === '0px' ||
        !style.labelBoxShadow ||
        style.labelBoxShadow === 'none'
      ) {
        failures.push({
          label: `${theme}/${accent}`,
          reason: `Missing visible focus indicator on #${id}: ${JSON.stringify(style)}`,
        });
        return;
      }

      if (screenshotDir && accent === 'blue' && id === 'qs-ip') {
        fs.mkdirSync(screenshotDir, { recursive: true });
        await page.locator('#quickstart').screenshot({
          path: path.join(screenshotDir, `docs-quickstart-focus-${theme}.png`),
        });
      }
    }
  }

  console.log(`  [PASS] ${theme}: #qs-ip and #qs-port focus indicators across accents`);
}

async function verifyMobileChatScrollable(page, theme, failures, screenshotDir) {
  const label = `mobile-${theme}`;
  const chat = page.locator('#chat-messages');
  await chat.scrollIntoViewIfNeeded();

  // Trigger FAQ pills so #chat-messages overflows
  const pills = page.locator('.q-pill[data-q]');
  const count = await pills.count();
  for (let i = 0; i < count; i += 1) {
    await pills.nth(i).click();
  }
  await page.waitForTimeout(500);

  const metrics = await page.evaluate(() => {
    const el = document.getElementById('chat-messages');
    return {
      tabindex: el?.getAttribute('tabindex'),
      role: el?.getAttribute('role'),
      ariaLabel: el?.getAttribute('aria-label'),
      scrollHeight: el?.scrollHeight ?? 0,
      clientHeight: el?.clientHeight ?? 0,
      scrollTop: el?.scrollTop ?? 0,
    };
  });

  if (
    metrics.tabindex !== '0' ||
    metrics.role !== 'region' ||
    metrics.ariaLabel !== 'FAQ chat messages' ||
    metrics.scrollHeight <= metrics.clientHeight
  ) {
    failures.push({
      label,
      reason: `Expected overflowing focusable #chat-messages region, got ${JSON.stringify(metrics)}`,
    });
    return;
  }

  // Re-run axe-core now that #chat-messages genuinely overflows
  await runAxeFocusChecks(page, `${label} (overflowing FAQ chat)`, failures);

  // Tab from #chat-reset onto #chat-messages to trigger :focus-visible
  await page.focus('#chat-reset');
  await page.keyboard.press('Tab');
  const focusStyle = await page.evaluate(() => {
    const el = document.getElementById('chat-messages');
    const st = el ? window.getComputedStyle(el) : null;
    return {
      isActive: document.activeElement === el,
      focusVisible: el?.matches(':focus-visible'),
      outlineStyle: st?.outlineStyle,
      outlineWidth: st?.outlineWidth,
      outlineOffset: st?.outlineOffset,
    };
  });

  if (
    !focusStyle.isActive ||
    !focusStyle.focusVisible ||
    focusStyle.outlineStyle === 'none' ||
    focusStyle.outlineWidth === '0px'
  ) {
    failures.push({
      label,
      reason: `#chat-messages did not receive visible keyboard focus: ${JSON.stringify(focusStyle)}`,
    });
    return;
  }

  if (screenshotDir) {
    fs.mkdirSync(screenshotDir, { recursive: true });
    await page.locator('#faq').screenshot({
      path: path.join(screenshotDir, `docs-faq-mobile-focus-${theme}.png`),
    });
  }

  // Scroll to top, then verify ArrowDown scrolls down and ArrowUp scrolls back up
  await page.evaluate(() => {
    const el = document.getElementById('chat-messages');
    if (el) el.scrollTop = 0;
  });
  const startTop = await page.evaluate(() => document.getElementById('chat-messages')?.scrollTop ?? 0);
  for (let i = 0; i < 4; i += 1) {
    await page.keyboard.press('ArrowDown');
  }
  const scrolledDown = await page
    .waitForFunction(
      (start) => (document.getElementById('chat-messages')?.scrollTop ?? 0) > start,
      startTop,
      { timeout: 2000 }
    )
    .then(() => true)
    .catch(() => false);
  const afterDown = await page.evaluate(() => document.getElementById('chat-messages')?.scrollTop ?? 0);

  for (let i = 0; i < 4; i += 1) {
    await page.keyboard.press('ArrowUp');
  }
  const scrolledUp = await page
    .waitForFunction(
      (peak) => (document.getElementById('chat-messages')?.scrollTop ?? 0) < peak,
      afterDown,
      { timeout: 2000 }
    )
    .then(() => true)
    .catch(() => false);
  const afterUp = await page.evaluate(() => document.getElementById('chat-messages')?.scrollTop ?? 0);

  if (!(scrolledDown && scrolledUp && afterDown > startTop && afterUp < afterDown)) {
    failures.push({
      label,
      reason: `ArrowDown/ArrowUp did not scroll #chat-messages (start=${startTop}, afterDown=${afterDown}, afterUp=${afterUp})`,
    });
    return;
  }

  console.log(`  [PASS] ${label}: #chat-messages focus-visible & keyboard scroll`);
}

async function verifyMobileDockFocusNotObscured(page, label, failures, screenshotDir) {
  const scrollPaddingBottom = await page.evaluate(() =>
    Number.parseFloat(window.getComputedStyle(document.documentElement).scrollPaddingBottom || '0')
  );
  if (Number.isNaN(scrollPaddingBottom) || scrollPaddingBottom < 88) {
    failures.push({
      label,
      reason: `Expected html scroll-padding-bottom >= 88px on mobile, got ${scrollPaddingBottom}px`,
    });
    return;
  }

  // Start near the bottom of #quickstart and Tab through lower-page controls (#faq, CTA, footer)
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.focus('#copy-term');

  let checkedLowerControls = 0;
  let capturedScreenshot = false;
  for (let i = 0; i < 32; i += 1) {
    await page.keyboard.press('Tab');
    const state = await page.evaluate(() => {
      const active = document.activeElement;
      const dock = document.getElementById('mobile-dock');
      if (!active || !dock) return null;
      const inLowerPage = Boolean(active.closest('#faq, .cta-banner, footer'));
      const inDock = Boolean(active.closest('#mobile-dock'));
      const aRect = active.getBoundingClientRect();
      const dRect = dock.getBoundingClientRect();
      const overlapPx = Math.max(0, Math.min(aRect.bottom, dRect.bottom) - Math.max(aRect.top, dRect.top));
      return {
        inLowerPage,
        inDock,
        tag: active.tagName.toLowerCase(),
        id: active.id || '',
        cls: typeof active.className === 'string' ? active.className : '',
        activeTop: Number(aRect.top.toFixed(1)),
        activeBottom: Number(aRect.bottom.toFixed(1)),
        dockTop: Number(dRect.top.toFixed(1)),
        dockBottom: Number(dRect.bottom.toFixed(1)),
        overlapPx: Number(overlapPx.toFixed(1)),
      };
    });
    if (!state || state.inDock) continue;
    if (state.inLowerPage) {
      checkedLowerControls += 1;
      if (state.overlapPx > 0.5) {
        failures.push({
          label,
          reason: `Focused lower-page control overlapped #mobile-dock by ${state.overlapPx}px: ${JSON.stringify(state)}`,
        });
        return;
      }
      if (screenshotDir && !capturedScreenshot && state.id === 'chat-input') {
        fs.mkdirSync(screenshotDir, { recursive: true });
        await page.screenshot({
          path: path.join(screenshotDir, `docs-mobile-dock-focus-${label}.png`),
        });
        capturedScreenshot = true;
      }
    }
  }

  if (checkedLowerControls < 6) {
    failures.push({
      label,
      reason: `Expected to keyboard-focus at least 6 lower-page controls in #faq/CTA/footer, checked ${checkedLowerControls}`,
    });
    return;
  }

  console.log(`  [PASS] ${label}: scroll-padding-bottom=${scrollPaddingBottom}px, 0px #mobile-dock overlap across ${checkedLowerControls} lower-page controls`);
}

async function runSuiteForTheme(browser, baseUrl, theme, failures, screenshotDir) {
  console.log(`\nAuditing docs/index.html (${theme} theme):`);

  // Desktop viewport (1280x900)
  const desktopContext = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    permissions: ['clipboard-write'],
  });
  await desktopContext.addInitScript((selectedTheme) => {
    localStorage.setItem('airbridge_site_prefs_v1', JSON.stringify({ theme: selectedTheme }));
  }, theme);

  try {
    const page = await desktopContext.newPage();
    await setupOfflineRoutes(page);
    await page.goto(`${baseUrl}/index.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#island-expand', { timeout: 10000 });

    const axeOk = await runAxeFocusChecks(page, `desktop-${theme}`, failures);
    if (axeOk) {
      console.log(`  [PASS] desktop-${theme}: axe aria-hidden-focus & scrollable-region-focusable`);
    }

    await verifyDrawerInertAndEscape(page, `desktop-${theme}`, failures);

    await verifyModalLifecycle(
      page,
      {
        dialogSelector: '#pair-modal',
        triggerSelector: '#open-pair-modal',
        closeSelector: '#close-pair-modal',
        expectedLabelledBy: 'pair-title',
        label: `desktop-${theme}`,
        screenshotPath: screenshotDir ? path.join(screenshotDir, `docs-pair-modal-${theme}.png`) : null,
        testCopyFeedback: true,
      },
      failures
    );

    await verifyModalLifecycle(
      page,
      {
        dialogSelector: '#preview-modal',
        triggerSelector: '#demo-vault .demo-vact',
        closeSelector: '#close-pv-modal',
        expectedLabelledBy: 'pv-title',
        label: `desktop-${theme}`,
        screenshotPath: screenshotDir ? path.join(screenshotDir, `docs-preview-modal-${theme}.png`) : null,
      },
      failures
    );

    await verifyRemovedVaultRowFallback(page, `desktop-${theme}`, failures);
    await verifyQuickstartFocusIndicators(page, theme, failures, screenshotDir);
  } finally {
    await desktopContext.close();
  }

  // Mobile viewport (375x812)
  const mobileContext = await browser.newContext({
    viewport: { width: 375, height: 812 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  await mobileContext.addInitScript((selectedTheme) => {
    localStorage.setItem('airbridge_site_prefs_v1', JSON.stringify({ theme: selectedTheme }));
  }, theme);

  try {
    const page = await mobileContext.newPage();
    await setupOfflineRoutes(page);
    await page.goto(`${baseUrl}/index.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#chat-messages', { timeout: 10000 });

    const axeOk = await runAxeFocusChecks(page, `mobile-${theme}`, failures);
    if (axeOk) {
      console.log(`  [PASS] mobile-${theme}: axe aria-hidden-focus & scrollable-region-focusable`);
    }

    await verifyDrawerInertAndEscape(page, `mobile-${theme}`, failures);
    await verifyMobileDockFocusNotObscured(page, `mobile-375-${theme}`, failures, screenshotDir);
    await verifyMobileChatScrollable(page, theme, failures, screenshotDir);
  } finally {
    await mobileContext.close();
  }

  // Mobile viewport (390x844) for dock scroll-padding focus check
  const mobile390Context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  await mobile390Context.addInitScript((selectedTheme) => {
    localStorage.setItem('airbridge_site_prefs_v1', JSON.stringify({ theme: selectedTheme }));
  }, theme);

  try {
    const page = await mobile390Context.newPage();
    await setupOfflineRoutes(page);
    await page.goto(`${baseUrl}/index.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#chat-messages', { timeout: 10000 });

    await verifyMobileDockFocusNotObscured(page, `mobile-390-${theme}`, failures, screenshotDir);
  } finally {
    await mobile390Context.close();
  }
}

async function main() {
  const { server, baseUrl } = await startDocsServer();
  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  const screenshotDir = process.env.DOCS_A11Y_SCREENSHOT_DIR || '';
  const failures = [];

  try {
    await runSuiteForTheme(browser, baseUrl, 'dark', failures, screenshotDir);
    await runSuiteForTheme(browser, baseUrl, 'light', failures, screenshotDir);
  } finally {
    await browser.close();
    server.close();
  }

  if (failures.length > 0) {
    console.error(`\nDocs landing page accessibility audit failed with ${failures.length} issue(s):`);
    for (const f of failures) {
      console.error(`\n- [${f.label}] ${f.reason}`);
    }
    process.exit(1);
  }

  console.log('\nAll docs/index.html accessibility, modal dialog, drawer inert, and focus guardrail checks passed.');
}

main().catch((err) => {
  console.error('Docs landing page accessibility audit encountered an unexpected error:', err);
  process.exit(1);
});
