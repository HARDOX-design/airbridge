import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const docsRoot = path.resolve(__dirname, '..', '..', 'docs');

const MIN_TARGET_PX = 24;
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800, hasTouch: false },
  { name: 'mobile-320', width: 320, height: 800, hasTouch: true },
];

const THEMES = [
  { name: 'dark-default', theme: 'dark', surface: 'default' },
  { name: 'dark-soft', theme: 'dark', surface: 'soft' },
  { name: 'light-default', theme: 'light', surface: 'default' },
  { name: 'light-soft', theme: 'light', surface: 'soft' },
];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

function startDocsServer() {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const relPath = decodeURIComponent(reqUrl.pathname === '/' ? '/index.html' : reqUrl.pathname);
    const fullPath = path.resolve(docsRoot, `.${relPath}`);
    if (!fullPath.startsWith(docsRoot) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(fullPath).pipe(res);
  });

  return new Promise((resolve, reject) => {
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

async function collectUndersizedTargets(page) {
  return page.evaluate((minPx) => {
    const selector = 'a[href], button, input, select, textarea, [role="button"], [role="tab"]';
    const elements = Array.from(document.querySelectorAll(selector));
    const violations = [];
    for (const el of elements) {
      if (el.closest('[inert], [hidden], [aria-hidden="true"]')) continue;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number.parseFloat(style.opacity) === 0) {
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (rect.width < minPx - 0.5 || rect.height < minPx - 0.5) {
        violations.push({
          tag: el.tagName.toLowerCase(),
          id: el.id || null,
          cls: typeof el.className === 'string' ? el.className : '',
          text: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 60),
          width: Number(rect.width.toFixed(1)),
          height: Number(rect.height.toFixed(1)),
        });
      }
    }
    return violations;
  }, MIN_TARGET_PX);
}

async function runAxe(page, label, failures) {
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  for (const v of results.violations) {
    const nodes = v.nodes.map((n) => `${n.target.join(' ')}: ${n.failureSummary}`).join('\n    ');
    failures.push(`[axe][${label}] ${v.id} (${v.impact}): ${v.help}\n    ${nodes}`);
  }
}

async function run() {
  const { server, url } = await startDocsServer();
  const launchOptions = { headless: true };
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    launchOptions.executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const browser = await chromium.launch(launchOptions);
  const failures = [];

  try {
    for (const vp of VIEWPORTS) {
      for (const th of THEMES) {
        const label = `${vp.name}/${th.name}`;
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          hasTouch: vp.hasTouch,
          reducedMotion: 'reduce',
        });
        const page = await context.newPage();

        await page.route('https://api.github.com/**', (route) =>
          route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stargazers_count: 128 }) }),
        );

        await page.addInitScript(
          ({ theme, surface }) => {
            window.localStorage.setItem(
              'airbridge_site_prefs_v1',
              JSON.stringify({ theme, surface, radius: 'default', accent: 'blue' }),
            );
          },
          { theme: th.theme, surface: th.surface },
        );

        await page.goto(url, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#island-shell');

        // Make all reveal sections visible for full-page contrast/a11y audit
        await page.evaluate(() => {
          document.querySelectorAll('.reveal').forEach((el) => el.classList.add('is-visible'));
        });

        // 1. Axe scan with drawer collapsed
        await runAxe(page, `${label}/collapsed`, failures);

        // 2. Verify drawer starts collapsed with inert + aria-hidden="true"
        const collapsedDrawer = await page.evaluate(() => {
          const d = document.getElementById('island-drawer');
          return { inert: Boolean(d?.inert), ariaHidden: d?.getAttribute('aria-hidden') };
        });
        if (!collapsedDrawer.inert || collapsedDrawer.ariaHidden !== 'true') {
          failures.push(`[drawer][${label}] Expected collapsed drawer to have inert=true and aria-hidden="true", got ${JSON.stringify(collapsedDrawer)}`);
        }

        // 3. Target sizes (collapsed)
        const undersizedCollapsed = await collectUndersizedTargets(page);
        if (undersizedCollapsed.length > 0) {
          failures.push(`[target-size][${label}/collapsed] Undersized controls (<${MIN_TARGET_PX}px): ${JSON.stringify(undersizedCollapsed)}`);
        }

        // 4. Open drawer, run axe + target-size checks
        await page.click('#island-expand');
        await page.waitForTimeout(100);
        await runAxe(page, `${label}/drawer-open`, failures);

        const undersizedDrawer = await collectUndersizedTargets(page);
        if (undersizedDrawer.length > 0) {
          failures.push(`[target-size][${label}/drawer-open] Undersized controls (<${MIN_TARGET_PX}px): ${JSON.stringify(undersizedDrawer)}`);
        }

        // 5. At 320px, verify zero horizontal overflow, drawer nav links, and Pair modal trigger
        if (vp.width === 320) {
          const mobileNavHrefs = await page.evaluate(() =>
            Array.from(document.querySelectorAll('#drawer-nav a[href]'))
              .filter((a) => {
                const r = a.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              })
              .map((a) => a.getAttribute('href')),
          );
          for (const expectedHref of ['#demo', '#features', '#downloads', '#quickstart', '#faq']) {
            if (!mobileNavHrefs.includes(expectedHref)) {
              failures.push(`[reflow][${label}] Missing visible mobile drawer nav link ${expectedHref}; found ${JSON.stringify(mobileNavHrefs)}`);
            }
          }

          await page.keyboard.press('Escape');
          await page.waitForTimeout(80);
          const afterEsc = await page.evaluate(() => {
            const d = document.getElementById('island-drawer');
            return { inert: Boolean(d?.inert), ariaHidden: d?.getAttribute('aria-hidden') };
          });
          if (!afterEsc.inert || afterEsc.ariaHidden !== 'true') {
            failures.push(`[drawer][${label}] Expected Escape to set inert=true and aria-hidden="true", got ${JSON.stringify(afterEsc)}`);
          }

          const overflow = await page.evaluate(() => {
            const shellRect = document.getElementById('island-shell')?.getBoundingClientRect();
            return {
              scrollWidth: document.documentElement.scrollWidth,
              innerWidth: window.innerWidth,
              shellLeft: shellRect ? Number(shellRect.left.toFixed(1)) : 0,
              shellRight: shellRect ? Number(shellRect.right.toFixed(1)) : 0,
            };
          });
          if (overflow.scrollWidth > overflow.innerWidth) {
            failures.push(`[reflow][${label}] Horizontal overflow detected: scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth}`);
          }
          if (overflow.shellLeft < 0 || overflow.shellRight > overflow.innerWidth) {
            failures.push(`[reflow][${label}] #island-shell clips outside 320px viewport: left=${overflow.shellLeft}, right=${overflow.shellRight}, innerWidth=${overflow.innerWidth}`);
          }

          const pairRect = await page.evaluate(() => {
            const btn = document.getElementById('open-pair-modal');
            if (!btn) return null;
            const r = btn.getBoundingClientRect();
            return { width: r.width, height: r.height };
          });
          if (!pairRect || pairRect.width < MIN_TARGET_PX - 0.5 || pairRect.height < MIN_TARGET_PX - 0.5) {
            failures.push(`[reflow][${label}] #open-pair-modal must be visible and >= ${MIN_TARGET_PX}x${MIN_TARGET_PX}px at 320px, got ${JSON.stringify(pairRect)}`);
          } else {
            await page.click('#open-pair-modal');
            const modalVisible = await page.evaluate(() => Boolean(document.getElementById('pair-modal')?.open));
            if (!modalVisible) {
              failures.push(`[reflow][${label}] Clicking #open-pair-modal did not open #pair-modal`);
            }
            await page.click('#close-pair-modal');
          }
        } else {
          await page.click('#island-expand');
        }

        // 6. Check Tools tab target sizes (including .d-switch)
        await page.click('.demo-tab[data-demo="tools"]');
        const undersizedTools = await collectUndersizedTargets(page);
        if (undersizedTools.length > 0) {
          failures.push(`[target-size][${label}/tools-tab] Undersized controls (<${MIN_TARGET_PX}px): ${JSON.stringify(undersizedTools)}`);
        }

        await context.close();
      }
    }

    // 7. Semantic & interactive checks (progressbars, vault filters, release links)
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.route('https://api.github.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stargazers_count: 128 }) }),
    );
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#island-shell');

    // Vault filters: role="group" and aria-pressed sync
    const vaultRole = await page.getAttribute('.vault-filters', 'role');
    if (vaultRole !== 'group') {
      failures.push(`[aria] Expected .vault-filters role="group", got "${vaultRole}"`);
    }
    await page.click('.vf-btn[data-vfilter="folder"]');
    const pressedStates = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-vfilter]')).map((b) => ({
        filter: b.dataset.vfilter,
        pressed: b.getAttribute('aria-pressed'),
      })),
    );
    const folderPressed = pressedStates.find((s) => s.filter === 'folder')?.pressed;
    const allPressed = pressedStates.find((s) => s.filter === 'all')?.pressed;
    if (folderPressed !== 'true' || allPressed !== 'false') {
      failures.push(`[aria] Vault filter aria-pressed did not synchronize: ${JSON.stringify(pressedStates)}`);
    }

    // Progress bars: role="progressbar" and live aria-valuenow updates
    const liveInitial = await page.getAttribute('#live-xfer-bar', 'aria-valuenow');
    await page.waitForTimeout(450);
    const liveUpdated = await page.getAttribute('#live-xfer-bar', 'aria-valuenow');
    const liveRole = await page.getAttribute('#live-xfer-bar', 'role');
    if (liveRole !== 'progressbar' || liveInitial === liveUpdated) {
      failures.push(`[aria] Expected #live-xfer-bar role="progressbar" with live aria-valuenow updates (role=${liveRole}, initial=${liveInitial}, updated=${liveUpdated})`);
    }

    await page.click('[data-sample="Design-Assets"]');
    await page.waitForTimeout(220);
    const demoXfer = await page.evaluate(() => {
      const el = document.getElementById('demo-xfer-fill');
      return {
        role: el?.getAttribute('role'),
        now: Number(el?.getAttribute('aria-valuenow')),
        label: el?.getAttribute('aria-label'),
      };
    });
    if (demoXfer.role !== 'progressbar' || !(demoXfer.now > 0) || !demoXfer.label) {
      failures.push(`[aria] Expected #demo-xfer-fill progressbar to update aria-valuenow during transfer, got ${JSON.stringify(demoXfer)}`);
    }

    // Ten release links: distinct aria-labels starting with visible text and naming version + platform
    const releaseLinks = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#dl-list a, #dl-beta-list a')).map((a) => ({
        text: (a.textContent || '').trim(),
        ariaLabel: a.getAttribute('aria-label') || '',
      })),
    );
    if (releaseLinks.length !== 10) {
      failures.push(`[links] Expected 10 release links across #dl-list and #dl-beta-list, found ${releaseLinks.length}`);
    }
    const uniqueLabels = new Set(releaseLinks.map((l) => l.ariaLabel));
    if (uniqueLabels.size !== 10) {
      failures.push(`[links] Expected 10 distinct release link aria-labels, got ${uniqueLabels.size}`);
    }
    for (const link of releaseLinks) {
      if (!link.ariaLabel.startsWith(link.text) || link.ariaLabel.length <= link.text.length + 10) {
        failures.push(`[links] Release link aria-label must start with visible text "${link.text}" and include version/platform: "${link.ariaLabel}"`);
      }
    }

    await context.close();
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }

  if (failures.length > 0) {
    console.error(`docs/ accessibility audit failed with ${failures.length} issue(s):\n`);
    for (const f of failures) {
      console.error(`- ${f}\n`);
    }
    process.exit(1);
  }

  console.log('docs/ accessibility audit passed (0 axe WCAG 2.2 AA violations, 0 undersized targets, 0 320px overflow).');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
