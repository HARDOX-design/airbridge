import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildHttpsSwitchUrl } from '../src/utils/e2ee.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, '../src');
const COMPONENTS_DIR = path.join(SRC_DIR, 'components');

function listTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listTsFiles(fullPath));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

describe('HTTPS origin stability and plain-HTTP upgrade controls', () => {
  it('removes buildHttpFastModeUrl and all HTTPS-to-HTTP navigation links from UI components', () => {
    const allSrcFiles = listTsFiles(SRC_DIR);
    for (const filePath of allSrcFiles) {
      const source = fs.readFileSync(filePath, 'utf8');
      const rel = path.relative(SRC_DIR, filePath);
      assert.ok(
        !source.includes('buildHttpFastModeUrl'),
        `${rel} must not reference buildHttpFastModeUrl`
      );
    }

    const componentFiles = listTsFiles(COMPONENTS_DIR);
    for (const filePath of componentFiles) {
      const source = fs.readFileSync(filePath, 'utf8');
      const rel = path.relative(SRC_DIR, filePath);
      assert.ok(
        !/\bSwitch to HTTP\b/.test(source),
        `${rel} must not render a Switch to HTTP link`
      );
      assert.ok(
        !source.includes('Fast mode (HTTP)'),
        `${rel} must not render a Fast mode (HTTP) link`
      );
      assert.ok(
        !/href=\{`http:\/\//.test(source),
        `${rel} must not render an anchor navigating directly to a plain http:// URL`
      );
    }
  });

  it('does not render any protocol switch button in DirectDropManager', () => {
    const directDropSource = fs.readFileSync(
      path.join(COMPONENTS_DIR, 'DirectDropManager.tsx'),
      'utf8'
    );
    assert.ok(!directDropSource.includes('httpFastUrl'));
    assert.ok(!directDropSource.includes('Switch to HTTP'));
  });

  it('wires FileTransfer Switch to HTTPS action to buildHttpsSwitchUrl, transferGuard, and ConfirmModal', () => {
    const fileTransferSource = fs.readFileSync(
      path.join(COMPONENTS_DIR, 'FileTransfer.tsx'),
      'utf8'
    );
    assert.ok(fileTransferSource.includes('buildHttpsSwitchUrl'));
    assert.ok(fileTransferSource.includes('getActiveTransferCount'));
    assert.ok(fileTransferSource.includes('subscribeActiveTransferCount'));
    assert.ok(fileTransferSource.includes('data-testid="vault-switch-to-https-btn"'));
    assert.ok(fileTransferSource.includes('http-upgrade-https-banner'));
    assert.ok(fileTransferSource.includes('ios-transfer-awake-banner'));
    assert.ok(fileTransferSource.includes('disabled={hasActiveTransfers}'));
    assert.ok(fileTransferSource.includes('showHttpsSwitchConfirm'));
  });

  it('builds valid HTTPS switch URLs for IPv4, hostname, and IPv6 origins', () => {
    assert.equal(
      buildHttpsSwitchUrl(5443, {
        hostname: '192.168.1.42',
        pathname: '/',
        search: '?tab=files',
        hash: '#vault',
      }),
      'https://192.168.1.42:5443/?tab=files#vault'
    );
    assert.equal(
      buildHttpsSwitchUrl(5443, {
        hostname: 'fe80::1',
        pathname: '/',
        search: '',
        hash: '',
      }),
      'https://[fe80::1]:5443/'
    );
    assert.equal(buildHttpsSwitchUrl(null), null);
    assert.equal(buildHttpsSwitchUrl(0), null);
  });
});
