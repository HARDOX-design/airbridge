const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  parseSemver,
  compareSemver,
  resolvePlatformAssetName,
  isAllowedDownloadUrl,
  parseSha256Sums,
  createAutoUpdater,
} = require('../lib/autoUpdater');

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
});
