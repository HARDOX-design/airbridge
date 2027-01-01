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

async function setupOfflineRoutes(page) {
  await page.route('https://api.github.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stargazers_count: 128 }) }),
  );
}

async function verifyMultiFileAndRapidSamples(browser, url) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await setupOfflineRoutes(page);
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#demo-dropzone');

    // 1. Multi-file selection via #real-file-input
    await page.setInputFiles('#real-file-input', [
      { name: 'alpha.txt', mimeType: 'text/plain', buffer: Buffer.from('Alpha content') },
      { name: 'beta.json', mimeType: 'application/json', buffer: Buffer.from('{"ok":true}') },
      { name: 'gamma.md', mimeType: 'text/markdown', buffer: Buffer.from('# Gamma') },
    ]);

    await page.waitForSelector('#demo-xfer-slot:not([hidden])');
    const queueStatus = await page.locator('#demo-xfer-sub').textContent();
    assert.match(queueStatus || '', /queued/i, `Expected queued count while 3 files upload, got "${queueStatus}"`);

    await page.waitForFunction(
      () => {
        const names = Array.from(document.querySelectorAll('#demo-vault .demo-vmeta strong')).map((el) =>
          (el.textContent || '').trim(),
        );
        return names.includes('alpha.txt') && names.includes('beta.json') && names.includes('gamma.md');
      },
      { timeout: 6000 },
    );

    // 2. Multi-file drag-and-drop onto #demo-dropzone
    await page.evaluate(() => {
      const dz = document.getElementById('demo-dropzone');
      const dt = new DataTransfer();
      dt.items.add(new File(['drop 1'], 'drop-one.txt', { type: 'text/plain' }));
      dt.items.add(new File(['drop 2'], 'drop-two.txt', { type: 'text/plain' }));
      dz.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    });

    await page.waitForFunction(
      () => {
        const names = Array.from(document.querySelectorAll('#demo-vault .demo-vmeta strong')).map((el) =>
          (el.textContent || '').trim(),
        );
        return names.includes('drop-one.txt') && names.includes('drop-two.txt');
      },
      { timeout: 6000 },
    );

    // 3. Rapid back-to-back sample clicks must enqueue and complete both items
    await page.click('[data-sample="Design-Assets"]');
    await page.click('[data-sample="Studio-Cut.mp4"]');

    await page.waitForFunction(
      () => {
        const names = Array.from(document.querySelectorAll('#demo-vault .demo-vmeta strong')).map((el) =>
          (el.textContent || '').trim(),
        );
        return names.includes('Design-Assets') && names.includes('Studio-Cut.mp4');
      },
      { timeout: 6000 },
    );

    console.log('  [PASS] Multi-file input, drag-and-drop, and rapid sample queue');
  } finally {
    await context.close();
  }
}

async function verifyPlaygroundSyncAndReset(browser, url) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await setupOfflineRoutes(page);
    await page.addInitScript(() => {
      window.__copiedTexts = [];
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text) => {
            window.__copiedTexts.push(text);
          },
        },
      });
    });

    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#bento-qr-copy');

    // 1. Editing IP and port syncs demo bar, QR aria-label, and Playground QR Copy URL
    await page.fill('#qs-ip', '10.0.0.42');
    await page.fill('#qs-port', '8080');

    assert.equal(await page.locator('#demo-bar-url').textContent(), 'http://10.0.0.42:8080');
    assert.match(
      (await page.locator('#bento-qr-svg').getAttribute('aria-label')) || '',
      /http:\/\/10\.0\.0\.42:8080/,
    );

    await page.click('#bento-qr-copy');
    await page.waitForTimeout(40);
    const copiedAfterIp = await page.evaluate(() => window.__copiedTexts.at(-1));
    assert.equal(copiedAfterIp, 'http://10.0.0.42:8080', 'Playground QR Copy must copy live IP:port URL');

    // 2. Switching Pair Modal protocol to HTTPS and host to .local syncs across page
    await page.click('#open-pair-modal');
    await page.click('[data-pair-proto="https"]');
    await page.click('[data-pair-host="local"]');
    assert.equal(await page.locator('#pair-url-display').textContent(), 'https://airbridge-host.local:5443');
    assert.equal(await page.locator('#demo-bar-url').textContent(), 'https://airbridge-host.local:5443');
    await page.click('#close-pair-modal');

    await page.click('#bento-qr-copy');
    await page.waitForTimeout(40);
    const copiedHttpsLocal = await page.evaluate(() => window.__copiedTexts.at(-1));
    assert.equal(copiedHttpsLocal, 'https://airbridge-host.local:5443');

    // 3. Changing Room PIN in Tools syncs Playground PIN form and Enter submission works
    await page.click('.demo-tab[data-demo="tools"]');
    const digits = ['7', '3', '9', '1'];
    const pinBoxes = page.locator('.demo-pin-box');
    for (let i = 0; i < digits.length; i += 1) {
      await pinBoxes.nth(i).fill(digits[i]);
    }
    assert.equal(await page.locator('#bento-pin-input').getAttribute('placeholder'), '7391');

    // Wrong PIN via Enter key
    await page.fill('#bento-pin-input', '1111');
    await page.locator('#bento-pin-input').press('Enter');
    assert.match((await page.locator('#bento-pin-status').textContent()) || '', /Wrong PIN \(try 7391\)/);

    // Correct PIN via Enter key
    await page.fill('#bento-pin-input', '7391');
    await page.locator('#bento-pin-input').press('Enter');
    assert.match((await page.locator('#bento-pin-status').textContent()) || '', /Unlocked · Matches 7391/);

    // 4. Turning Room PIN toggle OFF immediately syncs Playground PIN widget
    await page.click('[data-demo-toggle="pin"]');
    assert.match((await page.locator('#bento-pin-status').textContent()) || '', /Room PIN disabled/i);
    assert.equal(await page.locator('#bento-pin-input').isDisabled(), true);
    assert.equal(await page.locator('#bento-pin-btn').isDisabled(), true);

    // Turn Room PIN back ON
    await page.click('[data-demo-toggle="pin"]');
    assert.match((await page.locator('#bento-pin-status').textContent()) || '', /Locked · Enter PIN/);
    assert.equal(await page.locator('#bento-pin-input').isDisabled(), false);

    // 5. Quick-reply chat appends to Playground feed and syncs to Room Broadcast
    await page.click('[data-quick-say="Sending now over Wi-Fi"]');
    const bentoMsgCountBeforeReset = await page.locator('#bento-chat-feed .mini-msg').count();
    assert.equal(bentoMsgCountBeforeReset, 2);

    // 6. Reset Demo clears workspace AND playground widgets cleanly
    await page.click('#island-expand');
    await page.click('#reset-demo-btn');

    assert.equal(await page.locator('#demo-bar-url').textContent(), 'http://192.168.1.10:5050');
    assert.equal(await page.locator('#pair-url-display').textContent(), 'http://192.168.1.10:5050');
    assert.match((await page.locator('#bento-pin-status').textContent()) || '', /Locked · Enter PIN/);
    assert.equal(await page.locator('#bento-pin-input').inputValue(), '');
    assert.equal(await page.locator('#bento-pin-input').getAttribute('placeholder'), '4829');
    assert.equal(await page.locator('#bento-chat-feed .mini-msg').count(), 1);
    assert.match(
      (await page.locator('#bento-chat-feed .mini-msg').first().textContent()) || '',
      /Waiting on the export/,
    );

    await page.click('#bento-qr-copy');
    await page.waitForTimeout(40);
    const copiedAfterReset = await page.evaluate(() => window.__copiedTexts.at(-1));
    assert.equal(copiedAfterReset, 'http://192.168.1.10:5050');

    console.log('  [PASS] Playground URL/PIN sync, Enter submit, PIN toggle sync, and Demo Reset');
  } finally {
    await context.close();
  }
}

async function verifyFaqRoutingAndFallback(browser, url) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await setupOfflineRoutes(page);
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#chat-form');

    const topicCases = [
      { query: 'How do I fix macOS Gatekeeper quarantine?', expect: /quarantine|xattr|Open Anyway/i },
      { query: 'How to run AirBridge in Docker?', expect: /--network host|ghcr\.io/i },
      { query: 'Can I script uploads from the CLI?', expect: /airbridge send|airbridge peers/i },
      { query: 'Does it work on Windows, Linux, and iPhone?', expect: /Windows|Linux|Safari/i },
      { query: 'What is the max file size in GB?', expect: /1000GB|no fixed 10GB/i },
      { query: 'Is it safe on office Wi-Fi with E2EE?', expect: /AES-256-GCM|4-digit PIN/i },
      { query: 'Can I paste screenshots into clipboard?', expect: /screenshots|wl-clipboard/i },
      { query: 'How does it compare to LocalSend?', expect: /LocalSend/i },
    ];

    for (const tc of topicCases) {
      const beforeCount = await page.locator('#chat-messages .bubble.in:not(:has(.typing-dots))').count();
      await page.fill('#chat-input', tc.query);
      await page.locator('#chat-form button[type="submit"]').click();
      await page.waitForFunction(
        (prev) =>
          document.querySelectorAll('#chat-messages .bubble.in:not(:has(.typing-dots))').length > prev,
        beforeCount,
        { timeout: 2000 },
      );
      const replyText =
        (await page.locator('#chat-messages .bubble.in:not(:has(.typing-dots))').last().textContent()) || '';
      assert.match(replyText, tc.expect, `Expected query "${tc.query}" to match ${tc.expect}, got "${replyText}"`);
    }

    // Unmatched query must NOT return LocalSend comparison; must render honest fallback + clickable topic chips
    const beforeFallback = await page.locator('#chat-messages .bubble.in:not(:has(.typing-dots))').count();
    await page.fill('#chat-input', 'Does AirBridge brew espresso on Mars?');
    await page.locator('#chat-form button[type="submit"]').click();
    await page.waitForFunction(
      (prev) =>
        document.querySelectorAll('#chat-messages .bubble.in:not(:has(.typing-dots))').length > prev,
      beforeFallback,
      { timeout: 2000 },
    );

    const fallbackBubble = page.locator('#chat-messages .bubble.in:not(:has(.typing-dots))').last();
    const fallbackText = (await fallbackBubble.textContent()) || '';
    assert.ok(
      !/No phone app install like LocalSend/i.test(fallbackText),
      `Unmatched FAQ query must not fall back to FAQS.compare, got "${fallbackText}"`,
    );
    assert.match(fallbackText, /pick a topic/i, `Expected honest fallback prompt, got "${fallbackText}"`);

    const suggestChip = fallbackBubble.locator('[data-faq-suggest="docker"]');
    assert.equal(await suggestChip.isVisible(), true, 'Expected clickable suggested topic pills on unmatched query');
    const beforeChipClick = await page.locator('#chat-messages .bubble.in:not(:has(.typing-dots))').count();
    await suggestChip.click();
    await page.waitForFunction(
      (prev) =>
        document.querySelectorAll('#chat-messages .bubble.in:not(:has(.typing-dots))').length > prev,
      beforeChipClick,
      { timeout: 2000 },
    );
    const chipReply =
      (await page.locator('#chat-messages .bubble.in:not(:has(.typing-dots))').last().textContent()) || '';
    assert.match(chipReply, /--network host/i, 'Clicking suggested Docker pill must answer Docker topic');

    console.log('  [PASS] Declarative FAQ topic routing and unmatched fallback suggestions');
  } finally {
    await context.close();
  }
}

async function verifyDeniedClipboardAcrossAllSixButtons(browser, url) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await setupOfflineRoutes(page);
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
    await page.waitForSelector('#demo-dropzone');

    async function assertHonestFailure(buttonLocator, fallbackHostSelector, expectedText, label) {
      await buttonLocator.scrollIntoViewIfNeeded();
      await buttonLocator.click();
      await page.waitForTimeout(50);

      const btnState = await buttonLocator.evaluate((el) => ({
        text: (el.textContent || '').trim(),
        copyState: el.dataset.copyState || '',
        hasCopiedClass: el.classList.contains('is-copied'),
        hasErrorClass: el.classList.contains('is-copy-error'),
      }));
      const toastMsg = (await page.locator('#toast-text').textContent()) || '';

      assert.equal(btnState.copyState, 'error', `${label}: expected data-copy-state="error"`);
      assert.equal(btnState.hasCopiedClass, false, `${label}: must not add .is-copied when clipboard fails`);
      assert.equal(btnState.hasErrorClass, true, `${label}: expected .is-copy-error class`);
      assert.ok(!/^Copied\b/i.test(btnState.text), `${label}: button must not display false "Copied" label`);
      assert.ok(!/^Copied\b/i.test(toastMsg), `${label}: toast must not display false "Copied" message, got "${toastMsg}"`);
      assert.match(toastMsg, /Clipboard blocked/i, `${label}: expected honest clipboard error toast`);

      const fallbackInput = page.locator(`${fallbackHostSelector} > [data-copy-fallback]:not([hidden]) .copy-fallback-input`);
      assert.equal(await fallbackInput.isVisible(), true, `${label}: expected visible inline manual copy fallback`);
      assert.equal(await fallbackInput.inputValue(), expectedText, `${label}: fallback input value mismatch`);
    }

    // 1. Clipboard tab snippet Copy button
    await page.click('.demo-tab[data-demo="clipboard"]');
    await assertHonestFailure(
      page.locator('#demo-clip-list .demo-clip-item .demo-vact', { hasText: 'Copy' }).first(),
      '#demo-clip-list',
      'http://192.168.1.10:5050',
      'Clipboard snippet Copy',
    );

    // 2. Pair modal #pair-copy-btn
    await page.click('#open-pair-modal');
    await assertHonestFailure(
      page.locator('#pair-copy-btn'),
      '#pair-modal .modal-box',
      'http://192.168.1.10:5050',
      'Pair modal Copy join link',
    );
    const pairStatus = (await page.locator('#pair-copy-status').textContent()) || '';
    assert.match(pairStatus, /Clipboard blocked/i, 'Pair modal status must announce honest clipboard error');
    await page.click('#close-pair-modal');

    // 3. Playground QR #bento-qr-copy
    await assertHonestFailure(
      page.locator('#bento-qr-copy'),
      '.mini-qr-box',
      'http://192.168.1.10:5050',
      'Playground QR Copy URL',
    );

    // 4. Quickstart terminal #copy-term
    const expectedTermCode = (await page.locator('#term-code').textContent()) || '';
    await assertHonestFailure(
      page.locator('#copy-term'),
      '.term-card',
      expectedTermCode,
      'Quickstart terminal Copy',
    );

    // 5. SHA-256 hash [data-copy-hash]
    await page.click('#toggle-checksums');
    const firstHashBtn = page.locator('#checksum-drawer [data-copy-hash]').first();
    const expectedHash = (await firstHashBtn.getAttribute('data-copy-hash')) || '';
    await assertHonestFailure(
      firstHashBtn,
      '#checksum-drawer',
      expectedHash,
      'SHA-256 hash Copy',
    );

    // 6. Gatekeeper command [data-copy-cmd]
    await page.click('#dl-filters [data-dlfilter="macos"]');
    const firstCmdBtn = page.locator('#macos-first-run [data-copy-cmd]').first();
    const expectedCmd = (await firstCmdBtn.getAttribute('data-copy-cmd')) || '';
    await assertHonestFailure(
      firstCmdBtn,
      '#macos-first-run .gk-steps li:first-child',
      expectedCmd,
      'Gatekeeper command Copy',
    );

    console.log('  [PASS] Honest error feedback and inline manual copy fallback across all 6 copy actions');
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
    console.log('Running docs/ landing demo reactive store & reliability suite:');
    await verifyMultiFileAndRapidSamples(browser, url);
    await verifyPlaygroundSyncAndReset(browser, url);
    await verifyFaqRoutingAndFallback(browser, url);
    await verifyDeniedClipboardAcrossAllSixButtons(browser, url);
    console.log('All docs/ landing demo reactive store checks passed.');
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
