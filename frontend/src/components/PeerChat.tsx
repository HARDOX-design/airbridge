import { serverUrl } from '../utils/serverUrl';
import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { m, AnimatePresence } from 'framer-motion';
import { Volume2, Bell, Globe, Trash2, Check, Copy, QrCode, Lock, Users, X, Clock } from 'lucide-react';
import type {
  ConnectedDevice,
  ChatMessage,
  ServerInfo,
  RoomDirectoryEntry,
  PendingOutboxMessage,
  RingTarget,
} from '../hooks/useWebSocket';
import { M3AirDropIcon, M3SendIcon } from './M3Icons';
import { DeviceOsIcon } from './DeviceOsIcon';
import { INTERACTIVE_FOCUS_RING_CLASS } from './InteractiveSurface';
import { getHostLabel } from '../utils/deviceOs';
import { ConfirmModal } from './ConfirmModal';
import { LinkifiedText } from './LinkifiedText';
import { ExternalOpenLink } from './ExternalOpenLink';
import { copyToClipboard } from '../utils/clipboard';
import { getAuthHeaders } from '../utils/device';
import { useTranslation } from '../i18n';
import { extractFirstSafeUrl } from '../utils/urlLinks';
import { useTabList } from '../hooks/useTabList';
import {
  ROOM_BROADCAST_CHANNEL,
  buildDmChannelList,
  filterMessagesForChannel,
  filterOutboxMessagesForChannel,
  isOwnChatMessage,
} from '../utils/chatChannels';

interface PeerChatProps {
  devices: ConnectedDevice[];
  roomDirectory?: RoomDirectoryEntry[];
  myDeviceId: string;
  deviceName: string;
  chatMessages: ChatMessage[];
  outboxMessages?: PendingOutboxMessage[];
  onSendMessage: (text: string, targetId?: string | null, targetName?: string | null) => boolean;
  onQueueMessage?: (text: string, targetId: string, targetName?: string | null) => boolean;
  onUpdateOutboxMessage?: (id: string, text: string) => boolean;
  onCancelOutboxMessage?: (id: string) => void;
  onRetryOutboxMessage?: (id: string) => boolean;
  onPasteFiles?: (clipboardData: DataTransfer | null) => boolean;
  onRingDevice: (target: RingTarget, targetDeviceId?: string, targetLabel?: string) => void;
  onOpenPairing?: () => void;
  onClearChat?: () => Promise<boolean> | void;
  isHost?: boolean;
  showToast: (msg: string) => void;
  isMac: boolean;
  isWindows?: boolean;
  serverInfo?: ServerInfo | null;
  initialDraft?: string;
  onConsumeDraft?: () => void;
  activeChannelId?: string;
  onSelectChannel?: (channelId: string) => void;
  unreadByChannel?: Record<string, number>;
}

export const PeerChat: React.FC<PeerChatProps> = ({
  devices,
  roomDirectory = [],
  myDeviceId,
  deviceName,
  chatMessages,
  outboxMessages = [],
  onSendMessage,
  onQueueMessage,
  onUpdateOutboxMessage,
  onCancelOutboxMessage,
  onRetryOutboxMessage,
  onPasteFiles,
  onRingDevice,
  onOpenPairing,
  onClearChat,
  isHost: isHostProp,
  showToast,
  isMac,
  isWindows = false,
  serverInfo,
  initialDraft,
  onConsumeDraft,
  activeChannelId: controlledChannelId,
  onSelectChannel,
  unreadByChannel = {},
}) => {
  const { t, locale } = useTranslation();
  const [inputText, setInputText] = useState(initialDraft || '');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [isClearConfirmOpen, setIsClearConfirmOpen] = useState(false);
  const [uncontrolledChannelId, setUncontrolledChannelId] = useState<string>(ROOM_BROADCAST_CHANNEL);
  const [dismissedChannelIds, setDismissedChannelIds] = useState<Set<string>>(() => new Set());
  const [editingOutboxId, setEditingOutboxId] = useState<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const composerInputRef = useRef<HTMLInputElement | null>(null);

  const activeChannelId = controlledChannelId ?? uncontrolledChannelId;
  const handleSelectChannel = useCallback(
    (channelId: string) => {
      setEditingOutboxId(null);
      setDismissedChannelIds((prev) => {
        if (!prev.has(channelId)) return prev;
        const next = new Set(prev);
        next.delete(channelId);
        return next;
      });
      if (onSelectChannel) {
        onSelectChannel(channelId);
      } else {
        setUncontrolledChannelId(channelId);
      }
    },
    [onSelectChannel]
  );

  const handleDismissOfflineChannel = (channelId: string) => {
    if (outboxMessages.some((msg) => msg.targetId === channelId)) {
      return;
    }
    setDismissedChannelIds((prev) => {
      const next = new Set(prev);
      next.add(channelId);
      return next;
    });
    if (activeChannelId === channelId) {
      handleSelectChannel(ROOM_BROADCAST_CHANNEL);
    }
  };

  const [prevInitialDraft, setPrevInitialDraft] = useState(initialDraft);
  if (initialDraft !== prevInitialDraft) {
    setPrevInitialDraft(initialDraft);
    if (initialDraft) {
      setInputText(initialDraft);
    }
  }

  useEffect(() => {
    if (initialDraft) {
      onConsumeDraft?.();
    }
  }, [initialDraft, onConsumeDraft]);

  const isHost = Boolean(isHostProp ?? serverInfo?.isHost);
  const canClearChat = isHost;
  const hostLabel = getHostLabel(serverInfo || { isMac, isWindows });

  const [prevCanClearChat, setPrevCanClearChat] = useState(canClearChat);
  if (canClearChat !== prevCanClearChat) {
    setPrevCanClearChat(canClearChat);
    if (!canClearChat) {
      setIsClearConfirmOpen(false);
    }
  }

  const otherDevices = useMemo(
    () => devices.filter((d) => d.id !== myDeviceId),
    [devices, myDeviceId]
  );

  const isBroadcastChannel = !activeChannelId || activeChannelId === ROOM_BROADCAST_CHANNEL;
  const activeTabId = isBroadcastChannel ? ROOM_BROADCAST_CHANNEL : activeChannelId;
  const dmChannels = useMemo(
    () =>
      buildDmChannelList({
        otherDevices,
        chatMessages,
        unreadByChannel,
        outboxMessages,
        myDeviceId,
        activeChannelId,
        roomDirectory,
        dismissedChannelIds,
      }),
    [
      otherDevices,
      chatMessages,
      unreadByChannel,
      outboxMessages,
      myDeviceId,
      activeChannelId,
      roomDirectory,
      dismissedChannelIds,
    ]
  );

  const selectedChannel = useMemo(
    () => (isBroadcastChannel ? null : dmChannels.find((c) => c.id === activeChannelId) || null),
    [isBroadcastChannel, dmChannels, activeChannelId]
  );

  const channelTabIds = useMemo<string[]>(
    () => [ROOM_BROADCAST_CHANNEL, ...dmChannels.map((channel) => channel.id)],
    [dmChannels]
  );

  const {
    getTabListProps,
    getTabProps,
    getTabPanelProps,
  } = useTabList<string>({
    tabs: channelTabIds,
    activeTab: activeTabId,
    onChange: handleSelectChannel,
    label: t('chat.channelsLabel'),
    panelMode: 'shared',
  });

  const visibleMessages = useMemo(
    () => filterMessagesForChannel(chatMessages, activeChannelId, myDeviceId),
    [chatMessages, activeChannelId, myDeviceId]
  );

  const visibleOutboxMessages = useMemo(
    () => filterOutboxMessagesForChannel(outboxMessages, activeChannelId),
    [outboxMessages, activeChannelId]
  );

  const activeEditingOutbox = useMemo(
    () => (editingOutboxId ? visibleOutboxMessages.find((m) => m.id === editingOutboxId) || null : null),
    [editingOutboxId, visibleOutboxMessages]
  );

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [visibleMessages.length, visibleOutboxMessages.length, activeChannelId]);

  const hasAnyPeerOnline = otherDevices.length > 0;
  const hasMobilePeer = otherDevices.some((d) => d.os === 'Android' || d.os === 'iOS');
  const isSelectedPeerOnline = isBroadcastChannel ? hasAnyPeerOnline : Boolean(selectedChannel?.isOnline);
  const isSelectedChannelDismissBlocked =
    !isBroadcastChannel &&
    !isSelectedPeerOnline &&
    (selectedChannel?.queuedCount ?? visibleOutboxMessages.length) > 0;
  const selectedPeerName = selectedChannel ? selectedChannel.name : activeChannelId;
  const selectedPeerOs = selectedChannel?.os || selectedPeerName || (isHost ? 'Android' : hostLabel);

  const headerTitle = isBroadcastChannel
    ? t('chat.roomBroadcast')
    : selectedPeerName;
  const headerSubtitle = isBroadcastChannel
    ? (hasAnyPeerOnline
        ? t('chat.roomSubtitle', { count: otherDevices.length })
        : t('header.noPeers'))
    : (isSelectedPeerOnline
        ? t('chat.privateSubtitle')
        : t('chat.privateOfflineSubtitle'));

  const composerPlaceholder = isBroadcastChannel
    ? t('chat.broadcastPlaceholder')
    : isSelectedPeerOnline
      ? t('chat.privatePlaceholder', { name: selectedPeerName })
      : t('chat.queuePlaceholder', { name: selectedPeerName });

  const startEditingOutbox = (item: PendingOutboxMessage) => {
    setEditingOutboxId(item.id);
    setInputText(item.text);
    composerInputRef.current?.focus();
  };

  const cancelEditingOutbox = () => {
    setEditingOutboxId(null);
    setInputText('');
  };

  const handleCancelOutbox = (id: string) => {
    if (editingOutboxId === id) {
      setEditingOutboxId(null);
      setInputText('');
    }
    onCancelOutboxMessage?.(id);
  };

  const handleSend = (e?: React.SubmitEvent<HTMLFormElement>) => {
    if (e) e.preventDefault();
    const trimmed = inputText.trim();
    if (!trimmed) return;

    if (activeEditingOutbox && onUpdateOutboxMessage) {
      const updated = onUpdateOutboxMessage(activeEditingOutbox.id, trimmed);
      if (updated) {
        setEditingOutboxId(null);
        setInputText('');
      }
      return;
    }

    if (!isBroadcastChannel && !isSelectedPeerOnline) {
      if (onQueueMessage) {
        const queued = onQueueMessage(trimmed, activeChannelId, selectedPeerName);
        if (queued) {
          setInputText('');
        }
      }
      return;
    }

    const sent = isBroadcastChannel
      ? onSendMessage(trimmed)
      : onSendMessage(trimmed, activeChannelId, selectedPeerName);
    if (sent) setInputText('');
  };

  const handleCopy = async (text: string, id: string) => {
    const success = await copyToClipboard(text);
    if (success) {
      setCopiedId(id);
      showToast(t('common.copied'));
      setTimeout(() => setCopiedId(null), 2000);
    } else {
      showToast(t('pairing.linkCopyFailed'));
    }
  };

  const handleOpenRemoteUrl = async (url: string) => {
    let formatted = url;
    if (!/^https?:\/\//i.test(formatted)) {
      formatted = 'https://' + formatted;
    }
    try {
      const res = await fetch(serverUrl('/api/open-url'), {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ url: formatted }),
      });
      if (res.ok) {
        showToast(`Opened on ${hostLabel}`);
      } else if (res.status === 403) {
        const data = await res.json().catch(() => null);
        showToast(data?.error || `Only ${hostLabel} can open URLs in the host browser`);
      } else {
        showToast(`Failed to open on ${hostLabel}`);
      }
    } catch {
      showToast('Network error');
    }
  };

  const broadcastUnread = unreadByChannel[ROOM_BROADCAST_CHANNEL] || 0;

  return (
    <div className="max-w-3xl mx-auto w-full space-y-3">
      {!hasAnyPeerOnline && onOpenPairing && (
        <div
          className="ab-card-flush px-4 py-3 flex flex-wrap items-center justify-between gap-3"
          role="region"
          aria-label={t('chat.pairToChatAria')}
        >
          <p className="text-xs sm:text-sm" style={{ color: 'var(--text-secondary)' }}>
            {t('header.noPeers')}
          </p>
          <button
            type="button"
            onClick={onOpenPairing}
            className="ab-btn ab-btn-primary h-8 px-3 text-xs shrink-0"
          >
            <QrCode className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{t('header.pair')}</span>
          </button>
        </div>
      )}

      <div className="ab-card overflow-hidden flex flex-col h-[calc(100dvh-185px)] sm:h-[68dvh] min-h-[360px] max-h-[680px]">
        {/* Channel Switcher Bar */}
        <div
          {...getTabListProps()}
          className="px-4 sm:px-5 py-2.5 flex items-center gap-2 overflow-x-auto scrollbar-none shrink-0"
          style={{ borderBottom: '1px solid var(--border)' }}
        >
          <button
            {...getTabProps(ROOM_BROADCAST_CHANNEL)}
            className={`apple-press inline-flex items-center gap-1.5 min-h-[32px] px-3 py-1 rounded-full text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${INTERACTIVE_FOCUS_RING_CLASS}`}
            style={
              isBroadcastChannel
                ? {
                    background: 'var(--accent-soft)',
                    border: '1px solid var(--accent)',
                    color: 'var(--accent)',
                    fontWeight: 600,
                  }
                : {
                    background: 'var(--surface-alt)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-secondary)',
                  }
            }
          >
            {!isBroadcastChannel && broadcastUnread > 0 && (
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{ background: 'var(--accent)' }}
                aria-hidden="true"
              />
            )}
            <span>
              {otherDevices.length > 0
                ? t('chat.roomBroadcastCount', { count: otherDevices.length })
                : t('chat.roomBroadcast')}
            </span>
            {!isBroadcastChannel && broadcastUnread > 0 && (
              <span className="sr-only">
                {` ${t('chat.unreadLabel', { count: broadcastUnread })}`}
              </span>
            )}
          </button>

          {dmChannels.map((channel) => {
            const isSelected = activeTabId === channel.id;
            const tabProps = getTabProps(channel.id);
            return (
              <button
                key={channel.id}
                {...tabProps}
                onKeyDown={(e) => {
                  tabProps.onKeyDown(e);
                  if (!channel.isOnline && channel.queuedCount === 0 && e.key === 'Delete') {
                    e.preventDefault();
                    handleDismissOfflineChannel(channel.id);
                  }
                }}
                className={`apple-press inline-flex items-center gap-1.5 min-h-[32px] ${
                  channel.isOnline ? 'px-3' : 'ps-3 pe-1.5'
                } py-1 rounded-full text-xs whitespace-nowrap shrink-0 transition-colors ${
                  isSelected ? 'font-semibold' : 'font-medium'
                } ${INTERACTIVE_FOCUS_RING_CLASS}`}
                style={
                  isSelected
                    ? {
                        background: 'var(--accent-soft)',
                        border: '1px solid var(--accent)',
                        color: 'var(--accent)',
                      }
                    : {
                        background: channel.isOnline ? 'var(--surface-alt)' : 'var(--surface)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-secondary)',
                      }
                }
              >
                {isSelected && <Lock className="w-3 h-3 shrink-0" aria-hidden="true" />}
                {!isSelected && channel.unreadCount > 0 && (
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ background: 'var(--accent)' }}
                    aria-hidden="true"
                  />
                )}
                <span className={`truncate ${channel.isOnline ? 'max-w-[140px]' : 'max-w-[130px]'}`}>
                  {channel.name}
                </span>
                {!channel.isOnline && (
                  <>
                    <span
                      className="px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0"
                      style={{
                        background: 'var(--surface-alt)',
                        color: 'var(--text-tertiary)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      {t('common.offline')}
                    </span>
                    <span
                      aria-hidden="true"
                      title={
                        channel.queuedCount > 0
                          ? t('chat.dismissChannelBlocked')
                          : t('chat.dismissChannelAria', { name: channel.name })
                      }
                      onClick={(e) => {
                        e.stopPropagation();
                        if (channel.queuedCount > 0) return;
                        handleDismissOfflineChannel(channel.id);
                      }}
                      className={`inline-flex items-center justify-center w-5 h-5 rounded-full transition-opacity ${
                        channel.queuedCount > 0
                          ? 'opacity-35 cursor-not-allowed'
                          : 'opacity-70 hover:opacity-100'
                      }`}
                    >
                      <X className="w-3 h-3" />
                    </span>
                  </>
                )}
                {!isSelected && channel.unreadCount > 0 && (
                  <span className="sr-only">
                    {` ${t('chat.unreadLabel', { count: channel.unreadCount })}`}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div {...getTabPanelProps()} className="flex-1 flex flex-col min-h-0">
          {/* Clean Minimal Chat Header */}
        <div
          className="px-5 py-3.5 flex items-center justify-between gap-3 shrink-0"
          style={{ borderBottom: '1px solid var(--border)' }}
        >
          <div className="flex items-center gap-3 min-w-0">
            <div className="relative">
              <div
                className="w-9 h-9 rounded-xl flex items-center justify-center"
                style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
              >
                {isBroadcastChannel ? (
                  <Users
                    className="w-4 h-4"
                    style={{ color: hasAnyPeerOnline ? 'var(--accent)' : 'var(--text-tertiary)' }}
                    aria-hidden="true"
                  />
                ) : (
                  <DeviceOsIcon os={selectedPeerOs} className="w-5 h-5" active={isSelectedPeerOnline} />
                )}
              </div>
              <span
                className={`absolute -bottom-0.5 -end-0.5 w-2.5 h-2.5 rounded-full border-2 ${
                  isSelectedPeerOnline ? 'bg-emerald-500' : 'bg-amber-400'
                }`}
                style={{ borderColor: 'var(--surface)' }}
              />
            </div>

            <div className="min-w-0">
              <h1 className="font-display text-sm font-bold truncate" style={{ color: 'var(--text-primary)' }}>
                {headerTitle}
              </h1>
              <p className="text-[11px] font-mono truncate flex items-center gap-1" style={{ color: 'var(--text-tertiary)' }}>
                {!isBroadcastChannel && <Lock className="w-3 h-3 shrink-0" aria-hidden="true" />}
                <span className="truncate">{headerSubtitle}</span>
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {isHost || isMac || isWindows ? (
              <button
                type="button"
                onClick={() => onRingDevice('mobile')}
                disabled={!hasMobilePeer}
                className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
                title={t('tools.findPhone')}
              >
                <Volume2 className="w-3.5 h-3.5" style={{ color: 'var(--success)' }} />
                <span className="hidden sm:inline">{t('tools.ringDevice')}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => onRingDevice('mac')}
                disabled={!hasAnyPeerOnline}
                className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
                title={t('tools.pingHost')}
              >
                <Bell className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                <span className="hidden sm:inline">{t('tools.pingHost')}</span>
              </button>
            )}

            {!isBroadcastChannel && !isSelectedPeerOnline && (
              <button
                type="button"
                disabled={isSelectedChannelDismissBlocked}
                onClick={() => handleDismissOfflineChannel(activeChannelId)}
                className="apple-press p-2 rounded-lg ab-icon-btn-muted transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                title={
                  isSelectedChannelDismissBlocked
                    ? t('chat.dismissChannelBlocked')
                    : t('chat.dismissChannelAria', { name: selectedPeerName })
                }
                aria-label={
                  isSelectedChannelDismissBlocked
                    ? t('chat.dismissChannelBlocked')
                    : t('chat.dismissChannelAria', { name: selectedPeerName })
                }
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            )}

            {canClearChat && isBroadcastChannel && visibleMessages.length > 0 && onClearChat && (
              <button
                type="button"
                onClick={() => setIsClearConfirmOpen(true)}
                className="apple-press p-2 rounded-lg ab-icon-btn-muted transition-colors"
                title={t('chat.clearConfirm')}
                aria-label={t('chat.clearConfirm')}
              >
                <Trash2 className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        {/* Messages Stream */}
        <div
          role="log"
          aria-live="polite"
          aria-relevant="additions text"
          aria-label={headerTitle}
          className="flex-1 p-4 sm:p-5 overflow-y-auto space-y-3"
        >
          {visibleMessages.length === 0 && visibleOutboxMessages.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center px-4 max-w-sm mx-auto">
              {isBroadcastChannel ? (
                <M3AirDropIcon className="w-7 h-7 mb-3" filled style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
              ) : (
                <Lock className="w-6 h-6 mb-3" style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
              )}
              <p className="font-display text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                {isBroadcastChannel
                  ? t('chat.roomBroadcast')
                  : t('chat.privateEmptyTitle', { name: selectedPeerName })}
              </p>
              <p className="text-xs mt-1" style={{ color: 'var(--text-tertiary)' }}>
                {isBroadcastChannel
                  ? t('chat.broadcastEmptyHint')
                  : t('chat.privateEmptyHint', { name: selectedPeerName })}
              </p>
              <div className="mt-4 flex flex-wrap justify-center gap-2">
                {!hasAnyPeerOnline && onOpenPairing ? (
                  <button
                    type="button"
                    onClick={onOpenPairing}
                    className="ab-btn ab-btn-primary h-8 px-3.5 text-xs"
                  >
                    <QrCode className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{t('header.pair')}</span>
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => setInputText('Hello from ' + deviceName)}
                      className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
                    >
                      {t('chat.send')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setInputText('https://')}
                      className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
                    >
                      {t('common.share')}
                    </button>
                  </>
                )}
              </div>
            </div>
          ) : (
            <AnimatePresence initial={false}>
              {visibleMessages.map((msg, idx) => {
                const isMine = isOwnChatMessage(msg, myDeviceId, deviceName);
                const detectedUrl = extractFirstSafeUrl(msg.text);
                const isCopied = copiedId === msg.id;

                return (
                  <m.div
                    key={msg.id || idx}
                    initial={{ opacity: 0, y: 4 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.14 }}
                    className={`flex items-end gap-2 ${isMine ? 'justify-end' : 'justify-start'}`}
                  >
                    {!isMine && (
                      <div
                        className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 mb-0.5"
                        style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                      >
                        <DeviceOsIcon os={msg.from || selectedPeerOs} className="w-4 h-4" active />
                      </div>
                    )}

                    <div className="flex flex-col max-w-[82%] sm:max-w-[70%]">
                      {!isMine && (
                        <span className="text-[10px] font-medium mb-1 ps-1" style={{ color: 'var(--text-tertiary)' }}>
                          {msg.from}
                        </span>
                      )}

                      <div
                        className={`rounded-2xl px-3.5 py-2.5 ${isMine ? 'rounded-ee-sm' : 'rounded-es-sm'}`}
                        style={
                          isMine
                            ? { background: 'var(--text-primary)', color: 'var(--surface)' }
                            : { background: 'var(--surface-alt)', border: '1px solid var(--border)', color: 'var(--text-primary)' }
                        }
                      >
                        <p className="text-xs sm:text-sm leading-relaxed break-words whitespace-pre-wrap select-text">
                          <LinkifiedText
                            text={msg.text}
                            linkClassName={
                              isMine
                                ? 'underline underline-offset-2 text-current hover:opacity-80 select-text'
                                : 'underline underline-offset-2 text-[var(--accent)] hover:opacity-80 select-text'
                            }
                          />
                        </p>

                        {detectedUrl && (
                          <div
                            className="mt-2 p-2 rounded-lg flex items-center justify-between gap-2 text-xs"
                            style={{
                              background: isMine ? 'rgba(255,255,255,0.12)' : 'var(--surface)',
                              border: isMine ? '1px solid rgba(255,255,255,0.18)' : '1px solid var(--border)',
                            }}
                          >
                            <div className="flex items-center gap-1.5 min-w-0">
                              <Globe className="w-3.5 h-3.5 shrink-0 opacity-75" />
                              <span className="text-[11px] font-mono truncate">
                                {detectedUrl.text.replace(/^https?:\/\//i, '')}
                              </span>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                type="button"
                                onClick={() => handleCopy(detectedUrl.href, `url-${msg.id}`)}
                                className="apple-press ab-target-min px-2.5 py-1 rounded text-[11px] font-semibold bg-black/15 dark:bg-white/15"
                              >
                                {copiedId === `url-${msg.id}` ? t('common.copied') : t('common.copy')}
                              </button>
                              {isHost ? (
                                <button
                                  type="button"
                                  onClick={() => handleOpenRemoteUrl(detectedUrl.href)}
                                  className="apple-press ab-target-min px-2.5 py-1 rounded text-[11px] font-semibold ab-btn-accent transition-colors"
                                >
                                  {t('common.open')}
                                </button>
                              ) : (
                                <ExternalOpenLink
                                  href={detectedUrl.href}
                                  className="apple-press ab-target-min px-2.5 py-1 rounded text-[11px] font-semibold ab-btn-accent transition-colors inline-flex items-center"
                                >
                                  {t('common.open')}
                                </ExternalOpenLink>
                              )}
                            </div>
                          </div>
                        )}

                        <div className="mt-1 flex items-center justify-end gap-1.5 text-[10px] font-mono opacity-60">
                          <span>
                            {new Date(msg.timestamp).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleCopy(msg.text, msg.id)}
                            className="apple-press min-w-6 min-h-6 p-1.5 inline-flex items-center justify-center shrink-0 rounded"
                            title={t('common.copy')}
                            aria-label={t('common.copy')}
                          >
                            {isCopied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                          </button>
                        </div>
                      </div>
                    </div>
                  </m.div>
                );
              })}

              {visibleOutboxMessages.map((item) => {
                const statusLabel =
                  item.status === 'sending'
                    ? t('chat.outboxSending')
                    : item.status === 'rejected'
                      ? t('chat.outboxRejected')
                      : t('chat.outboxQueued');
                const isEditingItem = activeEditingOutbox?.id === item.id;

                return (
                  <m.div
                    key={`outbox-${item.id}`}
                    initial={{ opacity: 0, y: 4 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.14 }}
                    className="flex items-end justify-end gap-2"
                  >
                    <div className="flex flex-col max-w-[82%] sm:max-w-[74%]">
                      <div
                        className="rounded-2xl rounded-ee-sm px-3.5 py-2.5 border border-dashed"
                        style={{
                          background: 'var(--accent-soft)',
                          borderColor: isEditingItem
                            ? 'var(--accent)'
                            : item.status === 'rejected'
                              ? 'var(--status-warning-text, var(--accent))'
                              : 'var(--accent)',
                          color: 'var(--text-primary)',
                        }}
                      >
                        <p className="text-xs sm:text-sm leading-relaxed break-words whitespace-pre-wrap select-text">
                          {item.text}
                        </p>

                        <div
                          className="mt-2 pt-1.5 border-t flex flex-wrap items-center justify-between gap-3 text-[11px]"
                          style={{ borderColor: 'var(--border)' }}
                        >
                          <span
                            className="font-medium"
                            style={{
                              color:
                                item.status === 'rejected'
                                  ? 'var(--status-warning-text, var(--accent))'
                                  : 'var(--accent)',
                            }}
                          >
                            {statusLabel}
                          </span>

                          <div className="flex items-center gap-2.5">
                            {(item.status === 'rejected' || item.status === 'queued') && isSelectedPeerOnline && onRetryOutboxMessage && (
                              <button
                                type="button"
                                onClick={() => onRetryOutboxMessage(item.id)}
                                className={`apple-press font-semibold hover:underline ${INTERACTIVE_FOCUS_RING_CLASS}`}
                                style={{ color: 'var(--accent)' }}
                              >
                                {t('common.retry')}
                              </button>
                            )}
                            {item.status !== 'sending' && onUpdateOutboxMessage && (
                              <button
                                type="button"
                                onClick={() => startEditingOutbox(item)}
                                className={`apple-press font-medium hover:underline ${INTERACTIVE_FOCUS_RING_CLASS}`}
                                style={{ color: 'var(--accent)' }}
                              >
                                {t('common.edit')}
                              </button>
                            )}
                            {onCancelOutboxMessage && (
                              <button
                                type="button"
                                onClick={() => handleCancelOutbox(item.id)}
                                className={`apple-press font-medium hover:underline ${INTERACTIVE_FOCUS_RING_CLASS}`}
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                {t('common.cancel')}
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  </m.div>
                );
              })}
            </AnimatePresence>
          )}
          <div ref={messagesEndRef} />
        </div>

        {/* Composer */}
        <div className="p-3 sm:p-4 shrink-0 space-y-2" style={{ borderTop: '1px solid var(--border)' }}>
          {activeEditingOutbox && (
            <div className="flex items-center justify-between gap-2 px-1 text-xs">
              <span className="font-medium" style={{ color: 'var(--accent)' }}>
                {t('chat.editingQueued')}
              </span>
              <button
                type="button"
                onClick={cancelEditingOutbox}
                className={`text-xs font-medium hover:underline ${INTERACTIVE_FOCUS_RING_CLASS}`}
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('common.cancel')}
              </button>
            </div>
          )}
          <form onSubmit={handleSend} className="flex items-center gap-2">
            <input
              ref={composerInputRef}
              type="text"
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onPaste={(e) => {
                if (onPasteFiles?.(e.clipboardData)) {
                  e.preventDefault();
                  e.stopPropagation();
                  e.nativeEvent.stopPropagation();
                }
              }}
              placeholder={composerPlaceholder}
              className="ab-input flex-1 h-10 px-3.5 text-sm"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  handleSend();
                } else if (e.key === 'Escape' && activeEditingOutbox) {
                  e.preventDefault();
                  cancelEditingOutbox();
                }
              }}
            />
            <button
              type="submit"
              disabled={!inputText.trim()}
              className="ab-btn ab-btn-primary w-10 h-10 p-0 shrink-0"
              title={
                activeEditingOutbox
                  ? t('common.save')
                  : !isBroadcastChannel && !isSelectedPeerOnline
                    ? t('chat.queueMessageAria', { name: selectedPeerName })
                    : t('chat.send')
              }
              aria-label={
                activeEditingOutbox
                  ? t('common.save')
                  : !isBroadcastChannel && !isSelectedPeerOnline
                    ? t('chat.queueMessageAria', { name: selectedPeerName })
                    : t('chat.send')
              }
            >
              {activeEditingOutbox ? (
                <Check className="w-4 h-4" aria-hidden="true" />
              ) : !isBroadcastChannel && !isSelectedPeerOnline ? (
                <Clock className="w-4 h-4" aria-hidden="true" />
              ) : (
                <M3SendIcon className="w-4 h-4" />
              )}
            </button>
          </form>
        </div>
        </div>
      </div>

      <ConfirmModal
        isOpen={canClearChat && isClearConfirmOpen}
        title={t('chat.clearConfirm')}
        message={t('chat.clearConfirm')}
        confirmLabel={t('common.clearAll')}
        onConfirm={() => {
          setIsClearConfirmOpen(false);
          if (canClearChat && onClearChat) void onClearChat();
        }}
        onClose={() => setIsClearConfirmOpen(false)}
      />
    </div>
  );
};
