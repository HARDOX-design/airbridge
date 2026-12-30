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
  ArrowDown,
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
import { requestHostAction } from '../utils/hostActions';
import { isCapabilitySupported } from '../utils/serverCapabilities';
import { getDeferredEnglishLang, useTranslation } from '../i18n';
import { extractFirstSafeUrl } from '../utils/urlLinks';
import { useTabList } from '../hooks/useTabList';
import { useFocusTransition } from '../hooks/useFocusTransition';
import { formatByteCount } from '../utils/formatDuration';
import { isPreviewableFile } from '../utils/filePreview';
import { isMobileDeviceOs, resolvePeerChatHeaderActions } from '../utils/targetedRing';
import { partitionHiddenFiles, extractFilesFromList, scanDataTransferItems } from '../utils/folderUpload';
import {
  EMPTY_CHANNEL_DRAFT,
  MAX_CHAT_ATTACHMENTS,
  MAX_CHAT_COMPOSER_LINES,
  buildChatAttachmentPaths,
  collectInFlightStagedFileIds,
  computeComposerTextareaHeight,
  hasChannelDraftContent,
  isImageChatAttachment,
  partitionStagedAttachmentLimit,
  reconcileChannelDraftAfterUpload,
  type ChannelChatDraft,
  type ChatAttachmentUploadOptions,
  type ChatAttachmentUploadProgress,
  type QueuedChatUploadBatch,
  type StagedChatFile,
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
import type { ChatBubbleStyle, ChatDensity } from '../utils/uiPreferences';

import { ModalLoadingShell } from './LoadingShells';
import { LiveStatusRegion } from './LiveStatusRegion';
import { SendUrlToDeviceButton } from './SendUrlToDeviceButton';
import { LazyFilePreviewModal } from '../utils/lazyRegistry';

const FilePreviewModal = LazyFilePreviewModal.Component;
const UPLOAD_PROGRESS_MILESTONES = [25, 50, 75] as const;
const MESSAGE_GROUP_WINDOW_MS = 3 * 60 * 1000;

function isSameCalendarDay(aMs: number, bMs: number): boolean {
  const a = new Date(aMs);
  const b = new Date(bMs);
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function formatChatDayLabel(
  timestamp: number,
  locale: string,
  todayLabel: string,
  yesterdayLabel: string
): string {
  const now = Date.now();
  if (isSameCalendarDay(timestamp, now)) {
    return todayLabel;
  }
  const yesterday = now - 24 * 60 * 60 * 1000;
  if (isSameCalendarDay(timestamp, yesterday)) {
    return yesterdayLabel;
  }
  const targetYear = new Date(timestamp).getFullYear();
  const currentYear = new Date(now).getFullYear();
  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    ...(targetYear !== currentYear ? { year: 'numeric' } : {}),
  }).format(new Date(timestamp));
}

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
  onUploadChatAttachments?: (
    files: File[],
    targetId?: string | null,
    options?: ChatAttachmentUploadOptions
  ) => Promise<ChatAttachment[] | null>;
  onRegisterPasteHandler?: (handler: ((files: File[]) => boolean) | null) => void;
  allowUploads?: boolean;
  allowChat?: boolean;
  isOfficeLocked?: boolean;
  isConnected?: boolean;
  onRingDevice: (target: RingTarget, targetDeviceId?: string, targetLabel?: string) => void;
  onPingMac?: () => void;
  onSendUrlToDevice?: (targetDeviceId: string, url: string, targetLabel?: string) => boolean;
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
  isActiveTab?: boolean;
  onDraggingFilesChange?: (isDragging: boolean) => void;
  chatDensity?: ChatDensity;
  showTimestamps?: boolean;
  sendWithCtrlEnter?: boolean;
  chatBubbleStyle?: ChatBubbleStyle;
  showSenderAvatars?: boolean;
  showKeyboardHints?: boolean;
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
  onPingMac,
  onSendUrlToDevice,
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
  isActiveTab = true,
  onDraggingFilesChange,
  chatDensity = 'comfortable',
  showTimestamps = true,
  sendWithCtrlEnter = false,
  chatBubbleStyle = 'soft',
  showSenderAvatars = true,
  showKeyboardHints = true,
}) => {
  const isCompactChat = chatDensity === 'compact';
  const isOutlinedBubbles = chatBubbleStyle === 'outlined';
  const { t, locale } = useTranslation();
  const composerInputId = useId();
  const [draftsByChannel, setDraftsByChannel] = useState<Record<string, ChannelChatDraft>>(
    (): Record<string, ChannelChatDraft> =>
      initialDraft
        ? {
            [ROOM_BROADCAST_CHANNEL]: {
              text: initialDraft,
              stagedFiles: [],
              pendingUploadedAttachments: [],
            },
          }
        : {}
  );
  const [editingOutboxText, setEditingOutboxText] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [isDeferredStarterDraft, setIsDeferredStarterDraft] = useState(false);
  const [isClearConfirmOpen, setIsClearConfirmOpen] = useState(false);
  const [uncontrolledChannelId, setUncontrolledChannelId] = useState<string>(ROOM_BROADCAST_CHANNEL);
  const [dismissedChannelIds, setDismissedChannelIds] = useState<Set<string>>(() => new Set());
  const [editingOutboxId, setEditingOutboxId] = useState<string | null>(null);
  const [activeUpload, setActiveUpload] = useState<{
    batchId: string;
    channelId: string;
    rawText: string;
    stagedFileIds: string[];
    progress: ChatAttachmentUploadProgress;
  } | null>(null);
  const [uploadQueue, setUploadQueue] = useState<QueuedChatUploadBatch[]>([]);
  const [uploadPoliteAnnouncement, setUploadPoliteAnnouncement] = useState('');
  const [uploadAssertiveAnnouncement, setUploadAssertiveAnnouncement] = useState('');
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [rawFallbackKeys, setRawFallbackKeys] = useState<Set<string>>(() => new Set());
  const [unavailableKeys, setUnavailableKeys] = useState<Set<string>>(() => new Set());
  const [previewAttachment, setPreviewAttachment] = useState<PreviewableFileItem | null>(null);
  const [isScrolledUp, setIsScrolledUp] = useState(false);
  const messagesContainerRef = useRef<HTMLDivElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const stagedRemoveButtonRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const pendingComposerFocusAfterUploadCancelRef = useRef(false);
  const dragCounterRef = useRef(0);
  const draftsByChannelRef = useRef<Record<string, ChannelChatDraft>>(draftsByChannel);
  const uploadAbortControllerRef = useRef<AbortController | null>(null);
  const uploadQueueRef = useRef<QueuedChatUploadBatch[]>([]);
  const isProcessingQueueRef = useRef(false);
  const isMountedRef = useRef(true);
  const isActiveTabRef = useRef(isActiveTab);
  const onUploadChatAttachmentsRef = useRef(onUploadChatAttachments);
  const onSendMessageRef = useRef(onSendMessage);
  const showToastRef = useRef(showToast);
  const tRef = useRef(t);

  useEffect(() => {
    draftsByChannelRef.current = draftsByChannel;
  }, [draftsByChannel]);

  useEffect(() => {
    isActiveTabRef.current = isActiveTab;
  }, [isActiveTab]);

  useEffect(() => {
    onUploadChatAttachmentsRef.current = onUploadChatAttachments;
    onSendMessageRef.current = onSendMessage;
    showToastRef.current = showToast;
    tRef.current = t;
  }, [onUploadChatAttachments, onSendMessage, showToast, t]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      uploadQueueRef.current = [];
      uploadAbortControllerRef.current?.abort();
      for (const draft of Object.values(draftsByChannelRef.current)) {
        for (const item of draft.stagedFiles) {
          if (item.previewUrl) {
            URL.revokeObjectURL(item.previewUrl);
          }
        }
      }
    };
  }, []);

  const activeChannelId = controlledChannelId ?? uncontrolledChannelId;
  const isBroadcastChannel = !activeChannelId || activeChannelId === ROOM_BROADCAST_CHANNEL;
  const activeTabId = isBroadcastChannel ? ROOM_BROADCAST_CHANNEL : activeChannelId;

  const currentDraft = draftsByChannel[activeTabId] ?? EMPTY_CHANNEL_DRAFT;
  const stagedFiles = currentDraft.stagedFiles;
  const pendingUploadedAttachments = currentDraft.pendingUploadedAttachments;
  const isUploadingForActiveChannel = activeUpload?.channelId === activeTabId;
  const queuedUploadsForActiveChannel = useMemo(
    () => uploadQueue.filter((batch) => batch.channelId === activeTabId),
    [uploadQueue, activeTabId]
  );
  const inFlightFileIdsForActiveChannel = useMemo(
    () => collectInFlightStagedFileIds(activeTabId, activeUpload, uploadQueue),
    [activeTabId, activeUpload, uploadQueue]
  );
  const availableStagedFiles = useMemo(
    () => stagedFiles.filter((item) => !inFlightFileIdsForActiveChannel.has(item.id)),
    [stagedFiles, inFlightFileIdsForActiveChannel]
  );
  const latestInFlightRawTextForActiveChannel = useMemo(() => {
    if (queuedUploadsForActiveChannel.length > 0) {
      return queuedUploadsForActiveChannel[queuedUploadsForActiveChannel.length - 1].rawText;
    }
    if (activeUpload?.channelId === activeTabId) {
      return activeUpload.rawText;
    }
    return null;
  }, [queuedUploadsForActiveChannel, activeUpload, activeTabId]);
  const hasInFlightUploadForActiveChannel =
    isUploadingForActiveChannel || queuedUploadsForActiveChannel.length > 0;

  const channelTabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const outboxCancelButtonRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const { scheduleFocus, scheduleListRemovalFocus } = useFocusTransition({
    transitionKey: isUploadingForActiveChannel,
    resolveTarget: (uploading, wasUploading) => {
      if (wasUploading && !uploading && pendingComposerFocusAfterUploadCancelRef.current) {
        pendingComposerFocusAfterUploadCancelRef.current = false;
        return isActiveTabRef.current ? composerInputRef.current : null;
      }
      return null;
    },
  });

  const setChannelDraftText = useCallback((channelId: string, nextText: string) => {
    setDraftsByChannel((prev) => {
      const existing = prev[channelId] ?? EMPTY_CHANNEL_DRAFT;
      if (existing.text === nextText) return prev;
      const updated: ChannelChatDraft = { ...existing, text: nextText };
      if (!hasChannelDraftContent(updated)) {
        if (!(channelId in prev)) return prev;
        const next = { ...prev };
        delete next[channelId];
        return next;
      }
      return { ...prev, [channelId]: updated };
    });
  }, []);

  const clearChannelDraft = useCallback((channelId: string) => {
    setDraftsByChannel((prev) => {
      const existing = prev[channelId];
      if (!existing) return prev;
      for (const item of existing.stagedFiles) {
        if (item.previewUrl) {
          URL.revokeObjectURL(item.previewUrl);
        }
      }
      const next = { ...prev };
      delete next[channelId];
      return next;
    });
  }, []);

  const removeStagedFile = useCallback(
    (id: string) => {
      if (inFlightFileIdsForActiveChannel.has(id)) return;
      const orderedIds = stagedFiles.map((item) => item.id);
      setDraftsByChannel((prev) => {
        const existing = prev[activeTabId];
        if (!existing) return prev;
        const target = existing.stagedFiles.find((item) => item.id === id);
        if (!target) return prev;
        if (target.previewUrl) {
          URL.revokeObjectURL(target.previewUrl);
        }
        const remainingFiles = existing.stagedFiles.filter((item) => item.id !== id);
        const updated: ChannelChatDraft = { ...existing, stagedFiles: remainingFiles };
        if (!hasChannelDraftContent(updated)) {
          const next = { ...prev };
          delete next[activeTabId];
          return next;
        }
        return { ...prev, [activeTabId]: updated };
      });
      scheduleListRemovalFocus({
        orderedKeys: orderedIds,
        removedKey: id,
        getElement: (key) => stagedRemoveButtonRefs.current[key],
        fallback: () => composerInputRef.current,
      });
    },
    [activeTabId, inFlightFileIdsForActiveChannel, scheduleListRemovalFocus, stagedFiles]
  );

  const handleDiscardPendingAttachments = useCallback(() => {
    setDraftsByChannel((prev) => {
      const existing = prev[activeTabId];
      if (!existing) return prev;
      const retainedFiles: StagedChatFile[] = [];
      for (const item of existing.stagedFiles) {
        if (inFlightFileIdsForActiveChannel.has(item.id)) {
          retainedFiles.push(item);
        } else if (item.previewUrl) {
          URL.revokeObjectURL(item.previewUrl);
        }
      }
      const updated: ChannelChatDraft = {
        ...existing,
        stagedFiles: retainedFiles,
        pendingUploadedAttachments: [],
      };
      if (!hasChannelDraftContent(updated)) {
        const next = { ...prev };
        delete next[activeTabId];
        return next;
      }
      return { ...prev, [activeTabId]: updated };
    });
    setUploadPoliteAnnouncement('');
    scheduleFocus(() => composerInputRef.current);
  }, [activeTabId, inFlightFileIdsForActiveChannel, scheduleFocus]);

  const handleCancelUpload = useCallback(() => {
    pendingComposerFocusAfterUploadCancelRef.current = true;
    uploadAbortControllerRef.current?.abort();
    scheduleFocus(() => (isActiveTabRef.current ? composerInputRef.current : null));
  }, [scheduleFocus]);

  const handleCancelQueuedUpload = useCallback(
    (batchId: string) => {
      const nextQueue = uploadQueueRef.current.filter((item) => item.id !== batchId);
      uploadQueueRef.current = nextQueue;
      setUploadQueue(nextQueue);
      scheduleFocus(() => (isActiveTabRef.current ? composerInputRef.current : null));
    },
    [scheduleFocus]
  );

  const drainUploadQueue = useCallback(async () => {
    if (isProcessingQueueRef.current) return;
    isProcessingQueueRef.current = true;
    try {
      while (uploadQueueRef.current.length > 0 && isMountedRef.current) {
        const [batch, ...rest] = uploadQueueRef.current;
        uploadQueueRef.current = rest;
        setUploadQueue(rest);

        const uploadFn = onUploadChatAttachmentsRef.current;
        if (!uploadFn) continue;

        const uploadTargetLabel =
          batch.stagedFiles.length === 1
            ? batch.stagedFiles[0].file.name.trim() || tRef.current('liveAnnouncer.defaultTarget')
            : `${batch.stagedFiles.length} ${tRef.current('common.files')}`;
        let lastMilestone = 0;
        const controller = new AbortController();
        uploadAbortControllerRef.current = controller;
        setUploadAssertiveAnnouncement('');
        setUploadPoliteAnnouncement(
          tRef.current('liveAnnouncer.uploading', { target: uploadTargetLabel })
        );
        setActiveUpload({
          batchId: batch.id,
          channelId: batch.channelId,
          rawText: batch.rawText,
          stagedFileIds: batch.stagedFileIds,
          progress: {
            loadedBytes: 0,
            totalBytes: batch.totalBytes,
            percent: 0,
            fileCount: batch.stagedFiles.length,
            phase: 'preflight',
          },
        });

        try {
          const uploaded = await uploadFn(
            batch.stagedFiles.map((item) => item.file),
            batch.isBroadcast ? null : batch.channelId,
            {
              signal: controller.signal,
              onProgress: (progress) => {
                if (!isMountedRef.current) return;
                setActiveUpload((prev) =>
                  prev && prev.batchId === batch.id ? { ...prev, progress } : prev
                );
                if (progress.phase === 'uploading' && Number.isFinite(progress.percent)) {
                  const clamped = Math.max(0, Math.min(100, Math.round(progress.percent)));
                  let nextMilestone = 0;
                  for (const milestone of UPLOAD_PROGRESS_MILESTONES) {
                    if (clamped >= milestone && milestone > lastMilestone) {
                      nextMilestone = milestone;
                    }
                  }
                  if (nextMilestone > 0) {
                    lastMilestone = nextMilestone;
                    setUploadPoliteAnnouncement(
                      tRef.current('liveAnnouncer.uploadingProgress', {
                        target: uploadTargetLabel,
                        percent: nextMilestone,
                      })
                    );
                  }
                }
              },
            }
          );
          if (!isMountedRef.current) {
            continue;
          }
          if (controller.signal.aborted) {
            setUploadPoliteAnnouncement(tRef.current('shareDownload.uploadCanceled'));
            continue;
          }
          if (!uploaded || uploaded.length === 0) {
            setUploadAssertiveAnnouncement(
              tRef.current('liveAnnouncer.uploadFailedFor', { target: uploadTargetLabel })
            );
            continue;
          }
          const combinedAttachments = [...batch.pendingUploadedAttachments, ...uploaded];
          const sent = batch.isBroadcast
            ? onSendMessageRef.current(batch.trimmedText, undefined, undefined, combinedAttachments)
            : onSendMessageRef.current(
                batch.trimmedText,
                batch.channelId,
                batch.targetPeerName,
                combinedAttachments
              );
          setDraftsByChannel((prev) => {
            const reconciled = reconcileChannelDraftAfterUpload(prev, {
              channelId: batch.channelId,
              uploadedStagedFileIds: batch.stagedFileIds,
              snapshotRawText: batch.rawText,
              snapshotPendingAttachments: batch.pendingUploadedAttachments,
              uploadedAttachments: uploaded,
              sent,
            });
            for (const removed of reconciled.removedStagedFiles) {
              if (removed.previewUrl) {
                URL.revokeObjectURL(removed.previewUrl);
              }
            }
            return reconciled.drafts;
          });
          if (sent) {
            setUploadPoliteAnnouncement(
              tRef.current('liveAnnouncer.uploadComplete', { target: uploadTargetLabel })
            );
          } else {
            setUploadPoliteAnnouncement(
              combinedAttachments.length === 1
                ? tRef.current('chat.sendFailedRecoverySingle')
                : tRef.current('chat.sendFailedRecoveryPlural', {
                    count: combinedAttachments.length,
                  })
            );
            if (!isActiveTabRef.current) {
              showToastRef.current(tRef.current('chat.uploadSendFailedBackground'), 'error');
            }
          }
        } catch (error) {
          if (isMountedRef.current) {
            if (controller.signal.aborted) {
              setUploadPoliteAnnouncement(tRef.current('shareDownload.uploadCanceled'));
            } else {
              const reason = error instanceof Error ? error.message.trim() : '';
              setUploadAssertiveAnnouncement(
                reason
                  ? tRef.current('liveAnnouncer.uploadFailed', { reason })
                  : tRef.current('liveAnnouncer.uploadFailedFor', { target: uploadTargetLabel })
              );
              const message = reason || tRef.current('chat.uploadFailedBackground');
              showToastRef.current(
                isActiveTabRef.current
                  ? message
                  : `${tRef.current('chat.uploadFailedBackground')}: ${message}`,
                'error'
              );
            }
          }
        } finally {
          if (uploadAbortControllerRef.current === controller) {
            uploadAbortControllerRef.current = null;
          }
          if (isMountedRef.current) {
            setActiveUpload((prev) => (prev?.batchId === batch.id ? null : prev));
          }
        }
      }
    } finally {
      isProcessingQueueRef.current = false;
    }
  }, []);

  const handleSelectChannel = useCallback(
    (channelId: string) => {
      setEditingOutboxId(null);
      setEditingOutboxText('');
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

  const [prevInitialDraft, setPrevInitialDraft] = useState(initialDraft);
  if (initialDraft !== prevInitialDraft) {
    setPrevInitialDraft(initialDraft);
    if (initialDraft) {
      setDraftsByChannel((prev) => {
        const existing = prev[activeTabId] ?? EMPTY_CHANNEL_DRAFT;
        return {
          ...prev,
          [activeTabId]: {
            ...existing,
            text: initialDraft,
          },
        };
      });
    }
  }

  useEffect(() => {
    if (initialDraft) {
      onConsumeDraft?.();
    }
  }, [initialDraft, onConsumeDraft]);

  const isHost = Boolean(isHostProp ?? serverInfo?.isHost);
  const canOpenUrlOnHost =
    isHost && isCapabilitySupported(serverInfo?.capabilities, 'openUrl');
  const isChatDisabledForGuest = !isHost && !allowChat;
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

  const handleDismissOfflineChannel = (channelId: string) => {
    if (outboxMessages.some((msg) => msg.targetId === channelId)) {
      return;
    }
    const orderedChannelIds = [...channelTabIds];
    const isDismissingActive = activeChannelId === channelId;
    setDismissedChannelIds((prev) => {
      const next = new Set(prev);
      next.add(channelId);
      return next;
    });
    if (isDismissingActive) {
      handleSelectChannel(ROOM_BROADCAST_CHANNEL);
      scheduleFocus(() => channelTabRefs.current[ROOM_BROADCAST_CHANNEL], {
        fallback: () => composerInputRef.current,
      });
    } else {
      scheduleListRemovalFocus({
        orderedKeys: orderedChannelIds,
        removedKey: channelId,
        getElement: (key) => channelTabRefs.current[key],
        fallback: () => channelTabRefs.current[ROOM_BROADCAST_CHANNEL] ?? composerInputRef.current,
      });
    }
  };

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

  const inputText = activeEditingOutbox ? editingOutboxText : currentDraft.text;
  const setInputText = useCallback(
    (nextText: string) => {
      if (activeEditingOutbox) {
        setEditingOutboxText(nextText);
      } else {
        setChannelDraftText(activeTabId, nextText);
      }
    },
    [activeEditingOutbox, activeTabId, setChannelDraftText]
  );

  const handleMessagesScroll = useCallback(() => {
    const el = messagesContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setIsScrolledUp(distanceFromBottom > 140);
  }, []);

  const scrollToBottom = useCallback(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    setIsScrolledUp(false);
  }, []);

  useEffect(() => {
    if (!isActiveTabRef.current) return;
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [visibleMessages.length, visibleOutboxMessages.length, activeChannelId]);

  const hasAnyPeerOnline = otherDevices.length > 0;
  const hasMobilePeer = otherDevices.some((d) => isMobileDeviceOs(d.os));
  const isSelectedPeerOnline = isBroadcastChannel ? hasAnyPeerOnline : Boolean(selectedChannel?.isOnline);
  const isOfflineDm = !isBroadcastChannel && !isSelectedPeerOnline;
  const selectedPeerName = selectedChannel ? selectedChannel.name : activeChannelId;
  const selectedPeerOs = selectedChannel?.os || selectedPeerName || (isHost ? 'Android' : hostLabel);
  const peerChatHeaderActions = resolvePeerChatHeaderActions({
    isHost,
    isConnected,
    isBroadcastChannel,
    hasMobilePeer,
    selectedChannel,
    selectedPeerName,
  });
  const peerChatRingAction = peerChatHeaderActions.ring;
  const peerChatRingTitle = peerChatRingAction.isTargeted
    ? t('tools.ringSpecificDevice', { name: selectedPeerName })
    : isBroadcastChannel
      ? t('commandPalette.ringAllMobile')
      : t('tools.findPhone');

  useEffect(() => {
    if (!isActiveTab) return;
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
  }, [inputText, activeChannelId, isActiveTab]);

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

      const existingCount = draftsByChannelRef.current[activeTabId]?.stagedFiles.length ?? 0;
      const { acceptedCount, skippedCount } = partitionStagedAttachmentLimit(
        existingCount,
        shareable.length,
        MAX_CHAT_ATTACHMENTS
      );
      if (acceptedCount === 0) {
        showToast(
          t('chat.attachmentsLimitReached', { max: MAX_CHAT_ATTACHMENTS, skipped: skippedCount }),
          'error'
        );
        return true;
      }
      if (skippedCount > 0) {
        showToast(
          t('chat.attachmentsLimitSkipped', { max: MAX_CHAT_ATTACHMENTS, skipped: skippedCount }),
          'info'
        );
      }

      const toAdd: StagedChatFile[] = shareable.slice(0, acceptedCount).map((entry) => {
        const isImage = isImageChatAttachment({ name: entry.file.name, mimetype: entry.file.type });
        return {
          id: `staged_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          file: entry.file,
          isImage,
          previewUrl: isImage ? URL.createObjectURL(entry.file) : undefined,
        };
      });

      setDraftsByChannel((prev) => {
        const existing = prev[activeTabId] ?? EMPTY_CHANNEL_DRAFT;
        return {
          ...prev,
          [activeTabId]: {
            ...existing,
            stagedFiles: [...existing.stagedFiles, ...toAdd],
          },
        };
      });

      if (isActiveTabRef.current) {
        composerInputRef.current?.focus();
      }
      return true;
    },
    [
      activeTabId,
      isOfficeLocked,
      isConnected,
      isHost,
      allowUploads,
      allowChat,
      isOfflineDm,
      selectedPeerName,
      showToast,
      t,
      locale,
    ]
  );

  useEffect(() => {
    if (!onRegisterPasteHandler) return;
    if (!isActiveTab) {
      onRegisterPasteHandler(null);
      return;
    }
    onRegisterPasteHandler(stageChatFiles);
    return () => {
      onRegisterPasteHandler(null);
    };
  }, [onRegisterPasteHandler, stageChatFiles, isActiveTab]);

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
    if (!isHost && !allowChat) {
      showToast(t('chat.disabledByHost'), 'error');
      return;
    }
    if (isOfflineDm) {
      showToast(t('chat.offlineAttachmentsHint', { name: selectedPeerName }), 'error');
      return;
    }
    fileInputRef.current?.click();
  };

  useEffect(() => {
    const clearThreadDrag = () => {
      dragCounterRef.current = 0;
      setIsDraggingFiles(false);
      onDraggingFilesChange?.(false);
    };
    window.addEventListener('dragend', clearThreadDrag);
    window.addEventListener('blur', clearThreadDrag);
    return () => {
      window.removeEventListener('dragend', clearThreadDrag);
      window.removeEventListener('blur', clearThreadDrag);
      onDraggingFilesChange?.(false);
    };
  }, [onDraggingFilesChange]);

  const handleThreadDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current += 1;
    setIsDraggingFiles(true);
    onDraggingFilesChange?.(true);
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
      onDraggingFilesChange?.(false);
    }
  };

  const handleThreadDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer) return;
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current = 0;
    setIsDraggingFiles(false);
    onDraggingFilesChange?.(false);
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
    setEditingOutboxText(item.text);
    if (isActiveTabRef.current) {
      composerInputRef.current?.focus();
    }
  };

  const cancelEditingOutbox = () => {
    setEditingOutboxId(null);
    setEditingOutboxText('');
    scheduleFocus(() => composerInputRef.current);
  };

  const handleCancelOutbox = (id: string) => {
    const orderedOutboxIds = visibleOutboxMessages.map((item) => item.id);
    if (editingOutboxId === id) {
      setEditingOutboxId(null);
      setEditingOutboxText('');
    }
    onCancelOutboxMessage?.(id);
    scheduleListRemovalFocus({
      orderedKeys: orderedOutboxIds,
      removedKey: id,
      getElement: (key) => outboxCancelButtonRefs.current[key],
      fallback: () => composerInputRef.current,
    });
  };

  const handleSend = async (e?: React.SubmitEvent<HTMLFormElement>) => {
    if (e) e.preventDefault();
    const trimmed = inputText.trim();
    const hasAvailableStaged = availableStagedFiles.length > 0;
    const canSendPendingUploaded =
      !hasInFlightUploadForActiveChannel && pendingUploadedAttachments.length > 0;
    const isDuplicateInFlightText =
      hasInFlightUploadForActiveChannel &&
      !hasAvailableStaged &&
      latestInFlightRawTextForActiveChannel !== null &&
      currentDraft.text === latestInFlightRawTextForActiveChannel;

    if (activeEditingOutbox && onUpdateOutboxMessage) {
      const editingHasAttachments = Boolean(
        activeEditingOutbox.attachments && activeEditingOutbox.attachments.length > 0
      );
      if (!trimmed && !editingHasAttachments) return;
      const updated = onUpdateOutboxMessage(activeEditingOutbox.id, trimmed);
      if (updated) {
        setEditingOutboxId(null);
        setEditingOutboxText('');
      }
      return;
    }

    if (isDuplicateInFlightText) return;
    if (!trimmed && !hasAvailableStaged && !canSendPendingUploaded) return;

    const targetChannelId = activeTabId;
    const isTargetBroadcast = isBroadcastChannel;
    const targetPeerName = selectedPeerName;

    if (isOfflineDm) {
      if (hasAvailableStaged || canSendPendingUploaded) {
        showToast(t('chat.offlineAttachmentsHint', { name: targetPeerName }), 'error');
        return;
      }
      if (onQueueMessage && trimmed) {
        const queued = onQueueMessage(trimmed, targetChannelId, targetPeerName);
        if (queued) {
          setChannelDraftText(targetChannelId, '');
        }
      }
      return;
    }

    if (hasAvailableStaged) {
      if (!onUploadChatAttachments) return;
      const filesToUpload = availableStagedFiles;
      const totalBytes = filesToUpload.reduce((sum, item) => sum + (item.file.size || 0), 0);
      const batch: QueuedChatUploadBatch = {
        id: `upload_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        channelId: targetChannelId,
        isBroadcast: isTargetBroadcast,
        targetPeerName,
        rawText: currentDraft.text,
        trimmedText: trimmed,
        stagedFiles: filesToUpload,
        stagedFileIds: filesToUpload.map((item) => item.id),
        pendingUploadedAttachments: hasInFlightUploadForActiveChannel ? [] : pendingUploadedAttachments,
        totalBytes,
      };
      const nextQueue = [...uploadQueueRef.current, batch];
      uploadQueueRef.current = nextQueue;
      setUploadQueue(nextQueue);
      if (isProcessingQueueRef.current) {
        setUploadPoliteAnnouncement(
          filesToUpload.length === 1
            ? t('chat.uploadQueuedSingle')
            : t('chat.uploadQueuedPlural', { count: filesToUpload.length })
        );
      }
      void drainUploadQueue();
      return;
    }

    if (canSendPendingUploaded) {
      const retryTargetLabel =
        pendingUploadedAttachments.length === 1
          ? pendingUploadedAttachments[0].name.trim() || t('liveAnnouncer.defaultTarget')
          : `${pendingUploadedAttachments.length} ${t('common.files')}`;
      const sent = isTargetBroadcast
        ? onSendMessage(trimmed, undefined, undefined, pendingUploadedAttachments)
        : onSendMessage(trimmed, targetChannelId, targetPeerName, pendingUploadedAttachments);
      if (sent) {
        clearChannelDraft(targetChannelId);
        setUploadPoliteAnnouncement(
          t('liveAnnouncer.uploadComplete', { target: retryTargetLabel })
        );
      }
      return;
    }

    const sent = isTargetBroadcast
      ? onSendMessage(trimmed)
      : onSendMessage(trimmed, targetChannelId, targetPeerName);
    if (sent) {
      setChannelDraftText(targetChannelId, '');
    }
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
    const result = await requestHostAction(
      '/api/open-url',
      { url: formatted },
      {
        forbiddenError: t('chat.onlyHostCanOpenUrls', { host: hostLabel }),
        fallbackError: t('chat.openOnHostFailed', { host: hostLabel }),
        networkError: t('chat.networkError'),
        unavailableError: t('errors.featureUnavailable'),
      }
    );
    if (result.ok) {
      showToast(t('chat.openedOnHost', { host: hostLabel }));
    } else {
      showToast(result.error || t('chat.openOnHostFailed', { host: hostLabel }), 'error');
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
        data-testid="peer-chat-dropzone"
        className="ab-card relative overflow-hidden flex flex-col h-[calc(100dvh-185px)] sm:h-[68dvh] min-h-[360px] max-h-[680px]"
        onDragEnter={handleThreadDragEnter}
        onDragOver={handleThreadDragOver}
        onDragLeave={handleThreadDragLeave}
        onDrop={(e) => void handleThreadDrop(e)}
      >
        {isDraggingFiles && (
          <div
            data-testid="peer-chat-drag-overlay"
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
          <div {...getTabListProps()} className="flex items-center gap-2 shrink-0">
            {(() => {
              const broadcastTabProps = getTabProps(ROOM_BROADCAST_CHANNEL);
              return (
                <button
                  {...broadcastTabProps}
                  ref={(el) => {
                    broadcastTabProps.ref(el);
                    if (el) {
                      channelTabRefs.current[ROOM_BROADCAST_CHANNEL] = el;
                    } else {
                      delete channelTabRefs.current[ROOM_BROADCAST_CHANNEL];
                    }
                  }}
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
                  {!isBroadcastChannel && hasChannelDraftContent(draftsByChannel[ROOM_BROADCAST_CHANNEL]) && (
                    <>
                      <span
                        className="w-1.5 h-1.5 rounded-full shrink-0"
                        style={{ background: 'var(--status-warning-bar)' }}
                        title={t('chat.draftIndicatorLabel')}
                        aria-hidden="true"
                      />
                      <span className="sr-only">{` ${t('chat.draftIndicatorLabel')}`}</span>
                    </>
                  )}
                  {!isBroadcastChannel && broadcastUnread > 0 && (
                    <span className="sr-only">
                      {` ${t('chat.unreadLabel', { count: broadcastUnread })}`}
                    </span>
                  )}
                </button>
              );
            })()}

            {dmChannels.map((channel) => {
              const isSelected = activeTabId === channel.id;
              const tabProps = getTabProps(channel.id);
              return (
                <button
                  key={channel.id}
                  {...tabProps}
                  ref={(el) => {
                    tabProps.ref(el);
                    if (el) {
                      channelTabRefs.current[channel.id] = el;
                    } else {
                      delete channelTabRefs.current[channel.id];
                    }
                  }}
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
                  {!isSelected && hasChannelDraftContent(draftsByChannel[channel.id]) && (
                    <>
                      <span
                        className="w-1.5 h-1.5 rounded-full shrink-0"
                        style={{ background: 'var(--status-warning-bar)' }}
                        title={t('chat.draftIndicatorLabel')}
                        aria-hidden="true"
                      />
                      <span className="sr-only">{` ${t('chat.draftIndicatorLabel')}`}</span>
                    </>
                  )}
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

          {dmChannels.map((channel) => {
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
                className={`apple-press w-7 h-7 rounded-full shrink-0 transition-colors ${
                  isDismissBlocked
                    ? 'opacity-35 cursor-not-allowed'
                    : 'opacity-80 hover:opacity-100'
                }`}
                style={{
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
            {peerChatHeaderActions.showRing && (
              <button
                type="button"
                onClick={() => {
                  if (peerChatRingAction.args) {
                    onRingDevice(
                      peerChatRingAction.args.target,
                      peerChatRingAction.args.targetDeviceId,
                      peerChatRingAction.args.targetLabel
                    );
                  }
                }}
                disabled={peerChatRingAction.disabled}
                className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
                title={peerChatRingTitle}
              >
                <Volume2 className="w-3.5 h-3.5" style={{ color: 'var(--success)' }} aria-hidden="true" />
                <span className="hidden sm:inline">{t('tools.ringDevice')}</span>
              </button>
            )}

            {peerChatHeaderActions.showPingHost && (
              <button
                type="button"
                onClick={() => onPingMac?.()}
                disabled={peerChatHeaderActions.pingHostDisabled}
                className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
                title={t('tools.pingHost')}
              >
                <Bell className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} aria-hidden="true" />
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
        <div className="relative flex-1 min-h-0 flex flex-col">
        <div
          ref={messagesContainerRef}
          onScroll={handleMessagesScroll}
          role="log"
          aria-live="polite"
          aria-relevant="additions text"
          aria-label={headerTitle}
          className={`flex-1 overflow-y-auto ${isCompactChat ? 'px-3.5 py-3' : 'p-4 sm:p-5'}`}
        >
          {visibleMessages.length === 0 && visibleOutboxMessages.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center px-4 max-w-sm mx-auto">
              <div
                className="w-12 h-12 rounded-2xl flex items-center justify-center mb-3.5"
                style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
              >
                {isBroadcastChannel ? (
                  <M3AirDropIcon className="w-6 h-6" filled style={{ color: 'var(--text-secondary)' }} aria-hidden="true" />
                ) : (
                  <Lock className="w-5 h-5" style={{ color: 'var(--text-secondary)' }} aria-hidden="true" />
                )}
              </div>
              <p className="font-display text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                {isBroadcastChannel
                  ? t('chat.roomBroadcast')
                  : t('chat.privateEmptyTitle', { name: selectedPeerName })}
              </p>
              <p className="text-xs mt-1 leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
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
                      onClick={() => {
                        setInputText('Hello from ' + deviceName);
                        setIsDeferredStarterDraft(true);
                        composerInputRef.current?.focus();
                      }}
                      className="ab-btn ab-btn-ghost h-8 px-3 text-xs rounded-full"
                    >
                      {t('chat.starterHello')}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setInputText('https://');
                        composerInputRef.current?.focus();
                      }}
                      className="ab-btn ab-btn-ghost h-8 px-3 text-xs rounded-full"
                    >
                      {t('chat.starterLink')}
                    </button>
                  </>
                )}
              </div>
            </div>
          ) : (
            <AnimatePresence initial={false}>
              {visibleMessages.map((msg, idx) => {
                const isMine = isOwnChatMessage(msg, myDeviceId, deviceName);
                const senderLabel = resolveChatSenderLabel(msg, {
                  devicesById,
                  directoryById,
                  peerPreferences,
                });
                const prevMsg = idx > 0 ? visibleMessages[idx - 1] : null;
                const nextMsg = idx < visibleMessages.length - 1 ? visibleMessages[idx + 1] : null;
                const showDateSeparator =
                  !prevMsg || !isSameCalendarDay(prevMsg.timestamp, msg.timestamp);
                const prevIsMine = prevMsg
                  ? isOwnChatMessage(prevMsg, myDeviceId, deviceName)
                  : null;
                const prevSenderLabel = prevMsg
                  ? resolveChatSenderLabel(prevMsg, {
                      devicesById,
                      directoryById,
                      peerPreferences,
                    })
                  : null;
                const nextIsMine = nextMsg
                  ? isOwnChatMessage(nextMsg, myDeviceId, deviceName)
                  : null;
                const nextSenderLabel = nextMsg
                  ? resolveChatSenderLabel(nextMsg, {
                      devicesById,
                      directoryById,
                      peerPreferences,
                    })
                  : null;
                const isGroupedWithPrev =
                  Boolean(prevMsg) &&
                  !showDateSeparator &&
                  prevIsMine === isMine &&
                  prevSenderLabel === senderLabel &&
                  Math.abs(msg.timestamp - (prevMsg?.timestamp || 0)) <= MESSAGE_GROUP_WINDOW_MS;
                const isGroupedWithNext =
                  Boolean(nextMsg) &&
                  isSameCalendarDay(msg.timestamp, nextMsg!.timestamp) &&
                  nextIsMine === isMine &&
                  nextSenderLabel === senderLabel &&
                  Math.abs((nextMsg?.timestamp || 0) - msg.timestamp) <= MESSAGE_GROUP_WINDOW_MS;

                const detectedUrl = extractFirstSafeUrl(msg.text);
                const isCopied = copiedId === msg.id;
                const spacingClass =
                  idx === 0
                    ? ''
                    : isGroupedWithPrev
                      ? isCompactChat
                        ? 'mt-0.5'
                        : 'mt-1'
                      : isCompactChat
                        ? 'mt-2'
                        : 'mt-3';
                const bubbleRadiusClass = isMine
                  ? isGroupedWithPrev && isGroupedWithNext
                    ? 'rounded-2xl rounded-e-md'
                    : isGroupedWithPrev
                      ? 'rounded-2xl rounded-se-md rounded-ee-sm'
                      : isGroupedWithNext
                        ? 'rounded-2xl rounded-ee-md'
                        : 'rounded-2xl rounded-ee-sm'
                  : isGroupedWithPrev && isGroupedWithNext
                    ? 'rounded-2xl rounded-s-md'
                    : isGroupedWithPrev
                      ? 'rounded-2xl rounded-ss-md rounded-es-sm'
                      : isGroupedWithNext
                        ? 'rounded-2xl rounded-es-md'
                        : 'rounded-2xl rounded-es-sm';

                return (
                  <React.Fragment key={msg.id || idx}>
                    {showDateSeparator && (
                      <div
                        className={`flex items-center justify-center ${idx === 0 ? 'mb-3' : 'my-4'}`}
                      >
                        <span
                          className="px-2.5 py-0.5 rounded-full text-[10px] font-mono uppercase tracking-wider"
                          style={{
                            background: 'var(--surface-alt)',
                            border: '1px solid var(--border)',
                            color: 'var(--text-tertiary)',
                          }}
                        >
                          {formatChatDayLabel(
                            msg.timestamp,
                            locale,
                            t('chat.dateToday'),
                            t('chat.dateYesterday')
                          )}
                        </span>
                      </div>
                    )}
                    <m.div
                      initial={{ opacity: 0, y: 4 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: 0.14 }}
                      className={`group flex items-end gap-2 ${spacingClass} ${isMine ? 'justify-end' : 'justify-start'}`}
                    >
                      {!isMine &&
                        showSenderAvatars &&
                        (isGroupedWithNext ? (
                          <div className="w-7 shrink-0" aria-hidden="true" />
                        ) : (
                          <div
                            className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 mb-0.5"
                            style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                          >
                            <DeviceOsIcon os={msg.from || selectedPeerOs} className="w-4 h-4" active />
                          </div>
                        ))}

                      <div className="flex flex-col max-w-[82%] sm:max-w-[70%]">
                        {!isMine && !isGroupedWithPrev && (
                          <span className="text-[10px] font-medium mb-1 ps-1" style={{ color: 'var(--text-tertiary)' }}>
                            {senderLabel}
                          </span>
                        )}

                        <div
                          className={`${bubbleRadiusClass} ${isCompactChat ? 'px-3 py-1.5' : 'px-3.5 py-2.5'}`}
                          style={
                            isMine
                              ? {
                                  background: isOutlinedBubbles ? 'transparent' : 'var(--surface-alt)',
                                  border: '1px solid var(--border-hover)',
                                  color: 'var(--text-primary)',
                                }
                              : {
                                  background: isOutlinedBubbles ? 'transparent' : 'var(--surface)',
                                  border: `1px solid ${isOutlinedBubbles ? 'var(--border-hover)' : 'var(--border)'}`,
                                  color: 'var(--text-primary)',
                                }
                          }
                        >
                          {msg.text.trim().length > 0 && (
                            <p className={`${isCompactChat ? 'text-xs sm:text-[13px]' : 'text-xs sm:text-sm'} leading-relaxed break-words whitespace-pre-wrap select-text`}>
                              <LinkifiedText
                                text={msg.text}
                                linkClassName="underline underline-offset-2 text-[var(--accent)] hover:opacity-80 select-text"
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
                                      background: 'var(--surface)',
                                      border: '1px dashed var(--border)',
                                    }}
                                  >
                                    <div
                                      className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0 opacity-75"
                                      style={{
                                        background: 'var(--surface-alt)',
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
                                const imgCardBg = 'var(--surface)';
                                const imgCardBorder = '1px solid var(--border)';
                                const imgText = 'var(--text-primary)';
                                const imgMuted = 'var(--text-tertiary)';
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
                                      className="block w-full text-start overflow-hidden bg-black/5 dark:bg-black/20 ab-focus-inset"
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
                                        className={`apple-press min-h-7 px-2.5 py-1 rounded-lg text-[11px] font-semibold inline-flex items-center gap-1 shrink-0 transition-opacity hover:opacity-85 ${INTERACTIVE_FOCUS_RING_CLASS}`}
                                        style={{
                                          background: 'var(--surface-alt)',
                                          border: '1px solid var(--border)',
                                          color: 'var(--text-primary)',
                                        }}
                                      >
                                        <Download className="w-3 h-3" aria-hidden="true" />
                                        <span>{t('common.download')}</span>
                                      </button>
                                    </div>
                                  </div>
                                );
                              }

                              const { base, ext, extLabel } = splitAttachmentName(att.name);
                              const cardText = 'var(--text-primary)';
                              const cardMuted = 'var(--text-tertiary)';
                              const actionBtnFocus = INTERACTIVE_FOCUS_RING_CLASS;

                              return (
                                <div
                                  key={attKey}
                                  className="flex items-center justify-between gap-3 p-2.5 sm:p-3 rounded-xl"
                                  style={{
                                    background: 'var(--surface)',
                                    border: '1px solid var(--border)',
                                    color: cardText,
                                  }}
                                >
                                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                                    <div
                                      className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0"
                                      style={{
                                        background: 'var(--surface-alt)',
                                        border: '1px solid var(--border)',
                                        color: 'var(--text-secondary)',
                                      }}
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
                                        style={{
                                          background: 'var(--surface-alt)',
                                          border: '1px solid var(--border)',
                                          color: 'var(--text-primary)',
                                        }}
                                      >
                                        <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => void handleDownloadAttachment(att, attKey)}
                                      className={`apple-press min-h-7 px-2.5 py-1 rounded-lg text-xs font-medium shrink-0 inline-flex items-center gap-1.5 transition-opacity hover:opacity-85 ${actionBtnFocus}`}
                                      style={{
                                        background: 'var(--surface-alt)',
                                        border: '1px solid var(--border)',
                                        color: 'var(--text-primary)',
                                      }}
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
                              background: 'var(--surface)',
                              border: '1px solid var(--border)',
                            }}
                          >
                            <div className="flex items-center gap-1.5 min-w-0">
                              <Globe className="w-3.5 h-3.5 shrink-0 opacity-75" />
                              <span className="text-[11px] font-mono truncate">
                                {detectedUrl.text.replace(/^https?:\/\//i, '')}
                              </span>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
                              <button
                                type="button"
                                onClick={() => handleCopy(detectedUrl.href, `url-${msg.id}`)}
                                className="apple-press ab-target-min px-2.5 py-1 rounded text-[11px] font-semibold bg-black/15 dark:bg-white/15"
                              >
                                {copiedId === `url-${msg.id}` ? t('common.copied') : t('common.copy')}
                              </button>
                              <SendUrlToDeviceButton
                                url={detectedUrl.href}
                                devices={devices}
                                myDeviceId={myDeviceId}
                                isConnected={isConnected}
                                onSendUrlToDevice={onSendUrlToDevice}
                                compact
                              />
                              {canOpenUrlOnHost ? (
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

                        {(showTimestamps || msg.text.trim().length > 0) && (
                          <div className="mt-1 flex items-center justify-end gap-1.5 text-[10px] font-mono">
                            {showTimestamps && (
                              <span style={{ color: 'var(--text-tertiary)' }}>
                                {new Date(msg.timestamp).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}
                              </span>
                            )}
                            {msg.text.trim().length > 0 && (
                              <button
                                type="button"
                                onClick={() => handleCopy(msg.text, msg.id)}
                                className={`apple-press min-w-6 min-h-6 p-1 inline-flex items-center justify-center shrink-0 rounded transition-opacity ${
                                  isCopied
                                    ? 'opacity-100'
                                    : 'opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 focus-visible:opacity-100'
                                }`}
                                style={{ color: isCopied ? 'var(--status-success-text)' : 'var(--text-tertiary)' }}
                                title={t('common.copy')}
                                aria-label={t('common.copy')}
                              >
                                {isCopied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  </m.div>
                  </React.Fragment>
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
                    className={`flex items-end justify-end gap-2 ${isCompactChat ? 'mt-1.5' : 'mt-2.5'}`}
                  >
                    <div className="flex flex-col max-w-[82%] sm:max-w-[74%]">
                      <div
                        className={`rounded-2xl rounded-ee-sm border border-dashed ${isCompactChat ? 'px-3 py-1.5' : 'px-3.5 py-2.5'}`}
                        style={{
                          background: 'var(--surface-alt)',
                          borderColor: isEditingItem
                            ? 'var(--text-primary)'
                            : item.status === 'rejected'
                              ? 'var(--status-warning-bar)'
                              : 'var(--border-hover)',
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
                                ref={(el) => {
                                  if (el) {
                                    outboxCancelButtonRefs.current[item.id] = el;
                                  } else {
                                    delete outboxCancelButtonRefs.current[item.id];
                                  }
                                }}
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
        <AnimatePresence>
          {isScrolledUp && (
            <m.button
              type="button"
              initial={{ opacity: 0, y: 6, scale: 0.92 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 6, scale: 0.92 }}
              transition={{ duration: 0.14 }}
              onClick={scrollToBottom}
              aria-label={t('chat.scrollToBottom')}
              title={t('chat.scrollToBottom')}
              className={`apple-press absolute bottom-3 end-4 w-8 h-8 rounded-full shadow-sm inline-flex items-center justify-center ${INTERACTIVE_FOCUS_RING_CLASS}`}
              style={{
                background: 'var(--surface)',
                border: '1px solid var(--border-hover)',
                color: 'var(--text-primary)',
              }}
            >
              <ArrowDown className="w-4 h-4" aria-hidden="true" />
            </m.button>
          )}
        </AnimatePresence>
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
                        background: 'var(--surface)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-secondary)',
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
                    ref={(el) => {
                      if (el) {
                        stagedRemoveButtonRefs.current[item.id] = el;
                      } else {
                        delete stagedRemoveButtonRefs.current[item.id];
                      }
                    }}
                    type="button"
                    onClick={() => removeStagedFile(item.id)}
                    disabled={inFlightFileIdsForActiveChannel.has(item.id)}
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

          {isUploadingForActiveChannel && activeUpload && (
            <div
              className="px-3 py-2 rounded-xl flex flex-col gap-1.5"
              style={{
                background: 'var(--surface-alt)',
                border: '1px solid var(--border)',
              }}
              data-testid="peer-chat-upload-banner"
            >
              <div className="flex items-center justify-between gap-4">
                <span
                  className="text-[11px] font-mono tabular-nums truncate"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {activeUpload.progress.phase === 'preflight'
                    ? t('chat.uploadChecking')
                    : activeUpload.progress.fileCount === 1
                      ? t('chat.uploadingProgressSingle', {
                          percent: activeUpload.progress.percent,
                          loaded: formatByteCount(activeUpload.progress.loadedBytes),
                          total: formatByteCount(activeUpload.progress.totalBytes),
                        })
                      : t('chat.uploadingProgressPlural', {
                          count: activeUpload.progress.fileCount,
                          percent: activeUpload.progress.percent,
                          loaded: formatByteCount(activeUpload.progress.loadedBytes),
                          total: formatByteCount(activeUpload.progress.totalBytes),
                        })}
                </span>
                <button
                  type="button"
                  onClick={handleCancelUpload}
                  className={`apple-press ab-target-min px-2 -my-1 rounded-md text-xs font-medium shrink-0 transition-colors hover:underline ${INTERACTIVE_FOCUS_RING_CLASS}`}
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('common.cancel')}
                </button>
              </div>
              <div
                role="progressbar"
                aria-label={t('chat.uploadProgressAria')}
                aria-valuenow={activeUpload.progress.percent}
                aria-valuemin={0}
                aria-valuemax={100}
                className="w-full h-1 rounded-full overflow-hidden"
                style={{ background: 'var(--border)' }}
              >
                <div
                  className="h-full rounded-full transition-[width] duration-150"
                  style={{
                    width: `${activeUpload.progress.percent}%`,
                    background: 'var(--accent)',
                  }}
                />
              </div>
            </div>
          )}

          {queuedUploadsForActiveChannel.map((batch) => (
            <div
              key={batch.id}
              className="px-3 py-2 rounded-xl flex items-center justify-between gap-4"
              style={{
                background: 'var(--surface-alt)',
                border: '1px solid var(--border)',
              }}
              data-testid="peer-chat-queued-upload-banner"
            >
              <span
                className="text-[11px] font-mono tabular-nums truncate inline-flex items-center gap-1.5"
                style={{ color: 'var(--text-secondary)' }}
              >
                <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                {batch.stagedFiles.length === 1
                  ? t('chat.uploadQueuedSingle')
                  : t('chat.uploadQueuedPlural', { count: batch.stagedFiles.length })}
              </span>
              <button
                type="button"
                onClick={() => handleCancelQueuedUpload(batch.id)}
                className={`apple-press ab-target-min px-2 -my-1 rounded-md text-xs font-medium shrink-0 transition-colors hover:underline ${INTERACTIVE_FOCUS_RING_CLASS}`}
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('common.cancel')}
              </button>
            </div>
          ))}

          {!hasInFlightUploadForActiveChannel && pendingUploadedAttachments.length > 0 && (
            <div
              className="px-3 py-2 rounded-xl flex flex-wrap items-center justify-between gap-2"
              style={{
                background: 'rgba(245, 158, 11, 0.1)',
                border: '1px solid rgba(245, 158, 11, 0.25)',
              }}
              data-testid="peer-chat-recovery-banner"
            >
              <span
                className="text-xs font-medium min-w-0 truncate"
                style={{ color: 'var(--status-warning-text)' }}
              >
                {pendingUploadedAttachments.length === 1
                  ? t('chat.sendFailedRecoverySingle')
                  : t('chat.sendFailedRecoveryPlural', { count: pendingUploadedAttachments.length })}
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void handleSend()}
                  className={`apple-press ab-target-min px-2.5 py-1 rounded-lg text-xs font-semibold transition-colors ${INTERACTIVE_FOCUS_RING_CLASS}`}
                  style={{
                    background: 'var(--surface)',
                    border: '1px solid var(--border)',
                    color: 'var(--accent)',
                  }}
                >
                  {t('chat.retrySend')}
                </button>
                <button
                  type="button"
                  onClick={handleDiscardPendingAttachments}
                  className={`apple-press ab-target-min px-2 py-1 rounded-lg text-xs font-medium transition-colors hover:underline ${INTERACTIVE_FOCUS_RING_CLASS}`}
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('chat.discardDraft')}
                </button>
              </div>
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
              disabled={
                isOfflineDm ||
                Boolean(activeEditingOutbox) ||
                isChatDisabledForGuest
              }
              className="ab-btn ab-btn-ghost w-10 h-10 p-0 shrink-0"
              title={
                isChatDisabledForGuest
                  ? t('chat.disabledByHost')
                  : isOfflineDm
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
              lang={
                isDeferredStarterDraft && inputText.startsWith('Hello from ')
                  ? /* H58_DEFERRED_EN */ getDeferredEnglishLang(locale)
                  : undefined
              }
              value={inputText}
              onChange={(e) => {
                const next = e.target.value;
                setInputText(next);
                if (isDeferredStarterDraft && !next.startsWith('Hello from ')) {
                  setIsDeferredStarterDraft(false);
                }
              }}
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
              placeholder={composerPlaceholder}
              className="ab-input flex-1 min-h-10 py-2.5 px-3.5 text-sm leading-5 resize-none"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  if (sendWithCtrlEnter ? (e.metaKey || e.ctrlKey) : !e.shiftKey) {
                    e.preventDefault();
                    void handleSend();
                  }
                } else if (e.key === 'Escape' && activeEditingOutbox) {
                  e.preventDefault();
                  cancelEditingOutbox();
                }
              }}
            />
            {(() => {
              const isSendDisabled = activeEditingOutbox
                ? !inputText.trim() &&
                  !(activeEditingOutbox.attachments && activeEditingOutbox.attachments.length > 0)
                : isOfflineDm
                  ? !inputText.trim()
                  : availableStagedFiles.length === 0 &&
                    (hasInFlightUploadForActiveChannel
                      ? !inputText.trim() ||
                        (latestInFlightRawTextForActiveChannel !== null &&
                          currentDraft.text === latestInFlightRawTextForActiveChannel)
                      : !inputText.trim() && pendingUploadedAttachments.length === 0);
              const showUploadingSpinner = isUploadingForActiveChannel && isSendDisabled;
              const sendLabel = showUploadingSpinner
                ? t('chat.uploadingAttachments')
                : activeEditingOutbox
                  ? t('common.save')
                  : isOfflineDm
                    ? t('chat.queueMessageAria', { name: selectedPeerName })
                    : t('chat.send');
              return (
                <button
                  type="submit"
                  disabled={isSendDisabled}
                  className="ab-btn ab-btn-primary w-10 h-10 p-0 shrink-0"
                  title={sendLabel}
                  aria-label={sendLabel}
                >
                  {showUploadingSpinner ? (
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  ) : activeEditingOutbox ? (
                    <Check className="w-4 h-4" aria-hidden="true" />
                  ) : isOfflineDm ? (
                    <Clock className="w-4 h-4" aria-hidden="true" />
                  ) : (
                    <M3SendIcon className="w-4 h-4" />
                  )}
                </button>
              );
            })()}
          </form>
          {showKeyboardHints && (
            <p
              className="hidden sm:block px-1 text-[10px]"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {sendWithCtrlEnter ? t('chat.composerHintModEnter') : t('chat.composerHintEnter')}
            </p>
          )}
          <LiveStatusRegion
            politeness="polite"
            visuallyHidden
            active={Boolean(uploadPoliteAnnouncement)}
            data-testid="peer-chat-upload-status"
          >
            {uploadPoliteAnnouncement}
          </LiveStatusRegion>
          <LiveStatusRegion
            politeness="assertive"
            visuallyHidden
            active={Boolean(uploadAssertiveAnnouncement)}
            data-testid="peer-chat-upload-error"
          >
            {uploadAssertiveAnnouncement}
          </LiveStatusRegion>
        </div>
        </div>
      </div>

      <ConfirmModal
        isOpen={canClearChat && isClearConfirmOpen}
        title={t('chat.clearConfirm')}
        message={t('chat.clearConfirmMessage')}
        itemName={t('chat.roomBroadcast')}
        itemType="history"
        confirmLabel={t('chat.clearBroadcastAction')}
        pendingLabel={t('confirmModal.clearing')}
        onConfirm={async () => {
          if (!canClearChat || !onClearChat) return false;
          const ok = await onClearChat();
          return ok !== false;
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
