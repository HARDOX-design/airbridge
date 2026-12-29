const crypto = require('crypto');

const MAX_CLIPBOARD_DELETE_BATCH = 200;

function generateClipboardItemId() {
  return `clip_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

async function deleteClipboardItem({
  stateStore,
  clipboardImageStore,
  broadcast,
  id,
  isHost,
  requesterId,
}) {
  const trimmedId = typeof id === 'string' ? id.trim() : '';
  if (!trimmedId) {
    return {
      ok: false,
      status: 400,
      error: 'Clipboard item ID is required',
    };
  }

  const state = stateStore.getState();
  const history = Array.isArray(state?.clipboardHistory)
    ? state.clipboardHistory
    : [];
  const target = history.find((c) => c && c.id === trimmedId);
  if (!target) {
    return {
      ok: false,
      status: 404,
      error: 'Clipboard item not found',
    };
  }

  const isOriginalSender = Boolean(
    requesterId && target.fromId && requesterId === target.fromId,
  );
  if (!isHost && !isOriginalSender) {
    return {
      ok: false,
      status: 403,
      error: 'Only the host or original sender can delete this clipboard item',
    };
  }

  await stateStore.recordClipboardDelete(trimmedId);
  if (clipboardImageStore && target.kind === 'image') {
    await clipboardImageStore.pruneToItems(
      stateStore.getState().clipboardHistory,
    );
  }
  broadcast({ type: 'clipboard_delete', id: trimmedId });
  return { ok: true, id: trimmedId };
}

async function deleteClipboardItemsBatch({
  stateStore,
  clipboardImageStore,
  broadcast,
  ids,
  isHost,
  requesterId,
}) {
  if (!Array.isArray(ids) || ids.length === 0) {
    return {
      ok: false,
      status: 400,
      error: 'Clipboard item IDs must be a non-empty array',
    };
  }

  if (ids.length > MAX_CLIPBOARD_DELETE_BATCH) {
    return {
      ok: false,
      status: 400,
      error: `Cannot delete more than ${MAX_CLIPBOARD_DELETE_BATCH} clipboard items per request`,
    };
  }

  const uniqueIds = [];
  const seen = new Set();
  for (const rawId of ids) {
    const trimmed = typeof rawId === 'string' ? rawId.trim() : '';
    if (!trimmed) {
      return {
        ok: false,
        status: 400,
        error: 'Clipboard item IDs must be non-empty strings',
      };
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      uniqueIds.push(trimmed);
    }
  }

  const state = stateStore.getState();
  const history = Array.isArray(state?.clipboardHistory)
    ? state.clipboardHistory
    : [];
  const historyById = new Map();
  for (const item of history) {
    if (item && typeof item.id === 'string') {
      historyById.set(item.id, item);
    }
  }

  const deletableIds = [];
  const notFoundIds = [];
  const forbiddenIds = [];
  let deletedAnyImage = false;

  for (const id of uniqueIds) {
    const target = historyById.get(id);
    if (!target) {
      notFoundIds.push(id);
      continue;
    }
    const isOriginalSender = Boolean(
      requesterId && target.fromId && requesterId === target.fromId,
    );
    if (!isHost && !isOriginalSender) {
      forbiddenIds.push(id);
      continue;
    }
    deletableIds.push(id);
    if (target.kind === 'image') {
      deletedAnyImage = true;
    }
  }

  if (forbiddenIds.length > 0) {
    return {
      ok: false,
      status: 403,
      error:
        'Only the host or original sender can delete these clipboard items',
      forbiddenIds,
    };
  }

  if (deletableIds.length === 0) {
    return {
      ok: false,
      status: 404,
      error: 'Clipboard items not found',
      deletedIds: [],
      notFoundIds,
    };
  }

  await stateStore.recordClipboardDeleteBatch(deletableIds);
  if (clipboardImageStore && deletedAnyImage) {
    await clipboardImageStore.pruneToItems(
      stateStore.getState().clipboardHistory,
    );
  }
  broadcast({ type: 'clipboard_delete_batch', ids: deletableIds });
  return {
    ok: true,
    deletedIds: deletableIds,
    notFoundIds,
  };
}

async function clearClipboardHistory({
  stateStore,
  clipboardImageStore,
  broadcast,
  isHost,
  includePinned = false,
}) {
  if (!isHost) {
    return {
      ok: false,
      status: 403,
      error: 'Only the host machine can clear clipboard history',
    };
  }

  const shouldIncludePinned = Boolean(includePinned);
  await stateStore.recordClipboardClear({ includePinned: shouldIncludePinned });
  if (clipboardImageStore) {
    if (shouldIncludePinned) {
      await clipboardImageStore.clearAll();
    } else {
      await clipboardImageStore.pruneToItems(
        stateStore.getState().clipboardHistory,
      );
    }
  }

  const preservedPinned = !shouldIncludePinned;
  broadcast({
    type: 'clipboard_cleared',
    preservedPinned,
  });
  return { ok: true, preservedPinned };
}

module.exports = {
  MAX_CLIPBOARD_DELETE_BATCH,
  generateClipboardItemId,
  deleteClipboardItem,
  deleteClipboardItemsBatch,
  clearClipboardHistory,
};
