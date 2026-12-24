import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ROOM_BROADCAST_CHANNEL,
  isPrivateChatMessage,
  isOwnChatMessage,
  getMessageChannelId,
  filterMessagesForChannel,
  filterOutboxMessagesForChannel,
  getOfflineDmActivityIds,
  buildDmChannelList,
  resolveChatSenderLabel,
  type PendingOutboxMessage,
} from '../src/utils/chatChannels.ts';
import type { PeerPreference } from '../src/utils/peerPreferences.ts';
import {
  OUTBOX_LIMIT_PER_PEER,
  sanitizeChatMessages,
  sanitizeOutboxMessages,
} from '../src/utils/historyStore.ts';
import type { ChatMessage, ConnectedDevice } from '../src/hooks/useWebSocket.ts';

describe('chatChannels & historyStore target metadata', () => {
  const myId = 'device-me';
  const peerA = 'device-pixel';
  const peerB = 'device-macbook';

  const sampleMessages: ChatMessage[] = [
    {
      id: 'm1',
      text: 'Welcome to the room',
      from: 'MacBook',
      fromId: peerB,
      timestamp: 1000,
    },
    {
      id: 'm2',
      text: 'Private password for Pixel',
      from: 'Me',
      fromId: myId,
      targetId: peerA,
      targetName: 'Pixel 9 Pro',
      timestamp: 2000,
    },
    {
      id: 'm3',
      text: 'Got it, thanks!',
      from: 'Pixel 9 Pro',
      fromId: peerA,
      targetId: myId,
      targetName: 'Me',
      timestamp: 3000,
    },
    {
      id: 'm4',
      text: 'Secret for MacBook only',
      from: 'Me',
      fromId: myId,
      targetId: peerB,
      targetName: 'MacBook',
      timestamp: 4000,
    },
  ];

  it('classifies broadcast vs private messages and resolves channel IDs', () => {
    assert.equal(isPrivateChatMessage(sampleMessages[0]), false);
    assert.equal(isPrivateChatMessage(sampleMessages[1]), true);
    assert.equal(getMessageChannelId(sampleMessages[0], myId), ROOM_BROADCAST_CHANNEL);
    assert.equal(getMessageChannelId(sampleMessages[1], myId), peerA);
    assert.equal(getMessageChannelId(sampleMessages[2], myId), peerA);
    assert.equal(getMessageChannelId(sampleMessages[3], myId), peerB);
  });

  it('filters messages strictly per active channel', () => {
    const broadcastMsgs = filterMessagesForChannel(sampleMessages, ROOM_BROADCAST_CHANNEL, myId);
    assert.deepEqual(broadcastMsgs.map((m) => m.id), ['m1']);

    const pixelThread = filterMessagesForChannel(sampleMessages, peerA, myId);
    assert.deepEqual(pixelThread.map((m) => m.id), ['m2', 'm3']);

    const macThread = filterMessagesForChannel(sampleMessages, peerB, myId);
    assert.deepEqual(macThread.map((m) => m.id), ['m4']);
  });

  it('preserves targetId and targetName in sanitizeChatMessages and strips blank target metadata', () => {
    const sanitized = sanitizeChatMessages([
      {
        id: 'dm-1',
        text: 'Private note',
        from: 'Me',
        fromId: myId,
        targetId: '  device-pixel  ',
        targetName: '  Pixel 9 Pro  ',
        timestamp: 200,
      },
      {
        id: 'room-1',
        text: 'Broadcast note',
        from: 'Me',
        fromId: myId,
        targetId: '   ',
        targetName: 'Ignored Name',
        timestamp: 100,
      },
    ]);

    assert.equal(sanitized.length, 2);
    assert.equal(sanitized[0].id, 'room-1');
    assert.equal('targetId' in sanitized[0], false);
    assert.equal('targetName' in sanitized[0], false);

    assert.equal(sanitized[1].id, 'dm-1');
    assert.equal(sanitized[1].targetId, 'device-pixel');
    assert.equal(sanitized[1].targetName, 'Pixel 9 Pro');
  });

  it('attributes ownership strictly by fromId when present, avoiding shared default name collisions', () => {
    // Two devices both named "MacBook"
    assert.equal(
      isOwnChatMessage({ fromId: 'peer-mac-2', from: 'MacBook' }, 'my-mac-1', 'MacBook'),
      false
    );
    assert.equal(
      isOwnChatMessage({ fromId: 'my-mac-1', from: 'MacBook' }, 'my-mac-1', 'MacBook'),
      true
    );
    // Legacy messages without fromId fall back to case-insensitive name match
    assert.equal(
      isOwnChatMessage({ fromId: '', from: 'android phone' }, 'my-phone-1', 'Android Phone'),
      true
    );
    assert.equal(
      isOwnChatMessage({ fromId: '', from: 'iPad' }, 'my-phone-1', 'Android Phone'),
      false
    );
  });

  it('builds DM channels from online peers, offline history, unread counts, and queued outbox items with dismiss support', () => {
    const onlineDevices: ConnectedDevice[] = [
      { id: 'peer-ipad', name: 'iPad', os: 'iOS', ip: '192.168.1.5', connectedAt: 500 },
    ];
    const outbox: PendingOutboxMessage[] = [
      {
        id: 'q1',
        text: 'Send raw export when back',
        from: 'MacBook',
        fromId: myId,
        targetId: peerB,
        targetName: 'MacBook',
        timestamp: 5000,
        status: 'queued',
      },
    ];

    const channels = buildDmChannelList({
      otherDevices: onlineDevices,
      chatMessages: sampleMessages,
      unreadByChannel: { 'peer-android': 2 },
      outboxMessages: outbox,
      myDeviceId: myId,
      activeChannelId: peerB,
      roomDirectory: [
        {
          deviceId: 'peer-android',
          lastKnownName: 'Android Phone',
          roomAlias: null,
          os: 'Android',
          isOnline: false,
          isPinned: false,
          lastSeenAt: 4500,
        },
      ],
    });

    assert.deepEqual(
      channels.map((c) => ({ id: c.id, isOnline: c.isOnline, name: c.name })),
      [
        { id: 'peer-ipad', isOnline: true, name: 'iPad' },
        { id: peerB, isOnline: false, name: 'MacBook' },
        { id: 'peer-android', isOnline: false, name: 'Android Phone' },
        { id: peerA, isOnline: false, name: 'Pixel 9 Pro' },
      ]
    );
    assert.equal(channels[1].queuedCount, 1);
    assert.equal(channels[2].unreadCount, 2);

    // Dismissing inactive offline peer hides it, but active offline peer & online peer stay visible
    const afterDismiss = buildDmChannelList({
      otherDevices: onlineDevices,
      chatMessages: sampleMessages,
      unreadByChannel: { 'peer-android': 2 },
      outboxMessages: outbox,
      myDeviceId: myId,
      activeChannelId: peerB,
      dismissedChannelIds: new Set([peerA, peerB, 'peer-ipad']),
    });
    assert.deepEqual(
      afterDismiss.map((c) => c.id),
      ['peer-ipad', peerB, 'peer-android']
    );

    // Offline peer with pending outbox items is never hidden even when inactive and in dismissedChannelIds
    const inactiveWithOutbox = buildDmChannelList({
      otherDevices: onlineDevices,
      chatMessages: sampleMessages,
      unreadByChannel: { 'peer-android': 2 },
      outboxMessages: outbox,
      myDeviceId: myId,
      activeChannelId: ROOM_BROADCAST_CHANNEL,
      dismissedChannelIds: new Set([peerA, peerB]),
    });
    assert.deepEqual(
      inactiveWithOutbox.map((c) => c.id),
      ['peer-ipad', peerB, 'peer-android']
    );

    // Once its queued messages are canceled, the dismissed offline peer can be hidden
    const afterCancelOutbox = buildDmChannelList({
      otherDevices: onlineDevices,
      chatMessages: sampleMessages,
      unreadByChannel: { 'peer-android': 2 },
      outboxMessages: [],
      myDeviceId: myId,
      activeChannelId: ROOM_BROADCAST_CHANNEL,
      dismissedChannelIds: new Set([peerA, peerB]),
    });
    assert.deepEqual(
      afterCancelOutbox.map((c) => c.id),
      ['peer-ipad', 'peer-android']
    );

    const activityIds = getOfflineDmActivityIds({
      chatMessages: sampleMessages,
      unreadByChannel: { 'peer-android': 2 },
      outboxMessages: outbox,
      myDeviceId: myId,
    });
    assert.equal(activityIds.has(peerA), true);
    assert.equal(activityIds.has(peerB), true);
    assert.equal(activityIds.has('peer-android'), true);
    assert.equal(activityIds.has(myId), false);
    assert.equal(activityIds.has(ROOM_BROADCAST_CHANNEL), false);
  });

  it('sanitizes outbox messages, resets sending to queued, and enforces per-peer cap', () => {
    const rawItems: unknown[] = [];
    for (let i = 0; i < OUTBOX_LIMIT_PER_PEER + 10; i++) {
      rawItems.push({
        id: `a-${i}`,
        text: `Message ${i}`,
        from: 'Me',
        fromId: myId,
        targetId: peerA,
        targetName: 'Pixel',
        timestamp: 1000 + i,
        status: i === 0 ? 'sending' : 'queued',
      });
    }
    rawItems.push({
      id: 'b-1',
      text: 'Mid-flight rejected',
      from: 'Me',
      fromId: myId,
      targetId: peerB,
      targetName: 'MacBook',
      timestamp: 500,
      status: 'rejected',
      errorReason: 'peer_offline',
    });

    const sanitized = sanitizeOutboxMessages(rawItems);
    const peerAItems = filterOutboxMessagesForChannel(sanitized, peerA);
    const peerBItems = filterOutboxMessagesForChannel(sanitized, peerB);

    assert.equal(peerAItems.length, OUTBOX_LIMIT_PER_PEER);
    assert.equal(peerAItems[0].status, 'queued');
    assert.equal(peerBItems.length, 1);
    assert.equal(peerBItems[0].status, 'rejected');
    assert.equal(peerBItems[0].errorReason, 'peer_offline');
  });

  it('resolves local nicknames and room aliases in buildDmChannelList and sorts favorited online peers first', () => {
    const onlineDevices: ConnectedDevice[] = [
      { id: 'peer-z', name: 'Zeta Phone', os: 'Android', ip: '192.168.1.10', connectedAt: 100 },
      { id: 'peer-a', name: 'Alpha Tablet', os: 'iOS', ip: '192.168.1.11', connectedAt: 200 },
      { id: 'peer-m', name: 'Mid Laptop', os: 'macOS', ip: '192.168.1.12', connectedAt: 300 },
      { id: 'peer-b', name: 'Beta Phone', os: 'Android', ip: '192.168.1.13', connectedAt: 400 },
    ];

    const peerPreferences: Record<string, PeerPreference> = {
      'peer-z': {
        deviceId: 'peer-z',
        isFavorite: true,
        nickname: 'Work Pixel',
        lastKnownName: 'Zeta Phone',
        lastKnownOs: 'Android',
        pinnedAt: 100,
        lastSeenAt: 1000,
      },
      'peer-m': {
        deviceId: 'peer-m',
        isFavorite: true,
        nickname: 'Studio Mac',
        lastKnownName: 'Mid Laptop',
        lastKnownOs: 'macOS',
        pinnedAt: 200,
        lastSeenAt: 1000,
      },
      [peerA]: {
        deviceId: peerA,
        isFavorite: false,
        nickname: 'Desk Pixel',
        lastKnownName: 'Pixel 9 Pro',
        lastKnownOs: 'Android',
        pinnedAt: null,
        lastSeenAt: 900,
      },
    };

    const channels = buildDmChannelList({
      otherDevices: onlineDevices,
      chatMessages: sampleMessages,
      unreadByChannel: {},
      outboxMessages: [],
      myDeviceId: myId,
      roomDirectory: [
        {
          deviceId: 'peer-b',
          lastKnownName: 'Beta Phone',
          roomAlias: 'QA Android',
          os: 'Android',
          isOnline: true,
          isPinned: false,
          lastSeenAt: 500,
        },
        {
          deviceId: peerB,
          lastKnownName: 'MacBook',
          roomAlias: 'Host Desk',
          os: 'macOS',
          isOnline: false,
          isPinned: false,
          lastSeenAt: 4500,
        },
      ],
      peerPreferences,
    });

    const onlineResults = channels.filter((c) => c.isOnline).map((c) => ({ id: c.id, name: c.name }));
    assert.deepEqual(onlineResults, [
      { id: 'peer-z', name: 'Work Pixel' },
      { id: 'peer-m', name: 'Studio Mac' },
      { id: 'peer-a', name: 'Alpha Tablet' },
      { id: 'peer-b', name: 'QA Android' },
    ]);

    const offlineResults = channels.filter((c) => !c.isOnline).map((c) => ({ id: c.id, name: c.name }));
    assert.deepEqual(offlineResults, [
      { id: peerB, name: 'Host Desk' },
      { id: peerA, name: 'Desk Pixel' },
    ]);
  });

  it('resolves incoming chat sender headers via fromId and falls back to raw from on legacy messages', () => {
    const peerPreferences: Record<string, PeerPreference> = {
      [peerA]: {
        deviceId: peerA,
        isFavorite: false,
        nickname: 'My Pixel',
        lastKnownName: 'Pixel 9 Pro',
        lastKnownOs: 'Android',
        pinnedAt: null,
        lastSeenAt: 1000,
      },
    };
    const directoryById = new Map([
      [
        peerB,
        {
          deviceId: peerB,
          roomAlias: 'Design Mac',
          lastKnownName: 'MacBook',
        },
      ],
    ]);

    assert.equal(
      resolveChatSenderLabel(
        { from: 'Pixel 9 Pro', fromId: peerA },
        { peerPreferences, directoryById }
      ),
      'My Pixel'
    );
    assert.equal(
      resolveChatSenderLabel(
        { from: 'MacBook', fromId: peerB },
        { peerPreferences, directoryById }
      ),
      'Design Mac'
    );
    // Legacy message without fromId preserves raw `from` unchanged
    assert.equal(
      resolveChatSenderLabel(
        { from: 'Legacy Device', fromId: '' },
        { peerPreferences, directoryById }
      ),
      'Legacy Device'
    );
  });

  it('keeps dismissed offline channels visible while queuedCount > 0 even when inactive', () => {
    const outbox: PendingOutboxMessage[] = [
      {
        id: 'q-offline-1',
        text: 'Queued while peer is offline',
        from: 'Me',
        fromId: myId,
        targetId: peerA,
        targetName: 'Pixel 9 Pro',
        timestamp: 6000,
        status: 'queued',
      },
    ];

    const channels = buildDmChannelList({
      otherDevices: [],
      chatMessages: sampleMessages,
      unreadByChannel: {},
      outboxMessages: outbox,
      myDeviceId: myId,
      activeChannelId: ROOM_BROADCAST_CHANNEL,
      dismissedChannelIds: new Set([peerA, peerB]),
    });

    // peerA has queuedCount === 1 so it stays visible despite being dismissed and inactive;
    // peerB has queuedCount === 0 so it is hidden.
    assert.deepEqual(
      channels.map((c) => ({ id: c.id, queuedCount: c.queuedCount })),
      [{ id: peerA, queuedCount: 1 }]
    );
  });

  it('preserves valid attachments in sanitizeOutboxMessages and allows attachment-only entries', () => {
    const sanitized = sanitizeOutboxMessages([
      {
        id: 'att-only',
        text: '   ',
        from: 'Me',
        fromId: myId,
        targetId: peerA,
        targetName: 'Pixel 9 Pro',
        timestamp: 1000,
        status: 'rejected',
        errorReason: 'peer_offline',
        attachments: [
          {
            name: 'report.pdf',
            relativePath: 'docs/report.pdf',
            path: '/api/files/docs/report.pdf',
            size: 12345,
            mimetype: 'application/pdf',
          },
          {
            name: 'evil.txt',
            relativePath: '../secret.txt',
            path: '/api/files/../secret.txt',
            size: 10,
          },
        ],
      },
      {
        id: 'text-plus-att',
        text: 'See attached photo',
        from: 'Me',
        fromId: myId,
        targetId: peerA,
        timestamp: 2000,
        status: 'sending',
        attachments: [
          {
            name: 'photo.jpg',
            relativePath: 'photo.jpg',
            path: '/api/files/photo.jpg',
            size: 4096,
            mimetype: 'image/jpeg',
          },
        ],
      },
      {
        id: 'empty-and-bad-att',
        text: '',
        from: 'Me',
        fromId: myId,
        targetId: peerA,
        timestamp: 3000,
        status: 'rejected',
        attachments: [
          {
            name: '.env',
            relativePath: '.env',
            path: '/api/files/.env',
            size: 20,
          },
        ],
      },
    ]);

    assert.equal(sanitized.length, 2);

    assert.equal(sanitized[0].id, 'att-only');
    assert.equal(sanitized[0].text, '');
    assert.equal(sanitized[0].status, 'rejected');
    assert.equal(sanitized[0].attachments?.length, 1);
    assert.equal(sanitized[0].attachments?.[0].name, 'report.pdf');
    assert.equal(sanitized[0].attachments?.[0].relativePath, 'docs/report.pdf');

    assert.equal(sanitized[1].id, 'text-plus-att');
    assert.equal(sanitized[1].text, 'See attached photo');
    assert.equal(sanitized[1].status, 'queued');
    assert.equal(sanitized[1].attachments?.length, 1);
    assert.equal(sanitized[1].attachments?.[0].name, 'photo.jpg');
  });
});
