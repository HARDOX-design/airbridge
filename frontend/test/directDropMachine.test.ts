import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  directDropReducer,
  INITIAL_DIRECT_DROP_STATE,
  isActiveTransferPhase,
} from '../src/utils/directDropMachine.ts';
import type { DirectDropState, DirectPipeOffer } from '../src/utils/directDropMachine.ts';

function startSend(transferId = 'tx_1', sessionId = 'dd_1'): DirectDropState {
  return directDropReducer(INITIAL_DIRECT_DROP_STATE, {
    type: 'START_SEND',
    transferId,
    sessionId,
    peerId: 'peer-bob',
    peerName: 'Bob',
    filename: 'clip.mp4',
    size: 1024 * 1024,
    mime: 'video/mp4',
    batchId: '',
    batchIndex: 0,
    batchTotal: 0,
  });
}

function makePipeOffer(pipeId = 'dp_1'): DirectPipeOffer {
  return {
    pipeId,
    senderId: 'peer-alice',
    senderName: 'Alice',
    targetId: 'peer-bob',
    filename: 'archive.zip',
    size: 64 * 1024 * 1024,
    contentType: 'application/zip',
    expiresAt: Date.now() + 60_000,
  };
}

describe('directDropReducer', () => {
  it('transitions USER_CANCEL from negotiating, transferring_p2p, and transferring_pipe to canceled and rejects subsequent FALLBACK_TO_PIPE', () => {
    // 1. From negotiating
    const neg = startSend('tx_neg', 'dd_neg');
    assert.equal(neg.phase, 'negotiating');
    const canceledNeg = directDropReducer(neg, { type: 'USER_CANCEL', transferId: 'tx_neg' });
    assert.equal(canceledNeg.phase, 'canceled');
    const afterFallbackNeg = directDropReducer(canceledNeg, {
      type: 'FALLBACK_TO_PIPE',
      transferId: 'tx_neg',
    });
    assert.equal(afterFallbackNeg.phase, 'canceled');

    // 2. From transferring_p2p
    const p2p = directDropReducer(startSend('tx_p2p', 'dd_p2p'), {
      type: 'P2P_OPEN',
      transferId: 'tx_p2p',
    });
    assert.equal(p2p.phase, 'transferring_p2p');
    const canceledP2p = directDropReducer(p2p, { type: 'USER_CANCEL', transferId: 'tx_p2p' });
    assert.equal(canceledP2p.phase, 'canceled');
    const afterFallbackP2p = directDropReducer(canceledP2p, {
      type: 'FALLBACK_TO_PIPE',
      transferId: 'tx_p2p',
    });
    assert.equal(afterFallbackP2p.phase, 'canceled');

    // 3. From transferring_pipe
    const pipe = directDropReducer(startSend('tx_pipe', 'dd_pipe'), {
      type: 'FALLBACK_TO_PIPE',
      transferId: 'tx_pipe',
    });
    assert.equal(pipe.phase, 'transferring_pipe');
    const canceledPipe = directDropReducer(pipe, { type: 'USER_CANCEL', transferId: 'tx_pipe' });
    assert.equal(canceledPipe.phase, 'canceled');
    const afterFallbackPipe = directDropReducer(canceledPipe, {
      type: 'FALLBACK_TO_PIPE',
      transferId: 'tx_pipe',
    });
    assert.equal(afterFallbackPipe.phase, 'canceled');
  });

  it('rejects FALLBACK_TO_PIPE after PEER_CANCEL and from non-fallback phases', () => {
    const p2p = directDropReducer(startSend('tx_1', 'dd_1'), {
      type: 'P2P_OPEN',
      transferId: 'tx_1',
    });
    const peerCanceled = directDropReducer(p2p, {
      type: 'PEER_CANCEL',
      transferId: 'tx_1',
      sessionId: 'dd_1',
      reason: 'Bob canceled',
    });
    assert.equal(peerCanceled.phase, 'canceled');
    assert.equal(
      directDropReducer(peerCanceled, { type: 'FALLBACK_TO_PIPE', transferId: 'tx_1' }).phase,
      'canceled'
    );

    // Idle and completed reject FALLBACK_TO_PIPE
    assert.equal(
      directDropReducer(INITIAL_DIRECT_DROP_STATE, { type: 'FALLBACK_TO_PIPE', transferId: 'tx_1' }).phase,
      'idle'
    );
    const completed = directDropReducer(p2p, { type: 'COMPLETE', transferId: 'tx_1', speedBps: 5000 });
    assert.equal(completed.phase, 'completed');
    assert.equal(
      directDropReducer(completed, { type: 'FALLBACK_TO_PIPE', transferId: 'tx_1' }).phase,
      'completed'
    );
  });

  it('allows FALLBACK_TO_PIPE from negotiating or transferring_p2p for matching transferId only', () => {
    const neg = startSend('tx_2', 'dd_2');
    // Stale transferId is ignored
    const stale = directDropReducer(neg, { type: 'FALLBACK_TO_PIPE', transferId: 'tx_old' });
    assert.equal(stale.phase, 'negotiating');

    const fallback = directDropReducer(neg, { type: 'FALLBACK_TO_PIPE', transferId: 'tx_2' });
    assert.equal(fallback.phase, 'transferring_pipe');
    assert.equal(fallback.transferId, 'tx_2');

    // Duplicate FALLBACK_TO_PIPE while already in transferring_pipe is a no-op
    const dup = directDropReducer(fallback, { type: 'FALLBACK_TO_PIPE', transferId: 'tx_2' });
    assert.equal(dup, fallback);
  });

  it('ignores stale async callbacks from an earlier transferId', () => {
    const first = startSend('tx_1', 'dd_1');
    const second = directDropReducer(first, {
      type: 'START_SEND',
      transferId: 'tx_2',
      sessionId: 'dd_2',
      peerId: 'peer-carol',
      peerName: 'Carol',
      filename: 'next.bin',
      size: 2048,
      mime: 'application/octet-stream',
      batchId: '',
      batchIndex: 0,
      batchTotal: 0,
    });

    assert.equal(second.phase, 'negotiating');
    assert.equal(second.transferId, 'tx_2');

    const afterStaleOpen = directDropReducer(second, { type: 'P2P_OPEN', transferId: 'tx_1' });
    assert.equal(afterStaleOpen, second);

    const afterStaleError = directDropReducer(second, {
      type: 'TRANSPORT_ERROR',
      transferId: 'tx_1',
      error: 'stale error',
    });
    assert.equal(afterStaleError, second);

    const afterStaleComplete = directDropReducer(second, { type: 'COMPLETE', transferId: 'tx_1' });
    assert.equal(afterStaleComplete, second);
  });

  it('transitions receiver to failed on TRANSPORT_ERROR / TRANSPORT_CLOSED and ignores late errors after completion', () => {
    const incoming = directDropReducer(INITIAL_DIRECT_DROP_STATE, {
      type: 'RECEIVE_INVITE',
      transferId: 'tx_recv',
      sessionId: 'dd_recv',
      peerId: 'peer-alice',
      peerName: 'Alice',
      filename: 'photo.png',
      size: 4096,
      mime: 'image/png',
      batchId: '',
      batchIndex: 0,
      batchTotal: 0,
      autoAccept: false,
      trusted: false,
    });
    assert.equal(incoming.phase, 'incoming');

    const accepted = directDropReducer(incoming, {
      type: 'ACCEPT_INCOMING',
      transferId: 'tx_recv',
      autoAccepted: false,
    });
    assert.equal(accepted.phase, 'negotiating');

    const open = directDropReducer(accepted, { type: 'P2P_OPEN', transferId: 'tx_recv' });
    assert.equal(open.phase, 'transferring_p2p');

    const failed = directDropReducer(open, {
      type: 'TRANSPORT_ERROR',
      transferId: 'tx_recv',
      error: 'Connection closed before transfer finished',
    });
    assert.equal(failed.phase, 'failed');
    assert.equal(failed.error, 'Connection closed before transfer finished');

    // Once completed, late TRANSPORT_CLOSED is ignored
    const done = directDropReducer(open, { type: 'COMPLETE', transferId: 'tx_recv', speedBps: 1000 });
    assert.equal(done.phase, 'completed');
    const afterClose = directDropReducer(done, {
      type: 'TRANSPORT_CLOSED',
      transferId: 'tx_recv',
      error: 'Channel closed',
    });
    assert.equal(afterClose.phase, 'completed');
  });

  it('prioritizes server_pipe progress over client_pipe progress and handles RECEIVE_PIPE_OFFER fallback seamlessly', () => {
    const recvNeg = directDropReducer(INITIAL_DIRECT_DROP_STATE, {
      type: 'RECEIVE_INVITE',
      transferId: 'tx_r1',
      sessionId: 'dd_r1',
      peerId: 'peer-alice',
      peerName: 'Alice',
      filename: 'archive.zip',
      size: 64 * 1024 * 1024,
      mime: 'application/zip',
      batchId: '',
      batchIndex: 0,
      batchTotal: 0,
      autoAccept: true,
      trusted: true,
    });
    assert.equal(recvNeg.phase, 'negotiating');
    assert.equal(isActiveTransferPhase(recvNeg.phase), true);

    const pipeState = directDropReducer(recvNeg, {
      type: 'RECEIVE_PIPE_OFFER',
      transferId: 'tx_new_ignored_for_existing_peer',
      offer: makePipeOffer('dp_99'),
      downloadToken: 'tok_1',
      autoAccept: true,
      trusted: true,
    });
    assert.equal(pipeState.phase, 'transferring_pipe');
    assert.equal(pipeState.transferId, 'tx_r1');
    assert.equal(pipeState.pipeId, 'dp_99');

    const afterServer = directDropReducer(pipeState, {
      type: 'PROGRESS',
      transferId: 'tx_r1',
      transferred: 5000,
      speedBps: 1000,
      etaSecs: 10,
      source: 'server_pipe',
    });
    assert.equal(afterServer.phase, 'transferring_pipe');
    assert.equal(afterServer.transferred, 5000);
    assert.equal(afterServer.serverProgressSeen, true);

    // Client XHR progress is ignored once server progress has been seen
    const afterClient = directDropReducer(afterServer, {
      type: 'PROGRESS',
      transferId: 'tx_r1',
      transferred: 999999,
      speedBps: 50000,
      etaSecs: 1,
      source: 'client_pipe',
    });
    assert.equal(afterClient, afterServer);
  });

  it('transitions multi-file batch COMPLETE to non-terminal advancing when i < N and completed on file N', () => {
    const file1Start = directDropReducer(INITIAL_DIRECT_DROP_STATE, {
      type: 'START_SEND',
      transferId: 'tx_b1',
      sessionId: 'dd_b1',
      peerId: 'peer-bob',
      peerName: 'Bob',
      filename: 'one.bin',
      size: 1024,
      mime: 'application/octet-stream',
      batchId: 'batch_1',
      batchIndex: 1,
      batchTotal: 2,
    });
    const file1Pipe = directDropReducer(file1Start, {
      type: 'FALLBACK_TO_PIPE',
      transferId: 'tx_b1',
    });
    assert.equal(file1Pipe.phase, 'transferring_pipe');

    const advancing = directDropReducer(file1Pipe, {
      type: 'COMPLETE',
      transferId: 'tx_b1',
      transferred: 1024,
      total: 1024,
      speedBps: 2048,
      hasMoreInBatch: true,
    });
    assert.equal(advancing.phase, 'advancing');
    assert.equal(isActiveTransferPhase(advancing.phase), false);
    assert.equal(advancing.batchIndex, 1);
    assert.equal(advancing.batchTotal, 2);

    // Canceling during advancing must still work (advancing is non-terminal)
    const canceledWhileAdvancing = directDropReducer(advancing, {
      type: 'USER_CANCEL',
      transferId: 'tx_b1',
      reason: 'user_canceled',
    });
    assert.equal(canceledWhileAdvancing.phase, 'canceled');

    // Advancing transitions smoothly into file 2 via START_SEND and then completed on final COMPLETE
    const file2Start = directDropReducer(advancing, {
      type: 'START_SEND',
      transferId: 'tx_b2',
      sessionId: 'dd_b2',
      peerId: 'peer-bob',
      peerName: 'Bob',
      filename: 'two.bin',
      size: 2048,
      mime: 'application/octet-stream',
      batchId: 'batch_1',
      batchIndex: 2,
      batchTotal: 2,
    });
    assert.equal(file2Start.phase, 'negotiating');
    assert.equal(file2Start.batchIndex, 2);

    const file2Pipe = directDropReducer(file2Start, {
      type: 'FALLBACK_TO_PIPE',
      transferId: 'tx_b2',
    });
    const finalDone = directDropReducer(file2Pipe, {
      type: 'COMPLETE',
      transferId: 'tx_b2',
      transferred: 2048,
      total: 2048,
      speedBps: 4096,
      hasMoreInBatch: false,
    });
    assert.equal(finalDone.phase, 'completed');
    assert.equal(finalDone.batchIndex, 2);
    assert.equal(finalDone.batchTotal, 2);
  });
});
