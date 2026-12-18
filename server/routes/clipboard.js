const express = require('express');
const { isHostRequest } = require('../middleware/auth');

const MAX_CLIPBOARD_BYTES = 256 * 1024;

function createClipboardRouter(options) {
  const router = express.Router();
  const {
    stateStore,
    broadcast,
    getDefaultSenderName,
    writeOsClipboard,
    setLastSyncedOsClip,
  } = options;

  router.get('/', (req, res) => {
    const state = stateStore.getState();
    res.json({ items: state.clipboardHistory });
  });

  router.post('/', async (req, res) => {
    const isSimulatedPeer = Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    const state = stateStore.getState();

    if (!isHost && state.roomSettings && state.roomSettings.allowClipboard === false) {
      return res.status(403).json({ error: 'Clipboard sync is disabled by the room host' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (typeof body.text !== 'string' || body.text.length === 0) {
      return res.status(400).json({ error: 'Clipboard text is required' });
    }

    if (Buffer.byteLength(body.text, 'utf8') > MAX_CLIPBOARD_BYTES) {
      return res.status(413).json({ error: 'Clipboard text exceeds the 256 KiB limit' });
    }

    const text = body.text;
    const defaultFrom = typeof getDefaultSenderName === 'function' ? getDefaultSenderName() : 'Host';
    const clipItem = {
      id: (typeof body.id === 'string' && body.id.trim().slice(0, 80))
        || ('clip_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6)),
      text,
      from: (typeof body.from === 'string' && body.from.trim().slice(0, 80)) || defaultFrom,
      timestamp: typeof body.timestamp === 'number' && Number.isFinite(body.timestamp)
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

  router.post('/clear', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res.status(403).json({ error: 'Only the host machine can clear clipboard history' });
    }
    const state = stateStore.getState();
    state.clipboardHistory = [];
    await stateStore.save();
    broadcast({ type: 'clipboard_cleared' });
    res.json({ success: true });
  });

  return router;
}

module.exports = { createClipboardRouter, MAX_CLIPBOARD_BYTES };
