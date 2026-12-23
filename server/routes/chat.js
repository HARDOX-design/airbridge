const express = require('express');
const { isHostRequest, getClientDeviceId } = require('../middleware/auth');
const { hasHiddenPathSegment } = require('../lib/uploadPaths');

const MAX_CHAT_ATTACHMENTS = 20;

function sanitizeChatAttachments(rawAttachments) {
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) {
    return [];
  }
  const result = [];
  for (const item of rawAttachments) {
    if (result.length >= MAX_CHAT_ATTACHMENTS) break;
    if (!item || typeof item !== 'object') continue;

    const rawRel =
      typeof item.relativePath === 'string' && item.relativePath.trim()
        ? item.relativePath.trim()
        : typeof item.name === 'string' && item.name.trim()
          ? item.name.trim()
          : '';
    if (!rawRel || rawRel.length > 512 || rawRel.includes('\0')) continue;

    const normalizedRel = rawRel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!normalizedRel) continue;
    const segments = normalizedRel.split('/');
    if (
      segments.some(
        (seg) =>
          !seg || seg === '.' || seg === '..' || hasHiddenPathSegment(seg),
      )
    ) {
      continue;
    }

    const fallbackName = segments[segments.length - 1];
    const name =
      typeof item.name === 'string' && item.name.trim()
        ? item.name.trim().slice(0, 255)
        : fallbackName.slice(0, 255);
    if (!name || name.includes('\0')) continue;

    const size =
      typeof item.size === 'number' &&
      Number.isFinite(item.size) &&
      item.size >= 0
        ? Math.floor(item.size)
        : 0;
    const mimetype =
      typeof item.mimetype === 'string' && item.mimetype.trim()
        ? item.mimetype.trim().slice(0, 128)
        : undefined;
    const uploadedAt =
      typeof item.uploadedAt === 'number' && Number.isFinite(item.uploadedAt)
        ? item.uploadedAt
        : undefined;

    const canonicalPath = `/api/files/${segments.map(encodeURIComponent).join('/')}`;
    result.push({
      name,
      relativePath: normalizedRel,
      path: canonicalPath,
      size,
      ...(mimetype ? { mimetype } : {}),
      ...(uploadedAt !== undefined ? { uploadedAt } : {}),
    });
  }
  return result;
}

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
  sanitizeChatAttachments,
};
