import { serverUrl } from '../utils/serverUrl';
import React, { useId, useState, useRef, useEffect, useMemo, useCallback, Suspense } from 'react';
import { m, AnimatePresence } from 'framer-motion';
import {
  Volume2,
  Bell,
  Globe,
  Trash2,
  Check,
  Copy,
  QrCode,
  Lock,
  Users,
  X,
  Clock,
  Paperclip,
  FileText,
  FileX2,
  Download,
  Eye,
  Film,
  Music,
  FileSpreadsheet,
  FileArchive,
  Loader2,
  Upload,
} from 'lucide-react';
import type {
  ConnectedDevice,
  ChatMessage,
  ChatAttachment,
  ServerInfo,
  RoomDirectoryEntry,
  PendingOutboxMessage,
  RingTarget,
} from '../hooks/useWebSocket';
import type { PreviewableFileItem } from './FilePreviewModal';
import { M3AirDropIcon, M3SendIcon } from './M3Icons';
import { DeviceOsIcon } from './DeviceOsIcon';
import { INTERACTIVE_FOCUS_RING_CLASS } from './InteractiveSurface';
import { CompactButton } from './CompactButton';
import { getHostLabel } from '../utils/deviceOs';
import { ConfirmModal } from './ConfirmModal';
import { LinkifiedText } from './LinkifiedText';
import { ExternalOpenLink } from './ExternalOpenLink';
import { copyToClipboard, extractFilesFromClipboardData } from '../utils/clipboard';
import { appendAuthQueryParams, getAuthHeaders } from '../utils/device';
import { useTranslation } from '../i18n';
import { extractFirstSafeUrl } from '../utils/urlLinks';
import { useTabList } from '../hooks/useTabList';
import { formatByteCount } from '../utils/formatDuration';
import { isPreviewableFile } from '../utils/filePreview';
import { partitionHiddenFiles, extractFilesFromList, scanDataTransferItems } from '../utils/folderUpload';
import {
  MAX_CHAT_ATTACHMENTS,
  MAX_CHAT_COMPOSER_LINES,
  buildChatAttachmentPaths,
  computeComposerTextareaHeight,
  isImageChatAttachment,
} from '../utils/chatAttachments';
import {
  ROOM_BROADCAST_CHANNEL,
  buildDmChannelList,
  filterMessagesForChannel,
  filterOutboxMessagesForChannel,
  isOwnChatMessage,
  resolveChatSenderLabel,
} from '../utils/chatChannels';
import type { PeerPreference } from '../utils/peerPreferences';

import { ModalLoadingShell } from './LoadingShells';
import { LazyFilePreviewModal } from '../utils/lazyRegistry';

const FilePreviewModal = LazyFilePreviewModal.Component;

function splitAttachmentName(filename: string): { base: string; ext: string; extLabel: string } {
  const dotIdx = filename.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < filename.length - 1 && filename.length - dotIdx <= 10) {
    const ext = filename.slice(dotIdx);
    return { base: filename.slice(0, dotIdx), ext, extLabel: ext.slice(1).toUpperCase() };
  }
  return { base: filename, ext: '', extLabel: '' };
}

function renderAttachmentTypeIcon(extLabel: string) {
  const lower = extLabel.toLowerCase();
  if (['mp4', 'mov', 'webm', 'm4v', 'ogv', 'mkv'].includes(lower)) {
    return <Film className="w-4 h-4" aria-hidden="true" />;
  }
  if (['mp3', 'm4a', 'wav', 'flac', 'aac', 'ogg'].includes(lower)) {
    return <Music className="w-4 h-4" aria-hidden="true" />;
  }
  if (['csv', 'tsv', 'xlsx', 'xls', 'parquet'].includes(lower)) {
    return <FileSpreadsheet className="w-4 h-4" aria-hidden="true" />;
  }
  if (['zip', 'tar', 'gz', 'xz', '7z', 'rar'].includes(lower)) {
    return <FileArchive className="w-4 h-4" aria-hidden="true" />;
  }
  return <FileText className="w-4 h-4" aria-hidden="true" />;
}

interface StagedChatFile {
  id: string;
  file: File;
  previewUrl?: string;
  isImage: boolean;
}

interface PeerChatProps {
  devices: ConnectedDevice[];
  roomDirectory?: RoomDirectoryEntry[];
  peerPreferences?: Record<string, PeerPreference>;
  myDeviceId: string;
  deviceName: string;
  chatMessages: ChatMessage[];
  outboxMessages?: PendingOutboxMessage[];
  onSendMessage: (
    text: string,
    targetId?: string | null,
    targetName?: string | null,
    attachments?: ChatAttachment[]
  ) => boolean;
  onQueueMessage?: (text: string, targetId: string, targetName?: string | null) => boolean;
  onUpdateOutboxMessage?: (id: string, text: string) => boolean;
  onCancelOutboxMessage?: (id: string) => void;
  onRetryOutboxMessage?: (id: string) => boolean;
  onPasteFiles?: (clipboardData: DataTransfer | null) => boolean;
  onUploadChatAttachments?: (files: File[], targetId?: string | null) => Promise<ChatAttachment[] | null>;
  onRegisterPasteHandler?: (handler: ((files: File[]) => boolean) | null) => void;
  allowUploads?: boolean;
  allowChat?: boolean;
  isOfficeLocked?: boolean;
  isConnected?: boolean;
  onRingDevice: (target: RingTarget, targetDeviceId?: string, targetLabel?: string) => void;
  onOpenPairing?: () => void;
  onClearChat?: () => Promise<boolean> | void;
  isHost?: boolean;
  showToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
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
  peerPreferences = {},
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
  onUploadChatAttachments,
  onRegisterPasteHandler,
  allowUploads = true,
  allowChat = true,
  isOfficeLocked = false,
  isConnected = true,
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
  const composerInputId = useId();
  const [inputText, setInputText] = useState(initialDraft || '');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [isClearConfirmOpen, setIsClearConfirmOpen] = useState(false);
  const [uncontrolledChannelId, setUncontrolledChannelId] = useState<string>(ROOM_BROADCAST_CHANNEL);
  const [dismissedChannelIds, setDismissedChannelIds] = useState<Set<string>>(() => new Set());
  const [editingOutboxId, setEditingOutboxId] = useState<string | null>(null);
  const [stagedFiles, setStagedFiles] = useState<StagedChatFile[]>([]);
  const [isUploadingAttachments, setIsUploadingAttachments] = useState(false);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [rawFallbackKeys, setRawFallbackKeys] = useState<Set<string>>(() => new Set());
  const [unavailableKeys, setUnavailableKeys] = useState<Set<string>>(() => new Set());
  const [previewAttachment, setPreviewAttachment] = useState<PreviewableFileItem | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragCounterRef = useRef(0);
  const stagedFilesRef = useRef<StagedChatFile[]>([]);

  useEffect(() => {
    stagedFilesRef.current = stagedFiles;
  }, [stagedFiles]);

  useEffect(() => {
    return () => {
      for (const item of stagedFilesRef.current) {
        if (item.previewUrl) {
          URL.revokeObjectURL(item.previewUrl);
        }
      }
    };
  }, []);

  const clearStagedFiles = useCallback(() => {
    setStagedFiles((prev) => {
      for (const item of prev) {
        if (item.previewUrl) {
          URL.revokeObjectURL(item.previewUrl);
        }
      }
      return [];
    });
  }, []);

  const removeStagedFile = useCallback((id: string) => {
    setStagedFiles((prev) => {
      const target = prev.find((item) => item.id === id);
      if (target?.previewUrl) {
        URL.revokeObjectURL(target.previewUrl);
      }
      return prev.filter((item) => item.id !== id);
    });
  }, []);

  const activeChannelId = controlledChannelId ?? uncontrolledChannelId;
  const handleSelectChannel = useCallback(
    (channelId: string) => {
      setEditingOutboxId(null);
      clearStagedFiles();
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
    [onSelectChannel, clearStagedFiles]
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

  const devicesById = useMemo(() => {
    const map = new Map<string, ConnectedDevice>();
    for (const dev of devices) {
      if (dev?.id) map.set(dev.id, dev);
    }
    return map;
  }, [devices]);

  const directoryById = useMemo(() => {
    const map = new Map<string, RoomDirectoryEntry>();
    for (const entry of roomDirectory) {
      if (entry?.deviceId) map.set(entry.deviceId, entry);
    }
    return map;
  }, [roomDirectory]);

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
        peerPreferences,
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
      peerPreferences,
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
    labelKey: 'chat.channelsLabel',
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
  const isOfflineDm = !isBroadcastChannel && !isSelectedPeerOnline;
  const selectedPeerName = selectedChannel ? selectedChannel.name : activeChannelId;
  const selectedPeerOs = selectedChannel?.os || selectedPeerName || (isHost ? 'Android' : hostLabel);

  useEffect(() => {
    const el = composerInputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const style = window.getComputedStyle(el);
    const lineHeight = parseFloat(style.lineHeight) || 20;
    const paddingY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
    const { height, shouldScroll } = computeComposerTextareaHeight(
      el.scrollHeight,
      lineHeight,
      paddingY,
      MAX_CHAT_COMPOSER_LINES
    );
    el.style.height = `${height}px`;
    el.style.overflowY = shouldScroll ? 'auto' : 'hidden';
  }, [inputText, activeChannelId]);

  const stageChatFiles = useCallback(
    (rawFiles: File[]): boolean => {
      if (!rawFiles || rawFiles.length === 0) return false;

      if (isOfficeLocked) {
        showToast(t('chat.roomLockedAttachments'), 'error');
        return true;
      }
      if (!isConnected) {
        showToast(t('chat.notConnected'), 'error');
        return true;
      }
      if (!isHost && !allowUploads) {
        showToast(t('chat.uploadsDisabledByHost'), 'error');
        return true;
      }
      if (!isHost && !allowChat) {
        showToast(t('chat.chatDisabledByHost'), 'error');
        return true;
      }
      if (isOfflineDm) {
        showToast(t('chat.offlineAttachmentsHint', { name: selectedPeerName }), 'error');
        return true;
      }

      const normalized = rawFiles.map((file) => ({
        file,
        relativePath: file.name,
      }));
      const { shareable, skippedHidden } = partitionHiddenFiles(normalized);
      if (shareable.length === 0) {
        showToast(t('chat.hiddenFilesBlocked'), 'error');
        return true;
      }
      if (skippedHidden.length > 0) {
        showToast(
          skippedHidden.length === 1
            ? t('chat.skippedHiddenOne')
            : t('chat.skippedHiddenMany', { count: skippedHidden.length.toLocaleString(locale) }),
          'info'
        );
      }

      setStagedFiles((prev) => {
        const remainingSlots = Math.max(0, MAX_CHAT_ATTACHMENTS - prev.length);
        if (remainingSlots === 0) return prev;
        const toAdd: StagedChatFile[] = shareable.slice(0, remainingSlots).map((entry) => {
          const isImage = isImageChatAttachment({ name: entry.file.name, mimetype: entry.file.type });
          return {
            id: `staged_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            file: entry.file,
            isImage,
            previewUrl: isImage ? URL.createObjectURL(entry.file) : undefined,
          };
        });
        return [...prev, ...toAdd];
      });

      composerInputRef.current?.focus();
      return true;
    },
    [isOfficeLocked, isConnected, isHost, allowUploads, allowChat, isOfflineDm, selectedPeerName, showToast, t, locale]
  );

  useEffect(() => {
    if (!onRegisterPasteHandler) return;
    onRegisterPasteHandler(stageChatFiles);
    return () => {
      onRegisterPasteHandler(null);
    };
  }, [onRegisterPasteHandler, stageChatFiles]);

  const handleAttachmentInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (files.length > 0) {
      stageChatFiles(files);
    }
  };

  const handleAttachButtonClick = () => {
    if (isOfficeLocked) {
      showToast(t('chat.roomLockedAttachments'), 'error');
      return;
    }
    if (!isConnected) {
      showToast(t('chat.notConnected'), 'error');
      return;
    }
    if (!isHost && !allowUploads) {
      showToast(t('chat.uploadsDisabledByHost'), 'error');
      return;
    }
    if (isOfflineDm) {
      showToast(t('chat.offlineAttachmentsHint', { name: selectedPeerName }), 'error');
      return;
    }
    fileInputRef.current?.click();
  };

  const handleThreadDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current += 1;
    setIsDraggingFiles(true);
  };

  const handleThreadDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
  };

  const handleThreadDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
    if (dragCounterRef.current === 0) {
      setIsDraggingFiles(false);
    }
  };

  const handleThreadDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer) return;
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current = 0;
    setIsDraggingFiles(false);
    try {
      const scanned = await scanDataTransferItems(e.dataTransfer.items);
      if (scanned.length > 0) {
        stageChatFiles(scanned.map((entry) => entry.file));
        return;
      }
      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        const extracted = extractFilesFromList(e.dataTransfer.files);
        stageChatFiles(extracted.map((entry) => entry.file));
      }
    } catch (error) {
      showToast(
        error instanceof Error ? error.message : t('chat.dropReadFailed'),
        'error'
      );
    }
  };

  const handleDownloadAttachment = useCallback(
    async (att: ChatAttachment, attachmentKey: string) => {
      const { downloadPath } = buildChatAttachmentPaths(att);
      const authUrl = appendAuthQueryParams(serverUrl(downloadPath));
      try {
        const headRes = await fetch(authUrl, {
          method: 'HEAD',
          headers: getAuthHeaders(),
        });
        if (headRes.status === 404 || headRes.status === 410) {
          setUnavailableKeys((prev) => {
            const next = new Set(prev);
            next.add(attachmentKey);
            return next;
          });
          showToast(t('chat.attachmentUnavailable'), 'error');
          return;
        }
        if (headRes.status === 403) {
          showToast(t('chat.downloadPermissionDenied'), 'error');
          return;
        }
      } catch {
        // Proceed to browser download fallback if HEAD fails transiently
      }

      const link = document.createElement('a');
      link.href = authUrl;
      link.download = att.name;
      link.rel = 'noopener noreferrer';
      document.body.appendChild(link);
      link.click();
      link.remove();
    },
    [showToast, t]
  );

  const visiblePreviewableAttachments = useMemo<PreviewableFileItem[]>(() => {
    const items: PreviewableFileItem[] = [];
    for (const msg of visibleMessages) {
      if (!Array.isArray(msg.attachments)) continue;
      for (const att of msg.attachments) {
        if (isPreviewableFile(att.name, false)) {
          items.push({
            name: att.name,
            relativePath: att.relativePath,
            path: buildChatAttachmentPaths(att).downloadPath,
            size: att.size,
            mimetype: att.mimetype,
            uploadedAt: att.uploadedAt,
          });
        }
      }
    }
    return items;
  }, [visibleMessages]);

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

  const composerLabel = isBroadcastChannel
    ? t('chat.composerLabelBroadcast')
    : isSelectedPeerOnline
      ? t('chat.composerLabelPrivate', { name: selectedPeerName })
      : t('chat.composerLabelQueue', { name: selectedPeerName });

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

  const handleSend = async (e?: React.SubmitEvent<HTMLFormElement>) => {
    if (e) e.preventDefault();
    if (isUploadingAttachments) return;
    const trimmed = inputText.trim();
    const hasStaged = stagedFiles.length > 0;

    if (activeEditingOutbox && onUpdateOutboxMessage) {
      const editingHasAttachments = Boolean(
        activeEditingOutbox.attachments && activeEditingOutbox.attachments.length > 0
      );
      if (!trimmed && !editingHasAttachments) return;
      const updated = onUpdateOutboxMessage(activeEditingOutbox.id, trimmed);
      if (updated) {
        setEditingOutboxId(null);
        setInputText('');
      }
      return;
    }

    if (!trimmed && !hasStaged) return;

    if (isOfflineDm) {
      if (hasStaged) {
        showToast(t('chat.offlineAttachmentsHint', { name: selectedPeerName }), 'error');
        return;
      }
      if (onQueueMessage && trimmed) {
        const queued = onQueueMessage(trimmed, activeChannelId, selectedPeerName);
        if (queued) {
          setInputText('');
        }
      }
      return;
    }

    if (hasStaged) {
      if (!onUploadChatAttachments) return;
      setIsUploadingAttachments(true);
      try {
        const uploaded = await onUploadChatAttachments(
          stagedFiles.map((item) => item.file),
          isBroadcastChannel ? null : activeChannelId
        );
        if (!uploaded || uploaded.length === 0) {
          return;
        }
        const sent = isBroadcastChannel
          ? onSendMessage(trimmed, undefined, undefined, uploaded)
          : onSendMessage(trimmed, activeChannelId, selectedPeerName, uploaded);
        if (sent) {
          setInputText('');
          clearStagedFiles();
        }
      } finally {
        setIsUploadingAttachments(false);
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
        showToast(t('chat.openedOnHost', { host: hostLabel }));
      } else if (res.status === 403) {
        const data = await res.json().catch(() => null);
        showToast(data?.error || t('chat.onlyHostCanOpenUrls', { host: hostLabel }));
      } else {
        showToast(t('chat.openOnHostFailed', { host: hostLabel }));
      }
    } catch {
      showToast(t('chat.networkError'));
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

      <div
        className="ab-card relative overflow-hidden flex flex-col h-[calc(100dvh-185px)] sm:h-[68dvh] min-h-[360px] max-h-[680px]"
        onDragEnter={handleThreadDragEnter}
        onDragOver={handleThreadDragOver}
        onDragLeave={handleThreadDragLeave}
        onDrop={(e) => void handleThreadDrop(e)}
      >
        {isDraggingFiles && (
          <div
            className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 backdrop-blur-xs pointer-events-none"
            style={{
              background: 'color-mix(in srgb, var(--surface) 88%, transparent)',
              border: '2px dashed var(--accent)',
            }}
          >
            <div
              className="w-12 h-12 rounded-2xl flex items-center justify-center"
              style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
            >
              <Upload className="w-6 h-6" aria-hidden="true" />
            </div>
            <p className="font-display text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
              {t('chat.dropFilesHint', { target: headerTitle })}
            </p>
          </div>
        )}
        {/* Channel Switcher Bar */}
        <div
          className="px-4 sm:px-5 py-2.5 flex items-center gap-2 overflow-x-auto scrollbar-none shrink-0"
          style={{ borderBottom: '1px solid var(--border)' }}
        >
          <div {...getTabListProps()} className="contents">
            <button
              {...getTabProps(ROOM_BROADCAST_CHANNEL)}
              className={`apple-press inline-flex items-center gap-1.5 min-h-[32px] px-3 py-1 rounded-full text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${INTERACTIVE_FOCUS_RING_CLASS}`}
              style={
                isBroadcastChannel
                  ? {
                      order: 0,
                      background: 'var(--accent-soft)',
                      border: '1px solid var(--accent)',
                      color: 'var(--accent)',
                      fontWeight: 600,
                    }
                  : {
                      order: 0,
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

            {dmChannels.map((channel, index) => {
              const isSelected = activeTabId === channel.id;
              const tabProps = getTabProps(channel.id);
              const tabOrder = (index + 1) * 2;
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
                  className={`apple-press inline-flex items-center gap-1.5 min-h-[32px] px-3 py-1 rounded-full text-xs whitespace-nowrap shrink-0 transition-colors ${
                    isSelected ? 'font-semibold' : 'font-medium'
                  } ${INTERACTIVE_FOCUS_RING_CLASS}`}
                  style={
                    isSelected
                      ? {
                          order: tabOrder,
                          background: 'var(--accent-soft)',
                          border: '1px solid var(--accent)',
                          color: 'var(--accent)',
                        }
                      : {
                          order: tabOrder,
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

          {dmChannels.map((channel, index) => {
            if (channel.isOnline) return null;
            const isDismissBlocked = channel.queuedCount > 0;
            return (
              <CompactButton
                key={`dismiss-${channel.id}`}
                variant="icon"
                disabled={isDismissBlocked}
                onClick={() => handleDismissOfflineChannel(channel.id)}
                title={
                  isDismissBlocked
                    ? t('chat.dismissChannelBlocked')
                    : t('chat.dismissChannelAria', { name: channel.name })
                }
                aria-label={
                  isDismissBlocked
                    ? t('chat.dismissChannelBlocked')
                    : t('chat.dismissChannelAria', { name: channel.name })
                }
                className={`apple-press w-7 h-7 -ms-1 rounded-full shrink-0 transition-colors ${
                  isDismissBlocked
                    ? 'opacity-35 cursor-not-allowed'
                    : 'opacity-80 hover:opacity-100'
                }`}
                style={{
                  order: (index + 1) * 2 + 1,
                  background: 'var(--surface-alt)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-secondary)',
                }}
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </CompactButton>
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
                          {resolveChatSenderLabel(msg, {
                            devicesById,
                            directoryById,
                            peerPreferences,
                          })}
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
                        {msg.text.trim().length > 0 && (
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
                        )}

                        {Array.isArray(msg.attachments) && msg.attachments.length > 0 && (
                          <div className={`${msg.text.trim().length > 0 ? 'mt-2.5' : ''} space-y-2`}>
                            {msg.attachments.map((att, attIdx) => {
                              const attKey = `${msg.id}:${attIdx}:${att.relativePath}`;
                              const isUnavailable = unavailableKeys.has(attKey);
                              const isImage = isImageChatAttachment(att);
                              const canPreview = isPreviewableFile(att.name, false);
                              const { thumbnailPath, rawPreviewPath, downloadPath } = buildChatAttachmentPaths(att);
                              const useRaw = rawFallbackKeys.has(attKey);
                              const imageSrc = appendAuthQueryParams(
                                serverUrl(useRaw ? rawPreviewPath : thumbnailPath)
                              );

                              const openPreview = () => {
                                if (isUnavailable || !canPreview) return;
                                setPreviewAttachment({
                                  name: att.name,
                                  relativePath: att.relativePath,
                                  path: downloadPath,
                                  size: att.size,
                                  mimetype: att.mimetype,
                                  uploadedAt: att.uploadedAt,
                                });
                              };

                              if (isUnavailable) {
                                return (
                                  <div
                                    key={attKey}
                                    className="flex items-center gap-2.5 p-2.5 rounded-xl"
                                    style={{
                                      background: isMine ? 'rgba(255,255,255,0.08)' : 'var(--surface)',
                                      border: isMine
                                        ? '1px dashed rgba(255,255,255,0.22)'
                                        : '1px dashed var(--border)',
                                    }}
                                  >
                                    <div
                                      className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0 opacity-75"
                                      style={{
                                        background: isMine ? 'rgba(255,255,255,0.1)' : 'var(--surface-alt)',
                                      }}
                                    >
                                      <FileX2 className="w-4 h-4" aria-hidden="true" />
                                    </div>
                                    <div className="min-w-0 flex-1">
                                      <p className="text-xs font-medium truncate line-through opacity-75">
                                        {att.name}
                                      </p>
                                      <p className="text-[11px] opacity-70 truncate">
                                        {t('chat.attachmentUnavailable')}
                                      </p>
                                    </div>
                                  </div>
                                );
                              }

                              if (isImage) {
                                const imgCardBg = isMine
                                  ? 'color-mix(in srgb, currentColor 9%, transparent)'
                                  : 'var(--surface)';
                                const imgCardBorder = isMine
                                  ? '1px solid color-mix(in srgb, currentColor 18%, transparent)'
                                  : '1px solid var(--border)';
                                const imgText = isMine ? 'currentColor' : 'var(--text-primary)';
                                const imgMuted = isMine
                                  ? 'color-mix(in srgb, currentColor 72%, transparent)'
                                  : 'var(--text-tertiary)';
                                const { base, ext } = splitAttachmentName(att.name);
                                return (
                                  <div
                                    key={attKey}
                                    className="rounded-xl overflow-hidden"
                                    style={{
                                      background: imgCardBg,
                                      border: imgCardBorder,
                                      color: imgText,
                                    }}
                                  >
                                    <button
                                      type="button"
                                      onClick={openPreview}
                                      className={`block w-full text-start overflow-hidden bg-black/5 dark:bg-black/20 ${
                                        isMine
                                          ? 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current focus-visible:ring-inset'
                                          : INTERACTIVE_FOCUS_RING_CLASS
                                      }`}
                                      aria-label={`${t('common.preview')}: ${att.name}`}
                                    >
                                      <img
                                        src={imageSrc}
                                        alt={att.name}
                                        className="w-full max-h-52 object-cover block"
                                        loading="lazy"
                                        onError={() => {
                                          if (!useRaw) {
                                            setRawFallbackKeys((prev) => {
                                              const next = new Set(prev);
                                              next.add(attKey);
                                              return next;
                                            });
                                          } else {
                                            setUnavailableKeys((prev) => {
                                              const next = new Set(prev);
                                              next.add(attKey);
                                              return next;
                                            });
                                          }
                                        }}
                                      />
                                    </button>
                                    <div
                                      className="px-3 py-2 flex items-center justify-between gap-2"
                                      style={{ borderTop: imgCardBorder }}
                                    >
                                      <div className="min-w-0 flex items-center gap-2">
                                        <span className="min-w-0 inline-flex items-baseline text-xs font-medium" style={{ color: imgText }}>
                                          <span className="truncate">{base}</span>
                                          {ext && <span className="shrink-0">{ext}</span>}
                                        </span>
                                        <span className="text-[11px] font-mono shrink-0" style={{ color: imgMuted }}>
                                          {formatByteCount(att.size)}
                                        </span>
                                      </div>
                                      <button
                                        type="button"
                                        onClick={() => void handleDownloadAttachment(att, attKey)}
                                        className={`apple-press min-h-7 px-2.5 py-1 rounded-lg text-[11px] font-semibold inline-flex items-center gap-1 shrink-0 transition-opacity hover:opacity-85 ${
                                          isMine
                                            ? 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current'
                                            : INTERACTIVE_FOCUS_RING_CLASS
                                        }`}
                                        style={
                                          isMine
                                            ? {
                                                background: 'color-mix(in srgb, currentColor 14%, transparent)',
                                                border: '1px solid color-mix(in srgb, currentColor 22%, transparent)',
                                                color: imgText,
                                              }
                                            : {
                                                background: 'var(--surface-alt)',
                                                border: '1px solid var(--border)',
                                                color: 'var(--text-primary)',
                                              }
                                        }
                                      >
                                        <Download className="w-3 h-3" aria-hidden="true" />
                                        <span>{t('common.download')}</span>
                                      </button>
                                    </div>
                                  </div>
                                );
                              }

                              const { base, ext, extLabel } = splitAttachmentName(att.name);
                              const cardText = isMine ? 'currentColor' : 'var(--text-primary)';
                              const cardMuted = isMine
                                ? 'color-mix(in srgb, currentColor 72%, transparent)'
                                : 'var(--text-tertiary)';
                              const actionBtnFocus = isMine
                                ? 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current'
                                : INTERACTIVE_FOCUS_RING_CLASS;

                              return (
                                <div
                                  key={attKey}
                                  className="flex items-center justify-between gap-3 p-2.5 sm:p-3 rounded-xl"
                                  style={{
                                    background: isMine
                                      ? 'color-mix(in srgb, currentColor 9%, transparent)'
                                      : 'var(--surface)',
                                    border: isMine
                                      ? '1px solid color-mix(in srgb, currentColor 18%, transparent)'
                                      : '1px solid var(--border)',
                                    color: cardText,
                                  }}
                                >
                                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                                    <div
                                      className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0"
                                      style={
                                        isMine
                                          ? {
                                              background: 'color-mix(in srgb, currentColor 14%, transparent)',
                                              color: cardText,
                                            }
                                          : {
                                              background: 'var(--accent-soft)',
                                              border: '1px solid var(--border)',
                                              color: 'var(--accent)',
                                            }
                                      }
                                    >
                                      {renderAttachmentTypeIcon(extLabel)}
                                    </div>
                                    <div className="min-w-0 flex-1">
                                      {canPreview ? (
                                        <button
                                          type="button"
                                          onClick={openPreview}
                                          title={att.name}
                                          className={`inline-flex max-w-full items-baseline text-start text-xs sm:text-sm font-semibold leading-snug rounded-md px-1 -mx-1 py-0.5 hover:underline ${actionBtnFocus}`}
                                          style={{ color: cardText }}
                                        >
                                          <span className="truncate">{base}</span>
                                          {ext && <span className="shrink-0">{ext}</span>}
                                        </button>
                                      ) : (
                                        <p
                                          title={att.name}
                                          className="flex max-w-full items-baseline text-xs sm:text-sm font-semibold leading-snug"
                                          style={{ color: cardText }}
                                        >
                                          <span className="truncate">{base}</span>
                                          {ext && <span className="shrink-0">{ext}</span>}
                                        </p>
                                      )}
                                      <p className="text-[11px] font-mono mt-0.5 flex items-center gap-1.5" style={{ color: cardMuted }}>
                                        <span>{formatByteCount(att.size)}</span>
                                        {extLabel && (
                                          <>
                                            <span aria-hidden="true">·</span>
                                            <span>{extLabel}</span>
                                          </>
                                        )}
                                      </p>
                                    </div>
                                  </div>
                                  <div className="flex items-center gap-1.5 shrink-0">
                                    {canPreview && (
                                      <button
                                        type="button"
                                        onClick={openPreview}
                                        aria-label={`${t('common.preview')}: ${att.name}`}
                                        title={t('common.preview')}
                                        className={`apple-press min-h-7 min-w-7 px-2 py-1 rounded-lg text-xs font-medium inline-flex items-center justify-center transition-opacity hover:opacity-85 ${actionBtnFocus}`}
                                        style={
                                          isMine
                                            ? {
                                                background: 'color-mix(in srgb, currentColor 14%, transparent)',
                                                border: '1px solid color-mix(in srgb, currentColor 22%, transparent)',
                                                color: cardText,
                                              }
                                            : {
                                                background: 'var(--surface-alt)',
                                                border: '1px solid var(--border)',
                                                color: 'var(--text-primary)',
                                              }
                                        }
                                      >
                                        <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => void handleDownloadAttachment(att, attKey)}
                                      className={`apple-press min-h-7 px-2.5 py-1 rounded-lg text-xs font-medium shrink-0 inline-flex items-center gap-1.5 transition-opacity hover:opacity-85 ${actionBtnFocus}`}
                                      style={
                                        isMine
                                          ? {
                                              background: 'color-mix(in srgb, currentColor 14%, transparent)',
                                              border: '1px solid color-mix(in srgb, currentColor 22%, transparent)',
                                              color: cardText,
                                            }
                                          : {
                                              background: 'var(--surface-alt)',
                                              border: '1px solid var(--border)',
                                              color: 'var(--text-primary)',
                                            }
                                      }
                                    >
                                      <Download className="w-3.5 h-3.5" aria-hidden="true" />
                                      <span>{t('common.download')}</span>
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}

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
                          {msg.text.trim().length > 0 && (
                            <button
                              type="button"
                              onClick={() => handleCopy(msg.text, msg.id)}
                              className="apple-press min-w-6 min-h-6 p-1.5 inline-flex items-center justify-center shrink-0 rounded"
                              title={t('common.copy')}
                              aria-label={t('common.copy')}
                            >
                              {isCopied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                            </button>
                          )}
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
                        {item.text.trim().length > 0 && (
                          <p className="text-xs sm:text-sm leading-relaxed break-words whitespace-pre-wrap select-text">
                            {item.text}
                          </p>
                        )}

                        {Array.isArray(item.attachments) && item.attachments.length > 0 && (
                          <div className={item.text.trim().length > 0 ? 'mt-2 flex flex-wrap gap-1.5' : 'flex flex-wrap gap-1.5'}>
                            {item.attachments.map((att, attIdx) => (
                              <div
                                key={`${item.id}-outbox-att-${attIdx}-${att.relativePath}`}
                                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg max-w-full text-[11px]"
                                style={{
                                  background: 'var(--surface)',
                                  border: '1px solid var(--border)',
                                  color: 'var(--text-primary)',
                                }}
                              >
                                <FileText className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
                                <span className="font-medium truncate max-w-[180px]">{att.name}</span>
                                <span className="font-mono shrink-0" style={{ color: 'var(--text-tertiary)' }}>
                                  {formatByteCount(att.size)}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}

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

                          <div className="flex items-center gap-2">
                            {(item.status === 'rejected' || item.status === 'queued') && isSelectedPeerOnline && onRetryOutboxMessage && (
                              <CompactButton
                                variant="text"
                                onClick={() => onRetryOutboxMessage(item.id)}
                                className="apple-press font-semibold hover:underline"
                                style={{ color: 'var(--accent)' }}
                              >
                                {t('common.retry')}
                              </CompactButton>
                            )}
                            {item.status !== 'sending' && onUpdateOutboxMessage && (
                              <CompactButton
                                variant="text"
                                onClick={() => startEditingOutbox(item)}
                                className="apple-press font-medium hover:underline"
                                style={{ color: 'var(--accent)' }}
                              >
                                {t('common.edit')}
                              </CompactButton>
                            )}
                            {onCancelOutboxMessage && (
                              <CompactButton
                                variant="text"
                                onClick={() => handleCancelOutbox(item.id)}
                                className="apple-press font-medium hover:underline"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                {t('common.cancel')}
                              </CompactButton>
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
        <div className="p-3 sm:p-4 shrink-0 space-y-2.5" style={{ borderTop: '1px solid var(--border)' }}>
          {activeEditingOutbox && (
            <div className="flex items-center justify-between gap-2 px-1 text-xs">
              <span className="font-medium" style={{ color: 'var(--accent)' }}>
                {t('chat.editingQueued')}
              </span>
              <CompactButton
                variant="text"
                onClick={cancelEditingOutbox}
                className="text-xs font-medium hover:underline"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('common.cancel')}
              </CompactButton>
            </div>
          )}

          {isOfflineDm && !activeEditingOutbox && (
            <p className="px-1 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
              {t('chat.offlineAttachmentsHint', { name: selectedPeerName })}
            </p>
          )}

          {stagedFiles.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              {stagedFiles.map((item) => (
                <div
                  key={item.id}
                  className="inline-flex items-center gap-2 ps-1.5 pe-1.5 py-1 rounded-full max-w-full"
                  style={{
                    background: 'var(--surface-alt)',
                    border: '1px solid var(--border)',
                  }}
                >
                  {item.isImage && item.previewUrl ? (
                    <img
                      src={item.previewUrl}
                      alt={item.file.name}
                      className="w-6 h-6 rounded-full object-cover shrink-0"
                      style={{ border: '1px solid var(--border)' }}
                    />
                  ) : (
                    <div
                      className="w-6 h-6 rounded-full flex items-center justify-center shrink-0"
                      style={{
                        background: 'var(--accent-soft)',
                        color: 'var(--accent)',
                      }}
                    >
                      <FileText className="w-3.5 h-3.5" aria-hidden="true" />
                    </div>
                  )}
                  <span
                    className="text-[11px] font-mono truncate max-w-[200px]"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {item.file.name} · {formatByteCount(item.file.size)}
                  </span>
                  <button
                    type="button"
                    onClick={() => removeStagedFile(item.id)}
                    disabled={isUploadingAttachments}
                    className={`min-w-6 min-h-6 w-6 h-6 rounded-full inline-flex items-center justify-center shrink-0 transition-colors hover:opacity-80 ${INTERACTIVE_FOCUS_RING_CLASS}`}
                    style={{ color: 'var(--text-secondary)' }}
                    aria-label={t('chat.removeAttachmentAria', { name: item.file.name })}
                    title={t('chat.removeAttachmentAria', { name: item.file.name })}
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <form onSubmit={(e) => void handleSend(e)} className="flex items-end gap-2">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={handleAttachmentInputChange}
              aria-hidden="true"
              tabIndex={-1}
            />
            <button
              type="button"
              onClick={handleAttachButtonClick}
              disabled={isOfflineDm || Boolean(activeEditingOutbox) || isUploadingAttachments}
              className="ab-btn ab-btn-ghost w-10 h-10 p-0 shrink-0"
              title={
                isOfflineDm
                  ? t('chat.offlineAttachmentsHint', { name: selectedPeerName })
                  : t('chat.attachFile')
              }
              aria-label={t('chat.attachFile')}
            >
              <Paperclip className="w-4 h-4" aria-hidden="true" />
            </button>
            <label htmlFor={composerInputId} className="sr-only">
              {composerLabel}
            </label>
            <textarea
              ref={composerInputRef}
              id={composerInputId}
              rows={1}
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onPaste={(e) => {
                const pastedFiles = extractFilesFromClipboardData(e.clipboardData);
                if (pastedFiles.length > 0) {
                  e.preventDefault();
                  e.stopPropagation();
                  e.nativeEvent.stopPropagation();
                  stageChatFiles(pastedFiles);
                  return;
                }
                if (onPasteFiles?.(e.clipboardData)) {
                  e.preventDefault();
                  e.stopPropagation();
                  e.nativeEvent.stopPropagation();
                }
              }}
              placeholder={isUploadingAttachments ? t('chat.uploadingAttachments') : composerPlaceholder}
              disabled={isUploadingAttachments}
              className="ab-input flex-1 min-h-10 py-2.5 px-3.5 text-sm leading-5 resize-none"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSend();
                } else if (e.key === 'Escape' && activeEditingOutbox) {
                  e.preventDefault();
                  cancelEditingOutbox();
                }
              }}
            />
            <button
              type="submit"
              disabled={
                isUploadingAttachments ||
                (activeEditingOutbox
                  ? !inputText.trim() && !(activeEditingOutbox.attachments && activeEditingOutbox.attachments.length > 0)
                  : !inputText.trim() && (stagedFiles.length === 0 || isOfflineDm))
              }
              className="ab-btn ab-btn-primary w-10 h-10 p-0 shrink-0"
              title={
                isUploadingAttachments
                  ? t('chat.uploadingAttachments')
                  : activeEditingOutbox
                    ? t('common.save')
                    : isOfflineDm
                      ? t('chat.queueMessageAria', { name: selectedPeerName })
                      : t('chat.send')
              }
              aria-label={
                isUploadingAttachments
                  ? t('chat.uploadingAttachments')
                  : activeEditingOutbox
                    ? t('common.save')
                    : isOfflineDm
                      ? t('chat.queueMessageAria', { name: selectedPeerName })
                      : t('chat.send')
              }
            >
              {isUploadingAttachments ? (
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              ) : activeEditingOutbox ? (
                <Check className="w-4 h-4" aria-hidden="true" />
              ) : isOfflineDm ? (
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

      {previewAttachment && (
        <Suspense
          fallback={
            <ModalLoadingShell
              title={t('filePreview.title')}
              onClose={() => setPreviewAttachment(null)}
            />
          }
        >
          <FilePreviewModal
            file={previewAttachment}
            files={visiblePreviewableAttachments}
            onSelectFile={setPreviewAttachment}
            onDownload={(file) => {
              void handleDownloadAttachment(
                {
                  name: file.name,
                  relativePath: file.relativePath || file.name,
                  path: file.path,
                  size: file.size || 0,
                  mimetype: file.mimetype,
                  uploadedAt: file.uploadedAt,
                },
                `preview:${file.relativePath || file.name}`
              );
            }}
            onClose={() => setPreviewAttachment(null)}
            showToast={showToast}
          />
        </Suspense>
      )}
    </div>
  );
};
