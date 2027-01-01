import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  directDropReducer,
  INITIAL_DIRECT_DROP_STATE,
  isActiveTransferPhase,
  isAlreadyReceivingPipeFromPeer,
  resolveDirectPipeDone,
  resolveIncomingPipeAcceptMode,
  resolveLiveRelayFinalSpeed,
  resolveVerifiedResumeOffset,
} from '../src/utils/directDropMachine.ts';
import type { DirectDropState, DirectPipeOffer } from '../src/utils/directDropMachine.ts';
import { DirectDropStagingStore } from '../src/utils/directDropStaging.ts';
import { DirectDropTransportRegistry } from '../src/utils/directDropTransport.ts';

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

  it('role-scopes direct_pipe_done: completes receiver, preserves sender speed without leaving transferring_pipe', () => {
    // 1. Receiver transitions to completed on direct_pipe_done
    const recvPipe = directDropReducer(INITIAL_DIRECT_DROP_STATE, {
      type: 'RECEIVE_PIPE_OFFER',
      transferId: 'tx_recv_pipe',
      offer: makePipeOffer('dp_recv'),
      downloadToken: 'tok_recv',
      autoAccept: true,
      trusted: true,
    });
    assert.equal(recvPipe.phase, 'transferring_pipe');
    assert.equal(recvPipe.role, 'receiving');

    const recvResolution = resolveDirectPipeDone(recvPipe, {
      pipeId: 'dp_recv',
      transferred: 64 * 1024 * 1024,
      total: 64 * 1024 * 1024,
      speedBps: 24 * 1024 * 1024,
    });
    assert.equal(recvResolution.kind, 'complete_receiver');
    const recvCompleted = directDropReducer(recvPipe, recvResolution.action);
    assert.equal(recvCompleted.phase, 'completed');
    assert.equal(recvCompleted.transferred, 64 * 1024 * 1024);
    assert.equal(recvCompleted.speedBps, 24 * 1024 * 1024);

    // 2. Sender records server speed without leaving transferring_pipe
    let sendPipe = directDropReducer(startSend('tx_send_pipe', 'dd_send_pipe'), {
      type: 'FALLBACK_TO_PIPE',
      transferId: 'tx_send_pipe',
    });
    sendPipe = directDropReducer(sendPipe, {
      type: 'SET_PIPE_ID',
      transferId: 'tx_send_pipe',
      pipeId: 'dp_send',
    });
    assert.equal(sendPipe.phase, 'transferring_pipe');
    assert.equal(sendPipe.role, 'sending');

    const sendResolution = resolveDirectPipeDone(sendPipe, {
      pipeId: 'dp_send',
      transferred: 1024 * 1024,
      total: 1024 * 1024,
      speedBps: 19 * 1024 * 1024,
    });
    assert.equal(sendResolution.kind, 'record_sender_speed');
    assert.equal(sendResolution.speedBps, 19 * 1024 * 1024);

    const sendAfterDone = directDropReducer(sendPipe, sendResolution.action);
    assert.equal(sendAfterDone.phase, 'transferring_pipe');
    assert.equal(isActiveTransferPhase(sendAfterDone.phase), true);
    assert.equal(sendAfterDone.serverProgressSeen, true);
    assert.equal(sendAfterDone.speedBps, 19 * 1024 * 1024);

    // 3. Sender direct_pipe_done with speedBps === 0 is ignored without leaving transferring_pipe
    const zeroSpeedResolution = resolveDirectPipeDone(sendPipe, {
      pipeId: 'dp_send',
      transferred: 1024 * 1024,
      total: 1024 * 1024,
      speedBps: 0,
    });
    assert.equal(zeroSpeedResolution.kind, 'ignore');

    // 4. Mismatched pipeId is ignored
    const mismatchResolution = resolveDirectPipeDone(recvPipe, {
      pipeId: 'dp_other',
      transferred: 100,
      total: 100,
      speedBps: 100,
    });
    assert.equal(mismatchResolution.kind, 'ignore');
  });

  it('reproduces direct_pipe_done before xhr.onload race for single-file and 3-file Live Relay batches without aborting transport', () => {
    const chunksRef = { current: [] as ArrayBuffer[] };
    const registry = new DirectDropTransportRegistry(chunksRef);

    const runBatch = (files: Array<{ name: string; size: number; serverSpeed: number }>) => {
      const completedNames: string[] = [];
      let abortedCount = 0;

      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        const transferId = `tx_batch_${files.length}_${i + 1}`;
        const pipeId = `dp_batch_${files.length}_${i + 1}`;
        const handle = registry.getOrCreate(transferId);
        let xhrAborted = false;
        handle.xhr = {
          abort() {
            xhrAborted = true;
            abortedCount += 1;
          },
        } as unknown as XMLHttpRequest;

        let state: DirectDropState = directDropReducer(INITIAL_DIRECT_DROP_STATE, {
          type: 'START_SEND',
          transferId,
          sessionId: `dd_${i + 1}`,
          peerId: 'peer-mobile',
          peerName: 'Pixel 9',
          filename: file.name,
          size: file.size,
          mime: 'application/octet-stream',
          batchId: files.length > 1 ? 'batch_1' : '',
          batchIndex: files.length > 1 ? i + 1 : 0,
          batchTotal: files.length > 1 ? files.length : 0,
        });
        state = directDropReducer(state, { type: 'FALLBACK_TO_PIPE', transferId });
        state = directDropReducer(state, { type: 'SET_PIPE_ID', transferId, pipeId });

        // Race: direct_pipe_done arrives BEFORE xhr.onload settles
        let recordedSpeed: number | null = null;
        const resolution = resolveDirectPipeDone(state, {
          pipeId,
          transferred: file.size,
          total: file.size,
          speedBps: file.serverSpeed,
        });
        assert.equal(resolution.kind, 'record_sender_speed');
        recordedSpeed = resolution.speedBps;
        state = directDropReducer(state, resolution.action);

        // Phase remains active -> activeTransferId unchanged -> registry.teardown is NOT called
        assert.equal(state.phase, 'transferring_pipe');
        assert.equal(isActiveTransferPhase(state.phase), true);
        assert.equal(handle.signal.aborted, false);
        assert.equal(xhrAborted, false);

        // Now xhr.onload resolves with HTTP 200 -> sender completion runs
        const finalSpeed = resolveLiveRelayFinalSpeed(state, transferId, recordedSpeed, 1234);
        assert.equal(finalSpeed, file.serverSpeed);

        state = directDropReducer(state, {
          type: 'COMPLETE',
          transferId,
          transferred: file.size,
          total: file.size,
          speedBps: finalSpeed,
        });
        assert.equal(state.phase, i < files.length - 1 ? 'advancing' : 'completed');
        assert.equal(state.speedBps, file.serverSpeed);
        completedNames.push(file.name);

        // Post-completion cleanup tears down transport only after xhr.onload already settled
        handle.xhr = null;
        assert.equal(isActiveTransferPhase(state.phase), false);
        registry.teardown(transferId);
      }

      return { completedNames, abortedCount };
    };

    // Single-file Live Relay send
    const single = runBatch([{ name: 'solo.mp4', size: 10 * 1024 * 1024, serverSpeed: 18_500_000 }]);
    assert.deepEqual(single.completedNames, ['solo.mp4']);
    assert.equal(single.abortedCount, 0);

    // 3-file Live Relay batch
    const batch = runBatch([
      { name: 'one.bin', size: 1024 * 1024, serverSpeed: 20_000_000 },
      { name: 'two.bin', size: 2 * 1024 * 1024, serverSpeed: 25_000_000 },
      { name: 'three.bin', size: 3 * 1024 * 1024, serverSpeed: 30_000_000 },
    ]);
    assert.deepEqual(batch.completedNames, ['one.bin', 'two.bin', 'three.bin']);
    assert.equal(batch.abortedCount, 0);
  });

  it('resolves Live Relay final speed with priority: recorded ref speed > state server speed > fallback', () => {
    let pipeState = directDropReducer(startSend('tx_spd', 'dd_spd'), {
      type: 'FALLBACK_TO_PIPE',
      transferId: 'tx_spd',
    });
    assert.equal(resolveLiveRelayFinalSpeed(pipeState, 'tx_spd', null, 5000), 5000);
    assert.equal(resolveLiveRelayFinalSpeed(pipeState, 'tx_spd', 15000, 5000), 15000);

    pipeState = directDropReducer(pipeState, {
      type: 'PROGRESS',
      transferId: 'tx_spd',
      transferred: 512,
      speedBps: 9000,
      etaSecs: 2,
      source: 'server_pipe',
    });
    assert.equal(resolveLiveRelayFinalSpeed(pipeState, 'tx_spd', null, 5000), 9000);
    assert.equal(resolveLiveRelayFinalSpeed(pipeState, 'tx_spd', 15000, 5000), 15000);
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

  it('supports PAUSE and RESUME from P2P and Direct Pipe and preserves startOffset on fallback', () => {
    let state: DirectDropState = startSend('tx_res_1', 'dd_res_1');
    state = directDropReducer(state, { type: 'P2P_OPEN', transferId: 'tx_res_1' });
    assert.equal(state.phase, 'transferring_p2p');

    state = directDropReducer(state, {
      type: 'PROGRESS',
      transferId: 'tx_res_1',
      transferred: 262144,
      speedBps: 500000,
      etaSecs: 2,
      source: 'p2p',
    });

    // Pause P2P transfer
    const pausedP2p = directDropReducer(state, {
      type: 'PAUSE',
      transferId: 'tx_res_1',
      reason: 'offline',
      resumeOffset: 262144,
    });
    assert.equal(pausedP2p.phase, 'paused');
    assert.equal(pausedP2p.pausedFrom, 'p2p');
    assert.equal(pausedP2p.pausedReason, 'offline');
    assert.equal(pausedP2p.resumeOffset, 262144);
    assert.equal(isActiveTransferPhase(pausedP2p.phase), true);

    // Resume back to P2P
    const resumedP2p = directDropReducer(pausedP2p, {
      type: 'RESUME',
      transferId: 'tx_res_1',
      resumeOffset: 262144,
    });
    assert.equal(resumedP2p.phase, 'transferring_p2p');
    assert.equal(resumedP2p.startOffset, 262144);

    // Mid-transfer fallback to Direct Pipe preserves byte checkpoint
    const fallbackPipe = directDropReducer(resumedP2p, {
      type: 'FALLBACK_TO_PIPE',
      transferId: 'tx_res_1',
      startOffset: 524288,
    });
    assert.equal(fallbackPipe.phase, 'transferring_pipe');
    assert.equal(fallbackPipe.startOffset, 524288);
    assert.equal(fallbackPipe.transferred, 524288);

    // Pause and resume Direct Pipe
    const pausedPipe = directDropReducer(fallbackPipe, {
      type: 'PAUSE',
      transferId: 'tx_res_1',
      reason: 'user',
      resumeOffset: 524288,
    });
    assert.equal(pausedPipe.phase, 'paused');
    assert.equal(pausedPipe.pausedFrom, 'pipe');
    assert.equal(pausedPipe.pausedReason, 'user');

    const resumedPipe = directDropReducer(pausedPipe, {
      type: 'RESUME',
      transferId: 'tx_res_1',
      resumeOffset: 524288,
    });
    assert.equal(resumedPipe.phase, 'transferring_pipe');
    assert.equal(resumedPipe.startOffset, 524288);
  });

  it('recognizes transferring_pipe in alreadyReceivingFromPeer on RECEIVE_PIPE_OFFER for matching active transfer without re-prompting untrusted peers', () => {
    // 1. Untrusted peer sends initial Direct Pipe offer -> user accepts
    const initialOffer = makePipeOffer('dp_initial');
    const incoming = directDropReducer(INITIAL_DIRECT_DROP_STATE, {
      type: 'RECEIVE_PIPE_OFFER',
      transferId: 'tx_pipe_resume',
      offer: initialOffer,
      downloadToken: 'tok_initial',
      autoAccept: false,
      trusted: false,
    });
    assert.equal(incoming.phase, 'incoming');

    const receiving = directDropReducer(incoming, {
      type: 'ACCEPT_INCOMING',
      transferId: 'tx_pipe_resume',
      autoAccepted: false,
    });
    assert.equal(receiving.phase, 'transferring_pipe');

    // 2. Receiver pauses and resumes -> transitions back to transferring_pipe awaiting sender's new offer
    const paused = directDropReducer(receiving, {
      type: 'PAUSE',
      transferId: 'tx_pipe_resume',
      reason: 'user',
      resumeOffset: 0,
    });
    assert.equal(paused.phase, 'paused');

    const resumed = directDropReducer(paused, {
      type: 'RESUME',
      transferId: 'tx_pipe_resume',
      resumeOffset: 0,
    });
    assert.equal(resumed.phase, 'transferring_pipe');

    // 3. Sender issues new Direct Pipe offer for the same file -> must auto-accept without re-prompting
    const resumedOffer: DirectPipeOffer = { ...makePipeOffer('dp_resumed'), startOffset: 0 };
    assert.equal(isAlreadyReceivingPipeFromPeer(resumed, resumedOffer), true);

    const next = directDropReducer(resumed, {
      type: 'RECEIVE_PIPE_OFFER',
      transferId: 'tx_should_not_replace',
      offer: resumedOffer,
      downloadToken: 'tok_resumed',
      autoAccept: false,
      trusted: false,
    });
    assert.equal(next.phase, 'transferring_pipe');
    assert.equal(next.transferId, 'tx_pipe_resume');
    assert.equal(next.sessionId, receiving.sessionId);
    assert.equal(next.pipeId, 'dp_resumed');
    assert.equal(next.startOffset, 0);

    // 4. Unrelated offer from the same untrusted peer must NOT auto-accept during transferring_pipe or paused
    const unrelatedOffer: DirectPipeOffer = {
      ...makePipeOffer('dp_unrelated'),
      filename: 'surprise.exe',
      size: 9999,
    };
    assert.equal(isAlreadyReceivingPipeFromPeer(resumed, unrelatedOffer), false);
    assert.equal(isAlreadyReceivingPipeFromPeer(paused, unrelatedOffer), false);

    const prompted = directDropReducer(resumed, {
      type: 'RECEIVE_PIPE_OFFER',
      transferId: 'tx_unrelated',
      offer: unrelatedOffer,
      downloadToken: 'tok_unrelated',
      autoAccept: false,
      trusted: false,
    });
    assert.equal(prompted.phase, 'incoming');
    assert.equal(prompted.transferId, 'tx_unrelated');
  });

  it('matches batch fileId during transferring_pipe and rejects mismatched batch fileId from untrusted peer', () => {
    const batchOffer1: DirectPipeOffer = {
      ...makePipeOffer('dp_b_1'),
      batchId: 'batch_42',
      fileId: 'file_1',
      batchIndex: 1,
      batchTotal: 2,
    };
    const receiving = directDropReducer(INITIAL_DIRECT_DROP_STATE, {
      type: 'RECEIVE_PIPE_OFFER',
      transferId: 'tx_batch_recv',
      offer: batchOffer1,
      downloadToken: 'tok_b1',
      autoAccept: true,
      trusted: false,
    });
    assert.equal(receiving.phase, 'transferring_pipe');

    const resumedBatchOffer: DirectPipeOffer = {
      ...batchOffer1,
      pipeId: 'dp_b_2',
      startOffset: 8192,
    };
    const matched = directDropReducer(receiving, {
      type: 'RECEIVE_PIPE_OFFER',
      transferId: 'tx_ignored',
      offer: resumedBatchOffer,
      downloadToken: 'tok_b2',
      autoAccept: false,
      trusted: false,
    });
    assert.equal(matched.phase, 'transferring_pipe');
    assert.equal(matched.transferId, 'tx_batch_recv');
    assert.equal(matched.pipeId, 'dp_b_2');

    const differentFileOffer: DirectPipeOffer = {
      ...batchOffer1,
      pipeId: 'dp_b_3',
      fileId: 'file_2',
      filename: 'other.bin',
    };
    const rejected = directDropReducer(matched, {
      type: 'RECEIVE_PIPE_OFFER',
      transferId: 'tx_other_file',
      offer: differentFileOffer,
      downloadToken: 'tok_b3',
      autoAccept: false,
      trusted: false,
    });
    assert.equal(rejected.phase, 'incoming');
    assert.equal(rejected.transferId, 'tx_other_file');
  });

  it('enforces verified resume offsets with zero fallback when staging has no checkpoint', async () => {
    const store = new DirectDropStagingStore({
      storage: null,
      indexedDBFactory: null,
    });

    // Unstaged native Direct Pipe receive has no checkpoint -> must report 0
    assert.equal(store.getCheckpoint('sess_native'), null);
    assert.equal(
      resolveVerifiedResumeOffset({
        role: 'receiving',
        transport: 'pipe',
        expectedSize: 1024,
        stagedCheckpoint: store.getCheckpoint('sess_native'),
        structuredSaverPartialBytes: 0,
        peerOffset: 512,
        verifiedCheckpointOffset: 512,
      }),
      0
    );

    // Once chunks are staged in DirectDropStagingStore, receiver reports verified receivedBytes
    await store.begin({
      key: 'sess_staged',
      name: 'clip.mp4',
      size: 1024,
      mime: 'video/mp4',
    });
    await store.appendChunk('sess_staged', new Uint8Array(256));
    assert.equal(
      resolveVerifiedResumeOffset({
        role: 'receiving',
        transport: 'pipe',
        expectedSize: 1024,
        stagedCheckpoint: store.getCheckpoint('sess_staged'),
        structuredSaverPartialBytes: 0,
      }),
      256
    );

    // Active structured-saver partial state is also recognized as verified local bytes
    assert.equal(
      resolveVerifiedResumeOffset({
        role: 'receiving',
        transport: 'pipe',
        expectedSize: 4096,
        stagedCheckpoint: null,
        structuredSaverPartialBytes: 1024,
      }),
      1024
    );

    // Sender honors explicit peerOffset: 0 instead of falling back to local upload progress
    assert.equal(
      resolveVerifiedResumeOffset({
        role: 'sending',
        transport: 'pipe',
        expectedSize: 4096,
        peerOffset: 0,
        verifiedCheckpointOffset: 1024,
        fallbackP2pOffset: 1024,
      }),
      0
    );

    // Sender pausing unstaged Direct Pipe locally without a receiver checkpoint falls back to 0
    assert.equal(
      resolveVerifiedResumeOffset({
        role: 'sending',
        transport: 'pipe',
        expectedSize: 4096,
        fallbackP2pOffset: 2048,
      }),
      0
    );

    // handleAcceptIncoming guard never routes startOffset > 0 to native download
    const zeroOffer = { ...makePipeOffer('dp_zero'), size: 1024, startOffset: 0 };
    assert.equal(resolveIncomingPipeAcceptMode(zeroOffer, null), 'native');

    const slicedOffer = { ...makePipeOffer('dp_sliced'), size: 1024, startOffset: 256 };
    assert.equal(resolveIncomingPipeAcceptMode(slicedOffer, null), 'reject_unverified_offset');
    assert.equal(
      resolveIncomingPipeAcceptMode(slicedOffer, store.getCheckpoint('sess_staged')),
      'staged'
    );

    const mismatchedOffer = { ...makePipeOffer('dp_mismatch'), size: 1024, startOffset: 512 };
    assert.equal(
      resolveIncomingPipeAcceptMode(mismatchedOffer, store.getCheckpoint('sess_staged')),
      'reject_unverified_offset'
    );
  });
});
