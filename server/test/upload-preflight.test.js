const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-preflight-'),
);
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_PREFLIGHT_TIMEOUT_MS = '350';
process.env.NODE_ENV = 'test';

const { app, stateStore, BOOT_HOST_SECRET } = require('../index');
const { StateStore } = require('../lib/stateStore');
const {
  createUploadPreflightManager,
  extractPreflightToken,
  getPreflightRequester,
  verifyUploadPreflightRequest,
  validatePreflightRename,
  MAX_MANIFEST_FILES,
} = require('../lib/uploadPreflight');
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

async function uploadStandardFile(
  baseUrl,
  relPath,
  content,
  { headers = {}, preflightToken = null } = {},
) {
  const form = new FormData();
  form.append('paths', JSON.stringify([relPath]));
  form.append(
    'files',
    new Blob([content], { type: 'text/plain' }),
    path.basename(relPath),
  );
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

async function uploadParallelChunk(
  baseUrl,
  {
    fileId,
    chunkIndex = 0,
    totalChunks = 1,
    chunkSize = null,
    fileSize = null,
    relativePath,
    payload,
    headers = {},
    preflightToken = null,
  },
) {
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
        headers: peerHeaders('dev_fast_1', {
          'Content-Type': 'application/json',
        }),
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
      const upRes = await uploadStandardFile(
        baseUrl,
        'fresh_notes.txt',
        'hello world!',
        {
          headers: peerHeaders('dev_fast_1'),
          preflightToken: preData.transferToken,
        },
      );
      assert.equal(upRes.status, 200);
      assert.equal(
        fs.readFileSync(
          path.join(serverModule.UPLOADS_DIR, 'fresh_notes.txt'),
          'utf8',
        ),
        'hello world!',
      );

      // Non-host peer cannot toggle requireReceiveReview
      const peerToggle = await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: peerHeaders('dev_fast_1', {
          'Content-Type': 'application/json',
        }),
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
      const reloaded = new StateStore({
        appDataDir: process.env.AIRBRIDGE_DATA_DIR,
      });
      assert.equal(reloaded.getState().roomSettings.requireReceiveReview, true);

      // With requireReceiveReview on, even a non-colliding file returns pending
      const pendingRes = await fetch(`${baseUrl}/api/upload-preflight`, {
        method: 'POST',
        headers: peerHeaders('dev_fast_1', {
          'Content-Type': 'application/json',
        }),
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
      const bypassStandard = await uploadStandardFile(
        baseUrl,
        'bypass_standard.txt',
        'nope',
        {
          headers: peerHeaders('dev_fast_1'),
        },
      );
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
    fs.writeFileSync(
      path.join(uploadsDir, 'Design_Assets', 'hero.png'),
      'old_default_hero',
    );
    fs.mkdirSync(path.join(overrideDir, 'Design_Assets'), { recursive: true });
    fs.writeFileSync(
      path.join(overrideDir, 'Design_Assets', 'hero.png'),
      'existing_override_hero',
    );
    fs.writeFileSync(
      path.join(overrideDir, 'skip_me.txt'),
      'keep_original_skip',
    );
    fs.writeFileSync(
      path.join(overrideDir, 'replace_me.bin'),
      'old_binary_data',
    );

    try {
      const preRes = await fetch(`${baseUrl}/api/upload-preflight`, {
        method: 'POST',
        headers: peerHeaders('dev_peer_review', {
          'Content-Type': 'application/json',
        }),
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
      const peerDecision = await fetch(
        `${baseUrl}/api/upload-preflight/${sessionId}/decision`,
        {
          method: 'POST',
          headers: peerHeaders('dev_peer_review', {
            'Content-Type': 'application/json',
          }),
          body: JSON.stringify({ approved: true }),
        },
      );
      assert.equal(peerDecision.status, 403);

      // Host decision rejects symlink and hidden-path destination overrides
      const symDecision = await fetch(
        `${baseUrl}/api/upload-preflight/${sessionId}/decision`,
        {
          method: 'POST',
          headers: hostHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            approved: true,
            destinationOverride: symlinkDir,
          }),
        },
      );
      assert.equal(symDecision.status, 400);

      const hiddenDecision = await fetch(
        `${baseUrl}/api/upload-preflight/${sessionId}/decision`,
        {
          method: 'POST',
          headers: hostHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            approved: true,
            destinationOverride: hiddenDir,
          }),
        },
      );
      assert.equal(hiddenDecision.status, 400);

      const systemDirDecision = await fetch(
        `${baseUrl}/api/upload-preflight/${sessionId}/decision`,
        {
          method: 'POST',
          headers: hostHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ approved: true, destinationOverride: '/etc' }),
        },
      );
      assert.equal(systemDirDecision.status, 400);

      // Host approves with valid overrideDir, rename for Q4_Roadmap.pdf, and per-file conflict actions
      const approveRes = await fetch(
        `${baseUrl}/api/upload-preflight/${sessionId}/decision`,
        {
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
        },
      );
      assert.equal(approveRes.status, 200);
      const approveData = await approveRes.json();
      assert.equal(approveData.status, 'approved');
      assert.ok(approveData.transferToken);

      // Sender polls status and receives approved token + decisions
      const statusRes = await fetch(
        `${baseUrl}/api/upload-preflight/${sessionId}/status`,
        {
          headers: peerHeaders('dev_peer_review'),
        },
      );
      assert.equal(statusRes.status, 200);
      const statusData = await statusRes.json();
      assert.equal(statusData.status, 'approved');
      assert.equal(statusData.transferToken, approveData.transferToken);

      // Wrong peer cannot use another peer's transferToken
      const stolenRes = await uploadStandardFile(
        baseUrl,
        'Q4_Roadmap.pdf',
        'stolen',
        {
          headers: peerHeaders('dev_attacker'),
          preflightToken: approveData.transferToken,
        },
      );
      assert.equal(stolenRes.status, 403);

      // 1. Standard upload: keep_both for Design_Assets/hero.png -> hero (2).png in overrideDir
      const heroRes = await uploadStandardFile(
        baseUrl,
        'Design_Assets/hero.png',
        'new_hero_payload',
        {
          headers: peerHeaders('dev_peer_review'),
          preflightToken: approveData.transferToken,
        },
      );
      assert.equal(heroRes.status, 200);
      assert.equal(
        fs.readFileSync(
          path.join(overrideDir, 'Design_Assets', 'hero.png'),
          'utf8',
        ),
        'existing_override_hero',
      );
      assert.equal(
        fs.readFileSync(
          path.join(overrideDir, 'Design_Assets', 'hero (2).png'),
          'utf8',
        ),
        'new_hero_payload',
      );

      // 2. Standard upload: renamed Q4_Roadmap.pdf -> Q4_Roadmap_v2.pdf in overrideDir
      const renameRes = await uploadStandardFile(
        baseUrl,
        'Q4_Roadmap.pdf',
        'roadmap_v2_pdf',
        {
          headers: peerHeaders('dev_peer_review'),
          preflightToken: approveData.transferToken,
        },
      );
      assert.equal(renameRes.status, 200);
      assert.equal(
        fs.existsSync(path.join(overrideDir, 'Q4_Roadmap.pdf')),
        false,
      );
      assert.equal(
        fs.readFileSync(path.join(overrideDir, 'Q4_Roadmap_v2.pdf'), 'utf8'),
        'roadmap_v2_pdf',
      );

      // 3. Standard upload: skip for skip_me.txt -> original untouched
      const skipRes = await uploadStandardFile(
        baseUrl,
        'skip_me.txt',
        'overwritten_nope',
        {
          headers: peerHeaders('dev_peer_review'),
          preflightToken: approveData.transferToken,
        },
      );
      assert.equal(skipRes.status, 200);
      const skipData = await skipRes.json();
      assert.equal(skipData.skippedFiles.length, 1);
      assert.equal(
        fs.readFileSync(path.join(overrideDir, 'skip_me.txt'), 'utf8'),
        'keep_original_skip',
      );

      // 4. Parallel upload: replace for replace_me.bin -> overwrites in overrideDir
      const parallelRes = await uploadParallelChunk(baseUrl, {
        fileId: 'preflight_parallel_replace_1',
        relativePath: 'replace_me.bin',
        payload: 'new_binary_data',
        headers: peerHeaders('dev_peer_review'),
        preflightToken: approveData.transferToken,
      });
      assert.equal(parallelRes.status, 200);
      assert.equal(
        fs.readFileSync(path.join(overrideDir, 'replace_me.bin'), 'utf8'),
        'new_binary_data',
      );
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
        1000,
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
      assert.equal(
        entries.some((name) => name.endsWith('.part')),
        false,
      );
    } finally {
      manager.dispose();
    }
  });

  it('returns stable errorCode fields alongside English error strings for localization', async () => {
    const {
      validatePreflightRename,
      validateSessionDestinationOverride,
      PREFLIGHT_ERROR_CODES,
    } = require('../lib/uploadPreflight');

    const emptyRename = validatePreflightRename('report.pdf', '   ');
    assert.equal(emptyRename.ok, false);
    assert.equal(emptyRename.errorCode, PREFLIGHT_ERROR_CODES.RENAME_EMPTY);
    assert.equal(emptyRename.error, 'Filename cannot be empty');

    const backslashRename = validatePreflightRename(
      'report.pdf',
      'dir\\file.pdf',
    );
    assert.equal(backslashRename.ok, false);
    assert.equal(
      backslashRename.errorCode,
      PREFLIGHT_ERROR_CODES.RENAME_BACKSLASH,
    );

    const reservedRename = validatePreflightRename('report.pdf', 'CON.txt');
    assert.equal(reservedRename.ok, false);
    assert.equal(
      reservedRename.errorCode,
      PREFLIGHT_ERROR_CODES.RENAME_RESERVED_NAME,
    );

    const hiddenDest = await validateSessionDestinationOverride(
      '/tmp/.secret-folder',
    );
    assert.equal(hiddenDest.ok, false);
    assert.equal(
      hiddenDest.errorCode,
      PREFLIGHT_ERROR_CODES.DESTINATION_HIDDEN,
    );

    const manager = createUploadPreflightManager({ pendingTimeoutMs: 120 });
    try {
      const emptyManifest = await manager.createPreflightSession({
        files: [],
        destinationDir: TEST_ROOT_DIR,
      });
      assert.equal(emptyManifest.ok, false);
      assert.equal(
        emptyManifest.errorCode,
        PREFLIGHT_ERROR_CODES.MANIFEST_EMPTY,
      );

      const largeManifest = await manager.createPreflightSession({
        files: Array.from({ length: 12415 }, (_, i) => ({
          relativePath: `folder/file-${i}.txt`,
          name: `file-${i}.txt`,
          size: 1,
        })),
        destinationDir: path.join(TEST_ROOT_DIR, 'uploads-large'),
      });
      assert.equal(largeManifest.ok, true);

      const tooMany = await manager.createPreflightSession({
        files: Array.from({ length: MAX_MANIFEST_FILES + 1 }, (_, i) => ({
          relativePath: `overflow/file-${i}.txt`,
          name: `file-${i}.txt`,
          size: 1,
        })),
        destinationDir: path.join(TEST_ROOT_DIR, 'uploads-overflow'),
      });
      assert.equal(tooMany.ok, false);
      assert.equal(
        tooMany.errorCode,
        PREFLIGHT_ERROR_CODES.MANIFEST_TOO_MANY_FILES,
      );

      const missingSession = await manager.resolvePreflightSession({
        sessionId: 'nonexistent-session',
        approved: true,
      });
      assert.equal(missingSession.ok, false);
      assert.equal(
        missingSession.errorCode,
        PREFLIGHT_ERROR_CODES.SESSION_NOT_FOUND,
      );

      const badToken = manager.verifyTransferToken('bad-token', null, {
        required: true,
      });
      assert.equal(badToken.ok, false);
      assert.equal(
        badToken.errorCode,
        PREFLIGHT_ERROR_CODES.TOKEN_INVALID_OR_EXPIRED,
      );
    } finally {
      manager.dispose();
    }
  });

  it('extractPreflightToken and getPreflightRequester handle header/body tokens and simulated peer identity', () => {
    assert.equal(
      extractPreflightToken({
        headers: { 'x-airbridge-preflight-token': '  hdr-token  ' },
        body: { preflightToken: 'body-token' },
      }),
      'hdr-token',
    );
    assert.equal(
      extractPreflightToken({
        headers: {},
        body: { preflightToken: '  body-token  ' },
      }),
      'body-token',
    );
    assert.equal(
      extractPreflightToken({ headers: {}, body: { preflightToken: 123 } }),
      '',
    );
    assert.equal(extractPreflightToken(null), '');

    const hostReq = {
      headers: {},
      socket: { remoteAddress: '::ffff:127.0.0.1' },
    };
    const hostRequester = getPreflightRequester(hostReq);
    assert.equal(hostRequester.clientIp, '127.0.0.1');
    assert.equal(hostRequester.isHost, true);

    const simPeerReq = {
      headers: peerHeaders('dev_sim_peer_unit'),
      socket: { remoteAddress: '::ffff:127.0.0.1' },
    };
    const simPeerRequester = getPreflightRequester(simPeerReq);
    assert.equal(simPeerRequester.clientIp, '127.0.0.1');
    assert.equal(simPeerRequester.deviceId, 'dev_sim_peer_unit');
    assert.equal(simPeerRequester.isHost, false);
  });

  it('verifyUploadPreflightRequest enforces header/body tokens, simulated peer identity, required review, expiry, and approved overrides', async () => {
    const manager = createUploadPreflightManager({ approvedTtlMs: 80 });
    const baseDir = path.join(TEST_ROOT_DIR, 'helper_base_dir');
    const overrideDir = path.join(TEST_ROOT_DIR, 'helper_override_dir');
    fs.mkdirSync(baseDir, { recursive: true });
    fs.mkdirSync(overrideDir, { recursive: true });
    fs.writeFileSync(path.join(baseDir, 'report.pdf'), 'existing');

    const makeStateStore = (roomSettings) => ({
      getState: () => ({ roomSettings }),
    });

    try {
      // 1. No token when requireReceiveReview is false passes through with fallback collisionPolicy
      const noTokenAllowed = verifyUploadPreflightRequest({
        req: {
          headers: peerHeaders('dev_helper_1'),
          socket: { remoteAddress: '127.0.0.1' },
        },
        uploadPreflightManager: manager,
        stateStore: makeStateStore({
          requireReceiveReview: false,
          collisionPolicy: 'overwrite',
        }),
        rawRelPath: 'docs/readme.txt',
      });
      assert.equal(noTokenAllowed.ok, true);
      assert.equal(noTokenAllowed.session, null);
      assert.equal(noTokenAllowed.approvedFile, null);
      assert.equal(noTokenAllowed.uploadsRoot, null);
      assert.equal(noTokenAllowed.relativePath, 'docs/readme.txt');
      assert.equal(noTokenAllowed.policy, 'overwrite');

      // 2. Missing required token when requireReceiveReview is true -> 403
      const missingRequired = verifyUploadPreflightRequest({
        req: {
          headers: peerHeaders('dev_helper_1'),
          socket: { remoteAddress: '127.0.0.1' },
        },
        uploadPreflightManager: manager,
        stateStore: makeStateStore({
          requireReceiveReview: true,
          collisionPolicy: 'auto_suffix',
        }),
        rawRelPath: 'docs/readme.txt',
      });
      assert.equal(missingRequired.ok, false);
      assert.equal(missingRequired.status, 403);
      assert.equal(
        missingRequired.error,
        'Host receive review approval is required before uploading',
      );

      // 3. Create & approve session with folder override, rename, and conflict action
      const created = await manager.createPreflightSession({
        files: [
          { relativePath: 'report.pdf', size: 120 },
          { relativePath: 'notes.txt', size: 32 },
        ],
        sender: 'Pixel 9',
        deviceId: 'dev_helper_1',
        clientIp: '127.0.0.1',
        isHost: false,
        destinationDir: baseDir,
        requireReceiveReview: true,
      });
      assert.equal(created.ok, true);
      assert.equal(created.status, 'pending');

      const resolved = await manager.resolvePreflightSession({
        sessionId: created.sessionId,
        approved: true,
        destinationOverride: overrideDir,
        renames: { 'report.pdf': 'report_final.pdf' },
        conflictActions: { 'report.pdf': 'replace' },
      });
      assert.equal(resolved.ok, true);
      const token = resolved.transferToken;

      // 4. Header token resolves approved folder, rename, and conflict policy
      const headerVerified = verifyUploadPreflightRequest({
        req: {
          headers: peerHeaders('dev_helper_1', {
            'x-airbridge-preflight-token': token,
          }),
          socket: { remoteAddress: '127.0.0.1' },
        },
        uploadPreflightManager: manager,
        stateStore: makeStateStore({
          requireReceiveReview: true,
          collisionPolicy: 'skip',
        }),
        rawRelPath: 'report.pdf',
      });
      assert.equal(headerVerified.ok, true);
      assert.ok(headerVerified.session);
      assert.equal(
        headerVerified.uploadsRoot,
        fs.realpathSync.native(overrideDir),
      );
      assert.equal(headerVerified.relativePath, 'report_final.pdf');
      assert.equal(headerVerified.policy, 'overwrite');

      // 5. Body token resolves approved folder and falls back to stateStore collisionPolicy when file has no conflictAction
      const bodyVerified = verifyUploadPreflightRequest({
        req: {
          headers: peerHeaders('dev_helper_1'),
          body: { preflightToken: token },
          socket: { remoteAddress: '127.0.0.1' },
        },
        uploadPreflightManager: manager,
        stateStore: makeStateStore({
          requireReceiveReview: true,
          collisionPolicy: 'skip',
        }),
        rawRelPath: 'notes.txt',
      });
      assert.equal(bodyVerified.ok, true);
      assert.equal(
        bodyVerified.uploadsRoot,
        fs.realpathSync.native(overrideDir),
      );
      assert.equal(bodyVerified.relativePath, 'notes.txt');
      assert.equal(bodyVerified.policy, 'skip');

      // 6. Cross-client simulated peer cannot reuse another client's token -> 403
      const wrongPeer = verifyUploadPreflightRequest({
        req: {
          headers: peerHeaders('dev_helper_other', {
            'x-airbridge-preflight-token': token,
          }),
          socket: { remoteAddress: '127.0.0.1' },
        },
        uploadPreflightManager: manager,
        stateStore: makeStateStore({
          requireReceiveReview: true,
          collisionPolicy: 'auto_suffix',
        }),
        rawRelPath: 'report.pdf',
      });
      assert.equal(wrongPeer.ok, false);
      assert.equal(wrongPeer.status, 403);
      assert.equal(
        wrongPeer.error,
        'Forbidden: preflight token belongs to another client',
      );

      // 7. Expired approved session -> 410
      await new Promise((resolve) => setTimeout(resolve, 110));
      const expiredRes = verifyUploadPreflightRequest({
        req: {
          headers: peerHeaders('dev_helper_1', {
            'x-airbridge-preflight-token': token,
          }),
          socket: { remoteAddress: '127.0.0.1' },
        },
        uploadPreflightManager: manager,
        stateStore: makeStateStore({
          requireReceiveReview: true,
          collisionPolicy: 'auto_suffix',
        }),
        rawRelPath: 'report.pdf',
      });
      assert.equal(expiredRes.ok, false);
      assert.equal(expiredRes.status, 410);
      assert.equal(expiredRes.error, 'Preflight transfer token has expired');
    } finally {
      manager.dispose();
    }
  });

  it('validatePreflightRename validates single-segment and multi-segment renames via shared rules', () => {
    assert.deepEqual(validatePreflightRename('report.pdf', 'report_v2.pdf'), {
      ok: true,
      relativePath: 'report_v2.pdf',
    });
    assert.deepEqual(validatePreflightRename('folder/old.txt', 'new.txt'), {
      ok: true,
      relativePath: 'folder/new.txt',
    });
    assert.deepEqual(
      validatePreflightRename('folder/old.txt', 'nested/sub/new.txt'),
      {
        ok: true,
        relativePath: 'nested/sub/new.txt',
      },
    );

    const invalidCases = [
      null,
      '',
      '   ',
      'a'.repeat(513),
      `${'a'.repeat(256)}/b.txt`,
      'a\\b.txt',
      'bad\0name.txt',
      'bad\x07name.txt',
      'nested/bad\x1f.txt',
      '.env',
      '.',
      '..',
      'nested/.hidden',
      '../escape.txt',
      '/abs/path.txt',
      'file.',
      'dir./file.txt',
      'dir /file.txt',
      'CON.txt',
      'nested/nul',
      'nested/COM1.pdf',
    ];
    for (const bad of invalidCases) {
      const res = validatePreflightRename('folder/old.txt', bad);
      assert.equal(
        res.ok,
        false,
        `Expected ${JSON.stringify(bad)} to be rejected`,
      );
      assert.equal(typeof res.error, 'string');
    }
  });

  it('previews live collisions on rename and folder override while keeping the session pending', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;
    const uploadsDir = serverModule.UPLOADS_DIR;
    const altDir = path.join(TEST_ROOT_DIR, 'preview_override_dir');
    const hiddenDir = path.join(TEST_ROOT_DIR, '.hidden_preview_dir');
    fs.mkdirSync(altDir, { recursive: true });
    fs.mkdirSync(hiddenDir, { recursive: true });

    // Default uploadsDir has preview_conflict.txt; altDir has preview_other.txt instead
    fs.writeFileSync(
      path.join(uploadsDir, 'preview_conflict.txt'),
      'existing_default',
    );
    fs.writeFileSync(path.join(altDir, 'preview_other.txt'), 'existing_alt');

    try {
      const preRes = await fetch(`${baseUrl}/api/upload-preflight`, {
        method: 'POST',
        headers: peerHeaders('dev_preview_1', {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          sender: 'MacBook Pro',
          files: [
            { relativePath: 'preview_conflict.txt', size: 120 },
            { relativePath: 'preview_other.txt', size: 240 },
          ],
        }),
      });
      assert.equal(preRes.status, 200);
      const preData = await preRes.json();
      assert.equal(preData.status, 'pending');
      assert.equal(preData.collisionCount, 1);
      const sessionId = preData.sessionId;

      // Non-host peer is forbidden from calling preview
      const peerPreview = await fetch(
        `${baseUrl}/api/upload-preflight/${sessionId}/preview`,
        {
          method: 'POST',
          headers: peerHeaders('dev_preview_1', {
            'Content-Type': 'application/json',
          }),
          body: JSON.stringify({}),
        },
      );
      assert.equal(peerPreview.status, 403);

      // Renaming colliding file clears the collision in default directory
      const renamePreviewRes = await fetch(
        `${baseUrl}/api/upload-preflight/${sessionId}/preview`,
        {
          method: 'POST',
          headers: hostHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            renames: { 'preview_conflict.txt': 'preview_conflict_v2.txt' },
          }),
        },
      );
      assert.equal(renamePreviewRes.status, 200);
      const renamePreview = await renamePreviewRes.json();
      assert.equal(renamePreview.success, true);
      assert.equal(renamePreview.collisionCount, 0);
      assert.equal(
        renamePreview.files.find(
          (f) => f.relativePath === 'preview_conflict.txt',
        ).hasCollision,
        false,
      );
      assert.equal(
        renamePreview.files.find((f) => f.relativePath === 'preview_other.txt')
          .hasCollision,
        false,
      );

      // Overriding save folder to altDir flips collision to preview_other.txt
      const folderPreviewRes = await fetch(
        `${baseUrl}/api/upload-preflight/${sessionId}/preview`,
        {
          method: 'POST',
          headers: hostHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            destinationOverride: altDir,
            renames: {},
          }),
        },
      );
      assert.equal(folderPreviewRes.status, 200);
      const folderPreview = await folderPreviewRes.json();
      assert.equal(folderPreview.success, true);
      assert.equal(folderPreview.collisionCount, 1);
      assert.equal(
        folderPreview.files.find(
          (f) => f.relativePath === 'preview_conflict.txt',
        ).hasCollision,
        false,
      );
      assert.equal(
        folderPreview.files.find((f) => f.relativePath === 'preview_other.txt')
          .hasCollision,
        true,
      );

      // Invalid destination override and invalid rename return 400 without resolving the session
      const badFolderRes = await fetch(
        `${baseUrl}/api/upload-preflight/${sessionId}/preview`,
        {
          method: 'POST',
          headers: hostHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ destinationOverride: hiddenDir }),
        },
      );
      assert.equal(badFolderRes.status, 400);

      const badRenameRes = await fetch(
        `${baseUrl}/api/upload-preflight/${sessionId}/preview`,
        {
          method: 'POST',
          headers: hostHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            renames: { 'preview_conflict.txt': '../escape.txt' },
          }),
        },
      );
      assert.equal(badRenameRes.status, 400);

      // Session is still pending and can be approved
      const statusBeforeApprove = await fetch(
        `${baseUrl}/api/upload-preflight/${sessionId}/status`,
        {
          headers: peerHeaders('dev_preview_1'),
        },
      );
      assert.equal(statusBeforeApprove.status, 200);
      const statusData = await statusBeforeApprove.json();
      assert.equal(statusData.status, 'pending');

      const approveRes = await fetch(
        `${baseUrl}/api/upload-preflight/${sessionId}/decision`,
        {
          method: 'POST',
          headers: hostHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ approved: true, destinationOverride: altDir }),
        },
      );
      assert.equal(approveRes.status, 200);

      // Previewing an already-approved session returns 409
      const afterApprovePreview = await fetch(
        `${baseUrl}/api/upload-preflight/${sessionId}/preview`,
        {
          method: 'POST',
          headers: hostHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({}),
        },
      );
      assert.equal(afterApprovePreview.status, 409);
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('includes disk capacity on HTTP 200 preflight and rejects oversized batches with HTTP 507', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

    try {
      // 1. Small batch returns HTTP 200 with freeDiskBytes and availableUploadBytes
      const okRes = await fetch(`${baseUrl}/api/upload-preflight`, {
        method: 'POST',
        headers: peerHeaders('dev_quota_1', {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          sender: 'Pixel 9',
          files: [{ relativePath: 'small_quota_check.txt', size: 1024 }],
        }),
      });
      assert.equal(okRes.status, 200);
      const okData = await okRes.json();
      assert.equal(okData.success, true);
      assert.equal(typeof okData.freeDiskBytes, 'number');
      assert.equal(typeof okData.availableUploadBytes, 'number');
      assert.ok(okData.freeDiskBytes >= okData.availableUploadBytes);

      // 2. Oversized multi-file batch exceeds availableUploadBytes and returns HTTP 507
      const partA = Math.floor(okData.availableUploadBytes / 2) + 1024 * 1024;
      const partB =
        Math.ceil(okData.availableUploadBytes / 2) + 2 * 1024 * 1024;
      const requiredBytes = partA + partB;

      const overRes = await fetch(`${baseUrl}/api/upload-preflight`, {
        method: 'POST',
        headers: peerHeaders('dev_quota_1', {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          sender: 'Pixel 9',
          files: [
            { relativePath: 'huge_part_a.bin', size: partA },
            { relativePath: 'huge_part_b.bin', size: partB },
          ],
        }),
      });
      assert.equal(overRes.status, 507);
      const overData = await overRes.json();
      assert.match(overData.error, /insufficient disk space/i);
      assert.equal(typeof overData.freeDiskBytes, 'number');
      assert.equal(typeof overData.availableUploadBytes, 'number');
      assert.equal(overData.requiredBytes, requiredBytes);
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('enforces approved manifest paths, sizes, and counts across /api/upload, /api/upload-snap, and /api/upload-parallel', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;
    const overrideDir = path.join(TEST_ROOT_DIR, 'scope_override_dir');
    fs.mkdirSync(overrideDir, { recursive: true });

    const uploadSnap = async (
      filename,
      content,
      { headers = {}, preflightToken = null } = {},
    ) => {
      const form = new FormData();
      form.append(
        'file',
        new Blob([content], { type: 'image/jpeg' }),
        filename,
      );
      const mergedHeaders = { ...headers };
      if (preflightToken) {
        mergedHeaders['x-airbridge-preflight-token'] = preflightToken;
      }
      return fetch(`${baseUrl}/api/upload-snap`, {
        method: 'POST',
        headers: mergedHeaders,
        body: form,
      });
    };

    try {
      const toggleOn = await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ requireReceiveReview: true }),
      });
      assert.equal(toggleOn.status, 200);

      // 1. Approve a 1-file manifest (approved.txt, 12 bytes) with destinationOverride
      const preRes = await fetch(`${baseUrl}/api/upload-preflight`, {
        method: 'POST',
        headers: peerHeaders('dev_scope_1', {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          sender: 'Pixel 9',
          files: [{ relativePath: 'approved.txt', size: 12 }],
        }),
      });
      assert.equal(preRes.status, 200);
      const preData = await preRes.json();
      assert.equal(preData.status, 'pending');

      const approveRes = await fetch(
        `${baseUrl}/api/upload-preflight/${preData.sessionId}/decision`,
        {
          method: 'POST',
          headers: hostHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            approved: true,
            destinationOverride: overrideDir,
          }),
        },
      );
      assert.equal(approveRes.status, 200);
      const { transferToken } = await approveRes.json();
      assert.ok(transferToken);

      // Unapproved filename via /api/upload -> 403 and not written to disk
      const unapprovedStd = await uploadStandardFile(
        baseUrl,
        'unapproved-dir/unapproved-canary.txt',
        'x'.repeat(55),
        {
          headers: peerHeaders('dev_scope_1'),
          preflightToken: transferToken,
        },
      );
      assert.equal(unapprovedStd.status, 403);
      assert.equal(
        fs.existsSync(path.join(overrideDir, 'unapproved-dir')),
        false,
      );

      // Unapproved filename via /api/upload-snap -> 403 and not written to disk
      const unapprovedSnap = await uploadSnap(
        'unapproved-snap.jpg',
        'snap-bytes',
        {
          headers: peerHeaders('dev_scope_1'),
          preflightToken: transferToken,
        },
      );
      assert.equal(unapprovedSnap.status, 403);
      assert.equal(
        fs.existsSync(path.join(overrideDir, 'unapproved-snap.jpg')),
        false,
      );

      // Unapproved filename via /api/upload-parallel -> 403 and not written to disk
      const unapprovedPar = await uploadParallelChunk(baseUrl, {
        fileId: 'scope_unapproved_par_1',
        relativePath: 'extra-parallel-canary.txt',
        payload: 'y'.repeat(34),
        headers: peerHeaders('dev_scope_1'),
        preflightToken: transferToken,
      });
      assert.equal(unapprovedPar.status, 403);
      assert.equal(
        fs.existsSync(path.join(overrideDir, 'extra-parallel-canary.txt')),
        false,
      );

      // Oversized payload for approved.txt via /api/upload -> 403, unlinked, and slot released
      const oversizedStd = await uploadStandardFile(
        baseUrl,
        'approved.txt',
        'this payload is way too big!',
        {
          headers: peerHeaders('dev_scope_1'),
          preflightToken: transferToken,
        },
      );
      assert.equal(oversizedStd.status, 403);
      assert.equal(
        fs.existsSync(path.join(overrideDir, 'approved.txt')),
        false,
      );

      // Oversized payload for approved.txt via /api/upload-snap -> 403, unlinked, and slot released
      const oversizedSnap = await uploadSnap(
        'approved.txt',
        'this snap payload is way too big!',
        {
          headers: peerHeaders('dev_scope_1'),
          preflightToken: transferToken,
        },
      );
      assert.equal(oversizedSnap.status, 403);
      assert.equal(
        fs.existsSync(path.join(overrideDir, 'approved.txt')),
        false,
      );

      // Oversized payload for approved.txt via /api/upload-parallel -> 403, nothing written, slot released
      const oversizedPar = await uploadParallelChunk(baseUrl, {
        fileId: 'scope_oversized_par_1',
        relativePath: 'approved.txt',
        payload: 'z'.repeat(34),
        headers: peerHeaders('dev_scope_1'),
        preflightToken: transferToken,
      });
      assert.equal(oversizedPar.status, 403);
      assert.equal(
        fs.existsSync(path.join(overrideDir, 'approved.txt')),
        false,
      );

      // Valid approved upload succeeds (12 bytes) -> 200
      const validStd = await uploadStandardFile(
        baseUrl,
        'approved.txt',
        'hello world!',
        {
          headers: peerHeaders('dev_scope_1'),
          preflightToken: transferToken,
        },
      );
      assert.equal(validStd.status, 200);
      assert.equal(
        fs.readFileSync(path.join(overrideDir, 'approved.txt'), 'utf8'),
        'hello world!',
      );

      // Extra repeated uploads with the exhausted 1-file token -> 403 across all upload endpoints
      const extraStd = await uploadStandardFile(
        baseUrl,
        'approved.txt',
        'hello world!',
        {
          headers: peerHeaders('dev_scope_1'),
          preflightToken: transferToken,
        },
      );
      assert.equal(extraStd.status, 403);

      const extraSnap = await uploadSnap('approved.txt', 'hello world!', {
        headers: peerHeaders('dev_scope_1'),
        preflightToken: transferToken,
      });
      assert.equal(extraSnap.status, 403);

      const extraPar = await uploadParallelChunk(baseUrl, {
        fileId: 'scope_extra_par_1',
        relativePath: 'approved.txt',
        payload: 'hello world!',
        headers: peerHeaders('dev_scope_1'),
        preflightToken: transferToken,
      });
      assert.equal(extraPar.status, 403);

      // 2. Approved /api/upload-snap consumes its 1-file token and rejects repeats
      const snapPreRes = await fetch(`${baseUrl}/api/upload-preflight`, {
        method: 'POST',
        headers: peerHeaders('dev_scope_snap', {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          sender: 'iPhone',
          files: [{ relativePath: 'camera_snap.jpg', size: 12 }],
        }),
      });
      assert.equal(snapPreRes.status, 200);
      const snapPreData = await snapPreRes.json();
      const snapApproveRes = await fetch(
        `${baseUrl}/api/upload-preflight/${snapPreData.sessionId}/decision`,
        {
          method: 'POST',
          headers: hostHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            approved: true,
            destinationOverride: overrideDir,
          }),
        },
      );
      assert.equal(snapApproveRes.status, 200);
      const { transferToken: snapToken } = await snapApproveRes.json();

      const validSnap = await uploadSnap('camera_snap.jpg', 'jpeg-payload', {
        headers: peerHeaders('dev_scope_snap'),
        preflightToken: snapToken,
      });
      assert.equal(validSnap.status, 200);
      assert.equal(
        fs.readFileSync(path.join(overrideDir, 'camera_snap.jpg'), 'utf8'),
        'jpeg-payload',
      );

      const repeatSnap = await uploadSnap('camera_snap.jpg', 'jpeg-payload', {
        headers: peerHeaders('dev_scope_snap'),
        preflightToken: snapToken,
      });
      assert.equal(repeatSnap.status, 403);
    } finally {
      await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ requireReceiveReview: false }),
      });
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('reuses parallel upload slot on chunk retries, releases slot on abort, and enforces duplicate manifest counts', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;
    const overrideDir = path.join(TEST_ROOT_DIR, 'scope_parallel_dup_dir');
    fs.mkdirSync(overrideDir, { recursive: true });

    try {
      const toggleOn = await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ requireReceiveReview: true }),
      });
      assert.equal(toggleOn.status, 200);

      // 1. Parallel chunk retry + abort release + exhaustion
      const parPreRes = await fetch(`${baseUrl}/api/upload-preflight`, {
        method: 'POST',
        headers: peerHeaders('dev_scope_par', {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          sender: 'Pixel 9',
          files: [{ relativePath: 'chunked.bin', size: 10 }],
        }),
      });
      assert.equal(parPreRes.status, 200);
      const parPreData = await parPreRes.json();

      const parApproveRes = await fetch(
        `${baseUrl}/api/upload-preflight/${parPreData.sessionId}/decision`,
        {
          method: 'POST',
          headers: hostHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            approved: true,
            destinationOverride: overrideDir,
          }),
        },
      );
      assert.equal(parApproveRes.status, 200);
      const { transferToken: parToken } = await parApproveRes.json();

      // Chunk 0 of 2
      const chunk0 = await uploadParallelChunk(baseUrl, {
        fileId: 'scope_par_retry_1',
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 5,
        fileSize: 10,
        relativePath: 'chunked.bin',
        payload: 'abcde',
        headers: peerHeaders('dev_scope_par'),
        preflightToken: parToken,
      });
      assert.equal(chunk0.status, 200);

      // Retry chunk 0 with same fileId reuses existing reservation
      const chunk0Retry = await uploadParallelChunk(baseUrl, {
        fileId: 'scope_par_retry_1',
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 5,
        fileSize: 10,
        relativePath: 'chunked.bin',
        payload: 'abcde',
        headers: peerHeaders('dev_scope_par'),
        preflightToken: parToken,
      });
      assert.equal(chunk0Retry.status, 200);

      // A different fileId cannot consume a second slot while the first is active
      const concurrentSecond = await uploadParallelChunk(baseUrl, {
        fileId: 'scope_par_extra_active',
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 5,
        fileSize: 10,
        relativePath: 'chunked.bin',
        payload: 'abcde',
        headers: peerHeaders('dev_scope_par'),
        preflightToken: parToken,
      });
      assert.equal(concurrentSecond.status, 403);

      // Abort the first transfer -> releases the manifest slot
      const abortRes = await fetch(`${baseUrl}/api/upload-parallel/abort`, {
        method: 'POST',
        headers: peerHeaders('dev_scope_par', {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({ fileId: 'scope_par_retry_1' }),
      });
      assert.equal(abortRes.status, 200);

      // Now a new transfer can claim the released slot and complete
      const freshChunk0 = await uploadParallelChunk(baseUrl, {
        fileId: 'scope_par_retry_2',
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 5,
        fileSize: 10,
        relativePath: 'chunked.bin',
        payload: '12345',
        headers: peerHeaders('dev_scope_par'),
        preflightToken: parToken,
      });
      assert.equal(freshChunk0.status, 200);

      const freshChunk1 = await uploadParallelChunk(baseUrl, {
        fileId: 'scope_par_retry_2',
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 5,
        fileSize: 10,
        relativePath: 'chunked.bin',
        payload: '67890',
        headers: peerHeaders('dev_scope_par'),
        preflightToken: parToken,
      });
      assert.equal(freshChunk1.status, 200);
      assert.equal(
        fs.readFileSync(path.join(overrideDir, 'chunked.bin'), 'utf8'),
        '1234567890',
      );

      // Extra parallel upload after completion -> 403
      const afterComplete = await uploadParallelChunk(baseUrl, {
        fileId: 'scope_par_after_done',
        chunkIndex: 0,
        totalChunks: 1,
        chunkSize: 10,
        fileSize: 10,
        relativePath: 'chunked.bin',
        payload: '1234567890',
        headers: peerHeaders('dev_scope_par'),
        preflightToken: parToken,
      });
      assert.equal(afterComplete.status, 403);

      // 2. Duplicate filenames in a multi-file manifest allow the exact approved count
      const dupPreRes = await fetch(`${baseUrl}/api/upload-preflight`, {
        method: 'POST',
        headers: peerHeaders('dev_scope_dup', {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          sender: 'Pixel 9',
          files: [
            { relativePath: 'dup_item.txt', size: 6 },
            { relativePath: 'dup_item.txt', size: 12 },
          ],
        }),
      });
      assert.equal(dupPreRes.status, 200);
      const dupPreData = await dupPreRes.json();

      const dupApproveRes = await fetch(
        `${baseUrl}/api/upload-preflight/${dupPreData.sessionId}/decision`,
        {
          method: 'POST',
          headers: hostHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            approved: true,
            destinationOverride: overrideDir,
            conflictActions: { 'dup_item.txt': 'keep_both' },
          }),
        },
      );
      assert.equal(dupApproveRes.status, 200);
      const { transferToken: dupToken } = await dupApproveRes.json();

      const dupUpload1 = await uploadStandardFile(
        baseUrl,
        'dup_item.txt',
        'first!',
        {
          headers: peerHeaders('dev_scope_dup'),
          preflightToken: dupToken,
        },
      );
      assert.equal(dupUpload1.status, 200);

      const dupUpload2 = await uploadStandardFile(
        baseUrl,
        'dup_item.txt',
        'second_entry',
        {
          headers: peerHeaders('dev_scope_dup'),
          preflightToken: dupToken,
        },
      );
      assert.equal(dupUpload2.status, 200);

      // 3rd upload exceeds the 2 approved duplicate slots -> 403
      const dupUpload3 = await uploadStandardFile(
        baseUrl,
        'dup_item.txt',
        'third!',
        {
          headers: peerHeaders('dev_scope_dup'),
          preflightToken: dupToken,
        },
      );
      assert.equal(dupUpload3.status, 403);
    } finally {
      await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ requireReceiveReview: false }),
      });
      await new Promise((resolve) => testServer.close(resolve));
    }
  });
});
