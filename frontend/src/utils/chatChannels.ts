import type { ChatMessage, ConnectedDevice } from '../hooks/useWebSocket';
import type { RoomDirectoryEntry } from './roomDirectory';

export const ROOM_BROADCAST_CHANNEL = 'broadcast';

export type OutboxMessageStatus = 'queued' | 'sending' | 'rejected';

export interface PendingOutboxMessage {
  id: string;
  text: string;
  from: string;
  fromId: string;
  targetId: string;
  targetName?: string;
  timestamp: number;
  status: OutboxMessageStatus;
  errorReason?: string;
}

export interface DmChannelItem {
  id: string;
  name: string;
  os?: string;
  isOnline: boolean;
  unreadCount: number;
  queuedCount: number;
  hasHistory: boolean;
  lastActivityAt: number;
}

export function isPrivateChatMessage(msg: Pick<ChatMessage, 'targetId'> | null | undefined): boolean {
  return Boolean(msg && typeof msg.targetId === 'string' && msg.targetId.trim().length > 0);
}

export function isOwnChatMessage(
  msg: Pick<ChatMessage, 'fromId' | 'from'>,
  myDeviceId: string,
  deviceName: string
): boolean {
  const fromId = typeof msg.fromId === 'string' ? msg.fromId.trim() : '';
  if (fromId) {
    return fromId === myDeviceId;
  }
  return (msg.from || '').toLowerCase() === (deviceName || '').toLowerCase();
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

export function filterOutboxMessagesForChannel(
  outboxMessages: PendingOutboxMessage[],
  channelId: string
): PendingOutboxMessage[] {
  if (!Array.isArray(outboxMessages) || !channelId || channelId === ROOM_BROADCAST_CHANNEL) {
    return [];
  }
  return outboxMessages
    .filter((msg) => msg.targetId === channelId)
    .sort((a, b) => a.timestamp - b.timestamp);
}

export function getOfflineDmActivityIds(params: {
  chatMessages: ChatMessage[];
  unreadByChannel: Record<string, number>;
  outboxMessages: PendingOutboxMessage[];
  myDeviceId: string;
}): Set<string> {
  const { chatMessages, unreadByChannel, outboxMessages, myDeviceId } = params;
  const ids = new Set<string>();

  for (const msg of chatMessages) {
    if (!isPrivateChatMessage(msg)) continue;
    const channelId = getMessageChannelId(msg, myDeviceId);
    if (channelId && channelId !== ROOM_BROADCAST_CHANNEL && channelId !== myDeviceId) {
      ids.add(channelId);
    }
  }

  for (const [channelId, count] of Object.entries(unreadByChannel)) {
    if (channelId && channelId !== ROOM_BROADCAST_CHANNEL && channelId !== myDeviceId && count > 0) {
      ids.add(channelId);
    }
  }

  for (const item of outboxMessages) {
    if (item.targetId && item.targetId !== ROOM_BROADCAST_CHANNEL && item.targetId !== myDeviceId) {
      ids.add(item.targetId);
    }
  }

  return ids;
}

export interface BuildDmChannelListParams {
  otherDevices: ConnectedDevice[];
  chatMessages: ChatMessage[];
  unreadByChannel: Record<string, number>;
  outboxMessages: PendingOutboxMessage[];
  myDeviceId: string;
  activeChannelId?: string;
  roomDirectory?: RoomDirectoryEntry[];
  dismissedChannelIds?: ReadonlySet<string>;
}

export function buildDmChannelList(params: BuildDmChannelListParams): DmChannelItem[] {
  const {
    otherDevices,
    chatMessages,
    unreadByChannel,
    outboxMessages,
    myDeviceId,
    activeChannelId,
    roomDirectory = [],
    dismissedChannelIds,
  } = params;

  const directoryById = new Map<string, RoomDirectoryEntry>();
  for (const entry of roomDirectory) {
    if (entry?.deviceId) {
      directoryById.set(entry.deviceId, entry);
    }
  }

  const onlineById = new Map<string, ConnectedDevice>();
  for (const dev of otherDevices) {
    if (dev?.id && dev.id !== myDeviceId) {
      onlineById.set(dev.id, dev);
    }
  }

  const historyMeta = new Map<string, { name: string; lastActivityAt: number }>();
  for (const msg of chatMessages) {
    if (!isPrivateChatMessage(msg)) continue;
    const channelId = getMessageChannelId(msg, myDeviceId);
    if (!channelId || channelId === ROOM_BROADCAST_CHANNEL || channelId === myDeviceId) continue;

    const candidateName =
      msg.fromId === channelId
        ? msg.from
        : msg.targetId === channelId
          ? msg.targetName || ''
          : '';
    const existing = historyMeta.get(channelId);
    const ts = typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp) ? msg.timestamp : 0;
    historyMeta.set(channelId, {
      name: candidateName || existing?.name || '',
      lastActivityAt: Math.max(existing?.lastActivityAt || 0, ts),
    });
  }

  const outboxMeta = new Map<string, { count: number; name: string; lastActivityAt: number }>();
  for (const item of outboxMessages) {
    const channelId = item.targetId;
    if (!channelId || channelId === ROOM_BROADCAST_CHANNEL || channelId === myDeviceId) continue;
    const existing = outboxMeta.get(channelId);
    const ts = typeof item.timestamp === 'number' && Number.isFinite(item.timestamp) ? item.timestamp : 0;
    outboxMeta.set(channelId, {
      count: (existing?.count || 0) + 1,
      name: item.targetName || existing?.name || '',
      lastActivityAt: Math.max(existing?.lastActivityAt || 0, ts),
    });
  }

  const candidateIds = new Set<string>();
  for (const id of onlineById.keys()) candidateIds.add(id);
  for (const id of historyMeta.keys()) candidateIds.add(id);
  for (const id of outboxMeta.keys()) candidateIds.add(id);
  for (const [id, count] of Object.entries(unreadByChannel)) {
    if (id && id !== ROOM_BROADCAST_CHANNEL && id !== myDeviceId && count > 0) {
      candidateIds.add(id);
    }
  }
  if (
    activeChannelId &&
    activeChannelId !== ROOM_BROADCAST_CHANNEL &&
    activeChannelId !== myDeviceId
  ) {
    candidateIds.add(activeChannelId);
  }

  const onlineChannels: DmChannelItem[] = [];
  const offlineChannels: DmChannelItem[] = [];

  for (const id of candidateIds) {
    const onlineDev = onlineById.get(id);
    const dirEntry = directoryById.get(id);
    const hist = historyMeta.get(id);
    const outbox = outboxMeta.get(id);
    const unreadCount = unreadByChannel[id] || 0;
    const queuedCount = outbox?.count || 0;
    const isOnline = Boolean(onlineDev);

    if (!isOnline && id !== activeChannelId && queuedCount === 0 && dismissedChannelIds?.has(id)) {
      continue;
    }

    const dirName = dirEntry?.roomAlias?.trim() || dirEntry?.lastKnownName?.trim() || '';
    const resolvedName = onlineDev?.name || dirName || hist?.name || outbox?.name || id;
    const resolvedOs = onlineDev?.os || dirEntry?.os;
    const lastActivityAt = Math.max(
      hist?.lastActivityAt || 0,
      outbox?.lastActivityAt || 0,
      dirEntry?.lastSeenAt || 0
    );

    const item: DmChannelItem = {
      id,
      name: resolvedName,
      ...(resolvedOs ? { os: resolvedOs } : {}),
      isOnline,
      unreadCount,
      queuedCount,
      hasHistory: Boolean(hist),
      lastActivityAt,
    };

    if (isOnline) {
      onlineChannels.push(item);
    } else {
      offlineChannels.push(item);
    }
  }

  // Keep online devices in their original order; sort offline channels by most recent activity / unread / queued
  offlineChannels.sort((a, b) => {
    if (a.id === activeChannelId && b.id !== activeChannelId) return -1;
    if (b.id === activeChannelId && a.id !== activeChannelId) return 1;
    if (a.queuedCount !== b.queuedCount) return b.queuedCount - a.queuedCount;
    if (a.unreadCount !== b.unreadCount) return b.unreadCount - a.unreadCount;
    if (a.lastActivityAt !== b.lastActivityAt) return b.lastActivityAt - a.lastActivityAt;
    return a.name.localeCompare(b.name);
  });

  return [...onlineChannels, ...offlineChannels];
}
