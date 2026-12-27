import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  INITIAL_STATE,
  buildInviteState,
  buildPipeOfferState,
  buildSendingState,
  type DirectPipeOffer,
} from '../src/utils/directDropState.ts';
import { formatEtaRemaining } from '../src/utils/formatDuration.ts';

describe('directDropState builders', () => {
  it('exposes clean idle defaults in INITIAL_STATE', () => {
    assert.deepEqual(INITIAL_STATE, {
      role: 'idle',
      mode: 'negotiating',
      sessionId: '',
      peerId: '',
      peerName: '',
      filename: '',
      size: 0,
      mime: 'application/octet-stream',
      transferred: 0,
      speedBps: 0,
      etaSecs: 0,
      batchId: '',
      batchIndex: 0,
      batchTotal: 0,
      autoAccepted: false,
    });
  });

  it('builds single-file sending state with empty batch metadata and default mime fallback', () => {
    const state = buildSendingState({
      sessionId: 'dd_123',
      peerId: 'peer-1',
      peerName: 'Office MacBook',
      filename: 'archive.tar',
      size: 4096,
      mime: '',
      batchId: 'batch_ignored',
      batchIndex: 1,
      batchTotal: 1,
    });

    assert.deepEqual(state, {
      ...INITIAL_STATE,
      role: 'sending',
      mode: 'negotiating',
      sessionId: 'dd_123',
      peerId: 'peer-1',
      peerName: 'Office MacBook',
      filename: 'archive.tar',
      size: 4096,
      mime: 'application/octet-stream',
      batchId: '',
      batchIndex: 0,
      batchTotal: 0,
      autoAccepted: false,
    });
  });

  it('builds multi-file batch sending state when batchTotal exceeds 1', () => {
    const state = buildSendingState({
      sessionId: 'dd_456',
      peerId: 'peer-2',
      peerName: 'Pixel 9',
      filename: 'photo.jpg',
      size: 2048,
      mime: 'image/jpeg',
      batchId: 'batch_abc',
      batchIndex: 2,
      batchTotal: 4,
    });

    assert.equal(state.role, 'sending');
    assert.equal(state.mode, 'negotiating');
    assert.equal(state.mime, 'image/jpeg');
    assert.equal(state.batchId, 'batch_abc');
    assert.equal(state.batchIndex, 2);
    assert.equal(state.batchTotal, 4);
    assert.equal(state.autoAccepted, false);
  });

  it('builds auto-accept receiving and manual incoming states for pipe offers', () => {
    const offer: DirectPipeOffer = {
      pipeId: 'pipe_1',
      senderId: 'sender-1',
      senderName: '',
      targetId: 'receiver-1',
      filename: 'video.mp4',
      size: 50_000_000,
      contentType: '',
      expiresAt: 1_900_000_000_000,
      batchId: 'batch_pipe',
      batchIndex: 1,
      batchTotal: 3,
    };

    const autoAccepted = buildPipeOfferState({
      offer,
      downloadToken: 'tok_secret',
      role: 'receiving',
      autoAccepted: true,
    });

    assert.deepEqual(autoAccepted, {
      ...INITIAL_STATE,
      role: 'receiving',
      mode: 'pipe',
      sessionId: 'pipe_1',
      peerId: 'sender-1',
      peerName: 'LAN Device',
      filename: 'video.mp4',
      size: 50_000_000,
      mime: 'application/octet-stream',
      batchId: 'batch_pipe',
      batchIndex: 1,
      batchTotal: 3,
      autoAccepted: true,
      pipeOffer: offer,
      downloadToken: 'tok_secret',
    });

    const batchReceiving = buildPipeOfferState({
      offer,
      peerName: 'Dispositivo LAN',
      downloadToken: undefined,
      role: 'receiving',
      autoAccepted: false,
    });
    assert.equal(batchReceiving.role, 'receiving');
    assert.equal(batchReceiving.peerName, 'Dispositivo LAN');
    assert.equal(batchReceiving.autoAccepted, false);
    assert.equal(batchReceiving.downloadToken, undefined);

    const incoming = buildPipeOfferState({
      offer: { ...offer, senderName: 'Studio Desktop', contentType: 'video/mp4', batchId: undefined, batchIndex: undefined, batchTotal: undefined },
      downloadToken: 'tok_manual',
      role: 'incoming',
      autoAccepted: true,
    });

    assert.equal(incoming.role, 'incoming');
    assert.equal(incoming.mode, 'pipe');
    assert.equal(incoming.peerName, 'Studio Desktop');
    assert.equal(incoming.mime, 'video/mp4');
    assert.equal(incoming.batchId, '');
    assert.equal(incoming.batchIndex, 0);
    assert.equal(incoming.batchTotal, 0);
    assert.equal(incoming.autoAccepted, false);
    assert.equal(incoming.downloadToken, 'tok_manual');
  });

  it('builds auto-accept receiving and manual incoming states for invite signals', () => {
    const autoAccepted = buildInviteState({
      sessionId: 'dd_inv_1',
      peerId: 'peer-a',
      peerName: 'Alice Laptop',
      filename: 'report.pdf',
      size: 123456,
      mime: 'application/pdf',
      batchId: 'batch_inv',
      batchIndex: 2,
      batchTotal: 5,
      role: 'receiving',
      autoAccepted: true,
    });

    assert.deepEqual(autoAccepted, {
      ...INITIAL_STATE,
      role: 'receiving',
      mode: 'negotiating',
      sessionId: 'dd_inv_1',
      peerId: 'peer-a',
      peerName: 'Alice Laptop',
      filename: 'report.pdf',
      size: 123456,
      mime: 'application/pdf',
      batchId: 'batch_inv',
      batchIndex: 2,
      batchTotal: 5,
      autoAccepted: true,
    });

    const incoming = buildInviteState({
      sessionId: 'dd_inv_2',
      peerId: 'peer-b',
      role: 'incoming',
      autoAccepted: true,
    });

    assert.deepEqual(incoming, {
      ...INITIAL_STATE,
      role: 'incoming',
      mode: 'negotiating',
      sessionId: 'dd_inv_2',
      peerId: 'peer-b',
      peerName: 'LAN Device',
      filename: 'transfer.bin',
      size: 0,
      mime: 'application/octet-stream',
      batchId: '',
      batchIndex: 0,
      batchTotal: 0,
      autoAccepted: false,
    });
  });
});

describe('formatEtaRemaining', () => {
  it('returns empty string for non-finite, negative, zero, and <= 0.3s values', () => {
    assert.equal(formatEtaRemaining(Number.NaN), '');
    assert.equal(formatEtaRemaining(Number.POSITIVE_INFINITY), '');
    assert.equal(formatEtaRemaining(Number.NEGATIVE_INFINITY), '');
    assert.equal(formatEtaRemaining(-5), '');
    assert.equal(formatEtaRemaining(0), '');
    assert.equal(formatEtaRemaining(0.29), '');
    assert.equal(formatEtaRemaining(0.3), '');
  });

  it('wraps formatSecondsCompact with a " left" suffix above the 0.3s threshold', () => {
    assert.equal(formatEtaRemaining(0.31), '0.31s left');
    assert.equal(formatEtaRemaining(5), '5.00s left');
    assert.equal(formatEtaRemaining(12.34), '12.3s left');
    assert.equal(formatEtaRemaining(90), '1m 30s left');
    assert.equal(formatEtaRemaining(3660), '1h 1m left');
  });
});
