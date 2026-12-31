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
  { name: 'dark-crisp', theme: 'dark', surface: 'crisp' },
  { name: 'light-default', theme: 'light', surface: 'default' },
  { name: 'light-soft', theme: 'light', surface: 'soft' },
  { name: 'light-crisp', theme: 'light', surface: 'crisp' },
];

const ACCENTS = ['blue', 'indigo', 'teal', 'emerald', 'violet', 'amber', 'rose', 'slate'];
const MIN_NON_TEXT_CONTRAST = 3.0;
const MIN_TEXT_CONTRAST = 4.5;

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

async function runAxeColorContrast(page, label, failures) {
  const results = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze();
  for (const v of results.violations) {
    const nodes = v.nodes.map((n) => `${n.target.join(' ')}: ${n.failureSummary}`).join('\n    ');
    failures.push(`[axe-contrast][${label}] ${v.id} (${v.impact}): ${v.help}\n    ${nodes}`);
  }
}

async function measureControlBorders(page, selectors) {
  return page.evaluate((sels) => {
    function parseRgba(cssColor) {
      if (!cssColor || cssColor === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
      const m = cssColor.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
      if (!m) return null;
      return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] !== undefined ? Number(m[4]) : 1 };
    }
    function compositeOver(fg, bg) {
      const a = fg.a;
      return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a), a: 1 };
    }
    function resolveBg(el) {
      const layers = [];
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const p = parseRgba(getComputedStyle(cur).backgroundColor);
        if (p && p.a > 0) {
          layers.push(p);
          if (p.a >= 0.999) break;
        }
        cur = cur.parentElement;
      }
      let res = { r: 255, g: 255, b: 255, a: 1 };
      for (let i = layers.length - 1; i >= 0; i -= 1) {
        res = compositeOver(layers[i], res);
      }
      return res;
    }
    function toLinear(c) {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }
    function luminance(c) {
      return 0.2126 * toLinear(c.r) + 0.7152 * toLinear(c.g) + 0.0722 * toLinear(c.b);
    }
    function ratio(c1, c2) {
      const l1 = luminance(c1);
      const l2 = luminance(c2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    }
    function toHex(c) {
      return `#${[c.r, c.g, c.b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
    }

    const results = [];
    for (const sel of sels) {
      const els = Array.from(document.querySelectorAll(sel));
      if (els.length === 0) {
        results.push({ selector: sel, missing: true });
        continue;
      }
      els.forEach((el, idx) => {
        const st = getComputedStyle(el);
        const rawBorder = parseRgba(st.borderTopColor);
        const innerBg = resolveBg(el);
        const outerBg = el.parentElement ? resolveBg(el.parentElement) : innerBg;
        const borderOverInner = rawBorder ? compositeOver(rawBorder, innerBg) : null;
        const borderOverOuter = rawBorder ? compositeOver(rawBorder, outerBg) : null;
        results.push({
          selector: els.length > 1 ? `${sel}[${idx}]` : sel,
          id: el.id || null,
          borderHex: borderOverInner ? toHex(borderOverInner) : 'none',
          innerBgHex: toHex(innerBg),
          outerBgHex: toHex(outerBg),
          ratioVsInner: borderOverInner ? Number(ratio(borderOverInner, innerBg).toFixed(2)) : 0,
          ratioVsOuter: borderOverOuter ? Number(ratio(borderOverOuter, outerBg).toFixed(2)) : 0,
        });
      });
    }
    return results;
  }, selectors);
}

async function measureSwitches(page) {
  return page.evaluate(() => {
    function parseRgba(cssColor) {
      if (!cssColor || cssColor === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
      const m = cssColor.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
      if (!m) return null;
      return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] !== undefined ? Number(m[4]) : 1 };
    }
    function compositeOver(fg, bg) {
      const a = fg.a;
      return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a), a: 1 };
    }
    function resolveBg(el) {
      const layers = [];
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const p = parseRgba(getComputedStyle(cur).backgroundColor);
        if (p && p.a > 0) {
          layers.push(p);
          if (p.a >= 0.999) break;
        }
        cur = cur.parentElement;
      }
      let res = { r: 255, g: 255, b: 255, a: 1 };
      for (let i = layers.length - 1; i >= 0; i -= 1) {
        res = compositeOver(layers[i], res);
      }
      return res;
    }
    function toLinear(c) {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }
    function luminance(c) {
      return 0.2126 * toLinear(c.r) + 0.7152 * toLinear(c.g) + 0.0722 * toLinear(c.b);
    }
    function ratio(c1, c2) {
      const l1 = luminance(c1);
      const l2 = luminance(c2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    }
    function toHex(c) {
      return `#${[c.r, c.g, c.b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
    }

    return Array.from(document.querySelectorAll('.d-switch')).map((sw, idx) => {
      const thumb = sw.querySelector('span');
      const trackBg = resolveBg(sw);
      const cardBg = sw.parentElement ? resolveBg(sw.parentElement) : trackBg;
      const thumbBg = thumb ? resolveBg(thumb) : null;
      return {
        index: idx,
        label: sw.getAttribute('aria-label') || `switch-${idx}`,
        isOn: sw.classList.contains('is-on'),
        trackHex: toHex(trackBg),
        cardHex: toHex(cardBg),
        thumbHex: thumbBg ? toHex(thumbBg) : 'none',
        trackVsCard: Number(ratio(trackBg, cardBg).toFixed(2)),
        trackVsThumb: thumbBg ? Number(ratio(trackBg, thumbBg).toFixed(2)) : 0,
      };
    });
  });
}

async function measureBadges(page, selectors) {
  return page.evaluate((sels) => {
    function parseRgba(cssColor) {
      if (!cssColor || cssColor === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
      const m = cssColor.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
      if (!m) return null;
      return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] !== undefined ? Number(m[4]) : 1 };
    }
    function compositeOver(fg, bg) {
      const a = fg.a;
      return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a), a: 1 };
    }
    function resolveBg(el) {
      const layers = [];
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const p = parseRgba(getComputedStyle(cur).backgroundColor);
        if (p && p.a > 0) {
          layers.push(p);
          if (p.a >= 0.999) break;
        }
        cur = cur.parentElement;
      }
      let res = { r: 255, g: 255, b: 255, a: 1 };
      for (let i = layers.length - 1; i >= 0; i -= 1) {
        res = compositeOver(layers[i], res);
      }
      return res;
    }
    function toLinear(c) {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }
    function luminance(c) {
      return 0.2126 * toLinear(c.r) + 0.7152 * toLinear(c.g) + 0.0722 * toLinear(c.b);
    }
    function ratio(c1, c2) {
      const l1 = luminance(c1);
      const l2 = luminance(c2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    }
    function toHex(c) {
      return `#${[c.r, c.g, c.b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
    }

    const results = [];
    for (const sel of sels) {
      const els = Array.from(document.querySelectorAll(sel)).filter((el) => {
        if (el.closest('[hidden]')) return false;
        const st = getComputedStyle(el);
        return st.display !== 'none' && st.visibility !== 'hidden';
      });
      if (els.length === 0) {
        results.push({ selector: sel, missing: true });
        continue;
      }
      els.forEach((el, idx) => {
        const st = getComputedStyle(el);
        const bg = resolveBg(el);
        const rawFg = parseRgba(st.color);
        const fg = rawFg ? compositeOver(rawFg, bg) : null;
        results.push({
          selector: els.length > 1 ? `${sel}[${idx}]` : sel,
          text: (el.textContent || '').trim(),
          fgHex: fg ? toHex(fg) : 'none',
          bgHex: toHex(bg),
          ratio: fg ? Number(ratio(fg, bg).toFixed(2)) : 0,
        });
      });
    }
    return results;
  }, selectors);
}

function assertBorderChecks(checks, label, failures) {
  for (const c of checks) {
    if (c.missing) {
      failures.push(`[sc-1.4.11][${label}] Missing expected input selector "${c.selector}"`);
      continue;
    }
    if (c.ratioVsInner < MIN_NON_TEXT_CONTRAST) {
      failures.push(
        `[sc-1.4.11][${label}] ${c.selector} border ${c.borderHex} vs fill ${c.innerBgHex} is ${c.ratioVsInner}:1 (< ${MIN_NON_TEXT_CONTRAST.toFixed(1)}:1)`,
      );
    }
    if (c.ratioVsOuter < MIN_NON_TEXT_CONTRAST) {
      failures.push(
        `[sc-1.4.11][${label}] ${c.selector} border ${c.borderHex} vs parent ${c.outerBgHex} is ${c.ratioVsOuter}:1 (< ${MIN_NON_TEXT_CONTRAST.toFixed(1)}:1)`,
      );
    }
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

        // 4. Open drawer, wait for opacity transition to settle, run axe + target-size checks
        await page.click('#island-expand');
        await page.waitForFunction(
          () => {
            const inner = document.querySelector('.island-drawer-inner');
            return inner && window.getComputedStyle(inner).opacity === '1';
          },
          { timeout: 2000 },
        );
        await runAxe(page, `${label}/drawer-open`, failures);

        const undersizedDrawer = await collectUndersizedTargets(page);
        if (undersizedDrawer.length > 0) {
          failures.push(`[target-size][${label}/drawer-open] Undersized controls (<${MIN_TARGET_PX}px): ${JSON.stringify(undersizedDrawer)}`);
        }

        // 5. At 320px, verify zero horizontal overflow, retired drawer nav, single mobile dock nav, and Pair modal trigger
        if (vp.width === 320) {
          const drawerNavCount = await page.evaluate(() => document.querySelectorAll('#drawer-nav, .drawer-nav, .drawer-nav-link').length);
          if (drawerNavCount !== 0) {
            failures.push(`[reflow][${label}] Expected retired #drawer-nav to have 0 elements, found ${drawerNavCount}`);
          }
          const mobileNavHrefs = await page.evaluate(() =>
            Array.from(document.querySelectorAll('#mobile-dock a[href]'))
              .filter((a) => {
                const r = a.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              })
              .map((a) => a.getAttribute('href')),
          );
          for (const expectedHref of ['#demo', '#features', '#downloads', '#quickstart', '#faq']) {
            if (!mobileNavHrefs.includes(expectedHref)) {
              failures.push(`[reflow][${label}] Missing visible #mobile-dock nav link ${expectedHref}; found ${JSON.stringify(mobileNavHrefs)}`);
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

    // 8. All 7 toggle groups (24 buttons): role="group", aria-label, non-default hydration, and click aria-pressed sync
    const toggleContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
    const togglePage = await toggleContext.newPage();
    await togglePage.route('https://api.github.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stargazers_count: 128 }) }),
    );
    await togglePage.addInitScript(() => {
      window.localStorage.setItem(
        'airbridge_site_prefs_v1',
        JSON.stringify({ theme: 'dark', accent: 'rose', surface: 'crisp', radius: 'rounded' }),
      );
    });
    await togglePage.goto(url, { waitUntil: 'domcontentloaded' });
    await togglePage.waitForSelector('#island-shell');

    const groupAudit = await togglePage.evaluate(() => {
      const specs = [
        { name: 'drawer-accent', container: '.swatch-group', buttons: '.swatch-group .swatch', expectedCount: 8, expectedActiveAttr: ['accent', 'rose'] },
        { name: 'drawer-surface', container: '#island-drawer .cust-row:nth-of-type(2) .seg-group', buttons: 'button[data-surface]', expectedCount: 3, expectedActiveAttr: ['surface', 'crisp'] },
        { name: 'drawer-radius', container: '#island-drawer .cust-row:nth-of-type(3) .seg-group', buttons: 'button[data-radius]', expectedCount: 3, expectedActiveAttr: ['radius', 'rounded'] },
        { name: 'demo-accent', container: '.demo-swatches', buttons: '.demo-swatches .swatch', expectedCount: 4, expectedActiveAttr: ['accent', 'rose'] },
        { name: 'pair-mode', container: '.pair-mode-tabs', buttons: '[data-pair-mode]', expectedCount: 2, expectedActiveAttr: ['pairMode', 'qr'] },
        { name: 'pair-proto', container: '.pair-toggles .seg-group:nth-of-type(1)', buttons: '[data-pair-proto]', expectedCount: 2, expectedActiveAttr: ['pairProto', 'http'] },
        { name: 'pair-host', container: '.pair-toggles .seg-group:nth-of-type(2)', buttons: '[data-pair-host]', expectedCount: 2, expectedActiveAttr: ['pairHost', 'ip'] },
      ];
      return specs.map((s) => {
        const container = document.querySelector(s.container);
        const buttons = Array.from(document.querySelectorAll(s.buttons));
        const [attrKey, expectedVal] = s.expectedActiveAttr;
        return {
          name: s.name,
          expectedCount: s.expectedCount,
          role: container?.getAttribute('role') || null,
          ariaLabel: (container?.getAttribute('aria-label') || '').trim(),
          buttons: buttons.map((b) => ({
            val: b.dataset[attrKey],
            active: b.classList.contains('is-active'),
            pressed: b.getAttribute('aria-pressed'),
            expected: b.dataset[attrKey] === expectedVal,
          })),
        };
      });
    });

    let totalToggleButtons = 0;
    for (const grp of groupAudit) {
      totalToggleButtons += grp.buttons.length;
      if (grp.role !== 'group' || !grp.ariaLabel) {
        failures.push(`[aria-group] Group "${grp.name}" missing role="group" or aria-label: role=${grp.role}, aria-label="${grp.ariaLabel}"`);
      }
      if (grp.buttons.length !== grp.expectedCount) {
        failures.push(`[aria-pressed] Group "${grp.name}" expected ${grp.expectedCount} buttons, found ${grp.buttons.length}`);
      }
      for (const b of grp.buttons) {
        if (b.active !== b.expected || b.pressed !== String(b.expected)) {
          failures.push(`[aria-pressed][hydrate] Group "${grp.name}" button "${b.val}" mismatch: ${JSON.stringify(b)}`);
        }
      }
    }
    if (totalToggleButtons !== 24) {
      failures.push(`[aria-pressed] Expected 24 toggle buttons across 7 groups, found ${totalToggleButtons}`);
    }

    async function assertGroupSynced(selector, attrKey, expectedVal, stepLabel) {
      const states = await togglePage.evaluate(
        ({ sel, key }) =>
          Array.from(document.querySelectorAll(sel)).map((b) => ({
            val: b.dataset[key],
            active: b.classList.contains('is-active'),
            pressed: b.getAttribute('aria-pressed'),
          })),
        { sel: selector, key: attrKey },
      );
      for (const st of states) {
        const shouldBeActive = st.val === expectedVal;
        if (st.active !== shouldBeActive || st.pressed !== String(shouldBeActive)) {
          failures.push(`[aria-pressed][click][${stepLabel}] Out of sync: ${JSON.stringify(st)} (expected ${expectedVal})`);
        }
      }
    }

    // Drawer toggle clicks (accent, surface, radius)
    await togglePage.click('#island-expand');
    await togglePage.click('.swatch-group .swatch[data-accent="emerald"]');
    await assertGroupSynced('.swatch', 'accent', 'emerald', 'drawer-accent');
    await togglePage.click('button[data-surface="soft"]');
    await assertGroupSynced('button[data-surface]', 'surface', 'soft', 'drawer-surface');
    await togglePage.click('button[data-radius="sharp"]');
    await assertGroupSynced('button[data-radius]', 'radius', 'sharp', 'drawer-radius');
    await togglePage.click('#island-expand');

    // Demo quick accent swatch click
    await togglePage.click('.demo-tab[data-demo="tools"]');
    await togglePage.click('.demo-swatches .swatch[data-accent="violet"]');
    await assertGroupSynced('.swatch', 'accent', 'violet', 'demo-accent');

    // Pair modal clicks (mode, proto, host)
    await togglePage.click('#open-pair-modal');
    await togglePage.click('[data-pair-mode="code"]');
    await assertGroupSynced('[data-pair-mode]', 'pairMode', 'code', 'pair-mode');
    await togglePage.click('[data-pair-mode="qr"]');
    await assertGroupSynced('[data-pair-mode]', 'pairMode', 'qr', 'pair-mode-qr');
    await togglePage.click('[data-pair-proto="https"]');
    await assertGroupSynced('[data-pair-proto]', 'pairProto', 'https', 'pair-proto');
    await togglePage.click('[data-pair-host="local"]');
    await assertGroupSynced('[data-pair-host]', 'pairHost', 'local', 'pair-host');
    await togglePage.click('#close-pair-modal');
    await toggleContext.close();

    // 9. Label in Name on #mobile-handoff-url when revealed via clipboard failure on mobile
    const handoffContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      reducedMotion: 'reduce',
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    });
    const handoffPage = await handoffContext.newPage();
    await handoffPage.route('https://api.github.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stargazers_count: 128 }) }),
    );
    await handoffPage.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: () => Promise.reject(new Error('Clipboard blocked in test')),
        },
      });
    });
    await handoffPage.goto(url, { waitUntil: 'domcontentloaded' });
    await handoffPage.waitForSelector('#mobile-handoff-card:not([hidden])');
    await handoffPage.click('#mobile-copy-btn');
    await handoffPage.waitForSelector('#mobile-handoff-fallback:not([hidden])');

    const handoffInfo = await handoffPage.evaluate(() => {
      const input = document.getElementById('mobile-handoff-url');
      const label = document.querySelector('label[for="mobile-handoff-url"]');
      return {
        hasAriaLabel: input?.hasAttribute('aria-label'),
        ariaLabel: input?.getAttribute('aria-label'),
        labelText: (label?.textContent || '').trim(),
        associatedLabelText: (input?.labels?.[0]?.textContent || '').trim(),
        isFocused: document.activeElement === input,
      };
    });
    if (
      handoffInfo.hasAriaLabel ||
      !handoffInfo.labelText ||
      handoffInfo.associatedLabelText !== handoffInfo.labelText ||
      !handoffInfo.isFocused
    ) {
      failures.push(`[label-in-name] #mobile-handoff-url accessible name mismatch: ${JSON.stringify(handoffInfo)}`);
    }
    const byVisibleLabelCount = await handoffPage.getByRole('textbox', { name: handoffInfo.labelText }).count();
    if (byVisibleLabelCount !== 1) {
      failures.push(`[label-in-name] Expected getByRole('textbox', { name: "${handoffInfo.labelText}" }) to match #mobile-handoff-url, got count=${byVisibleLabelCount}`);
    }
    await runAxe(handoffPage, 'mobile-handoff-fallback', failures);

    // Verify SC 1.4.11 border contrast on #mobile-handoff-url across all 2 themes x 3 surfaces
    await handoffPage.addStyleTag({ content: '*, *::before, *::after { transition: none !important; }' });
    for (const th of THEMES) {
      await handoffPage.evaluate(({ theme, surface }) => {
        document.documentElement.classList.toggle('dark', theme === 'dark');
        document.documentElement.setAttribute('data-surface-style', surface);
      }, th);
      const handoffBorders = await measureControlBorders(handoffPage, ['#mobile-handoff-url']);
      assertBorderChecks(handoffBorders, `mobile-handoff/${th.name}`, failures);
    }
    await handoffContext.close();

    // 9b. Desktop clipboard-error contrast & fallback border audit across all 2 themes x 3 surfaces
    const clipboardContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      reducedMotion: 'reduce',
    });
    const clipboardPage = await clipboardContext.newPage();
    await clipboardPage.route('https://api.github.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stargazers_count: 128 }) }),
    );
    await clipboardPage.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: () => Promise.reject(new Error('Clipboard blocked in test')),
        },
      });
    });
    await clipboardPage.goto(url, { waitUntil: 'domcontentloaded' });
    await clipboardPage.waitForSelector('#copy-term');
    await clipboardPage.addStyleTag({ content: '*, *::before, *::after { transition: none !important; }' });
    await clipboardPage.evaluate(() => {
      document.querySelectorAll('.reveal').forEach((el) => el.classList.add('is-visible'));
    });

    for (const th of THEMES) {
      await clipboardPage.evaluate(({ theme, surface }) => {
        document.documentElement.classList.toggle('dark', theme === 'dark');
        document.documentElement.setAttribute('data-surface-style', surface);
      }, th);
      await clipboardPage.click('#copy-term');
      await clipboardPage.waitForSelector('#copy-term.is-copy-error');
      await clipboardPage.waitForSelector('.term-card .copy-fallback-input');
      const termBorders = await measureControlBorders(clipboardPage, [
        '.term-card .copy-fallback-input',
        '#copy-term.is-copy-error',
      ]);
      assertBorderChecks(termBorders, `copy-term-error/${th.name}`, failures);
      await runAxe(clipboardPage, `copy-term-error/${th.name}`, failures);
    }

    await clipboardPage.click('#open-pair-modal');
    await clipboardPage.waitForSelector('#pair-modal[open]');
    for (const th of THEMES) {
      await clipboardPage.evaluate(({ theme, surface }) => {
        document.documentElement.classList.toggle('dark', theme === 'dark');
        document.documentElement.setAttribute('data-surface-style', surface);
      }, th);
      await clipboardPage.click('#pair-copy-btn');
      await clipboardPage.waitForSelector('#pair-copy-btn.is-copy-error');
      await runAxe(clipboardPage, `pair-copy-error/${th.name}`, failures);
    }
    await clipboardPage.click('#close-pair-modal');
    await clipboardContext.close();

    // 10. Bounded animations & declarative ARIA updates (SC 1.1.1, 2.2.2, 2.5.3, 4.1.2, 4.1.3)
    const a11yContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ['clipboard-write'],
    });
    const a11yPage = await a11yContext.newPage();
    await a11yPage.route('https://api.github.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stargazers_count: 128 }) }),
    );
    await a11yPage.goto(url, { waitUntil: 'domcontentloaded' });
    await a11yPage.waitForSelector('#island-shell');

    // SC 2.5.3: #vault-view-toggle has no mismatched aria-label and exposes Grid/List matching visible text
    const toggleBefore = await a11yPage.evaluate(() => {
      const btn = document.getElementById('vault-view-toggle');
      return {
        hasAriaLabel: btn?.hasAttribute('aria-label'),
        text: (btn?.textContent || '').trim(),
      };
    });
    if (toggleBefore.hasAriaLabel || toggleBefore.text !== 'Grid') {
      failures.push(`[sc-2.5.3] #vault-view-toggle initial state invalid: ${JSON.stringify(toggleBefore)}`);
    }
    if ((await a11yPage.getByRole('button', { name: 'Grid', exact: true }).count()) !== 1) {
      failures.push('[sc-2.5.3] Expected #vault-view-toggle to be accessible by visible name "Grid"');
    }
    await a11yPage.click('#vault-view-toggle');
    const toggleAfter = await a11yPage.evaluate(() => {
      const btn = document.getElementById('vault-view-toggle');
      return {
        hasAriaLabel: btn?.hasAttribute('aria-label'),
        text: (btn?.textContent || '').trim(),
      };
    });
    if (toggleAfter.hasAriaLabel || toggleAfter.text !== 'List') {
      failures.push(`[sc-2.5.3] #vault-view-toggle clicked state invalid: ${JSON.stringify(toggleAfter)}`);
    }
    if ((await a11yPage.getByRole('button', { name: 'List', exact: true }).count()) !== 1) {
      failures.push('[sc-2.5.3] Expected #vault-view-toggle to be accessible by visible name "List"');
    }

    // SC 4.1.2: .ch-btn aria-pressed syncs with .is-active
    await a11yPage.click('.demo-tab[data-demo="chat"]');
    const chInitial = await a11yPage.evaluate(() =>
      Array.from(document.querySelectorAll('.ch-btn')).map((b) => ({
        text: (b.textContent || '').trim(),
        active: b.classList.contains('is-active'),
        pressed: b.getAttribute('aria-pressed'),
      })),
    );
    if (chInitial.length < 2 || chInitial.some((c) => c.pressed !== String(c.active)) || chInitial.filter((c) => c.active).length !== 1) {
      failures.push(`[sc-4.1.2] Initial .ch-btn aria-pressed mismatch: ${JSON.stringify(chInitial)}`);
    }
    await a11yPage.locator('.ch-btn').nth(1).click();
    const chAfter = await a11yPage.evaluate(() =>
      Array.from(document.querySelectorAll('.ch-btn')).map((b) => ({
        text: (b.textContent || '').trim(),
        active: b.classList.contains('is-active'),
        pressed: b.getAttribute('aria-pressed'),
      })),
    );
    if (chAfter[1]?.active !== true || chAfter[1]?.pressed !== 'true' || chAfter[0]?.active !== false || chAfter[0]?.pressed !== 'false') {
      failures.push(`[sc-4.1.2] Clicked .ch-btn aria-pressed mismatch: ${JSON.stringify(chAfter)}`);
    }

    // SC 4.1.2: desktop .nav-link aria-current="location"
    const navInitial = await a11yPage.evaluate(() =>
      Array.from(document.querySelectorAll('.nav-link')).map((a) => ({
        href: a.getAttribute('href'),
        active: a.classList.contains('is-active'),
        current: a.getAttribute('aria-current'),
      })),
    );
    if (navInitial[0]?.current !== 'location' || navInitial.slice(1).some((n) => n.current !== null)) {
      failures.push(`[sc-4.1.2] Initial .nav-link aria-current mismatch: ${JSON.stringify(navInitial)}`);
    }
    await a11yPage.click('.nav-link[href="#downloads"]');
    const navAfter = await a11yPage.evaluate(() =>
      Array.from(document.querySelectorAll('.nav-link')).map((a) => ({
        href: a.getAttribute('href'),
        active: a.classList.contains('is-active'),
        current: a.getAttribute('aria-current'),
      })),
    );
    const dlNav = navAfter.find((n) => n.href === '#downloads');
    const demoNav = navAfter.find((n) => n.href === '#demo');
    if (dlNav?.current !== 'location' || !dlNav?.active || demoNav?.current !== null || demoNav?.active) {
      failures.push(`[sc-4.1.2] Updated .nav-link aria-current mismatch: ${JSON.stringify(navAfter)}`);
    }

    // SC 4.1.3: persistent #toast-live-region, #bento-pin-status, and #ring-banner
    const liveMarkup = await a11yPage.evaluate(() => {
      const toast = document.getElementById('toast');
      const live = document.getElementById('toast-live-region');
      const pin = document.getElementById('bento-pin-status');
      const ring = document.getElementById('ring-banner');
      return {
        toastAriaLive: toast?.getAttribute('aria-live'),
        liveRole: live?.getAttribute('role'),
        liveAriaLive: live?.getAttribute('aria-live'),
        liveAriaAtomic: live?.getAttribute('aria-atomic'),
        liveSrOnly: Boolean(live?.classList.contains('sr-only')),
        pinRole: pin?.getAttribute('role'),
        pinAriaLive: pin?.getAttribute('aria-live'),
        ringRole: ring?.getAttribute('role'),
      };
    });
    if (
      liveMarkup.toastAriaLive !== null ||
      liveMarkup.liveRole !== 'status' ||
      liveMarkup.liveAriaLive !== 'polite' ||
      liveMarkup.liveAriaAtomic !== 'true' ||
      !liveMarkup.liveSrOnly ||
      liveMarkup.pinRole !== 'status' ||
      liveMarkup.pinAriaLive !== 'polite' ||
      liveMarkup.ringRole !== 'alert'
    ) {
      failures.push(`[sc-4.1.3] Live region markup mismatch: ${JSON.stringify(liveMarkup)}`);
    }

    await a11yPage.click('#demo-ring-btn');
    const ringState = await a11yPage.evaluate(() => ({
      hidden: document.getElementById('ring-banner')?.hidden,
      liveText: document.getElementById('toast-live-region')?.textContent || '',
      activeId: document.activeElement?.id || '',
    }));
    if (ringState.hidden !== false || !ringState.liveText.includes('Ringing') || ringState.activeId !== 'demo-ring-btn') {
      failures.push(`[sc-4.1.3] #demo-ring-btn did not announce via #ring-banner and #toast-live-region without moving focus: ${JSON.stringify(ringState)}`);
    }
    await a11yPage.click('#ring-stop-btn');

    await a11yPage.fill('#bento-pin-input', '4829');
    await a11yPage.click('#bento-pin-btn');
    const pinState = await a11yPage.evaluate(() => ({
      statusText: document.getElementById('bento-pin-status')?.textContent || '',
      liveText: document.getElementById('toast-live-region')?.textContent || '',
      activeId: document.activeElement?.id || '',
    }));
    if (!pinState.statusText.includes('Unlocked') || !pinState.liveText.includes('Room PIN verified') || pinState.activeId !== 'bento-pin-btn') {
      failures.push(`[sc-4.1.3] #bento-pin-btn did not announce PIN unlock without moving focus: ${JSON.stringify(pinState)}`);
    }

    const copyCmdBtn = a11yPage.locator('[data-copy-cmd]').first();
    await copyCmdBtn.click();
    await a11yPage
      .waitForFunction(
        () => document.getElementById('toast-live-region')?.textContent === 'Command copied',
        { timeout: 2000 },
      )
      .catch(() => {});
    const copyCmdState = await a11yPage.evaluate(() => ({
      liveText: document.getElementById('toast-live-region')?.textContent || '',
    }));
    if (copyCmdState.liveText !== 'Command copied') {
      failures.push(`[sc-4.1.3] [data-copy-cmd] did not mirror toast to #toast-live-region: ${JSON.stringify(copyCmdState)}`);
    }

    // SC 1.1.1: #bento-qr-svg and #modal-qr-svg role="img" and aria-label updates
    const bentoQr = await a11yPage.evaluate(() => {
      const svg = document.getElementById('bento-qr-svg');
      return { role: svg?.getAttribute('role'), label: svg?.getAttribute('aria-label') || '' };
    });
    if (bentoQr.role !== 'img' || bentoQr.label !== 'QR code to join AirBridge room at http://192.168.1.10:5050') {
      failures.push(`[sc-1.1.1] #bento-qr-svg missing role="img" or descriptive aria-label: ${JSON.stringify(bentoQr)}`);
    }

    await a11yPage.click('#open-pair-modal');
    await a11yPage.click('[data-pair-proto="https"]');
    await a11yPage.click('[data-pair-host="local"]');
    const modalQr = await a11yPage.evaluate(() => {
      const svg = document.getElementById('modal-qr-svg');
      return { role: svg?.getAttribute('role'), label: svg?.getAttribute('aria-label') || '' };
    });
    if (modalQr.role !== 'img' || modalQr.label !== 'QR code to join AirBridge room at https://airbridge-host.local:5443') {
      failures.push(`[sc-1.1.1] #modal-qr-svg did not update aria-label on protocol/host toggle: ${JSON.stringify(modalQr)}`);
    }
    await a11yPage.click('#close-pair-modal');

    // SC 2.2.2: All four automatic CSS animations finish in <= 5s, with proper end states
    const animChecks = await a11yPage.evaluate(() => {
      const specs = [
        { selector: '.canvas-glow', pseudo: null },
        { selector: '.live-dot.pulse', pseudo: '::after' },
        { selector: '.qr-scan-line', pseudo: null },
        { selector: '.term-cursor', pseudo: null },
      ];
      return specs.map(({ selector, pseudo }) => {
        const el = document.querySelector(selector);
        const st = el ? window.getComputedStyle(el, pseudo) : null;
        const durationSec = Number.parseFloat(st?.animationDuration || '0');
        const iterations = st?.animationIterationCount === 'infinite' ? Infinity : Number.parseFloat(st?.animationIterationCount || '0');
        return {
          selector: pseudo ? `${selector}${pseudo}` : selector,
          name: st?.animationName || '',
          durationSec,
          iterations,
          totalSec: Number((durationSec * iterations).toFixed(2)),
          fillMode: st?.animationFillMode || '',
        };
      });
    });
    for (const a of animChecks) {
      if (!Number.isFinite(a.iterations) || a.totalSec <= 0 || a.totalSec > 5) {
        failures.push(`[sc-2.2.2] Animation ${a.selector} exceeds 5s or is infinite: ${JSON.stringify(a)}`);
      }
    }
    // Wait for animations to finish (max is 5.0s) and verify final settled opacity of .term-cursor (1) and .qr-scan-line (0)
    await a11yPage.waitForTimeout(5200);
    const settledStates = await a11yPage.evaluate(() => ({
      cursorOpacity: window.getComputedStyle(document.querySelector('.term-cursor')).opacity,
      scanLineOpacity: window.getComputedStyle(document.querySelector('.qr-scan-line')).opacity,
    }));
    if (settledStates.cursorOpacity !== '1' || settledStates.scanLineOpacity !== '0') {
      failures.push(`[sc-2.2.2] Unexpected settled animation opacity: ${JSON.stringify(settledStates)}`);
    }

    await a11yContext.close();

    // 11. Full theme (light/dark) x surface (default/soft/crisp) x accent (8 palettes) contrast matrix
    const matrixContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
    const matrixPage = await matrixContext.newPage();
    await matrixPage.route('https://api.github.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stargazers_count: 128 }) }),
    );
    await matrixPage.goto(url, { waitUntil: 'domcontentloaded' });
    await matrixPage.waitForSelector('#island-shell');
    await matrixPage.addStyleTag({ content: '*, *::before, *::after { transition: none !important; }' });
    await matrixPage.evaluate(() => {
      document.querySelectorAll('.reveal').forEach((el) => el.classList.add('is-visible'));
    });

    for (const th of THEMES) {
      await matrixPage.evaluate(({ theme, surface }) => {
        document.documentElement.classList.toggle('dark', theme === 'dark');
        document.documentElement.setAttribute('data-surface-style', surface);
        document.documentElement.setAttribute('data-accent', 'blue');
      }, th);

      // Transfer tab input: #vault-search
      await matrixPage.click('.demo-tab[data-demo="transfer"]');
      assertBorderChecks(await measureControlBorders(matrixPage, ['#vault-search']), `${th.name}/transfer`, failures);

      // Clipboard tab inputs: #demo-clip-input, #clip-search
      await matrixPage.click('.demo-tab[data-demo="clipboard"]');
      assertBorderChecks(
        await measureControlBorders(matrixPage, ['#demo-clip-input', '#clip-search']),
        `${th.name}/clipboard`,
        failures,
      );

      // Chat tab input: #demo-chat-input
      await matrixPage.click('.demo-tab[data-demo="chat"]');
      assertBorderChecks(await measureControlBorders(matrixPage, ['#demo-chat-input']), `${th.name}/chat`, failures);

      // Tools tab inputs (#room-name-input, 4x .demo-pin-box) and .d-switch tracks (OFF and ON)
      await matrixPage.click('.demo-tab[data-demo="tools"]');
      assertBorderChecks(
        await measureControlBorders(matrixPage, ['#room-name-input', '.demo-pin-box']),
        `${th.name}/tools`,
        failures,
      );

      const switches = await measureSwitches(matrixPage);
      const hasOn = switches.some((s) => s.isOn);
      const hasOff = switches.some((s) => !s.isOn);
      if (!hasOn || !hasOff) {
        failures.push(`[sc-1.4.11][${th.name}/tools] Expected both ON and OFF .d-switch controls, got ${JSON.stringify(switches)}`);
      }
      for (const sw of switches) {
        const state = sw.isOn ? 'ON' : 'OFF';
        if (sw.trackVsCard < MIN_NON_TEXT_CONTRAST) {
          failures.push(
            `[sc-1.4.11][${th.name}/tools] .d-switch "${sw.label}" (${state}) track ${sw.trackHex} vs card ${sw.cardHex} is ${sw.trackVsCard}:1 (< ${MIN_NON_TEXT_CONTRAST.toFixed(1)}:1)`,
          );
        }
        if (sw.trackVsThumb < MIN_NON_TEXT_CONTRAST) {
          failures.push(
            `[sc-1.4.11][${th.name}/tools] .d-switch "${sw.label}" (${state}) track ${sw.trackHex} vs thumb ${sw.thumbHex} is ${sw.trackVsThumb}:1 (< ${MIN_NON_TEXT_CONTRAST.toFixed(1)}:1)`,
          );
        }
      }

      // Playground, Quickstart & FAQ inputs: #bento-pin-input, #chat-input, .term-custom-inputs label
      assertBorderChecks(
        await measureControlBorders(matrixPage, ['#bento-pin-input', '#chat-input', '.term-custom-inputs label']),
        `${th.name}/page`,
        failures,
      );

      // Return to Transfer tab so .demo-ext, .mini-file-badge, and .v-rec are all visible for the 8-accent badge sweep
      await matrixPage.click('.demo-tab[data-demo="transfer"]');
      for (const accent of ACCENTS) {
        const comboLabel = `${th.name}/${accent}`;
        await matrixPage.evaluate((acc) => {
          document.documentElement.setAttribute('data-accent', acc);
        }, accent);

        const badges = await measureBadges(matrixPage, [
          '.demo-ext:not(.is-folder):not(.is-locked)',
          '.mini-file-badge',
          '.v-rec',
        ]);
        for (const b of badges) {
          if (b.missing) {
            failures.push(`[sc-1.4.3][${comboLabel}] Missing visible badge matching "${b.selector}"`);
            continue;
          }
          if (b.ratio < MIN_TEXT_CONTRAST) {
            failures.push(
              `[sc-1.4.3][${comboLabel}] ${b.selector} ("${b.text}") text ${b.fgHex} on ${b.bgHex} is ${b.ratio}:1 (< ${MIN_TEXT_CONTRAST.toFixed(1)}:1)`,
            );
          }
        }
        await runAxeColorContrast(matrixPage, comboLabel, failures);
      }
    }
    await matrixContext.close();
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
