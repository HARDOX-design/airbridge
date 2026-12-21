const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-async-targeted-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore, UPLOADS_DIR } = require('../index');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function createServer() {
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function peerHeaders(deviceId = 'probe-peer') {
  return {
    'X-AirBridge-Simulated-Peer': '1',
    'X-AirBridge-Device-Id': deviceId,
  };
}

async function measureProbeLatencyDuringLoad(baseUrl, targetPath, concurrency) {
  const probeController = new AbortController();
  const { signal } = probeController;
  const probeLatencies = [];

  const probeLoop = (async () => {
    while (!signal.aborted) {
      const start = performance.now();
      const res = await fetch(`${baseUrl}/api/info`);
      assert.equal(res.status, 200);
      await res.json();
      probeLatencies.push(performance.now() - start);
      if (!signal.aborted) {
        await new Promise((r) => setTimeout(r, 15));
      }
    }
  })();

  const responses = await Promise.all(
    Array.from({ length: concurrency }, () =>
      fetch(`${baseUrl}${targetPath}`, { headers: peerHeaders() }),
    ),
  );
  const bodies = await Promise.all(
    responses.map(async (r) => ({ status: r.status, json: await r.json() })),
  );

  probeController.abort();
  await probeLoop;

  const maxLatencyMs =
    probeLatencies.length > 0 ? Math.max(...probeLatencies) : 0;
  return { bodies, probeLatencies, maxLatencyMs };
}

describe('Async Targeted-File Scans', () => {
  it('keeps /api/info probes responsive during concurrent non-host /api/files and /api/folder-manifest scans', async () => {
    const { server, baseUrl } = await createServer();
    const FILE_COUNT = 4000;
    const folderName = 'bench-folder';
    const folderPath = path.join(UPLOADS_DIR, folderName);

    const origReaddirSync = fs.readdirSync;
    const origLstatSync = fs.lstatSync;

    try {
      // Populate multi-thousand-file folder on disk
      fs.mkdirSync(folderPath, { recursive: true });
      for (let i = 0; i < FILE_COUNT; i++) {
        fs.writeFileSync(path.join(folderPath, `f_${i}.txt`), 'x');
      }

      // Upload a root targeted file and a targeted file inside bench-folder restricted to another peer
      // so collectPermittedArchiveEntriesAsync must traverse bench-folder for non-host peers.
      const rootForm = new FormData();
      rootForm.append('recipients', JSON.stringify(['other-peer-id']));
      rootForm.append(
        'files',
        new Blob(['root-secret'], { type: 'text/plain' }),
        'targeted-secret.txt',
      );
      const rootUploadRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: rootForm,
      });
      assert.equal(rootUploadRes.status, 200);

      const nestedForm = new FormData();
      nestedForm.append(
        'paths',
        JSON.stringify([`${folderName}/nested-secret.txt`]),
      );
      nestedForm.append('recipients', JSON.stringify(['other-peer-id']));
      nestedForm.append(
        'files',
        new Blob(['nested-secret'], { type: 'text/plain' }),
        'nested-secret.txt',
      );
      const nestedUploadRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: nestedForm,
      });
      assert.equal(nestedUploadRes.status, 200);
      assert.ok(
        stateStore.targetedFiles.size >= 2,
        'Expected targeted files in stateStore',
      );

      // Measure baseline /api/info latency
      const baselineLatencies = [];
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now();
        const res = await fetch(`${baseUrl}/api/info`);
        assert.equal(res.status, 200);
        await res.json();
        baselineLatencies.push(performance.now() - t0);
      }
      const baselineMaxMs = Math.max(...baselineLatencies);

      // Spy on sync fs traversal calls touching bench-folder contents
      const resolvedFolder = path.resolve(folderPath);
      const resolvedFolderPrefix = resolvedFolder + path.sep;
      let syncFolderTraversalCalls = 0;
      fs.readdirSync = function spyReaddirSync(target, ...args) {
        const resolved = path.resolve(String(target));
        if (
          resolved === resolvedFolder ||
          resolved.startsWith(resolvedFolderPrefix)
        ) {
          syncFolderTraversalCalls++;
        }
        return origReaddirSync.call(this, target, ...args);
      };
      fs.lstatSync = function spyLstatSync(target, ...args) {
        if (path.resolve(String(target)).startsWith(resolvedFolderPrefix)) {
          syncFolderTraversalCalls++;
        }
        return origLstatSync.call(this, target, ...args);
      };

      // 1. Concurrent non-host GET /api/files
      const filesLoad = await measureProbeLatencyDuringLoad(
        baseUrl,
        '/api/files',
        4,
      );
      for (const { status, json } of filesLoad.bodies) {
        assert.equal(status, 200);
        assert.equal(
          json.files.some((f) => f.name === 'targeted-secret.txt'),
          false,
          'Targeted file must be hidden from non-host peer',
        );
        const folderEntry = json.files.find((f) => f.name === folderName);
        assert.ok(
          folderEntry && folderEntry.isDirectory,
          'Expected bench-folder in listing',
        );
        assert.equal(folderEntry.fileCount, FILE_COUNT);
      }
      assert.equal(
        syncFolderTraversalCalls,
        0,
        'GET /api/files must not use synchronous readdirSync/lstatSync on folder entries',
      );
      assert.ok(
        filesLoad.probeLatencies.length >= 2,
        `Expected multiple /api/info probes during /api/files scan, got ${filesLoad.probeLatencies.length}`,
      );
      assert.ok(
        filesLoad.maxLatencyMs < Math.max(250, baselineMaxMs * 10),
        `Expected /api/info probe latency to stay responsive during /api/files load, got max ${filesLoad.maxLatencyMs.toFixed(1)}ms (baseline ${baselineMaxMs.toFixed(1)}ms)`,
      );

      // 2. Concurrent non-host GET /api/folder-manifest/bench-folder
      const manifestLoad = await measureProbeLatencyDuringLoad(
        baseUrl,
        `/api/folder-manifest/${folderName}`,
        4,
      );
      for (const { status, json } of manifestLoad.bodies) {
        assert.equal(status, 200);
        assert.equal(json.folderName, folderName);
        assert.equal(json.files.length, FILE_COUNT);
      }
      assert.equal(
        syncFolderTraversalCalls,
        0,
        'GET /api/folder-manifest/* must not use synchronous readdirSync/lstatSync on folder entries',
      );
      assert.ok(
        manifestLoad.probeLatencies.length >= 2,
        `Expected multiple /api/info probes during /api/folder-manifest scan, got ${manifestLoad.probeLatencies.length}`,
      );
      assert.ok(
        manifestLoad.maxLatencyMs < Math.max(250, baselineMaxMs * 10),
        `Expected /api/info probe latency to stay responsive during /api/folder-manifest load, got max ${manifestLoad.maxLatencyMs.toFixed(1)}ms (baseline ${baselineMaxMs.toFixed(1)}ms)`,
      );

      // 3. Non-host GET /api/download-folder/bench-folder uses async traversal and excludes unauthorized targeted files
      const zipRes = await fetch(
        `${baseUrl}/api/download-folder/${folderName}?compress=0`,
        {
          method: 'HEAD',
          headers: peerHeaders(),
        },
      );
      assert.equal(zipRes.status, 200);
      assert.equal(
        syncFolderTraversalCalls,
        0,
        'GET /api/download-folder/* must not use synchronous readdirSync/lstatSync on folder entries',
      );

      // 4. Host still sees the targeted file
      const hostRes = await fetch(`${baseUrl}/api/files`);
      assert.equal(hostRes.status, 200);
      const hostData = await hostRes.json();
      assert.equal(
        hostData.files.some((f) => f.name === 'targeted-secret.txt'),
        true,
        'Host must still see targeted file',
      );
    } finally {
      fs.readdirSync = origReaddirSync;
      fs.lstatSync = origLstatSync;
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
