import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, '../src');
const PUBLIC_DIR = path.resolve(__dirname, '../../server/public');
const ASSETS_DIR = path.join(PUBLIC_DIR, 'assets');
const INDEX_HTML_PATH = path.join(PUBLIC_DIR, 'index.html');

// 350 kB entry bundle budget (decimal kilobytes, matching Vite build output)
const ENTRY_BUDGET_BYTES = 350_000;
// Initial dashboard static JS gzipped budget (adjusted for PRs #360, #413-#416, #420,
// and the verified batch #425-#500: chat attachments, clipboard QR/pinning,
// share link caps/snippets, and pairing recovery)
const INITIAL_DASHBOARD_GZIP_BUDGET_BYTES = 260_000;

function listSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listSourceFiles(fullPath));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

function collectStaticImportGraph(rootChunks: string[]): string[] {
  const visited = new Set<string>();
  const queue = [...rootChunks];

  while (queue.length > 0) {
    const chunk = queue.shift();
    if (!chunk || visited.has(chunk)) continue;
    visited.add(chunk);

    const chunkPath = path.join(ASSETS_DIR, chunk);
    if (!fs.existsSync(chunkPath)) continue;

    const code = fs.readFileSync(chunkPath, 'utf8');
    for (const match of code.matchAll(/(?:from|import)\s*["']\.\/([^"']+\.js)["']/g)) {
      queue.push(match[1]);
    }
  }

  return [...visited].sort();
}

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

  it('forbids eager motion imports from framer-motion across frontend/src', () => {
    const eagerMotionPattern = /import\s*\{[^}]*\bmotion\b[^}]*\}\s*from\s*['"]framer-motion['"]/;
    const offenders: string[] = [];

    for (const filePath of listSourceFiles(SRC_DIR)) {
      const source = fs.readFileSync(filePath, 'utf8');
      if (eagerMotionPattern.test(source)) {
        offenders.push(path.relative(SRC_DIR, filePath));
      }
    }

    assert.deepEqual(
      offenders,
      [],
      `Found eager "motion" import from framer-motion (use LazyMotion + "m" instead): ${offenders.join(', ')}`
    );
  });

  it('defers domAnimation into an async chunk and strips drag/layout projection from initial dashboard JS', () => {
    assert.ok(
      fs.existsSync(INDEX_HTML_PATH),
      `Missing ${INDEX_HTML_PATH}. Run "npm run build" in frontend/ before running bundle budget tests.`
    );

    const assets = fs.readdirSync(ASSETS_DIR);
    const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
    const entryMatch = html.match(/<script\s+type="module"[^>]+src="\/assets\/(index-[^"]+\.js)"/);
    assert.ok(entryMatch, 'Expected built index.html to reference /assets/index-*.js');

    const dashboardChunk = assets.find((file) => /^RoomDashboardApp-.*\.js$/.test(file));
    assert.ok(dashboardChunk, 'Expected RoomDashboardApp-*.js chunk in build output');

    const motionFeaturesChunk = assets.find((file) => /^motionFeatures-.*\.js$/.test(file));
    assert.ok(motionFeaturesChunk, 'Expected deferred motionFeatures-*.js chunk for async domAnimation');

    const vendorMotionChunks = assets.filter((file) => /^vendor-motion-.*\.js$/.test(file));
    assert.deepEqual(
      vendorMotionChunks,
      [],
      `Unexpected eager vendor-motion chunk(s) found: ${vendorMotionChunks.join(', ')}`
    );

    const initialGraph = collectStaticImportGraph([entryMatch[1], dashboardChunk]);
    assert.ok(
      !initialGraph.includes(motionFeaturesChunk),
      `Deferred ${motionFeaturesChunk} must not be in the synchronous initial import graph of RoomDashboardApp`
    );

    const forbiddenRuntimeSymbols = [
      'dragConstraints',
      'VisualElementDragControls',
      'HTMLProjectionNode',
      'DragGesture',
      'PanGesture',
      'class PanSession',
      'LayoutGroup',
      'domMax',
    ];

    let totalGzipBytes = 0;
    for (const chunk of initialGraph) {
      const buf = fs.readFileSync(path.join(ASSETS_DIR, chunk));
      totalGzipBytes += zlib.gzipSync(buf, { level: 9 }).length;
      const code = buf.toString('utf8');
      for (const symbol of forbiddenRuntimeSymbols) {
        assert.ok(
          !code.includes(symbol),
          `Initial dashboard chunk ${chunk} unexpectedly contains "${symbol}"`
        );
      }
    }

    assert.ok(
      totalGzipBytes <= INITIAL_DASHBOARD_GZIP_BUDGET_BYTES,
      `Initial dashboard gzipped JS (${totalGzipBytes} B) exceeded the ${INITIAL_DASHBOARD_GZIP_BUDGET_BYTES} B budget.`
    );

    const sharePageChunk = assets.find((file) => /^ShareDownloadPage-.*\.js$/.test(file));
    assert.ok(sharePageChunk, 'Expected ShareDownloadPage-*.js chunk in build output');
    const shareGraph = collectStaticImportGraph([sharePageChunk]);
    assert.ok(
      !shareGraph.includes(motionFeaturesChunk),
      `ShareDownloadPage static import graph should exclude ${motionFeaturesChunk}`
    );

    const joinPageChunk = assets.find((file) => /^JoinRoomPage-.*\.js$/.test(file));
    assert.ok(joinPageChunk, 'Expected JoinRoomPage-*.js chunk in build output');
    assert.ok(
      !initialGraph.includes(joinPageChunk),
      `Lazy ${joinPageChunk} must not be in the synchronous initial import graph of RoomDashboardApp`
    );
    const joinGraph = collectStaticImportGraph([joinPageChunk]);
    assert.ok(
      !joinGraph.includes(motionFeaturesChunk),
      `JoinRoomPage static import graph should exclude ${motionFeaturesChunk}`
    );
  });
});
