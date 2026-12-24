'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-files-stat-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore } = require('../index');
const { issueDeviceToken } = require('../middleware/auth');

const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
const outsideDir = path.join(TEST_ROOT_DIR, 'outside');
fs.mkdirSync(uploadsDir, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function peerHeaders(deviceId, extra = {}) {
  return {
    'X-AirBridge-Simulated-Peer': '1',
    'X-AirBridge-Device-Token': issueDeviceToken(deviceId),
    'Content-Type': 'application/json',
    ...extra,
  };
}

describe('POST /api/files/stat batch metadata endpoint', () => {
  it('returns metadata for files, nested files, directories (without scanning children), and missing paths', async () => {
    fs.mkdirSync(path.join(uploadsDir, 'docs', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, 'notes.txt'), 'hello world', 'utf8');
    fs.writeFileSync(
      path.join(uploadsDir, 'docs', 'readme.md'),
      '# readme\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(uploadsDir, 'docs', 'sub', 'deep.txt'),
      'deep content',
      'utf8',
    );

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const origReaddir = fs.promises.readdir;
    let readdirCalls = 0;
    fs.promises.readdir = async (...args) => {
      readdirCalls += 1;
      return origReaddir.apply(fs.promises, args);
    };

    try {
      const res = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paths: ['notes.txt', 'docs', 'docs/sub/deep.txt', 'missing.bin'],
        }),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.deepEqual(data.entries, [
        { path: 'notes.txt', exists: true, isDirectory: false, size: 11 },
        { path: 'docs', exists: true, isDirectory: true, size: 0 },
        {
          path: 'docs/sub/deep.txt',
          exists: true,
          isDirectory: false,
          size: 12,
        },
        { path: 'missing.bin', exists: false, isDirectory: false, size: 0 },
      ]);
      assert.equal(
        readdirCalls,
        0,
        'POST /api/files/stat must not scan the vault or directory children',
      );
    } finally {
      fs.promises.readdir = origReaddir;
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('validates request payload shape, non-empty strings, and max paths cap', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const emptyRes = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: [] }),
      });
      assert.equal(emptyRes.status, 400);

      const nonArrayRes = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: 'notes.txt' }),
      });
      assert.equal(nonArrayRes.status, 400);

      const badItemRes = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: ['notes.txt', '   '] }),
      });
      assert.equal(badItemRes.status, 400);

      const tooManyPaths = Array.from(
        { length: 501 },
        (_, i) => `file_${i}.txt`,
      );
      const overCapRes = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: tooManyPaths }),
      });
      assert.equal(overCapRes.status, 400);
      const overCapJson = await overCapRes.json();
      assert.match(overCapJson.error, /maximum/i);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('rejects path traversal, hidden files, symlink escapes, unauthorized targeted files, and missing PIN', async () => {
    fs.writeFileSync(
      path.join(outsideDir, 'secret.txt'),
      'outside secret',
      'utf8',
    );
    fs.writeFileSync(path.join(uploadsDir, 'secret.txt'), 'vault file', 'utf8');
    fs.writeFileSync(path.join(uploadsDir, '.env'), 'SECRET=1', 'utf8');
    fs.writeFileSync(path.join(uploadsDir, 'public.txt'), 'public', 'utf8');
    fs.writeFileSync(
      path.join(uploadsDir, 'private-for-a.txt'),
      'only for peer a',
      'utf8',
    );

    const escapeLink = path.join(uploadsDir, 'escape-link.txt');
    try {
      fs.unlinkSync(escapeLink);
    } catch {}
    fs.symlinkSync(path.join(outsideDir, 'secret.txt'), escapeLink);

    stateStore.setTargetedFile('private-for-a.txt', {
      recipientIds: ['dev_peer_a'],
      senderDeviceId: 'dev_sender',
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      // Path traversal (even when basename exists in vault)
      for (const badPath of [
        '../secret.txt',
        'docs/../../secret.txt',
        '/etc/passwd',
        'notes\0.txt',
        '.env',
        'escape-link.txt',
      ]) {
        const res = await fetch(`${baseUrl}/api/files/stat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paths: ['public.txt', badPath] }),
        });
        assert.equal(
          res.status,
          403,
          `Expected 403 for "${badPath}", got ${res.status}`,
        );
      }

      // Unauthorized peer blocked from statting targeted file
      const unauthPeerRes = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: peerHeaders('dev_peer_b'),
        body: JSON.stringify({ paths: ['public.txt', 'private-for-a.txt'] }),
      });
      assert.equal(unauthPeerRes.status, 403);

      // Authorized recipient peer permitted
      const authPeerRes = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: peerHeaders('dev_peer_a'),
        body: JSON.stringify({ paths: ['public.txt', 'private-for-a.txt'] }),
      });
      assert.equal(authPeerRes.status, 200);
      const authPeerJson = await authPeerRes.json();
      assert.equal(authPeerJson.entries.length, 2);
      assert.equal(authPeerJson.entries[1].size, 15);

      // Office security PIN enforcement for peers
      const state = stateStore.getState();
      const prevSec = { ...state.officeSecurity };
      state.officeSecurity.enabled = true;
      state.officeSecurity.pin = '7391';
      state.officeSecurity.requireApproval = false;
      try {
        const noPinRes = await fetch(`${baseUrl}/api/files/stat`, {
          method: 'POST',
          headers: peerHeaders('dev_peer_a'),
          body: JSON.stringify({ paths: ['public.txt'] }),
        });
        assert.equal(noPinRes.status, 401);

        const withPinRes = await fetch(`${baseUrl}/api/files/stat`, {
          method: 'POST',
          headers: peerHeaders('dev_peer_a', { 'X-AirBridge-Pin': '7391' }),
          body: JSON.stringify({ paths: ['public.txt'] }),
        });
        assert.equal(withPinRes.status, 200);
      } finally {
        state.officeSecurity = prevSec;
      }
    } finally {
      stateStore.removeTargetedFile('private-for-a.txt');
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
