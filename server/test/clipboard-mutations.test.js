const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_CLIPBOARD_DELETE_BATCH,
  deleteClipboardItem,
  deleteClipboardItemsBatch,
  clearClipboardHistory,
} = require('../lib/clipboardMutations');

function createHarness(initialItems = []) {
  let clipboardHistory = initialItems.map((item) => ({ ...item }));
  const deleteCalls = [];
  const deleteBatchCalls = [];
  const clearCalls = [];
  const pruneCalls = [];
  let clearAllCalls = 0;
  const broadcasts = [];

  const stateStore = {
    getState() {
      return { clipboardHistory };
    },
    async recordClipboardDelete(id) {
      deleteCalls.push(id);
      clipboardHistory = clipboardHistory.filter((item) => item.id !== id);
    },
    async recordClipboardDeleteBatch(ids) {
      deleteBatchCalls.push([...ids]);
      const idSet = new Set(ids);
      clipboardHistory = clipboardHistory.filter((item) => !idSet.has(item.id));
    },
    async recordClipboardClear(options = null) {
      clearCalls.push(options);
      const includePinned = Boolean(
        options && typeof options === 'object' && options.includePinned,
      );
      clipboardHistory = includePinned
        ? []
        : clipboardHistory.filter((item) => Boolean(item.pinned));
    },
  };

  const clipboardImageStore = {
    async pruneToItems(items) {
      pruneCalls.push(items.map((item) => item.id));
    },
    async clearAll() {
      clearAllCalls += 1;
    },
  };

  const broadcast = (payload) => {
    broadcasts.push(payload);
  };

  return {
    stateStore,
    clipboardImageStore,
    broadcast,
    deleteCalls,
    deleteBatchCalls,
    clearCalls,
    pruneCalls,
    getClearAllCalls: () => clearAllCalls,
    broadcasts,
  };
}

describe('clipboardMutations.deleteClipboardItem', () => {
  it('returns 400 for missing, blank, or non-string IDs without mutating state', async () => {
    const harness = createHarness([
      { id: 'clip_1', kind: 'text', text: 'hello', fromId: 'peer_1' },
    ]);

    for (const badId of ['', '   ', null, undefined, 123]) {
      const result = await deleteClipboardItem({
        stateStore: harness.stateStore,
        clipboardImageStore: harness.clipboardImageStore,
        broadcast: harness.broadcast,
        id: badId,
        isHost: true,
        requesterId: 'host',
      });
      assert.deepEqual(result, {
        ok: false,
        status: 400,
        error: 'Clipboard item ID is required',
      });
    }

    assert.equal(harness.deleteCalls.length, 0);
    assert.equal(harness.pruneCalls.length, 0);
    assert.equal(harness.broadcasts.length, 0);
  });

  it('returns 404 when the target clipboard item does not exist', async () => {
    const harness = createHarness([
      { id: 'clip_1', kind: 'text', text: 'hello', fromId: 'peer_1' },
    ]);

    const result = await deleteClipboardItem({
      stateStore: harness.stateStore,
      clipboardImageStore: harness.clipboardImageStore,
      broadcast: harness.broadcast,
      id: 'clip_missing',
      isHost: true,
      requesterId: 'host',
    });

    assert.deepEqual(result, {
      ok: false,
      status: 404,
      error: 'Clipboard item not found',
    });
    assert.equal(harness.deleteCalls.length, 0);
    assert.equal(harness.broadcasts.length, 0);
  });

  it('returns 403 when requester is neither host nor original sender', async () => {
    const harness = createHarness([
      { id: 'clip_1', kind: 'text', text: 'secret', fromId: 'peer_1' },
    ]);

    const result = await deleteClipboardItem({
      stateStore: harness.stateStore,
      clipboardImageStore: harness.clipboardImageStore,
      broadcast: harness.broadcast,
      id: 'clip_1',
      isHost: false,
      requesterId: 'peer_2',
    });

    assert.deepEqual(result, {
      ok: false,
      status: 403,
      error: 'Only the host or original sender can delete this clipboard item',
    });
    assert.equal(harness.deleteCalls.length, 0);
    assert.equal(harness.broadcasts.length, 0);
  });

  it('allows the original sender to delete a text item without pruning images', async () => {
    const harness = createHarness([
      { id: 'clip_text', kind: 'text', text: 'note', fromId: 'peer_1' },
    ]);

    const result = await deleteClipboardItem({
      stateStore: harness.stateStore,
      clipboardImageStore: harness.clipboardImageStore,
      broadcast: harness.broadcast,
      id: '  clip_text  ',
      isHost: false,
      requesterId: 'peer_1',
    });

    assert.deepEqual(result, { ok: true, id: 'clip_text' });
    assert.deepEqual(harness.deleteCalls, ['clip_text']);
    assert.deepEqual(harness.pruneCalls, []);
    assert.deepEqual(harness.broadcasts, [
      { type: 'clipboard_delete', id: 'clip_text' },
    ]);
  });

  it('allows the host to delete an image item and prunes orphaned images', async () => {
    const harness = createHarness([
      { id: 'clip_img_1', kind: 'image', fromId: 'peer_1' },
      { id: 'clip_img_2', kind: 'image', fromId: 'peer_2' },
    ]);

    const result = await deleteClipboardItem({
      stateStore: harness.stateStore,
      clipboardImageStore: harness.clipboardImageStore,
      broadcast: harness.broadcast,
      id: 'clip_img_1',
      isHost: true,
      requesterId: 'host',
    });

    assert.deepEqual(result, { ok: true, id: 'clip_img_1' });
    assert.deepEqual(harness.deleteCalls, ['clip_img_1']);
    assert.deepEqual(harness.pruneCalls, [['clip_img_2']]);
    assert.deepEqual(harness.broadcasts, [
      { type: 'clipboard_delete', id: 'clip_img_1' },
    ]);
  });

  it('skips image pruning when clipboardImageStore is omitted', async () => {
    const harness = createHarness([
      { id: 'clip_img_1', kind: 'image', fromId: 'peer_1' },
    ]);

    const result = await deleteClipboardItem({
      stateStore: harness.stateStore,
      clipboardImageStore: null,
      broadcast: harness.broadcast,
      id: 'clip_img_1',
      isHost: true,
      requesterId: 'host',
    });

    assert.deepEqual(result, { ok: true, id: 'clip_img_1' });
    assert.deepEqual(harness.deleteCalls, ['clip_img_1']);
    assert.deepEqual(harness.broadcasts, [
      { type: 'clipboard_delete', id: 'clip_img_1' },
    ]);
  });
});

describe('clipboardMutations.clearClipboardHistory', () => {
  it('returns 403 when requester is not the host', async () => {
    const harness = createHarness([
      { id: 'clip_1', kind: 'text', pinned: false },
    ]);

    const result = await clearClipboardHistory({
      stateStore: harness.stateStore,
      clipboardImageStore: harness.clipboardImageStore,
      broadcast: harness.broadcast,
      isHost: false,
      includePinned: true,
    });

    assert.deepEqual(result, {
      ok: false,
      status: 403,
      error: 'Only the host machine can clear clipboard history',
    });
    assert.equal(harness.clearCalls.length, 0);
    assert.equal(harness.pruneCalls.length, 0);
    assert.equal(harness.getClearAllCalls(), 0);
    assert.equal(harness.broadcasts.length, 0);
  });

  it('preserves pinned items and prunes images when includePinned is false', async () => {
    const harness = createHarness([
      { id: 'clip_pinned', kind: 'image', pinned: true },
      { id: 'clip_unpinned', kind: 'image', pinned: false },
    ]);

    const result = await clearClipboardHistory({
      stateStore: harness.stateStore,
      clipboardImageStore: harness.clipboardImageStore,
      broadcast: harness.broadcast,
      isHost: true,
      includePinned: false,
    });

    assert.deepEqual(result, { ok: true, preservedPinned: true });
    assert.deepEqual(harness.clearCalls, [{ includePinned: false }]);
    assert.equal(harness.getClearAllCalls(), 0);
    assert.deepEqual(harness.pruneCalls, [['clip_pinned']]);
    assert.deepEqual(harness.broadcasts, [
      { type: 'clipboard_cleared', preservedPinned: true },
    ]);
  });

  it('clears all items and calls clearAll when includePinned is true', async () => {
    const harness = createHarness([
      { id: 'clip_pinned', kind: 'image', pinned: true },
      { id: 'clip_unpinned', kind: 'text', pinned: false },
    ]);

    const result = await clearClipboardHistory({
      stateStore: harness.stateStore,
      clipboardImageStore: harness.clipboardImageStore,
      broadcast: harness.broadcast,
      isHost: true,
      includePinned: true,
    });

    assert.deepEqual(result, { ok: true, preservedPinned: false });
    assert.deepEqual(harness.clearCalls, [{ includePinned: true }]);
    assert.equal(harness.getClearAllCalls(), 1);
    assert.deepEqual(harness.pruneCalls, []);
    assert.deepEqual(harness.broadcasts, [
      { type: 'clipboard_cleared', preservedPinned: false },
    ]);
  });

  it('defaults includePinned to false and handles missing clipboardImageStore', async () => {
    const harness = createHarness([
      { id: 'clip_pinned', kind: 'text', pinned: true },
      { id: 'clip_unpinned', kind: 'text', pinned: false },
    ]);

    const result = await clearClipboardHistory({
      stateStore: harness.stateStore,
      clipboardImageStore: null,
      broadcast: harness.broadcast,
      isHost: true,
    });

    assert.deepEqual(result, { ok: true, preservedPinned: true });
    assert.deepEqual(harness.clearCalls, [{ includePinned: false }]);
    assert.deepEqual(harness.broadcasts, [
      { type: 'clipboard_cleared', preservedPinned: true },
    ]);
  });
});

describe('clipboardMutations.deleteClipboardItemsBatch', () => {
  it('validates ids array, element types, and max batch cap without mutating state', async () => {
    const harness = createHarness([
      { id: 'clip_1', kind: 'text', text: 'hello', fromId: 'peer_1' },
    ]);

    for (const badIds of [null, undefined, 'clip_1', {}, []]) {
      const res = await deleteClipboardItemsBatch({
        stateStore: harness.stateStore,
        clipboardImageStore: harness.clipboardImageStore,
        broadcast: harness.broadcast,
        ids: badIds,
        isHost: true,
        requesterId: 'host',
      });
      assert.equal(res.ok, false);
      assert.equal(res.status, 400);
    }

    const blankRes = await deleteClipboardItemsBatch({
      stateStore: harness.stateStore,
      clipboardImageStore: harness.clipboardImageStore,
      broadcast: harness.broadcast,
      ids: ['clip_1', '   '],
      isHost: true,
      requesterId: 'host',
    });
    assert.equal(blankRes.ok, false);
    assert.equal(blankRes.status, 400);

    const oversized = Array.from(
      { length: MAX_CLIPBOARD_DELETE_BATCH + 1 },
      (_, i) => `clip_${i}`,
    );
    const overRes = await deleteClipboardItemsBatch({
      stateStore: harness.stateStore,
      clipboardImageStore: harness.clipboardImageStore,
      broadcast: harness.broadcast,
      ids: oversized,
      isHost: true,
      requesterId: 'host',
    });
    assert.equal(overRes.ok, false);
    assert.equal(overRes.status, 400);

    assert.equal(harness.deleteBatchCalls.length, 0);
    assert.equal(harness.pruneCalls.length, 0);
    assert.equal(harness.broadcasts.length, 0);
  });

  it('fails closed with 403 if any target item is unauthorized', async () => {
    const harness = createHarness([
      { id: 'clip_own', kind: 'text', text: 'mine', fromId: 'peer_1' },
      { id: 'clip_other', kind: 'text', text: 'theirs', fromId: 'peer_2' },
    ]);

    const res = await deleteClipboardItemsBatch({
      stateStore: harness.stateStore,
      clipboardImageStore: harness.clipboardImageStore,
      broadcast: harness.broadcast,
      ids: ['clip_own', 'clip_other'],
      isHost: false,
      requesterId: 'peer_1',
    });

    assert.equal(res.ok, false);
    assert.equal(res.status, 403);
    assert.deepEqual(res.forbiddenIds, ['clip_other']);
    assert.equal(harness.deleteBatchCalls.length, 0);
    assert.equal(harness.broadcasts.length, 0);
    assert.equal(harness.stateStore.getState().clipboardHistory.length, 2);
  });

  it('returns 404 without persisting or broadcasting when no requested IDs exist', async () => {
    const harness = createHarness([
      { id: 'clip_1', kind: 'text', text: 'keep', fromId: 'peer_1' },
    ]);

    const res = await deleteClipboardItemsBatch({
      stateStore: harness.stateStore,
      clipboardImageStore: harness.clipboardImageStore,
      broadcast: harness.broadcast,
      ids: ['clip_missing_1', 'clip_missing_2'],
      isHost: true,
      requesterId: 'host',
    });

    assert.equal(res.ok, false);
    assert.equal(res.status, 404);
    assert.deepEqual(res.deletedIds, []);
    assert.deepEqual(res.notFoundIds, ['clip_missing_1', 'clip_missing_2']);
    assert.equal(harness.deleteBatchCalls.length, 0);
    assert.equal(harness.broadcasts.length, 0);
  });

  it('deletes multiple clips in one state mutation, one image prune, and one WS broadcast', async () => {
    const harness = createHarness([
      { id: 'clip_1', kind: 'text', text: 'one', fromId: 'peer_1' },
      { id: 'clip_2', kind: 'image', fromId: 'peer_2' },
      { id: 'clip_3', kind: 'image', fromId: 'peer_1' },
      { id: 'clip_keep', kind: 'text', text: 'stay', fromId: 'peer_2' },
    ]);

    const res = await deleteClipboardItemsBatch({
      stateStore: harness.stateStore,
      clipboardImageStore: harness.clipboardImageStore,
      broadcast: harness.broadcast,
      ids: [' clip_1 ', 'clip_2', 'clip_1', 'clip_missing'],
      isHost: true,
      requesterId: 'host',
    });

    assert.deepEqual(res, {
      ok: true,
      deletedIds: ['clip_1', 'clip_2'],
      notFoundIds: ['clip_missing'],
    });
    assert.deepEqual(harness.deleteBatchCalls, [['clip_1', 'clip_2']]);
    assert.deepEqual(harness.pruneCalls, [['clip_3', 'clip_keep']]);
    assert.deepEqual(harness.broadcasts, [
      { type: 'clipboard_delete_batch', ids: ['clip_1', 'clip_2'] },
    ]);
  });
});
