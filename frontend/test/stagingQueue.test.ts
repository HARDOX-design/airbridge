import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeStagedItems,
  summarizeStagedItems,
  groupStagedItems,
  formatRecipientSummary,
  normalizeStagedPath,
  LARGE_BATCH_GROUP_THRESHOLD,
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
});
