const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  FileDigestCache,
  PERSISTENT_DIGEST_CACHE_MAX,
} = require('../lib/digestCache');

const TEST_ROOT = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-digest-cache-test-'),
);

after(() => {
  try {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  } catch {}
});

function hashOf(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

describe('FileDigestCache', () => {
  it('defaults to a bounded capacity larger than FILE_SHA256_CACHE_MAX (256)', () => {
    assert.ok(
      PERSISTENT_DIGEST_CACHE_MAX > 256,
      `Expected capacity > 256, got ${PERSISTENT_DIGEST_CACHE_MAX}`,
    );
  });

  it('persists entries across reloads and validates size and mtimeMs on read', async () => {
    const dataDir = path.join(TEST_ROOT, 'persist-basic');
    const cache1 = new FileDigestCache({ dataDir, saveDebounceMs: 10 });
    const stat = { size: 1024, mtimeMs: 1700000000000 };
    const digest = hashOf('hello-world');

    assert.equal(cache1.set('docs/report.pdf', stat, digest), true);
    assert.equal(cache1.get('docs/report.pdf', stat), digest);
    await cache1.flush();

    // Reload from disk in a fresh instance
    const cache2 = new FileDigestCache({ dataDir, saveDebounceMs: 10 });
    assert.equal(cache2.size, 1);
    assert.equal(cache2.get('docs/report.pdf', stat), digest);

    // Editing size invalidates persisted entry
    assert.equal(
      cache2.get('docs/report.pdf', { size: 2048, mtimeMs: stat.mtimeMs }),
      null,
    );
    assert.equal(cache2.size, 0);
    await cache2.flush();

    const cache3 = new FileDigestCache({ dataDir, saveDebounceMs: 10 });
    assert.equal(cache3.size, 0);

    // Editing mtimeMs invalidates persisted entry
    cache3.set('docs/report.pdf', stat, digest);
    await cache3.flush();
    assert.equal(
      cache3.get('docs/report.pdf', {
        size: stat.size,
        mtimeMs: stat.mtimeMs + 1000,
      }),
      null,
    );
    assert.equal(cache3.size, 0);
  });

  it('enforces maxEntries cap with LRU eviction', async () => {
    const dataDir = path.join(TEST_ROOT, 'lru-cap');
    const cache = new FileDigestCache({
      dataDir,
      maxEntries: 3,
      saveDebounceMs: 10,
    });
    const stat = { size: 10, mtimeMs: 1000 };

    cache.set('a.bin', stat, hashOf('a'));
    cache.set('b.bin', stat, hashOf('b'));
    cache.set('c.bin', stat, hashOf('c'));

    // Touch a.bin so b.bin becomes the oldest
    assert.equal(cache.get('a.bin', stat), hashOf('a'));

    cache.set('d.bin', stat, hashOf('d'));
    assert.equal(cache.size, 3);
    assert.equal(cache.get('b.bin', stat), null);
    assert.equal(cache.get('a.bin', stat), hashOf('a'));
    assert.equal(cache.get('c.bin', stat), hashOf('c'));
    assert.equal(cache.get('d.bin', stat), hashOf('d'));
    await cache.flush();

    const reloaded = new FileDigestCache({ dataDir, maxEntries: 3 });
    assert.equal(reloaded.size, 3);
    assert.equal(reloaded.get('b.bin', stat), null);
    assert.equal(reloaded.get('d.bin', stat), hashOf('d'));
  });

  it('prunes deleted files/directories and migrates renamed paths', async () => {
    const dataDir = path.join(TEST_ROOT, 'delete-rename');
    const cache = new FileDigestCache({ dataDir, saveDebounceMs: 10 });
    const stat = { size: 42, mtimeMs: 2000 };

    cache.set('folder/a.txt', stat, hashOf('a'));
    cache.set('folder/nested/b.txt', stat, hashOf('b'));
    cache.set('other.txt', stat, hashOf('other'));

    assert.equal(cache.rename('folder', 'renamed'), true);
    assert.equal(cache.get('folder/a.txt', stat), null);
    assert.equal(cache.get('renamed/a.txt', stat), hashOf('a'));
    assert.equal(cache.get('renamed/nested/b.txt', stat), hashOf('b'));

    assert.equal(cache.delete('renamed'), true);
    assert.equal(cache.get('renamed/a.txt', stat), null);
    assert.equal(cache.get('renamed/nested/b.txt', stat), null);
    assert.equal(cache.get('other.txt', stat), hashOf('other'));
    await cache.flush();
  });

  it('prunes missing or modified files on disk via pruneMissingFiles and recovers from corrupt JSON', async () => {
    const dataDir = path.join(TEST_ROOT, 'prune-missing');
    const uploadsDir = path.join(TEST_ROOT, 'uploads-prune');
    fs.mkdirSync(uploadsDir, { recursive: true });
    const keptPath = path.join(uploadsDir, 'kept.txt');
    const gonePath = path.join(uploadsDir, 'gone.txt');
    fs.writeFileSync(keptPath, 'kept-data');
    fs.writeFileSync(gonePath, 'gone-data');
    const keptStat = fs.statSync(keptPath);
    const goneStat = fs.statSync(gonePath);

    const cache = new FileDigestCache({ dataDir, saveDebounceMs: 10 });
    cache.set('kept.txt', keptStat, hashOf('kept-data'));
    cache.set('gone.txt', goneStat, hashOf('gone-data'));

    fs.unlinkSync(gonePath);
    const pruned = await cache.pruneMissingFiles(uploadsDir);
    assert.equal(pruned, 1);
    assert.equal(cache.size, 1);
    assert.equal(cache.get('kept.txt', keptStat), hashOf('kept-data'));
    await cache.flush();

    // Corrupt JSON file is ignored gracefully
    fs.writeFileSync(cache.cacheFilePath, '{not-valid-json', 'utf8');
    const recovered = new FileDigestCache({ dataDir });
    assert.equal(recovered.size, 0);
  });
});
