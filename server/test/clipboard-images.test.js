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
        assert.equal(store.resolveImageFile(upData.item.imageId), null);
        assert.ok(store.resolveImageFile(up2Data.item.imageId));

        const clr = await fetch(`${base}/api/clipboard/clear`, {
          method: 'POST',
          headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
        });
        assert.equal(clr.status, 200);
        assert.equal(store.resolveImageFile(up2Data.item.imageId), null);
      } finally {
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
