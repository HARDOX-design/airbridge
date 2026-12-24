const crypto = require('crypto');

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
  generateClipboardItemId,
  deleteClipboardItem,
  clearClipboardHistory,
};
