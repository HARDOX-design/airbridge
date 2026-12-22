import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';
import type { Sha256WorkerRequest, Sha256WorkerResponse } from '../src/utils/sha256.worker.ts';

function nodeSha256(data: Uint8Array | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

describe('SHA-256 worker streaming sessions and computeBufferSha256', () => {
  let vite: ViteDevServer;
  let shaMod: typeof import('../src/utils/sha256.ts');

  const originalWindow = (globalThis as any).window;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const originalWorker = (globalThis as any).Worker;
  const originalSelf = (globalThis as any).self;
  const originalCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');

  before(async () => {
    vite = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
      logLevel: 'silent',
    });
    shaMod = (await vite.ssrLoadModule('/src/utils/sha256.ts')) as typeof import('../src/utils/sha256.ts');
  });

  after(async () => {
    await vite.close();
  });

  beforeEach(() => {
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0 Safari/537.36',
        platform: 'MacIntel',
        maxTouchPoints: 0,
      },
      configurable: true,
      writable: true,
    });
    (globalThis as any).window = {
      location: { origin: 'http://192.168.1.50:5050', protocol: 'http:' },
    };
  });

  afterEach(() => {
    shaMod.terminateSha256WorkerPool();
    if (originalWorker === undefined) {
      delete (globalThis as any).Worker;
    } else {
      (globalThis as any).Worker = originalWorker;
    }
    if (originalSelf === undefined) {
      delete (globalThis as any).self;
    } else {
      (globalThis as any).self = originalSelf;
    }
    if (originalWindow === undefined) {
      delete (globalThis as any).window;
    } else {
      (globalThis as any).window = originalWindow;
    }
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
    if (originalCryptoDescriptor) {
      Object.defineProperty(globalThis, 'crypto', originalCryptoDescriptor);
    }
  });

  it('handles init, update, digest, abort, and one-shot hash messages directly in sha256.worker.ts', async () => {
    const workerVite = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
      logLevel: 'silent',
    });

    const responses: Sha256WorkerResponse[] = [];
    let messageListener: ((event: MessageEvent<Sha256WorkerRequest>) => void) | null = null;

    (globalThis as any).self = {
      location: { origin: 'http://192.168.1.50:5050' },
      addEventListener(type: string, listener: (event: MessageEvent<Sha256WorkerRequest>) => void) {
        if (type === 'message') messageListener = listener;
      },
      postMessage(msg: Sha256WorkerResponse) {
        responses.push(msg);
      },
    };

    try {
      await workerVite.ssrLoadModule('/src/utils/sha256.worker.ts');
      assert.ok(messageListener, 'Worker should register message listener');
      const send = (data: Sha256WorkerRequest) => {
        messageListener!({ origin: '', data } as MessageEvent<Sha256WorkerRequest>);
      };

      // 1. Multi-chunk streaming session with irregular chunk sizes and byteOffset/byteLength
      const payload = crypto.randomBytes(200_000);
      send({ type: 'init', id: 10 });
      const padded = new Uint8Array(payload.length + 10);
      padded.set(payload, 5);
      send({ type: 'update', id: 10, seq: 1, data: padded.buffer, byteOffset: 5, byteLength: 65_537 });
      send({
        type: 'update',
        id: 10,
        seq: 2,
        data: padded.buffer,
        byteOffset: 5 + 65_537,
        byteLength: payload.length - 65_537,
      });
      send({ type: 'digest', id: 10 });

      assert.deepEqual(responses, [
        { type: 'ack', id: 10, seq: 0 },
        { type: 'ack', id: 10, seq: 1 },
        { type: 'ack', id: 10, seq: 2 },
        { type: 'result', id: 10, digest: nodeSha256(payload) },
      ]);

      // 2. Empty stream
      responses.length = 0;
      send({ type: 'init', id: 11 });
      send({ type: 'digest', id: 11 });
      assert.deepEqual(responses, [
        { type: 'ack', id: 11, seq: 0 },
        { type: 'result', id: 11, digest: nodeSha256('') },
      ]);

      // 3. Aborted session cleans up state and rejects subsequent update/digest
      responses.length = 0;
      send({ type: 'init', id: 12 });
      const part = new Uint8Array([1, 2, 3, 4]);
      send({ type: 'update', id: 12, seq: 1, data: part.buffer });
      send({ type: 'abort', id: 12 });
      send({ type: 'digest', id: 12 });

      assert.equal(responses[0].type, 'ack');
      assert.equal(responses[1].type, 'ack');
      assert.equal(responses[2].type, 'error');
      assert.equal(responses[2].id, 12);

      // 4. Coexistence with one-shot Blob hash
      responses.length = 0;
      const blobPayload = crypto.randomBytes(16_384);
      send({ type: 'hash', id: 13, file: new Blob([blobPayload]) });
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(responses, [{ type: 'result', id: 13, digest: nodeSha256(blobPayload) }]);
    } finally {
      await workerVite.close();
    }
  });

  it('enforces bounded backpressure, transferable handoff, and multiplexed pool concurrency in createStreamingSha256Session', async () => {
    let spawnedWorkers = 0;
    const transferredBuffers: ArrayBuffer[] = [];
    const deferredAcks: Array<() => void> = [];
    let holdAcks = true;

    class BackpressureMockWorker {
      private listeners = new Map<string, Set<(event: any) => void>>();
      private sessions = new Map<number, InstanceType<typeof shaMod.Sha256Hasher>>();

      constructor() {
        spawnedWorkers++;
      }

      addEventListener(type: string, fn: (event: any) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }

      private emit(msg: Sha256WorkerResponse) {
        for (const fn of this.listeners.get('message') || []) {
          fn({ data: msg });
        }
      }

      postMessage(msg: Sha256WorkerRequest, transfer?: Transferable[]) {
        if (msg.type === 'init') {
          this.sessions.set(msg.id, new shaMod.Sha256Hasher());
          queueMicrotask(() => this.emit({ type: 'ack', id: msg.id, seq: 0 }));
          return;
        }
        if (msg.type === 'update') {
          if (transfer?.[0] instanceof ArrayBuffer) {
            transferredBuffers.push(transfer[0]);
          }
          const hasher = this.sessions.get(msg.id);
          assert.ok(hasher, `Expected active session ${msg.id}`);
          hasher.update(new Uint8Array(msg.data, msg.byteOffset ?? 0, msg.byteLength ?? msg.data.byteLength));
          const sendAck = () => this.emit({ type: 'ack', id: msg.id, seq: msg.seq });
          if (holdAcks) {
            deferredAcks.push(sendAck);
          } else {
            queueMicrotask(sendAck);
          }
          return;
        }
        if (msg.type === 'digest') {
          const hasher = this.sessions.get(msg.id);
          this.sessions.delete(msg.id);
          assert.ok(hasher, `Expected active session ${msg.id} for digest`);
          queueMicrotask(() => this.emit({ type: 'result', id: msg.id, digest: hasher.digestHex() }));
          return;
        }
        if (msg.type === 'abort') {
          this.sessions.delete(msg.id);
        }
      }

      terminate() {}
    }

    (globalThis as any).Worker = BackpressureMockWorker;

    const session = shaMod.createStreamingSha256Session({ maxInFlightChunks: 2 });
    const c1 = new Uint8Array([1, 2, 3, 4]).buffer;
    const c2 = new Uint8Array([5, 6, 7, 8]).buffer;
    const c3 = new Uint8Array([9, 10, 11, 12]).buffer;

    // First two chunks dispatch immediately (up to maxInFlightChunks = 2)
    await session.update(c1, { transfer: true });
    await session.update(c2, { transfer: false });
    assert.equal(deferredAcks.length, 2);
    assert.equal(transferredBuffers[0], c1, 'transfer: true should transfer original ArrayBuffer');
    assert.notEqual(transferredBuffers[1], c2, 'transfer: false should transfer a cloned ArrayBuffer');

    // Third chunk must block on backpressure until an ack arrives
    let thirdResolved = false;
    const thirdPromise = session.update(c3, { transfer: true }).then(() => {
      thirdResolved = true;
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(thirdResolved, false, '3rd update should wait on bounded backpressure');

    // Release first ack -> 3rd update proceeds
    deferredAcks.shift()!();
    await thirdPromise;
    assert.equal(thirdResolved, true);

    // Flush remaining acks and verify digest
    holdAcks = false;
    while (deferredAcks.length > 0) {
      deferredAcks.shift()!();
    }
    const digest = await session.digest();
    assert.equal(digest, nodeSha256(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])));

    // Multiplex 6 concurrent sessions onto desktop cap of 2 workers without deadlock
    const payloads = Array.from({ length: 6 }, (_, i) => crypto.randomBytes(8192 + i * 31));
    const digests = await Promise.all(
      payloads.map(async (buf) => {
        const s = shaMod.createStreamingSha256Session();
        await s.update(buf.subarray(0, 4096));
        await s.update(buf.subarray(4096));
        return s.digest();
      })
    );
    assert.deepEqual(digests, payloads.map((b) => nodeSha256(b)));
    assert.equal(spawnedWorkers, 2, 'Pool must stay capped at 2 workers on desktop');
  });

  it('falls back to main-thread Sha256Hasher when Worker fails during init without detaching buffers', async () => {
    const payload = crypto.randomBytes(32_768);
    const expected = nodeSha256(payload);

    // Case 1: Worker emits error during init
    (globalThis as any).Worker = class ErrorOnInitWorker {
      private listeners = new Map<string, Set<(event: any) => void>>();
      addEventListener(type: string, fn: (event: any) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }
      postMessage() {
        queueMicrotask(() => {
          for (const fn of this.listeners.get('error') || []) {
            fn(new Event('error'));
          }
        });
      }
      terminate() {}
    };

    const s1 = shaMod.createStreamingSha256Session();
    await s1.update(payload.subarray(0, 16_384));
    await s1.update(payload.subarray(16_384));
    assert.equal(await s1.digest(), expected);

    // Case 2: Worker constructor throws synchronously
    shaMod.terminateSha256WorkerPool();
    (globalThis as any).Worker = class ThrowingWorker {
      constructor() {
        throw new Error('Blocked by CSP');
      }
    };

    const s2 = shaMod.createStreamingSha256Session();
    await s2.update(payload);
    assert.equal(await s2.digest(), expected);
  });

  it('uses crypto.subtle.digest in computeBufferSha256 when WebCrypto is available and worker pool on plain HTTP', async () => {
    const payload = crypto.randomBytes(16_384);
    const expected = nodeSha256(payload);

    // Case 1: Secure context with crypto.subtle available -> uses WebCrypto, zero workers spawned
    let subtleCalls = 0;
    let workerSpawned = 0;
    (globalThis as any).Worker = class UnusedWorker {
      constructor() {
        workerSpawned++;
      }
      addEventListener() {}
      postMessage() {}
      terminate() {}
    };
    Object.defineProperty(globalThis, 'crypto', {
      value: {
        getRandomValues: (arr: Uint8Array) => crypto.randomFillSync(arr),
        subtle: {
          async digest(algo: string, data: ArrayBuffer) {
            subtleCalls++;
            assert.equal(algo, 'SHA-256');
            const out = crypto.createHash('sha256').update(new Uint8Array(data)).digest();
            return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
          },
        },
      },
      configurable: true,
    });

    const webCryptoDigest = await shaMod.computeBufferSha256(payload);
    assert.equal(webCryptoDigest, expected);
    assert.equal(subtleCalls, 1, 'Should invoke crypto.subtle.digest when WebCrypto is available');
    assert.equal(workerSpawned, 0, 'Should not spawn workers when WebCrypto fast path handles buffer');

    // Case 2: Plain HTTP (crypto.subtle unavailable) -> delegates to worker pool
    Object.defineProperty(globalThis, 'crypto', {
      value: {
        getRandomValues: (arr: Uint8Array) => crypto.randomFillSync(arr),
        subtle: undefined,
      },
      configurable: true,
    });

    let workerUpdates = 0;
    (globalThis as any).Worker = class PlainHttpMockWorker {
      private listeners = new Map<string, Set<(event: any) => void>>();
      private sessions = new Map<number, InstanceType<typeof shaMod.Sha256Hasher>>();
      constructor() {
        workerSpawned++;
      }
      addEventListener(type: string, fn: (event: any) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }
      private emit(msg: Sha256WorkerResponse) {
        for (const fn of this.listeners.get('message') || []) {
          fn({ data: msg });
        }
      }
      postMessage(msg: Sha256WorkerRequest) {
        if (msg.type === 'init') {
          this.sessions.set(msg.id, new shaMod.Sha256Hasher());
          queueMicrotask(() => this.emit({ type: 'ack', id: msg.id, seq: 0 }));
        } else if (msg.type === 'update') {
          workerUpdates++;
          this.sessions.get(msg.id)!.update(new Uint8Array(msg.data, msg.byteOffset ?? 0, msg.byteLength ?? msg.data.byteLength));
          queueMicrotask(() => this.emit({ type: 'ack', id: msg.id, seq: msg.seq }));
        } else if (msg.type === 'digest') {
          const digest = this.sessions.get(msg.id)!.digestHex();
          this.sessions.delete(msg.id);
          queueMicrotask(() => this.emit({ type: 'result', id: msg.id, digest }));
        }
      }
      terminate() {}
    };

    const workerDigest = await shaMod.computeBufferSha256(payload);
    assert.equal(workerDigest, expected);
    assert.equal(workerSpawned, 1, 'Plain HTTP should spawn worker pool');
    assert.equal(workerUpdates, 1, 'Plain HTTP should hash buffer inside worker');
  });
});
