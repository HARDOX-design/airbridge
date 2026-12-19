const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-preflight-'));
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_PREFLIGHT_TIMEOUT_MS = '350';
process.env.NODE_ENV = 'test';

const { app, stateStore, BOOT_HOST_SECRET } = require('../index');
const { StateStore } = require('../lib/stateStore');
const { createUploadPreflightManager } = require('../lib/uploadPreflight');
const { issueDeviceToken } = require('../middleware/auth');
const serverModule = require('../index');

after(() => {
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function hostHeaders(extra = {}) {
  return {
    'x-airbridge-host-token': BOOT_HOST_SECRET,
    ...extra,
  };
}

function peerHeaders(deviceId, extra = {}) {
  return {
    'x-airbridge-simulated-peer': '1',
    'x-airbridge-device-id': deviceId,
    'x-airbridge-device-token': issueDeviceToken(deviceId),
    ...extra,
  };
}

async function uploadStandardFile(baseUrl, relPath, content, { headers = {}, preflightToken = null } = {}) {
  const form = new FormData();
  form.append('paths', JSON.stringify([relPath]));
  form.append('files', new Blob([content], { type: 'text/plain' }), path.basename(relPath));
  const mergedHeaders = { ...headers };
  if (preflightToken) {
    mergedHeaders['x-airbridge-preflight-token'] = preflightToken;
  }
  return fetch(`${baseUrl}/api/upload`, {
    method: 'POST',
    headers: mergedHeaders,
    body: form,
  });
}

async function uploadParallelChunk(baseUrl, {
  fileId,
  chunkIndex = 0,
  totalChunks = 1,
  chunkSize = null,
  fileSize = null,
  relativePath,
  payload,
  headers = {},
  preflightToken = null,
}) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const form = new FormData();
  form.append('fileId', fileId);
  form.append('chunkIndex', String(chunkIndex));
  form.append('totalChunks', String(totalChunks));
  form.append('chunkSize', String(chunkSize ?? buf.length));
  form.append('fileSize', String(fileSize ?? buf.length));
  form.append('filename', path.basename(relativePath));
  form.append('relativePath', relativePath);
  form.append('chunk', new Blob([buf]), path.basename(relativePath));
  const mergedHeaders = { ...headers };
  if (preflightToken) {
    mergedHeaders['x-airbridge-preflight-token'] = preflightToken;
  }
  return fetch(`${baseUrl}/api/upload-parallel`, {
    method: 'POST',
    headers: mergedHeaders,
    body: form,
  });
}

describe('Two-phase upload preflight, session folder override, and per-file conflict resolution', () => {
  it('fast-paths non-colliding uploads when requireReceiveReview is off and persists requireReceiveReview in stateStore', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

    try {
      // Non-colliding preflight returns immediate approved token
      const preRes = await fetch(`${baseUrl}/api/upload-preflight`, {
        method: 'POST',
        headers: peerHeaders('dev_fast_1', { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          sender: 'Pixel 9',
          files: [{ relativePath: 'fresh_notes.txt', size: 12 }],
        }),
      });
      assert.equal(preRes.status, 200);
      const preData = await preRes.json();
      assert.equal(preData.status, 'approved');
      assert.ok(preData.transferToken);
      assert.equal(preData.collisionCount, 0);

      // Upload succeeds with immediate token
      const upRes = await uploadStandardFile(baseUrl, 'fresh_notes.txt', 'hello world!', {
        headers: peerHeaders('dev_fast_1'),
        preflightToken: preData.transferToken,
      });
      assert.equal(upRes.status, 200);
      assert.equal(fs.readFileSync(path.join(serverModule.UPLOADS_DIR, 'fresh_notes.txt'), 'utf8'), 'hello world!');

      // Non-host peer cannot toggle requireReceiveReview
      const peerToggle = await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: peerHeaders('dev_fast_1', { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ requireReceiveReview: true }),
      });
      assert.equal(peerToggle.status, 403);

      // Host enables requireReceiveReview and it persists across StateStore reload
      const hostToggle = await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ requireReceiveReview: true }),
      });
      assert.equal(hostToggle.status, 200);
      const toggleData = await hostToggle.json();
      assert.equal(toggleData.roomSettings.requireReceiveReview, true);

      await stateStore.flush();
      const reloaded = new StateStore({ appDataDir: process.env.AIRBRIDGE_DATA_DIR });
      assert.equal(reloaded.getState().roomSettings.requireReceiveReview, true);

      // With requireReceiveReview on, even a non-colliding file returns pending
      const pendingRes = await fetch(`${baseUrl}/api/upload-preflight`, {
        method: 'POST',
        headers: peerHeaders('dev_fast_1', { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          sender: 'Pixel 9',
          files: [{ relativePath: 'brand_new.txt', size: 5 }],
        }),
      });
      assert.equal(pendingRes.status, 200);
      const pendingData = await pendingRes.json();
      assert.equal(pendingData.status, 'pending');
      assert.ok(pendingData.sessionId);
      assert.equal(pendingData.transferToken, undefined);

      // Direct upload without a preflight token is rejected while requireReceiveReview is enabled
      const bypassStandard = await uploadStandardFile(baseUrl, 'bypass_standard.txt', 'nope', {
        headers: peerHeaders('dev_fast_1'),
      });
      assert.equal(bypassStandard.status, 403);

      const bypassParallel = await uploadParallelChunk(baseUrl, {
        fileId: 'preflight_bypass_parallel_1',
        relativePath: 'bypass_parallel.txt',
        payload: 'nope',
        headers: peerHeaders('dev_fast_1'),
      });
      assert.equal(bypassParallel.status, 403);
    } finally {
      await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ requireReceiveReview: false }),
      });
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('detects nested collisions, enforces host-only decision, validates destination override, and applies renames & conflict actions across /api/upload and /api/upload-parallel', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;
    const uploadsDir = serverModule.UPLOADS_DIR;
    const overrideDir = path.join(TEST_ROOT_DIR, 'session_override_dir');
    const hiddenDir = path.join(TEST_ROOT_DIR, '.hidden_override');
    const symlinkDir = path.join(TEST_ROOT_DIR, 'symlink_override');
    fs.mkdirSync(overrideDir, { recursive: true });
    fs.mkdirSync(hiddenDir, { recursive: true });
    fs.symlinkSync(overrideDir, symlinkDir);

    // Seed existing colliding files in both default uploadsDir and overrideDir
    fs.mkdirSync(path.join(uploadsDir, 'Design_Assets'), { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, 'Design_Assets', 'hero.png'), 'old_default_hero');
    fs.mkdirSync(path.join(overrideDir, 'Design_Assets'), { recursive: true });
    fs.writeFileSync(path.join(overrideDir, 'Design_Assets', 'hero.png'), 'existing_override_hero');
    fs.writeFileSync(path.join(overrideDir, 'skip_me.txt'), 'keep_original_skip');
    fs.writeFileSync(path.join(overrideDir, 'replace_me.bin'), 'old_binary_data');

    try {
      const preRes = await fetch(`${baseUrl}/api/upload-preflight`, {
        method: 'POST',
        headers: peerHeaders('dev_peer_review', { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          sender: 'Pixel 9',
          files: [
            { relativePath: 'Design_Assets/hero.png', size: 16 },
            { relativePath: 'Q4_Roadmap.pdf', size: 14 },
            { relativePath: 'skip_me.txt', size: 10 },
            { relativePath: 'replace_me.bin', size: 15 },
          ],
        }),
      });
      assert.equal(preRes.status, 200);
      const preData = await preRes.json();
      assert.equal(preData.status, 'pending');
      assert.equal(preData.collisionCount, 1);
      const sessionId = preData.sessionId;

      // Non-host peer cannot approve preflight session
      const peerDecision = await fetch(`${baseUrl}/api/upload-preflight/${sessionId}/decision`, {
        method: 'POST',
        headers: peerHeaders('dev_peer_review', { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ approved: true }),
      });
      assert.equal(peerDecision.status, 403);

      // Host decision rejects symlink and hidden-path destination overrides
      const symDecision = await fetch(`${baseUrl}/api/upload-preflight/${sessionId}/decision`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ approved: true, destinationOverride: symlinkDir }),
      });
      assert.equal(symDecision.status, 400);

      const hiddenDecision = await fetch(`${baseUrl}/api/upload-preflight/${sessionId}/decision`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ approved: true, destinationOverride: hiddenDir }),
      });
      assert.equal(hiddenDecision.status, 400);

      const systemDirDecision = await fetch(`${baseUrl}/api/upload-preflight/${sessionId}/decision`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ approved: true, destinationOverride: '/etc' }),
      });
      assert.equal(systemDirDecision.status, 400);

      // Host approves with valid overrideDir, rename for Q4_Roadmap.pdf, and per-file conflict actions
      const approveRes = await fetch(`${baseUrl}/api/upload-preflight/${sessionId}/decision`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          approved: true,
          destinationOverride: overrideDir,
          renames: {
            'Q4_Roadmap.pdf': 'Q4_Roadmap_v2.pdf',
          },
          conflictActions: {
            'Design_Assets/hero.png': 'keep_both',
            'skip_me.txt': 'skip',
            'replace_me.bin': 'replace',
          },
        }),
      });
      assert.equal(approveRes.status, 200);
      const approveData = await approveRes.json();
      assert.equal(approveData.status, 'approved');
      assert.ok(approveData.transferToken);

      // Sender polls status and receives approved token + decisions
      const statusRes = await fetch(`${baseUrl}/api/upload-preflight/${sessionId}/status`, {
        headers: peerHeaders('dev_peer_review'),
      });
      assert.equal(statusRes.status, 200);
      const statusData = await statusRes.json();
      assert.equal(statusData.status, 'approved');
      assert.equal(statusData.transferToken, approveData.transferToken);

      // Wrong peer cannot use another peer's transferToken
      const stolenRes = await uploadStandardFile(baseUrl, 'Q4_Roadmap.pdf', 'stolen', {
        headers: peerHeaders('dev_attacker'),
        preflightToken: approveData.transferToken,
      });
      assert.equal(stolenRes.status, 403);

      // 1. Standard upload: keep_both for Design_Assets/hero.png -> hero (2).png in overrideDir
      const heroRes = await uploadStandardFile(baseUrl, 'Design_Assets/hero.png', 'new_hero_payload', {
        headers: peerHeaders('dev_peer_review'),
        preflightToken: approveData.transferToken,
      });
      assert.equal(heroRes.status, 200);
      assert.equal(fs.readFileSync(path.join(overrideDir, 'Design_Assets', 'hero.png'), 'utf8'), 'existing_override_hero');
      assert.equal(fs.readFileSync(path.join(overrideDir, 'Design_Assets', 'hero (2).png'), 'utf8'), 'new_hero_payload');

      // 2. Standard upload: renamed Q4_Roadmap.pdf -> Q4_Roadmap_v2.pdf in overrideDir
      const renameRes = await uploadStandardFile(baseUrl, 'Q4_Roadmap.pdf', 'roadmap_v2_pdf', {
        headers: peerHeaders('dev_peer_review'),
        preflightToken: approveData.transferToken,
      });
      assert.equal(renameRes.status, 200);
      assert.equal(fs.existsSync(path.join(overrideDir, 'Q4_Roadmap.pdf')), false);
      assert.equal(fs.readFileSync(path.join(overrideDir, 'Q4_Roadmap_v2.pdf'), 'utf8'), 'roadmap_v2_pdf');

      // 3. Standard upload: skip for skip_me.txt -> original untouched
      const skipRes = await uploadStandardFile(baseUrl, 'skip_me.txt', 'overwritten_nope', {
        headers: peerHeaders('dev_peer_review'),
        preflightToken: approveData.transferToken,
      });
      assert.equal(skipRes.status, 200);
      const skipData = await skipRes.json();
      assert.equal(skipData.skippedFiles.length, 1);
      assert.equal(fs.readFileSync(path.join(overrideDir, 'skip_me.txt'), 'utf8'), 'keep_original_skip');

      // 4. Parallel upload: replace for replace_me.bin -> overwrites in overrideDir
      const parallelRes = await uploadParallelChunk(baseUrl, {
        fileId: 'preflight_parallel_replace_1',
        relativePath: 'replace_me.bin',
        payload: 'new_binary_data',
        headers: peerHeaders('dev_peer_review'),
        preflightToken: approveData.transferToken,
      });
      assert.equal(parallelRes.status, 200);
      assert.equal(fs.readFileSync(path.join(overrideDir, 'replace_me.bin'), 'utf8'), 'new_binary_data');
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('expires unanswered pending preflight sessions cleanly without leaving orphan .part files', async () => {
    const manager = createUploadPreflightManager({ pendingTimeoutMs: 120 });
    const tempDir = path.join(TEST_ROOT_DIR, 'timeout_dir');
    fs.mkdirSync(tempDir, { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'dup.txt'), 'existing');

    try {
      const created = await manager.createPreflightSession({
        files: [{ relativePath: 'dup.txt', size: 100 }],
        sender: 'iPhone',
        deviceId: 'dev_timeout_1',
        clientIp: '10.0.0.5',
        isHost: false,
        destinationDir: tempDir,
        requireReceiveReview: false,
      });
      assert.equal(created.ok, true);
      assert.equal(created.status, 'pending');

      // Long-poll wakes up cleanly when session expires
      const status = await manager.getSessionStatus(
        created.sessionId,
        { deviceId: 'dev_timeout_1', clientIp: '10.0.0.5', isHost: false },
        1000
      );
      assert.equal(status.ok, true);
      assert.equal(status.status, 'expired');

      // Late host decision receives 410
      const lateDecision = await manager.resolvePreflightSession({
        sessionId: created.sessionId,
        approved: true,
      });
      assert.equal(lateDecision.ok, false);
      assert.equal(lateDecision.status, 410);

      // Zero .part files created in tempDir
      const entries = fs.readdirSync(tempDir);
      assert.equal(entries.some((name) => name.endsWith('.part')), false);
    } finally {
      manager.dispose();
    }
  });

  it('returns stable errorCode fields alongside English error strings for localization', async () => {
    const { validatePreflightRename, validateSessionDestinationOverride, PREFLIGHT_ERROR_CODES } = require('../lib/uploadPreflight');

    const emptyRename = validatePreflightRename('report.pdf', '   ');
    assert.equal(emptyRename.ok, false);
    assert.equal(emptyRename.errorCode, PREFLIGHT_ERROR_CODES.RENAME_EMPTY);
    assert.equal(emptyRename.error, 'Filename cannot be empty');

    const backslashRename = validatePreflightRename('report.pdf', 'dir\\file.pdf');
    assert.equal(backslashRename.ok, false);
    assert.equal(backslashRename.errorCode, PREFLIGHT_ERROR_CODES.RENAME_BACKSLASH);

    const reservedRename = validatePreflightRename('report.pdf', 'CON.txt');
    assert.equal(reservedRename.ok, false);
    assert.equal(reservedRename.errorCode, PREFLIGHT_ERROR_CODES.RENAME_RESERVED_NAME);

    const hiddenDest = await validateSessionDestinationOverride('/tmp/.secret-folder');
    assert.equal(hiddenDest.ok, false);
    assert.equal(hiddenDest.errorCode, PREFLIGHT_ERROR_CODES.DESTINATION_HIDDEN);

    const manager = createUploadPreflightManager({ pendingTimeoutMs: 120 });
    try {
      const emptyManifest = await manager.createPreflightSession({
        files: [],
        destinationDir: TEST_ROOT_DIR,
      });
      assert.equal(emptyManifest.ok, false);
      assert.equal(emptyManifest.errorCode, PREFLIGHT_ERROR_CODES.MANIFEST_EMPTY);

      const missingSession = await manager.resolvePreflightSession({
        sessionId: 'nonexistent-session',
        approved: true,
      });
      assert.equal(missingSession.ok, false);
      assert.equal(missingSession.errorCode, PREFLIGHT_ERROR_CODES.SESSION_NOT_FOUND);

      const badToken = manager.verifyTransferToken('bad-token', null, { required: true });
      assert.equal(badToken.ok, false);
      assert.equal(badToken.errorCode, PREFLIGHT_ERROR_CODES.TOKEN_INVALID_OR_EXPIRED);
    } finally {
      manager.dispose();
    }
  });
});
