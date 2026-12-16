const express = require('express');

function createClipboardRouter(options) {
  const router = express.Router();
  const { stateStore, broadcast } = options;

  router.get('/', (req, res) => {
    const state = stateStore.getState();
    res.json({ items: state.clipboardHistory });
  });

  router.post('/clear', async (req, res) => {
    const { isHostRequest } = require('../middleware/auth');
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

module.exports = { createClipboardRouter };
