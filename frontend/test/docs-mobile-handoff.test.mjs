import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const docsRoot = path.resolve(__dirname, '..', '..', 'docs');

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
  for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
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
      const pathname = decodeURIComponent(reqUrl.pathname === '/' ? '/index.html' : reqUrl.pathname);
      const filePath = path.resolve(docsRoot, `.${pathname}`);
      if (!filePath.startsWith(docsRoot) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind local docs server'));
        return;
      }
      resolve({ server, url: `http://127.0.0.1:${addr.port}/` });
    });
  });
}

async function setupRoutes(page) {
  await page.route('https://api.github.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stargazers_count: 128 }) }),
  );
}

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const IPAD_TOUCH_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
const MAC_DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

async function verifyShareAbortAndFallback(browser, url) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    reducedMotion: 'reduce',
    userAgent: IPHONE_UA,
  });
  try {
    const page = await context.newPage();
    await setupRoutes(page);
    await page.addInitScript(() => {
      window.__shareMode = 'abort';
      window.__clipboardWrites = [];
      Object.defineProperty(navigator, 'share', {
        configurable: true,
        value: async () => {
          if (window.__shareMode === 'abort') {
            const err = new DOMException('Share canceled', 'AbortError');
            throw err;
          }
          if (window.__shareMode === 'error') {
            throw new Error('Share failed');
          }
        },
      });
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text) => {
            window.__clipboardWrites.push(text);
            if (window.__clipboardFail) {
              throw new Error('Clipboard blocked');
            }
          },
        },
      });
    });

    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#mobile-handoff-card:not([hidden])');

    // 1. AbortError must leave clipboard untouched, show no toast, and keep fallback hidden
    await page.click('#mobile-share-btn');
    await page.waitForTimeout(80);
    const abortState = await page.evaluate(() => ({
      writes: window.__clipboardWrites.length,
      toastVisible: Boolean(document.getElementById('toast')?.classList.contains('is-visible')),
      fallbackHidden: Boolean(document.getElementById('mobile-handoff-fallback')?.hidden),
    }));
    assert.equal(abortState.writes, 0, 'AbortError must not write to clipboard');
    assert.equal(abortState.toastVisible, false, 'AbortError must not trigger toast');
    assert.equal(abortState.fallbackHidden, true, 'AbortError must keep #mobile-handoff-fallback hidden');

    // 2. Non-abort share rejection falls back to clipboard copy
    await page.evaluate(() => {
      window.__shareMode = 'error';
      window.__clipboardFail = false;
    });
    await page.click('#mobile-share-btn');
    await page.waitForTimeout(80);
    const nonAbortCopy = await page.evaluate(() => ({
      writes: window.__clipboardWrites.length,
      toastVisible: Boolean(document.getElementById('toast')?.classList.contains('is-visible')),
      fallbackHidden: Boolean(document.getElementById('mobile-handoff-fallback')?.hidden),
    }));
    assert.equal(nonAbortCopy.writes, 1, 'Non-abort share error must fall back to clipboard copy');
    assert.equal(nonAbortCopy.toastVisible, true, 'Clipboard fallback should announce copy toast');
    assert.equal(nonAbortCopy.fallbackHidden, true, 'Successful clipboard write keeps fallback input hidden');

    // 3. Non-abort share rejection + clipboard failure reveals #mobile-handoff-fallback
    await page.evaluate(() => {
      window.__shareMode = 'error';
      window.__clipboardFail = true;
    });
    await page.click('#mobile-share-btn');
    await page.waitForSelector('#mobile-handoff-fallback:not([hidden])');
    const fallbackVisible = await page.evaluate(() => ({
      hidden: Boolean(document.getElementById('mobile-handoff-fallback')?.hidden),
      value: document.getElementById('mobile-handoff-url')?.value || '',
    }));
    assert.equal(fallbackVisible.hidden, false, 'Technical share + clipboard failure must reveal fallback input');
    assert.ok(fallbackVisible.value.startsWith('http'), 'Fallback input should contain canonical URL');

    console.log('  [PASS] AbortError guard and non-abort share fallback');
  } finally {
    await context.close();
  }
}

async function verifyTabletCtaState(browser, url, width, height) {
  const context = await browser.newContext({
    viewport: { width, height },
    hasTouch: true,
    reducedMotion: 'reduce',
    userAgent: IPAD_TOUCH_UA,
  });
  try {
    const page = await context.newPage();
    await setupRoutes(page);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, get: () => 5 });
    });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('html[data-device-mode="mobile"]');

    const state = await page.evaluate(() => {
      const shell = document.getElementById('island-shell');
      const shellRect = shell?.getBoundingClientRect();
      const cta = document.querySelector('.island-cta');
      const ctaRect = cta?.getBoundingClientRect();
      const expand = document.getElementById('island-expand');
      const expandRect = expand?.getBoundingClientRect();
      const allPlatforms = document.getElementById('hero-all-platforms-btn');
      const heroDl = document.getElementById('hero-dl-btn');
      const handoff = document.getElementById('mobile-handoff-card');
      return {
        deviceMode: document.documentElement.getAttribute('data-device-mode'),
        ctaText: (cta?.textContent || '').trim(),
        ctaHref: cta?.getAttribute('href'),
        ctaVisible: Boolean(ctaRect && ctaRect.width > 0 && ctaRect.height > 0),
        ctaFitsShell: Boolean(shellRect && ctaRect && ctaRect.right <= shellRect.right + 1),
        expandFitsShell: Boolean(shellRect && expandRect && expandRect.right <= shellRect.right + 1),
        allPlatformsHidden: Boolean(allPlatforms?.hidden) || window.getComputedStyle(allPlatforms).display === 'none',
        heroDlHidden: Boolean(heroDl?.hidden) || window.getComputedStyle(heroDl).display === 'none',
        handoffVisible: Boolean(handoff && !handoff.hidden),
      };
    });

    assert.equal(state.deviceMode, 'mobile', `Expected data-device-mode="mobile" at ${width}px`);
    assert.equal(state.ctaVisible, true, `Expected .island-cta visible at ${width}px`);
    assert.equal(state.ctaFitsShell, true, `Expected .island-cta not clipped by #island-shell at ${width}px`);
    assert.equal(state.expandFitsShell, true, `Expected #island-expand not clipped by #island-shell at ${width}px`);
    assert.equal(state.ctaText, 'Send to Desktop', `Expected .island-cta to read "Send to Desktop" at ${width}px`);
    assert.equal(state.ctaHref, '#mobile-handoff-card', `Expected .island-cta href="#mobile-handoff-card" at ${width}px`);
    assert.equal(state.allPlatformsHidden, true, `Expected All Platforms link hidden at ${width}px`);
    assert.equal(state.heroDlHidden, true, `Expected desktop download button hidden at ${width}px`);
    assert.equal(state.handoffVisible, true, `Expected #mobile-handoff-card visible at ${width}px`);

    console.log(`  [PASS] Tablet / touch iPadOS mobile mode at ${width}x${height}`);
  } finally {
    await context.close();
  }
}

async function verifyPhoneHeroDrawerAndSingleNav(browser, url) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    reducedMotion: 'reduce',
    userAgent: IPHONE_UA,
  });
  try {
    const page = await context.newPage();
    await setupRoutes(page);
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('html[data-device-mode="mobile"]');

    // Check header CTA, single #downloads link in hero, and #island-expand aria-label
    const heroAndHeader = await page.evaluate(() => {
      const cta = document.querySelector('.island-cta');
      const ctaRect = cta?.getBoundingClientRect();
      const expandLabel = document.getElementById('island-expand')?.getAttribute('aria-label') || '';
      const visibleHeroDownloads = Array.from(document.querySelectorAll('.hero a[href="#downloads"]'))
        .filter((el) => {
          if (el.hidden || el.closest('[hidden]')) return false;
          const st = window.getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden') return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        })
        .map((el) => ({
          id: el.id,
          text: (el.textContent || '').trim(),
          inHandoffCard: Boolean(el.closest('#mobile-handoff-card')),
        }));
      return {
        ctaText: (cta?.textContent || '').trim(),
        ctaVisible: Boolean(ctaRect && ctaRect.width > 0 && ctaRect.height > 0),
        expandLabel,
        visibleHeroDownloads,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      };
    });

    assert.equal(heroAndHeader.ctaVisible, true, 'Expected .island-cta visible at 390px mobile');
    assert.equal(heroAndHeader.ctaText, 'Send to Desktop', 'Expected .island-cta text "Send to Desktop" at 390px');
    assert.ok(
      /theme/i.test(heroAndHeader.expandLabel) && !/navigation/i.test(heroAndHeader.expandLabel),
      `Expected #island-expand aria-label to describe theme/demo controls, got "${heroAndHeader.expandLabel}"`,
    );
    assert.equal(heroAndHeader.visibleHeroDownloads.length, 1, 'Expected exactly one #downloads link in mobile hero');
    assert.equal(heroAndHeader.visibleHeroDownloads[0].text, 'View Desktop Releases');
    assert.equal(heroAndHeader.visibleHeroDownloads[0].inHandoffCard, true);
    assert.ok(
      heroAndHeader.scrollWidth <= heroAndHeader.innerWidth,
      `Expected no horizontal overflow at 390px: scrollWidth=${heroAndHeader.scrollWidth}, innerWidth=${heroAndHeader.innerWidth}`,
    );

    // Open #island-drawer and confirm only theme/demo controls exist (no .drawer-nav)
    await page.click('#island-expand');
    await page.waitForTimeout(80);
    const drawerState = await page.evaluate(() => ({
      drawerNavCount: document.querySelectorAll('#drawer-nav, .drawer-nav, .drawer-nav-link').length,
      sectionLinksInDrawer: document.querySelectorAll('#island-drawer a[href^="#"]').length,
      hasThemeToggle: Boolean(document.getElementById('theme-toggle')),
      hasResetBtn: Boolean(document.getElementById('reset-demo-btn')),
    }));
    assert.equal(drawerState.drawerNavCount, 0, 'Expected .drawer-nav to be retired');
    assert.equal(drawerState.sectionLinksInDrawer, 0, 'Expected zero section links inside #island-drawer');
    assert.equal(drawerState.hasThemeToggle, true);
    assert.equal(drawerState.hasResetBtn, true);
    await page.keyboard.press('Escape');

    // Verify scrolling through sections updates #mobile-dock .is-active and aria-current="location"
    for (const sectionId of ['demo', 'features', 'downloads', 'quickstart', 'faq']) {
      await page.evaluate((id) => {
        const el = document.getElementById(id);
        if (el) window.scrollTo(0, Math.max(0, el.offsetTop - 80));
      }, sectionId);
      await page.waitForTimeout(60);

      const dockState = await page.evaluate(() =>
        Array.from(document.querySelectorAll('#mobile-dock .dock-link')).map((a) => ({
          href: a.getAttribute('href'),
          active: a.classList.contains('is-active'),
          ariaCurrent: a.getAttribute('aria-current'),
        })),
      );
      const activeLinks = dockState.filter((l) => l.active);
      assert.equal(activeLinks.length, 1, `Expected 1 active dock link for #${sectionId}`);
      assert.equal(activeLinks[0].href, `#${sectionId}`, `Expected #${sectionId} active in #mobile-dock`);
      assert.equal(activeLinks[0].ariaCurrent, 'location', `Expected aria-current="location" on #${sectionId}`);
      for (const link of dockState.filter((l) => !l.active)) {
        assert.equal(link.ariaCurrent, null, `Expected inactive dock link ${link.href} to have no aria-current`);
      }
    }

    console.log('  [PASS] Phone 390px hero handoff, drawer controls, and single #mobile-dock scroll spy');
  } finally {
    await context.close();
  }
}

async function verifyDesktopNoRegression(browser, url) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    hasTouch: false,
    reducedMotion: 'reduce',
    userAgent: MAC_DESKTOP_UA,
  });
  try {
    const page = await context.newPage();
    await setupRoutes(page);
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#island-shell');

    const state = await page.evaluate(() => {
      const cta = document.querySelector('.island-cta');
      const nav = document.getElementById('island-nav');
      const heroDl = document.getElementById('hero-dl-btn');
      const allPlatforms = document.getElementById('hero-all-platforms-btn');
      const handoff = document.getElementById('mobile-handoff-card');
      return {
        deviceMode: document.documentElement.getAttribute('data-device-mode'),
        ctaText: (cta?.textContent || '').trim(),
        ctaHref: cta?.getAttribute('href'),
        navVisible: Boolean(nav && window.getComputedStyle(nav).display !== 'none'),
        heroDlVisible: Boolean(heroDl && !heroDl.hidden && window.getComputedStyle(heroDl).display !== 'none'),
        heroDlText: (heroDl?.textContent || '').trim(),
        allPlatformsVisible: Boolean(
          allPlatforms && !allPlatforms.hidden && window.getComputedStyle(allPlatforms).display !== 'none',
        ),
        handoffHidden: Boolean(handoff?.hidden),
      };
    });

    assert.equal(state.deviceMode, null, 'Desktop must not have data-device-mode="mobile"');
    assert.equal(state.ctaText, 'Get App', 'Desktop .island-cta must keep "Get App"');
    assert.equal(state.ctaHref, '#downloads');
    assert.equal(state.navVisible, true, 'Desktop .island-nav must remain visible');
    assert.equal(state.heroDlVisible, true, 'Desktop #hero-dl-btn must remain visible');
    assert.match(state.heroDlText, /Download for macOS/i);
    assert.equal(state.allPlatformsVisible, true, 'Desktop All Platforms link must remain visible');
    assert.equal(state.handoffHidden, true, 'Desktop #mobile-handoff-card must remain hidden');

    console.log('  [PASS] Desktop 1280px macOS regression check');
  } finally {
    await context.close();
  }
}

async function main() {
  const { server, url } = await startDocsServer();
  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  try {
    console.log('Running docs/ mobile handoff & single navigation verification:');
    await verifyShareAbortAndFallback(browser, url);
    await verifyTabletCtaState(browser, url, 820, 1180);
    await verifyTabletCtaState(browser, url, 1024, 768);
    await verifyPhoneHeroDrawerAndSingleNav(browser, url);
    await verifyDesktopNoRegression(browser, url);
    console.log('All docs/ mobile handoff and single navigation checks passed.');
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
