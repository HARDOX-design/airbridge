const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-broadcast-ser-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
const DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = DATA_DIR;

const { server, stateStore, broadcastFilesUploaded } = require('../index');
const flushUploadBatches = broadcastFilesUploaded.flushBatches;
const { StateStore } = require('../lib/stateStore');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function makeMockClient({
  readyState = WebSocket.OPEN,
  isHost = false,
  isAuthenticated = false,
} = {}) {
  const sent = [];
  return {
    readyState,
    isHost,
    isAuthenticated,
    sent,
    send(payload) {
      sent.push(payload);
    },
  };
}

function makeSampleFiles(count, prefix = 'file') {
  const files = [];
  for (let i = 0; i < count; i++) {
    const name = `${prefix}_${i}.bin`;
    files.push({
      name,
      originalName: name,
      relativePath: `folder/${name}`,
      folder: 'folder',
      path: `/api/files/folder/${name}`,
      size: 1024 + i,
      targeted: false,
    });
  }
  return files;
}

function legacyFlushUploadBatches(
  batches,
  { clients, connectedClients, stateStore: store, now },
) {
  const state = store.getState ? store.getState() : {};
  const isSecEnabled = Boolean(state?.officeSecurity?.enabled);

  for (const batchEntry of batches) {
    for (const clientWs of clients) {
      if (clientWs.readyState !== WebSocket.OPEN) continue;
      if (isSecEnabled && !clientWs.isAuthenticated && !clientWs.isHost)
        continue;

      const info = connectedClients.get(clientWs);
      const visibleFiles = clientWs.isHost
        ? batchEntry.files
        : batchEntry.files.filter((file) => {
            const fileKey =
              typeof file.relativePath === 'string' &&
              file.relativePath.length > 0
                ? file.relativePath
                : file.name;
            const normalizedKey = store.normalizeTargetedKey
              ? store.normalizeTargetedKey(fileKey)
              : fileKey;
            const targetInfo =
              normalizedKey && store.getTargetedFile
                ? store.getTargetedFile(normalizedKey)
                : null;
            if (!targetInfo) return true;
            if (targetInfo.expiresAt && now > targetInfo.expiresAt)
              return false;
            if (
              targetInfo.maxDownloads &&
              targetInfo.downloadCount >= targetInfo.maxDownloads
            )
              return false;
            if (
              Array.isArray(targetInfo.recipientIds) &&
              targetInfo.recipientIds.length > 0
            ) {
              return Boolean(
                info?.id && targetInfo.recipientIds.includes(info.id),
              );
            }
            return true;
          });

      if (visibleFiles.length > 0) {
        const isSelfUpload = Boolean(
          batchEntry.senderDeviceId &&
          info?.id &&
          info.id === batchEntry.senderDeviceId,
        );
        clientWs.send(
          JSON.stringify({
            type: 'files_uploaded',
            files: visibleFiles,
            sender: batchEntry.sender,
            senderDeviceId: batchEntry.senderDeviceId,
            isSelfUpload,
          }),
        );
      }
    }
  }
}

function createTempStore(caseInsensitive = true) {
  const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'store-'));
  return new StateStore({ appDataDir: dir, caseInsensitive });
}

describe('StateStore.getTargetedFile empty-map guard', () => {
  it('returns null without invoking normalizeTargetedKey when targetedFiles is empty', () => {
    const store = createTempStore(true);
    let normalizeCalls = 0;
    const origNormalize = store.normalizeTargetedKey.bind(store);
    store.normalizeTargetedKey = (filename) => {
      normalizeCalls += 1;
      return origNormalize(filename);
    };

    assert.equal(store.targetedFiles.size, 0);
    assert.equal(store.getTargetedFile('docs/Café_Report.pdf'), null);
    assert.equal(store.getTargetedFile('anything.txt'), null);
    assert.equal(normalizeCalls, 0);

    // Once a targeted entry exists, lookup normalizes once and returns metadata
    store.setTargetedFile('docs/Café_Report.pdf', { recipientIds: ['dev_1'] });
    normalizeCalls = 0;
    const found = store.getTargetedFile('DOCS/café_report.pdf');
    assert.deepEqual(found, { recipientIds: ['dev_1'] });
    assert.equal(normalizeCalls, 1);
  });
});

describe('flushUploadBatches pre-classification and serialized frame caching', () => {
  it('runs JSON.stringify at most twice for 50 untargeted peers and normalizeTargetedKey zero times when targetedFiles is empty', () => {
    const store = createTempStore(true);
    let normalizeCalls = 0;
    const origNormalize = store.normalizeTargetedKey.bind(store);
    store.normalizeTargetedKey = (filename) => {
      normalizeCalls += 1;
      return origNormalize(filename);
    };

    const files = makeSampleFiles(20, 'untargeted');
    const batch = {
      files,
      sender: 'Sender Phone',
      senderDeviceId: 'dev_peer_0',
    };

    const clients = new Set();
    const connectedClients = new Map();
    const legacyClients = new Set();
    const legacyConnected = new Map();

    // 1 host + 49 non-host peers (dev_peer_0 is the uploader)
    for (let i = 0; i < 50; i++) {
      const isHost = i === 49;
      const info = {
        id: isHost ? 'dev_host' : `dev_peer_${i}`,
        name: `Peer ${i}`,
      };
      const c = makeMockClient({ isHost, isAuthenticated: true });
      clients.add(c);
      connectedClients.set(c, info);

      const lc = makeMockClient({ isHost, isAuthenticated: true });
      legacyClients.add(lc);
      legacyConnected.set(lc, info);
    }

    let stringifyCalls = 0;
    const origStringify = JSON.stringify;
    JSON.stringify = (...args) => {
      stringifyCalls += 1;
      return origStringify(...args);
    };

    try {
      flushUploadBatches([batch], {
        clients,
        connectedClients,
        stateStore: store,
      });
    } finally {
      JSON.stringify = origStringify;
    }

    assert.equal(
      normalizeCalls,
      0,
      'normalizeTargetedKey should not run when targetedFiles is empty',
    );
    assert.ok(
      stringifyCalls <= 2,
      `Expected at most 2 JSON.stringify calls, got ${stringifyCalls}`,
    );
    assert.equal(
      stringifyCalls,
      2,
      'Expected exactly 2 JSON.stringify calls (self + non-self)',
    );

    // Verify byte-identical JSON output against legacy behavior
    legacyFlushUploadBatches([batch], {
      clients: legacyClients,
      connectedClients: legacyConnected,
      stateStore: store,
      now: Date.now(),
    });

    const newArr = Array.from(clients);
    const oldArr = Array.from(legacyClients);
    for (let i = 0; i < newArr.length; i++) {
      assert.deepEqual(
        newArr[i].sent,
        oldArr[i].sent,
        `Byte-identical frame mismatch for client ${i}`,
      );
    }

    // Verify isSelfUpload flag on sender vs other peers
    assert.equal(JSON.parse(newArr[0].sent[0]).isSelfUpload, true);
    assert.equal(JSON.parse(newArr[1].sent[0]).isSelfUpload, false);
    assert.equal(JSON.parse(newArr[49].sent[0]).isSelfUpload, false);
  });

  it('preserves file order, visibility rules, expiration, exhaustion, and byte-identical JSON on mixed batches', () => {
    const store = createTempStore(true);
    const now = 1_700_000_000_000;

    const files = [
      { name: '0_public.txt', relativePath: '0_public.txt', size: 10 },
      { name: '1_for_a.txt', relativePath: 'sub/1_for_a.txt', size: 20 },
      { name: '2_expired.txt', relativePath: '2_expired.txt', size: 30 },
      { name: '3_for_ab.txt', relativePath: '3_for_ab.txt', size: 40 },
      { name: '4_exhausted.txt', relativePath: '4_exhausted.txt', size: 50 },
      { name: '5_public_end.txt', relativePath: '5_public_end.txt', size: 60 },
      {
        name: '6_empty_recipients.txt',
        relativePath: '6_empty_recipients.txt',
        size: 70,
      },
    ];

    store.setTargetedFile('sub/1_for_a.txt', {
      recipientIds: ['dev_a'],
      expiresAt: now + 60_000,
      maxDownloads: 5,
      downloadCount: 0,
    });
    store.setTargetedFile('2_expired.txt', {
      recipientIds: ['dev_a', 'dev_b'],
      expiresAt: now - 1,
      maxDownloads: 5,
      downloadCount: 0,
    });
    store.setTargetedFile('3_for_ab.txt', {
      recipientIds: ['dev_a', 'dev_b'],
      expiresAt: null,
      maxDownloads: 3,
      downloadCount: 1,
    });
    store.setTargetedFile('4_exhausted.txt', {
      recipientIds: ['dev_a'],
      expiresAt: null,
      maxDownloads: 2,
      downloadCount: 2,
    });
    store.setTargetedFile('6_empty_recipients.txt', {
      recipientIds: [],
      expiresAt: null,
      maxDownloads: 0,
      downloadCount: 0,
    });

    let normalizeCalls = 0;
    const origNormalize = store.normalizeTargetedKey.bind(store);
    store.normalizeTargetedKey = (filename) => {
      normalizeCalls += 1;
      return origNormalize(filename);
    };

    const batch = {
      files,
      sender: 'Device B',
      senderDeviceId: 'dev_b',
    };

    const specs = [
      { isHost: true, info: { id: 'dev_host' } },
      { isHost: false, info: { id: 'dev_a' } },
      { isHost: false, info: { id: 'dev_b' } },
      { isHost: false, info: { id: 'dev_other_1' } },
      { isHost: false, info: { id: 'dev_other_2' } },
      { isHost: false, info: undefined },
    ];

    const clients = new Set();
    const connectedClients = new Map();
    const legacyClients = new Set();
    const legacyConnected = new Map();

    for (const s of specs) {
      const c = makeMockClient({ isHost: s.isHost });
      clients.add(c);
      if (s.info) connectedClients.set(c, s.info);

      const lc = makeMockClient({ isHost: s.isHost });
      legacyClients.add(lc);
      if (s.info) legacyConnected.set(lc, s.info);
    }

    flushUploadBatches([batch], {
      clients,
      connectedClients,
      stateStore: store,
      now,
    });

    // Exactly 1 normalization per file (single pass, no duplicate normalization)
    assert.equal(normalizeCalls, files.length);

    legacyFlushUploadBatches([batch], {
      clients: legacyClients,
      connectedClients: legacyConnected,
      stateStore: store,
      now,
    });

    const newArr = Array.from(clients);
    const oldArr = Array.from(legacyClients);
    for (let i = 0; i < newArr.length; i++) {
      assert.deepEqual(
        newArr[i].sent,
        oldArr[i].sent,
        `Mismatch for client index ${i}`,
      );
    }

    // Host sees all 7 files
    const hostMsg = JSON.parse(newArr[0].sent[0]);
    assert.deepEqual(
      hostMsg.files.map((f) => f.name),
      files.map((f) => f.name),
    );
    assert.equal(hostMsg.isSelfUpload, false);

    // dev_a sees public + 1_for_a + 3_for_ab + 5_public_end + 6_empty_recipients in original order
    const devAMsg = JSON.parse(newArr[1].sent[0]);
    assert.deepEqual(
      devAMsg.files.map((f) => f.name),
      [
        '0_public.txt',
        '1_for_a.txt',
        '3_for_ab.txt',
        '5_public_end.txt',
        '6_empty_recipients.txt',
      ],
    );
    assert.equal(devAMsg.isSelfUpload, false);

    // dev_b sees public + 3_for_ab + 5_public_end + 6_empty_recipients with isSelfUpload: true
    const devBMsg = JSON.parse(newArr[2].sent[0]);
    assert.deepEqual(
      devBMsg.files.map((f) => f.name),
      [
        '0_public.txt',
        '3_for_ab.txt',
        '5_public_end.txt',
        '6_empty_recipients.txt',
      ],
    );
    assert.equal(devBMsg.isSelfUpload, true);

    // Untargeted peers share the exact same frame string reference
    assert.strictEqual(newArr[3].sent[0], newArr[4].sent[0]);
    assert.strictEqual(newArr[3].sent[0], newArr[5].sent[0]);
    const otherMsg = JSON.parse(newArr[3].sent[0]);
    assert.deepEqual(
      otherMsg.files.map((f) => f.name),
      ['0_public.txt', '5_public_end.txt', '6_empty_recipients.txt'],
    );
  });

  it('skips sending to non-hosts when all batch files are restricted to other recipients or expired', () => {
    const store = createTempStore(false);
    const now = 1_700_000_000_000;

    store.setTargetedFile('secret.txt', { recipientIds: ['dev_a'] });
    store.setTargetedFile('old.txt', {
      recipientIds: ['dev_b'],
      expiresAt: now - 10,
    });

    const batch = {
      files: [
        { name: 'secret.txt', relativePath: 'secret.txt' },
        { name: 'old.txt', relativePath: 'old.txt' },
      ],
      sender: 'Host',
      senderDeviceId: 'dev_host',
    };

    const host = makeMockClient({ isHost: true });
    const devA = makeMockClient({ isHost: false });
    const devB = makeMockClient({ isHost: false });
    const devC = makeMockClient({ isHost: false });

    const clients = new Set([host, devA, devB, devC]);
    const connectedClients = new Map([
      [host, { id: 'dev_host' }],
      [devA, { id: 'dev_a' }],
      [devB, { id: 'dev_b' }],
      [devC, { id: 'dev_c' }],
    ]);

    flushUploadBatches([batch], {
      clients,
      connectedClients,
      stateStore: store,
      now,
    });

    assert.equal(host.sent.length, 1);
    assert.equal(JSON.parse(host.sent[0]).files.length, 2);
    assert.equal(JSON.parse(host.sent[0]).isSelfUpload, true);

    assert.equal(devA.sent.length, 1);
    assert.deepEqual(
      JSON.parse(devA.sent[0]).files.map((f) => f.name),
      ['secret.txt'],
    );

    assert.equal(
      devB.sent.length,
      0,
      'Expired file should not be sent to dev_b',
    );
    assert.equal(
      devC.sent.length,
      0,
      'Untargeted peer should not receive an empty files_uploaded frame',
    );
  });

  it('enforces officeSecurity.enabled authentication filtering and skips serialization when no authorized open client exists', () => {
    const store = createTempStore(false);
    store.getState().officeSecurity.enabled = true;

    const batch = {
      files: makeSampleFiles(5, 'sec'),
      sender: 'Host',
      senderDeviceId: 'dev_host',
    };

    // Case 1: Only closed or unauthenticated non-host clients -> 0 JSON.stringify calls
    const closedHost = makeMockClient({
      readyState: WebSocket.CLOSED,
      isHost: true,
    });
    const unauthPeer = makeMockClient({
      readyState: WebSocket.OPEN,
      isHost: false,
      isAuthenticated: false,
    });
    const clients1 = new Set([closedHost, unauthPeer]);
    const connected1 = new Map([
      [closedHost, { id: 'dev_host' }],
      [unauthPeer, { id: 'dev_unauth' }],
    ]);

    let stringifyCalls = 0;
    const origStringify = JSON.stringify;
    JSON.stringify = (...args) => {
      stringifyCalls += 1;
      return origStringify(...args);
    };

    try {
      flushUploadBatches([batch], {
        clients: clients1,
        connectedClients: connected1,
        stateStore: store,
      });
    } finally {
      JSON.stringify = origStringify;
    }

    assert.equal(
      stringifyCalls,
      0,
      'No serialization should occur without open authorized clients',
    );
    assert.equal(closedHost.sent.length, 0);
    assert.equal(unauthPeer.sent.length, 0);

    // Case 2: Mix of host, authenticated peer, and unauthenticated peer
    const openHost = makeMockClient({
      readyState: WebSocket.OPEN,
      isHost: true,
      isAuthenticated: false,
    });
    const authPeer = makeMockClient({
      readyState: WebSocket.OPEN,
      isHost: false,
      isAuthenticated: true,
    });
    const clients2 = new Set([openHost, authPeer, unauthPeer]);
    const connected2 = new Map([
      [openHost, { id: 'dev_host' }],
      [authPeer, { id: 'dev_auth' }],
      [unauthPeer, { id: 'dev_unauth' }],
    ]);

    flushUploadBatches([batch], {
      clients: clients2,
      connectedClients: connected2,
      stateStore: store,
    });

    assert.equal(openHost.sent.length, 1);
    assert.equal(authPeer.sent.length, 1);
    assert.equal(unauthPeer.sent.length, 0);
  });

  it('falls back to single-pass classification for mocked stateStore without targetedFiles Map', () => {
    const mockedStore = {
      getState: () => ({ officeSecurity: { enabled: false } }),
      getTargetedFile: (key) => {
        if (key === 'private.pdf') {
          return { recipientIds: ['dev_vip'] };
        }
        return null;
      },
    };

    const batch = {
      files: [
        { name: 'public.pdf', relativePath: 'public.pdf' },
        { name: 'private.pdf', relativePath: 'private.pdf' },
      ],
      sender: 'Uploader',
      senderDeviceId: 'dev_uploader',
    };

    const vip = makeMockClient({ isHost: false });
    const guest = makeMockClient({ isHost: false });
    const clients = new Set([vip, guest]);
    const connectedClients = new Map([
      [vip, { id: 'dev_vip' }],
      [guest, { id: 'dev_guest' }],
    ]);

    flushUploadBatches([batch], {
      clients,
      connectedClients,
      stateStore: mockedStore,
    });

    assert.deepEqual(
      JSON.parse(vip.sent[0]).files.map((f) => f.name),
      ['public.pdf', 'private.pdf'],
    );
    assert.deepEqual(
      JSON.parse(guest.sent[0]).files.map((f) => f.name),
      ['public.pdf'],
    );
  });
});

describe('broadcastFilesUploaded end-to-end WebSocket delivery', () => {
  it('coalesces and delivers filtered upload frames over live WebSocket connections', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const connectPeer = (label) =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/?simulatePeer=1&name=${label}`,
        );
        const onMsg = (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'init') {
            ws.off('message', onMsg);
            resolve({ ws, clientId: msg.clientId });
          }
        };
        ws.on('message', onMsg);
        ws.once('error', reject);
      });

    const waitForFilesUploaded = (ws, timeoutMs = 4000) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          ws.off('message', onMsg);
          reject(new Error('Timed out waiting for files_uploaded'));
        }, timeoutMs);
        const onMsg = (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'files_uploaded') {
            clearTimeout(timer);
            ws.off('message', onMsg);
            resolve(msg);
          }
        };
        ws.on('message', onMsg);
      });

    const closeWs = (ws) =>
      new Promise((resolve) => {
        if (!ws || ws.readyState === WebSocket.CLOSED) return resolve();
        ws.once('close', resolve);
        ws.close();
      });

    let wsA = null;
    let wsB = null;
    try {
      const connA = await connectPeer('peer_a');
      const connB = await connectPeer('peer_b');
      wsA = connA.ws;
      wsB = connB.ws;

      stateStore.setTargetedFile('e2e_secret.txt', {
        recipientIds: [connA.clientId],
      });

      const pA = waitForFilesUploaded(wsA);
      const pB = waitForFilesUploaded(wsB);

      broadcastFilesUploaded(
        [
          { name: 'e2e_public.txt', relativePath: 'e2e_public.txt', size: 12 },
          { name: 'e2e_secret.txt', relativePath: 'e2e_secret.txt', size: 34 },
        ],
        'Peer A',
        connA.clientId,
      );

      const [msgA, msgB] = await Promise.all([pA, pB]);
      assert.deepEqual(
        msgA.files.map((f) => f.name),
        ['e2e_public.txt', 'e2e_secret.txt'],
      );
      assert.equal(msgA.isSelfUpload, true);

      assert.deepEqual(
        msgB.files.map((f) => f.name),
        ['e2e_public.txt'],
      );
      assert.equal(msgB.isSelfUpload, false);
    } finally {
      stateStore.targetedFiles.delete(
        stateStore.normalizeTargetedKey('e2e_secret.txt'),
      );
      await Promise.all([closeWs(wsA), closeWs(wsB)]);
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
