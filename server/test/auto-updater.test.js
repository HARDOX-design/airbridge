const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const {
  INTERNAL_WORKER_FLAG,
  MAX_DOWNLOAD_BYTES,
  WORKER_CONFIG_ENV,
  WORKER_EVENT_PREFIX,
  isAutoUpdateWorkerArgv,
  parseSemver,
  compareSemver,
  resolvePlatformAssetName,
  isAllowedDownloadUrl,
  parseSha256Sums,
  swapWindowsBinary,
  createAutoUpdater,
} = require('../lib/autoUpdater');

const STANDALONE_ENTRY = path.resolve(
  __dirname,
  '..',
  '..',
  'scripts',
  'standalone-entry.cjs',
);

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
    const updater = createAutoUpdater({
      currentVersion: '1.0.0',
      isStandalone: true,
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      fetchImpl: async (url) => {
        if (url.includes('/releases/latest')) {
          return new Response(
            JSON.stringify({
              tag_name: 'v1.1.0',
              assets: [
                {
                  name: assetName,
                  browser_download_url: `https://github.com/ursishant/airbridge/releases/download/v1.1.0/${assetName}`,
                },
                {
                  name: 'SHA256SUMS.txt',
                  browser_download_url:
                    'https://github.com/ursishant/airbridge/releases/download/v1.1.0/SHA256SUMS.txt',
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('SHA256SUMS.txt')) {
          return new Response(`${'0'.repeat(64)}  ${assetName}\n`, {
            status: 200,
          });
        }
        return new Response(Buffer.from('corrupt-payload'), { status: 200 });
      },
    });
    const status = await updater.checkAndUpdate();
    assert.equal(status.status, 'error');
    assert.equal(status.downloadedVersion, null);
  });

  it('does not run extraction when SHA-256 checksum mismatches', async () => {
    const assetName = 'AirBridge-v1.1.0-linux-x64.tar.xz';
    let extractCalled = false;
    const updater = createAutoUpdater({
      currentVersion: '1.0.0',
      isStandalone: true,
      platform: 'linux',
      arch: 'x64',
      env: {},
      execFileImpl: (...args) => {
        extractCalled = true;
        const cb = args[args.length - 1];
        cb(null);
      },
      fetchImpl: async (url) => {
        if (url.includes('/releases/latest')) {
          return new Response(
            JSON.stringify({
              tag_name: 'v1.1.0',
              assets: [
                {
                  name: assetName,
                  browser_download_url: `https://github.com/ursishant/airbridge/releases/download/v1.1.0/${assetName}`,
                },
                {
                  name: 'SHA256SUMS.txt',
                  browser_download_url:
                    'https://github.com/ursishant/airbridge/releases/download/v1.1.0/SHA256SUMS.txt',
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('SHA256SUMS.txt')) {
          return new Response(`${'f'.repeat(64)}  ${assetName}\n`, {
            status: 200,
          });
        }
        return new Response(Buffer.from('bad-archive-data'), { status: 200 });
      },
    });
    const status = await updater.checkAndUpdate();
    assert.equal(status.status, 'error');
    assert.equal(extractCalled, false);
  });

  it('enforces MAX_DOWNLOAD_BYTES on Content-Length and streaming body', async () => {
    const assetName = 'AirBridge-v1.1.0-linux-x64.tar.xz';
    const makeReleaseFetch = (archiveResFactory) => async (url) => {
      if (url.includes('/releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v1.1.0',
            assets: [
              {
                name: assetName,
                browser_download_url: `https://github.com/ursishant/airbridge/releases/download/v1.1.0/${assetName}`,
              },
              {
                name: 'SHA256SUMS.txt',
                browser_download_url:
                  'https://github.com/ursishant/airbridge/releases/download/v1.1.0/SHA256SUMS.txt',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('SHA256SUMS.txt')) {
        return new Response(`${'a'.repeat(64)}  ${assetName}\n`, {
          status: 200,
        });
      }
      return archiveResFactory();
    };

    const headerOversizeUpdater = createAutoUpdater({
      currentVersion: '1.0.0',
      isStandalone: true,
      platform: 'linux',
      arch: 'x64',
      env: {},
      fetchImpl: makeReleaseFetch(
        () =>
          new Response(Buffer.from('tiny'), {
            status: 200,
            headers: { 'content-length': String(MAX_DOWNLOAD_BYTES + 1) },
          }),
      ),
    });
    const headerStatus = await headerOversizeUpdater.checkAndUpdate();
    assert.equal(headerStatus.status, 'error');
    assert.equal(headerStatus.downloadedVersion, null);

    // Stream without Content-Length that exceeds MAX_DOWNLOAD_BYTES
    const chunk = new Uint8Array(1024 * 1024);
    let emittedChunks = 0;
    const streamOversizeUpdater = createAutoUpdater({
      currentVersion: '1.0.0',
      isStandalone: true,
      platform: 'linux',
      arch: 'x64',
      env: {},
      fetchImpl: makeReleaseFetch(() => {
        const body = new ReadableStream({
          pull(controller) {
            emittedChunks += 1;
            if (emittedChunks > 105) {
              controller.close();
              return;
            }
            controller.enqueue(chunk);
          },
        });
        return new Response(body, { status: 200 });
      }),
    });
    const streamStatus = await streamOversizeUpdater.checkAndUpdate();
    assert.equal(streamStatus.status, 'error');
    assert.equal(streamStatus.downloadedVersion, null);
    assert.ok(
      emittedChunks <= 102,
      `Expected stream to cancel promptly after MAX_DOWNLOAD_BYTES, got ${emittedChunks} chunks`,
    );
  });

  it('prevents recursive worker spawning when internal worker flag is in argv', async () => {
    assert.equal(
      isAutoUpdateWorkerArgv(['node', 'airbridge', INTERNAL_WORKER_FLAG]),
      true,
    );
    assert.equal(isAutoUpdateWorkerArgv(['node', 'airbridge']), false);

    let spawned = false;
    const updater = createAutoUpdater({
      currentVersion: '1.0.0',
      isStandalone: true,
      platform: 'linux',
      arch: 'x64',
      env: {},
      argv: ['node', 'airbridge', INTERNAL_WORKER_FLAG],
      useHelperProcess: true,
      spawnImpl: () => {
        spawned = true;
        throw new Error('must not spawn recursively');
      },
    });
    const status = await updater.checkAndUpdate();
    assert.equal(status.enabled, false);
    assert.equal(status.status, 'disabled');
    assert.equal(spawned, false);
  });
});

describe('autoUpdater helper process isolation', () => {
  it('streams status transitions and replaces binary via real standalone-entry worker', async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-updater-ipc-'));
    try {
      const version = '1.2.3';
      const binName = 'AirBridge-linux-x64';
      const assetName = `AirBridge-v${version}-linux-x64.tar.xz`;
      const newBinContent = '#!/bin/sh\necho new-binary-1.2.3\n';
      const srcBinPath = path.join(workDir, binName);
      const archivePath = path.join(workDir, assetName);
      const targetExecPath = path.join(workDir, 'AirBridge-installed');

      fs.writeFileSync(srcBinPath, newBinContent);
      fs.chmodSync(srcBinPath, 0o755);
      fs.writeFileSync(targetExecPath, 'old-binary-1.0.0');
      fs.chmodSync(targetExecPath, 0o755);

      execFileSync('tar', ['-cJf', archivePath, '-C', workDir, binName]);
      const archiveDigest = crypto
        .createHash('sha256')
        .update(fs.readFileSync(archivePath))
        .digest('hex');

      const preloadPath = path.join(workDir, 'mock-fetch.cjs');
      fs.writeFileSync(
        preloadPath,
        `
const fs = require('node:fs');
const { Readable } = require('node:stream');
globalThis.fetch = async (url) => {
  if (url.includes('/releases/latest')) {
    return new Response(JSON.stringify({
      tag_name: 'v${version}',
      assets: [
        {
          name: '${assetName}',
          browser_download_url: 'https://github.com/ursishant/airbridge/releases/download/v${version}/${assetName}',
        },
        {
          name: 'SHA256SUMS.txt',
          browser_download_url: 'https://github.com/ursishant/airbridge/releases/download/v${version}/SHA256SUMS.txt',
        },
      ],
    }), { status: 200 });
  }
  if (url.endsWith('SHA256SUMS.txt')) {
    return new Response('${archiveDigest}  ${assetName}\\n', { status: 200 });
  }
  await new Promise((r) => setTimeout(r, 40));
  return new Response(Readable.toWeb(fs.createReadStream(${JSON.stringify(archivePath)})), {
    status: 200,
  });
};
`,
      );

      const logs = [];
      const updater = createAutoUpdater({
        currentVersion: '1.0.0',
        isStandalone: true,
        platform: 'linux',
        arch: 'x64',
        execPath: targetExecPath,
        env: { PATH: process.env.PATH },
        useHelperProcess: true,
        workerExecPath: process.execPath,
        workerArgs: [
          '--require',
          preloadPath,
          STANDALONE_ENTRY,
          INTERNAL_WORKER_FLAG,
        ],
        logger: {
          log: (...args) => logs.push(args.join(' ')),
          warn: (...args) => logs.push(args.join(' ')),
        },
      });

      const observed = new Set();
      const poll = setInterval(() => {
        observed.add(updater.getStatus().status);
      }, 10);

      const finalStatus = await updater.checkAndUpdate();
      clearInterval(poll);
      observed.add(finalStatus.status);

      assert.equal(finalStatus.status, 'ready');
      assert.equal(finalStatus.latestVersion, version);
      assert.equal(finalStatus.downloadedVersion, version);
      assert.equal(finalStatus.assetName, assetName);
      assert.ok(observed.has('ready'));
      assert.equal(fs.readFileSync(targetExecPath, 'utf8'), newBinContent);
      assert.ok(
        logs.some((line) => line.includes(`Installed v${version}`)),
        'Expected parent logger to receive install message from helper',
      );
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('recovers cleanly when helper process crashes or fails to spawn', async () => {
    const crashingUpdater = createAutoUpdater({
      currentVersion: '1.0.0',
      isStandalone: true,
      platform: 'linux',
      arch: 'x64',
      env: {},
      useHelperProcess: true,
      workerExecPath: process.execPath,
      workerArgs: ['-e', 'process.exit(2)'],
      logger: { log: () => {}, warn: () => {} },
    });
    const crashStatus = await crashingUpdater.checkAndUpdate();
    assert.equal(crashStatus.status, 'error');
    assert.equal(crashStatus.downloadedVersion, null);

    const missingBinUpdater = createAutoUpdater({
      currentVersion: '1.0.0',
      isStandalone: true,
      platform: 'linux',
      arch: 'x64',
      env: {},
      useHelperProcess: true,
      workerExecPath: '/nonexistent/airbridge-helper-binary',
      workerArgs: [INTERNAL_WORKER_FLAG],
      logger: { log: () => {}, warn: () => {} },
    });
    const spawnErrStatus = await missingBinUpdater.checkAndUpdate();
    assert.equal(spawnErrStatus.status, 'error');
  });

  it('enforces bounded worker timeout and supports stop() cancellation', async () => {
    const start = Date.now();
    const timeoutUpdater = createAutoUpdater({
      currentVersion: '1.0.0',
      isStandalone: true,
      platform: 'linux',
      arch: 'x64',
      env: {},
      useHelperProcess: true,
      workerExecPath: process.execPath,
      workerArgs: ['-e', 'setTimeout(() => {}, 10000)'],
      workerTimeoutMs: 120,
      logger: { log: () => {}, warn: () => {} },
    });
    const timeoutStatus = await timeoutUpdater.checkAndUpdate();
    const elapsed = Date.now() - start;
    assert.equal(timeoutStatus.status, 'error');
    assert.ok(
      elapsed < 3000,
      `Expected timeout enforcement well under 3s, got ${elapsed}ms`,
    );

    const stoppableUpdater = createAutoUpdater({
      currentVersion: '1.0.0',
      isStandalone: true,
      platform: 'linux',
      arch: 'x64',
      env: {},
      useHelperProcess: true,
      workerExecPath: process.execPath,
      workerArgs: ['-e', 'setTimeout(() => {}, 10000)'],
      workerTimeoutMs: 10000,
      logger: { log: () => {}, warn: () => {} },
    });
    const promise = stoppableUpdater.checkAndUpdate();
    setTimeout(() => stoppableUpdater.stop(), 60);
    const stopStatus = await promise;
    assert.equal(stopStatus.status, 'error');
  });

  it('handles Windows deferred binary swap after helper exits and passes disabled recursion env', async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-win-swap-'));
    try {
      const fakeExe = path.join(workDir, 'AirBridge-windows-x64.exe');
      const stagedExe = `${fakeExe}.new`;
      fs.writeFileSync(fakeExe, 'old-win-exe');
      fs.writeFileSync(stagedExe, 'new-win-exe');

      let capturedEnv = null;
      const updater = createAutoUpdater({
        currentVersion: '1.0.0',
        isStandalone: true,
        platform: 'win32',
        arch: 'x64',
        execPath: fakeExe,
        env: {},
        useHelperProcess: true,
        logger: { log: () => {}, warn: () => {} },
        spawnImpl: (_cmd, _args, opts) => {
          capturedEnv = opts.env;
          const child = new EventEmitter();
          child.stdout = new PassThrough();
          child.stderr = new PassThrough();
          child.killed = false;
          child.exitCode = null;
          child.kill = () => {
            child.killed = true;
          };
          setImmediate(() => {
            child.stdout.write(
              `${WORKER_EVENT_PREFIX}${JSON.stringify({
                type: 'status',
                patch: { status: 'downloading', latestVersion: '1.2.0' },
              })}\n`,
            );
            child.stdout.write(
              `${WORKER_EVENT_PREFIX}${JSON.stringify({
                type: 'staged',
                stagedPath: stagedExe,
                version: '1.2.0',
              })}\n`,
            );
            child.stdout.end();
            child.exitCode = 0;
            child.emit('close', 0, null);
          });
          return child;
        },
      });

      const status = await updater.checkAndUpdate();
      assert.equal(capturedEnv.AIRBRIDGE_DISABLE_AUTO_UPDATE, '1');
      assert.ok(capturedEnv[WORKER_CONFIG_ENV]);
      assert.equal(status.status, 'ready');
      assert.equal(status.downloadedVersion, '1.2.0');
      assert.equal(fs.readFileSync(fakeExe, 'utf8'), 'new-win-exe');
      assert.equal(fs.readFileSync(`${fakeExe}.old`, 'utf8'), 'old-win-exe');
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('swapWindowsBinary retries transient lock errors, falls back if .old is locked, and rolls back on failure', async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-win-lock-'));
    try {
      // 1. Locked .old fallback + transient EBUSY retry
      const exePath = path.join(workDir, 'AirBridge.exe');
      const stagedPath = `${exePath}.new`;
      const lockedOldPath = `${exePath}.old`;
      fs.writeFileSync(exePath, 'v1');
      fs.writeFileSync(stagedPath, 'v2');
      fs.writeFileSync(lockedOldPath, 'locked-v0');

      let renameAttempts = 0;
      const customFs = {
        ...fs.promises,
        unlink: async (target) => {
          if (target === lockedOldPath) {
            const err = new Error('locked');
            err.code = 'EBUSY';
            throw err;
          }
          return fs.promises.unlink(target);
        },
        rename: async (src, dest) => {
          renameAttempts += 1;
          if (renameAttempts === 1) {
            const err = new Error('transient busy');
            err.code = 'EBUSY';
            throw err;
          }
          return fs.promises.rename(src, dest);
        },
      };

      await swapWindowsBinary(exePath, stagedPath, {
        fsPromises: customFs,
        retryDelays: [1, 1],
      });
      assert.equal(fs.readFileSync(exePath, 'utf8'), 'v2');
      assert.equal(fs.readFileSync(lockedOldPath, 'utf8'), 'locked-v0');
      assert.ok(
        fs
          .readdirSync(workDir)
          .some((name) => name.startsWith('AirBridge.exe.old.')),
        'Expected fallback unique backup file when .old was locked',
      );

      // 2. Rollback if second rename (staged -> exePath) fails
      const exe2 = path.join(workDir, 'AirBridge2.exe');
      const staged2 = `${exe2}.new`;
      fs.writeFileSync(exe2, 'v1-intact');
      fs.writeFileSync(staged2, 'v2-bad');

      const failingSecondRenameFs = {
        ...fs.promises,
        rename: async (src, dest) => {
          if (src === staged2 && dest === exe2) {
            const err = new Error('permanent failure');
            err.code = 'EIO';
            throw err;
          }
          return fs.promises.rename(src, dest);
        },
      };

      await assert.rejects(
        () =>
          swapWindowsBinary(exe2, staged2, {
            fsPromises: failingSecondRenameFs,
            retryDelays: [1],
          }),
        /permanent failure/,
      );
      assert.equal(
        fs.readFileSync(exe2, 'utf8'),
        'v1-intact',
        'Expected original binary to be rolled back when second rename fails',
      );
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });
});
