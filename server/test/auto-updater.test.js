const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const {
  MAX_DOWNLOAD_BYTES,
  parseSemver,
  compareSemver,
  resolvePlatformAssetName,
  isAllowedDownloadUrl,
  isAllowedReleaseNotesUrl,
  resolveReleaseNotesUrl,
  parseSha256Sums,
  createAutoUpdater,
} = require('../lib/autoUpdater');

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeReleaseResponse(version, assetName) {
  return new Response(
    JSON.stringify({
      tag_name: `v${version}`,
      assets: [
        {
          name: assetName,
          browser_download_url: `https://github.com/ursishant/airbridge/releases/download/v${version}/${assetName}`,
        },
        {
          name: 'SHA256SUMS.txt',
          browser_download_url: `https://github.com/ursishant/airbridge/releases/download/v${version}/SHA256SUMS.txt`,
        },
      ],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('autoUpdater helpers', () => {
  it('parses and compares semantic versions', () => {
    assert.deepEqual(parseSemver('v1.2.3'), {
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: '',
    });
    assert.equal(compareSemver('1.0.1', '1.0.0'), 1);
    assert.equal(compareSemver('v1.0.0', '1.0.0'), 0);
    assert.equal(compareSemver('1.0.0-beta.1', '1.0.0'), -1);
    assert.equal(compareSemver('1.2.0', '1.10.0'), -1);
    assert.equal(parseSemver('invalid'), null);
  });

  it('resolves exact platform archive names', () => {
    assert.equal(
      resolvePlatformAssetName('1.0.0', 'darwin', 'arm64'),
      'AirBridge-v1.0.0-macos-arm64.tar.xz',
    );
    assert.equal(
      resolvePlatformAssetName('1.2.3', 'darwin', 'x64'),
      'AirBridge-v1.2.3-macos-x64.tar.xz',
    );
    assert.equal(
      resolvePlatformAssetName('1.2.3', 'linux', 'x64'),
      'AirBridge-v1.2.3-linux-x64.tar.xz',
    );
    assert.equal(
      resolvePlatformAssetName('1.2.3', 'win32', 'x64'),
      'AirBridge-v1.2.3-windows-x64.zip',
    );
    assert.equal(resolvePlatformAssetName('1.2.3', 'freebsd', 'x64'), null);
  });

  it('allows only HTTPS GitHub release hosts', () => {
    assert.equal(
      isAllowedDownloadUrl(
        'https://github.com/ursishant/airbridge/releases/download/v1.0.1/AirBridge-v1.0.1-macos-arm64.tar.xz',
      ),
      true,
    );
    assert.equal(
      isAllowedDownloadUrl(
        'https://objects.githubusercontent.com/github-production-release-asset/test',
      ),
      true,
    );
    assert.equal(
      isAllowedDownloadUrl('http://github.com/ursishant/airbridge'),
      false,
    );
    assert.equal(
      isAllowedDownloadUrl('https://evil.example.com/update.tar.xz'),
      false,
    );
  });

  it('parses SHA256SUMS.txt lines cleanly', () => {
    const hash = 'a'.repeat(64);
    const sums = parseSha256Sums(
      `${hash}  AirBridge-v1.0.1-macos-arm64.tar.xz\n`,
    );
    assert.equal(sums.get('AirBridge-v1.0.1-macos-arm64.tar.xz'), hash);
  });

  it('stays disabled when not running as a standalone SEA binary', async () => {
    let called = false;
    const updater = createAutoUpdater({
      currentVersion: '1.0.0',
      isStandalone: false,
      fetchImpl: async () => {
        called = true;
        throw new Error('should not fetch');
      },
    });
    const status = await updater.checkAndUpdate();
    assert.equal(called, false);
    assert.equal(status.status, 'disabled');
    assert.equal(status.enabled, false);
  });

  it('reports up_to_date when remote version matches current', async () => {
    const updater = createAutoUpdater({
      currentVersion: '1.0.0',
      isStandalone: true,
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      fetchImpl: async () =>
        new Response(JSON.stringify({ tag_name: 'v1.0.0', assets: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    const status = await updater.checkAndUpdate();
    assert.equal(status.status, 'up_to_date');
    assert.equal(status.latestVersion, '1.0.0');
  });

  it('rejects archive when SHA-256 checksum mismatches', async () => {
    const assetName = 'AirBridge-v1.1.0-macos-arm64.tar.xz';
    let extractCalled = false;
    const beforeDirs = new Set(
      fs
        .readdirSync(os.tmpdir())
        .filter((name) => name.startsWith('airbridge-update-')),
    );
    const updater = createAutoUpdater({
      currentVersion: '1.0.0',
      isStandalone: true,
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      fetchImpl: async (url) => {
        if (url.includes('/releases/latest')) {
          return makeReleaseResponse('1.1.0', assetName);
        }
        if (url.endsWith('SHA256SUMS.txt')) {
          return new Response(`${'0'.repeat(64)}  ${assetName}\n`, {
            status: 200,
          });
        }
        return new Response(Buffer.from('corrupt-payload'), { status: 200 });
      },
      execFileImpl: (_cmd, _args, _opts, cb) => {
        extractCalled = true;
        cb(null);
      },
    });
    const status = await updater.checkAndUpdate();
    assert.equal(status.status, 'error');
    assert.equal(status.downloadedVersion, null);
    assert.equal(extractCalled, false);
    const afterDirs = fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith('airbridge-update-'));
    for (const dir of afterDirs) {
      assert.equal(
        beforeDirs.has(dir),
        true,
        `Leftover temp directory found: ${dir}`,
      );
    }
  });

  it('streams archive to disk, verifies incremental SHA-256, swaps POSIX binary, and cleans up temp dir', async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-test-posix-'));
    let observedTempDir = null;
    try {
      const execPath = path.join(workDir, 'AirBridge-linux-x64');
      fs.writeFileSync(execPath, 'old-binary-v1');
      const assetName = 'AirBridge-v1.2.0-linux-x64.tar.xz';
      const chunks = [
        Buffer.from('archive-chunk-1-'),
        Buffer.from('archive-chunk-2-'),
        Buffer.from('archive-chunk-3'),
      ];
      const fullArchive = Buffer.concat(chunks);
      const expectedDigest = sha256Hex(fullArchive);
      const newBinaryContent = Buffer.from('#!/bin/sh\necho v1.2.0\n');

      const updater = createAutoUpdater({
        currentVersion: '1.0.0',
        isStandalone: true,
        platform: 'linux',
        arch: 'x64',
        execPath,
        env: {},
        logger: { log() {}, warn() {} },
        fetchImpl: async (url) => {
          if (url.includes('/releases/latest')) {
            return makeReleaseResponse('1.2.0', assetName);
          }
          if (url.endsWith('SHA256SUMS.txt')) {
            return new Response(`${expectedDigest}  ${assetName}\n`, {
              status: 200,
            });
          }
          let idx = 0;
          const stream = new ReadableStream({
            pull(controller) {
              if (idx < chunks.length) {
                controller.enqueue(chunks[idx++]);
              } else {
                controller.close();
              }
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-length': String(fullArchive.length) },
          });
        },
        execFileImpl: (cmd, args, _opts, cb) => {
          assert.equal(cmd, 'tar');
          const archivePath = args[args.indexOf('-xJf') + 1];
          const extractDir = args[args.indexOf('-C') + 1];
          observedTempDir = path.dirname(archivePath);
          assert.deepEqual(fs.readFileSync(archivePath), fullArchive);
          fs.writeFileSync(
            path.join(extractDir, 'AirBridge-linux-x64'),
            newBinaryContent,
          );
          cb(null);
        },
      });

      const status = await updater.checkAndUpdate();
      assert.equal(status.status, 'ready');
      assert.equal(status.downloadedVersion, '1.2.0');
      assert.deepEqual(fs.readFileSync(execPath), newBinaryContent);
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(execPath).mode & 0o777, 0o755);
      }
      assert.ok(observedTempDir);
      assert.equal(fs.existsSync(observedTempDir), false);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('supports fallback Response objects without body.getReader()', async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-test-fallback-'));
    try {
      const execPath = path.join(workDir, 'AirBridge-linux-x64');
      fs.writeFileSync(execPath, 'old-binary');
      const assetName = 'AirBridge-v1.3.0-linux-x64.tar.xz';
      const archiveBytes = Buffer.from('non-streaming-archive-payload');
      const expectedDigest = sha256Hex(archiveBytes);
      const newBinaryContent = Buffer.from('new-binary-v1.3.0');

      const updater = createAutoUpdater({
        currentVersion: '1.0.0',
        isStandalone: true,
        platform: 'linux',
        arch: 'x64',
        execPath,
        env: {},
        logger: { log() {}, warn() {} },
        fetchImpl: async (url) => {
          if (url.includes('/releases/latest')) {
            return makeReleaseResponse('1.3.0', assetName);
          }
          if (url.endsWith('SHA256SUMS.txt')) {
            return new Response(`${expectedDigest}  ${assetName}\n`, {
              status: 200,
            });
          }
          return {
            ok: true,
            status: 200,
            headers: new Headers({
              'content-length': String(archiveBytes.length),
            }),
            body: null,
            async arrayBuffer() {
              return archiveBytes.buffer.slice(
                archiveBytes.byteOffset,
                archiveBytes.byteOffset + archiveBytes.byteLength,
              );
            },
          };
        },
        execFileImpl: (_cmd, args, _opts, cb) => {
          const extractDir = args[args.indexOf('-C') + 1];
          fs.writeFileSync(
            path.join(extractDir, 'AirBridge-linux-x64'),
            newBinaryContent,
          );
          cb(null);
        },
      });

      const status = await updater.checkAndUpdate();
      assert.equal(status.status, 'ready');
      assert.equal(status.downloadedVersion, '1.3.0');
      assert.deepEqual(fs.readFileSync(execPath), newBinaryContent);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('performs async Windows binary swap and replaces stale .old binary', async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-test-win32-'));
    let observedTempDir = null;
    try {
      const execPath = path.join(workDir, 'AirBridge-windows-x64.exe');
      const oldPath = `${execPath}.old`;
      fs.writeFileSync(execPath, 'current-win-v1');
      fs.writeFileSync(oldPath, 'stale-win-v0');

      const assetName = 'AirBridge-v1.4.0-windows-x64.zip';
      const archiveBytes = Buffer.from('fake-zip-archive');
      const expectedDigest = sha256Hex(archiveBytes);
      const newBinaryContent = Buffer.from('new-win-v1.4.0');

      const updater = createAutoUpdater({
        currentVersion: '1.0.0',
        isStandalone: true,
        platform: 'win32',
        arch: 'x64',
        execPath,
        env: {},
        logger: { log() {}, warn() {} },
        fetchImpl: async (url) => {
          if (url.includes('/releases/latest')) {
            return makeReleaseResponse('1.4.0', assetName);
          }
          if (url.endsWith('SHA256SUMS.txt')) {
            return new Response(`${expectedDigest}  ${assetName}\n`, {
              status: 200,
            });
          }
          return new Response(archiveBytes, { status: 200 });
        },
        execFileImpl: (cmd, _args, opts, cb) => {
          assert.equal(cmd, 'powershell.exe');
          observedTempDir = path.dirname(opts.env.AB_ARCHIVE);
          assert.deepEqual(fs.readFileSync(opts.env.AB_ARCHIVE), archiveBytes);
          fs.writeFileSync(
            path.join(opts.env.AB_DEST, 'AirBridge-windows-x64.exe'),
            newBinaryContent,
          );
          cb(null);
        },
      });

      const status = await updater.checkAndUpdate();
      assert.equal(status.status, 'ready');
      assert.equal(status.downloadedVersion, '1.4.0');
      assert.deepEqual(fs.readFileSync(execPath), newBinaryContent);
      assert.equal(fs.readFileSync(oldPath, 'utf8'), 'current-win-v1');
      assert.ok(observedTempDir);
      assert.equal(fs.existsSync(observedTempDir), false);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('aborts streaming download immediately when bytes exceed MAX_DOWNLOAD_BYTES', async () => {
    const assetName = 'AirBridge-v1.5.0-linux-x64.tar.xz';
    const chunkSize = 1024 * 1024;
    const chunk = Buffer.alloc(chunkSize, 0x61);
    const maxChunksBeforeOverflow =
      Math.floor(MAX_DOWNLOAD_BYTES / chunkSize) + 1;
    let chunksPulled = 0;
    let streamCanceled = false;
    let extractCalled = false;

    const updater = createAutoUpdater({
      currentVersion: '1.0.0',
      isStandalone: true,
      platform: 'linux',
      arch: 'x64',
      env: {},
      logger: { log() {}, warn() {} },
      fetchImpl: async (url) => {
        if (url.includes('/releases/latest')) {
          return makeReleaseResponse('1.5.0', assetName);
        }
        if (url.endsWith('SHA256SUMS.txt')) {
          return new Response(`${'a'.repeat(64)}  ${assetName}\n`, {
            status: 200,
          });
        }
        const stream = new ReadableStream({
          pull(controller) {
            chunksPulled += 1;
            controller.enqueue(chunk);
          },
          cancel() {
            streamCanceled = true;
          },
        });
        return new Response(stream, { status: 200 });
      },
      execFileImpl: (_cmd, _args, _opts, cb) => {
        extractCalled = true;
        cb(null);
      },
    });

    const status = await updater.checkAndUpdate();
    assert.equal(status.status, 'error');
    assert.equal(status.downloadedVersion, null);
    assert.equal(streamCanceled, true);
    assert.equal(extractCalled, false);
    assert.ok(
      chunksPulled <= maxChunksBeforeOverflow + 1,
      `Expected stream to abort near ${maxChunksBeforeOverflow} chunks, pulled ${chunksPulled}`,
    );
  });

  it('rejects oversized archive immediately via content-length header', async () => {
    const assetName = 'AirBridge-v1.5.1-linux-x64.tar.xz';
    let bodyCanceled = false;
    let extractCalled = false;

    const updater = createAutoUpdater({
      currentVersion: '1.0.0',
      isStandalone: true,
      platform: 'linux',
      arch: 'x64',
      env: {},
      logger: { log() {}, warn() {} },
      fetchImpl: async (url) => {
        if (url.includes('/releases/latest')) {
          return makeReleaseResponse('1.5.1', assetName);
        }
        if (url.endsWith('SHA256SUMS.txt')) {
          return new Response(`${'b'.repeat(64)}  ${assetName}\n`, {
            status: 200,
          });
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({
            'content-length': String(MAX_DOWNLOAD_BYTES + 1),
          }),
          body: {
            async cancel() {
              bodyCanceled = true;
            },
            getReader() {
              throw new Error(
                'Should not read body when content-length exceeds limit',
              );
            },
          },
        };
      },
      execFileImpl: (_cmd, _args, _opts, cb) => {
        extractCalled = true;
        cb(null);
      },
    });

    const status = await updater.checkAndUpdate();
    assert.equal(status.status, 'error');
    assert.equal(bodyCanceled, true);
    assert.equal(extractCalled, false);
  });

  it('keeps event-loop delay low while streaming a large archive and staging a large binary', async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-test-perf-'));
    try {
      const execPath = path.join(workDir, 'AirBridge-linux-x64');
      fs.writeFileSync(execPath, 'old-binary');
      const assetName = 'AirBridge-v2.0.0-linux-x64.tar.xz';
      const chunkBytes = 256 * 1024;
      const chunkCount = 64; // 16 MiB archive
      const chunkBuf = Buffer.alloc(chunkBytes, 0x5a);
      const hash = crypto.createHash('sha256');
      for (let i = 0; i < chunkCount; i += 1) {
        hash.update(chunkBuf);
      }
      const expectedDigest = hash.digest('hex');

      const binaryFixture = path.join(workDir, 'extracted-fixture');
      await fs.promises.writeFile(
        binaryFixture,
        Buffer.alloc(24 * 1024 * 1024, 0x42),
      );

      const updater = createAutoUpdater({
        currentVersion: '1.0.0',
        isStandalone: true,
        platform: 'linux',
        arch: 'x64',
        execPath,
        env: {},
        logger: { log() {}, warn() {} },
        fetchImpl: async (url) => {
          if (url.includes('/releases/latest')) {
            return makeReleaseResponse('2.0.0', assetName);
          }
          if (url.endsWith('SHA256SUMS.txt')) {
            return new Response(`${expectedDigest}  ${assetName}\n`, {
              status: 200,
            });
          }
          let sent = 0;
          const stream = new ReadableStream({
            pull(controller) {
              if (sent < chunkCount) {
                sent += 1;
                controller.enqueue(chunkBuf);
              } else {
                controller.close();
              }
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-length': String(chunkBytes * chunkCount) },
          });
        },
        execFileImpl: (_cmd, args, _opts, cb) => {
          const extractDir = args[args.indexOf('-C') + 1];
          fs.promises
            .copyFile(
              binaryFixture,
              path.join(extractDir, 'AirBridge-linux-x64'),
            )
            .then(() => cb(null))
            .catch(cb);
        },
      });

      const elMonitor = monitorEventLoopDelay({ resolution: 5 });
      elMonitor.enable();
      try {
        const status = await updater.checkAndUpdate();
        assert.equal(status.status, 'ready');
        assert.equal(status.downloadedVersion, '2.0.0');
      } finally {
        elMonitor.disable();
      }

      const maxDelayMs = elMonitor.max / 1e6;
      assert.ok(
        maxDelayMs < 80,
        `Expected max event-loop delay < 80 ms during large update, got ${maxDelayMs.toFixed(1)} ms`,
      );
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('validates release notes URLs strictly against GitHub repository releases', () => {
    assert.equal(
      isAllowedReleaseNotesUrl(
        'https://github.com/ursishant/airbridge/releases/tag/v1.2.0',
      ),
      true,
    );
    assert.equal(
      isAllowedReleaseNotesUrl(
        'https://github.com/ursishant/airbridge/releases',
      ),
      true,
    );
    assert.equal(
      isAllowedReleaseNotesUrl(
        'https://github.com/other/repo/releases/tag/v1.2.0',
      ),
      false,
    );
    assert.equal(
      isAllowedReleaseNotesUrl('https://evil.example.com/releases/tag/v1.2.0'),
      false,
    );
    assert.equal(
      resolveReleaseNotesUrl('https://evil.example.com/phish', '1.2.0'),
      'https://github.com/ursishant/airbridge/releases/tag/v1.2.0',
    );
  });

  it('supports metadata-only checkForUpdates on non-standalone installs without downloading binaries', async () => {
    const requestedUrls = [];
    const updater = createAutoUpdater({
      currentVersion: '1.1.0',
      isStandalone: false,
      platform: 'linux',
      arch: 'arm64',
      env: {},
      fetchImpl: async (url) => {
        requestedUrls.push(url);
        return new Response(
          JSON.stringify({
            tag_name: 'v1.2.0',
            html_url:
              'https://github.com/ursishant/airbridge/releases/tag/v1.2.0',
            assets: [
              {
                name: 'AirBridge-v1.2.0-linux-x64.tar.xz',
                browser_download_url:
                  'https://github.com/ursishant/airbridge/releases/download/v1.2.0/AirBridge-v1.2.0-linux-x64.tar.xz',
              },
              {
                name: 'SHA256SUMS.txt',
                browser_download_url:
                  'https://github.com/ursishant/airbridge/releases/download/v1.2.0/SHA256SUMS.txt',
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    const initial = updater.getStatus();
    assert.equal(initial.isStandalone, false);
    assert.equal(
      initial.releaseUrl,
      'https://github.com/ursishant/airbridge/releases',
    );

    const status = await updater.checkForUpdates();
    assert.equal(requestedUrls.length, 1);
    assert.ok(requestedUrls[0].endsWith('/releases/latest'));
    assert.equal(status.status, 'available');
    assert.equal(status.latestVersion, '1.2.0');
    assert.equal(status.downloadedVersion, null);
    assert.equal(status.isStandalone, false);
    assert.equal(
      status.releaseUrl,
      'https://github.com/ursishant/airbridge/releases/tag/v1.2.0',
    );
    assert.ok(typeof status.checkedAt === 'string');
  });

  it('reports error and does not update checkedAt on non-OK GitHub responses', async () => {
    const updater = createAutoUpdater({
      currentVersion: '1.1.0',
      isStandalone: false,
      platform: 'linux',
      arch: 'x64',
      env: {},
      fetchImpl: async () =>
        new Response('rate limit exceeded', { status: 403 }),
    });

    const status = await updater.checkForUpdates();
    assert.equal(status.status, 'error');
    assert.equal(status.checkedAt, null);
    assert.equal(status.latestVersion, null);
  });

  it('reports error and does not update checkedAt when GitHub returns an invalid semver tag', async () => {
    const updater = createAutoUpdater({
      currentVersion: '1.1.0',
      isStandalone: false,
      platform: 'linux',
      arch: 'x64',
      env: {},
      fetchImpl: async () =>
        new Response(JSON.stringify({ tag_name: 'not-a-semver', assets: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });

    const status = await updater.checkForUpdates();
    assert.equal(status.status, 'error');
    assert.equal(status.checkedAt, null);
    assert.equal(status.latestVersion, null);
  });

  it('preserves ready status and prior checkedAt when a re-check fails with non-OK or invalid tag', async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-test-ready-'));
    try {
      const execPath = path.join(workDir, 'AirBridge-linux-x64');
      fs.writeFileSync(execPath, 'old-binary');
      const assetName = 'AirBridge-v1.2.0-linux-x64.tar.xz';
      const archiveBytes = Buffer.from('ready-archive-payload');
      const expectedDigest = sha256Hex(archiveBytes);
      let phase = 'stage';

      const updater = createAutoUpdater({
        currentVersion: '1.0.0',
        isStandalone: true,
        platform: 'linux',
        arch: 'x64',
        execPath,
        env: {},
        logger: { log() {}, warn() {} },
        fetchImpl: async (url) => {
          if (phase === 'http-error') {
            return new Response('service unavailable', { status: 503 });
          }
          if (phase === 'invalid-tag') {
            return new Response(
              JSON.stringify({ tag_name: 'invalid-tag', assets: [] }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              },
            );
          }
          if (url.includes('/releases/latest')) {
            return makeReleaseResponse('1.2.0', assetName);
          }
          if (url.endsWith('SHA256SUMS.txt')) {
            return new Response(`${expectedDigest}  ${assetName}\n`, {
              status: 200,
            });
          }
          return new Response(archiveBytes, { status: 200 });
        },
        execFileImpl: (_cmd, args, _opts, cb) => {
          const extractDir = args[args.indexOf('-C') + 1];
          fs.writeFileSync(
            path.join(extractDir, 'AirBridge-linux-x64'),
            Buffer.from('new-binary-v1.2.0'),
          );
          cb(null);
        },
      });

      const staged = await updater.checkAndUpdate();
      assert.equal(staged.status, 'ready');
      assert.ok(typeof staged.checkedAt === 'string');
      const stagedCheckedAt = staged.checkedAt;

      phase = 'http-error';
      const afterHttpError = await updater.checkForUpdates();
      assert.equal(afterHttpError.status, 'ready');
      assert.equal(afterHttpError.checkedAt, stagedCheckedAt);

      phase = 'invalid-tag';
      const afterInvalidTag = await updater.checkForUpdates();
      assert.equal(afterInvalidTag.status, 'ready');
      assert.equal(afterInvalidTag.checkedAt, stagedCheckedAt);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });
});
