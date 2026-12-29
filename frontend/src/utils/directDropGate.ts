export const DIRECT_DROP_EVENT_NAME = 'airbridge_direct_event';

const MAX_QUEUED_DIRECT_EVENTS = 64;

export interface DirectDropEventGate {
  /**
   * Buffers an incoming direct-drop event detail while DirectDropManager has
   * not yet mounted and attached its window listener. Returns true if the event
   * was queued (meaning DirectDropManager should be mounted), or false if the
   * manager is already ready and handling events directly.
   */
  enqueue: (detail: Record<string, unknown>) => boolean;
  /**
   * Marks DirectDropManager as ready and drains all buffered events in FIFO
   * order. Subsequent calls return an empty array.
   */
  drainAndMarkReady: () => Record<string, unknown>[];
  /** Returns true once DirectDropManager has attached its listener. */
  isReady: () => boolean;
  /** Clears buffered events and resets readiness state. */
  reset: () => void;
}

export function createDirectDropEventGate(
  maxQueued = MAX_QUEUED_DIRECT_EVENTS
): DirectDropEventGate {
  let ready = false;
  let queue: Record<string, unknown>[] = [];

  return {
    enqueue(detail) {
      if (ready) return false;
      if (queue.length >= maxQueued) {
        queue.shift();
      }
      queue.push(detail);
      return true;
    },
    drainAndMarkReady() {
      ready = true;
      if (queue.length === 0) return [];
      const drained = queue;
      queue = [];
      return drained;
    },
    isReady() {
      return ready;
    },
    reset() {
      ready = false;
      queue = [];
    },
  };
}
