import { serverUrl } from '../utils/serverUrl';
import {
  formatApiError,
  isCapabilitySupported,
  isFeatureUnavailableResponse,
  type ServerCapabilities,
} from '../utils/serverCapabilities';
import {
  clampVolumePercent,
  normalizeRemoteMediaState,
  resolveMediaErrorTranslationKey,
  type MediaAction,
  type RemoteMediaState,
} from '../utils/remoteMedia';
import type { RemoteHostCommandPresetFlags } from '../utils/remoteHostCommands';
import type { RemoteInputActivity } from '../utils/remoteInput';
import type { HostClipboardStatus } from '../utils/networkDiagnostics';
import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { SoundEffects } from '../components/SoundEffects';
import { notifyIfHidden, shouldNotifyPeerEvent } from '../utils/desktopNotifications';
import { sanitizeChatAttachments, type ChatAttachment } from '../utils/chatAttachments';
import {
  getDeviceId,
  setDeviceId,
  getDeviceName,
  setDeviceName as persistDeviceName,
  getHostToken,
  setHostToken,
  getOfficePin,
  setOfficePinSession,
  getSessionAuthToken,
  setSessionAuthToken,
  setDeviceAuthToken,
  setDownloadToken,
  ensureDownloadToken,
  getAuthHeaders,
} from '../utils/device';
import {
  CHAT_HISTORY_LIMIT,
  CLIPBOARD_HISTORY_LIMIT,
  OUTBOX_LIMIT_PER_PEER,
  clearBroadcastChatHistory,
  clearChatHistory,
  clearClipboardHistory,
  deleteClipboardItem as deleteCachedClipboardItem,
  deleteClipboardItems as deleteCachedClipboardItems,
  deleteOutboxMessage,
  hydrateHistory,
  putChatMessage,
  putChatMessages,
  putClipboardItem,
  putOutboxMessage,
  replaceCachedClipboard,
  replaceCachedDevices,
  type PeerPreference,
} from '../utils/historyStore';
import type { PendingOutboxMessage } from '../utils/chatChannels';
import {
  createEmptyToastQueue,
  dismissToastEntry,
  getActiveStandardToastEntry,
  getNextToastTimeoutMs,
  getNextUndoWarningTimeoutMs,
  isActiveUndoExpiringSoon,
  markExpiringUndoToasts,
  pauseStandardToast,
  pauseUndoToasts,
  pruneExpiredToasts,
  pushToastEntry,
  resumeStandardToast,
  resumeUndoToasts,
  setUndoToastsPinned,
  type ToastQueueState,
} from '../utils/toastQueue';
import {
  getFallbackLang,
  translate,
  translatePreflightError,
} from '../i18n/locale';
import {
  buildFormattedApiErrorToast,
  buildServerErrorToast,
  getActiveLocale,
} from './wsErrorHelpers';
import {
  ROOM_DIRECTORY_UNDO_WINDOW_MS,
  createDeferredRemovalQueue,
  findFallbackRoomDirectoryFocusTarget,
  findRoomDirectoryRowFocusTarget,
  getResolvedDeviceName,
  markRoomDirectoryOffline,
  restoreRemovedRoomDirectoryEntry,
  type DeferredRemovalQueue,
  type RoomDirectoryEntry,
} from '../utils/roomDirectory';
import {
  resolveRingDeviceOs,
  shouldRingCurrentDevice,
  type RingTarget,
} from '../utils/ringDevice';
import {
  WS_CLOSE_SERVER_RESTARTING,
  WS_CLOSE_SERVER_STOPPING,
  probeTargetOriginReachable,
  resolveRestartTarget,
  type ResolvedRestartTarget,
} from '../utils/serverLifecycleTransition';
import {
  PAIRING_CREDENTIAL_CONSUMED_EVENT,
  type PairingCredentialConsumedDetail,
} from '../utils/pairing';

export type { RoomDirectoryEntry, PendingOutboxMessage, RingTarget };

export interface PickVaultFolderResult {
  ok: boolean;
  cancelled?: boolean;
  path?: string;
  error?: string;
  unavailable?: boolean;
}

const RECENT_UPLOADED_FILES_LIMIT = 100;
const RECONNECT_BACKOFF_MS = [1500, 3000, 6000, 12000, 15000] as const;

function formatLocalizedRingToastMessage(
  locale: ReturnType<typeof getActiveLocale>,
  target: RingTarget,
  targetLabel?: string
): string {
  const label = typeof targetLabel === 'string' ? targetLabel.trim() : '';
  if (label) {
    return translate(locale, 'ws.ringingNamed', { target: label });
  }
  switch (target) {
    case 'mobile':
      return translate(locale, 'ws.ringingMobile');
    case 'android':
      return translate(locale, 'ws.ringingAndroid');
    case 'ios':
      return translate(locale, 'ws.ringingIos');
    case 'all':
      return translate(locale, 'ws.ringingAll');
    case 'mac':
    default:
      return translate(locale, 'ws.ringingHost');
  }
}

export type ConnectionState =
  | 'connected'
  | 'reconnecting'
  | 'restarting'
  | 'offline'
  | 'kicked'
  | 'room_full'
  | 'server_stopped';

export interface ServerRestartInfo extends ResolvedRestartTarget {
  manualFallback: boolean;
  timestamp: number;
}

export interface ToastAction {
  label: string;
  onClick: () => void;
  variant?: 'primary' | 'secondary';
  testId?: string;
  dismissOnClick?: boolean;
}

export interface ToastInfo {
  message: string;
  type: 'info' | 'success' | 'error' | 'warning';
  id?: number;
  lang?: string;
  detail?: string;
  detailTitle?: string;
  actions?: ToastAction[];
  actionLabel?: string;
  onAction?: () => void;
  onDismiss?: () => void;
  restoreFocusTarget?: () => HTMLElement | null;
  dismissFocusTarget?: () => HTMLElement | null;
}

export interface ShowToastOptions {
  lang?: string;
  detail?: string;
  detailTitle?: string;
  actions?: ToastAction[];
  actionLabel?: string;
  onAction?: () => void;
  onDismiss?: () => void;
  restoreFocusTarget?: () => HTMLElement | null;
  dismissFocusTarget?: () => HTMLElement | null;
  durationMs?: number;
}

export interface DisconnectInfo {
  code: number | null;
  reason: string;
  timestamp: number;
}

export interface KickedInfo {
  message: string;
  timestamp: number;
}

export interface ConnectedDevice {
  id: string;
  name: string;
  roomAlias?: string | null;
  isPinned?: boolean;
  os: 'Android' | 'macOS' | 'Windows' | 'iOS' | 'Linux' | 'Browser';
  deviceType?: string;
  ip: string;
  connectedAt: number;
  lastSeen?: number;
  lastSeenAt?: number;
  battery?: {
    level: number;
    charging: boolean;
  } | null;
}

export type CollisionPolicy = 'auto_suffix' | 'overwrite' | 'skip';
export type PreflightConflictAction = 'keep_both' | 'replace' | 'skip';

export interface IncomingTransferReviewFile {
  relativePath: string;
  name: string;
  size: number;
  hasCollision: boolean;
}

export interface IncomingTransferReview {
  sessionId: string;
  sender: string;
  senderDeviceId?: string | null;
  createdAt: number;
  expiresAt: number;
  defaultDestinationDisplay: string;
  totalBytes: number;
  collisionCount: number;
  requireReceiveReview: boolean;
  files: IncomingTransferReviewFile[];
}

export interface TransferReviewDecisionPayload {
  approved: boolean;
  destinationOverride?: string | null;
  renames?: Record<string, string>;
  conflictActions?: Record<string, PreflightConflictAction>;
}

export interface TransferReviewPreviewPayload {
  destinationOverride?: string | null;
  renames?: Record<string, string>;
}

export interface TransferReviewPreviewResult {
  ok: boolean;
  destinationDisplay?: string;
  collisionCount?: number;
  files?: IncomingTransferReviewFile[];
  error?: string;
}

export interface RoomSettings {
  roomName: string;
  maxParticipants: number;
  allowUploads: boolean;
  allowChat: boolean;
  allowClipboard: boolean;
  collisionPolicy?: CollisionPolicy;
  requireReceiveReview?: boolean;
  allowRemoteMediaControl?: boolean;
  allowRemoteHostCommands?: boolean;
  remoteHostCommandPresets?: RemoteHostCommandPresetFlags;
  allowRemoteInput?: boolean;
}

export interface HostClipboardSyncPolicy {
  paused: boolean;
  excludePasswords: boolean;
}

export interface ServerInfo {
  primaryIp: string;
  allIps: Array<{
    interface: string;
    address: string;
    isWifi: boolean;
    isEthernet?: boolean;
    isHotspot?: boolean;
    isVirtual?: boolean;
    isVpn?: boolean;
    ignored?: boolean;
  }>;
  port: number;
  httpsPort?: number | null;
  tlsFingerprint?: string;
  url: string;
  httpsUrl?: string;
  localHostname?: string;
  mdnsUrl?: string;
  mdnsHttpsUrl?: string;
  mdnsActive?: boolean;
  hostname: string;
  downloadsDir: string;
  freeDiskBytes?: number;
  availableUploadBytes?: number;
  platform?: string;
  os?: string;
  isWindows?: boolean;
  isMac?: boolean;
  isLinux?: boolean;
  isHost?: boolean;
  globalRevokeHotkeyActive?: boolean;
  directDropSupported?: boolean;
  skipClientUploadHash?: boolean;
  roomSettings?: RoomSettings;
  hostClipboardSync?: HostClipboardSyncPolicy;
  officeSecurity?: {
    enabled: boolean;
    requiresAuth: boolean;
    requireApproval?: boolean;
    isPendingApproval?: boolean;
    pin?: string;
  };
  approvedDevices?: string[];
  pendingApprovalRequests?: Array<{ id: string; name: string; ip: string; requestedAt: number }>;
  capabilities?: ServerCapabilities;
  hostClipboard?: HostClipboardStatus;
}

export interface ClipboardItem {
  id: string;
  kind?: 'text' | 'image';
  text: string;
  imageId?: string;
  imageUrl?: string;
  mimeType?: string;
  size?: number;
  filename?: string;
  sha256?: string;
  from: string;
  fromId?: string;
  timestamp: number;
  isUrl: boolean;
  isPhone: boolean;
  pinned?: boolean;
  pinnedAt?: number;
}

function capClipboardItems(items: ClipboardItem[]): ClipboardItem[] {
  const map = new Map<string, ClipboardItem>();
  for (const item of items) {
    if (item && typeof item.id === 'string') {
      map.set(item.id, item);
    }
  }
  const all = Array.from(map.values());
  const pinned = all
    .filter((item) => item.pinned === true)
    .sort((a, b) => (b.pinnedAt ?? b.timestamp) - (a.pinnedAt ?? a.timestamp));
  const unpinned = all
    .filter((item) => item.pinned !== true)
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, CLIPBOARD_HISTORY_LIMIT);
  return [...pinned, ...unpinned];
}

export interface UploadedFileItem {
  name: string;
  originalName?: string;
  relativePath?: string;
  size: number;
  modifiedAt?: number;
  uploadedAt?: number;
  path: string;
  mimetype?: string;
  isSnap?: boolean;
  note?: string;
}

export interface FilesArrivedEventDetail {
  files: UploadedFileItem[];
  sender?: string;
  senderDeviceId?: string | null;
  isSelfUpload?: boolean;
}

export type { ChatAttachment };

export interface ChatMessage {
  id: string;
  text: string;
  from: string;
  fromId: string;
  timestamp: number;
  targetId?: string | null;
  targetName?: string | null;
  attachments?: ChatAttachment[];
}

export function deduplicateDevices(list: ConnectedDevice[]): ConnectedDevice[] {
  if (!Array.isArray(list)) return [];
  const map = new Map<string, ConnectedDevice>();
  for (const d of list) {
    if (!d) continue;
    const ip = (d.ip || 'local').replace(/^.*:/, '').trim().toLowerCase();
    const os = (d.os || 'unknown').trim().toLowerCase();
    const name = (d.name || '').trim().toLowerCase();
    // Unique key per physical device: IP + OS (and fallback to name/id if local)
    const key = `${ip}_${os}_${name}`;
    if (map.has(key)) {
      const existing = map.get(key)!;
      if (!existing.battery && d.battery) {
        map.set(key, d);
      }
    } else {
      map.set(key, d);
    }
  }
  return Array.from(map.values()).slice(0, 50);
}

function areDeviceBatteriesEqual(
  a?: { level: number; charging: boolean } | null,
  b?: { level: number; charging: boolean } | null
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.level === b.level && a.charging === b.charging;
}

export function areConnectedDevicesEqual(
  prev: readonly ConnectedDevice[],
  next: readonly ConnectedDevice[]
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (a === b) continue;
    if (
      a.id !== b.id ||
      a.name !== b.name ||
      a.os !== b.os ||
      (a.deviceType ?? null) !== (b.deviceType ?? null) ||
      a.ip !== b.ip ||
      (a.roomAlias ?? null) !== (b.roomAlias ?? null) ||
      Boolean(a.isPinned) !== Boolean(b.isPinned) ||
      a.connectedAt !== b.connectedAt ||
      (a.lastSeen ?? null) !== (b.lastSeen ?? null) ||
      (a.lastSeenAt ?? null) !== (b.lastSeenAt ?? null) ||
      !areDeviceBatteriesEqual(a.battery, b.battery)
    ) {
      return false;
    }
  }
  return true;
}

export function areRoomDirectoryEntriesEqual(
  prev: readonly RoomDirectoryEntry[],
  next: readonly RoomDirectoryEntry[]
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (a === b) continue;
    if (
      a.deviceId !== b.deviceId ||
      (a.roomAlias ?? null) !== (b.roomAlias ?? null) ||
      Boolean(a.isPinned) !== Boolean(b.isPinned) ||
      a.lastKnownName !== b.lastKnownName ||
      a.os !== b.os ||
      a.lastSeenAt !== b.lastSeenAt ||
      Boolean(a.isOnline) !== Boolean(b.isOnline) ||
      (a.ip ?? null) !== (b.ip ?? null) ||
      !areDeviceBatteriesEqual(a.battery, b.battery)
    ) {
      return false;
    }
  }
  return true;
}

function hasOnlinePeerIdsChanged(
  devices: readonly ConnectedDevice[],
  myDeviceId: string,
  prevOnlineIds: ReadonlySet<string>
): boolean {
  let onlineCount = 0;
  for (const dev of devices) {
    if (dev?.id && dev.id !== myDeviceId) {
      if (!prevOnlineIds.has(dev.id)) return true;
      onlineCount += 1;
    }
  }
  return onlineCount !== prevOnlineIds.size;
}

export interface ApplyDeviceSnapshotDeps {
  devicesRef: { current: ConnectedDevice[] };
  setDevices: (next: ConnectedDevice[]) => void;
  replaceCachedDevices: (devices: ConnectedDevice[]) => unknown;
  flushOutboxForDevices: (devices: ConnectedDevice[]) => void;
  hasPendingOutbox: () => boolean;
  myDeviceId: string;
  prevOnlinePeerIds: ReadonlySet<string>;
}

export function applyDeviceSnapshotUpdate(
  rawDevices: ConnectedDevice[],
  deps: ApplyDeviceSnapshotDeps
): { changed: boolean; uniqueDevices: ConnectedDevice[] } {
  const uniqueDevs = deduplicateDevices(rawDevices);
  const changed = !areConnectedDevicesEqual(deps.devicesRef.current, uniqueDevs);
  if (changed) {
    deps.devicesRef.current = uniqueDevs;
    deps.setDevices(uniqueDevs);
    if (uniqueDevs.length > 0) {
      void deps.replaceCachedDevices(uniqueDevs);
    }
  }
  if (
    changed ||
    deps.hasPendingOutbox() ||
    hasOnlinePeerIdsChanged(uniqueDevs, deps.myDeviceId, deps.prevOnlinePeerIds)
  ) {
    deps.flushOutboxForDevices(uniqueDevs);
  }
  return { changed, uniqueDevices: uniqueDevs };
}

export interface ApplyRoomDirectoryDeps {
  deferredRemovalQueue: DeferredRemovalQueue | null;
  roomDirectoryRef: { current: RoomDirectoryEntry[] };
  setRoomDirectory: (next: RoomDirectoryEntry[]) => void;
}

export function applyRoomDirectoryUpdate(
  entries: RoomDirectoryEntry[],
  deps: ApplyRoomDirectoryDeps
): { changed: boolean; nextEntries: RoomDirectoryEntry[] } {
  const next = deps.deferredRemovalQueue ? deps.deferredRemovalQueue.reconcile(entries) : entries;
  if (areRoomDirectoryEntriesEqual(deps.roomDirectoryRef.current, next)) {
    return { changed: false, nextEntries: deps.roomDirectoryRef.current };
  }
  deps.roomDirectoryRef.current = next;
  deps.setRoomDirectory(next);
  return { changed: true, nextEntries: next };
}

export interface UseWebSocketOptions {
  onToast?: (toast: ToastInfo) => void;
  onChatMessage?: (message: ChatMessage) => void;
  onRoomDirectoryEntryRemoved?: (deviceId: string) => void;
  desktopNotificationsEnabled?: boolean;
}

export function useWebSocket(options?: UseWebSocketOptions) {
  const onToastRef = useRef(options?.onToast);
  useEffect(() => {
    onToastRef.current = options?.onToast;
  }, [options?.onToast]);
  const onChatMessageRef = useRef(options?.onChatMessage);
  useEffect(() => {
    onChatMessageRef.current = options?.onChatMessage;
  }, [options?.onChatMessage]);
  const onRoomDirectoryEntryRemovedRef = useRef(options?.onRoomDirectoryEntryRemoved);
  useEffect(() => {
    onRoomDirectoryEntryRemovedRef.current = options?.onRoomDirectoryEntryRemoved;
  }, [options?.onRoomDirectoryEntryRemoved]);
  const desktopNotificationsEnabledRef = useRef(Boolean(options?.desktopNotificationsEnabled));
  useEffect(() => {
    desktopNotificationsEnabledRef.current = Boolean(options?.desktopNotificationsEnabled);
  }, [options?.desktopNotificationsEnabled]);
  const [isConnected, setIsConnected] = useState(false);
  const [connectionState, setConnectionState] = useState<ConnectionState>(() =>
    typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'reconnecting'
  );
  const [lastCloseEvent, setLastCloseEvent] = useState<DisconnectInfo | null>(null);
  const [kickedInfo, setKickedInfo] = useState<KickedInfo | null>(null);
  const [reconnectAttempt, setReconnectAttempt] = useState(0);

  // Office Room PIN & Security states (never persisted in permanent localStorage)
  const [initialQueryAuth] = useState<{ pin: string; hasQueryPin: boolean; queryTicket: string }>(() => {
    try {
      const urlParams = new URLSearchParams(window.location.search);
      const urlTicket = urlParams.get('ticket');
      const urlPin = urlParams.get('pin');
      if (urlTicket) {
        const cleanUrl = window.location.pathname + (window.location.hash || '');
        window.history.replaceState({}, document.title, cleanUrl);
        return { pin: getOfficePin(), hasQueryPin: false, queryTicket: urlTicket.trim() };
      }
      if (urlPin) {
        const cleanPin = urlPin.trim();
        setOfficePinSession(cleanPin);
        const cleanUrl = window.location.pathname + (window.location.hash || '');
        window.history.replaceState({}, document.title, cleanUrl);
        return { pin: cleanPin, hasQueryPin: true, queryTicket: '' };
      }
      return { pin: getOfficePin(), hasQueryPin: false, queryTicket: '' };
    } catch {
      return { pin: '', hasQueryPin: false, queryTicket: '' };
    }
  });
  const hasHandledInitialQueryAuthRef = useRef(false);
  const [officePin, setOfficePin] = useState<string>(initialQueryAuth.pin);

  const [isOfficeLocked, setIsOfficeLocked] = useState(false);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [officeSecurityEnabled, setOfficeSecurityEnabled] = useState(false);
  const defaultRoomSettings: RoomSettings = {
    roomName: 'AirBridge Room',
    maxParticipants: 0,
    allowUploads: true,
    allowChat: true,
    allowClipboard: true,
    collisionPolicy: 'auto_suffix',
    requireReceiveReview: false,
    allowRemoteMediaControl: false,
    allowRemoteInput: false,
  };
  const [roomSettings, setRoomSettings] = useState<RoomSettings>(defaultRoomSettings);
  const [mediaState, setMediaState] = useState<RemoteMediaState | null>(null);
  const [remoteInputActivity, setRemoteInputActivity] = useState<RemoteInputActivity | null>(null);
  const lastInputErrorToastAtRef = useRef<number>(0);
  const confirmedRoomSettingsRef = useRef<RoomSettings>(defaultRoomSettings);
  const roomSettingsRequestSeqRef = useRef(0);
  const lastConfirmedRoomSettingsSeqRef = useRef(0);
  const inFlightRoomSettingsRef = useRef(0);
  const isClearingClipboardRef = useRef(false);
  const isClearingChatRef = useRef(false);
  const [roomFullInfo, setRoomFullInfo] = useState<{ maxParticipants: number; currentCount: number; message: string } | null>(null);
  const officePinRef = useRef(officePin);
  useEffect(() => {
    officePinRef.current = officePin;
  }, [officePin]);
  
  // Persistent device ID - synchronized with server-assigned signed device identity
  const [myDeviceId, setMyDeviceId] = useState<string>(() => getDeviceId());

  // Cached devices hydrated asynchronously from IndexedDB
  const [devices, setDevices] = useState<ConnectedDevice[]>([]);
  const [roomDirectory, setRoomDirectory] = useState<RoomDirectoryEntry[]>([]);
  const [pendingRoomDirectoryRemovals, setPendingRoomDirectoryRemovals] = useState<RoomDirectoryEntry[]>([]);
  const roomDirectoryRef = useRef<RoomDirectoryEntry[]>([]);
  const deferredRemovalQueueRef = useRef<DeferredRemovalQueue | null>(null);
  const toastTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastIdRef = useRef(0);
  const toastQueueRef = useRef<ToastQueueState>(createEmptyToastQueue());
  const lastAnnouncedStandardToastIdRef = useRef<number | null>(null);
  const undoTimersPausedRef = useRef(false);
  const undoTimersPinnedRef = useRef(false);

  const [serverInfo, setServerInfo] = useState<ServerInfo | null>(null);
  const serverInfoRef = useRef<ServerInfo | null>(null);
  const pendingUrlTargetsRef = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    serverInfoRef.current = serverInfo;
  }, [serverInfo]);

  // Persistent Clipboard history hydrated asynchronously from IndexedDB
  const [clipboardItems, setClipboardItems] = useState<ClipboardItem[]>([]);

  // Persistent Chat messages hydrated asynchronously from IndexedDB
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [outboxMessages, setOutboxMessages] = useState<PendingOutboxMessage[]>([]);
  const [hydratedPeerPreferences, setHydratedPeerPreferences] = useState<PeerPreference[] | null>(null);

  const hasLiveDevicesRef = useRef(false);
  const hasLiveClipboardRef = useRef(false);
  const chatClearEpochRef = useRef(0);
  const clipboardClearEpochRef = useRef(0);
  const chatMessagesRef = useRef<ChatMessage[]>([]);
  const outboxMessagesRef = useRef<PendingOutboxMessage[]>([]);
  const clipboardItemsRef = useRef<ClipboardItem[]>([]);
  const devicesRef = useRef<ConnectedDevice[]>([]);
  const inFlightDmRef = useRef<Map<string, ChatMessage>>(new Map());
  const handledRejectionsRef = useRef<Set<string>>(new Set());
  const prevOnlinePeerIdsRef = useRef<Set<string>>(new Set());
  const isOfficeLockedRef = useRef(isOfficeLocked);
  const isHostRef = useRef(Boolean(serverInfo?.isHost));
  const allowChatRef = useRef(roomSettings.allowChat);

  const [isRinging, setIsRinging] = useState(false);
  const [ringSource, setRingSource] = useState<string>('');
  const [recentUploadedFiles, setRecentUploadedFiles] = useState<UploadedFileItem[]>([]);
  const [pendingTransferReviews, setPendingTransferReviews] = useState<IncomingTransferReview[]>([]);
  const [activeToast, setActiveToast] = useState<ToastInfo | string | null>(null);
  const [undoToasts, setUndoToasts] = useState<ToastInfo[]>([]);
  const [isUndoPaused, setIsUndoPaused] = useState(false);
  const [isUndoPinned, setIsUndoPinned] = useState(false);
  const [isUndoExpiringSoon, setIsUndoExpiringSoon] = useState(false);
  const [serverRestartInfo, setServerRestartInfo] = useState<ServerRestartInfo | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttemptRef = useRef(0);
  const lockoutStateRef = useRef<'kicked' | 'room_full' | 'server_stopped' | null>(null);
  const pendingRestartRef = useRef<ServerRestartInfo | null>(null);
  const restartMigrationInFlightRef = useRef(false);
  const isManualDisconnectRef = useRef(false);
  const hasLoadedInfoRef = useRef(false);
  const infoInFlightRef = useRef<Promise<void> | null>(null);

  // Auto-detect this device
  const ua = navigator.userAgent;
  const isAndroid = /android/i.test(ua);
  const isIOS = /iphone|ipad|ipod/i.test(ua);
  const isWindows = /windows|win32|win64/i.test(ua);
  const isMac = /macintosh|mac os x/i.test(ua) && !isIOS;
  const isLinux = /linux/i.test(ua) && !isAndroid;

  let myOs: ConnectedDevice['os'] = 'Browser';
  if (isWindows) myOs = 'Windows';
  else if (isMac) myOs = 'macOS';
  else if (isAndroid) myOs = 'Android';
  else if (isIOS) myOs = 'iOS';
  else if (isLinux) myOs = 'Linux';

  const [deviceName, setDeviceName] = useState(() => getDeviceName());

  const deviceNameRef = useRef(deviceName);
  useEffect(() => {
    deviceNameRef.current = deviceName;
  }, [deviceName]);
  const myDeviceIdRef = useRef(myDeviceId);
  useEffect(() => {
    myDeviceIdRef.current = myDeviceId;
  }, [myDeviceId]);
  useEffect(() => {
    isOfficeLockedRef.current = isOfficeLocked;
  }, [isOfficeLocked]);
  useEffect(() => {
    isHostRef.current = Boolean(serverInfo?.isHost);
  }, [serverInfo?.isHost]);
  useEffect(() => {
    allowChatRef.current = roomSettings.allowChat;
  }, [roomSettings.allowChat]);
  const connectRef = useRef<() => void>(() => {});

  const flushOutboxForDevices = useCallback((liveDevices: ConnectedDevice[]) => {
    const myId = myDeviceIdRef.current;
    const onlineIds = new Set<string>();
    for (const dev of liveDevices) {
      if (dev?.id && dev.id !== myId) {
        onlineIds.add(dev.id);
      }
    }

    const prevOnline = prevOnlinePeerIdsRef.current;
    const newlyOnlineIds = new Set<string>();
    for (const id of onlineIds) {
      if (!prevOnline.has(id)) {
        newlyOnlineIds.add(id);
      }
    }
    prevOnlinePeerIdsRef.current = onlineIds;

    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || isOfficeLockedRef.current) {
      return;
    }
    if (!isHostRef.current && !allowChatRef.current) {
      return;
    }

    const currentOutbox = outboxMessagesRef.current;
    if (currentOutbox.length === 0) return;

    const toFlush = currentOutbox
      .filter((item) => {
        if (!onlineIds.has(item.targetId)) return false;
        if (item.status === 'queued') return true;
        if (item.status === 'rejected' && newlyOnlineIds.has(item.targetId)) return true;
        return false;
      })
      .sort((a, b) => a.timestamp - b.timestamp);

    if (toFlush.length === 0) return;

    const flushIds = new Set(toFlush.map((item) => item.id));
    const updatedOutbox = currentOutbox.map((item) =>
      flushIds.has(item.id)
        ? { ...item, status: 'sending' as const, errorReason: undefined }
        : item
    );
    outboxMessagesRef.current = updatedOutbox;
    setOutboxMessages(updatedOutbox);

    const failedIds = new Set<string>();
    for (const item of toFlush) {
      const payload: ChatMessage = {
        id: item.id,
        text: item.text,
        from: item.from || deviceNameRef.current,
        fromId: item.fromId || myId,
        targetId: item.targetId,
        ...(item.targetName ? { targetName: item.targetName } : {}),
        ...(item.attachments && item.attachments.length > 0 ? { attachments: item.attachments } : {}),
        timestamp: item.timestamp,
      };
      inFlightDmRef.current.set(item.id, payload);
      try {
        ws.send(JSON.stringify({ type: 'send_message', payload }));
      } catch {
        inFlightDmRef.current.delete(item.id);
        failedIds.add(item.id);
      }
    }

    if (failedIds.size > 0) {
      const revertedOutbox = outboxMessagesRef.current.map((item) =>
        failedIds.has(item.id)
          ? { ...item, status: 'queued' as const, errorReason: undefined }
          : item
      );
      outboxMessagesRef.current = revertedOutbox;
      setOutboxMessages(revertedOutbox);
      for (const item of revertedOutbox) {
        if (failedIds.has(item.id)) {
          void putOutboxMessage(item);
        }
      }
    }
  }, []);

  const prevIsOfficeLockedRef = useRef(isOfficeLocked);
  useEffect(() => {
    const wasLocked = prevIsOfficeLockedRef.current;
    prevIsOfficeLockedRef.current = isOfficeLocked;
    if (wasLocked && !isOfficeLocked && devicesRef.current.length > 0) {
      isOfficeLockedRef.current = false;
      flushOutboxForDevices(devicesRef.current);
    }
  }, [isOfficeLocked, flushOutboxForDevices]);

  // Hydrate persisted chat, clipboard, cached devices, and DM outbox asynchronously from IndexedDB
  useEffect(() => {
    let cancelled = false;
    const startChatEpoch = chatClearEpochRef.current;
    const startClipboardEpoch = clipboardClearEpochRef.current;

    hydrateHistory()
      .then(({
        chatMessages: persistedChat,
        clipboardItems: persistedClipboard,
        devices: persistedDevices,
        peerPreferences: persistedPeerPreferences,
        outboxMessages: persistedOutbox,
      }) => {
        if (cancelled) return;

        setHydratedPeerPreferences(persistedPeerPreferences);

        if (!hasLiveDevicesRef.current && persistedDevices.length > 0) {
          const clean = deduplicateDevices(persistedDevices);
          if (clean.length > 0) {
            setDevices((prev) => {
              if (hasLiveDevicesRef.current || prev.length > 0) return prev;
              devicesRef.current = clean;
              return clean;
            });
          }
        }

        if (chatClearEpochRef.current === startChatEpoch && persistedChat.length > 0) {
          setChatMessages((prev) => {
            const map = new Map<string, ChatMessage>();
            persistedChat.forEach((m) => map.set(m.id, m));
            prev.forEach((m) => map.set(m.id, m));
            const merged = Array.from(map.values()).sort((a, b) => a.timestamp - b.timestamp);
            const capped = merged.length > CHAT_HISTORY_LIMIT ? merged.slice(-CHAT_HISTORY_LIMIT) : merged;
            chatMessagesRef.current = capped;
            return capped;
          });
        }

        if (persistedOutbox.length > 0) {
          const deliveredIds = new Set<string>();
          persistedChat.forEach((m) => deliveredIds.add(m.id));
          chatMessagesRef.current.forEach((m) => deliveredIds.add(m.id));
          const map = new Map<string, PendingOutboxMessage>();
          persistedOutbox.forEach((item) => {
            if (!deliveredIds.has(item.id)) {
              map.set(item.id, item);
            }
          });
          outboxMessagesRef.current.forEach((item) => {
            if (!deliveredIds.has(item.id)) {
              map.set(item.id, item);
            }
          });
          const merged = Array.from(map.values()).sort((a, b) => a.timestamp - b.timestamp);
          outboxMessagesRef.current = merged;
          setOutboxMessages(merged);
          if (hasLiveDevicesRef.current && devicesRef.current.length > 0) {
            flushOutboxForDevices(devicesRef.current);
          }
        }

        if (
          !hasLiveClipboardRef.current &&
          clipboardClearEpochRef.current === startClipboardEpoch &&
          persistedClipboard.length > 0
        ) {
          setClipboardItems((prev) => {
            if (hasLiveClipboardRef.current) return prev;
            const map = new Map<string, ClipboardItem>();
            persistedClipboard.forEach((c) => map.set(c.id, c));
            prev.forEach((c) => map.set(c.id, c));
            const merged = Array.from(map.values());
            const capped = capClipboardItems(merged);
            clipboardItemsRef.current = capped;
            return capped;
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setHydratedPeerPreferences([]);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [flushOutboxForDevices]);

  const syncToastQueue = useCallback((nextQueue: ToastQueueState) => {
    const applyQueue = (candidate: ToastQueueState) => {
      if (toastTimeoutRef.current) {
        clearTimeout(toastTimeoutRef.current);
        toastTimeoutRef.current = null;
      }
      const now = Date.now();
      const pruned = pruneExpiredToasts(candidate, now);
      const { state: markedQueue } = markExpiringUndoToasts(pruned, now);
      toastQueueRef.current = markedQueue;
      const standardTop = getActiveStandardToastEntry(markedQueue);
      setActiveToast(standardTop ? standardTop.toast : null);
      if (standardTop && standardTop.id !== lastAnnouncedStandardToastIdRef.current) {
        lastAnnouncedStandardToastIdRef.current = standardTop.id;
        onToastRef.current?.(standardTop.toast);
      } else if (!standardTop) {
        lastAnnouncedStandardToastIdRef.current = null;
      }
      setUndoToasts(markedQueue.undo.map((entry) => entry.toast));

      if (markedQueue.undo.length === 0) {
        if (undoTimersPausedRef.current) {
          undoTimersPausedRef.current = false;
          setIsUndoPaused(false);
        }
        if (undoTimersPinnedRef.current) {
          undoTimersPinnedRef.current = false;
          setIsUndoPinned(false);
        }
        setIsUndoExpiringSoon(false);
        if (deferredRemovalQueueRef.current && deferredRemovalQueueRef.current.getPendingEntries().length === 0) {
          deferredRemovalQueueRef.current.setPinned(false);
          deferredRemovalQueueRef.current.resumeAll();
        }
      } else {
        setIsUndoExpiringSoon(isActiveUndoExpiringSoon(markedQueue, now));
      }

      const nextExpiryDelay = getNextToastTimeoutMs(markedQueue, now);
      const nextWarningDelay = getNextUndoWarningTimeoutMs(markedQueue, now);
      let nextDelay: number | null = null;
      if (nextExpiryDelay !== null && nextWarningDelay !== null) {
        nextDelay = Math.min(nextExpiryDelay, nextWarningDelay);
      } else {
        nextDelay = nextExpiryDelay ?? nextWarningDelay;
      }

      if (nextDelay !== null) {
        toastTimeoutRef.current = setTimeout(() => {
          toastTimeoutRef.current = null;
          applyQueue(toastQueueRef.current);
        }, nextDelay);
      }
    };

    applyQueue(nextQueue);
  }, []);

  const pauseStandardToastTimer = useCallback(() => {
    if (!toastQueueRef.current.standard) return;
    const pausedQueue = pauseStandardToast(toastQueueRef.current, Date.now());
    syncToastQueue(pausedQueue);
  }, [syncToastQueue]);

  const resumeStandardToastTimer = useCallback(() => {
    if (!toastQueueRef.current.standard) return;
    const resumedQueue = resumeStandardToast(toastQueueRef.current, Date.now());
    syncToastQueue(resumedQueue);
  }, [syncToastQueue]);

  const pauseUndoTimers = useCallback(() => {
    if (toastQueueRef.current.undo.length === 0) return;
    undoTimersPausedRef.current = true;
    setIsUndoPaused(true);
    setIsUndoExpiringSoon(false);
    deferredRemovalQueueRef.current?.pauseAll();
    const pausedQueue = pauseUndoToasts(toastQueueRef.current, Date.now());
    syncToastQueue(pausedQueue);
  }, [syncToastQueue]);

  const resumeUndoTimers = useCallback(() => {
    undoTimersPausedRef.current = false;
    setIsUndoPaused(false);
    deferredRemovalQueueRef.current?.resumeAll();
    if (toastQueueRef.current.undo.length === 0) return;
    const resumedQueue = resumeUndoToasts(toastQueueRef.current, Date.now());
    syncToastQueue(resumedQueue);
  }, [syncToastQueue]);

  const setUndoPinned = useCallback(
    (pinned: boolean) => {
      undoTimersPinnedRef.current = pinned;
      setIsUndoPinned(pinned);
      if (pinned) {
        setIsUndoExpiringSoon(false);
      }
      deferredRemovalQueueRef.current?.setPinned(pinned);
      if (toastQueueRef.current.undo.length === 0) return;
      const updatedQueue = setUndoToastsPinned(toastQueueRef.current, pinned, Date.now());
      syncToastQueue(updatedQueue);
    },
    [syncToastQueue]
  );

  const showToast = useCallback(
    (
      msg: string,
      type?: 'info' | 'success' | 'error' | 'warning',
      options?: ShowToastOptions
    ) => {
      const detectedType =
        type ||
        (/fail|error|denied|reject|timed out|abort/i.test(msg)
          ? 'error'
          : /success|beamed|synced|uploaded|unlocked|installed|received/i.test(msg)
            ? 'success'
            : /warning|incorrect|disconnected|caution/i.test(msg)
              ? 'warning'
              : 'info');
      toastIdRef.current += 1;
      const toastId = toastIdRef.current;
      const isUndoable = Boolean(options?.onAction);
      const durationMs =
        options?.durationMs ?? (isUndoable ? ROOM_DIRECTORY_UNDO_WINDOW_MS : 4500);
      const wrappedActions: ToastAction[] | undefined =
        options?.actions && options.actions.length > 0
          ? options.actions.map((action) => ({
              ...action,
              onClick: () => {
                if (action.dismissOnClick !== false) {
                  const remaining = dismissToastEntry(toastQueueRef.current, toastId, Date.now());
                  syncToastQueue(remaining);
                }
                action.onClick();
              },
            }))
          : undefined;
      const toastObj: ToastInfo = {
        message: msg,
        type: detectedType,
        id: toastId,
        ...(options?.lang ? { lang: options.lang } : {}),
        ...(options?.detail ? { detail: options.detail } : {}),
        ...(options?.detailTitle ? { detailTitle: options.detailTitle } : {}),
        ...(wrappedActions ? { actions: wrappedActions } : {}),
        ...(options?.actionLabel ? { actionLabel: options.actionLabel } : {}),
        ...(options?.restoreFocusTarget ? { restoreFocusTarget: options.restoreFocusTarget } : {}),
        ...(options?.dismissFocusTarget ? { dismissFocusTarget: options.dismissFocusTarget } : {}),
        onDismiss: () => {
          const remaining = dismissToastEntry(toastQueueRef.current, toastId, Date.now());
          syncToastQueue(remaining);
          options?.onDismiss?.();
        },
        ...(options?.onAction
          ? {
              onAction: () => {
                const remaining = dismissToastEntry(toastQueueRef.current, toastId, Date.now());
                syncToastQueue(remaining);
                options.onAction?.();
              },
            }
          : {}),
      };
      const now = Date.now();
      const nextQueue = pushToastEntry(
        toastQueueRef.current,
        {
          id: toastId,
          toast: toastObj,
          expiresAt: now + durationMs,
          durationMs,
          remainingMs: durationMs,
          paused: isUndoable ? undoTimersPausedRef.current : false,
          pinned: isUndoable ? undoTimersPinnedRef.current : false,
          isUndoable,
        },
        now
      );
      syncToastQueue(nextQueue);
      if (isUndoable) {
        onToastRef.current?.(toastObj);
      }
    },
    [syncToastQueue]
  );

  const applyRoomDirectory = useCallback((entries: RoomDirectoryEntry[]) => {
    applyRoomDirectoryUpdate(entries, {
      deferredRemovalQueue: deferredRemovalQueueRef.current,
      roomDirectoryRef,
      setRoomDirectory,
    });
  }, []);

  const applyDevicesSnapshot = useCallback(
    (rawDevices: ConnectedDevice[]) => {
      hasLiveDevicesRef.current = true;
      applyDeviceSnapshotUpdate(rawDevices, {
        devicesRef,
        setDevices,
        replaceCachedDevices,
        flushOutboxForDevices,
        hasPendingOutbox: () => outboxMessagesRef.current.length > 0,
        myDeviceId: myDeviceIdRef.current,
        prevOnlinePeerIds: prevOnlinePeerIdsRef.current,
      });
    },
    [flushOutboxForDevices]
  );

  const markDirectoryOffline = useCallback(() => {
    setRoomDirectory((prev) => {
      const next = markRoomDirectoryOffline(prev);
      roomDirectoryRef.current = next;
      return next;
    });
  }, []);

  const applyServerInfo = useCallback((updater: (prev: ServerInfo | null) => ServerInfo | null) => {
    setServerInfo((prev) => {
      const next = updater(prev);
      if (prev === next) return prev;
      if (prev && next) {
        try {
          if (JSON.stringify(prev) === JSON.stringify(next)) {
            return prev;
          }
        } catch {}
      }
      return next;
    });
  }, []);

  const refreshInfo = useCallback(() => {
    if (infoInFlightRef.current) return infoInFlightRef.current;

    const req = fetch(serverUrl('/api/info'), { headers: getAuthHeaders() })
      .then((res) => (res.ok ? res.json() : null))
      .then((info) => {
        if (!info) return;
        hasLoadedInfoRef.current = true;
        if (typeof info.deviceId === 'string' && info.deviceId.trim()) {
          const assignedId = info.deviceId.trim();
          setDeviceId(assignedId);
          myDeviceIdRef.current = assignedId;
          setMyDeviceId(assignedId);
        }
        if (typeof info.deviceToken === 'string' && info.deviceToken.trim()) {
          setDeviceAuthToken(info.deviceToken);
        }
        applyServerInfo(() => info);
        if (info.roomSettings && typeof info.roomSettings === 'object' && inFlightRoomSettingsRef.current === 0) {
          confirmedRoomSettingsRef.current = info.roomSettings;
          setRoomSettings((prev) => {
            try {
              if (JSON.stringify(prev) === JSON.stringify(info.roomSettings)) return prev;
            } catch {}
            return info.roomSettings;
          });
        }
        if (info.isHost) {
          setIsOfficeLocked(false);
          if (info.hostToken) {
            setHostToken(info.hostToken);
          }
        }
        if (info.officeSecurity) {
          const isSec = Boolean(info.officeSecurity.enabled);
          setOfficeSecurityEnabled(isSec);
          if (isSec && !info.isHost && info.officeSecurity.requiresAuth) {
            setIsOfficeLocked(true);
            setIsAuthenticated(false);
          } else {
            setIsOfficeLocked(false);
            setIsAuthenticated(true);
            if (isSec) {
              void ensureDownloadToken();
            }
          }
          if (info.officeSecurity.pin) {
            setOfficePin(info.officeSecurity.pin);
            setOfficePinSession(info.officeSecurity.pin);
          }
        } else {
          setIsOfficeLocked(false);
          setIsAuthenticated(true);
          setOfficeSecurityEnabled(false);
        }
      })
      .catch((e) => console.log('Info fetch error:', e))
      .finally(() => {
        infoInFlightRef.current = null;
      });

    infoInFlightRef.current = req;
    return req;
  }, [applyServerInfo]);

  const resetForServerStopping = useCallback((reason?: string) => {
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }
    const activeLocale = getActiveLocale();
    const resolvedReason =
      reason || translate(activeLocale, 'networkSettings.wsServerStopping');
    lockoutStateRef.current = 'server_stopped';
    pendingRestartRef.current = null;
    restartMigrationInFlightRef.current = false;
    setServerRestartInfo(null);
    setConnectionState('server_stopped');
    setLastCloseEvent({
      code: WS_CLOSE_SERVER_STOPPING,
      reason: resolvedReason,
      timestamp: Date.now(),
    });
    return activeLocale;
  }, []);

  const scheduleReconnect = useCallback(() => {
    const attempt = reconnectAttemptRef.current;
    const delayMs = RECONNECT_BACKOFF_MS[Math.min(attempt, RECONNECT_BACKOFF_MS.length - 1)];
    reconnectAttemptRef.current = attempt + 1;
    setReconnectAttempt(attempt + 1);
    if (!reconnectTimeoutRef.current) {
      reconnectTimeoutRef.current = setTimeout(() => {
        reconnectTimeoutRef.current = null;
        connectRef.current();
      }, delayMs);
    }
  }, []);

  const applyClipboardClear = useCallback((preservedPinned?: boolean) => {
    clipboardClearEpochRef.current += 1;
    if (preservedPinned !== false) {
      const remaining = clipboardItemsRef.current.filter((item) => item.pinned === true);
      clipboardItemsRef.current = remaining;
      setClipboardItems(remaining);
      void replaceCachedClipboard(remaining);
    } else {
      clipboardItemsRef.current = [];
      setClipboardItems([]);
      void clearClipboardHistory();
    }
  }, []);

  const connect = useCallback(() => {
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }

    if (wsRef.current && (wsRef.current.readyState === WebSocket.OPEN || wsRef.current.readyState === WebSocket.CONNECTING)) {
      return;
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setIsConnected(false);
      markDirectoryOffline();
      if (!lockoutStateRef.current) {
        setConnectionState('offline');
        setLastCloseEvent({
          code: null,
          reason: 'Browser is offline',
          timestamp: Date.now(),
        });
      }
      return;
    }

    if (!lockoutStateRef.current) {
      setConnectionState('reconnecting');
    }

    const endpoint = new URL(serverUrl('/ws'));
    endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
    const sessionToken = getSessionAuthToken();
    const hostToken = getHostToken();
    // Never place the reusable Room PIN in WebSocket URLs once a signed session or host token exists
    const pinPart = (!sessionToken && !hostToken && officePinRef.current)
      ? `&pin=${encodeURIComponent(officePinRef.current)}`
      : '';
    const hostTokenPart = hostToken ? `&hostToken=${encodeURIComponent(hostToken)}` : '';
    const wsUrl = `${endpoint}?id=${encodeURIComponent(myDeviceIdRef.current)}&name=${encodeURIComponent(deviceNameRef.current)}${pinPart}${hostTokenPart}`;

    try {
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;
      let attemptedSessionAuthOnSocket = false;
      let opened = false;

      ws.onopen = () => {
        if (wsRef.current !== ws) {
          try {
            ws.close();
          } catch {}
          return;
        }
        opened = true;
        reconnectAttemptRef.current = 0;
        setReconnectAttempt(0);
        lockoutStateRef.current = null;
        pendingRestartRef.current = null;
        restartMigrationInFlightRef.current = false;
        setServerRestartInfo(null);
        isManualDisconnectRef.current = false;
        setIsConnected(true);
        setConnectionState('connected');
        setKickedInfo(null);
        setRoomFullInfo(null);
        setLastCloseEvent(null);
        console.log('[WebSocket] Connected to AirBridge');

        // Identify this client immediately without blocking on battery telemetry
        ws.send(JSON.stringify({
          type: 'identify',
          payload: {
            id: myDeviceIdRef.current,
            name: deviceNameRef.current,
            os: myOs,
            battery: null,
          },
        }));

        // Push client battery telemetry asynchronously if the browser exposes Battery Status API
        if (typeof navigator !== 'undefined' && 'getBattery' in navigator) {
          Promise.resolve()
            .then(() => (navigator as any).getBattery())
            .then((b: any) => {
              if (!b || typeof b.level !== 'number' || !Number.isFinite(b.level)) return;
              if (ws.readyState !== WebSocket.OPEN || wsRef.current !== ws) return;
              ws.send(JSON.stringify({
                type: 'battery_update',
                payload: {
                  battery: {
                    level: Math.round(b.level * 100),
                    charging: Boolean(b.charging),
                  },
                },
              }));
            })
            .catch(() => {});
        }
      };

      ws.onmessage = (event) => {
        if (wsRef.current !== ws) return;
        try {
          const data = JSON.parse(event.data);

          switch (data.type) {
            case 'auth_required': {
              const secEnabled = Boolean(data.officeSecurity);
              if (secEnabled) {
                const activeSessionToken = getSessionAuthToken();
                if (activeSessionToken && !attemptedSessionAuthOnSocket && ws.readyState === WebSocket.OPEN) {
                  attemptedSessionAuthOnSocket = true;
                  ws.send(JSON.stringify({
                    type: 'authenticate',
                    token: activeSessionToken,
                    deviceId: myDeviceIdRef.current,
                  }));
                  break;
                }
                setIsOfficeLocked(true);
                setIsAuthenticated(false);
                setOfficeSecurityEnabled(true);
                if (!hasLoadedInfoRef.current) {
                  void refreshInfo();
                }
              } else {
                setIsOfficeLocked(false);
                setOfficeSecurityEnabled(false);
              }
              break;
            }

            case 'auth_failed': {
              setIsOfficeLocked(true);
              setIsAuthenticated(false);
              setDownloadToken('');
              setSessionAuthToken('');
              showToast(translate(getActiveLocale(), 'ws.incorrectOfficePin'), 'warning');
              break;
            }

            case 'office_security_updated': {
              const isEnabled = Boolean(data.officeSecurity?.enabled);
              setOfficeSecurityEnabled(isEnabled);
              setDownloadToken('');
              if (data.reauthenticate) {
                setSessionAuthToken('');
              }
              if (data.officeSecurity?.pin) {
                setOfficePin(data.officeSecurity.pin);
                setOfficePinSession(data.officeSecurity.pin);
              } else if (!isEnabled) {
                setOfficePin('');
                setOfficePinSession('');
              }
              if (!isEnabled) {
                isOfficeLockedRef.current = false;
                setIsOfficeLocked(false);
                if (hasLiveDevicesRef.current && devicesRef.current.length > 0) {
                  flushOutboxForDevices(devicesRef.current);
                }
              } else {
                void ensureDownloadToken();
              }
              setServerInfo((prev) => prev ? {
                ...prev,
                officeSecurity: {
                  ...prev.officeSecurity,
                  enabled: isEnabled,
                  pin: data.officeSecurity?.pin,
                  requireApproval: Boolean(data.officeSecurity?.requireApproval),
                  requiresAuth: isEnabled,
                  isPendingApproval: false,
                },
                pendingApprovalRequests: isEnabled ? prev.pendingApprovalRequests : [],
              } : prev);
              break;
            }

            case 'room_settings_updated': {
              const nextDownloadsDir = typeof data.downloadsDir === 'string' && data.downloadsDir.trim()
                ? data.downloadsDir.trim()
                : null;
              if (data.roomSettings && typeof data.roomSettings === 'object') {
                const prevAllowChat = allowChatRef.current;
                const nextAllowChat = data.roomSettings.allowChat !== false;
                confirmedRoomSettingsRef.current = data.roomSettings;
                if (inFlightRoomSettingsRef.current === 0) {
                  allowChatRef.current = nextAllowChat;
                  setRoomSettings(data.roomSettings);
                }
                setServerInfo((prev) => prev ? {
                  ...prev,
                  roomSettings: data.roomSettings,
                  ...(nextDownloadsDir ? { downloadsDir: nextDownloadsDir } : {}),
                } : prev);
                if (!prevAllowChat && nextAllowChat && hasLiveDevicesRef.current && devicesRef.current.length > 0) {
                  flushOutboxForDevices(devicesRef.current);
                }
                if (data.roomSettings.allowRemoteMediaControl === false) {
                  setMediaState((prev) => (prev ? { ...prev, enabled: false } : prev));
                }
                if (data.roomSettings.allowRemoteInput === false) {
                  setRemoteInputActivity(null);
                }
              } else if (nextDownloadsDir) {
                setServerInfo((prev) => prev ? { ...prev, downloadsDir: nextDownloadsDir } : prev);
              }
              break;
            }

            case 'host_clipboard_policy_updated': {
              const rawPolicy =
                data.hostClipboardSync && typeof data.hostClipboardSync === 'object'
                  ? (data.hostClipboardSync as Record<string, unknown>)
                  : (data as Record<string, unknown>);
              if (
                typeof rawPolicy.paused === 'boolean' ||
                typeof rawPolicy.excludePasswords === 'boolean'
              ) {
                setServerInfo((prev) => {
                  if (!prev || !prev.isHost) return prev;
                  const prevPolicy = prev.hostClipboardSync ?? {
                    paused: false,
                    excludePasswords: true,
                  };
                  return {
                    ...prev,
                    hostClipboardSync: {
                      paused:
                        typeof rawPolicy.paused === 'boolean'
                          ? rawPolicy.paused
                          : prevPolicy.paused,
                      excludePasswords:
                        typeof rawPolicy.excludePasswords === 'boolean'
                          ? rawPolicy.excludePasswords
                          : prevPolicy.excludePasswords,
                    },
                  };
                });
              }
              break;
            }

            case 'network_settings_updated': {
              setServerInfo((prev) => prev ? {
                ...prev,
                ...(typeof data.primaryIp === 'string' && data.primaryIp ? { primaryIp: data.primaryIp } : {}),
                ...(Array.isArray(data.allIps) ? { allIps: data.allIps } : {}),
                ...(typeof data.url === 'string' && data.url ? { url: data.url } : {}),
                ...(typeof data.httpsUrl === 'string' ? { httpsUrl: data.httpsUrl } : {}),
              } : prev);
              break;
            }

            case 'server_restarting': {
              if (reconnectTimeoutRef.current) {
                clearTimeout(reconnectTimeoutRef.current);
                reconnectTimeoutRef.current = null;
              }
              const activeLocale = getActiveLocale();
              const resolved = resolveRestartTarget(window.location, {
                httpPort: data.httpPort,
                httpsPort: data.httpsPort,
                httpsEnabled: Boolean(data.httpsEnabled),
              });
              const info: ServerRestartInfo = {
                ...resolved,
                manualFallback: false,
                timestamp: Date.now(),
              };
              pendingRestartRef.current = info;
              setServerRestartInfo(info);
              setConnectionState('restarting');
              showToast(
                resolved.isHttpsTarget && resolved.httpsPort
                  ? translate(activeLocale, 'networkSettings.wsServerRestartingHttps', {
                      httpPort: resolved.httpPort,
                      httpsPort: resolved.httpsPort,
                    })
                  : translate(activeLocale, 'networkSettings.wsServerRestarting', {
                      httpPort: resolved.httpPort,
                    }),
                'warning'
              );
              if (!resolved.isSameOrigin && !restartMigrationInFlightRef.current) {
                restartMigrationInFlightRef.current = true;
                if (resolved.isHttpsTarget) {
                  void probeTargetOriginReachable(resolved.targetOrigin, {
                    timeoutMs: 1800,
                    intervalMs: 250,
                  }).then((reachable) => {
                    if (reachable) {
                      window.location.assign(resolved.targetUrl);
                    } else {
                      const fallbackInfo: ServerRestartInfo = {
                        ...info,
                        manualFallback: true,
                      };
                      pendingRestartRef.current = fallbackInfo;
                      setServerRestartInfo(fallbackInfo);
                      restartMigrationInFlightRef.current = false;
                    }
                  });
                } else {
                  window.location.assign(resolved.targetUrl);
                }
              }
              break;
            }

            case 'server_stopping': {
              const reason =
                typeof data.reason === 'string' && data.reason && data.reason !== 'host_request'
                  ? data.reason
                  : undefined;
              const activeLocale = resetForServerStopping(reason);
              showToast(translate(activeLocale, 'networkSettings.wsServerStopping'), 'warning');
              break;
            }

            case 'room_full': {
              const reason = data.message || 'Room is full';
              lockoutStateRef.current = 'room_full';
              setConnectionState('room_full');
              setLastCloseEvent({ code: 4003, reason, timestamp: Date.now() });
              setRoomFullInfo({
                maxParticipants: Number(data.maxParticipants) || 0,
                currentCount: Number(data.currentCount) || 0,
                message: reason,
              });
              showToast(reason, 'error', { lang: getFallbackLang(getActiveLocale(), true) });
              break;
            }

            case 'device_kicked': {
              const reason = data.message || 'Removed from room by host';
              lockoutStateRef.current = 'kicked';
              setConnectionState('kicked');
              setKickedInfo({ message: reason, timestamp: Date.now() });
              setLastCloseEvent({ code: 4004, reason, timestamp: Date.now() });
              showToast(reason, 'warning', { lang: getFallbackLang(getActiveLocale(), true) });
              break;
            }

            case 'disk_space_updated': {
              if (
                typeof data.freeDiskBytes === 'number' &&
                Number.isFinite(data.freeDiskBytes) &&
                typeof data.availableUploadBytes === 'number' &&
                Number.isFinite(data.availableUploadBytes)
              ) {
                applyServerInfo((prev) => prev ? {
                  ...prev,
                  freeDiskBytes: data.freeDiskBytes,
                  availableUploadBytes: data.availableUploadBytes,
                } : prev);
              }
              break;
            }

            case 'init': {
              hasLoadedInfoRef.current = true;
              setRoomFullInfo(null);
              if (typeof data.clientId === 'string' && data.clientId.trim()) {
                const assignedId = data.clientId.trim();
                setDeviceId(assignedId);
                myDeviceIdRef.current = assignedId;
                setMyDeviceId(assignedId);
              }
              const incomingDeviceToken =
                typeof data.deviceToken === 'string' && data.deviceToken.trim()
                  ? data.deviceToken.trim()
                  : typeof data.serverInfo?.deviceToken === 'string' && data.serverInfo.deviceToken.trim()
                    ? data.serverInfo.deviceToken.trim()
                    : '';
              if (incomingDeviceToken) {
                setDeviceAuthToken(incomingDeviceToken);
              }
              if (data.roomSettings && typeof data.roomSettings === 'object') {
                confirmedRoomSettingsRef.current = data.roomSettings;
                allowChatRef.current = data.roomSettings.allowChat !== false;
                setRoomSettings(data.roomSettings);
              }
              const secEnabled = Boolean(data.officeSecurity?.enabled);
              setOfficeSecurityEnabled(secEnabled);
              if (!secEnabled || data.isHost) {
                isOfficeLockedRef.current = false;
                setIsOfficeLocked(false);
              }
              if (typeof data.isHost === 'boolean') {
                isHostRef.current = data.isHost;
              }
              setIsAuthenticated(true);
              const initHostToken =
                typeof data.hostToken === 'string' && data.hostToken
                  ? data.hostToken
                  : typeof data.serverInfo?.hostToken === 'string' && data.serverInfo.hostToken
                    ? data.serverInfo.hostToken
                    : '';
              if (data.isHost && initHostToken) {
                setHostToken(initHostToken);
              }
              if (data.officeSecurity) {
                if (data.officeSecurity.pin) {
                  setOfficePin(data.officeSecurity.pin);
                  setOfficePinSession(data.officeSecurity.pin);
                }
                if (data.officeSecurity.enabled) {
                  void ensureDownloadToken();
                }
              }
              if (data.devices && Array.isArray(data.devices)) {
                applyDevicesSnapshot(data.devices as ConnectedDevice[]);
              }
              if (Array.isArray(data.roomDirectory)) {
                applyRoomDirectory(data.roomDirectory as RoomDirectoryEntry[]);
              }
              // Merge server chat history with local messages
              if (data.chatHistory && Array.isArray(data.chatHistory)) {
                const serverChat: ChatMessage[] = data.chatHistory;
                setChatMessages((prev) => {
                  const map = new Map<string, ChatMessage>();
                  serverChat.forEach((m: ChatMessage) => map.set(m.id, m));
                  prev.forEach((m: ChatMessage) => map.set(m.id, m));
                  const merged = Array.from(map.values()).sort((a, b) => a.timestamp - b.timestamp);
                  const capped = merged.length > CHAT_HISTORY_LIMIT ? merged.slice(-CHAT_HISTORY_LIMIT) : merged;
                  chatMessagesRef.current = capped;
                  return capped;
                });
                void putChatMessages(serverChat);
              }
              // Replace local clipboard cache with authoritative server clipboard history
              if (data.clipboardHistory && Array.isArray(data.clipboardHistory)) {
                hasLiveClipboardRef.current = true;
                const serverClipboard: ClipboardItem[] = capClipboardItems(
                  data.clipboardHistory as ClipboardItem[]
                );
                clipboardItemsRef.current = serverClipboard;
                setClipboardItems(serverClipboard);
                void replaceCachedClipboard(serverClipboard);
              }
              if (data.serverInfo) {
                const incomingApprovedDevices = Array.isArray(data.approvedDevices)
                  ? data.approvedDevices
                  : Array.isArray(data.serverInfo.approvedDevices)
                    ? data.serverInfo.approvedDevices
                    : undefined;
                const incomingPendingApprovals = Array.isArray(data.pendingApprovalRequests)
                  ? data.pendingApprovalRequests
                  : Array.isArray(data.serverInfo.pendingApprovalRequests)
                    ? data.serverInfo.pendingApprovalRequests
                    : undefined;
                applyServerInfo((prev) => ({
                  ...prev,
                  ...data.serverInfo,
                  isHost: typeof data.isHost === 'boolean' ? data.isHost : (data.serverInfo.isHost ?? prev?.isHost),
                  ...(data.roomSettings && typeof data.roomSettings === 'object' ? { roomSettings: data.roomSettings } : {}),
                  ...(data.officeSecurity && typeof data.officeSecurity === 'object' ? { officeSecurity: data.officeSecurity } : {}),
                  approvedDevices: incomingApprovedDevices,
                  pendingApprovalRequests: incomingPendingApprovals,
                } as ServerInfo));
              }
              break;
            }

            case 'devices_update': {
              if (data.devices && Array.isArray(data.devices)) {
                applyDevicesSnapshot(data.devices as ConnectedDevice[]);
              }
              if (Array.isArray(data.roomDirectory)) {
                applyRoomDirectory(data.roomDirectory as RoomDirectoryEntry[]);
              }
              break;
            }

            case 'clipboard_sync': {
              const incoming: ClipboardItem = data.payload;
              hasLiveClipboardRef.current = true;
              const isClipDup = (c: ClipboardItem, next: ClipboardItem) => {
                if (c.id === next.id) return true;
                if (Math.abs(c.timestamp - next.timestamp) >= 2000) return false;
                if (c.kind === 'image' || next.kind === 'image') {
                  return Boolean(
                    c.kind === 'image' &&
                    next.kind === 'image' &&
                    ((c.sha256 && next.sha256 && c.sha256 === next.sha256) ||
                      (c.imageId && next.imageId && c.imageId === next.imageId))
                  );
                }
                return c.text === next.text;
              };
              const isDuplicate = clipboardItemsRef.current.some((c) => isClipDup(c, incoming));
              if (isDuplicate) {
                break;
              }
              const autoSync = (() => {
                try {
                  return localStorage.getItem('airbridge_auto_clip') !== 'false';
                } catch {
                  return true;
                }
              })();
              if (
                autoSync &&
                incoming.kind !== 'image' &&
                incoming.text &&
                document.visibilityState === 'visible' &&
                navigator.clipboard?.writeText
              ) {
                navigator.clipboard.writeText(incoming.text).catch(() => {});
              }
              showToast(
                translate(
                  getActiveLocale(),
                  incoming.kind === 'image' ? 'ws.syncedImageFrom' : 'ws.syncedClipboardFrom',
                  { from: incoming.from }
                ),
                'success'
              );
              clipboardItemsRef.current = capClipboardItems([incoming, ...clipboardItemsRef.current]);
              setClipboardItems((prev) => {
                if (prev.some((c) => isClipDup(c, incoming))) {
                  return prev;
                }
                const next = capClipboardItems([incoming, ...prev]);
                clipboardItemsRef.current = next;
                return next;
              });
              void putClipboardItem(incoming);
              break;
            }

            case 'files_uploaded': {
              const files: UploadedFileItem[] = data.files || [];
              const senderDeviceId = typeof data.senderDeviceId === 'string' && data.senderDeviceId.trim()
                ? data.senderDeviceId.trim()
                : null;
              const hasServerSelfFlag = typeof data.isSelfUpload === 'boolean' || Boolean(senderDeviceId);
              const isSelfUpload = Boolean(data.isSelfUpload) || Boolean(senderDeviceId && senderDeviceId === myDeviceIdRef.current);
              setRecentUploadedFiles((prev) => [...files, ...prev].slice(0, RECENT_UPLOADED_FILES_LIMIT));
              const detail: FilesArrivedEventDetail = {
                files,
                sender: data.sender,
                senderDeviceId,
                isSelfUpload,
              };
              window.dispatchEvent(new CustomEvent<FilesArrivedEventDetail>('airbridge_files_arrived', { detail }));
              // Zero sound on file uploading / receiving
              const isFromOtherPeer = hasServerSelfFlag
                ? !isSelfUpload
                : Boolean(data.sender && data.sender.toLowerCase() !== deviceNameRef.current.toLowerCase());
              if (isFromOtherPeer && data.sender) {
                showToast(
                  translate(
                    getActiveLocale(),
                    files.length === 1 ? 'ws.receivedFilesFromOne' : 'ws.receivedFilesFromMany',
                    { count: files.length, sender: data.sender }
                  ),
                  'success'
                );
                notifyIfHidden({
                  enabled: desktopNotificationsEnabledRef.current,
                  title: `Files received from ${data.sender}`,
                  body: `${files.length} ${files.length === 1 ? 'file' : 'files'} received`,
                  tag: `airbridge-files-uploaded-${senderDeviceId || data.sender}`,
                });
              }
              break;
            }

            case 'vault_changed': {
              const affectedFolders: string[] | undefined = Array.isArray(data.affectedFolders)
                ? data.affectedFolders.filter((name: unknown): name is string => typeof name === 'string' && name.length > 0)
                : undefined;
              const fullRefresh = typeof data.fullRefresh === 'boolean' ? data.fullRefresh : undefined;
              if (typeof data.downloadsDir === 'string' && data.downloadsDir.trim()) {
                const updatedDir = data.downloadsDir.trim();
                setServerInfo((prev) => prev ? { ...prev, downloadsDir: updatedDir } : prev);
              }
              window.dispatchEvent(
                new CustomEvent('airbridge_vault_changed', {
                  detail: { affectedFolders, fullRefresh },
                })
              );
              break;
            }

            case 'files_renamed': {
              window.dispatchEvent(
                new CustomEvent('airbridge_vault_changed', {
                  detail: { fullRefresh: true },
                })
              );
              break;
            }

            case 'share_links_updated': {
              window.dispatchEvent(
                new CustomEvent('airbridge_share_links_updated', {
                  detail: {
                    action: typeof data.action === 'string' ? data.action : undefined,
                    id: typeof data.id === 'string' ? data.id : undefined,
                    path: typeof data.path === 'string' ? data.path : undefined,
                    downloadCount: typeof data.downloadCount === 'number' ? data.downloadCount : undefined,
                  },
                })
              );
              if (data.pendingRequest && typeof data.pendingRequest === 'object') {
                const req = data.pendingRequest as {
                  requestId?: unknown;
                  deviceLabel?: unknown;
                  action?: unknown;
                  summary?: unknown;
                };
                const deviceLabel = typeof req.deviceLabel === 'string' && req.deviceLabel.trim()
                  ? req.deviceLabel.trim()
                  : 'Guest Device';
                const summary = typeof req.summary === 'string' && req.summary.trim()
                  ? req.summary.trim()
                  : req.action === 'upload'
                    ? 'upload files'
                    : 'download files';
                const requestId = typeof req.requestId === 'string' && req.requestId.trim()
                  ? req.requestId.trim()
                  : typeof data.id === 'string'
                    ? data.id
                    : 'link';
                notifyIfHidden({
                  enabled: desktopNotificationsEnabledRef.current,
                  title: 'Share link approval requested',
                  body: `${deviceLabel}: ${summary}`,
                  tag: `airbridge-share-request-${requestId}`,
                });
              }
              break;
            }

            case 'file_deleted': {
              const deletedFilename = data.filename;
              if (deletedFilename) {
                setRecentUploadedFiles((prev) => prev.filter((f) => f.name !== deletedFilename));
                window.dispatchEvent(new CustomEvent('airbridge_file_deleted', { detail: { filename: deletedFilename } }));
              }
              break;
            }

            case 'files_deleted': {
              const deletedFilenames: string[] = Array.isArray(data.filenames)
                ? data.filenames.filter((name: unknown): name is string => typeof name === 'string' && name.length > 0)
                : [];
              if (deletedFilenames.length > 0) {
                const deletedSet = new Set(deletedFilenames);
                setRecentUploadedFiles((prev) => prev.filter((f) => !deletedSet.has(f.name)));
                window.dispatchEvent(new CustomEvent('airbridge_file_deleted', { detail: { filenames: deletedFilenames } }));
              }
              break;
            }

            case 'ring_device': {
              const myRingOs = resolveRingDeviceOs({ isAndroid, isIOS, isMac });
              if (
                shouldRingCurrentDevice({
                  target: typeof data.target === 'string' ? data.target : null,
                  targetDeviceId:
                    typeof data.targetDeviceId === 'string' ? data.targetDeviceId : null,
                  myDeviceId: myDeviceIdRef.current,
                  myRingOs,
                })
              ) {
                setIsRinging(true);
                setRingSource(data.from || 'Remote Device');
                SoundEffects.startRinging();
              }
              break;
            }

            case 'open_url_request': {
              void import('../utils/urlHandoff').then(({ handleIncomingOpenUrlRequest }) => {
                handleIncomingOpenUrlRequest({
                  data,
                  myDeviceId: myDeviceIdRef.current,
                  devices: devicesRef.current,
                  getActiveLocale,
                  getServerInfo: () => serverInfoRef.current,
                  showToast,
                });
              });
              break;
            }

            case 'open_url_sent': {
              void import('../utils/urlHandoff').then(({ handleOpenUrlSent }) => {
                handleOpenUrlSent(
                  data,
                  pendingUrlTargetsRef.current,
                  devicesRef.current,
                  getActiveLocale(),
                  showToast
                );
              });
              break;
            }

            case 'open_url_error': {
              void import('../utils/urlHandoff').then(({ handleOpenUrlError }) => {
                handleOpenUrlError(
                  data,
                  pendingUrlTargetsRef.current,
                  getActiveLocale(),
                  showToast
                );
              });
              break;
            }

            case 'media_state_update': {
              const normalized = normalizeRemoteMediaState(data.payload ?? data);
              if (normalized) {
                setMediaState(normalized);
              }
              break;
            }

            case 'media_error': {
              const errKey = resolveMediaErrorTranslationKey(data);
              showToast(translate(getActiveLocale(), errKey), 'error');
              if (
                data.code === 'PERMISSION_DENIED' ||
                data.reason === 'disabled_by_host'
              ) {
                setMediaState((prev) => (prev ? { ...prev, enabled: false } : prev));
              }
              break;
            }

            case 'remote_input_activity': {
              setRemoteInputActivity(
                data.active
                  ? {
                      active: true,
                      deviceName: typeof data.deviceName === 'string' ? data.deviceName : undefined,
                      timestamp: typeof data.timestamp === 'number' ? data.timestamp : Date.now(),
                    }
                  : null
              );
              break;
            }

            case 'input_error': {
              const now = Date.now();
              if (now - lastInputErrorToastAtRef.current >= 1500) {
                lastInputErrorToastAtRef.current = now;
                const errorPayload = {
                  code: typeof data.code === 'string' ? data.code : undefined,
                  reason: typeof data.reason === 'string' ? data.reason : undefined,
                  message: typeof data.message === 'string' ? data.message : undefined,
                };
                void import('../utils/remoteInput').then(({ resolveInputErrorTranslationKey }) => {
                  showToast(
                    translate(getActiveLocale(), resolveInputErrorTranslationKey(errorPayload)),
                    'error'
                  );
                });
              }
              break;
            }

            case 'direct_signal':
            case 'direct_signal_error':
            case 'direct_pipe_offer':
            case 'direct_pipe_declined':
            case 'direct_pipe_progress':
            case 'direct_pipe_done':
            case 'direct_pipe_error': {
              window.dispatchEvent(new CustomEvent('airbridge_direct_event', { detail: data }));
              break;
            }

            case 'toast': {
              if (
                typeof data.rejectedMessageId === 'string' &&
                handledRejectionsRef.current.has(data.rejectedMessageId)
              ) {
                handledRejectionsRef.current.delete(data.rejectedMessageId);
                break;
              }
              if (data.message) {
                showToast(data.message, data.toastType === 'error' ? 'error' : 'info', {
                  lang: getFallbackLang(getActiveLocale(), true),
                });
              }
              break;
            }

            case 'device_approval_requested': {
              if (data.device) {
                setServerInfo((prev) => {
                  if (!prev) return null;
                  const currentPending = prev.pendingApprovalRequests || [];
                  if (currentPending.some(r => r.id === data.device.id)) return prev;
                  return {
                    ...prev,
                    pendingApprovalRequests: [...currentPending, data.device],
                  };
                });
                showToast(
                  translate(getActiveLocale(), 'ws.accessRequestedBy', { name: data.device.name }),
                  'info'
                );
                if (
                  shouldNotifyPeerEvent({
                    myDeviceId: myDeviceIdRef.current,
                    senderDeviceId: typeof data.device.id === 'string' ? data.device.id : null,
                  })
                ) {
                  notifyIfHidden({
                    enabled: desktopNotificationsEnabledRef.current,
                    title: 'Device approval requested',
                    body: `${data.device.name || 'A device'} requested access to AirBridge`,
                    tag: `airbridge-device-approval-${data.device.id || 'pending'}`,
                  });
                }
              }
              break;
            }

            case 'pairing_credential_consumed': {
              const kind = data.kind === 'code' || data.kind === 'ticket' ? data.kind : null;
              if (kind && isHostRef.current) {
                const detail: PairingCredentialConsumedDetail = {
                  kind,
                  ...(typeof data.deviceName === 'string' && data.deviceName.trim()
                    ? { deviceName: data.deviceName.trim() }
                    : {}),
                  ...(typeof data.consumedAt === 'number' && Number.isFinite(data.consumedAt)
                    ? { consumedAt: data.consumedAt }
                    : {}),
                };
                window.dispatchEvent(
                  new CustomEvent<PairingCredentialConsumedDetail>(
                    PAIRING_CREDENTIAL_CONSUMED_EVENT,
                    { detail }
                  )
                );
              }
              break;
            }

            case 'incoming_transfer_review': {
              if (data.session && typeof data.session.sessionId === 'string') {
                const incoming = data.session as IncomingTransferReview;
                setPendingTransferReviews((prev) => {
                  if (prev.some((item) => item.sessionId === incoming.sessionId)) return prev;
                  return [...prev, incoming];
                });
                try { SoundEffects.playReceive(); } catch {}
                if (
                  shouldNotifyPeerEvent({
                    myDeviceId: myDeviceIdRef.current,
                    senderDeviceId: incoming.senderDeviceId ?? null,
                  })
                ) {
                  const fileCount = Array.isArray(incoming.files) ? incoming.files.length : 0;
                  notifyIfHidden({
                    enabled: desktopNotificationsEnabledRef.current,
                    title: `Incoming transfer from ${incoming.sender || 'Peer'}`,
                    body: fileCount > 0
                      ? `${fileCount} ${fileCount === 1 ? 'file' : 'files'} waiting for review`
                      : 'Transfer waiting for review',
                    tag: `airbridge-transfer-review-${incoming.sessionId}`,
                  });
                }
              }
              break;
            }

            case 'incoming_transfer_review_resolved': {
              if (typeof data.sessionId === 'string') {
                const resolvedId = data.sessionId;
                setPendingTransferReviews((prev) => prev.filter((item) => item.sessionId !== resolvedId));
              }
              break;
            }

            case 'device_approval_resolved': {
              if (data.deviceId) {
                setServerInfo((prev) => {
                  if (!prev) return null;
                  return {
                    ...prev,
                    pendingApprovalRequests: (prev.pendingApprovalRequests || []).filter(r => r.id !== data.deviceId),
                    approvedDevices: data.approved
                      ? [...(prev.approvedDevices || []).filter(id => id !== data.deviceId), data.deviceId]
                      : (prev.approvedDevices || []).filter(id => id !== data.deviceId),
                  };
                });
                if (data.deviceId === myDeviceIdRef.current) {
                  if (data.approved) {
                    isOfficeLockedRef.current = false;
                    setIsOfficeLocked(false);
                    setIsAuthenticated(true);
                    void ensureDownloadToken();
                    if (hasLiveDevicesRef.current && devicesRef.current.length > 0) {
                      flushOutboxForDevices(devicesRef.current);
                    }
                    showToast(translate(getActiveLocale(), 'officeLock.hostApproved'), 'success');
                  } else {
                    isOfficeLockedRef.current = true;
                    setIsOfficeLocked(true);
                    setIsAuthenticated(false);
                    setDownloadToken('');
                    showToast(translate(getActiveLocale(), 'ws.hostDeniedAccess'), 'error');
                  }
                }
              }
              break;
            }

            case 'device_revoked': {
              if (data.deviceId) {
                setServerInfo((prev) => {
                  if (!prev) return null;
                  return {
                    ...prev,
                    approvedDevices: (prev.approvedDevices || []).filter(id => id !== data.deviceId),
                  };
                });
                if (data.deviceId === myDeviceIdRef.current) {
                  setIsOfficeLocked(true);
                  setIsAuthenticated(false);
                  showToast(translate(getActiveLocale(), 'ws.accessRevokedByHost'), 'warning');
                }
              }
              break;
            }

            case 'chat_message_rejected': {
              const rejectedId = typeof data.id === 'string' ? data.id.trim() : '';
              const targetId = typeof data.targetId === 'string' ? data.targetId.trim() : '';
              const reason = typeof data.reason === 'string' ? data.reason.trim() : 'peer_offline';
              if (!rejectedId) break;

              const inFlight = inFlightDmRef.current.get(rejectedId);
              inFlightDmRef.current.delete(rejectedId);

              const existingOutbox = outboxMessagesRef.current.find((m) => m.id === rejectedId);
              const resolvedTargetId = targetId || existingOutbox?.targetId || inFlight?.targetId || '';
              if (!resolvedTargetId) break;

              const resolvedTargetName =
                (typeof data.targetName === 'string' && data.targetName.trim()) ||
                existingOutbox?.targetName ||
                (typeof inFlight?.targetName === 'string' ? inFlight.targetName : undefined);

              const resolvedAttachments = sanitizeChatAttachments(
                existingOutbox?.attachments ?? inFlight?.attachments
              );

              const rejectedEntry: PendingOutboxMessage = existingOutbox
                ? {
                    ...existingOutbox,
                    ...(resolvedTargetName ? { targetName: resolvedTargetName } : {}),
                    ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
                    status: 'rejected',
                    errorReason: reason,
                  }
                : {
                    id: rejectedId,
                    text: inFlight?.text || '',
                    from: inFlight?.from || deviceNameRef.current,
                    fromId: inFlight?.fromId || myDeviceIdRef.current,
                    targetId: resolvedTargetId,
                    ...(resolvedTargetName ? { targetName: resolvedTargetName } : {}),
                    ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
                    timestamp: inFlight?.timestamp || Date.now(),
                    status: 'rejected',
                    errorReason: reason,
                  };

              if (!rejectedEntry.text && !rejectedEntry.attachments?.length) break;

              const currentPeerCount = outboxMessagesRef.current.filter(
                (m) => m.targetId === resolvedTargetId && m.id !== rejectedId
              ).length;
              if (currentPeerCount >= OUTBOX_LIMIT_PER_PEER && !existingOutbox) {
                showToast(translate(getActiveLocale(), 'ws.outboxFullForPeer'), 'error');
                break;
              }

              handledRejectionsRef.current.add(rejectedId);
              const nextOutbox = [
                ...outboxMessagesRef.current.filter((m) => m.id !== rejectedId),
                rejectedEntry,
              ].sort((a, b) => a.timestamp - b.timestamp);
              outboxMessagesRef.current = nextOutbox;
              setOutboxMessages(nextOutbox);
              void putOutboxMessage(rejectedEntry);
              break;
            }

            case 'chat_message': {
              const incoming: ChatMessage = data.payload;
              inFlightDmRef.current.delete(incoming.id);
              if (outboxMessagesRef.current.some((m) => m.id === incoming.id)) {
                const remainingOutbox = outboxMessagesRef.current.filter((m) => m.id !== incoming.id);
                outboxMessagesRef.current = remainingOutbox;
                setOutboxMessages(remainingOutbox);
                void deleteOutboxMessage(incoming.id);
              }
              if (chatMessagesRef.current.some((m) => m.id === incoming.id)) {
                break;
              }
              const nextRef = [...chatMessagesRef.current, incoming];
              chatMessagesRef.current = nextRef.length > CHAT_HISTORY_LIMIT ? nextRef.slice(-CHAT_HISTORY_LIMIT) : nextRef;
              setChatMessages((prev) => {
                if (prev.some((m) => m.id === incoming.id)) {
                  return prev;
                }
                const next = [...prev, incoming];
                const capped = next.length > CHAT_HISTORY_LIMIT ? next.slice(-CHAT_HISTORY_LIMIT) : next;
                chatMessagesRef.current = capped;
                return capped;
              });
              void putChatMessage(incoming);
              onChatMessageRef.current?.(incoming);
              if (
                shouldNotifyPeerEvent({
                  myDeviceId: myDeviceIdRef.current,
                  senderDeviceId: incoming.fromId,
                })
              ) {
                const fallbackAttachmentPreview =
                  Array.isArray(incoming.attachments) && incoming.attachments.length > 0
                    ? incoming.attachments.length === 1
                      ? `Sent ${incoming.attachments[0].name}`
                      : `Sent ${incoming.attachments.length} files`
                    : '';
                const rawPreview = incoming.text || fallbackAttachmentPreview;
                const preview = rawPreview.length > 120
                  ? `${rawPreview.slice(0, 117)}...`
                  : rawPreview;
                notifyIfHidden({
                  enabled: desktopNotificationsEnabledRef.current,
                  title: `New message from ${incoming.from || 'Peer'}`,
                  body: preview,
                  tag: `airbridge-chat-${incoming.fromId || incoming.id}`,
                });
              }
              break;
            }

            case 'chat_cleared': {
              chatClearEpochRef.current += 1;
              if (data.scope === 'broadcast') {
                const remaining = chatMessagesRef.current.filter(
                  (m) => typeof m.targetId === 'string' && m.targetId.trim().length > 0
                );
                chatMessagesRef.current = remaining;
                setChatMessages(remaining);
                void clearBroadcastChatHistory();
              } else {
                chatMessagesRef.current = [];
                setChatMessages([]);
                void clearChatHistory();
              }
              showToast(translate(getActiveLocale(), 'ws.chatHistoryCleared'), 'info');
              break;
            }

            case 'clipboard_pin': {
              const targetId =
                typeof data.id === 'string'
                  ? data.id
                  : data.item && typeof data.item.id === 'string'
                    ? data.item.id
                    : '';
              if (targetId) {
                const nextPinned = Boolean(data.pinned ?? data.item?.pinned);
                const nextPinnedAt =
                  nextPinned && typeof (data.pinnedAt ?? data.item?.pinnedAt) === 'number'
                    ? Number(data.pinnedAt ?? data.item?.pinnedAt)
                    : undefined;
                const existing = clipboardItemsRef.current.find((item) => item.id === targetId);
                let updatedItem: ClipboardItem | null = null;
                let next: ClipboardItem[];
                if (existing) {
                  updatedItem = {
                    ...existing,
                    pinned: nextPinned,
                    ...(nextPinned && nextPinnedAt !== undefined ? { pinnedAt: nextPinnedAt } : {}),
                  };
                  if (!nextPinned) {
                    delete updatedItem.pinnedAt;
                  }
                  next = capClipboardItems(
                    clipboardItemsRef.current.map((item) =>
                      item.id === targetId ? updatedItem! : item
                    )
                  );
                } else if (data.item && typeof data.item === 'object') {
                  updatedItem = data.item as ClipboardItem;
                  next = capClipboardItems([updatedItem, ...clipboardItemsRef.current]);
                } else {
                  next = clipboardItemsRef.current;
                }
                clipboardItemsRef.current = next;
                setClipboardItems(next);
                if (updatedItem) {
                  void putClipboardItem(updatedItem);
                }
              }
              break;
            }

            case 'clipboard_delete': {
              const deletedId =
                typeof data.id === 'string'
                  ? data.id
                  : data.payload && typeof data.payload.id === 'string'
                    ? data.payload.id
                    : '';
              if (deletedId) {
                const next = clipboardItemsRef.current.filter((item) => item.id !== deletedId);
                clipboardItemsRef.current = next;
                setClipboardItems(next);
                void deleteCachedClipboardItem(deletedId);
              }
              break;
            }

            case 'clipboard_delete_batch': {
              const rawIds: unknown[] = Array.isArray(data.ids)
                ? data.ids
                : data.payload && Array.isArray(data.payload.ids)
                  ? data.payload.ids
                  : [];
              const deletedIds: string[] = Array.from(
                new Set(
                  rawIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
                )
              );
              if (deletedIds.length > 0) {
                const deletedSet = new Set(deletedIds);
                const next = clipboardItemsRef.current.filter((item) => !deletedSet.has(item.id));
                clipboardItemsRef.current = next;
                setClipboardItems(next);
                void deleteCachedClipboardItems(deletedIds);
              }
              break;
            }

            case 'clipboard_cleared': {
              applyClipboardClear(data.preservedPinned);
              showToast(
                translate(getActiveLocale(), 'clipboard.cleared'),
                'info'
              );
              break;
            }

            default:
              break;
          }
        } catch (err) {
          console.error('Error handling WebSocket message:', err);
        }
      };

      ws.onclose = (ev) => {
        if (wsRef.current !== ws) {
          return;
        }
        setIsConnected(false);
        markDirectoryOffline();
        wsRef.current = null;
        prevOnlinePeerIdsRef.current.clear();
        if (outboxMessagesRef.current.some((m) => m.status === 'sending')) {
          const resetOutbox = outboxMessagesRef.current.map((m) =>
            m.status === 'sending' ? { ...m, status: 'queued' as const } : m
          );
          outboxMessagesRef.current = resetOutbox;
          setOutboxMessages(resetOutbox);
        }
        if (isManualDisconnectRef.current) {
          isManualDisconnectRef.current = false;
          return;
        }
        if (ev?.code === WS_CLOSE_SERVER_STOPPING || lockoutStateRef.current === 'server_stopped') {
          resetForServerStopping(ev?.reason);
          return;
        }
        if (ev?.code === WS_CLOSE_SERVER_RESTARTING || pendingRestartRef.current) {
          const pending = pendingRestartRef.current;
          setLastCloseEvent({
            code: WS_CLOSE_SERVER_RESTARTING,
            reason: ev?.reason || 'Server restarting',
            timestamp: Date.now(),
          });
          setConnectionState('restarting');
          if (pending && !pending.isSameOrigin) {
            if (!restartMigrationInFlightRef.current && !pending.manualFallback) {
              restartMigrationInFlightRef.current = true;
              if (pending.isHttpsTarget) {
                void probeTargetOriginReachable(pending.targetOrigin, {
                  timeoutMs: 1800,
                  intervalMs: 250,
                }).then((reachable) => {
                  if (reachable) {
                    window.location.assign(pending.targetUrl);
                  } else {
                    const fallbackInfo: ServerRestartInfo = {
                      ...pending,
                      manualFallback: true,
                    };
                    pendingRestartRef.current = fallbackInfo;
                    setServerRestartInfo(fallbackInfo);
                    restartMigrationInFlightRef.current = false;
                  }
                });
              } else {
                window.location.assign(pending.targetUrl);
              }
            }
            return;
          }
          scheduleReconnect();
          return;
        }
        if (ev?.code === 4003 || lockoutStateRef.current === 'room_full') {
          const reason = ev?.reason || 'Room is full';
          lockoutStateRef.current = 'room_full';
          setConnectionState('room_full');
          setLastCloseEvent({ code: 4003, reason, timestamp: Date.now() });
          return;
        }
        if (ev?.code === 4004 || lockoutStateRef.current === 'kicked') {
          const reason = ev?.reason || 'Removed by host';
          lockoutStateRef.current = 'kicked';
          setConnectionState('kicked');
          setKickedInfo((prev) => prev || { message: reason, timestamp: Date.now() });
          setLastCloseEvent({ code: 4004, reason, timestamp: Date.now() });
          return;
        }
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          setConnectionState('offline');
          setLastCloseEvent({
            code: ev?.code ?? null,
            reason: 'Browser is offline',
            timestamp: Date.now(),
          });
          return;
        }

        const attempt = reconnectAttemptRef.current;
        if (!opened && (!hasLoadedInfoRef.current || attempt === 0)) {
          void refreshInfo();
        }
        setConnectionState('reconnecting');
        setLastCloseEvent({
          code: ev?.code ?? null,
          reason: ev?.reason || (ev?.code === 1006 ? 'Server unreachable or connection dropped' : 'Connection closed'),
          timestamp: Date.now(),
        });
        scheduleReconnect();
      };

      ws.onerror = () => {
        ws.close();
      };
    } catch {
      setConnectionState(typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'reconnecting');
      setLastCloseEvent({
        code: null,
        reason: 'WebSocket connection failed to initialize',
        timestamp: Date.now(),
      });
      scheduleReconnect();
    }
  }, [isAndroid, isIOS, isMac, myOs, showToast, refreshInfo, applyServerInfo, applyRoomDirectory, applyDevicesSnapshot, markDirectoryOffline, flushOutboxForDevices, resetForServerStopping, scheduleReconnect, applyClipboardClear]);

  useEffect(() => {
    connectRef.current = connect;
  }, [connect]);

  useEffect(() => {
    const startRealtime = () => {
      connect();
    };

    const shouldRedeemTicket = !hasHandledInitialQueryAuthRef.current && Boolean(initialQueryAuth.queryTicket);
    const shouldVerifyQueryPin = !hasHandledInitialQueryAuthRef.current && initialQueryAuth.hasQueryPin && Boolean(officePinRef.current);

    if (shouldRedeemTicket) {
      hasHandledInitialQueryAuthRef.current = true;
      const ticketToRedeem = initialQueryAuth.queryTicket;
      const devId = myDeviceIdRef.current || getDeviceId();
      const devName = deviceNameRef.current || getDeviceName();
      void fetch(serverUrl('/api/office/redeem-ticket'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-device-id': devId,
        },
        body: JSON.stringify({ ticket: ticketToRedeem, deviceId: devId, deviceName: devName }),
      })
        .then(async (res) => {
          const data = await res.json().catch(() => null);
          if (res.ok && data?.success) {
            if (typeof data.deviceId === 'string' && data.deviceId.trim()) {
              const assignedId = data.deviceId.trim();
              setDeviceId(assignedId);
              myDeviceIdRef.current = assignedId;
              setMyDeviceId(assignedId);
            }
            if (data.deviceToken) setDeviceAuthToken(data.deviceToken);
            if (data.token) setSessionAuthToken(data.token);
            if (data.downloadToken) setDownloadToken(data.downloadToken, 120000);
            if (data.pendingApproval) {
              setIsOfficeLocked(true);
              showToast(translate(getActiveLocale(), 'ws.ticketVerifiedWaiting'), 'info');
            }
          } else {
            const toast = buildFormattedApiErrorToast({
              status: res.status,
              data,
              fallbackKey: 'ws.qrTicketExpired',
            });
            showToast(toast.message, toast.type, toast.options);
          }
        })
        .catch(() => {
          showToast(translate(getActiveLocale(), 'ws.qrTicketVerifyFailed'), 'error');
        })
        .finally(startRealtime);
    } else if (shouldVerifyQueryPin) {
      hasHandledInitialQueryAuthRef.current = true;
      const devId = myDeviceIdRef.current || getDeviceId();
      const devName = deviceNameRef.current || getDeviceName();
      void fetch(serverUrl('/api/office/verify-pin'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-device-id': devId,
        },
        body: JSON.stringify({ pin: officePinRef.current, deviceId: devId, deviceName: devName }),
      })
        .then((res) => (res.ok ? res.json().catch(() => null) : null))
        .then((data) => {
          if (typeof data?.deviceId === 'string' && data.deviceId.trim()) {
            const assignedId = data.deviceId.trim();
            setDeviceId(assignedId);
            myDeviceIdRef.current = assignedId;
            setMyDeviceId(assignedId);
          }
          if (data?.deviceToken) setDeviceAuthToken(data.deviceToken);
          if (data?.token) setSessionAuthToken(data.token);
          if (data?.downloadToken) setDownloadToken(data.downloadToken, 120000);
        })
        .catch(() => {})
        .finally(startRealtime);
    } else {
      startRealtime();
    }

    const isWsOpen = () => wsRef.current?.readyState === WebSocket.OPEN;

    // Auto-refresh IPs and manage reconnects when network availability changes
    const onOnline = () => {
      void refreshInfo();
      if (!lockoutStateRef.current && !isWsOpen()) {
        reconnectAttemptRef.current = 0;
        setReconnectAttempt(0);
        setConnectionState('reconnecting');
        connect();
      }
    };
    const onOffline = () => {
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
        reconnectTimeoutRef.current = null;
      }
      setIsConnected(false);
      markDirectoryOffline();
      if (!lockoutStateRef.current) {
        setConnectionState('offline');
        setLastCloseEvent({
          code: null,
          reason: 'Network connection lost (browser offline)',
          timestamp: Date.now(),
        });
      }
      if (wsRef.current && (wsRef.current.readyState === WebSocket.OPEN || wsRef.current.readyState === WebSocket.CONNECTING)) {
        isManualDisconnectRef.current = true;
        try {
          wsRef.current.close();
        } catch {}
        wsRef.current = null;
      }
    };
    const onFocus = () => {
      if (!isWsOpen() && !lockoutStateRef.current && navigator.onLine !== false) {
        void refreshInfo();
      }
    };
    const onPageHide = () => {
      deferredRemovalQueueRef.current?.flushAll();
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('focus', onFocus);
    window.addEventListener('pagehide', onPageHide);
    const infoPoll = setInterval(() => {
      if (
        document.visibilityState === 'visible' &&
        !isWsOpen() &&
        !lockoutStateRef.current &&
        !pendingRestartRef.current &&
        navigator.onLine !== false
      ) {
        void refreshInfo();
      }
    }, 10000);

    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('pagehide', onPageHide);
      clearInterval(infoPoll);
      if (reconnectTimeoutRef.current) clearTimeout(reconnectTimeoutRef.current);
      if (toastTimeoutRef.current) {
        clearTimeout(toastTimeoutRef.current);
        toastTimeoutRef.current = null;
      }
      deferredRemovalQueueRef.current?.flushAll();
      if (wsRef.current) {
        const activeWs = wsRef.current;
        wsRef.current = null;
        isManualDisconnectRef.current = true;
        activeWs.close();
      }
    };
  }, [connect, initialQueryAuth, refreshInfo, showToast, markDirectoryOffline]);

  // Office PIN Verification
  const verifyAndSetOfficePin = useCallback(
    async (
      pin: string,
      customDeviceName?: string
    ): Promise<{ success: boolean; pendingApproval?: boolean; message?: string } | boolean> => {
      const cleanPin = pin.trim();
      const devId = myDeviceIdRef.current || getDeviceId();
      let devName = deviceNameRef.current || getDeviceName();
      if (customDeviceName !== undefined) {
        devName = persistDeviceName(customDeviceName);
        deviceNameRef.current = devName;
        setDeviceName(devName);
      }

    try {
      const res = await fetch(serverUrl('/api/office/verify-pin'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-device-id': devId,
        },
        body: JSON.stringify({
          pin: cleanPin,
          deviceId: devId,
          deviceName: devName,
          name: devName,
        }),
      });

      const data = await res.json().catch(() => ({}));

      if (res.ok && data.success) {
        setOfficePin(cleanPin);
        officePinRef.current = cleanPin;
        setOfficePinSession(cleanPin);
        if (typeof data.deviceId === 'string' && data.deviceId.trim()) {
          const assignedId = data.deviceId.trim();
          setDeviceId(assignedId);
          myDeviceIdRef.current = assignedId;
          setMyDeviceId(assignedId);
        }
        if (data.deviceToken) {
          setDeviceAuthToken(data.deviceToken);
        }
        if (data.token) {
          setSessionAuthToken(data.token);
        }
        if (data.downloadToken) {
          setDownloadToken(data.downloadToken, 120000);
        }

        if (data.pendingApproval) {
          setIsOfficeLocked(true);
          showToast(translate(getActiveLocale(), 'ws.approvalRequestSent'), 'info');
          return { success: true, pendingApproval: true, message: data.message };
        }

        isOfficeLockedRef.current = false;
        setIsOfficeLocked(false);
        setIsAuthenticated(true);
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({
            type: 'authenticate',
            token: data.token,
            pin: cleanPin,
            deviceId: devId,
          }));
          if (hasLiveDevicesRef.current && devicesRef.current.length > 0) {
            flushOutboxForDevices(devicesRef.current);
          }
        } else {
          connect();
        }
        showToast(translate(getActiveLocale(), 'ws.officeWorkspaceUnlocked'), 'success');
        return { success: true, pendingApproval: false };
      }

      const toast = buildServerErrorToast({
        data,
        fallbackKey: 'ws.incorrectPinShort',
        severity: 'warning',
      });
      showToast(toast.message, toast.type, toast.options);
      return { success: false, message: data.error };
    } catch {
      showToast(translate(getActiveLocale(), 'ws.pinVerificationFailed'), 'error');
      return { success: false, message: 'Connection error' };
    }
  }, [connect, flushOutboxForDevices, showToast]);

  // Office Security Configuration (Enable/Disable/Change PIN & Toggle Device Approval)
  const configureOfficeSecurity = useCallback(async (enabled: boolean, newPin?: string, requireApproval?: boolean): Promise<boolean> => {
    try {
      const pinToSend = newPin || officePinRef.current;
      const headers = getAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch(serverUrl('/api/office/configure'), {
        method: 'POST',
        headers,
        body: JSON.stringify({ enabled, pin: pinToSend, requireApproval }),
      });
      if (res.ok) {
        const data = await res.json();
        setOfficeSecurityEnabled(data.officeSecurity.enabled);
        if (data.officeSecurity.pin) {
          setOfficePin(data.officeSecurity.pin);
          officePinRef.current = data.officeSecurity.pin;
          setOfficePinSession(data.officeSecurity.pin);
        }
        setDownloadToken('');
        if (data.officeSecurity.enabled) {
          void ensureDownloadToken();
        }
        setServerInfo((prev) => {
          if (!prev) return null;
          return {
            ...prev,
            officeSecurity: prev.officeSecurity ? {
              ...prev.officeSecurity,
              enabled: data.officeSecurity.enabled,
              pin: data.officeSecurity.pin,
              requireApproval: data.officeSecurity.requireApproval,
            } : {
              enabled: data.officeSecurity.enabled,
              requiresAuth: true,
              pin: data.officeSecurity.pin,
              requireApproval: data.officeSecurity.requireApproval,
            },
            approvedDevices: data.approvedDevices || prev.approvedDevices || [],
          };
        });
        showToast(
          translate(
            getActiveLocale(),
            enabled ? 'ws.officeSecurityConfigured' : 'ws.officeSecurityDisabled'
          ),
          'success'
        );
        return true;
      }
      const errData = await res.json().catch(() => ({}));
      const toast = buildServerErrorToast({
        data: errData,
        fallbackKey: 'ws.officeSecurityUpdateFailedStatus',
        fallbackParams: { status: res.status },
      });
      showToast(toast.message, toast.type, toast.options);
      return false;
    } catch {
      showToast(translate(getActiveLocale(), 'ws.officeSecurityUpdateFailed'), 'error');
      return false;
    }
  }, [showToast]);

  // Host Action: Approve or Deny Colleague Device
  const handleApproveDevice = useCallback(async (deviceId: string, approved: boolean): Promise<boolean> => {
    try {
      const headers = getAuthHeaders({ 'Content-Type': 'application/json' });
      const hostToken = getHostToken();
      if (hostToken) headers['x-airbridge-host-token'] = hostToken;

      const res = await fetch(serverUrl('/api/office/approve-device'), {
        method: 'POST',
        headers,
        body: JSON.stringify({ deviceId, approved }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setServerInfo((prev) => {
          if (!prev) return null;
          const pending = (prev.pendingApprovalRequests || []).filter(r => r.id !== deviceId);
          const approvedList = approved
            ? [...(prev.approvedDevices || []), deviceId]
            : (prev.approvedDevices || []).filter(id => id !== deviceId);
          return {
            ...prev,
            pendingApprovalRequests: pending,
            approvedDevices: approvedList,
          };
        });
        showToast(
          translate(
            getActiveLocale(),
            approved ? 'ws.colleagueApproved' : 'ws.deviceAccessDenied'
          ),
          approved ? 'success' : 'info'
        );
        return true;
      }
      const toast = buildServerErrorToast({
        data,
        fallbackKey: 'ws.approveDeviceFailed',
      });
      showToast(toast.message, toast.type, toast.options);
      return false;
    } catch {
      showToast(translate(getActiveLocale(), 'ws.serverConnectionError'), 'error');
      return false;
    }
  }, [showToast]);

  // Methods to trigger
  const sendClipboard = useCallback((text: string) => {
    if (!text.trim()) return false;
    if (!serverInfo?.isHost && !roomSettings.allowClipboard) {
      showToast(translate(getActiveLocale(), 'ws.clipboardDisabledByHost'), 'error');
      return false;
    }
    if (isOfficeLocked || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      showToast(translate(getActiveLocale(), 'ws.notConnectedToRoom'), 'error');
      return false;
    }
    const isUrl = /^https?:\/\//i.test(text.trim());
    const isPhone = /^\+?[0-9\s-]{7,15}$/.test(text.trim());

    const item: ClipboardItem = {
      id: 'clip_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
      kind: 'text',
      text,
      from: deviceName,
      timestamp: Date.now(),
      isUrl,
      isPhone,
    };

    wsRef.current.send(JSON.stringify({ type: 'clipboard_sync', payload: item }));
    return true;
  }, [deviceName, isOfficeLocked, roomSettings.allowClipboard, serverInfo?.isHost, showToast]);

  const sendClipboardImage = useCallback(async (fileOrBlob: Blob, filename?: string): Promise<ClipboardItem | null> => {
    if (!serverInfo?.isHost && !roomSettings.allowClipboard) {
      showToast(translate(getActiveLocale(), 'ws.clipboardDisabledByHost'), 'error');
      return null;
    }
    if (isOfficeLocked) {
      showToast(translate(getActiveLocale(), 'ws.roomLockedSyncImages'), 'error');
      return null;
    }
    if (fileOrBlob.size > 10 * 1024 * 1024) {
      showToast(translate(getActiveLocale(), 'ws.clipboardImageTooLarge'), 'error');
      return null;
    }
    try {
      const mimeType = fileOrBlob.type && /^image\/(png|jpeg|webp|gif)$/i.test(fileOrBlob.type)
        ? fileOrBlob.type.toLowerCase()
        : 'application/octet-stream';
      const headers = getAuthHeaders({
        'Content-Type': mimeType,
        'X-Clipboard-From': encodeURIComponent(deviceName),
        ...(filename ? { 'X-Clipboard-Filename': encodeURIComponent(filename) } : {}),
      });
      if (officePinRef.current) headers['x-airbridge-pin'] = officePinRef.current;
      const res = await fetch(serverUrl('/api/clipboard/image'), {
        method: 'POST',
        headers,
        body: fileOrBlob,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.item) {
        const toast = buildServerErrorToast({
          data,
          fallbackKey: 'ws.clipboardImageSyncFailed',
        });
        showToast(toast.message, toast.type, toast.options);
        return null;
      }
      const synced: ClipboardItem = data.item;
      hasLiveClipboardRef.current = true;
      setClipboardItems((prev) => {
        if (prev.some((c) => c.id === synced.id)) return prev;
        const next = capClipboardItems([synced, ...prev]);
        clipboardItemsRef.current = next;
        return next;
      });
      void putClipboardItem(synced);
      return synced;
    } catch {
      showToast(translate(getActiveLocale(), 'ws.clipboardImageSyncFailed'), 'error');
      return null;
    }
  }, [deviceName, isOfficeLocked, roomSettings.allowClipboard, serverInfo?.isHost, showToast]);

  const toggleClipboardPin = useCallback(async (id: string, pinned?: boolean): Promise<boolean> => {
    if (!id) return false;
    try {
      const headers = getAuthHeaders({ 'Content-Type': 'application/json' });
      if (officePinRef.current) headers['x-airbridge-pin'] = officePinRef.current;
      const body = typeof pinned === 'boolean' ? JSON.stringify({ pinned }) : JSON.stringify({});
      const res = await fetch(serverUrl(`/api/clipboard/${encodeURIComponent(id)}/pin`), {
        method: 'PATCH',
        headers,
        body,
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.item) {
        const updated = data.item as ClipboardItem;
        const exists = clipboardItemsRef.current.some((item) => item.id === updated.id);
        const next = capClipboardItems(
          exists
            ? clipboardItemsRef.current.map((item) => (item.id === updated.id ? updated : item))
            : [updated, ...clipboardItemsRef.current]
        );
        clipboardItemsRef.current = next;
        setClipboardItems(next);
        void putClipboardItem(updated);
        return true;
      }
      const toast = buildServerErrorToast({
        data,
        fallbackKey: 'ws.clipboardPinUpdateFailed',
      });
      showToast(toast.message, toast.type, toast.options);
      return false;
    } catch {
      showToast(translate(getActiveLocale(), 'ws.clipboardPinUpdateFailed'), 'error');
      return false;
    }
  }, [showToast]);

  const deleteClipboardItem = useCallback(async (id: string): Promise<boolean> => {
    if (!id) return false;
    try {
      const headers = getAuthHeaders();
      if (officePinRef.current) headers['x-airbridge-pin'] = officePinRef.current;
      const res = await fetch(serverUrl(`/api/clipboard/${encodeURIComponent(id)}`), {
        method: 'DELETE',
        headers,
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        const next = clipboardItemsRef.current.filter((item) => item.id !== id);
        clipboardItemsRef.current = next;
        setClipboardItems(next);
        void deleteCachedClipboardItem(id);
        return true;
      }
      const toast = buildServerErrorToast({
        data,
        fallbackKey: 'ws.clipboardDeleteFailed',
      });
      showToast(toast.message, toast.type, toast.options);
      return false;
    } catch {
      showToast(translate(getActiveLocale(), 'ws.clipboardDeleteFailed'), 'error');
      return false;
    }
  }, [showToast]);

  const deleteClipboardItems = useCallback(async (
    ids: string[]
  ): Promise<{ deletedIds: string[]; failedIds: string[]; error?: string }> => {
    const uniqueIds = Array.from(
      new Set(ids.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean))
    );
    if (uniqueIds.length === 0) {
      return { deletedIds: [], failedIds: [] };
    }

    const applyBatchRemoval = (removedIds: string[]) => {
      if (removedIds.length === 0) return;
      const removedSet = new Set(removedIds);
      const next = clipboardItemsRef.current.filter((item) => !removedSet.has(item.id));
      clipboardItemsRef.current = next;
      setClipboardItems(next);
      void deleteCachedClipboardItems(removedIds);
    };

    try {
      const headers = getAuthHeaders({ 'Content-Type': 'application/json' });
      if (officePinRef.current) headers['x-airbridge-pin'] = officePinRef.current;
      const res = await fetch(serverUrl('/api/clipboard/delete-batch'), {
        method: 'POST',
        headers,
        body: JSON.stringify({ ids: uniqueIds }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.ok) {
        const deletedIds = Array.isArray(data.deletedIds)
          ? data.deletedIds.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
          : uniqueIds;
        const notFoundIds = Array.isArray(data.notFoundIds)
          ? data.notFoundIds.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
          : [];
        const removedIds = Array.from(new Set([...deletedIds, ...notFoundIds]));
        const finalRemoved = removedIds.length > 0 ? removedIds : uniqueIds;
        applyBatchRemoval(finalRemoved);
        return { deletedIds: finalRemoved, failedIds: [] };
      }

      if (res.status === 404 && Array.isArray(data.notFoundIds)) {
        applyBatchRemoval(uniqueIds);
        return { deletedIds: uniqueIds, failedIds: [] };
      }

      const isUnsupportedBatchEndpoint =
        res.status === 405 ||
        res.status === 501 ||
        (res.status === 404 && !Array.isArray(data.notFoundIds) && !Array.isArray(data.deletedIds));

      if (isUnsupportedBatchEndpoint) {
        const fallbackHeaders = getAuthHeaders();
        if (officePinRef.current) fallbackHeaders['x-airbridge-pin'] = officePinRef.current;
        const deletedIds: string[] = [];
        const failedIds: string[] = [];
        for (const id of uniqueIds) {
          try {
            const singleRes = await fetch(serverUrl(`/api/clipboard/${encodeURIComponent(id)}`), {
              method: 'DELETE',
              headers: fallbackHeaders,
            });
            if (singleRes.ok || singleRes.status === 404) {
              deletedIds.push(id);
            } else {
              failedIds.push(id);
            }
          } catch {
            failedIds.push(id);
          }
        }
        applyBatchRemoval(deletedIds);
        return { deletedIds, failedIds };
      }

      const serverError = typeof data.error === 'string' && data.error.trim() ? data.error.trim() : undefined;
      return { deletedIds: [], failedIds: uniqueIds, error: serverError };
    } catch {
      return { deletedIds: [], failedIds: uniqueIds };
    }
  }, []);

  const clearClipboard = useCallback(async (): Promise<boolean> => {
    if (isClearingClipboardRef.current) return false;
    isClearingClipboardRef.current = true;
    try {
      const headers = getAuthHeaders();
      if (officePinRef.current) headers['x-airbridge-pin'] = officePinRef.current;
      const res = await fetch(serverUrl('/api/clipboard/clear'), { method: 'POST', headers });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        applyClipboardClear(data.preservedPinned);
        return true;
      }
      const toast = buildServerErrorToast({
        data,
        fallbackKey: 'ws.clipboardClearFailed',
      });
      showToast(toast.message, toast.type, toast.options);
      return false;
    } catch {
      showToast(translate(getActiveLocale(), 'ws.clipboardClearFailed'), 'error');
      return false;
    } finally {
      isClearingClipboardRef.current = false;
    }
  }, [showToast, applyClipboardClear]);

  const sendDirectSignal = useCallback((targetId: string, signal: Record<string, unknown>): boolean => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'direct_signal', payload: { targetId, signal } }));
      return true;
    }
    return false;
  }, []);

  const ringDevice = useCallback((target: RingTarget, targetDeviceId?: string, targetLabel?: string) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      const payload: { type: 'ring_device'; target: RingTarget; targetDeviceId?: string } = {
        type: 'ring_device',
        target,
      };
      const normalizedDeviceId =
        typeof targetDeviceId === 'string' ? targetDeviceId.trim() : '';
      if (normalizedDeviceId) {
        payload.targetDeviceId = normalizedDeviceId;
      }
      wsRef.current.send(JSON.stringify(payload));
      showToast(formatLocalizedRingToastMessage(getActiveLocale(), target, targetLabel), 'info');
    }
  }, [showToast]);

  const sendUrlToDevice = useCallback(
    (targetDeviceId: string, rawUrl: string, targetLabel?: string): boolean => {
      const activeLocale = getActiveLocale();
      if (isOfficeLocked || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        showToast(translate(activeLocale, 'ws.notConnectedToRoom'), 'error');
        return false;
      }
      const cleanTargetId = typeof targetDeviceId === 'string' ? targetDeviceId.trim() : '';
      const trimmedUrl = typeof rawUrl === 'string' ? rawUrl.trim() : '';
      if (!cleanTargetId) {
        showToast(translate(activeLocale, 'ws.urlErrorInvalidTarget'), 'error');
        return false;
      }
      if (!trimmedUrl) {
        showToast(translate(activeLocale, 'ws.urlErrorInvalidUrl'), 'error');
        return false;
      }
      void import('../utils/urlHandoff').then(({ prepareOutboundUrlHandoff }) => {
        const prepared = prepareOutboundUrlHandoff(cleanTargetId, trimmedUrl);
        if (!prepared.ok) {
          showToast(translate(getActiveLocale(), prepared.errorKey), 'error');
          return;
        }
        if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
          showToast(translate(getActiveLocale(), 'ws.notConnectedToRoom'), 'error');
          return;
        }
        if (targetLabel && targetLabel.trim()) {
          pendingUrlTargetsRef.current.set(prepared.targetDeviceId, targetLabel.trim());
        }
        wsRef.current.send(
          JSON.stringify({
            type: 'open_url_request',
            targetDeviceId: prepared.targetDeviceId,
            url: prepared.url,
          })
        );
      });
      return true;
    },
    [isOfficeLocked, showToast]
  );

  const dismissRing = useCallback(() => {
    setIsRinging(false);
    SoundEffects.stopRinging();
  }, []);

  const pingHost = useCallback(() => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({
        type: 'ping_mac',
      }));
      showToast(translate(getActiveLocale(), 'ws.pingSentToHost'), 'info');
    }
  }, [showToast]);

  const mediaControls = useMemo(() => {
    const sendMediaWs = (payload: Record<string, unknown>): boolean => {
      if (isOfficeLocked || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        showToast(translate(getActiveLocale(), 'ws.notConnectedToRoom'), 'error');
        return false;
      }
      wsRef.current.send(JSON.stringify(payload));
      return true;
    };
    return {
      requestState: () => {
        if (!isOfficeLocked && wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: 'media_state_request' }));
        }
      },
      sendCommand: (action: MediaAction): boolean =>
        sendMediaWs({ type: 'media_command', action }),
      seek: (positionMs: number): boolean =>
        Number.isFinite(positionMs) && positionMs >= 0
          ? sendMediaWs({ type: 'media_seek', positionMs: Math.round(positionMs) })
          : false,
      selectPlayer: (player: string): boolean =>
        sendMediaWs({ type: 'media_select_player', player: player.trim() }),
      setVolume: (volume: number): boolean =>
        sendMediaWs({ type: 'volume_set', volume: clampVolumePercent(volume) }),
      setMute: (muted?: boolean): boolean =>
        sendMediaWs(typeof muted === 'boolean' ? { type: 'volume_mute', muted } : { type: 'volume_mute' }),
    };
  }, [isOfficeLocked, showToast]);

  const sendRemoteInput = useCallback(
    (payload: Record<string, unknown>): boolean => {
      const ws = wsRef.current;
      if (isOfficeLocked || !ws || ws.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify(payload));
      return true;
    },
    [isOfficeLocked]
  );

  const updateDeviceName = useCallback((newName: string) => {
    setDeviceName(newName);
    localStorage.setItem('airbridge_device_name', newName);
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({
        type: 'identify',
        payload: { name: newName },
      }));
    }
  }, []);

  const sendChatMessage = useCallback((
    text: string,
    targetId?: string | null,
    targetName?: string | null,
    attachments?: ChatAttachment[]
  ) => {
    const trimmedText = text.trim();
    const cleanAttachments = Array.isArray(attachments) && attachments.length > 0 ? attachments : undefined;
    if (!trimmedText && !cleanAttachments) return false;
    if (!serverInfo?.isHost && !roomSettings.allowChat) {
      showToast(translate(getActiveLocale(), 'ws.chatDisabledByHost'), 'error');
      return false;
    }
    if (isOfficeLocked || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      showToast(translate(getActiveLocale(), 'ws.notConnectedToRoom'), 'error');
      return false;
    }
    const cleanTargetId = typeof targetId === 'string' && targetId.trim().length > 0 ? targetId.trim() : undefined;
    const cleanTargetName = cleanTargetId && typeof targetName === 'string' && targetName.trim().length > 0
      ? targetName.trim()
      : undefined;
    const newMsg: ChatMessage = {
      id: 'msg_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
      text: trimmedText,
      from: deviceName,
      fromId: myDeviceId,
      timestamp: Date.now(),
      ...(cleanTargetId ? { targetId: cleanTargetId } : {}),
      ...(cleanTargetName ? { targetName: cleanTargetName } : {}),
      ...(cleanAttachments ? { attachments: cleanAttachments } : {}),
    };

    if (cleanTargetId) {
      inFlightDmRef.current.set(newMsg.id, newMsg);
    }

    wsRef.current.send(JSON.stringify({ type: 'send_message', payload: newMsg }));
    return true;
  }, [deviceName, myDeviceId, isOfficeLocked, roomSettings.allowChat, serverInfo?.isHost, showToast]);

  const queueChatMessage = useCallback((
    text: string,
    targetId: string,
    targetName?: string | null
  ): boolean => {
    const trimmed = text.trim();
    const cleanTargetId = typeof targetId === 'string' ? targetId.trim() : '';
    if (!trimmed || !cleanTargetId) return false;
    if (!serverInfo?.isHost && !roomSettings.allowChat) {
      showToast(translate(getActiveLocale(), 'ws.chatDisabledByHost'), 'error');
      return false;
    }

    const peerCount = outboxMessagesRef.current.filter((m) => m.targetId === cleanTargetId).length;
    if (peerCount >= OUTBOX_LIMIT_PER_PEER) {
      showToast(
        translate(getActiveLocale(), 'ws.outboxLimitReached', { limit: OUTBOX_LIMIT_PER_PEER }),
        'error'
      );
      return false;
    }

    const cleanTargetName =
      typeof targetName === 'string' && targetName.trim().length > 0
        ? targetName.trim()
        : undefined;

    const entry: PendingOutboxMessage = {
      id: 'msg_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
      text: trimmed,
      from: deviceName,
      fromId: myDeviceId,
      targetId: cleanTargetId,
      ...(cleanTargetName ? { targetName: cleanTargetName } : {}),
      timestamp: Date.now(),
      status: 'queued',
    };

    const nextOutbox = [...outboxMessagesRef.current, entry].sort((a, b) => a.timestamp - b.timestamp);
    outboxMessagesRef.current = nextOutbox;
    setOutboxMessages(nextOutbox);
    void putOutboxMessage(entry);
    return true;
  }, [deviceName, myDeviceId, roomSettings.allowChat, serverInfo?.isHost, showToast]);

  const updateOutboxMessage = useCallback((id: string, text: string): boolean => {
    if (!id) return false;
    const existing = outboxMessagesRef.current.find((m) => m.id === id);
    if (!existing) return false;
    const trimmed = text.trim();
    const hasAttachments = Boolean(existing.attachments && existing.attachments.length > 0);
    if (!trimmed && !hasAttachments) return false;

    const updated: PendingOutboxMessage = {
      ...existing,
      text: trimmed,
      status: existing.status === 'rejected' ? 'queued' : existing.status,
      errorReason: undefined,
    };
    const nextOutbox = outboxMessagesRef.current.map((m) => (m.id === id ? updated : m));
    outboxMessagesRef.current = nextOutbox;
    setOutboxMessages(nextOutbox);
    void putOutboxMessage(updated);
    if ((existing.status === 'rejected' || existing.status === 'queued') && hasLiveDevicesRef.current && devicesRef.current.length > 0) {
      flushOutboxForDevices(devicesRef.current);
    }
    return true;
  }, [flushOutboxForDevices]);

  const cancelOutboxMessage = useCallback((id: string): void => {
    if (!id) return;
    inFlightDmRef.current.delete(id);
    const nextOutbox = outboxMessagesRef.current.filter((m) => m.id !== id);
    outboxMessagesRef.current = nextOutbox;
    setOutboxMessages(nextOutbox);
    void deleteOutboxMessage(id);
  }, []);

  const retryOutboxMessage = useCallback((id: string): boolean => {
    const item = outboxMessagesRef.current.find((m) => m.id === id);
    if (!item) return false;
    if (!serverInfo?.isHost && !roomSettings.allowChat) {
      showToast(translate(getActiveLocale(), 'ws.chatDisabledByHost'), 'error');
      return false;
    }

    const isPeerOnline = devicesRef.current.some(
      (d) => d.id === item.targetId && d.id !== myDeviceIdRef.current
    );
    const ws = wsRef.current;

    if (isPeerOnline && ws && ws.readyState === WebSocket.OPEN && !isOfficeLockedRef.current) {
      const sendingEntry: PendingOutboxMessage = {
        ...item,
        status: 'sending',
        errorReason: undefined,
      };
      const nextOutbox = outboxMessagesRef.current.map((m) => (m.id === id ? sendingEntry : m));
      outboxMessagesRef.current = nextOutbox;
      setOutboxMessages(nextOutbox);

      const payload: ChatMessage = {
        id: item.id,
        text: item.text,
        from: item.from || deviceNameRef.current,
        fromId: item.fromId || myDeviceIdRef.current,
        targetId: item.targetId,
        ...(item.targetName ? { targetName: item.targetName } : {}),
        ...(item.attachments && item.attachments.length > 0 ? { attachments: item.attachments } : {}),
        timestamp: item.timestamp,
      };
      inFlightDmRef.current.set(item.id, payload);
      try {
        ws.send(JSON.stringify({ type: 'send_message', payload }));
        return true;
      } catch {
        inFlightDmRef.current.delete(item.id);
        const revertedEntry: PendingOutboxMessage = {
          ...item,
          status: 'queued',
          errorReason: undefined,
        };
        const revertedOutbox = outboxMessagesRef.current.map((m) => (m.id === id ? revertedEntry : m));
        outboxMessagesRef.current = revertedOutbox;
        setOutboxMessages(revertedOutbox);
        void putOutboxMessage(revertedEntry);
        return false;
      }
    }

    const queuedEntry: PendingOutboxMessage = {
      ...item,
      status: 'queued',
      errorReason: undefined,
    };
    const nextOutbox = outboxMessagesRef.current.map((m) => (m.id === id ? queuedEntry : m));
    outboxMessagesRef.current = nextOutbox;
    setOutboxMessages(nextOutbox);
    void putOutboxMessage(queuedEntry);
    return true;
  }, [roomSettings.allowChat, serverInfo?.isHost, showToast]);

  const clearChat = useCallback(async (): Promise<boolean> => {
    if (isClearingChatRef.current) return false;
    isClearingChatRef.current = true;
    try {
      const headers = getAuthHeaders();
      if (officePinRef.current) headers['x-airbridge-pin'] = officePinRef.current;
      const res = await fetch(serverUrl('/api/chat/clear'), { method: 'POST', headers });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        chatClearEpochRef.current += 1;
        const remaining = chatMessagesRef.current.filter(
          (m) => typeof m.targetId === 'string' && m.targetId.trim().length > 0
        );
        chatMessagesRef.current = remaining;
        setChatMessages(remaining);
        void clearBroadcastChatHistory();
        return true;
      }
      const toast = buildServerErrorToast({
        data,
        fallbackKey: 'ws.chatClearFailed',
      });
      showToast(toast.message, toast.type, toast.options);
      return false;
    } catch {
      showToast(translate(getActiveLocale(), 'ws.chatClearFailed'), 'error');
      return false;
    } finally {
      isClearingChatRef.current = false;
    }
  }, [showToast]);

  // Customizable Room Settings (Room Name, Member Limit, Permissions)
  const updateRoomSettings = useCallback(async (patch: Partial<RoomSettings>): Promise<boolean> => {
    if (!isCapabilitySupported(serverInfoRef.current?.capabilities, 'roomSettings')) {
      showToast(translate(getActiveLocale(), 'errors.featureUnavailable'), 'info');
      return false;
    }
    const requestSeq = ++roomSettingsRequestSeqRef.current;
    inFlightRoomSettingsRef.current += 1;
    // Optimistically apply immediately so rapid stepper/preset clicks never flash stale values
    setRoomSettings((prev) => ({ ...prev, ...patch }));
    try {
      const headers = getAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch(serverUrl('/api/office/room-settings'), {
        method: 'POST',
        headers,
        body: JSON.stringify(patch),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.roomSettings) {
        if (requestSeq >= lastConfirmedRoomSettingsSeqRef.current) {
          lastConfirmedRoomSettingsSeqRef.current = requestSeq;
          confirmedRoomSettingsRef.current = data.roomSettings;
        }
        if (requestSeq === roomSettingsRequestSeqRef.current) {
          setRoomSettings(data.roomSettings);
          setServerInfo((prev) => (prev ? { ...prev, roomSettings: data.roomSettings } : prev));
        }
        return true;
      }
      if (requestSeq === roomSettingsRequestSeqRef.current) {
        const toast = buildFormattedApiErrorToast({
          status: res.status,
          data,
          fallbackKey: 'ws.roomSettingsUpdateFailed',
        });
        setRoomSettings(confirmedRoomSettingsRef.current);
        setServerInfo((prev) => (prev ? { ...prev, roomSettings: confirmedRoomSettingsRef.current } : prev));
        showToast(toast.message, toast.type, toast.options);
      }
      return false;
    } catch {
      if (requestSeq === roomSettingsRequestSeqRef.current) {
        setRoomSettings(confirmedRoomSettingsRef.current);
        setServerInfo((prev) => (prev ? { ...prev, roomSettings: confirmedRoomSettingsRef.current } : prev));
        showToast(translate(getActiveLocale(), 'ws.roomSettingsUpdateFailed'), 'error');
      }
      return false;
    } finally {
      inFlightRoomSettingsRef.current = Math.max(0, inFlightRoomSettingsRef.current - 1);
    }
  }, [showToast]);

  // Switch active host save folder at runtime (Host-only)
  const updateVaultDestination = useCallback(async (destination: string): Promise<{ ok: boolean; downloadsDir?: string; error?: string }> => {
    if (!isCapabilitySupported(serverInfoRef.current?.capabilities, 'vaultDestination')) {
      const unavailableMsg = translate(getActiveLocale(), 'errors.featureUnavailable');
      showToast(unavailableMsg, 'info');
      return { ok: false, error: unavailableMsg };
    }
    try {
      const headers = getAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch(serverUrl('/api/vault/destination'), {
        method: 'POST',
        headers,
        body: JSON.stringify({ destination }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        if (typeof data.downloadsDir === 'string' && data.downloadsDir.trim()) {
          const nextDir = data.downloadsDir.trim();
          setServerInfo((prev) => (prev ? { ...prev, downloadsDir: nextDir } : prev));
        }
        showToast(
          translate(getActiveLocale(), 'ws.saveFolderUpdated', {
            folder: data.downloadsDir || destination,
          }),
          'success'
        );
        return { ok: true, downloadsDir: data.downloadsDir };
      }
      const toast = buildFormattedApiErrorToast({
        status: res.status,
        data,
        fallbackKey: 'ws.saveFolderUpdateFailed',
      });
      showToast(toast.message, toast.type, toast.options);
      return { ok: false, error: toast.message };
    } catch {
      const errMsg = translate(getActiveLocale(), 'ws.saveFolderUpdateFailed');
      showToast(errMsg, 'error');
      return { ok: false, error: errMsg };
    }
  }, [showToast]);

  // Open a native OS directory picker on the host machine (Host-only)
  const pickVaultFolder = useCallback(async (
    initialPath?: string
  ): Promise<PickVaultFolderResult> => {
    if (!isCapabilitySupported(serverInfoRef.current?.capabilities, 'folderPicker')) {
      const unavailableMsg = translate(getActiveLocale(), 'errors.featureUnavailable');
      showToast(unavailableMsg, 'info');
      return {
        ok: false,
        unavailable: true,
        error: unavailableMsg,
      };
    }
    try {
      const headers = getAuthHeaders({ 'Content-Type': 'application/json' });
      const trimmedInitial = typeof initialPath === 'string' ? initialPath.trim() : '';
      const res = await fetch(serverUrl('/api/vault/pick-folder'), {
        method: 'POST',
        headers,
        body: JSON.stringify(trimmedInitial ? { initialPath: trimmedInitial } : {}),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        if (data.cancelled) {
          return { ok: true, cancelled: true };
        }
        const pickedPath = typeof data.path === 'string' ? data.path.trim() : '';
        if (pickedPath) {
          return { ok: true, cancelled: false, path: pickedPath };
        }
        return { ok: true, cancelled: true };
      }
      const unavailable = isFeatureUnavailableResponse(res.status, data);
      const errMsg = formatApiError({
        status: res.status,
        data,
        fallback: 'Failed to open native folder picker',
      });
      showToast(errMsg, unavailable ? 'info' : 'error');
      return { ok: false, unavailable, error: errMsg };
    } catch {
      const errMsg = 'Failed to open native folder picker';
      showToast(errMsg, 'error');
      return { ok: false, error: errMsg };
    }
  }, [showToast]);

  // Prune expired pending transfer review prompts automatically
  useEffect(() => {
    if (pendingTransferReviews.length === 0) return;
    const soonestExpiry = Math.min(...pendingTransferReviews.map((r) => r.expiresAt));
    const delayMs = Math.max(100, soonestExpiry - Date.now() + 50);
    const timer = setTimeout(() => {
      const now = Date.now();
      setPendingTransferReviews((prev) => prev.filter((item) => item.expiresAt > now));
    }, delayMs);
    return () => clearTimeout(timer);
  }, [pendingTransferReviews]);

  // Host live collision preview for a pending incoming transfer review
  const previewTransferReview = useCallback(async (
    sessionId: string,
    payload: TransferReviewPreviewPayload
  ): Promise<TransferReviewPreviewResult> => {
    try {
      const headers = getAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch(serverUrl(`/api/upload-preflight/${encodeURIComponent(sessionId)}/preview`), {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        return {
          ok: true,
          destinationDisplay: data.destinationDisplay,
          collisionCount: data.collisionCount,
          files: Array.isArray(data.files) ? data.files : undefined,
        };
      }
      if (res.status === 404 || res.status === 409 || res.status === 410) {
        setPendingTransferReviews((prev) => prev.filter((item) => item.sessionId !== sessionId));
      }
      return { ok: false, error: data.error || 'Failed to check file conflicts' };
    } catch {
      return { ok: false, error: 'Network error while checking file conflicts' };
    }
  }, []);

  // Host decision for an incoming transfer preflight review
  const respondToTransferReview = useCallback(async (
    sessionId: string,
    decision: TransferReviewDecisionPayload
  ): Promise<{ ok: boolean; status?: string; error?: string; errorCode?: string }> => {
    const activeLocale = getActiveLocale();
    try {
      const headers = getAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch(serverUrl(`/api/upload-preflight/${encodeURIComponent(sessionId)}/decision`), {
        method: 'POST',
        headers,
        body: JSON.stringify(decision),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setPendingTransferReviews((prev) => prev.filter((item) => item.sessionId !== sessionId));
        if (decision.approved) {
          showToast(
            data.destinationDisplay
              ? translate(activeLocale, 'incomingTransfer.acceptedToToast', { destination: data.destinationDisplay })
              : translate(activeLocale, 'incomingTransfer.acceptedToast'),
            'success'
          );
        } else {
          showToast(translate(activeLocale, 'incomingTransfer.declinedToast'), 'info');
        }
        return { ok: true, status: data.status };
      }
      if (res.status === 404 || res.status === 409 || res.status === 410) {
        setPendingTransferReviews((prev) => prev.filter((item) => item.sessionId !== sessionId));
      }
      const errorCode = typeof data.errorCode === 'string' ? data.errorCode : undefined;
      const errMsg = translatePreflightError(
        activeLocale,
        errorCode,
        data.error || 'Failed to submit transfer decision'
      );
      return { ok: false, error: errMsg, errorCode };
    } catch {
      return { ok: false, error: translatePreflightError(activeLocale, undefined, 'Network error while submitting transfer decision') };
    }
  }, [showToast]);

  // Kick/Disconnect participant from room (Host-only)
  const kickDevice = useCallback(async (deviceId: string): Promise<boolean> => {
    try {
      const headers = getAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch(serverUrl('/api/office/kick-device'), {
        method: 'POST',
        headers,
        body: JSON.stringify({ deviceId }),
      });
      if (res.ok) {
        showToast(translate(getActiveLocale(), 'ws.participantRemoved'), 'info');
        return true;
      }
      const data = await res.json().catch(() => ({}));
      const toast = buildServerErrorToast({
        data,
        fallbackKey: 'ws.participantRemoveFailed',
      });
      showToast(toast.message, toast.type, toast.options);
      return false;
    } catch {
      showToast(translate(getActiveLocale(), 'ws.participantRemoveFailed'), 'error');
      return false;
    }
  }, [showToast]);

  // Update room directory alias or pinned state (Host-only)
  const updateRoomDirectoryEntry = useCallback(
    async (
      deviceId: string,
      updates: { roomAlias?: string | null; isPinned?: boolean }
    ): Promise<boolean> => {
      const activeLocale = getActiveLocale();
      try {
        const headers = getAuthHeaders({ 'Content-Type': 'application/json' });
        const res = await fetch(
          serverUrl(`/api/office/room-directory/${encodeURIComponent(deviceId)}`),
          {
            method: 'PATCH',
            headers,
            body: JSON.stringify(updates),
          }
        );
        const data = await res.json().catch(() => ({}));
        if (res.ok) {
          if (Array.isArray(data.roomDirectory)) {
            applyRoomDirectory(data.roomDirectory as RoomDirectoryEntry[]);
          }
          if (Object.prototype.hasOwnProperty.call(updates, 'roomAlias')) {
            showToast(
              translate(
                activeLocale,
                updates.roomAlias ? 'roomDirectory.toastAliasUpdated' : 'roomDirectory.toastAliasCleared'
              ),
              'success'
            );
          } else if (typeof updates.isPinned === 'boolean') {
            showToast(
              translate(
                activeLocale,
                updates.isPinned ? 'roomDirectory.toastDevicePinned' : 'roomDirectory.toastDeviceUnpinned'
              ),
              'info'
            );
          }
          return true;
        }
        const toast = buildServerErrorToast({
          data,
          fallbackKey: 'roomDirectory.toastUpdateFailed',
          locale: activeLocale,
        });
        showToast(toast.message, toast.type, toast.options);
        return false;
      } catch {
        showToast(translate(activeLocale, 'roomDirectory.toastUpdateFailed'), 'error');
        return false;
      }
    },
    [showToast, applyRoomDirectory]
  );

  const commitRoomDirectoryRemoval = useCallback(
    async (deviceId: string, removedEntry?: RoomDirectoryEntry): Promise<boolean> => {
      const activeLocale = getActiveLocale();
      try {
        const headers = getAuthHeaders();
        const res = await fetch(
          serverUrl(`/api/office/room-directory/${encodeURIComponent(deviceId)}`),
          {
            method: 'DELETE',
            headers,
          }
        );
        const data = await res.json().catch(() => ({}));
        if (res.ok) {
          if (Array.isArray(data.roomDirectory)) {
            applyRoomDirectory(data.roomDirectory as RoomDirectoryEntry[]);
          }
          onRoomDirectoryEntryRemovedRef.current?.(deviceId);
          return true;
        }
        if (removedEntry) {
          setRoomDirectory((prev) => {
            const next = restoreRemovedRoomDirectoryEntry(prev, removedEntry);
            roomDirectoryRef.current = next;
            return next;
          });
        }
        const toast = buildServerErrorToast({
          data,
          fallbackKey: 'roomDirectory.toastRemoveFailed',
          locale: activeLocale,
        });
        showToast(toast.message, toast.type, toast.options);
        return false;
      } catch {
        if (removedEntry) {
          setRoomDirectory((prev) => {
            const next = restoreRemovedRoomDirectoryEntry(prev, removedEntry);
            roomDirectoryRef.current = next;
            return next;
          });
        }
        showToast(translate(activeLocale, 'roomDirectory.toastRemoveFailed'), 'error');
        return false;
      }
    },
    [showToast, applyRoomDirectory]
  );

  const getDeferredRemovalQueue = useCallback((): DeferredRemovalQueue => {
    if (!deferredRemovalQueueRef.current) {
      deferredRemovalQueueRef.current = createDeferredRemovalQueue({
        delayMs: ROOM_DIRECTORY_UNDO_WINDOW_MS,
        onCommit: (deviceId, entry) => {
          void commitRoomDirectoryRemoval(deviceId, entry);
        },
        onFlush: (deviceId) => {
          onRoomDirectoryEntryRemovedRef.current?.(deviceId);
          void fetch(
            serverUrl(`/api/office/room-directory/${encodeURIComponent(deviceId)}`),
            {
              method: 'DELETE',
              headers: getAuthHeaders(),
              keepalive: true,
            }
          ).catch(() => {});
        },
        onChange: (pendingEntries) => {
          setPendingRoomDirectoryRemovals(pendingEntries);
        },
      });
    }
    return deferredRemovalQueueRef.current;
  }, [commitRoomDirectoryRemoval]);

  const undoRoomDirectoryRemoval = useCallback(
    (deviceId: string): boolean => {
      const queue = deferredRemovalQueueRef.current;
      if (!queue) return false;
      const restored = queue.cancel(deviceId);
      if (!restored) return false;
      setRoomDirectory((prev) => {
        const next = restoreRemovedRoomDirectoryEntry(prev, restored);
        roomDirectoryRef.current = next;
        return next;
      });
      return true;
    },
    []
  );

  const undoAllRoomDirectoryRemovals = useCallback((): number => {
    const queue = deferredRemovalQueueRef.current;
    if (!queue) return 0;
    const restoredEntries = queue.cancelAll();
    if (restoredEntries.length === 0) return 0;
    setRoomDirectory((prev) => {
      let next = prev;
      for (const restored of restoredEntries) {
        next = restoreRemovedRoomDirectoryEntry(next, restored);
      }
      roomDirectoryRef.current = next;
      return next;
    });
    return restoredEntries.length;
  }, []);

  // Remove device from room directory with 5-second undo window (Host-only)
  const removeRoomDirectoryEntry = useCallback(
    async (deviceId: string): Promise<boolean> => {
      const activeLocale = getActiveLocale();
      const existingEntry = roomDirectoryRef.current.find((item) => item.deviceId === deviceId);
      if (!existingEntry) {
        return commitRoomDirectoryRemoval(deviceId);
      }

      const queue = getDeferredRemovalQueue();
      if (!queue.schedule(existingEntry)) {
        return true;
      }

      const orderedBeforeRemoval = roomDirectoryRef.current.map((item) => item.deviceId);
      const removedIndex = orderedBeforeRemoval.indexOf(deviceId);
      const preferredSurvivingIds = [
        ...orderedBeforeRemoval.slice(removedIndex + 1),
        ...orderedBeforeRemoval.slice(0, Math.max(0, removedIndex)).reverse(),
      ];

      setRoomDirectory((prev) => {
        const next = prev.filter((item) => item.deviceId !== deviceId);
        roomDirectoryRef.current = next;
        return next;
      });

      const resolvedName = getResolvedDeviceName(existingEntry);
      showToast(
        translate(activeLocale, 'roomDirectory.toastRemovedWithUndo', { name: resolvedName }),
        'info',
        {
          actionLabel: translate(activeLocale, 'common.undo'),
          durationMs: ROOM_DIRECTORY_UNDO_WINDOW_MS,
          onAction: () => {
            undoRoomDirectoryRemoval(deviceId);
          },
          onDismiss: () => {
            deferredRemovalQueueRef.current?.commitNow(deviceId);
          },
          restoreFocusTarget: () => findRoomDirectoryRowFocusTarget(deviceId),
          dismissFocusTarget: () => findFallbackRoomDirectoryFocusTarget(preferredSurvivingIds),
        }
      );

      return true;
    },
    [commitRoomDirectoryRemoval, getDeferredRemovalQueue, showToast, undoRoomDirectoryRemoval]
  );

  const markServerStopped = useCallback((reason?: string) => {
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }
    const activeLocale = getActiveLocale();
    lockoutStateRef.current = 'server_stopped';
    pendingRestartRef.current = null;
    restartMigrationInFlightRef.current = false;
    setServerRestartInfo(null);
    setIsConnected(false);
    markDirectoryOffline();
    setConnectionState('server_stopped');
    setLastCloseEvent({
      code: WS_CLOSE_SERVER_STOPPING,
      reason: reason || translate(activeLocale, 'networkSettings.wsServerStopping'),
      timestamp: Date.now(),
    });
    if (wsRef.current && (wsRef.current.readyState === WebSocket.OPEN || wsRef.current.readyState === WebSocket.CONNECTING)) {
      isManualDisconnectRef.current = true;
      try {
        wsRef.current.close(1000, 'Server stopped');
      } catch {}
      wsRef.current = null;
    }
  }, [markDirectoryOffline]);

  const retryConnection = useCallback(() => {
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }
    lockoutStateRef.current = null;
    pendingRestartRef.current = null;
    restartMigrationInFlightRef.current = false;
    reconnectAttemptRef.current = 0;
    setReconnectAttempt(0);
    setRoomFullInfo(null);
    setKickedInfo(null);
    setServerRestartInfo(null);
    setLastCloseEvent(null);

    if (wsRef.current && wsRef.current.readyState === WebSocket.CONNECTING) {
      isManualDisconnectRef.current = true;
      try {
        wsRef.current.close();
      } catch {}
      wsRef.current = null;
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setIsConnected(false);
      markDirectoryOffline();
      setConnectionState('offline');
      setLastCloseEvent({
        code: null,
        reason: 'Browser is offline',
        timestamp: Date.now(),
      });
      return;
    }

    setConnectionState('reconnecting');
    connect();
  }, [connect, markDirectoryOffline]);

  return {
    isConnected,
    connectionState,
    lastCloseEvent,
    kickedInfo,
    serverRestartInfo,
    markServerStopped,
    reconnectAttempt,
    devices,
    roomDirectory,
    pendingRoomDirectoryRemovals,
    myDeviceId,
    deviceName,
    updateDeviceName,
    serverInfo,
    refreshInfo,
    roomSettings,
    roomFullInfo,
    updateRoomSettings,
    updateVaultDestination,
    pickVaultFolder,
    kickDevice,
    updateRoomDirectoryEntry,
    removeRoomDirectoryEntry,
    undoRoomDirectoryRemoval,
    undoAllRoomDirectoryRemovals,
    retryConnection,
    isAndroid,
    isMac,
    isWindows,
    officePin,
    isOfficeLocked,
    isAuthenticated,
    officeSecurityEnabled,
    verifyAndSetOfficePin,
    configureOfficeSecurity,
    clipboardItems,
    chatMessages,
    outboxMessages,
    hydratedPeerPreferences,
    isRinging,
    ringSource,
    recentUploadedFiles,
    pendingTransferReviews,
    previewTransferReview,
    respondToTransferReview,
    activeToast,
    undoToasts,
    isUndoPaused,
    isUndoPinned,
    isUndoExpiringSoon,
    pauseStandardToastTimer,
    resumeStandardToastTimer,
    pauseUndoTimers,
    resumeUndoTimers,
    setUndoPinned,
    sendClipboard,
    sendClipboardImage,
    toggleClipboardPin,
    deleteClipboardItem,
    deleteClipboardItems,
    clearClipboard,
    ringDevice,
    sendUrlToDevice,
    sendDirectSignal,
    dismissRing,
    pingMac: pingHost,
    pingHost,
    mediaState,
    mediaControls,
    remoteInputActivity,
    sendRemoteInput,
    sendChatMessage,
    queueChatMessage,
    updateOutboxMessage,
    cancelOutboxMessage,
    retryOutboxMessage,
    clearChat,
    showToast,
    handleApproveDevice,
  };
}

