import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DIRECT_THUMBNAIL_BATCH_BUDGET_BYTES,
  DIRECT_THUMBNAIL_MAX_DATA_URL_BYTES,
  DIRECT_THUMBNAIL_MAX_DIM,
  applyThumbnailBatchBudget,
  computeThumbnailDimensions,
  isThumbnailCandidateFile,
  sanitizeThumbnailDataUrl,
} from '../src/utils/directThumbnail.ts';

function makeDataUrl(mime: string, base64Len: number): string {
  const prefix = `data:${mime};base64,`;
  const payload = 'A'.repeat(Math.max(4, base64Len - (base64Len % 4)));
  return `${prefix}${payload}`;
}

describe('directThumbnail helpers', () => {
  it('accepts valid base64 webp, jpeg, and png data URLs within the 12 KiB cap', () => {
    const webp = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';
    const jpeg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA==';
    const png =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

    assert.equal(sanitizeThumbnailDataUrl(webp), webp);
    assert.equal(sanitizeThumbnailDataUrl(jpeg), jpeg);
    assert.equal(sanitizeThumbnailDataUrl(png), png);
    assert.equal(sanitizeThumbnailDataUrl(`  ${webp}  `), webp);

    const exactCap = makeDataUrl(
      'image/webp',
      DIRECT_THUMBNAIL_MAX_DATA_URL_BYTES - 'data:image/webp;base64,'.length
    );
    assert.ok(exactCap.length <= DIRECT_THUMBNAIL_MAX_DATA_URL_BYTES);
    assert.equal(sanitizeThumbnailDataUrl(exactCap), exactCap);
  });

  it('rejects SVG, external URLs, malformed data URLs, and oversized payloads', () => {
    assert.equal(
      sanitizeThumbnailDataUrl('data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+'),
      undefined
    );
    assert.equal(
      sanitizeThumbnailDataUrl('data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>'),
      undefined
    );
    assert.equal(sanitizeThumbnailDataUrl('https://evil.example/photo.webp'), undefined);
    assert.equal(sanitizeThumbnailDataUrl('http://127.0.0.1/photo.png'), undefined);
    assert.equal(sanitizeThumbnailDataUrl('javascript:alert(1)'), undefined);
    assert.equal(sanitizeThumbnailDataUrl('blob:http://localhost/abc'), undefined);
    assert.equal(sanitizeThumbnailDataUrl('data:image/png,not-base64'), undefined);
    assert.equal(sanitizeThumbnailDataUrl('data:image/webp;base64,'), undefined);
    assert.equal(sanitizeThumbnailDataUrl('data:image/webp;base64,not valid!'), undefined);
    assert.equal(sanitizeThumbnailDataUrl(null), undefined);
    assert.equal(sanitizeThumbnailDataUrl(123), undefined);

    const oversized = makeDataUrl('image/jpeg', DIRECT_THUMBNAIL_MAX_DATA_URL_BYTES + 64);
    assert.ok(oversized.length > DIRECT_THUMBNAIL_MAX_DATA_URL_BYTES);
    assert.equal(sanitizeThumbnailDataUrl(oversized), undefined);
  });

  it('filters candidate files to non-empty raster images and skips SVG and non-images', () => {
    assert.equal(
      isThumbnailCandidateFile({ name: 'IMG_4821.JPG', type: 'image/jpeg', size: 2048 }),
      true
    );
    assert.equal(
      isThumbnailCandidateFile({ name: 'screenshot.png', type: 'image/png', size: 512 }),
      true
    );
    assert.equal(
      isThumbnailCandidateFile({ name: 'camera-photo.webp', type: '', size: 1024 }),
      true
    );
    assert.equal(
      isThumbnailCandidateFile({ name: 'vector.svg', type: 'image/svg+xml', size: 1024 }),
      false
    );
    assert.equal(
      isThumbnailCandidateFile({ name: 'vector.svg', type: '', size: 1024 }),
      false
    );
    assert.equal(
      isThumbnailCandidateFile({ name: 'slides.pdf', type: 'application/pdf', size: 4096 }),
      false
    );
    assert.equal(
      isThumbnailCandidateFile({ name: 'empty.jpg', type: 'image/jpeg', size: 0 }),
      false
    );
  });

  it('computes bounded aspect-ratio-preserving dimensions without upscaling', () => {
    assert.deepEqual(computeThumbnailDimensions(4000, 3000), { width: 128, height: 96 });
    assert.deepEqual(computeThumbnailDimensions(1000, 2000), { width: 64, height: 128 });
    assert.deepEqual(computeThumbnailDimensions(64, 48), { width: 64, height: 48 });
    assert.deepEqual(
      computeThumbnailDimensions(256, 256, DIRECT_THUMBNAIL_MAX_DIM),
      { width: 128, height: 128 }
    );
    assert.equal(computeThumbnailDimensions(0, 100), null);
    assert.equal(computeThumbnailDimensions(-10, 100), null);
    assert.equal(computeThumbnailDimensions(Number.NaN, 100), null);
  });

  it('enforces the 256 KiB batch budget and stops attaching extra thumbnails once full', () => {
    const chunk = makeDataUrl('image/webp', 10 * 1024);
    assert.ok(chunk.length <= DIRECT_THUMBNAIL_MAX_DATA_URL_BYTES);

    // 30 x ~10 KiB = ~300 KiB > 256 KiB budget
    const input = Array.from({ length: 30 }, () => chunk);
    const budgeted = applyThumbnailBatchBudget(input);

    const kept = budgeted.filter((item): item is string => typeof item === 'string');
    const totalBytes = kept.reduce((sum, item) => sum + item.length, 0);

    assert.ok(kept.length > 0 && kept.length < input.length);
    assert.ok(totalBytes <= DIRECT_THUMBNAIL_BATCH_BUDGET_BYTES);
    // Once budget is exhausted, all subsequent entries must be undefined.
    const firstDroppedIndex = budgeted.indexOf(undefined);
    assert.ok(firstDroppedIndex > 0);
    assert.ok(budgeted.slice(firstDroppedIndex).every((item) => item === undefined));
  });
});
