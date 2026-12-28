const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const {
  detectImageFormat,
  isValidImageId,
  createClipboardImageStore,
} = require('../lib/clipboardImages');
const { parseMacClipboardImageClass } = require('../lib/osClipboard');
const { createOsClipboardPoller } = require('../lib/osClipboardPoller');
const { createClipboardRouter } = require('../routes/clipboard');
const { BOOT_HOST_SECRET } = require('../middleware/auth');

// Valid 1x1 PNG bytes
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000000040001f61738550000000049454e44ae426082',
  'hex',
);

function createMockStateStore() {
  const state = {
    clipboardHistory: [],
    roomSettings: { allowClipboard: true },
  };
  return {
    getState: () => state,
    async recordClipboardItem(item) {
      state.clipboardHistory = [
        item,
        ...state.clipboardHistory.filter((c) => c.id !== item.id),
      ].slice(0, 100);
    },
    async recordClipboardClear() {
      state.clipboardHistory = [];
    },
  };
}

describe('clipboard images', () => {
  it('sniffs magic bytes strictly and rejects invalid payloads', () => {
    assert.deepEqual(detectImageFormat(TINY_PNG), {
      mimeType: 'image/png',
      ext: 'png',
    });
    assert.equal(
      detectImageFormat(Buffer.from('<html>not an image</html>')),
      null,
    );
    assert.equal(isValidImageId('clipimg_1234567890_abcdef'), true);
    assert.equal(isValidImageId('../evil'), false);
    assert.equal(isValidImageId('clipimg_12/34'), false);
  });

  it('parses macOS clipboard info classes safely', () => {
    assert.deepEqual(
      parseMacClipboardImageClass('«class PNGf», 14230, «class TIFF», 99000'),
      {
        appleClass: 'PNGf',
        ext: 'png',
        mimeType: 'image/png',
        size: 14230,
        signature: 'PNGf:14230',
      },
    );
    assert.equal(parseMacClipboardImageClass('«class utf8», 42'), null);
  });

  it('saves, serves, downloads, prunes, enforces host-only copy-host, and clears clipboard images', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-clipimg-'));
    try {
      const store = createClipboardImageStore({
        baseDir: tmpDir,
        maxImages: 1,
      });
      const stateStore = createMockStateStore();
      const broadcasts = [];
      let hostCopied = null;
      let lastHash = '';

      const app = express();
      app.use(
        '/api/clipboard',
        createClipboardRouter({
          stateStore,
          broadcast: (msg) => broadcasts.push(msg),
          getDefaultSenderName: () => 'MacBook',
          clipboardImageStore: store,
          writeOsClipboardImage: async (filePath, mimeType) => {
            hostCopied = { filePath, mimeType };
            return true;
          },
          getHostClipboardCapabilities: () => ({
            platform: 'darwin',
            displayServer: 'native',
            status: 'ready',
            canRead: true,
            canWrite: true,
            canReadImage: true,
            canWriteImage: true,
            canWatch: false,
            readTool: 'pbpaste',
            writeTool: 'pbcopy',
            hint: '',
          }),
          setLastSyncedOsClipImageHash: (h) => {
            lastHash = h;
          },
        }),
      );

      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      const base = `http://127.0.0.1:${port}`;

      try {
        // Reject non-image spoofed as image/png
        const badRes = await fetch(`${base}/api/clipboard/image`, {
          method: 'POST',
          headers: { 'Content-Type': 'image/png' },
          body: Buffer.from('not-a-real-png-header'),
        });
        assert.equal(badRes.status, 415);

        // Upload valid PNG
        const upRes = await fetch(`${base}/api/clipboard/image`, {
          method: 'POST',
          headers: {
            'Content-Type': 'image/png',
            'X-Clipboard-Filename': encodeURIComponent('shot 1.png'),
          },
          body: TINY_PNG,
        });
        assert.equal(upRes.status, 201);
        const upData = await upRes.json();
        assert.equal(upData.success, true);
        assert.equal(upData.item.kind, 'image');
        assert.equal(upData.item.mimeType, 'image/png');
        assert.equal(upData.item.filename, 'shot 1.png');
        assert.equal(broadcasts.length, 1);

        // Serve inline with nosniff
        const getRes = await fetch(`${base}${upData.item.imageUrl}`);
        assert.equal(getRes.status, 200);
        assert.equal(getRes.headers.get('content-type'), 'image/png');
        assert.equal(getRes.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(
          Buffer.from(await getRes.arrayBuffer()).equals(TINY_PNG),
          true,
        );

        // Download attachment
        const dlRes = await fetch(`${base}${upData.item.imageUrl}?download=1`);
        assert.equal(dlRes.status, 200);
        assert.match(
          dlRes.headers.get('content-disposition') || '',
          /attachment; filename="shot 1\.png"/,
        );

        // Non-host simulated peer blocked from copy-host
        const peerCopy = await fetch(
          `${base}${upData.item.imageUrl}/copy-host`,
          {
            method: 'POST',
            headers: { 'x-airbridge-simulated-peer': '1' },
          },
        );
        assert.equal(peerCopy.status, 403);

        // Host without host token rejected in strict mode
        const noTokenCopy = await fetch(
          `${base}${upData.item.imageUrl}/copy-host`,
          {
            method: 'POST',
          },
        );
        assert.equal(noTokenCopy.status, 403);

        // Host with BOOT_HOST_SECRET can call copy-host
        const hostCopy = await fetch(
          `${base}${upData.item.imageUrl}/copy-host`,
          {
            method: 'POST',
            headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
          },
        );
        assert.equal(hostCopy.status, 200);
        assert.ok(hostCopied && hostCopied.mimeType === 'image/png');
        assert.equal(lastHash, upData.item.sha256);

        // Clear removes image files (strict host-only)
        const up2 = await fetch(`${base}/api/clipboard/image`, {
          method: 'POST',
          headers: { 'Content-Type': 'image/png' },
          body: TINY_PNG,
        });
        assert.equal(up2.status, 201);
        const up2Data = await up2.json();
        assert.equal(await store.resolveImageFile(upData.item.imageId), null);
        assert.ok(await store.resolveImageFile(up2Data.item.imageId));

        const clr = await fetch(`${base}/api/clipboard/clear`, {
          method: 'POST',
          headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
        });
        assert.equal(clr.status, 200);
        assert.equal(await store.resolveImageFile(up2Data.item.imageId), null);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces allowClipboard for simulated peers and falls back to raw malformed headers on POST /image', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-clipguard-'));
    try {
      const store = createClipboardImageStore({
        baseDir: tmpDir,
        maxImages: 5,
      });
      const stateStore = createMockStateStore();
      const broadcasts = [];

      const app = express();
      app.use(
        '/api/clipboard',
        createClipboardRouter({
          stateStore,
          broadcast: (msg) => broadcasts.push(msg),
          getDefaultSenderName: () => 'MacBook',
          clipboardImageStore: store,
        }),
      );

      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      const base = `http://127.0.0.1:${port}`;

      try {
        // Block simulated peer when allowClipboard is false
        stateStore.getState().roomSettings.allowClipboard = false;
        const blockedPeerRes = await fetch(`${base}/api/clipboard/image`, {
          method: 'POST',
          headers: {
            'Content-Type': 'image/png',
            'x-airbridge-simulated-peer': '1',
          },
          body: TINY_PNG,
        });
        assert.equal(blockedPeerRes.status, 403);
        const blockedBody = await blockedPeerRes.json();
        assert.equal(
          blockedBody.error,
          'Clipboard sync is disabled by the room host',
        );
        assert.equal(broadcasts.length, 0);

        // Host can still upload and malformed percent-encoded headers fall back to raw values
        const malformedRes = await fetch(`${base}/api/clipboard/image`, {
          method: 'POST',
          headers: {
            'Content-Type': 'image/png',
            'X-Clipboard-Filename': 'bad%ZZname.png',
            'X-Clipboard-From': 'Peer%E0%A4%A',
          },
          body: TINY_PNG,
        });
        assert.equal(malformedRes.status, 201);
        const malformedData = await malformedRes.json();
        assert.equal(malformedData.success, true);
        assert.equal(malformedData.item.filename, 'bad_ZZname.png');
        assert.equal(malformedData.item.from, 'Peer%E0%A4%A');
        assert.equal(broadcasts.length, 1);
      } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('uses zero synchronous fs calls across all store operations and handles cache invalidation', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-clipasync-'));
    const syncMethods = [
      'existsSync',
      'mkdirSync',
      'statSync',
      'lstatSync',
      'readdirSync',
      'unlinkSync',
      'readFileSync',
      'writeFileSync',
      'renameSync',
    ];
    const originals = {};
    const syncCalls = [];

    function startSpying() {
      syncCalls.length = 0;
      for (const method of syncMethods) {
        originals[method] = fs[method];
        fs[method] = (...args) => {
          syncCalls.push({ method, args });
          return originals[method].apply(fs, args);
        };
      }
    }

    function stopSpying() {
      for (const method of syncMethods) {
        if (originals[method]) {
          fs[method] = originals[method];
        }
      }
    }

    try {
      const store = createClipboardImageStore({
        baseDir: tmpDir,
        maxImages: 20,
      });
      const stateStore = createMockStateStore();
      const app = express();
      app.use(
        '/api/clipboard',
        createClipboardRouter({
          stateStore,
          broadcast: () => {},
          getDefaultSenderName: () => 'Host',
          clipboardImageStore: store,
          writeOsClipboardImage: async () => true,
        }),
      );

      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      const base = `http://127.0.0.1:${port}`;

      try {
        startSpying();

        // Concurrent saveImage calls share ensureDir without sync fs
        const savedBatch = await Promise.all(
          Array.from({ length: 12 }, (_, idx) =>
            store.saveImage(TINY_PNG, {
              id: `clipimg_1700000000_item${String(idx).padStart(2, '0')}`,
              filename: `shot-${idx}.png`,
            }),
          ),
        );
        assert.equal(savedBatch.length, 12);

        // Cache hit and 404 miss lookups
        const hit = await store.resolveImageFile(savedBatch[0].id);
        assert.ok(hit);
        assert.equal(hit.ext, 'png');
        assert.equal(
          await store.resolveImageFile('clipimg_1700000000_missing1'),
          null,
        );

        // Serve via HTTP (cache hit) and 404 via HTTP
        const okRes = await fetch(`${base}${savedBatch[0].imageUrl}`);
        assert.equal(okRes.status, 200);
        assert.equal(
          Buffer.from(await okRes.arrayBuffer()).equals(TINY_PNG),
          true,
        );

        const missRes = await fetch(
          `${base}/api/clipboard/image/clipimg_1700000000_missing2`,
        );
        assert.equal(missRes.status, 404);

        // External file deletion triggers ENOENT in res.sendFile -> 404 + cache eviction
        await fs.promises.unlink(savedBatch[0].filePath);
        const goneRes = await fetch(
          `${base}${savedBatch[0].imageUrl}?download=1`,
        );
        assert.equal(goneRes.status, 404);
        assert.equal(goneRes.headers.get('content-disposition'), null);
        assert.equal(await store.resolveImageFile(savedBatch[0].id), null);

        // Prune in batches (> 8 files) evicts pruned IDs from cache and returns exact count
        const kept = savedBatch[1];
        const removedCount = await store.pruneToItems([
          { kind: 'image', imageId: kept.id },
        ]);
        assert.equal(removedCount, 10);
        assert.ok(await store.resolveImageFile(kept.id));
        assert.equal(await store.resolveImageFile(savedBatch[2].id), null);

        // clearAll removes remaining files and clears cache
        await store.clearAll();
        assert.equal(await store.resolveImageFile(kept.id), null);

        // External deletion of imagesDir recovers via ensureDir reset & retry once
        await fs.promises.rm(store.imagesDir, { recursive: true, force: true });
        const recovered = await store.saveImage(TINY_PNG, {
          id: 'clipimg_1700000000_recov01',
        });
        assert.ok(await store.resolveImageFile(recovered.id));

        // Cold-start store resolves existing file without sync calls and preserves ALLOWED_EXTS order
        const multiId = 'clipimg_1700000000_multi01';
        await fs.promises.writeFile(
          path.join(store.imagesDir, `${multiId}.gif`),
          TINY_PNG,
        );
        await fs.promises.writeFile(
          path.join(store.imagesDir, `${multiId}.jpg`),
          TINY_PNG,
        );
        const coldStore = createClipboardImageStore({ baseDir: tmpDir });
        const resolvedCold = await coldStore.resolveImageFile(multiId);
        assert.ok(resolvedCold);
        assert.equal(resolvedCold.ext, 'jpg');
        assert.equal(resolvedCold.mimeType, 'image/jpeg');

        assert.deepEqual(
          syncCalls.map((c) => c.method),
          [],
          `Expected 0 synchronous fs calls, got: ${syncCalls.map((c) => c.method).join(', ')}`,
        );
      } finally {
        stopSpying();
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('polls OS clipboard images once per signature and suppresses echoes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-clippoll-'));
    try {
      const store = createClipboardImageStore({ baseDir: tmpDir });
      const stateStore = createMockStateStore();
      const broadcasts = [];
      let imageReadCount = 0;

      const poller = createOsClipboardPoller({
        readOsClipboard: async () => '',
        getOsClipboardImageSignature: async () => 'PNGf:1234',
        readOsClipboardImage: async () => {
          imageReadCount++;
          return {
            buffer: TINY_PNG,
            mimeType: 'image/png',
            ext: 'png',
            size: TINY_PNG.length,
            sha256: 'abc123',
            signature: 'PNGf:1234',
          };
        },
        clipboardImageStore: store,
        stateStore,
        connectedClients: new Set([{}]),
        broadcast: (msg) => broadcasts.push(msg),
        seedOnStart: false,
      });

      await poller.pollOnce();
      await poller.pollOnce();
      poller.stop();

      assert.equal(imageReadCount, 1);
      assert.equal(broadcasts.length, 1);
      assert.equal(broadcasts[0].payload.kind, 'image');
      assert.equal(broadcasts[0].payload.mimeType, 'image/png');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
