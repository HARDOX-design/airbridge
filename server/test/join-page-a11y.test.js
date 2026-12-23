const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const tmpDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-join-page-a11y-'),
);
process.env.AIRBRIDGE_DATA_DIR = path.join(tmpDir, 'data');
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(tmpDir, 'uploads');
process.env.AIRBRIDGE_PUBLIC_DIR = path.join(tmpDir, 'public-absent');
process.env.DISABLE_HTTPS = '1';
process.env.AUTO_OPEN = 'false';

const { server } = require('../index');

function hexToRgb(hex) {
  const clean = hex.replace('#', '');
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((ch) => ch + ch)
          .join('')
      : clean;
  const num = Number.parseInt(full, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function relativeLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fgHex, bgHex) {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractCssTokens(cssBlock) {
  const tokens = {};
  const tokenRegex = /--([a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{3,6})\s*;/g;
  let match = tokenRegex.exec(cssBlock);
  while (match) {
    tokens[match[1]] = match[2].toLowerCase();
    match = tokenRegex.exec(cssBlock);
  }
  return tokens;
}

function createMockJoinDom() {
  function makeElement(initial = {}) {
    const listeners = {};
    const attrs = {};
    return {
      value: '',
      disabled: false,
      textContent: '',
      focused: false,
      ...initial,
      addEventListener(type, fn) {
        if (!listeners[type]) listeners[type] = [];
        listeners[type].push(fn);
      },
      dispatch(type, event = {}) {
        const handlers = listeners[type] || [];
        for (const fn of handlers) {
          fn(event);
        }
      },
      focus() {
        this.focused = true;
      },
      setAttribute(name, value) {
        attrs[name] = String(value);
      },
      removeAttribute(name) {
        delete attrs[name];
      },
      getAttribute(name) {
        return attrs[name] ?? null;
      },
    };
  }

  const form = makeElement();
  const submitBtn = makeElement({ disabled: true });
  const statusEl = makeElement();
  const inputs = Array.from({ length: 6 }, () => makeElement());

  const elementsById = {
    'join-form': form,
    'join-submit': submitBtn,
    'join-status': statusEl,
  };

  const document = {
    getElementById(id) {
      return elementsById[id] || null;
    },
    querySelectorAll(selector) {
      if (selector === '.digit-input') return inputs;
      return [];
    },
  };

  return { document, form, submitBtn, statusEl, inputs };
}

describe('/join and /join.js WCAG 2.2 accessibility compliance', () => {
  it('meets reflow, contrast, focus indicator, target size, and explicit-submit requirements', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const joinHtmlRes = await fetch(`${baseUrl}/join`);
      assert.equal(joinHtmlRes.status, 200);
      assert.match(
        joinHtmlRes.headers.get('cache-control') || '',
        /no-store/,
        'GET /join must keep no-store Cache-Control header',
      );
      const html = await joinHtmlRes.text();

      const joinJsRes = await fetch(`${baseUrl}/join.js`);
      assert.equal(joinJsRes.status, 200);
      assert.match(
        joinJsRes.headers.get('cache-control') || '',
        /no-cache/,
        'GET /join.js must keep no-cache Cache-Control header',
      );
      const script = await joinJsRes.text();

      const styleMatch = html.match(/<style>([\s\S]*?)<\/style>/);
      assert.ok(styleMatch, 'Expected inline <style> block in /join HTML');
      const css = styleMatch[1];

      // Split default (dark) :root tokens and light-mode @media :root tokens
      const lightMediaMatch = css.match(
        /@media\s*\(prefers-color-scheme:\s*light\)\s*\{\s*:root\s*\{([\s\S]*?)\}\s*\}/,
      );
      assert.ok(lightMediaMatch, 'Expected light-mode media query tokens');
      const lightTokens = extractCssTokens(lightMediaMatch[1]);

      const darkRootMatch = css.match(/:root\s*\{([\s\S]*?)\}/);
      assert.ok(darkRootMatch, 'Expected default dark :root tokens');
      const darkTokens = extractCssTokens(darkRootMatch[1]);

      // 1. WCAG 2.2 SC 1.4.10 Reflow: responsive flex sizing + narrow viewport media query
      const digitInputRule = css.match(/\.digit-input\s*\{([\s\S]*?)\}/);
      assert.ok(digitInputRule, 'Expected .digit-input CSS rule');
      assert.doesNotMatch(
        digitInputRule[1],
        /\bwidth\s*:\s*44px\b/,
        '.digit-input must not hardcode a fixed 44px width',
      );
      assert.match(
        digitInputRule[1],
        /flex\s*:\s*1\s+1\s+0/,
        '.digit-input should use responsive flex sizing',
      );
      assert.match(
        digitInputRule[1],
        /min-width\s*:\s*0/,
        '.digit-input should allow shrinking below intrinsic width',
      );
      assert.match(
        css,
        /@media\s*\(max-width:\s*3\d\dpx\)/,
        'Expected narrow-viewport media query for 320 CSS px reflow',
      );

      // 2. WCAG 2.2 SC 1.4.11 Non-text Contrast: input borders >= 3:1 in dark & light modes
      assert.ok(
        darkTokens['input-border'],
        'Expected dark --input-border token',
      );
      assert.ok(
        lightTokens['input-border'],
        'Expected light --input-border token',
      );
      assert.match(
        digitInputRule[1],
        /border\s*:\s*1\.5px\s+solid\s+var\(--input-border\)/,
        '.digit-input should use --input-border for its border color',
      );

      const darkBorderOnCard = contrastRatio(
        darkTokens['input-border'],
        darkTokens.card,
      );
      const darkBorderOnSurface = contrastRatio(
        darkTokens['input-border'],
        darkTokens['surface-alt'],
      );
      assert.ok(
        darkBorderOnCard >= 3.0,
        `Dark --input-border vs --card must be >= 3:1 (got ${darkBorderOnCard.toFixed(2)}:1)`,
      );
      assert.ok(
        darkBorderOnSurface >= 3.0,
        `Dark --input-border vs --surface-alt must be >= 3:1 (got ${darkBorderOnSurface.toFixed(2)}:1)`,
      );

      const lightBorderOnCard = contrastRatio(
        lightTokens['input-border'],
        lightTokens.card,
      );
      const lightBorderOnSurface = contrastRatio(
        lightTokens['input-border'],
        lightTokens['surface-alt'],
      );
      assert.ok(
        lightBorderOnCard >= 3.0,
        `Light --input-border vs --card must be >= 3:1 (got ${lightBorderOnCard.toFixed(2)}:1)`,
      );
      assert.ok(
        lightBorderOnSurface >= 3.0,
        `Light --input-border vs --surface-alt must be >= 3:1 (got ${lightBorderOnSurface.toFixed(2)}:1)`,
      );

      // 3. WCAG 2.2 SC 1.4.11 Focus Indicator: no outline: none, explicit :focus-visible outline
      assert.doesNotMatch(
        digitInputRule[1],
        /outline\s*:\s*none/,
        '.digit-input must not suppress outline with outline: none',
      );
      const focusVisibleMatch = css.match(
        /\.digit-input:focus-visible\s*,\s*\.submit-btn:focus-visible\s*,\s*\.back-link:focus-visible\s*\{([\s\S]*?)\}/,
      );
      assert.ok(
        focusVisibleMatch,
        'Expected :focus-visible rule for inputs, submit button, and .back-link',
      );
      assert.match(
        focusVisibleMatch[1],
        /outline\s*:\s*2px\s+solid\s+var\(--focus-ring\)/,
        ':focus-visible must set a 2px solid outline',
      );
      assert.match(
        focusVisibleMatch[1],
        /outline-offset\s*:\s*2px/,
        ':focus-visible must set outline-offset: 2px',
      );
      assert.ok(
        contrastRatio(darkTokens['focus-ring'], darkTokens.card) >= 3.0,
        'Dark --focus-ring must achieve >= 3:1 contrast against --card',
      );
      assert.ok(
        contrastRatio(lightTokens['focus-ring'], lightTokens.card) >= 3.0,
        'Light --focus-ring must achieve >= 3:1 contrast against --card',
      );

      // 4. WCAG 2.2 SC 1.4.3 Contrast (Minimum): light-mode --success >= 4.5:1 on --card
      assert.equal(
        lightTokens.success,
        '#047857',
        'Light-mode --success should match frontend/src/index.css (#047857)',
      );
      const lightSuccessContrast = contrastRatio(
        lightTokens.success,
        lightTokens.card,
      );
      assert.ok(
        lightSuccessContrast >= 4.5,
        `Light-mode --success vs --card must be >= 4.5:1 (got ${lightSuccessContrast.toFixed(2)}:1)`,
      );

      // 5. WCAG 2.2 SC 2.5.8 Target Size (Minimum): .back-link >= 24x24 CSS px
      const backLinkRule = css.match(/\.back-link\s*\{([\s\S]*?)\}/);
      assert.ok(backLinkRule, 'Expected .back-link CSS rule');
      assert.match(
        backLinkRule[1],
        /display\s*:\s*inline-flex/,
        '.back-link must use display: inline-flex',
      );
      const minHeightMatch = backLinkRule[1].match(/min-height\s*:\s*(\d+)px/);
      assert.ok(
        minHeightMatch && Number(minHeightMatch[1]) >= 24,
        '.back-link must set min-height >= 24px',
      );

      // 6. WCAG 2.2 SC 3.2.2 On Input: typing or pasting 6 digits enables button without auto-submitting
      const dom = createMockJoinDom();
      const fetchCalls = [];
      const redirects = [];
      const storage = new Map();
      const mockStorage = {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
      };

      const sandbox = {
        document: dom.document,
        window: {
          location: {
            replace(url) {
              redirects.push(url);
            },
          },
        },
        navigator: { userAgent: 'Linux' },
        localStorage: mockStorage,
        sessionStorage: mockStorage,
        setInterval,
        clearInterval,
        fetch(url, options) {
          fetchCalls.push({ url, options });
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                success: true,
                approved: true,
                token: 'tok_test',
              }),
          });
        },
      };

      vm.runInNewContext(script, sandbox);

      // Typing 6 digits one by one enables Join Room without triggering redeem-code
      '123456'.split('').forEach((digit, idx) => {
        dom.inputs[idx].value = digit;
        dom.inputs[idx].dispatch('input', { target: dom.inputs[idx] });
      });
      assert.equal(
        dom.submitBtn.disabled,
        false,
        'Join Room button should be enabled once 6 digits are entered',
      );
      assert.equal(
        fetchCalls.length,
        0,
        'Typing 6 digits must not auto-submit POST /api/office/redeem-code',
      );
      assert.equal(
        redirects.length,
        0,
        'Typing 6 digits must not redirect before explicit submission',
      );

      // Reset and paste 6 digits: should also enable Join Room without auto-submitting
      dom.inputs.forEach((input) => {
        input.value = '';
      });
      dom.inputs[0].dispatch('paste', {
        clipboardData: { getData: () => '654321' },
        preventDefault() {},
      });
      assert.equal(dom.submitBtn.disabled, false);
      assert.equal(
        fetchCalls.length,
        0,
        'Pasting 6 digits must not auto-submit POST /api/office/redeem-code',
      );
      assert.equal(redirects.length, 0);

      // Explicit form submission triggers POST /api/office/redeem-code
      let prevented = false;
      dom.form.dispatch('submit', {
        preventDefault() {
          prevented = true;
        },
      });
      assert.equal(prevented, true);
      assert.equal(fetchCalls.length, 1);
      assert.equal(fetchCalls[0].url, '/api/office/redeem-code');
      assert.equal(fetchCalls[0].options.method, 'POST');
      assert.equal(JSON.parse(fetchCalls[0].options.body).code, '654321');
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
