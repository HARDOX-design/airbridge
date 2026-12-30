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

const WINDOWS_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const LINUX_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const MAC_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

async function getDownloadsState(page) {
  return page.evaluate(() => {
    const activeFilter =
      document.querySelector('#dl-filters [data-dlfilter].is-active')?.getAttribute('data-dlfilter') || null;
    const betaBlocks = Array.from(document.querySelectorAll('.dl-beta-install[data-os-cat]')).map((el) => ({
      osCat: el.getAttribute('data-os-cat'),
      hidden: el.hidden,
      fallbackOpen: Boolean(el.querySelector(':scope > [data-copy-fallback]:not([hidden])')),
    }));
    const setupCards = Array.from(document.querySelectorAll('#downloads .gatekeeper-card[data-os-cat]')).map((el) => ({
      id: el.id,
      osCat: el.getAttribute('data-os-cat'),
      hidden: el.hidden,
    }));
    const visibleStableCats = Array.from(document.querySelectorAll('#dl-list .vault-row'))
      .filter((r) => !r.hidden)
      .map((r) => r.getAttribute('data-os-cat'));
    return { activeFilter, betaBlocks, setupCards, visibleStableCats };
  });
}

async function verifyDesktopOs(browser, url, { label, userAgent, expectedFilter, expectedFirstCard, expectedBetaCat }) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    userAgent,
  });
  try {
    const page = await context.newPage();
    await setupRoutes(page);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async () => {
            throw new DOMException('Clipboard permission denied', 'NotAllowedError');
          },
        },
      });
    });

    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(`#dl-filters [data-dlfilter="${expectedFilter}"].is-active`);

    const initial = await getDownloadsState(page);
    assert.equal(initial.activeFilter, expectedFilter, `${label}: expected active filter ${expectedFilter}`);
    assert.ok(
      initial.visibleStableCats.length > 0 && initial.visibleStableCats.every((cat) => cat === expectedFilter),
      `${label}: only ${expectedFilter} stable rows should be visible`,
    );

    const expectedBeta = initial.betaBlocks.find((b) => b.osCat === expectedBetaCat);
    const otherBeta = initial.betaBlocks.find((b) => b.osCat !== expectedBetaCat);
    assert.equal(expectedBeta?.hidden, false, `${label}: expected beta block "${expectedBetaCat}" to be visible`);
    assert.equal(otherBeta?.hidden, true, `${label}: non-matching beta block should be hidden`);

    assert.equal(initial.setupCards[0]?.id, expectedFirstCard, `${label}: expected ${expectedFirstCard} first in DOM`);
    for (const card of initial.setupCards) {
      assert.equal(
        card.hidden,
        card.osCat !== expectedFilter,
        `${label}: setup card ${card.id} visibility mismatch`,
      );
    }

    // Blocked clipboard copy on visible .dl-beta-cmd renders fallback inside .dl-beta-install
    const betaCopyBtn = page.locator(`.dl-beta-install[data-os-cat="${expectedBetaCat}"] .dl-beta-cmd [data-copy-cmd]`);
    const expectedCmd = (await betaCopyBtn.getAttribute('data-copy-cmd')) || '';
    await betaCopyBtn.scrollIntoViewIfNeeded();
    await betaCopyBtn.click();
    const fallbackInput = page.locator(
      `.dl-beta-install[data-os-cat="${expectedBetaCat}"] > [data-copy-fallback]:not([hidden]) .copy-fallback-input`,
    );
    assert.equal(await fallbackInput.isVisible(), true, `${label}: expected manual copy fallback for .dl-beta-cmd`);
    assert.equal(await fallbackInput.inputValue(), expectedCmd, `${label}: fallback input must match beta command`);
    if (expectedFilter === 'windows') {
      assert.match(expectedCmd, /server-go\/install\.ps1/i, 'Windows beta command must invoke server-go/install.ps1');
      assert.match(expectedCmd, /-Tag\s+go-beta-\d+/i, 'Windows beta command must pass -Tag go-beta-<n>');
    }

    // Switching OS filter to hide this beta block must also hide its open .copy-fallback
    const alternateFilter = expectedFilter === 'windows' ? 'macos' : 'windows';
    await page.click(`#dl-filters [data-dlfilter="${alternateFilter}"]`);
    const afterSwitch = await getDownloadsState(page);
    const hiddenBeta = afterSwitch.betaBlocks.find((b) => b.osCat === expectedBetaCat);
    assert.equal(hiddenBeta?.hidden, true, `${label}: beta block should be hidden under ${alternateFilter}`);
    assert.equal(
      hiddenBeta?.fallbackOpen,
      false,
      `${label}: open .copy-fallback inside hidden .dl-beta-install must be closed on filter switch`,
    );

    // Switching to All shows both beta blocks and keeps detected OS setup card first
    await page.click('#dl-filters [data-dlfilter="all"]');
    const allState = await getDownloadsState(page);
    assert.equal(allState.activeFilter, 'all', `${label}: expected active filter all`);
    assert.equal(allState.setupCards[0]?.id, expectedFirstCard, `${label}: detected OS card must stay first under all`);
    assert.ok(
      allState.setupCards.every((c) => !c.hidden),
      `${label}: all setup cards must be visible under all`,
    );
    assert.ok(
      allState.betaBlocks.every((b) => !b.hidden),
      `${label}: all beta installer blocks must be visible under all`,
    );

    console.log(`  [PASS] ${label}: OS scoping, card ordering, and .dl-beta-cmd copy fallback`);
  } finally {
    await context.close();
  }
}

async function verifyMobileKeepsAllAndDefaultOrder(browser, url) {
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

    const state = await getDownloadsState(page);
    assert.equal(state.activeFilter, 'all', 'Mobile visitor must keep dlFilter at all');
    assert.deepEqual(
      state.setupCards.map((c) => c.id),
      ['macos-first-run', 'windows-first-run', 'linux-first-run'],
      'Mobile visitor must preserve default setup card order',
    );
    assert.ok(
      state.betaBlocks.every((b) => !b.hidden),
      'Mobile visitor must see both beta installer blocks under all',
    );
    console.log('  [PASS] Mobile visitor keeps all filter and default card order');
  } finally {
    await context.close();
  }
}

async function verifySavedFilterNotOverwritten(browser, url) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    userAgent: WINDOWS_UA,
  });
  try {
    const page = await context.newPage();
    await setupRoutes(page);
    await page.addInitScript(() => {
      window.localStorage.setItem('airbridge_site_state_v1', JSON.stringify({ dlFilter: 'all' }));
    });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-rec="windows-x64"]:not([hidden])');

    const state = await getDownloadsState(page);
    assert.equal(state.activeFilter, 'all', 'Saved dlFilter="all" must not be overwritten by OS detection');
    assert.equal(
      state.setupCards[0]?.id,
      'windows-first-run',
      'Windows setup card should still be prioritized first under saved all filter',
    );
    console.log('  [PASS] Saved localStorage dlFilter is preserved over auto-detection');
  } finally {
    await context.close();
  }
}

async function verifyManualClickBeforeAsyncDetectWins(browser, url) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    userAgent: MAC_UA,
  });
  try {
    const page = await context.newPage();
    await setupRoutes(page);
    await page.addInitScript(() => {
      let resolveEntropy;
      window.__resolveUaEntropy = () => resolveEntropy?.({ architecture: 'arm' });
      Object.defineProperty(navigator, 'userAgentData', {
        configurable: true,
        value: {
          mobile: false,
          getHighEntropyValues: () =>
            new Promise((resolve) => {
              resolveEntropy = resolve;
            }),
        },
      });
    });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#dl-filters');

    // User manually clicks Windows before detectVisitorOs() resolves
    await page.click('#dl-filters [data-dlfilter="windows"]');
    await page.evaluate(() => window.__resolveUaEntropy());
    await page.waitForSelector('[data-rec="macos-arm64"]:not([hidden])', { state: 'attached' });

    const state = await getDownloadsState(page);
    assert.equal(state.activeFilter, 'windows', 'Manual dlFilter click before OS detection resolves must be preserved');
    console.log('  [PASS] Manual dlFilter click before async OS detection resolves is preserved');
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
    console.log('Running docs/ downloads OS scoping & copy fallback suite:');
    await verifyDesktopOs(browser, url, {
      label: 'Windows desktop',
      userAgent: WINDOWS_UA,
      expectedFilter: 'windows',
      expectedFirstCard: 'windows-first-run',
      expectedBetaCat: 'windows',
    });
    await verifyDesktopOs(browser, url, {
      label: 'Linux desktop',
      userAgent: LINUX_UA,
      expectedFilter: 'linux',
      expectedFirstCard: 'linux-first-run',
      expectedBetaCat: 'macos linux',
    });
    await verifyDesktopOs(browser, url, {
      label: 'macOS desktop',
      userAgent: MAC_UA,
      expectedFilter: 'macos',
      expectedFirstCard: 'macos-first-run',
      expectedBetaCat: 'macos linux',
    });
    await verifyMobileKeepsAllAndDefaultOrder(browser, url);
    await verifySavedFilterNotOverwritten(browser, url);
    await verifyManualClickBeforeAsyncDetectWins(browser, url);
    console.log('All docs/ downloads OS scoping & copy fallback checks passed.');
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
