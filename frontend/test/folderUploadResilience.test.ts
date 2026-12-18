import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

describe('folderUpload hidden filtering and uploadFilesSmartly batch bisection', () => {
  let vite: ViteDevServer;
  let folderMod: typeof import('../src/utils/folderUpload.ts');
  let uploadMod: typeof import('../src/utils/chunkedUpload.ts');

  const originalWindow = (globalThis as any).window;
  const originalDocument = (globalThis as any).document;
  const originalNavigator = (globalThis as any).navigator;
  const originalXHR = (globalThis as any).XMLHttpRequest;

  before(async () => {
    vite = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'error',
    });
    folderMod = (await vite.ssrLoadModule('/src/utils/folderUpload.ts')) as typeof import('../src/utils/folderUpload.ts');
    uploadMod = (await vite.ssrLoadModule('/src/utils/chunkedUpload.ts')) as typeof import('../src/utils/chunkedUpload.ts');
  });

  after(async () => {
    await vite.close();
  });

  beforeEach(() => {
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
        platform: 'MacIntel',
        maxTouchPoints: 0,
      },
      configurable: true,
      writable: true,
    });
    (globalThis as any).window = {
      location: {
        origin: 'http://192.168.1.50:5050',
        hostname: '192.168.1.50',
        protocol: 'http:',
        pathname: '/',
      },
      addEventListener() {},
      removeEventListener() {},
    };
    (globalThis as any).document = {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    };
  });

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as any).window;
    } else {
      (globalThis as any).window = originalWindow;
    }
    if (originalDocument === undefined) {
      delete (globalThis as any).document;
    } else {
      (globalThis as any).document = originalDocument;
    }
    if (originalNavigator === undefined) {
      delete (globalThis as any).navigator;
    } else {
      Object.defineProperty(globalThis, 'navigator', {
        value: originalNavigator,
        configurable: true,
        writable: true,
      });
    }
    if (originalXHR === undefined) {
      delete (globalThis as any).XMLHttpRequest;
    } else {
      (globalThis as any).XMLHttpRequest = originalXHR;
    }
  });

  it('partitions dot-prefixed entries out while keeping visible nested project files', () => {
    const mk = (relativePath: string) => ({
      file: new File(['data'], relativePath.split('/').pop() || 'file'),
      relativePath,
    });

    const input = [
      mk('extension for Flow to AI connecter/.DS_Store'),
      mk('extension for Flow to AI connecter/.git/objects/pack/pack-abc.pack'),
      mk('extension for Flow to AI connecter/.env'),
      mk('extension for Flow to AI connecter/videos/flow-connector-demo/compositions/scene-02-popup-gen.html'),
      mk('extension for Flow to AI connecter/videos/flow-connector-demo/snapshots/frame-00-at-8s.png'),
      mk('extension for Flow to AI connecter/manifest.v2.json'),
    ];

    const { shareable, skippedHidden } = folderMod.partitionHiddenFiles(input);
    assert.deepEqual(
      shareable.map((item) => item.relativePath),
      [
        'extension for Flow to AI connecter/videos/flow-connector-demo/compositions/scene-02-popup-gen.html',
        'extension for Flow to AI connecter/videos/flow-connector-demo/snapshots/frame-00-at-8s.png',
        'extension for Flow to AI connecter/manifest.v2.json',
      ],
    );
    assert.equal(skippedHidden.length, 3);
    assert.equal(folderMod.hasHiddenPathSegment('proj\\.hidden\\secret.txt'), true);
    assert.equal(folderMod.hasHiddenPathSegment('proj/src/v2.test.ts'), false);
  });

  it('bisects failing multi-file batches on per-file 403 so valid files succeed and only the bad file fails', async () => {
    const uploadedPaths: string[] = [];
    const batchSizesSeen: number[] = [];

    class BisectMockXHR {
      upload: Record<string, any> = {};
      status = 0;
      responseText = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      addEventListener() {}
      removeEventListener() {}
      open() {}
      setRequestHeader() {}
      send(body: FormData) {
        const rawPaths = String(body.get('paths') || '[]');
        const paths = JSON.parse(rawPaths) as string[];
        batchSizesSeen.push(paths.length);

        const hasHidden = paths.some((p) => folderMod.hasHiddenPathSegment(p));
        queueMicrotask(() => {
          if (hasHidden) {
            this.status = 403;
            this.responseText = JSON.stringify({
              error: 'Access denied: hidden dot-prefixed paths are not allowed',
            });
          } else {
            this.status = 200;
            this.responseText = JSON.stringify({ success: true, files: paths });
            uploadedPaths.push(...paths);
          }
          this.onload?.();
        });
      }
      abort() {
        this.onabort?.();
      }
    }
    (globalThis as any).XMLHttpRequest = BisectMockXHR;

    const mk = (relativePath: string) => ({
      file: new File(['hello'], relativePath.split('/').pop() || 'file'),
      relativePath,
    });
    const items = [
      mk('proj/scene-01.html'),
      mk('proj/scene-02.html'),
      mk('proj/.git/config'),
      mk('proj/frame-00.png'),
      mk('proj/frame-01.png'),
    ];

    const result = await uploadMod.uploadFilesSmartly(items, 'TestMac');

    assert.equal(result.status, 'partial');
    assert.equal(result.uploadedCount, 4);
    assert.deepEqual(
      uploadedPaths.sort(),
      ['proj/frame-00.png', 'proj/frame-01.png', 'proj/scene-01.html', 'proj/scene-02.html'],
    );
    assert.deepEqual(
      result.failedItems.map((i) => i.relativePath),
      ['proj/.git/config'],
    );
    assert.ok(batchSizesSeen[0] === 5, 'Initial attempt should upload all 5 small files together');
  });

  it('does not bisect room-wide or auth errors like 403 uploads disabled', async () => {
    let requestCount = 0;

    class RoomBlockedXHR {
      upload: Record<string, any> = {};
      status = 0;
      responseText = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      addEventListener() {}
      removeEventListener() {}
      open() {}
      setRequestHeader() {}
      send() {
        requestCount++;
        queueMicrotask(() => {
          this.status = 403;
          this.responseText = JSON.stringify({ error: 'File uploads are disabled by room host' });
          this.onload?.();
        });
      }
      abort() {}
    }
    (globalThis as any).XMLHttpRequest = RoomBlockedXHR;

    const items = [
      { file: new File(['a'], 'a.txt'), relativePath: 'proj/a.txt' },
      { file: new File(['b'], 'b.txt'), relativePath: 'proj/b.txt' },
      { file: new File(['c'], 'c.txt'), relativePath: 'proj/c.txt' },
    ];

    const result = await uploadMod.uploadFilesSmartly(items, 'TestPeer');
    assert.equal(requestCount, 1);
    assert.equal(result.status, 'failed');
    assert.equal(result.uploadedCount, 0);
    assert.equal(result.failedItems.length, 3);
  });
});
