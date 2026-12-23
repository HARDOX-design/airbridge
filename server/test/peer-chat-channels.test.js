const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-peer-chat-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { server, stateStore, BOOT_HOST_SECRET } = require('../index');
const { issueDeviceToken } = require('../middleware/auth');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function closeSocket(ws) {
  return new Promise((resolve) => {
    if (!ws || ws.readyState === WebSocket.CLOSED) return resolve();
    ws.once('close', () => resolve());
    ws.close();
  });
}

function connectClient(url, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    const messages = [];
    let resolved = false;

    const timer = setTimeout(() => {
      if (!resolved) {
        ws.terminate();
        reject(new Error('Timed out waiting for init message'));
      }
    }, 5000);

    ws.on('message', (raw) => {
      const parsed = JSON.parse(raw.toString());
      messages.push(parsed);
      if (!resolved && parsed.type === 'init') {
        resolved = true;
        clearTimeout(timer);
        resolve({ ws, init: parsed, messages });
      }
    });

    ws.once('error', (err) => {
      if (!resolved) {
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

function waitForMessage(messages, ws, predicate, timeoutMs = 3000) {
  const existing = messages.find(predicate);
  if (existing) return Promise.resolve(existing);

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error('Timed out waiting for matching WebSocket message'));
    }, timeoutMs);

    function onMsg(raw) {
      const parsed = JSON.parse(raw.toString());
      if (predicate(parsed)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(parsed);
      }
    }

    ws.on('message', onMsg);
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Peer chat 1:1 direct messages and room broadcast channels', () => {
  it('routes 1:1 DMs only to sender and recipient, filters init and GET /api/chat, rejects offline targets, and clears broadcast cleanly', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}`;

    const state = stateStore.getState();
    const prevEnabled = state.officeSecurity.enabled;
    const prevChat = [...state.chatHistory];
    state.officeSecurity.enabled = false;
    state.chatHistory = [];

    const sockets = [];
    try {
      const peerAId = 'peer-alice-1';
      const peerBId = 'peer-bob-2';
      const peerCId = 'peer-carol-3';
      const hostId = 'host-mac-0';

      const peerAToken = issueDeviceToken(peerAId, '127.0.0.1');
      const peerBToken = issueDeviceToken(peerBId, '127.0.0.1');
      const peerCToken = issueDeviceToken(peerCId, '127.0.0.1');

      const host = await connectClient(
        `${wsBase}/?deviceId=${hostId}&name=HostMac`,
        {
          headers: { origin: baseUrl },
        },
      );
      sockets.push(host.ws);

      const peerA = await connectClient(
        `${wsBase}/?deviceId=${peerAId}&name=AlicePhone`,
        {
          headers: {
            origin: baseUrl,
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-device-token': peerAToken,
          },
        },
      );
      sockets.push(peerA.ws);

      const peerB = await connectClient(
        `${wsBase}/?deviceId=${peerBId}&name=BobLaptop`,
        {
          headers: {
            origin: baseUrl,
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-device-token': peerBToken,
          },
        },
      );
      sockets.push(peerB.ws);

      const peerC = await connectClient(
        `${wsBase}/?deviceId=${peerCId}&name=CarolTablet`,
        {
          headers: {
            origin: baseUrl,
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-device-token': peerCToken,
          },
        },
      );
      sockets.push(peerC.ws);

      // 1. Room broadcast reaches everyone
      const broadcastId = 'msg_broadcast_1';
      peerA.ws.send(
        JSON.stringify({
          type: 'send_message',
          payload: { id: broadcastId, text: 'Hello room!', from: 'AlicePhone' },
        }),
      );

      await Promise.all([
        waitForMessage(
          host.messages,
          host.ws,
          (m) => m.type === 'chat_message' && m.payload?.id === broadcastId,
        ),
        waitForMessage(
          peerA.messages,
          peerA.ws,
          (m) => m.type === 'chat_message' && m.payload?.id === broadcastId,
        ),
        waitForMessage(
          peerB.messages,
          peerB.ws,
          (m) => m.type === 'chat_message' && m.payload?.id === broadcastId,
        ),
        waitForMessage(
          peerC.messages,
          peerC.ws,
          (m) => m.type === 'chat_message' && m.payload?.id === broadcastId,
        ),
      ]);

      // 2. Private 1:1 DM from Alice to Bob reaches ONLY Alice and Bob (NOT Carol or Host)
      const dmId = 'msg_dm_alice_bob_1';
      peerA.ws.send(
        JSON.stringify({
          type: 'send_message',
          payload: {
            id: dmId,
            text: 'Wi-Fi password is Summit2026!',
            from: 'AlicePhone',
            targetId: peerBId,
            targetName: 'BobLaptop',
          },
        }),
      );

      const [aliceDm, bobDm] = await Promise.all([
        waitForMessage(
          peerA.messages,
          peerA.ws,
          (m) => m.type === 'chat_message' && m.payload?.id === dmId,
        ),
        waitForMessage(
          peerB.messages,
          peerB.ws,
          (m) => m.type === 'chat_message' && m.payload?.id === dmId,
        ),
      ]);
      assert.equal(aliceDm.payload.targetId, peerBId);
      assert.equal(bobDm.payload.targetId, peerBId);
      assert.equal(bobDm.payload.fromId, peerAId);

      await delay(150);
      assert.equal(
        peerC.messages.some(
          (m) => m.type === 'chat_message' && m.payload?.id === dmId,
        ),
        false,
        'Third-party peer Carol must not receive Alice->Bob DM',
      );
      assert.equal(
        host.messages.some(
          (m) => m.type === 'chat_message' && m.payload?.id === dmId,
        ),
        false,
        'Third-party host must not receive Alice->Bob DM',
      );

      // 3. Reconnect as Carol (init hydration) must exclude Alice->Bob DM
      const peerCReload = await connectClient(
        `${wsBase}/?deviceId=${peerCId}&name=CarolTablet`,
        {
          headers: {
            origin: baseUrl,
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-device-token': peerCToken,
          },
        },
      );
      sockets.push(peerCReload.ws);
      assert.equal(
        peerCReload.init.chatHistory.some((m) => m.id === broadcastId),
        true,
        'Carol init should contain room broadcast',
      );
      assert.equal(
        peerCReload.init.chatHistory.some((m) => m.id === dmId),
        false,
        'Carol init must NOT contain Alice->Bob private DM',
      );

      // Reconnect as Bob (init hydration) SHOULD include Alice->Bob DM
      const peerBReload = await connectClient(
        `${wsBase}/?deviceId=${peerBId}&name=BobLaptop`,
        {
          headers: {
            origin: baseUrl,
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-device-token': peerBToken,
          },
        },
      );
      sockets.push(peerBReload.ws);
      assert.equal(
        peerBReload.init.chatHistory.some((m) => m.id === dmId),
        true,
        'Bob init should contain Alice->Bob private DM',
      );

      // 4. GET /api/chat filters private DMs per requesting clientId
      const carolApiRes = await fetch(`${baseUrl}/api/chat`, {
        headers: {
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-device-token': peerCToken,
        },
      });
      assert.equal(carolApiRes.status, 200);
      const carolApiData = await carolApiRes.json();
      assert.equal(
        carolApiData.messages.some((m) => m.id === broadcastId),
        true,
      );
      assert.equal(
        carolApiData.messages.some((m) => m.id === dmId),
        false,
      );

      const aliceApiRes = await fetch(`${baseUrl}/api/chat`, {
        headers: {
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-device-token': peerAToken,
        },
      });
      assert.equal(aliceApiRes.status, 200);
      const aliceApiData = await aliceApiRes.json();
      assert.equal(
        aliceApiData.messages.some((m) => m.id === broadcastId),
        true,
      );
      assert.equal(
        aliceApiData.messages.some((m) => m.id === dmId),
        true,
      );

      // 5. Sending to an offline target rejects with warning toast and does NOT broadcast
      const offlineMsgId = 'msg_dm_offline_1';
      peerA.ws.send(
        JSON.stringify({
          type: 'send_message',
          payload: {
            id: offlineMsgId,
            text: 'Secret for offline peer',
            from: 'AlicePhone',
            targetId: 'peer-offline-999',
            targetName: 'GhostDevice',
          },
        }),
      );

      const [offlineRejection, offlineToast] = await Promise.all([
        waitForMessage(
          peerA.messages,
          peerA.ws,
          (m) => m.type === 'chat_message_rejected' && m.id === offlineMsgId,
        ),
        waitForMessage(
          peerA.messages,
          peerA.ws,
          (m) =>
            m.type === 'toast' &&
            typeof m.message === 'string' &&
            m.message.includes('offline'),
        ),
      ]);
      assert.equal(offlineRejection.id, offlineMsgId);
      assert.equal(offlineRejection.targetId, 'peer-offline-999');
      assert.equal(offlineRejection.targetName, 'GhostDevice');
      assert.equal(offlineRejection.reason, 'peer_offline');
      assert.equal(offlineToast.toastType, 'error');
      assert.equal(offlineToast.rejectedMessageId, offlineMsgId);
      await delay(150);
      assert.equal(
        peerB.messages.some(
          (m) => m.type === 'chat_message' && m.payload?.id === offlineMsgId,
        ),
        false,
        'Offline DM must never fall back to room broadcast',
      );
      assert.equal(
        stateStore.getState().chatHistory.some((m) => m.id === offlineMsgId),
        false,
        'Offline DM must not be persisted',
      );

      // 6. Host POST /api/chat/clear clears room broadcast messages without leaking private DMs
      const clearRes = await fetch(`${baseUrl}/api/chat/clear`, {
        method: 'POST',
        headers: {
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
      });
      assert.equal(clearRes.status, 200);

      await waitForMessage(
        peerC.messages,
        peerC.ws,
        (m) => m.type === 'chat_cleared' && m.scope === 'broadcast',
      );

      const carolAfterClear = await (
        await fetch(`${baseUrl}/api/chat`, {
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-device-token': peerCToken,
          },
        })
      ).json();
      assert.equal(carolAfterClear.messages.length, 0);

      const aliceAfterClear = await (
        await fetch(`${baseUrl}/api/chat`, {
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-device-token': peerAToken,
          },
        })
      ).json();
      assert.equal(
        aliceAfterClear.messages.some((m) => m.id === broadcastId),
        false,
      );
      assert.equal(
        aliceAfterClear.messages.some((m) => m.id === dmId),
        true,
      );
    } finally {
      await Promise.all(sockets.map(closeSocket));
      state.officeSecurity.enabled = prevEnabled;
      state.chatHistory = prevChat;
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('persists multiline and attachment-only chat messages, sanitizes unsafe paths, and scopes DM attachment downloads to sender and recipient', async () => {
    const { sanitizeChatAttachments } = require('../routes/chat');

    // Unit-check attachment sanitization
    const sanitized = sanitizeChatAttachments([
      {
        name: 'Q4-Design-Specs.pdf',
        relativePath: 'Q4-Design-Specs.pdf',
        path: 'javascript:alert(1)',
        size: 2048,
        mimetype: 'application/pdf',
      },
      { name: 'evil.txt', relativePath: '../etc/passwd', size: 10 },
      { name: '.env', relativePath: '.env', size: 50 },
    ]);
    assert.equal(sanitized.length, 1);
    assert.equal(sanitized[0].path, '/api/files/Q4-Design-Specs.pdf');
    assert.equal(sanitized[0].size, 2048);

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}`;

    const state = stateStore.getState();
    const prevEnabled = state.officeSecurity.enabled;
    const prevChat = [...state.chatHistory];
    state.officeSecurity.enabled = false;
    state.chatHistory = [];

    const sockets = [];
    try {
      const peerAId = 'peer-attach-alice';
      const peerBId = 'peer-attach-bob';
      const peerCId = 'peer-attach-carol';

      const peerAToken = issueDeviceToken(peerAId, '127.0.0.1');
      const peerBToken = issueDeviceToken(peerBId, '127.0.0.1');
      const peerCToken = issueDeviceToken(peerCId, '127.0.0.1');

      const peerA = await connectClient(
        `${wsBase}/?deviceId=${peerAId}&name=AlicePhone`,
        {
          headers: {
            origin: baseUrl,
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-device-token': peerAToken,
          },
        },
      );
      sockets.push(peerA.ws);

      const peerB = await connectClient(
        `${wsBase}/?deviceId=${peerBId}&name=BobLaptop`,
        {
          headers: {
            origin: baseUrl,
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-device-token': peerBToken,
          },
        },
      );
      sockets.push(peerB.ws);

      const peerC = await connectClient(
        `${wsBase}/?deviceId=${peerCId}&name=CarolTablet`,
        {
          headers: {
            origin: baseUrl,
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-device-token': peerCToken,
          },
        },
      );
      sockets.push(peerC.ws);

      // 1. Peer A uploads a DM attachment targeted strictly to Peer B
      const form = new FormData();
      form.append('sender', 'AlicePhone');
      form.append('recipients', JSON.stringify([peerBId]));
      form.append(
        'files',
        new Blob(['%PDF-1.4 dm spec sheet'], { type: 'application/pdf' }),
        'dm-spec-sheet.pdf',
      );
      const uploadRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: {
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-device-token': peerAToken,
        },
        body: form,
      });
      assert.equal(uploadRes.status, 200);
      const uploadData = await uploadRes.json();
      assert.equal(uploadData.files.length, 1);
      const uploadedFile = uploadData.files[0];

      // Verify targeted metadata locks recipientIds strictly to [peerBId]
      const targetMeta = stateStore.getTargetedFile(uploadedFile.relativePath);
      assert.deepEqual(targetMeta.recipientIds, [peerBId]);
      assert.equal(targetMeta.senderId, peerAId);

      // Verify Peer A (sender) and Peer B (recipient) can download, while Peer C gets 403
      const dlA = await fetch(`${baseUrl}${uploadedFile.path}`, {
        headers: {
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-device-token': peerAToken,
        },
      });
      assert.equal(dlA.status, 200);

      const dlB = await fetch(`${baseUrl}${uploadedFile.path}`, {
        headers: {
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-device-token': peerBToken,
        },
      });
      assert.equal(dlB.status, 200);

      const dlC = await fetch(`${baseUrl}${uploadedFile.path}`, {
        headers: {
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-device-token': peerCToken,
        },
      });
      assert.equal(dlC.status, 403);

      // 2. Peer A sends multiline DM with attachment to Peer B
      const dmAttachId = 'msg-dm-attach-1';
      peerA.ws.send(
        JSON.stringify({
          type: 'send_message',
          payload: {
            id: dmAttachId,
            text: 'Line 1: Spec sheet attached.\nLine 2: Let me know what you think.',
            targetId: peerBId,
            targetName: 'BobLaptop',
            attachments: [
              {
                name: uploadedFile.name,
                relativePath: uploadedFile.relativePath,
                path: uploadedFile.path,
                size: uploadedFile.size,
                mimetype: uploadedFile.mimetype,
                uploadedAt: uploadedFile.uploadedAt,
              },
            ],
          },
        }),
      );

      const [aliceEcho, bobReceived] = await Promise.all([
        waitForMessage(
          peerA.messages,
          peerA.ws,
          (m) => m.type === 'chat_message' && m.payload?.id === dmAttachId,
        ),
        waitForMessage(
          peerB.messages,
          peerB.ws,
          (m) => m.type === 'chat_message' && m.payload?.id === dmAttachId,
        ),
      ]);
      assert.equal(
        aliceEcho.payload.text,
        'Line 1: Spec sheet attached.\nLine 2: Let me know what you think.',
      );
      assert.equal(bobReceived.payload.attachments.length, 1);
      assert.equal(bobReceived.payload.attachments[0].name, uploadedFile.name);

      // 3. Peer A sends attachment-only message in Room Broadcast
      const broadcastAttachId = 'msg-broadcast-attach-only-1';
      peerA.ws.send(
        JSON.stringify({
          type: 'send_message',
          payload: {
            id: broadcastAttachId,
            text: '',
            attachments: [
              {
                name: 'notes.txt',
                relativePath: 'notes.txt',
                path: '/api/files/notes.txt',
                size: 42,
                mimetype: 'text/plain',
              },
            ],
          },
        }),
      );

      const carolBroadcast = await waitForMessage(
        peerC.messages,
        peerC.ws,
        (m) => m.type === 'chat_message' && m.payload?.id === broadcastAttachId,
      );
      assert.equal(carolBroadcast.payload.text, '');
      assert.equal(carolBroadcast.payload.attachments.length, 1);
      assert.equal(carolBroadcast.payload.attachments[0].name, 'notes.txt');

      // 4. GET /api/chat returns DM attachment to Bob and Alice, but NOT Carol
      const bobHistory = await (
        await fetch(`${baseUrl}/api/chat`, {
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-device-token': peerBToken,
          },
        })
      ).json();
      const bobDmMsg = bobHistory.messages.find((m) => m.id === dmAttachId);
      assert.ok(bobDmMsg);
      assert.equal(bobDmMsg.attachments.length, 1);

      const carolHistory = await (
        await fetch(`${baseUrl}/api/chat`, {
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-device-token': peerCToken,
          },
        })
      ).json();
      assert.equal(
        carolHistory.messages.some((m) => m.id === dmAttachId),
        false,
        'Carol must never see Alice/Bob DM attachment metadata',
      );
      assert.equal(
        carolHistory.messages.some((m) => m.id === broadcastAttachId),
        true,
      );
    } finally {
      await Promise.all(sockets.map(closeSocket));
      state.officeSecurity.enabled = prevEnabled;
      state.chatHistory = prevChat;
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
