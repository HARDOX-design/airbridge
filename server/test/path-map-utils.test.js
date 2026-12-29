const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  deleteHierarchicalKeys,
  renameHierarchicalKeys,
} = require('../lib/pathMapUtils');

function normalizeSimplePath(rawPath) {
  if (typeof rawPath !== 'string') return null;
  const normalized = rawPath
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .trim();
  return normalized.length > 0 ? normalized : null;
}

describe('pathMapUtils', () => {
  describe('deleteHierarchicalKeys', () => {
    it('deletes exact keys and nested descendants while ignoring sibling prefixes', () => {
      const store = new Map([
        ['docs/a.txt', { id: 1 }],
        ['folder/b.txt', { id: 2 }],
        ['folder/deep/sub/c.txt', { id: 3 }],
        ['folder_sibling/d.txt', { id: 4 }],
        ['keep/e.txt', { id: 5 }],
      ]);

      const deleted = [];
      const removed = deleteHierarchicalKeys(
        store,
        new Set(['/docs/a.txt', 'folder/', 'missing.txt']),
        {
          normalizeKey: normalizeSimplePath,
          onDelete: (key, value) => deleted.push([key, value]),
        },
      );

      assert.equal(removed, true);
      assert.deepEqual(Array.from(store.keys()), [
        'folder_sibling/d.txt',
        'keep/e.txt',
      ]);
      assert.deepEqual(deleted, [
        ['docs/a.txt', { id: 1 }],
        ['folder/b.txt', { id: 2 }],
        ['folder/deep/sub/c.txt', { id: 3 }],
      ]);
    });

    it('returns false and does not invoke onDelete when nothing matches', () => {
      const store = new Map([['folder_sibling/a.txt', 1]]);
      let callbackCount = 0;

      const removed = deleteHierarchicalKeys(store, ['folder', 'other.txt'], {
        normalizeKey: normalizeSimplePath,
        onDelete: () => {
          callbackCount += 1;
        },
      });

      assert.equal(removed, false);
      assert.equal(callbackCount, 0);
      assert.equal(store.size, 1);
    });

    it('handles falsy stored values on exact and nested deletion', () => {
      const store = new Map([
        ['zero', 0],
        ['dir/empty', ''],
        ['dir/nullish', null],
      ]);
      const deleted = [];

      const removed = deleteHierarchicalKeys(store, ['zero', 'dir'], {
        normalizeKey: normalizeSimplePath,
        onDelete: (key, value) => deleted.push([key, value]),
      });

      assert.equal(removed, true);
      assert.equal(store.size, 0);
      assert.deepEqual(deleted, [
        ['zero', 0],
        ['dir/empty', ''],
        ['dir/nullish', null],
      ]);
    });

    it('returns false cleanly on invalid inputs', () => {
      const store = new Map([['a/b.txt', 1]]);
      const empty = new Map();

      assert.equal(
        deleteHierarchicalKeys(null, ['a'], {
          normalizeKey: normalizeSimplePath,
        }),
        false,
      );
      assert.equal(
        deleteHierarchicalKeys({}, ['a'], {
          normalizeKey: normalizeSimplePath,
        }),
        false,
      );
      assert.equal(
        deleteHierarchicalKeys(empty, ['a'], {
          normalizeKey: normalizeSimplePath,
        }),
        false,
      );
      assert.equal(
        deleteHierarchicalKeys(store, null, {
          normalizeKey: normalizeSimplePath,
        }),
        false,
      );
      assert.equal(
        deleteHierarchicalKeys(store, 'a', {
          normalizeKey: normalizeSimplePath,
        }),
        false,
      );
      assert.equal(
        deleteHierarchicalKeys(store, [], {
          normalizeKey: normalizeSimplePath,
        }),
        false,
      );
      assert.equal(
        deleteHierarchicalKeys(store, ['', null, undefined], {
          normalizeKey: normalizeSimplePath,
        }),
        false,
      );
      assert.equal(deleteHierarchicalKeys(store, ['a']), false);
      assert.equal(store.size, 1);
    });
  });

  describe('renameHierarchicalKeys', () => {
    it('migrates direct keys and nested descendants while ignoring sibling prefixes', () => {
      const store = new Map([
        ['folder', { type: 'dir' }],
        ['folder/a.txt', { id: 1 }],
        ['folder/nested/b.txt', { id: 2 }],
        ['folder_sibling/c.txt', { id: 3 }],
      ]);

      const migrated = renameHierarchicalKeys(store, 'folder/', '/renamed', {
        normalizeKey: normalizeSimplePath,
      });

      assert.equal(migrated, true);
      assert.equal(store.has('folder'), false);
      assert.equal(store.has('folder/a.txt'), false);
      assert.equal(store.has('folder/nested/b.txt'), false);
      assert.deepEqual(store.get('renamed'), { type: 'dir' });
      assert.deepEqual(store.get('renamed/a.txt'), { id: 1 });
      assert.deepEqual(store.get('renamed/nested/b.txt'), { id: 2 });
      assert.deepEqual(store.get('folder_sibling/c.txt'), { id: 3 });
    });

    it('supports custom writeEntry merge callbacks and LRU insertion refresh', () => {
      const store = new Map([
        ['dest/a.txt', { tags: ['existing'], count: 2 }],
        ['other.txt', { tags: ['keep'], count: 1 }],
        ['src/a.txt', { tags: ['incoming'], count: 3 }],
        ['src/b.txt', { tags: ['only-src'], count: 1 }],
      ]);

      const migrated = renameHierarchicalKeys(store, 'src', 'dest', {
        normalizeKey: normalizeSimplePath,
        writeEntry: (targetKey, value, existingTarget) => {
          store.delete(targetKey);
          store.set(
            targetKey,
            existingTarget
              ? {
                  tags: [...existingTarget.tags, ...value.tags],
                  count: existingTarget.count + value.count,
                }
              : value,
          );
        },
      });

      assert.equal(migrated, true);
      assert.deepEqual(store.get('dest/a.txt'), {
        tags: ['existing', 'incoming'],
        count: 5,
      });
      assert.deepEqual(store.get('dest/b.txt'), {
        tags: ['only-src'],
        count: 1,
      });
      // LRU order refreshed: other.txt is now oldest, migrated entries moved to end
      assert.deepEqual(Array.from(store.keys()), [
        'other.txt',
        'dest/a.txt',
        'dest/b.txt',
      ]);
    });

    it('safely migrates a directory into a nested child path without infinite recursion', () => {
      const store = new Map([
        ['a/x.txt', 1],
        ['a/sub/y.txt', 2],
      ]);

      const migrated = renameHierarchicalKeys(store, 'a', 'a/nested', {
        normalizeKey: normalizeSimplePath,
      });

      assert.equal(migrated, true);
      assert.deepEqual(Array.from(store.entries()), [
        ['a/nested/x.txt', 1],
        ['a/nested/sub/y.txt', 2],
      ]);
    });

    it('returns false on invalid, identical, or non-matching inputs', () => {
      const store = new Map([['folder_sibling/a.txt', 1]]);
      const empty = new Map();

      assert.equal(
        renameHierarchicalKeys(null, 'a', 'b', {
          normalizeKey: normalizeSimplePath,
        }),
        false,
      );
      assert.equal(
        renameHierarchicalKeys(empty, 'a', 'b', {
          normalizeKey: normalizeSimplePath,
        }),
        false,
      );
      assert.equal(renameHierarchicalKeys(store, 'a', 'b'), false);
      assert.equal(
        renameHierarchicalKeys(store, '', 'b', {
          normalizeKey: normalizeSimplePath,
        }),
        false,
      );
      assert.equal(
        renameHierarchicalKeys(store, 'a', '', {
          normalizeKey: normalizeSimplePath,
        }),
        false,
      );
      assert.equal(
        renameHierarchicalKeys(store, 'folder/', '/folder', {
          normalizeKey: normalizeSimplePath,
        }),
        false,
      );
      assert.equal(
        renameHierarchicalKeys(store, 'folder', 'renamed', {
          normalizeKey: normalizeSimplePath,
        }),
        false,
      );
      assert.equal(store.get('folder_sibling/a.txt'), 1);
    });
  });
});
