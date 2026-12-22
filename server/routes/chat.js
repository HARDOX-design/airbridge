const express = require('express');
const { isHostRequest, getClientDeviceId } = require('../middleware/auth');

function isPrivateChatMessage(msg) {
  return Boolean(
    msg && typeof msg.targetId === 'string' && msg.targetId.trim().length > 0,
  );
}

function isChatMessageVisibleToClient(msg, clientId) {
  if (!msg || typeof msg !== 'object') return false;
  if (!isPrivateChatMessage(msg)) return true;
  if (typeof clientId !== 'string' || !clientId.trim()) return false;
  const normalizedClientId = clientId.trim();
  return (
    msg.fromId === normalizedClientId ||
    msg.targetId.trim() === normalizedClientId
  );
}

function filterChatHistoryForClient(chatHistory, clientId) {
  if (!Array.isArray(chatHistory)) return [];
  return chatHistory.filter((msg) =>
    isChatMessageVisibleToClient(msg, clientId),
  );
}

function createChatRouter(options) {
  const router = express.Router();
  const { stateStore, broadcast } = options;

  router.get('/', (req, res) => {
    const state = stateStore.getState();
    const clientId = getClientDeviceId(req);
    res.json({
      messages: filterChatHistoryForClient(state.chatHistory, clientId),
    });
  });

  router.post('/clear', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can clear chat history' });
    }
    if (typeof stateStore.recordChatClear === 'function') {
      await stateStore.recordChatClear({ scope: 'broadcast' });
    } else {
      const state = stateStore.getState();
      state.chatHistory = Array.isArray(state.chatHistory)
        ? state.chatHistory.filter((msg) => isPrivateChatMessage(msg))
        : [];
      await stateStore.save();
    }
    broadcast({ type: 'chat_cleared', scope: 'broadcast' });
    res.json({ success: true });
  });

  return router;
}

module.exports = {
  createChatRouter,
  isPrivateChatMessage,
  isChatMessageVisibleToClient,
  filterChatHistoryForClient,
};
