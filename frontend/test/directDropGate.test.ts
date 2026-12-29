import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createDirectDropEventGate,
  DIRECT_DROP_EVENT_NAME,
} from '../src/utils/directDropGate.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, '../src');

describe('DirectDropManager lazy mount gating and early-event queue', () => {
  it('buffers incoming direct-drop events before mount, drains in FIFO order, and ignores post-ready enqueues', () => {
    const gate = createDirectDropEventGate();
    assert.equal(gate.isReady(), false);

    const offer = { type: 'direct_signal', fromId: 'peer-1', signal: { kind: 'batch_offer', batchId: 'b1' } };
    const followUp = { type: 'direct_pipe_offer', offer: { pipeId: 'p1', senderId: 'peer-1' } };

    assert.equal(gate.enqueue(offer), true);
    assert.equal(gate.enqueue(followUp), true);
    assert.equal(gate.isReady(), false);

    const drained = gate.drainAndMarkReady();
    assert.equal(gate.isReady(), true);
    assert.deepEqual(drained, [offer, followUp]);

    // Subsequent drain returns empty array (idempotent, no duplicate replay)
    assert.deepEqual(gate.drainAndMarkReady(), []);

    // Events arriving after DirectDropManager is ready are not buffered
    const lateEvent = { type: 'direct_signal', fromId: 'peer-1', signal: { kind: 'ice' } };
    assert.equal(gate.enqueue(lateEvent), false);
    assert.deepEqual(gate.drainAndMarkReady(), []);
  });

  it('caps buffered events to maxQueued and supports reset', () => {
    const gate = createDirectDropEventGate(3);
    for (let i = 1; i <= 5; i++) {
      assert.equal(gate.enqueue({ seq: i }), true);
    }
    const drained = gate.drainAndMarkReady();
    assert.deepEqual(drained, [{ seq: 3 }, { seq: 4 }, { seq: 5 }]);

    gate.reset();
    assert.equal(gate.isReady(), false);
    assert.equal(gate.enqueue({ seq: 6 }), true);
    assert.deepEqual(gate.drainAndMarkReady(), [{ seq: 6 }]);
  });

  it('hands off early CustomEvent signals to mounted listener without loss or duplication', () => {
    const gate = createDirectDropEventGate();
    const target = new EventTarget();
    let mountRequestedCount = 0;
    const handledEvents: Record<string, unknown>[] = [];

    const onEarlyEvent = (e: Event) => {
      const detail = (e as CustomEvent<Record<string, unknown>>).detail;
      if (!detail || typeof detail !== 'object') return;
      if (gate.enqueue(detail)) {
        mountRequestedCount += 1;
      }
    };
    target.addEventListener(DIRECT_DROP_EVENT_NAME, onEarlyEvent);

    // 1. Initial incoming offer arrives while DirectDropManager is unmounted
    const ev1 = { type: 'direct_signal', fromId: 'p1', signal: { kind: 'invite', sessionId: 's1' } };
    target.dispatchEvent(new CustomEvent(DIRECT_DROP_EVENT_NAME, { detail: ev1 }));
    assert.equal(mountRequestedCount, 1);

    // 2. Second signal arrives while lazy chunk is still loading
    const ev2 = { type: 'direct_signal', fromId: 'p1', signal: { kind: 'cancel', sessionId: 's1' } };
    target.dispatchEvent(new CustomEvent(DIRECT_DROP_EVENT_NAME, { detail: ev2 }));
    assert.equal(mountRequestedCount, 2);
    assert.equal(handledEvents.length, 0);

    // 3. DirectDropManager finishes loading, attaches its listener, detaches early listener, and drains
    const onManagerEvent = (e: Event) => {
      const detail = (e as CustomEvent<Record<string, unknown>>).detail;
      if (detail && typeof detail === 'object') {
        handledEvents.push(detail);
      }
    };
    target.addEventListener(DIRECT_DROP_EVENT_NAME, onManagerEvent);
    target.removeEventListener(DIRECT_DROP_EVENT_NAME, onEarlyEvent);
    for (const queued of gate.drainAndMarkReady()) {
      handledEvents.push(queued);
    }

    assert.deepEqual(handledEvents, [ev1, ev2]);

    // 4. Subsequent signal goes straight to DirectDropManager once (no duplicate)
    const ev3 = { type: 'direct_pipe_progress', pipeId: 'pipe-1', transferred: 512 };
    target.dispatchEvent(new CustomEvent(DIRECT_DROP_EVENT_NAME, { detail: ev3 }));
    assert.deepEqual(handledEvents, [ev1, ev2, ev3]);
    assert.equal(mountRequestedCount, 2);
  });

  it('gates DirectDropManager behind direct-drop activity and memoizes it with stable props', () => {
    const dashboardSrc = fs.readFileSync(path.join(SRC_DIR, 'RoomDashboardApp.tsx'), 'utf8');
    const managerSrc = fs.readFileSync(
      path.join(SRC_DIR, 'components/DirectDropManager.tsx'),
      'utf8'
    );

    // RoomDashboardApp must conditionally gate <DirectDropManager behind shouldMountDirectDrop
    assert.match(
      dashboardSrc,
      /\{shouldMountDirectDrop\s*&&\s*\(\s*<Suspense[\s\S]*?<DirectDropManager/,
      'DirectDropManager must be gated on shouldMountDirectDrop so idle dashboard loads do not fetch the chunk'
    );

    // RoomDashboardApp must pass a stable callback for onFallbackToVault (not an inline arrow)
    assert.match(
      dashboardSrc,
      /onFallbackToVault=\{handleDirectFallbackToVault\}/,
      'RoomDashboardApp must pass memoized handleDirectFallbackToVault to DirectDropManager'
    );
    assert.match(
      dashboardSrc,
      /consumeQueuedEvents=\{consumeQueuedDirectEvents\}/,
      'RoomDashboardApp must pass consumeQueuedDirectEvents to DirectDropManager'
    );

    // DirectDropManager must be wrapped in React.memo
    assert.match(
      managerSrc,
      /export const DirectDropManager = React\.memo\(/,
      'DirectDropManager must be wrapped in React.memo to prevent unrelated dashboard re-renders'
    );
  });
});
