import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ViteDevServer } from 'vite';
import {
  sanitizeCameraSnapLabel,
  buildCameraSnapFilename,
  createCameraSnapFile,
} from '../src/utils/cameraSnap.ts';
import type { TraversedFile } from '../src/utils/folderUpload.ts';

function makeFile(name: string, content = 'jpeg-bytes', type = 'image/jpeg'): File {
  return new File([content], name, { type });
}

describe('cameraSnap filename sanitization and preflight compliance', () => {
  it('sanitizes valid labels while preserving readable characters', () => {
    assert.equal(sanitizeCameraSnapLabel('  Receipt - Team Lunch  '), 'Receipt - Team Lunch');
    assert.equal(
      buildCameraSnapFilename(makeFile('IMG_001.jpg'), 'Receipt - Team Lunch', 1700000000000),
      'Receipt - Team Lunch_1700000000000.jpg',
    );
  });

  it('falls back to CameraSnap_<timestamp>.<ext> when note is blank or strips to empty', () => {
    assert.equal(
      buildCameraSnapFilename(makeFile('IMG_001.png', 'png', 'image/png'), '   ', 1700000000000),
      'CameraSnap_1700000000000.png',
    );
    assert.equal(
      buildCameraSnapFilename(makeFile('IMG_001.webp', 'w', 'image/webp'), '...///\\\\\u0000', 1700000000000),
      'CameraSnap_1700000000000.webp',
    );
  });

  it('strips control chars, path separators, leading dots, and trailing dots/spaces', () => {
    const label = sanitizeCameraSnapLabel('..hidden/../../foo\\bar:baz*?"<>|\x01\x1f..  ');
    assert.equal(label.startsWith('.'), false);
    assert.equal(label.endsWith('.'), false);
    assert.equal(label.endsWith(' '), false);
    assert.equal(label.includes('/'), false);
    assert.equal(label.includes('\\'), false);
    assert.equal(label.includes(':'), false);
    assert.equal(
      [...label].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f),
      false,
    );
    assert.equal(label, 'hidden .. .. foo bar baz');
  });

  it('prefixes Windows reserved device names (including dotted forms) so preflight accepts them', () => {
    assert.equal(sanitizeCameraSnapLabel('CON'), 'Snap_CON');
    assert.equal(sanitizeCameraSnapLabel('nul.receipt'), 'Snap_nul.receipt');
    assert.equal(sanitizeCameraSnapLabel('COM1'), 'Snap_COM1');
    assert.equal(sanitizeCameraSnapLabel('lpt9.backup'), 'Snap_lpt9.backup');
  });

  it('caps long labels well below 255 characters and preserves safe extensions or MIME fallback', () => {
    const longNote = 'A'.repeat(200);
    const filename = buildCameraSnapFilename(
      { name: 'camera-capture', type: 'image/png' },
      longNote,
      1700000000000,
    );
    assert.ok(filename.length <= 90, `Expected bounded filename length, got ${filename.length}`);
    assert.ok(filename.endsWith('_1700000000000.png'));
    assert.equal(
      buildCameraSnapFilename({ name: 'evil.exe', type: 'application/octet-stream' }, 'Receipt', 1700000000000),
      'Receipt_1700000000000.jpg',
    );
  });

  it('createCameraSnapFile wraps the original bytes with the sanitized filename', async () => {
    const raw = makeFile('IMG_999.jpg', 'hello-photo', 'image/jpeg');
    const wrapped = createCameraSnapFile(raw, 'Passport Scan', 1700000000000);
    assert.equal(wrapped.name, 'Passport Scan_1700000000000.jpg');
    assert.equal(wrapped.type, 'image/jpeg');
    assert.equal(await wrapped.text(), 'hello-photo');
  });
});

describe('transferManager Receive Review waiting and declined preflight retry', () => {
  let vite: ViteDevServer;
  let managerMod: typeof import('../src/utils/transferManager.ts');
  let uploadMod: typeof import('../src/utils/chunkedUpload.ts');

  before(async () => {
    vite = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'error',
    });
    uploadMod = (await vite.ssrLoadModule('/src/utils/chunkedUpload.ts')) as typeof import('../src/utils/chunkedUpload.ts');
    managerMod = (await vite.ssrLoadModule('/src/utils/transferManager.ts')) as typeof import('../src/utils/transferManager.ts');
  });

  after(async () => {
    await vite?.close();
  });

  it('propagates waitingApproval from progress updates and clears it on completion', async () => {
    const snapshots: Array<{ status: string; waitingApproval?: boolean }> = [];
    const toasts: Array<{ message: string; type?: string }> = [];

    const manager = managerMod.createTransferManager({
      uploadFn: async (items, _sender, onProgress) => {
        onProgress?.({
          percent: 0,
          currentFileName: 'Waiting for host approval...',
          fileIndex: 0,
          totalFiles: items.length,
          speedMBs: 0,
          elapsedSecs: 0,
          waitingApproval: true,
        });
        await new Promise((r) => setTimeout(r, 10));
        onProgress?.({
          percent: 60,
          currentFileName: items[0].file.name,
          fileIndex: 1,
          totalFiles: items.length,
          loadedBytes: 60,
          totalBytes: 100,
          speedMBs: 12,
          elapsedSecs: 0.1,
        });
        return {
          ok: true,
          status: 'completed',
          durationMs: 120,
          totalBytes: 100,
          avgSpeedMBs: 12,
          uploadedCount: 1,
          failedItems: [],
          failures: [],
        };
      },
      callbacks: {
        onToast: (message, type) => toasts.push({ message, type }),
      },
    });

    manager.subscribe(() => {
      const snap = manager.getSnapshot();
      if (snap.jobs[0]) {
        snapshots.push({
          status: snap.jobs[0].status,
          waitingApproval: snap.jobs[0].waitingApproval,
        });
      }
    });

    const snapFile = createCameraSnapFile(makeFile('IMG.jpg'), 'Receipt', 1700000000000);
    const items: TraversedFile[] = [{ file: snapFile, relativePath: snapFile.name }];
    manager.enqueueUpload({ items, sender: 'Pixel', label: snapFile.name });

    await new Promise((r) => setTimeout(r, 50));

    assert.ok(
      snapshots.some((s) => s.status === 'active' && s.waitingApproval === true),
      'Expected active snapshot with waitingApproval=true',
    );
    const finalJob = manager.getSnapshot().jobs[0];
    assert.equal(finalJob.status, 'completed');
    assert.equal(finalJob.waitingApproval, false);
    assert.ok(
      toasts.some((t) => t.type === 'success'),
      'Expected success-severity toast on upload completion',
    );
  });

  it('marks declined preflight as failed with localized error toast and supports retry', async () => {
    const toasts: Array<{ message: string; type?: string }> = [];
    const originalFetch = globalThis.fetch;
    const originalWindow = (globalThis as Record<string, unknown>).window;
    let attempt = 0;

    (globalThis as Record<string, unknown>).window = {
      location: { origin: 'http://127.0.0.1:5050', protocol: 'http:', hostname: '127.0.0.1' },
    };

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/api/upload-preflight') && !url.includes('/status')) {
        attempt += 1;
        return new Response(JSON.stringify({ status: 'pending', sessionId: `sess_${attempt}` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/status')) {
        return new Response(
          JSON.stringify({
            status: 'declined',
            errorCode: 'PREFLIGHT_TRANSFER_DECLINED',
            error: 'Transfer declined by host',
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    try {
      const manager = managerMod.createTransferManager({
        uploadFn: uploadMod.uploadFilesSmartly,
        callbacks: {
          onToast: (message, type) => toasts.push({ message, type }),
        },
      });

      const snapFile = createCameraSnapFile(makeFile('IMG.jpg'), 'Receipt', 1700000000000);
      const jobId = manager.enqueueUpload({
        items: [{ file: snapFile, relativePath: snapFile.name }],
        sender: 'Pixel',
        label: snapFile.name,
      });

      await new Promise((r) => setTimeout(r, 80));

      const failedJob = manager.getSnapshot().jobs.find((j) => j.id === jobId);
      assert.ok(failedJob, 'Expected job in transfer manager');
      assert.equal(failedJob.status, 'failed');
      assert.equal(failedJob.canRetry, true);
      assert.equal(failedJob.waitingApproval, false);
      assert.ok(
        failedJob.error === 'Transfer was declined by the host.' ||
          failedJob.error === 'preflight.error.PREFLIGHT_TRANSFER_DECLINED',
        `Unexpected decline error: ${failedJob.error}`,
      );
      assert.ok(
        toasts.some((t) => t.type === 'error' && t.message === failedJob.error),
        'Expected error-severity toast matching decline error',
      );

      // Verify retry re-triggers preflight
      manager.retryTransfer(jobId);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(attempt, 2, 'Expected retryTransfer to re-run preflight');
    } finally {
      globalThis.fetch = originalFetch;
      if (originalWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = originalWindow;
      }
    }
  });
});
