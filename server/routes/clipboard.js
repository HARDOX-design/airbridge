const express = require('express');
const { isHostRequest, getClientDeviceId } = require('../middleware/auth');
const { MAX_CLIPBOARD_IMAGE_BYTES } = require('../lib/clipboardImages');
const { MAX_PINNED_CLIPS } = require('../lib/stateStore');

const MAX_CLIPBOARD_BYTES = 256 * 1024;

function createClipboardRouter(options) {
  const router = express.Router();
  const {
    stateStore,
    broadcast,
    getDefaultSenderName,
    writeOsClipboard,
    writeOsClipboardImage,
    setLastSyncedOsClip,
    setLastSyncedOsClipImageHash,
    clipboardImageStore,
  } = options;

  router.get('/', (req, res) => {
    const state = stateStore.getState();
    res.json({ items: state.clipboardHistory });
  });

  router.post('/', async (req, res) => {
    const isSimulatedPeer = Boolean(
      req.headers && req.headers['x-airbridge-simulated-peer'],
    );
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    const state = stateStore.getState();

    if (
      !isHost &&
      state.roomSettings &&
      state.roomSettings.allowClipboard === false
    ) {
      return res
        .status(403)
        .json({ error: 'Clipboard sync is disabled by the room host' });
    }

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
      id:
        (typeof body.id === 'string' && body.id.trim().slice(0, 80)) ||
        'clip_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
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

    if (!isHost && text.trim()) {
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
      const isSimulatedPeer = Boolean(
        req.headers && req.headers['x-airbridge-simulated-peer'],
      );
      const isHost = isHostRequest(req) && !isSimulatedPeer;
      const state = stateStore.getState();

      if (
        !isHost &&
        state.roomSettings &&
        state.roomSettings.allowClipboard === false
      ) {
        return res
          .status(403)
          .json({ error: 'Clipboard sync is disabled by the room host' });
      }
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
        const rawNameHeader = req.headers['x-clipboard-filename'];
        const decodedName =
          typeof rawNameHeader === 'string'
            ? (() => {
                try {
                  return decodeURIComponent(rawNameHeader);
                } catch {
                  return rawNameHeader;
                }
              })()
            : '';
        const rawFromHeader = req.headers['x-clipboard-from'];
        const decodedFrom =
          typeof rawFromHeader === 'string'
            ? (() => {
                try {
                  return decodeURIComponent(rawFromHeader);
                } catch {
                  return rawFromHeader;
                }
              })()
            : '';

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

        if (!isHost && typeof writeOsClipboardImage === 'function') {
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
    const isSimulatedPeer = Boolean(
      req.headers && req.headers['x-airbridge-simulated-peer'],
    );
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    const state = stateStore.getState();

    if (
      !isHost &&
      state.roomSettings &&
      state.roomSettings.allowClipboard === false
    ) {
      return res
        .status(403)
        .json({ error: 'Clipboard sync is disabled by the room host' });
    }

    const id = String(req.params.id || '').trim();
    if (!id) {
      return res.status(400).json({ error: 'Clipboard item ID is required' });
    }

    const target = state.clipboardHistory.find((c) => c && c.id === id);
    if (!target) {
      return res.status(404).json({ error: 'Clipboard item not found' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const nextPinned =
      typeof body.pinned === 'boolean' ? body.pinned : !target.pinned;

    if (nextPinned && target.pinned !== true) {
      const pinnedCount = state.clipboardHistory.reduce(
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

  router.delete('/:id', async (req, res) => {
    const id = String(req.params.id || '').trim();
    if (!id) {
      return res.status(400).json({ error: 'Clipboard item ID is required' });
    }

    const state = stateStore.getState();
    const target = state.clipboardHistory.find((c) => c && c.id === id);
    if (!target) {
      return res.status(404).json({ error: 'Clipboard item not found' });
    }

    const isHost = isHostRequest(req, true);
    const requesterId = getClientDeviceId(req);
    const isOriginalSender = Boolean(
      requesterId && target.fromId && requesterId === target.fromId,
    );
    if (!isHost && !isOriginalSender) {
      return res.status(403).json({
        error:
          'Only the host or original sender can delete this clipboard item',
      });
    }

    await stateStore.recordClipboardDelete(id);
    if (clipboardImageStore && target.kind === 'image') {
      await clipboardImageStore.pruneToItems(
        stateStore.getState().clipboardHistory,
      );
    }
    broadcast({ type: 'clipboard_delete', id });
    return res.json({ success: true, id });
  });

  router.post('/clear', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can clear clipboard history' });
    }
    const includePinned = Boolean(
      req.body && typeof req.body === 'object' && req.body.includePinned,
    );
    await stateStore.recordClipboardClear({ includePinned });
    if (clipboardImageStore) {
      if (includePinned) {
        await clipboardImageStore.clearAll();
      } else {
        await clipboardImageStore.pruneToItems(
          stateStore.getState().clipboardHistory,
        );
      }
    }
    broadcast({
      type: 'clipboard_cleared',
      preservedPinned: !includePinned,
    });
    res.json({ success: true, preservedPinned: !includePinned });
  });

  return router;
}

module.exports = {
  createClipboardRouter,
  MAX_CLIPBOARD_BYTES,
  MAX_CLIPBOARD_IMAGE_BYTES,
};
