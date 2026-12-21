import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ROOM_BROADCAST_CHANNEL,
  isPrivateChatMessage,
  getMessageChannelId,
  filterMessagesForChannel,
} from '../src/utils/chatChannels.ts';
import { sanitizeChatMessages } from '../src/utils/historyStore.ts';
import type { ChatMessage } from '../src/hooks/useWebSocket.ts';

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
});
