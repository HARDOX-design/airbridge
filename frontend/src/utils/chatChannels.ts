import type { ChatMessage } from '../hooks/useWebSocket';

export const ROOM_BROADCAST_CHANNEL = 'broadcast';

export function isPrivateChatMessage(msg: Pick<ChatMessage, 'targetId'> | null | undefined): boolean {
  return Boolean(msg && typeof msg.targetId === 'string' && msg.targetId.trim().length > 0);
}

export function getMessageChannelId(
  msg: Pick<ChatMessage, 'fromId' | 'targetId'>,
  myDeviceId: string
): string {
  const targetId = typeof msg.targetId === 'string' ? msg.targetId.trim() : '';
  if (!targetId) {
    return ROOM_BROADCAST_CHANNEL;
  }
  if (msg.fromId === myDeviceId) {
    return targetId;
  }
  return msg.fromId || targetId;
}

export function filterMessagesForChannel(
  messages: ChatMessage[],
  channelId: string,
  myDeviceId: string
): ChatMessage[] {
  if (!Array.isArray(messages)) return [];
  if (!channelId || channelId === ROOM_BROADCAST_CHANNEL) {
    return messages.filter((msg) => !isPrivateChatMessage(msg));
  }
  return messages.filter((msg) => {
    if (!isPrivateChatMessage(msg)) return false;
    return getMessageChannelId(msg, myDeviceId) === channelId;
  });
}
