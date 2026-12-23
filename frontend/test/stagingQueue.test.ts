import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStagedTextItem,
  mergeStagedItems,
  summarizeStagedItems,
  groupStagedItems,
  formatRecipientSummary,
  normalizeStagedPath,
  evaluateStagingCapacity,
  evaluateStagingEncryptionState,
  LARGE_BATCH_GROUP_THRESHOLD,
  NEAR_CAPACITY_THRESHOLD,
} from '../src/utils/stagingQueue.ts';

function makeFile(name: string, sizeBytes: number, type = 'application/octet-stream'): File {
  return new File([new Uint8Array(sizeBytes)], name, { type });
}

describe('stagingQueue utilities', () => {
  it('normalizes Windows and leading/trailing slashes without regex backtracking', () => {
    assert.equal(normalizeStagedPath('///design\\assets/hero.png///', 'hero.png'), 'design/assets/hero.png');
    assert.equal(normalizeStagedPath('', 'notes.md'), 'notes.md');
  });

  it('merges multiple batches and deduplicates exact relativePath and size collisions', () => {
    const first = mergeStagedItems([], [
      { file: makeFile('Q4-Launch-Deck.pdf', 1024, 'application/pdf'), relativePath: 'Q4-Launch-Deck.pdf' },
      { file: makeFile('hero.png', 2048, 'image/png'), relativePath: 'design-assets/hero.png' },
    ]);

    assert.equal(first.addedCount, 2);
    assert.equal(first.duplicateCount, 0);
    assert.equal(first.items.length, 2);
    assert.equal(first.items[0].kind, 'pdf');
    assert.equal(first.items[0].folderPath, '');
    assert.equal(first.items[1].kind, 'image');
    assert.equal(first.items[1].folderPath, 'design-assets');
    assert.equal(first.items[1].name, 'hero.png');

    // Second batch includes an exact duplicate, a same-name file with different size, and a new file
    const second = mergeStagedItems(first.items, [
      { file: makeFile('hero.png', 2048, 'image/png'), relativePath: 'design-assets/hero.png' },
      { file: makeFile('hero.png', 4096, 'image/png'), relativePath: 'design-assets/hero.png' },
      { file: makeFile('meeting-notes.md', 512, 'text/markdown'), relativePath: 'meeting-notes.md' },
    ]);

    assert.equal(second.addedCount, 2);
    assert.equal(second.duplicateCount, 1);
    assert.equal(second.items.length, 4);

    const summary = summarizeStagedItems(second.items);
    assert.equal(summary.fileCount, 4);
    assert.equal(summary.totalBytes, 1024 + 2048 + 4096 + 512);
  });

  it('groups large batches (>200 files) cleanly by top-level folder and flat files', () => {
    const incoming = [];
    for (let i = 0; i < LARGE_BATCH_GROUP_THRESHOLD + 5; i += 1) {
      const folder = i % 2 === 0 ? 'photos-2026' : 'docs/sub';
      incoming.push({
        file: makeFile(`item-${i}.txt`, 100, 'text/plain'),
        relativePath: `${folder}/item-${i}.txt`,
      });
    }
    incoming.push({
      file: makeFile('loose.pdf', 500, 'application/pdf'),
      relativePath: 'loose.pdf',
    });

    const { items } = mergeStagedItems([], incoming);
    const groups = groupStagedItems(items);

    assert.equal(groups.length, 3);
    assert.equal(groups[0].label, 'photos-2026');
    assert.equal(groups[0].isFolder, true);
    assert.equal(groups[1].label, 'docs');
    assert.equal(groups[1].isFolder, true);
    assert.equal(groups[2].label, 'Individual files');
    assert.equal(groups[2].isFolder, false);
    assert.equal(groups[2].items.length, 1);
    assert.equal(groups[2].totalBytes, 500);
  });

  it('formats recipient summary for everyone, single peer, two peers, and many peers', () => {
    const peers = [
      { id: 'd1', name: 'Pixel 9' },
      { id: 'd2', name: 'MacBook Pro' },
      { id: 'd3', name: 'iPad Air' },
      { id: 'd4', name: 'ThinkPad' },
    ];

    assert.equal(formatRecipientSummary([], peers), 'Everyone in room');
    assert.equal(formatRecipientSummary(['offline-id'], peers), 'Everyone in room');
    assert.equal(formatRecipientSummary(['d1'], peers), 'Pixel 9');
    assert.equal(formatRecipientSummary(['d1', 'd2'], peers), 'Pixel 9, MacBook Pro');
    assert.equal(formatRecipientSummary(['d1', 'd2', 'd3', 'd4'], peers), 'Pixel 9, MacBook Pro +2 more');
  });

  it('evaluates staging capacity across normal, near-capacity (>=85%), over-capacity, and unknown states', () => {
    const GB = 1024 * 1024 * 1024;
    const available = 10 * GB;

    // 1. Normal state (< 85%)
    const normal = evaluateStagingCapacity(4 * GB, available);
    assert.equal(normal.status, 'normal');
    assert.equal(normal.isOverCapacity, false);
    assert.equal(normal.isNearCapacity, false);
    assert.equal(Math.round(normal.percentUsed), 40);
    assert.equal(normal.shortfallBytes, 0);
    assert.equal(normal.remainingBytes, 6 * GB);
    assert.equal(normal.availableUploadBytes, available);

    // 2. Near-capacity state (exactly 85% and above up to 100%)
    const atThreshold = evaluateStagingCapacity(available * NEAR_CAPACITY_THRESHOLD, available);
    assert.equal(atThreshold.status, 'near');
    assert.equal(atThreshold.isOverCapacity, false);
    assert.equal(atThreshold.isNearCapacity, true);
    assert.equal(Math.round(atThreshold.percentUsed), 85);
    assert.equal(atThreshold.shortfallBytes, 0);
    assert.equal(atThreshold.remainingBytes, available - available * NEAR_CAPACITY_THRESHOLD);

    const exactFull = evaluateStagingCapacity(available, available);
    assert.equal(exactFull.status, 'near');
    assert.equal(exactFull.isOverCapacity, false);
    assert.equal(exactFull.isNearCapacity, true);
    assert.equal(exactFull.percentUsed, 100);
    assert.equal(exactFull.remainingBytes, 0);

    // 3. Over-capacity state (blocks send and computes shortfall)
    const over = evaluateStagingCapacity(14.8 * GB, 10.2 * GB);
    assert.equal(over.status, 'over');
    assert.equal(over.isOverCapacity, true);
    assert.equal(over.isNearCapacity, false);
    assert.equal(over.percentUsed, 100);
    assert.equal(over.remainingBytes, 0);
    assert.ok(Math.abs(over.shortfallBytes - 4.6 * GB) < 1024);

    // 4. Zero available upload space with non-empty staged batch
    const zeroAvail = evaluateStagingCapacity(1024, 0);
    assert.equal(zeroAvail.status, 'over');
    assert.equal(zeroAvail.isOverCapacity, true);
    assert.equal(zeroAvail.percentUsed, 100);
    assert.equal(zeroAvail.shortfallBytes, 1024);

    // 5. Unknown-capacity fallback (omitted, null, NaN, negative)
    for (const unknownAvail of [undefined, null, Number.NaN, -1]) {
      const unknown = evaluateStagingCapacity(5 * GB, unknownAvail);
      assert.equal(unknown.status, 'unknown');
      assert.equal(unknown.isOverCapacity, false);
      assert.equal(unknown.isNearCapacity, false);
      assert.equal(unknown.percentUsed, 0);
      assert.equal(unknown.shortfallBytes, 0);
      assert.equal(unknown.availableUploadBytes, null);
    }
  });

  it('blocks staged Send and surfaces HTTPS switch URL when encryption is enabled on HTTP without Web Crypto', () => {
    const switchUrl = 'https://192.168.1.42:5443/?room=main';

    // 1. HTTP LAN with encryption enabled and HTTPS port available
    const httpBlockedWithLink = evaluateStagingEncryptionState({
      encryptEnabled: true,
      webCryptoReady: false,
      httpsSwitchUrl: switchUrl,
      fileCount: 2,
    });
    assert.equal(httpBlockedWithLink.encryptionActive, false);
    assert.equal(httpBlockedWithLink.encryptionBlockedOnHttp, true);
    assert.equal(httpBlockedWithLink.canSend, false);
    assert.equal(httpBlockedWithLink.httpsSwitchUrl, switchUrl);

    // 2. HTTP LAN with encryption enabled and HTTPS disabled on host (null switch URL)
    const httpBlockedNoLink = evaluateStagingEncryptionState({
      encryptEnabled: true,
      webCryptoReady: false,
      httpsSwitchUrl: null,
      fileCount: 2,
    });
    assert.equal(httpBlockedNoLink.encryptionActive, false);
    assert.equal(httpBlockedNoLink.encryptionBlockedOnHttp, true);
    assert.equal(httpBlockedNoLink.canSend, false);
    assert.equal(httpBlockedNoLink.httpsSwitchUrl, null);

    // 3. HTTP LAN with encryption disabled remains sendable
    const httpUnencrypted = evaluateStagingEncryptionState({
      encryptEnabled: false,
      webCryptoReady: false,
      httpsSwitchUrl: switchUrl,
      fileCount: 2,
    });
    assert.equal(httpUnencrypted.encryptionActive, false);
    assert.equal(httpUnencrypted.encryptionBlockedOnHttp, false);
    assert.equal(httpUnencrypted.canSend, true);

    // 4. HTTPS / localhost with encryption enabled activates encryption and allows Send
    const httpsEncrypted = evaluateStagingEncryptionState({
      encryptEnabled: true,
      webCryptoReady: true,
      httpsSwitchUrl: switchUrl,
      fileCount: 2,
    });
    assert.equal(httpsEncrypted.encryptionActive, true);
    assert.equal(httpsEncrypted.encryptionBlockedOnHttp, false);
    assert.equal(httpsEncrypted.canSend, true);

    // 5. Existing send blockers still disable Send even when encryption is ready
    assert.equal(
      evaluateStagingEncryptionState({
        encryptEnabled: true,
        webCryptoReady: true,
        fileCount: 0,
      }).canSend,
      false,
    );
    assert.equal(
      evaluateStagingEncryptionState({
        encryptEnabled: true,
        webCryptoReady: true,
        fileCount: 2,
        uploadsDisabled: true,
      }).canSend,
      false,
    );
    assert.equal(
      evaluateStagingEncryptionState({
        encryptEnabled: true,
        webCryptoReady: true,
        fileCount: 2,
        isSending: true,
      }).canSend,
      false,
    );
    assert.equal(
      evaluateStagingEncryptionState({
        encryptEnabled: true,
        webCryptoReady: true,
        fileCount: 2,
        isOverCapacity: true,
      }).canSend,
      false,
    );
  });

  it('builds and updates UTF-8 staged text snippet items', async () => {
    const fixedDate = new Date(2026, 11, 23, 10, 42, 5);
    const created = buildStagedTextItem('line 1\nline 2 🚀', { now: fixedDate });
    assert.ok(created.name.startsWith('snippet-20261223-104205'));
    assert.ok(created.name.endsWith('.txt'));
    assert.equal(created.relativePath, created.name);
    assert.equal(created.kind, 'code');
    assert.equal(created.textSnippet, 'line 1\nline 2 🚀');
    assert.equal(created.size, new TextEncoder().encode('line 1\nline 2 🚀').length);
    assert.equal(await created.file.text(), 'line 1\nline 2 🚀');

    const updated = buildStagedTextItem('edited command', {
      existingId: created.id,
      existingName: created.name,
      now: fixedDate,
    });
    assert.equal(updated.id, created.id);
    assert.equal(updated.name, created.name);
    assert.equal(updated.textSnippet, 'edited command');
    assert.equal(await updated.file.text(), 'edited command');
  });
});
