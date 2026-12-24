import type { ChatMessage, ConnectedDevice } from '../hooks/useWebSocket';
import type { ChatAttachment } from './chatAttachments.ts';
import type { RoomDirectoryEntry } from './roomDirectory';
import {
  resolvePeerLabel,
  sortPeersWithFavorites,
  type PeerPreference,
} from './peerPreferences.ts';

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
  attachments?: ChatAttachment[];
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
  peerPreferences?: Record<string, PeerPreference>;
  dismissedChannelIds?: ReadonlySet<string>;
}

export function resolveChatSenderLabel(
  msg: Pick<ChatMessage, 'from' | 'fromId'>,
  options?: {
    devicesById?: ReadonlyMap<string, Pick<ConnectedDevice, 'id' | 'name' | 'roomAlias'>>;
    directoryById?: ReadonlyMap<string, Pick<RoomDirectoryEntry, 'deviceId' | 'roomAlias' | 'lastKnownName'>>;
    peerPreferences?: Record<string, PeerPreference>;
  }
): string {
  const fromId = typeof msg.fromId === 'string' ? msg.fromId.trim() : '';
  if (!fromId || !options) {
    return msg.from;
  }
  const dev = options.devicesById?.get(fromId);
  const dirEntry = options.directoryById?.get(fromId);
  const pref = options.peerPreferences?.[fromId];
  if (!dev && !dirEntry && !pref) {
    return msg.from;
  }
  return resolvePeerLabel(
    {
      id: fromId,
      name: msg.from || dev?.name || null,
      roomAlias: dev?.roomAlias ?? dirEntry?.roomAlias ?? null,
      lastKnownName: dirEntry?.lastKnownName ?? dev?.name ?? null,
    },
    pref
  ).displayName;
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
    peerPreferences = {},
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

  const onlineChannels: Array<DmChannelItem & { roomAlias?: string | null; isPinned?: boolean }> = [];
  const offlineChannels: DmChannelItem[] = [];

  for (const id of candidateIds) {
    const onlineDev = onlineById.get(id);
    const dirEntry = directoryById.get(id);
    const pref = peerPreferences[id];
    const hist = historyMeta.get(id);
    const outbox = outboxMeta.get(id);
    const unreadCount = unreadByChannel[id] || 0;
    const queuedCount = outbox?.count || 0;
    const isOnline = Boolean(onlineDev);

    if (!isOnline && id !== activeChannelId && queuedCount === 0 && dismissedChannelIds?.has(id)) {
      continue;
    }

    const fallbackName = onlineDev?.name || dirEntry?.lastKnownName || hist?.name || outbox?.name || id;
    const roomAlias = onlineDev?.roomAlias ?? dirEntry?.roomAlias ?? null;
    const resolvedName = resolvePeerLabel(
      {
        id,
        name: fallbackName,
        roomAlias,
        lastKnownName: dirEntry?.lastKnownName || hist?.name || outbox?.name || id,
      },
      pref
    ).displayName;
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
      onlineChannels.push({
        ...item,
        roomAlias,
        isPinned: Boolean(onlineDev?.isPinned ?? dirEntry?.isPinned),
      });
    } else {
      offlineChannels.push(item);
    }
  }

  const sortedOnlineChannels: DmChannelItem[] = sortPeersWithFavorites(
    onlineChannels,
    peerPreferences
  ).map(({ roomAlias: _roomAlias, isPinned: _isPinned, ...channel }) => channel);

  // Sort offline channels by active / queued / unread / most recent activity / resolved name
  offlineChannels.sort((a, b) => {
    if (a.id === activeChannelId && b.id !== activeChannelId) return -1;
    if (b.id === activeChannelId && a.id !== activeChannelId) return 1;
    if (a.queuedCount !== b.queuedCount) return b.queuedCount - a.queuedCount;
    if (a.unreadCount !== b.unreadCount) return b.unreadCount - a.unreadCount;
    if (a.lastActivityAt !== b.lastActivityAt) return b.lastActivityAt - a.lastActivityAt;
    return a.name.localeCompare(b.name);
  });

  return [...sortedOnlineChannels, ...offlineChannels];
}
