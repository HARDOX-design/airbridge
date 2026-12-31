const express = require('express');
const { isHostRequest, getClientDeviceId } = require('../middleware/auth');
const { MAX_CLIPBOARD_IMAGE_BYTES } = require('../lib/clipboardImages');
const {
  probeOsClipboardCapabilities,
  formatHostClipboardStatus,
} = require('../lib/osClipboard');
const {
  MAX_CLIPBOARD_DELETE_BATCH,
  generateClipboardItemId,
  deleteClipboardItem,
  deleteClipboardItemsBatch,
  clearClipboardHistory,
} = require('../lib/clipboardMutations');
const { MAX_PINNED_CLIPS } = require('../lib/stateStore');

const MAX_CLIPBOARD_BYTES = 256 * 1024;

function decodeHeaderValue(rawValue) {
  if (typeof rawValue !== 'string') {
    return '';
  }
  try {
    return decodeURIComponent(rawValue);
  } catch {
    return rawValue;
  }
}

function createClipboardRouter(options) {
  const router = express.Router();
  const {
    stateStore,
    broadcast,
    getDefaultSenderName,
    writeOsClipboard,
    writeOsClipboardImage,
    getHostClipboardCapabilities,
    setLastSyncedOsClip,
    setLastSyncedOsClipImageHash,
    clipboardImageStore,
    getHostClipboardSyncPolicy,
    updateHostClipboardSyncPolicy,
    onHostClipboardSyncUpdated,
  } = options;

  const fallbackPolicy = { paused: false, excludePasswords: true };

  function readHostClipboardSyncPolicy() {
    if (typeof getHostClipboardSyncPolicy === 'function') {
      const p = getHostClipboardSyncPolicy();
      if (p && typeof p === 'object') {
        return {
          paused: p.paused === true,
          excludePasswords: p.excludePasswords !== false,
        };
      }
    }
    return { ...fallbackPolicy };
  }

  function isHostSyncPaused() {
    return readHostClipboardSyncPolicy().paused === true;
  }

  function enforceClipboardWriteAccess(req, res) {
    const isHost = isHostRequest(req);
    const state = stateStore.getState();

    if (
      !isHost &&
      state.roomSettings &&
      state.roomSettings.allowClipboard === false
    ) {
      res
        .status(403)
        .json({ error: 'Clipboard sync is disabled by the room host' });
      return null;
    }

    return { isHost, state };
  }

  router.get('/', (req, res) => {
    const state = stateStore.getState();
    res.json({ items: state.clipboardHistory });
  });

  router.get('/host-sync', (req, res) => {
    if (!isHostRequest(req, true)) {
      return res.status(403).json({
        error: 'Only the host machine can view host clipboard sync policy',
      });
    }
    const policy = readHostClipboardSyncPolicy();
    return res.json({
      ...policy,
      hostClipboardSync: policy,
    });
  });

  router.patch('/host-sync', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res.status(403).json({
        error: 'Only the host machine can update host clipboard sync policy',
      });
    }
    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? req.body
        : null;
    if (!body) {
      return res.status(400).json({ error: 'Invalid policy payload' });
    }
    const patch = {};
    if (body.paused !== undefined) {
      if (typeof body.paused !== 'boolean') {
        return res.status(400).json({ error: 'paused must be a boolean' });
      }
      patch.paused = body.paused;
    }
    if (body.excludePasswords !== undefined) {
      if (typeof body.excludePasswords !== 'boolean') {
        return res
          .status(400)
          .json({ error: 'excludePasswords must be a boolean' });
      }
      patch.excludePasswords = body.excludePasswords;
    }

    let nextPolicy;
    if (typeof updateHostClipboardSyncPolicy === 'function') {
      nextPolicy = await updateHostClipboardSyncPolicy(patch);
    } else {
      if (typeof patch.paused === 'boolean') {
        fallbackPolicy.paused = patch.paused;
      }
      if (typeof patch.excludePasswords === 'boolean') {
        fallbackPolicy.excludePasswords = patch.excludePasswords;
      }
      nextPolicy = { ...fallbackPolicy };
    }

    const normalized = {
      paused: Boolean(nextPolicy && nextPolicy.paused === true),
      excludePasswords: !nextPolicy || nextPolicy.excludePasswords !== false,
    };
    onHostClipboardSyncUpdated?.(normalized);
    return res.json({
      success: true,
      ...normalized,
      hostClipboardSync: normalized,
    });
  });

  router.post('/', async (req, res) => {
    const access = enforceClipboardWriteAccess(req, res);
    if (!access) return;

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (typeof body.text !== 'string' || body.text.length === 0) {
      return res.status(400).json({ error: 'Clipboard text is required' });
    }

    if (Buffer.byteLength(body.text, 'utf8') > MAX_CLIPBOARD_BYTES) {
      return res
        .status(413)
        .json({ error: 'Clipboard text exceeds the 256 KiB limit' });
    }

    const text = body.text;
    const defaultFrom =
      typeof getDefaultSenderName === 'function'
        ? getDefaultSenderName()
        : 'Host';
    const fromId = getClientDeviceId(req);
    const clipItem = {
      id: generateClipboardItemId(),
      kind: 'text',
      text,
      from:
        (typeof body.from === 'string' && body.from.trim().slice(0, 80)) ||
        defaultFrom,
      ...(fromId ? { fromId } : {}),
      timestamp:
        typeof body.timestamp === 'number' && Number.isFinite(body.timestamp)
          ? body.timestamp
          : Date.now(),
      isUrl: /^https?:\/\//i.test(text.trim()),
      isPhone: /^\+?[0-9\s-]{7,15}$/.test(text.trim()),
    };

    await stateStore.recordClipboardItem(clipItem);

    if (!access.isHost && !isHostSyncPaused() && text.trim()) {
      if (typeof setLastSyncedOsClip === 'function') {
        setLastSyncedOsClip(text);
      }
      if (typeof writeOsClipboard === 'function') {
        writeOsClipboard(text);
      }
    }

    broadcast({
      type: 'clipboard_sync',
      payload: clipItem,
    });

    return res.status(201).json({ success: true, item: clipItem });
  });

  router.post(
    '/image',
    express.raw({
      type: [
        'image/png',
        'image/jpeg',
        'image/webp',
        'image/gif',
        'application/octet-stream',
      ],
      limit: MAX_CLIPBOARD_IMAGE_BYTES,
    }),
    async (req, res) => {
      const access = enforceClipboardWriteAccess(req, res);
      if (!access) return;
      if (!clipboardImageStore) {
        return res
          .status(501)
          .json({ error: 'Clipboard image storage is not configured' });
      }
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return res
          .status(400)
          .json({ error: 'Clipboard image bytes are required' });
      }

      try {
        const decodedName = decodeHeaderValue(
          req.headers['x-clipboard-filename'],
        );
        const decodedFrom = decodeHeaderValue(req.headers['x-clipboard-from']);

        const saved = await clipboardImageStore.saveImage(req.body, {
          filename: decodedName,
        });
        const defaultFrom =
          typeof getDefaultSenderName === 'function'
            ? getDefaultSenderName()
            : 'Host';
        const fromId = getClientDeviceId(req);
        const clipItem = {
          id: saved.id,
          kind: 'image',
          text: '',
          imageId: saved.imageId,
          imageUrl: saved.imageUrl,
          mimeType: saved.mimeType,
          size: saved.size,
          filename: saved.filename,
          sha256: saved.sha256,
          from: decodedFrom.trim().slice(0, 80) || defaultFrom,
          ...(fromId ? { fromId } : {}),
          timestamp: saved.timestamp,
          isUrl: false,
          isPhone: false,
        };

        await stateStore.recordClipboardItem(clipItem);
        await clipboardImageStore.pruneToItems(
          stateStore.getState().clipboardHistory,
        );

        if (
          !access.isHost &&
          !isHostSyncPaused() &&
          typeof writeOsClipboardImage === 'function'
        ) {
          if (typeof setLastSyncedOsClipImageHash === 'function') {
            setLastSyncedOsClipImageHash(saved.sha256);
          }
          void writeOsClipboardImage(saved.filePath, saved.mimeType);
        }

        broadcast({
          type: 'clipboard_sync',
          payload: clipItem,
        });

        return res.status(201).json({ success: true, item: clipItem });
      } catch (err) {
        const status = err && Number.isInteger(err.status) ? err.status : 500;
        return res.status(status).json({
          error: (err && err.message) || 'Failed to save clipboard image',
        });
      }
    },
  );

  router.get('/image/:id', async (req, res) => {
    if (!clipboardImageStore) {
      return res.status(404).json({ error: 'Clipboard image not found' });
    }
    const id = String(req.params.id || '').trim();
    const resolved = await clipboardImageStore.resolveImageFile(id);
    if (!resolved) {
      return res.status(404).json({ error: 'Clipboard image not found' });
    }

    res.setHeader('Content-Type', resolved.mimeType);
    res.setHeader('Content-Length', String(resolved.size));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=86400');

    if (req.query && req.query.download === '1') {
      const state = stateStore.getState();
      const entry = state.clipboardHistory.find(
        (c) => c && (c.imageId === id || c.id === id),
      );
      const safeName = (
        entry && typeof entry.filename === 'string' && entry.filename
          ? entry.filename
          : `${id}.${resolved.ext}`
      ).replace(/[^\w.\-() ]+/g, '_');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${safeName}"`,
      );
    }

    return res.sendFile(resolved.filePath, (err) => {
      if (!err) return;
      if (
        err.code === 'ENOENT' ||
        err.status === 404 ||
        err.statusCode === 404
      ) {
        if (typeof clipboardImageStore.invalidateImage === 'function') {
          clipboardImageStore.invalidateImage(id);
        }
        if (!res.headersSent) {
          res.removeHeader('Content-Length');
          res.removeHeader('Content-Disposition');
          res.removeHeader('Cache-Control');
          res.status(404).json({ error: 'Clipboard image not found' });
        }
        return;
      }
      if (!res.headersSent) {
        res.removeHeader('Content-Length');
        res.removeHeader('Content-Disposition');
        res.removeHeader('Cache-Control');
        res
          .status(err.status || err.statusCode || 500)
          .json({ error: 'Failed to serve clipboard image' });
      }
    });
  });

  router.post('/image/:id/copy-host', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res.status(403).json({
        error: 'Only the host machine can copy images to the host clipboard',
      });
    }
    if (!clipboardImageStore || typeof writeOsClipboardImage !== 'function') {
      return res
        .status(501)
        .json({ error: 'Host clipboard image copy is unavailable' });
    }
    const rawCaps =
      typeof getHostClipboardCapabilities === 'function'
        ? getHostClipboardCapabilities()
        : probeOsClipboardCapabilities();
    const hostClipboard = formatHostClipboardStatus(rawCaps);
    if (!hostClipboard.canWriteImage) {
      const isMissingLinuxTool =
        hostClipboard.platform === 'linux' &&
        hostClipboard.displayServer !== 'none';
      return res.status(501).json({
        error: isMissingLinuxTool
          ? 'Host clipboard image copy requires wl-clipboard (Wayland) or xclip (X11)'
          : 'Host clipboard image copy is unavailable',
        code: isMissingLinuxTool
          ? 'CLIPBOARD_TOOL_MISSING'
          : 'CLIPBOARD_UNAVAILABLE',
        hint: hostClipboard.hint,
        displayServer: hostClipboard.displayServer,
        hostClipboard,
      });
    }
    const id = String(req.params.id || '').trim();
    const resolved = await clipboardImageStore.resolveImageFile(id);
    if (!resolved) {
      return res.status(404).json({ error: 'Clipboard image not found' });
    }

    const state = stateStore.getState();
    const entry = state.clipboardHistory.find(
      (c) => c && (c.imageId === id || c.id === id),
    );
    if (
      entry &&
      entry.sha256 &&
      typeof setLastSyncedOsClipImageHash === 'function'
    ) {
      setLastSyncedOsClipImageHash(entry.sha256);
    }

    const ok = await writeOsClipboardImage(
      resolved.filePath,
      resolved.mimeType,
    );
    if (!ok) {
      return res
        .status(500)
        .json({ error: 'Could not write image to host clipboard' });
    }
    return res.json({ success: true });
  });

  router.patch('/:id/pin', async (req, res) => {
    const access = enforceClipboardWriteAccess(req, res);
    if (!access) return;

    const id = String(req.params.id || '').trim();
    if (!id) {
      return res.status(400).json({ error: 'Clipboard item ID is required' });
    }

    const target = access.state.clipboardHistory.find((c) => c && c.id === id);
    if (!target) {
      return res.status(404).json({ error: 'Clipboard item not found' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const nextPinned =
      typeof body.pinned === 'boolean' ? body.pinned : !target.pinned;

    if (nextPinned && target.pinned !== true) {
      const pinnedCount = access.state.clipboardHistory.reduce(
        (acc, c) => acc + (c && c.pinned === true ? 1 : 0),
        0,
      );
      if (pinnedCount >= MAX_PINNED_CLIPS) {
        return res.status(409).json({
          error: `Maximum of ${MAX_PINNED_CLIPS} pinned clips reached. Unpin an item first.`,
          code: 'CLIPBOARD_PIN_LIMIT',
          maxPinned: MAX_PINNED_CLIPS,
        });
      }
    }

    const pinnedAt = nextPinned ? Date.now() : undefined;
    await stateStore.recordClipboardPin(id, nextPinned, pinnedAt);

    const updated = stateStore
      .getState()
      .clipboardHistory.find((c) => c && c.id === id) || {
      ...target,
      pinned: nextPinned,
      ...(nextPinned ? { pinnedAt } : {}),
    };

    broadcast({
      type: 'clipboard_pin',
      id,
      pinned: nextPinned,
      ...(nextPinned ? { pinnedAt: updated.pinnedAt } : {}),
      item: updated,
    });

    return res.json({ success: true, item: updated });
  });

  router.post('/delete-batch', async (req, res) => {
    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? req.body
        : {};
    const result = await deleteClipboardItemsBatch({
      stateStore,
      clipboardImageStore,
      broadcast,
      ids: body.ids,
      isHost: isHostRequest(req, true),
      requesterId: getClientDeviceId(req),
    });
    if (!result.ok) {
      return res.status(result.status).json({
        error: result.error,
        ...(Array.isArray(result.forbiddenIds)
          ? { forbiddenIds: result.forbiddenIds }
          : {}),
        ...(Array.isArray(result.deletedIds)
          ? { deletedIds: result.deletedIds }
          : {}),
        ...(Array.isArray(result.notFoundIds)
          ? { notFoundIds: result.notFoundIds }
          : {}),
      });
    }
    return res.json({
      success: true,
      deletedIds: result.deletedIds,
      notFoundIds: result.notFoundIds,
    });
  });

  router.delete('/:id', async (req, res) => {
    const result = await deleteClipboardItem({
      stateStore,
      clipboardImageStore,
      broadcast,
      id: req.params.id,
      isHost: isHostRequest(req, true),
      requesterId: getClientDeviceId(req),
    });
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }
    return res.json({ success: true, id: result.id });
  });

  router.post('/clear', async (req, res) => {
    const includePinned = Boolean(
      req.body && typeof req.body === 'object' && req.body.includePinned,
    );
    const result = await clearClipboardHistory({
      stateStore,
      clipboardImageStore,
      broadcast,
      isHost: isHostRequest(req, true),
      includePinned,
    });
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }
    return res.json({
      success: true,
      preservedPinned: result.preservedPinned,
    });
  });

  return router;
}

module.exports = {
  createClipboardRouter,
  MAX_CLIPBOARD_BYTES,
  MAX_CLIPBOARD_IMAGE_BYTES,
  MAX_CLIPBOARD_DELETE_BATCH,
};
