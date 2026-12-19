import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../../server/public');
const ASSETS_DIR = path.join(PUBLIC_DIR, 'assets');
const INDEX_HTML_PATH = path.join(PUBLIC_DIR, 'index.html');

// 350 kB entry bundle budget (decimal kilobytes, matching Vite build output)
const ENTRY_BUDGET_BYTES = 350_000;

describe('frontend production bundle budget', () => {
  it('keeps assets/index-*.js below the 350 kB target', () => {
    assert.ok(
      fs.existsSync(INDEX_HTML_PATH),
      `Missing ${INDEX_HTML_PATH}. Run "npm run build" in frontend/ before running bundle budget tests.`
    );

    const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
    const entryMatch = html.match(/<script\s+type="module"[^>]+src="\/assets\/(index-[^"]+\.js)"/);
    assert.ok(entryMatch, 'Expected built index.html to reference /assets/index-*.js');

    const entryFile = path.join(ASSETS_DIR, entryMatch[1]);
    assert.ok(fs.existsSync(entryFile), `Entry chunk not found on disk: ${entryFile}`);

    const sizeBytes = fs.statSync(entryFile).size;
    assert.ok(
      sizeBytes <= ENTRY_BUDGET_BYTES,
      `Entry bundle ${entryMatch[1]} is ${(sizeBytes / 1000).toFixed(2)} kB, exceeding the ${ENTRY_BUDGET_BYTES / 1000} kB budget.`
    );
  });

  it('splits vendor-react out of the entry chunk and excludes vendor-motion and vendor-qr from root modulepreload', () => {
    assert.ok(
      fs.existsSync(INDEX_HTML_PATH),
      `Missing ${INDEX_HTML_PATH}. Run "npm run build" in frontend/ before running bundle budget tests.`
    );

    const assets = fs.readdirSync(ASSETS_DIR);
    const vendorReactChunks = assets.filter((file) => /^vendor-react-.*\.js$/.test(file));
    assert.equal(
      vendorReactChunks.length,
      1,
      `Expected exactly one vendor-react-*.js chunk in ${ASSETS_DIR}, found: ${vendorReactChunks.join(', ') || 'none'}`
    );

    const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
    const preloadMatches = [...html.matchAll(/<link\s+rel="modulepreload"[^>]+href="([^"]+)"/g)].map(
      (match) => match[1]
    );

    assert.ok(
      preloadMatches.some((href) => /\/assets\/vendor-react-.*\.js$/.test(href)),
      `Expected vendor-react in root modulepreload links, found: ${preloadMatches.join(', ')}`
    );
    assert.ok(
      !preloadMatches.some((href) => /\/assets\/vendor-motion-.*\.js$/.test(href)),
      `vendor-motion should not be in root index.html modulepreload links: ${preloadMatches.join(', ')}`
    );
    assert.ok(
      !preloadMatches.some((href) => /\/assets\/vendor-qr-.*\.js$/.test(href)),
      `vendor-qr should not be in root index.html modulepreload links: ${preloadMatches.join(', ')}`
    );
  });
});
