import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  GRID_THUMBNAIL_WIDTH,
  GRID_THUMBNAIL_HEIGHT,
  MAX_RAW_THUMBNAIL_FALLBACK_BYTES,
  canRequestGridThumbnail,
  canFallbackToRawThumbnail,
  buildGridThumbnailPath,
  getGridImageKey,
} from '../src/utils/thumbnailGuard.ts';

describe('Grid View thumbnail guard & URL builder', () => {
  it('allows thumbnail requests for raster images and excludes directories, non-images, and .svg', () => {
    assert.equal(canRequestGridThumbnail('photo.jpg', false), true);
    assert.equal(canRequestGridThumbnail('PHOTO.JPEG', false), true);
    assert.equal(canRequestGridThumbnail('screen.png', false), true);
    assert.equal(canRequestGridThumbnail('anim.gif', false), true);
    assert.equal(canRequestGridThumbnail('hero.webp', false), true);
    assert.equal(canRequestGridThumbnail('iphone.heic', false), true);

    assert.equal(canRequestGridThumbnail('icon.svg', false), false);
    assert.equal(canRequestGridThumbnail('vector.SVG', false), false);
    assert.equal(canRequestGridThumbnail('photos.jpg', true), false);
    assert.equal(canRequestGridThumbnail('report.pdf', false), false);
  });

  it('enforces the 256 KB size guard for raw fallback and always excludes .svg', () => {
    assert.equal(MAX_RAW_THUMBNAIL_FALLBACK_BYTES, 256 * 1024);

    // At or below 256 KB -> allowed for raster images
    assert.equal(canFallbackToRawThumbnail('small.png', 1024, false), true);
    assert.equal(canFallbackToRawThumbnail('exact.jpg', 256 * 1024, false), true);

    // Above 256 KB -> blocked (must show icon emblem instead of downloading full file)
    assert.equal(canFallbackToRawThumbnail('large.png', 256 * 1024 + 1, false), false);
    assert.equal(canFallbackToRawThumbnail('camera-12mp.jpg', 8 * 1024 * 1024, false), false);

    // Zero / missing size or directories -> blocked
    assert.equal(canFallbackToRawThumbnail('empty.png', 0, false), false);
    assert.equal(canFallbackToRawThumbnail('unknown.png', undefined, false), false);
    assert.equal(canFallbackToRawThumbnail('dir.png', 100, true), false);

    // .svg -> always excluded even when small (UNSAFE_INLINE_EXTS)
    assert.equal(canFallbackToRawThumbnail('tiny.svg', 512, false), false);
  });

  it('builds encoded /api/thumbnails/<name>?w=300&v=<modifiedAt> paths and stable keys', () => {
    assert.equal(GRID_THUMBNAIL_WIDTH, 300);
    assert.equal(GRID_THUMBNAIL_HEIGHT, 224);
    assert.equal(
      buildGridThumbnailPath('my photo #1.jpg', 1700000000000, 500000),
      '/api/thumbnails/my%20photo%20%231.jpg?w=300&v=1700000000000'
    );
    assert.equal(
      buildGridThumbnailPath('fallback-ver.png', undefined, 12345),
      '/api/thumbnails/fallback-ver.png?w=300&v=12345'
    );
    assert.equal(getGridImageKey('a.jpg', 1700000000000, 500), 'a.jpg:1700000000000');
  });
});
