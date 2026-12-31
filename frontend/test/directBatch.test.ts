import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyAcceptedFileIds,
  buildBatchRowsFromComposerItems,
  buildIncomingBatchRows,
  detectCommonRootFolder,
  findNextQueuedRow,
  getDisplayFolderSubpath,
  isFolderOrMultiFileBatch,
  markRowsForRetry,
  mergeComposerItems,
  sanitizeRelativeDisplayPath,
  summarizeBatchProgress,
  summarizeBatchSelection,
  toBatchManifest,
  toggleAllRowSelections,
  toggleRowSelection,
} from '../src/utils/directBatch.ts';
import {
  DIRECT_THUMBNAIL_BATCH_BUDGET_BYTES,
  DIRECT_THUMBNAIL_MAX_DATA_URL_BYTES,
} from '../src/utils/directThumbnail.ts';

function makeFile(name: string, size: number, type = 'application/octet-stream'): File {
  const bytes = new Uint8Array(size);
  return new File([bytes], name, { type });
}

describe('directBatch helpers', () => {
  it('sanitizes relative display paths and detects common root folders', () => {
    assert.equal(sanitizeRelativeDisplayPath('../design-kit\\sub\\hero.png'), 'design-kit/sub/hero.png');
    assert.equal(sanitizeRelativeDisplayPath('C:\\Users\\alice\\docs\\report.pdf'), 'Users/alice/docs/report.pdf');
    assert.equal(sanitizeRelativeDisplayPath('a/../../b.txt'), 'a/b.txt');
    assert.equal(sanitizeRelativeDisplayPath('dir/\u0000bad\u001f/file.txt'), 'dir/bad/file.txt');
    assert.equal(sanitizeRelativeDisplayPath('/../../', 'fallback.bin'), 'fallback.bin');

    assert.equal(
      detectCommonRootFolder(['design-kit/hero.png', 'design-kit/docs/slides.pdf']),
      'design-kit'
    );
    assert.equal(detectCommonRootFolder(['design-kit/hero.png', 'other/slides.pdf']), null);
    assert.equal(detectCommonRootFolder(['hero.png', 'slides.pdf']), null);

    assert.equal(getDisplayFolderSubpath('design-kit/assets/hero.png', 'design-kit'), 'assets');
    assert.equal(getDisplayFolderSubpath('design-kit/hero.png', 'design-kit'), '');

    assert.equal(isFolderOrMultiFileBatch([{ relativePath: 'photo.jpg' }]), false);
    assert.equal(isFolderOrMultiFileBatch([{ relativePath: 'docs/notes.md' }]), true);
    assert.equal(
      isFolderOrMultiFileBatch([{ relativePath: 'a.txt' }, { relativePath: 'b.txt' }]),
      true
    );
  });

  it('tracks selective pre-accept checkboxes and live totals', () => {
    const { rows, folderName, totalSize } = buildIncomingBatchRows([
      { fileId: 'f1', name: 'hero.png', relativePath: 'design-kit/hero.png', size: 4200, mime: 'image/png' },
      { fileId: 'f2', name: 'slides.pdf', relativePath: 'design-kit/slides.pdf', size: 12800, mime: 'application/pdf' },
      { fileId: 'f3', name: 'clip.mp4', relativePath: 'design-kit/clip.mp4', size: 10900, mime: 'video/mp4' },
    ]);

    assert.equal(folderName, 'design-kit');
    assert.equal(totalSize, 27900);

    const afterUncheck = toggleRowSelection(rows, 'f3');
    const summary = summarizeBatchSelection(afterUncheck);
    assert.equal(summary.selectedCount, 2);
    assert.equal(summary.totalCount, 3);
    assert.equal(summary.selectedBytes, 17000);
    assert.equal(summary.allSelected, false);
    assert.equal(afterUncheck[2].status, 'skipped');

    const reselected = toggleAllRowSelections(afterUncheck);
    assert.equal(summarizeBatchSelection(reselected).allSelected, true);

    const deselected = toggleAllRowSelections(reselected);
    assert.equal(summarizeBatchSelection(deselected).selectedCount, 0);
  });

  it('applies acceptedFileIds and supports single-file and batch-level retry without resetting done rows', () => {
    const built = buildBatchRowsFromComposerItems([
      { file: makeFile('a.txt', 100, 'text/plain'), relativePath: 'kit/a.txt' },
      { file: makeFile('b.txt', 200, 'text/plain'), relativePath: 'kit/b.txt' },
      { file: makeFile('c.txt', 300, 'text/plain'), relativePath: 'kit/c.txt' },
      { file: makeFile('d.txt', 400, 'text/plain'), relativePath: 'kit/d.txt' },
    ]);

    const accepted = applyAcceptedFileIds(built.rows, ['f_1', 'f_2', 'f_4']);
    assert.equal(accepted[2].status, 'skipped');
    assert.equal(accepted[0].status, 'queued');

    // Simulate f_1 done, f_2 failed, f_4 failed.
    const partial = accepted.map((r) => {
      if (r.fileId === 'f_1') return { ...r, status: 'done' as const, transferred: r.size };
      if (r.fileId === 'f_2') return { ...r, status: 'failed' as const, error: 'Network blip' };
      if (r.fileId === 'f_4') return { ...r, status: 'failed' as const, error: 'Timeout' };
      return r;
    });

    const prog = summarizeBatchProgress(partial);
    assert.equal(prog.doneCount, 1);
    assert.equal(prog.failedCount, 2);
    assert.equal(prog.skippedCount, 1);
    assert.equal(prog.transferredBytes, 100);
    assert.equal(prog.expectedBytes, 700);

    // Retry single file f_2 only
    const retrySingle = markRowsForRetry(partial, 'f_2');
    assert.equal(retrySingle[0].status, 'done');
    assert.equal(retrySingle[1].status, 'queued');
    assert.equal(retrySingle[1].error, undefined);
    assert.equal(retrySingle[3].status, 'failed');
    assert.equal(findNextQueuedRow(retrySingle)?.fileId, 'f_2');

    // Retry all failed files
    const retryAll = markRowsForRetry(partial);
    assert.equal(retryAll[0].status, 'done');
    assert.equal(retryAll[1].status, 'queued');
    assert.equal(retryAll[2].status, 'skipped');
    assert.equal(retryAll[3].status, 'queued');
  });

  it('deduplicates composer items by relative path and size', () => {
    const f1 = makeFile('hero.png', 100, 'image/png');
    const f2 = makeFile('notes.md', 50, 'text/markdown');
    const merged = mergeComposerItems(
      [{ file: f1, relativePath: 'kit/hero.png' }],
      [
        { file: makeFile('hero.png', 100, 'image/png'), relativePath: 'kit/hero.png' },
        { file: f2, relativePath: 'kit/notes.md' },
      ]
    );
    assert.equal(merged.length, 2);
    assert.equal(merged[1].relativePath, 'kit/notes.md');
  });

  it('round-trips valid thumbnails through manifests and strips SVG, external, or over-budget values', () => {
    const validThumb =
      'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';
    const svgThumb = 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+';
    const externalThumb = 'https://evil.example/preview.jpg';
    const oversizedThumb = `data:image/jpeg;base64,${'A'.repeat(DIRECT_THUMBNAIL_MAX_DATA_URL_BYTES + 16)}`;

    const built = buildBatchRowsFromComposerItems([
      { file: makeFile('IMG_0001.jpg', 1200, 'image/jpeg'), relativePath: 'trip/IMG_0001.jpg' },
      { file: makeFile('logo.svg', 400, 'image/svg+xml'), relativePath: 'trip/logo.svg' },
      { file: makeFile('remote.jpg', 800, 'image/jpeg'), relativePath: 'trip/remote.jpg' },
      { file: makeFile('huge.jpg', 9000, 'image/jpeg'), relativePath: 'trip/huge.jpg' },
    ]);

    const rowsWithThumbs = built.rows.map((row, idx) => {
      if (idx === 0) return { ...row, thumbnailDataUrl: validThumb };
      if (idx === 1) return { ...row, thumbnailDataUrl: svgThumb };
      if (idx === 2) return { ...row, thumbnailDataUrl: externalThumb };
      return { ...row, thumbnailDataUrl: oversizedThumb };
    });

    const manifest = toBatchManifest(rowsWithThumbs);
    assert.equal(manifest[0].thumbnailDataUrl, validThumb);
    assert.equal(manifest[1].thumbnailDataUrl, undefined);
    assert.equal(manifest[2].thumbnailDataUrl, undefined);
    assert.equal(manifest[3].thumbnailDataUrl, undefined);

    const incoming = buildIncomingBatchRows([
      ...manifest,
      {
        fileId: 'f_5',
        name: 'injected.svg',
        relativePath: 'trip/injected.svg',
        size: 100,
        mime: 'image/svg+xml',
        thumbnailDataUrl: svgThumb,
      },
    ]);
    assert.equal(incoming.rows[0].thumbnailDataUrl, validThumb);
    assert.equal(incoming.rows[4].thumbnailDataUrl, undefined);

    // Enforce 256 KiB total batch budget across many rows
    const mediumThumb = `data:image/webp;base64,${'B'.repeat(10 * 1024)}`;
    const largeManifest = Array.from({ length: 30 }, (_, i) => ({
      fileId: `p_${i + 1}`,
      name: `IMG_${i + 1}.jpg`,
      relativePath: `album/IMG_${i + 1}.jpg`,
      size: 100_000,
      mime: 'image/jpeg',
      thumbnailDataUrl: mediumThumb,
    }));
    const budgetedIncoming = buildIncomingBatchRows(largeManifest);
    const totalThumbBytes = budgetedIncoming.rows.reduce(
      (sum, row) => sum + (row.thumbnailDataUrl ? row.thumbnailDataUrl.length : 0),
      0
    );
    assert.ok(totalThumbBytes > 0 && totalThumbBytes <= DIRECT_THUMBNAIL_BATCH_BUDGET_BYTES);
    assert.equal(budgetedIncoming.rows[budgetedIncoming.rows.length - 1].thumbnailDataUrl, undefined);
  });
});
