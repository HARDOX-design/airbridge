import React, { useState, useEffect, useCallback, useMemo, useRef, Suspense } from 'react';
import { m, AnimatePresence } from 'framer-motion';
import {
  ExternalLink,
  Clock,
  Trash2,
  ImagePlus,
  Download,
  X,
  ClipboardPaste,
  Search,
  QrCode,
  Pencil,
  Pin,
} from 'lucide-react';
import type { ClipboardItem, RoomDirectoryEntry, ServerInfo, ShowToastOptions } from '../hooks/useWebSocket';
import { M3ClipboardIcon, M3CopyIcon, M3CheckIcon, M3SendIcon } from './M3Icons';
import { DeviceOsIcon } from './DeviceOsIcon';
import { ConfirmModal } from './ConfirmModal';
import { AccessibleModal } from './AccessibleModal';
import { ModalLoadingShell } from './LoadingShells';
import { LazyClipboardQrModal, createPrefetchHandlers } from '../utils/lazyRegistry';
import { ScrollableRegion } from './ScrollableRegion';
import { LinkifiedText } from './LinkifiedText';
import { ExternalOpenLink } from './ExternalOpenLink';
import {
  buildRoomDirectoryMap,
  canDeleteClipboardItem,
  copyToClipboard,
  copyImageToClipboard,
  extractImageFilesFromClipboardData,
  filterClipboardItems,
  getClipboardImageSrc,
  partitionClipboardItems,
  readTextFromClipboard,
  resolveClipboardSenderName,
} from '../utils/clipboard';
import type { PeerPreference } from '../utils/peerPreferences';
import { requestHostAction } from '../utils/hostActions';
import { isCapabilitySupported } from '../utils/serverCapabilities';
import { formatByteCount } from '../utils/formatDuration';
import { getFallbackLang, useTranslation } from '../i18n';
import { tokenizeTextWithLinks } from '../utils/urlLinks';
import { SendUrlToDeviceButton } from './SendUrlToDeviceButton';
import type { ConnectedDevice } from '../hooks/useWebSocket';

const ClipboardQrModal = LazyClipboardQrModal.Component;

interface ClipboardComposerProps {
  onSendClipboard: (text: string) => boolean;
  onSendClipboardImage?: (fileOrBlob: Blob, filename?: string) => Promise<ClipboardItem | null>;
  onPasteFiles?: (clipboardData: DataTransfer | null) => boolean;
  showToast: (
    msg: string,
    type?: 'info' | 'success' | 'error' | 'warning',
    options?: ShowToastOptions
  ) => void;
  initialDraft?: string;
  onConsumeDraft?: () => void;
  editRequest?: { text: string; nonce: number } | null;
}

const ClipboardComposer: React.FC<ClipboardComposerProps> = ({
  onSendClipboard,
  onSendClipboardImage,
  onPasteFiles,
  showToast,
  initialDraft,
  onConsumeDraft,
  editRequest,
}) => {
  const { t } = useTranslation();
  const [inputText, setInputText] = useState(initialDraft || '');
  const [prevInitialDraft, setPrevInitialDraft] = useState(initialDraft);
  const [prevEditNonce, setPrevEditNonce] = useState<number>(editRequest?.nonce ?? 0);
  const [isUploadingImage, setIsUploadingImage] = useState(false);
  const [isReadingClipboard, setIsReadingClipboard] = useState(false);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  if (initialDraft !== prevInitialDraft) {
    setPrevInitialDraft(initialDraft);
    if (initialDraft) {
      setInputText(initialDraft);
    }
  }

  if (editRequest && editRequest.nonce !== prevEditNonce) {
    setPrevEditNonce(editRequest.nonce);
    setInputText(editRequest.text);
  }

  useEffect(() => {
    if (initialDraft) {
      onConsumeDraft?.();
    }
  }, [initialDraft, onConsumeDraft]);

  useEffect(() => {
    if (!editRequest) return;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    const len = el.value.length;
    el.setSelectionRange(len, len);
    el.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }, [editRequest]);

  const handleUploadImageFiles = async (files: File[]) => {
    if (!onSendClipboardImage || files.length === 0) return;
    setIsUploadingImage(true);
    try {
      let syncedCount = 0;
      for (const file of files) {
        const res = await onSendClipboardImage(file, file.name);
        if (res) syncedCount++;
      }
      if (syncedCount > 0) {
        showToast(
          syncedCount === 1
            ? t('clipboard.imageSyncedOne')
            : t('clipboard.imageSyncedMany', { count: syncedCount }),
          'success'
        );
      }
    } finally {
      setIsUploadingImage(false);
    }
  };

  const handlePasteAndSync = async () => {
    if (isReadingClipboard) return;
    setIsReadingClipboard(true);
    try {
      const result = await readTextFromClipboard();
      if (result.ok) {
        onSendClipboard(result.text);
        return;
      }
      if (result.reason === 'empty') {
        showToast(t('clipboard.clipboardEmpty'), 'info');
        return;
      }
      textareaRef.current?.focus();
      if (result.reason === 'permission-denied') {
        showToast(t('clipboard.pastePermissionDenied'), 'warning');
      } else {
        showToast(t('clipboard.pasteFallbackHint'), 'info');
      }
    } finally {
      setIsReadingClipboard(false);
    }
  };

  const handleSubmit = (
    e: React.SubmitEvent<HTMLFormElement> | React.KeyboardEvent<HTMLTextAreaElement>
  ) => {
    e.preventDefault();
    if (inputText.trim()) {
      if (onSendClipboard(inputText)) setInputText('');
    }
  };

  return (
    <div className="ab-card p-5 space-y-3">
      <div className="flex items-center justify-between">
        <h1 className="font-display text-base font-bold" style={{ color: 'var(--text-primary)' }}>
          {t('clipboard.title')}
        </h1>
        <span className="ab-kicker">{t('header.perm.clipboard')}</span>
      </div>

      <form onSubmit={handleSubmit} className="space-y-3">
        <textarea
          ref={textareaRef}
          value={inputText}
          onChange={(e) => setInputText(e.target.value)}
          onPaste={(e) => {
            if (onSendClipboardImage) {
              const pastedImages = extractImageFilesFromClipboardData(e.clipboardData);
              if (pastedImages.length > 0) {
                e.preventDefault();
                e.stopPropagation();
                e.nativeEvent.stopPropagation();
                void handleUploadImageFiles(pastedImages);
                return;
              }
            }
            if (onPasteFiles?.(e.clipboardData)) {
              e.preventDefault();
              e.stopPropagation();
              e.nativeEvent.stopPropagation();
            }
          }}
          placeholder={t('clipboard.placeholder')}
          rows={3}
          className="ab-input p-3.5 text-sm resize-none"
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              handleSubmit(e);
            }
          }}
        />

        <div className="flex items-center justify-between gap-2">
          <span className="text-xs hidden sm:inline" style={{ color: 'var(--text-tertiary)' }}>
            ⌘ / Ctrl + Enter
          </span>

          <div className="flex items-center gap-2 ms-auto flex-wrap justify-end">
            {onSendClipboardImage && (
              <>
                <input
                  ref={imageInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    const files = Array.from(e.target.files || []);
                    e.target.value = '';
                    if (files.length > 0) void handleUploadImageFiles(files);
                  }}
                />
                <button
                  type="button"
                  disabled={isUploadingImage}
                  onClick={() => imageInputRef.current?.click()}
                  className="ab-btn ab-btn-ghost text-xs h-9 px-3"
                >
                  <ImagePlus className="w-3.5 h-3.5" />
                  <span>{isUploadingImage ? t('clipboard.syncing') : t('clipboard.addImage')}</span>
                </button>
              </>
            )}
            <button
              type="button"
              disabled={isReadingClipboard}
              onClick={() => void handlePasteAndSync()}
              className="ab-btn ab-btn-ghost text-xs h-9 px-3.5 border"
              style={{ borderColor: 'var(--border)' }}
            >
              <ClipboardPaste className="w-3.5 h-3.5" />
              <span>{t('clipboard.readFromClipboard')}</span>
            </button>
            <button
              type="submit"
              disabled={!inputText.trim()}
              className="ab-btn ab-btn-primary text-xs h-9 px-4"
            >
              <M3SendIcon className="w-3.5 h-3.5" />
              <span>{t('clipboard.syncButton')}</span>
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};

interface ClipboardHistoryCardProps {
  item: ClipboardItem;
  resolvedFrom: string;
  isCopied: boolean;
  canOpenUrlOnHost: boolean;
  canDelete: boolean;
  isDeleting: boolean;
  isPinning: boolean;
  isQrActive: boolean;
  resolvedHostLabel: string;
  onCopyItem: (item: ClipboardItem) => void;
  onOpenQr: (item: ClipboardItem) => void;
  onEditAndResend: (item: ClipboardItem) => void;
  onTogglePin?: (item: ClipboardItem) => void;
  onDeleteItem?: (id: string) => void;
  onPreviewImage: (item: ClipboardItem) => void;
  onOpenRemoteMacUrl: (url: string) => void;
  devices: ConnectedDevice[];
  myDeviceId?: string;
  isConnected?: boolean;
  onSendUrlToDevice?: (targetDeviceId: string, url: string, targetLabel?: string) => boolean;
}

const ClipboardHistoryCard: React.FC<ClipboardHistoryCardProps> = React.memo(({
  item,
  resolvedFrom,
  isCopied,
  canOpenUrlOnHost,
  canDelete,
  isDeleting,
  isPinning,
  isQrActive,
  resolvedHostLabel,
  onCopyItem,
  onOpenQr,
  onEditAndResend,
  onTogglePin,
  onDeleteItem,
  onPreviewImage,
  onOpenRemoteMacUrl,
  devices,
  myDeviceId,
  isConnected,
  onSendUrlToDevice,
}) => {
  const { t, locale } = useTranslation();
  const { segments, primaryUrl } = useMemo(() => {
    const tokenized = tokenizeTextWithLinks(item.text);
    const firstLink = tokenized.find((segment) => segment.type === 'link');
    return {
      segments: tokenized,
      primaryUrl: firstLink ? { text: firstLink.text, href: firstLink.href } : null,
    };
  }, [item.text]);

  const formattedTime = useMemo(
    () => new Date(item.timestamp).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }),
    [item.timestamp, locale],
  );

  return (
    <m.div
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.14 }}
      className="ab-card-flush p-4 space-y-3"
    >
      <div className="flex items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2 min-w-0">
          <DeviceOsIcon os={item.from} className="w-3.5 h-3.5 shrink-0" active />
          <span className="font-medium truncate" style={{ color: 'var(--text-secondary)' }}>
            {resolvedFrom}
          </span>
        </div>

        <span className="flex items-center gap-1 text-[11px] font-mono tabular-nums shrink-0" style={{ color: 'var(--text-tertiary)' }}>
          <Clock className="w-3 h-3" />
          {formattedTime}
        </span>
      </div>

      {item.kind === 'image' && item.imageUrl ? (
        <div
          className="p-2.5 rounded-xl space-y-2"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
          }}
        >
          <button
            type="button"
            onClick={() => onPreviewImage(item)}
            className="block w-full rounded-lg overflow-hidden text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
            aria-label={t('fileTransfer.previewItemAria', { name: item.filename || t('clipboard.imageFallbackName') })}
          >
            <img
              src={getClipboardImageSrc(item.imageUrl)}
              alt={item.filename || 'Synced clipboard image'}
              loading="lazy"
              className="max-h-64 w-full object-contain rounded-lg bg-black/5 dark:bg-white/5"
            />
          </button>
          <div className="flex items-center justify-between gap-2 text-[11px] font-mono" style={{ color: 'var(--text-tertiary)' }}>
            <span className="truncate" dir="ltr" lang={getFallbackLang(locale, !item.filename)}>
              {item.filename || 'clipboard-image.png'}
            </span>
            {typeof item.size === 'number' && item.size > 0 && (
              <span className="shrink-0 tabular-nums">{formatByteCount(item.size)}</span>
            )}
          </div>
        </div>
      ) : (
        <ScrollableRegion
          role="group"
          aria-label={t('clipboard.entryFrom', { from: resolvedFrom })}
          className="text-xs sm:text-sm font-mono whitespace-pre-wrap break-words p-3 rounded-xl max-h-48 overflow-y-auto leading-relaxed"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
            color: 'var(--text-primary)',
          }}
        >
          <LinkifiedText
            text={item.text}
            segments={segments}
            linkClassName="underline underline-offset-2 text-[var(--accent)] hover:opacity-80 select-text"
          />
        </ScrollableRegion>
      )}

      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          <button type="button" onClick={() => onCopyItem(item)} className="ab-btn ab-btn-ghost h-8 px-3 text-xs">
            {isCopied ? (
              <>
                <M3CheckIcon className="w-3.5 h-3.5" style={{ color: 'var(--success)' }} />
                <span style={{ color: 'var(--success)' }}>{t('common.copied')}</span>
              </>
            ) : (
              <>
                <M3CopyIcon className="w-3.5 h-3.5" />
                <span>{item.kind === 'image' ? t('clipboard.copyImage') : t('common.copy')}</span>
              </>
            )}
          </button>

          {item.kind === 'image' && item.imageUrl && (
            <a
              href={getClipboardImageSrc(item.imageUrl, true)}
              download={item.filename || 'clipboard-image.png'}
              className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{t('common.download')}</span>
            </a>
          )}

          {item.kind !== 'image' && primaryUrl && (
            <>
              {canOpenUrlOnHost ? (
                <button
                  type="button"
                  onClick={() => onOpenRemoteMacUrl(primaryUrl.href)}
                  className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
                  style={{ color: 'var(--accent)' }}
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>{t('common.open')} ({resolvedHostLabel})</span>
                </button>
              ) : (
                <ExternalOpenLink
                  href={primaryUrl.href}
                  showIcon
                  className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
                  style={{ color: 'var(--accent)' }}
                >
                  <span>{t('common.open')}</span>
                </ExternalOpenLink>
              )}
              <SendUrlToDeviceButton
                url={primaryUrl.href}
                devices={devices}
                myDeviceId={myDeviceId}
                isConnected={isConnected}
                onSendUrlToDevice={onSendUrlToDevice}
              />
            </>
          )}

          {item.kind !== 'image' && item.text.trim().length > 0 && (
            <>
              <button
                type="button"
                onClick={() => onOpenQr(item)}
                {...createPrefetchHandlers(LazyClipboardQrModal.preload)}
                className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
                style={
                  isQrActive
                    ? { background: 'var(--accent-soft)', color: 'var(--accent)' }
                    : undefined
                }
                data-testid="clipboard-qr-btn"
              >
                <QrCode className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{t('clipboard.qrButton')}</span>
              </button>

              <button
                type="button"
                onClick={() => onEditAndResend(item)}
                className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
                data-testid="clipboard-edit-resend-btn"
              >
                <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{t('clipboard.editAndResend')}</span>
              </button>
            </>
          )}
        </div>

        <div className="flex items-center gap-1 ms-auto">
          {onTogglePin && (
            <button
              type="button"
              disabled={isPinning}
              onClick={() => onTogglePin(item)}
              aria-pressed={Boolean(item.pinned)}
              aria-label={item.pinned ? t('clipboard.unpinItem') : t('clipboard.pinItem')}
              title={item.pinned ? t('clipboard.unpinItem') : t('clipboard.pinItem')}
              className="apple-press inline-flex items-center justify-center w-8 h-8 rounded-lg ab-icon-btn-muted transition-colors disabled:opacity-50"
              style={item.pinned ? { color: 'var(--accent)' } : undefined}
              data-testid="clipboard-pin-btn"
            >
              <Pin
                className="w-4 h-4"
                fill={item.pinned ? 'currentColor' : 'none'}
                aria-hidden="true"
              />
            </button>
          )}

          {canDelete && onDeleteItem && (
            <button
              type="button"
              disabled={isDeleting}
              onClick={() => onDeleteItem(item.id)}
              aria-label={t('clipboard.deleteItem')}
              title={t('clipboard.deleteItem')}
              className="apple-press inline-flex items-center justify-center w-8 h-8 rounded-lg ab-icon-btn-muted hover:text-red-600 dark:hover:text-red-400 transition-colors disabled:opacity-50"
            >
              <Trash2 className="w-4 h-4" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </m.div>
  );
});

ClipboardHistoryCard.displayName = 'ClipboardHistoryCard';

interface UniversalClipboardProps {
  items: ClipboardItem[];
  devices?: ConnectedDevice[];
  isConnected?: boolean;
  onSendUrlToDevice?: (targetDeviceId: string, url: string, targetLabel?: string) => boolean;
  roomDirectory?: RoomDirectoryEntry[];
  peerPreferences?: Record<string, PeerPreference>;
  onSendClipboard: (text: string) => boolean;
  onSendClipboardImage?: (fileOrBlob: Blob, filename?: string) => Promise<ClipboardItem | null>;
  onPasteFiles?: (clipboardData: DataTransfer | null) => boolean;
  onTogglePinClipboardItem?: (id: string, pinned?: boolean) => Promise<boolean> | void;
  onDeleteClipboardItem?: (id: string) => Promise<boolean> | void;
  onDeleteClipboardItems?: (
    ids: string[]
  ) => Promise<{ deletedIds: string[]; failedIds: string[]; error?: string } | boolean> | void;
  onClearClipboard?: () => Promise<boolean> | void;
  myDeviceId?: string;
  isMac: boolean;
  isWindows?: boolean;
  hostLabel?: string;
  isHost?: boolean;
  serverInfo?: ServerInfo | null;
  showToast: (
    msg: string,
    type?: 'info' | 'success' | 'error' | 'warning',
    options?: ShowToastOptions
  ) => void;
  initialDraft?: string;
  onConsumeDraft?: () => void;
}

export const UniversalClipboard: React.FC<UniversalClipboardProps> = ({
  items,
  devices = [],
  isConnected = true,
  onSendUrlToDevice,
  roomDirectory = [],
  peerPreferences = {},
  onSendClipboard,
  onSendClipboardImage,
  onPasteFiles,
  onTogglePinClipboardItem,
  onDeleteClipboardItem,
  onDeleteClipboardItems,
  onClearClipboard,
  myDeviceId,
  isMac,
  isWindows = false,
  hostLabel,
  isHost = false,
  serverInfo,
  showToast,
  initialDraft,
  onConsumeDraft,
}) => {
  const { t, locale } = useTranslation();
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [deletingIds, setDeletingIds] = useState<Set<string>>(() => new Set());
  const [pinningIds, setPinningIds] = useState<Set<string>>(() => new Set());
  const [searchQuery, setSearchQuery] = useState('');
  const [confirmState, setConfirmState] = useState<
    | { mode: 'all' }
    | { mode: 'matching'; query: string; targetIds: string[] }
    | null
  >(null);
  const [previewItem, setPreviewItem] = useState<ClipboardItem | null>(null);
  const [qrItem, setQrItem] = useState<ClipboardItem | null>(null);
  const [editRequest, setEditRequest] = useState<{ text: string; nonce: number } | null>(null);
  const copyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const canClearClipboard = Boolean(isHost);
  const canOpenUrlOnHost =
    Boolean(isHost) && isCapabilitySupported(serverInfo?.capabilities, 'openUrl');
  const roomDirectoryMap = useMemo(
    () => buildRoomDirectoryMap(roomDirectory),
    [roomDirectory],
  );
  const filteredItems = useMemo(
    () => filterClipboardItems(items, searchQuery, { peerPreferences, roomDirectoryMap }),
    [items, searchQuery, peerPreferences, roomDirectoryMap],
  );
  const { pinned: pinnedItems, recent: recentItems } = useMemo(
    () => partitionClipboardItems(filteredItems),
    [filteredItems],
  );
  const totalUnpinnedCount = useMemo(
    () => items.reduce((acc, item) => acc + (item.pinned === true ? 0 : 1), 0),
    [items],
  );
  const matchingDeletableItems = useMemo(
    () => recentItems.filter((item) => canDeleteClipboardItem(item, isHost, myDeviceId)),
    [recentItems, isHost, myDeviceId],
  );
  const isSearching = searchQuery.trim().length > 0;

  const [prevCanClearClipboard, setPrevCanClearClipboard] = useState(canClearClipboard);
  if (canClearClipboard !== prevCanClearClipboard) {
    setPrevCanClearClipboard(canClearClipboard);
    if (!canClearClipboard) {
      setConfirmState(null);
    }
  }

  useEffect(() => {
    return () => {
      if (copyTimeoutRef.current !== null) {
        clearTimeout(copyTimeoutRef.current);
      }
    };
  }, []);

  const resolvedHostLabel = hostLabel || (isWindows ? 'Windows' : isMac ? 'Mac' : 'Host');

  const handleCopyItem = useCallback(async (item: ClipboardItem) => {
    if (item.kind === 'image' && item.imageUrl) {
      const result = await copyImageToClipboard(item.imageUrl, item.imageId, isHost);
      if (result.ok) {
        if (copyTimeoutRef.current !== null) {
          clearTimeout(copyTimeoutRef.current);
        }
        setCopiedId(item.id);
        showToast(t('clipboard.imageCopied'), 'success');
        copyTimeoutRef.current = setTimeout(() => {
          copyTimeoutRef.current = null;
          setCopiedId(null);
        }, 2000);
      } else if (result.method === 'host_unavailable') {
        showToast(result.hint || result.error || t('clipboard.copyImageFailed'), 'warning');
      } else if (result.method === 'unsupported') {
        showToast(t('clipboard.copyImageHttpWarning'), 'warning');
      } else {
        showToast(result.hint || result.error || t('clipboard.copyImageFailed'), 'error');
      }
      return;
    }
    const success = await copyToClipboard(item.text);
    if (success) {
      if (copyTimeoutRef.current !== null) {
        clearTimeout(copyTimeoutRef.current);
      }
      setCopiedId(item.id);
      showToast(t('clipboard.copied'), 'success');
      copyTimeoutRef.current = setTimeout(() => {
        copyTimeoutRef.current = null;
        setCopiedId(null);
      }, 2000);
    } else {
      showToast(t('pairing.linkCopyFailed'), 'error');
    }
  }, [isHost, showToast, t]);

  const handleOpenRemoteMacUrl = useCallback(async (url: string) => {
    const forbiddenError = t('tools.openUrlHostOnly', { host: resolvedHostLabel });
    const fallbackError = t('tools.openOnHostFailed', { host: resolvedHostLabel });
    const networkError = t('tools.triggerBrowserFailed');
    const result = await requestHostAction(
      '/api/open-url',
      { url },
      {
        forbiddenError,
        fallbackError,
        networkError,
        unavailableError: t('errors.featureUnavailable'),
      }
    );
    if (result.ok) {
      showToast(t('tools.openedOnHost', { host: resolvedHostLabel }), 'success');
    } else {
      const errMsg = result.error || fallbackError;
      const isLocalizedFallback =
        errMsg === forbiddenError || errMsg === fallbackError || errMsg === networkError;
      showToast(
        errMsg,
        'error',
        isLocalizedFallback ? undefined : { lang: getFallbackLang(locale, true) }
      );
    }
  }, [locale, resolvedHostLabel, showToast, t]);

  const handleTogglePin = useCallback(async (item: ClipboardItem) => {
    if (!onTogglePinClipboardItem) return;
    const nextPinned = !item.pinned;
    setPinningIds((prev) => {
      if (prev.has(item.id)) return prev;
      const next = new Set(prev);
      next.add(item.id);
      return next;
    });
    try {
      const result = await onTogglePinClipboardItem(item.id, nextPinned);
      if (result === true) {
        showToast(
          nextPinned ? t('clipboard.pinnedToast') : t('clipboard.unpinnedToast'),
          'info'
        );
      }
    } finally {
      setPinningIds((prev) => {
        if (!prev.has(item.id)) return prev;
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
    }
  }, [onTogglePinClipboardItem, showToast, t]);

  const handleEditAndResend = useCallback((item: ClipboardItem) => {
    if (item.kind === 'image' || !item.text) return;
    setEditRequest((prev) => ({
      text: item.text,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
  }, []);

  const handleDeleteItem = useCallback(async (id: string) => {
    if (!onDeleteClipboardItem) return;
    setDeletingIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
    try {
      const result = await onDeleteClipboardItem(id);
      if (result === true) {
        showToast(t('clipboard.itemDeleted'), 'info');
      }
    } finally {
      setDeletingIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }, [onDeleteClipboardItem, showToast, t]);

  const handleConfirmClear = useCallback(async (): Promise<boolean> => {
    if (!canClearClipboard || !confirmState) return false;
    if (confirmState.mode === 'all') {
      if (!onClearClipboard) return false;
      const ok = await onClearClipboard();
      return ok !== false;
    }

    if (!onDeleteClipboardItems && !onDeleteClipboardItem) return false;
    const targetIds = confirmState.targetIds;
    if (targetIds.length === 0) return true;

    let deletedCount = 0;
    let failedIds: string[] = [];
    let batchError: string | undefined;

    setDeletingIds((prev) => {
      const next = new Set(prev);
      for (const id of targetIds) {
        next.add(id);
      }
      return next;
    });

    try {
      if (onDeleteClipboardItems) {
        const result = await onDeleteClipboardItems(targetIds);
        if (result === false) {
          failedIds = [...targetIds];
        } else if (result && typeof result === 'object') {
          deletedCount = result.deletedIds.length;
          failedIds = result.failedIds;
          batchError = result.error;
        } else {
          deletedCount = targetIds.length;
        }
      } else if (onDeleteClipboardItem) {
        for (const id of targetIds) {
          try {
            const result = await onDeleteClipboardItem(id);
            if (result === false) {
              failedIds.push(id);
            } else {
              deletedCount += 1;
            }
          } catch {
            failedIds.push(id);
          }
        }
      }
    } catch (err) {
      failedIds = [...targetIds];
      if (err instanceof Error && err.message) {
        batchError = err.message;
      }
    } finally {
      setDeletingIds((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (const id of targetIds) {
          if (next.delete(id)) {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }

    if (failedIds.length === 0) {
      const toastCount = deletedCount > 0 ? deletedCount : targetIds.length;
      showToast(
        toastCount === 1
          ? t('clipboard.clearedMatchingOne')
          : t('clipboard.clearedMatchingMany', { count: toastCount }),
        'info'
      );
      return true;
    }

    setConfirmState((prev) =>
      prev && prev.mode === 'matching' ? { ...prev, targetIds: failedIds } : prev
    );
    throw new Error(
      deletedCount > 0
        ? t('clipboard.clearMatchingPartialError', {
            deleted: deletedCount,
            failed: failedIds.length,
          })
        : batchError || t('clipboard.clearMatchingFailed')
    );
  }, [canClearClipboard, confirmState, onClearClipboard, onDeleteClipboardItem, onDeleteClipboardItems, showToast, t]);

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      {/* Composer */}
      <ClipboardComposer
        onSendClipboard={onSendClipboard}
        onSendClipboardImage={onSendClipboardImage}
        onPasteFiles={onPasteFiles}
        showToast={showToast}
        initialDraft={initialDraft}
        onConsumeDraft={onConsumeDraft}
        editRequest={editRequest}
      />

      {/* Pinned Section */}
      {pinnedItems.length > 0 && (
        <section className="space-y-3" data-testid="clipboard-pinned-section">
          <div className="flex items-center gap-2 px-1">
            <Pin
              className="w-4 h-4 shrink-0"
              fill="currentColor"
              style={{ color: 'var(--accent)' }}
              aria-hidden="true"
            />
            <h2 className="font-display text-sm font-bold" style={{ color: 'var(--text-primary)' }}>
              {t('clipboard.pinnedSection')}
            </h2>
            <span
              className="inline-flex items-center justify-center px-2 py-0.5 rounded-full text-xs font-mono tabular-nums"
              style={{
                background: 'var(--surface-alt)',
                color: 'var(--text-secondary)',
              }}
            >
              {pinnedItems.length}
            </span>
          </div>

          <div className="space-y-2.5">
            <AnimatePresence>
              {pinnedItems.map((item) => (
                <ClipboardHistoryCard
                  key={item.id}
                  item={item}
                  resolvedFrom={resolveClipboardSenderName(item, {
                    peerPreferences,
                    roomDirectoryMap,
                  })}
                  isCopied={copiedId === item.id}
                  canOpenUrlOnHost={canOpenUrlOnHost}
                  canDelete={Boolean(
                    onDeleteClipboardItem && canDeleteClipboardItem(item, isHost, myDeviceId)
                  )}
                  isDeleting={deletingIds.has(item.id)}
                  isPinning={pinningIds.has(item.id)}
                  isQrActive={qrItem?.id === item.id}
                  resolvedHostLabel={resolvedHostLabel}
                  onCopyItem={handleCopyItem}
                  onOpenQr={setQrItem}
                  onEditAndResend={handleEditAndResend}
                  onTogglePin={onTogglePinClipboardItem ? handleTogglePin : undefined}
                  onDeleteItem={handleDeleteItem}
                  onPreviewImage={setPreviewItem}
                  onOpenRemoteMacUrl={handleOpenRemoteMacUrl}
                  devices={devices}
                  myDeviceId={myDeviceId}
                  isConnected={isConnected}
                  onSendUrlToDevice={onSendUrlToDevice}
                />
              ))}
            </AnimatePresence>
          </div>
        </section>
      )}

      {/* History Feed */}
      <div className="space-y-3" data-testid="clipboard-recent-section">
        <div className="flex flex-wrap items-center justify-between gap-2.5 px-1">
          <div className="flex items-center gap-2">
            <h2 className="font-display text-sm font-bold" style={{ color: 'var(--text-primary)' }}>
              {t('clipboard.recentHistory')}
            </h2>
            <span
              className="inline-flex items-center justify-center px-2 py-0.5 rounded-full text-xs font-mono tabular-nums"
              style={{
                background: 'var(--surface-alt)',
                color: 'var(--text-secondary)',
              }}
            >
              {isSearching ? `${recentItems.length}/${totalUnpinnedCount}` : totalUnpinnedCount}
            </span>
          </div>

          {items.length > 0 && (
            <div className="flex items-center gap-2 flex-1 sm:flex-initial justify-end min-w-[200px]">
              <div className="relative flex-1 sm:flex-initial sm:w-56 md:w-64">
                <Search
                  className="w-3.5 h-3.5 pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2"
                  style={{ color: 'var(--text-tertiary)' }}
                  aria-hidden="true"
                />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t('clipboard.searchPlaceholder')}
                  aria-label={t('clipboard.searchAriaLabel')}
                  className="ab-input h-8 text-xs ps-8 pe-8 w-full"
                />
                {isSearching && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    aria-label={t('clipboard.clearSearch')}
                    title={t('clipboard.clearSearch')}
                    className="absolute end-1 top-1/2 -translate-y-1/2 w-6 h-6 rounded-md inline-flex items-center justify-center ab-icon-btn-muted transition-colors"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              {canClearClipboard &&
                (isSearching
                  ? (onDeleteClipboardItems || onDeleteClipboardItem) && matchingDeletableItems.length > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          setConfirmState({
                            mode: 'matching',
                            query: searchQuery.trim(),
                            targetIds: matchingDeletableItems.map((item) => item.id),
                          })
                        }
                        className="apple-press inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-lg text-xs font-semibold bg-red-500/10 border border-red-500/25 text-red-700 dark:text-red-400 hover:bg-red-500/20 transition-colors whitespace-nowrap shrink-0"
                        title={t('clipboard.clearMatching')}
                        aria-label={t('clipboard.clearMatching')}
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>{t('clipboard.clearMatching')}</span>
                      </button>
                    )
                  : onClearClipboard && totalUnpinnedCount > 0 && (
                      <button
                        type="button"
                        onClick={() => setConfirmState({ mode: 'all' })}
                        className="apple-press inline-flex items-center justify-center w-8 h-8 rounded-lg ab-icon-btn-muted hover:text-red-600 dark:hover:text-red-400 transition-colors shrink-0"
                        title={t('common.clearAll')}
                        aria-label={t('common.clearAll')}
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    ))}
            </div>
          )}
        </div>

        {items.length === 0 ? (
          <div className="py-12 text-center rounded-2xl" style={{ border: '1px solid var(--border)' }}>
            <M3ClipboardIcon className="w-6 h-6 mx-auto mb-2.5" style={{ color: 'var(--text-tertiary)' }} />
            <p className="text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>
              {t('clipboard.empty')}
            </p>
            <p className="text-xs mt-1" style={{ color: 'var(--text-tertiary)' }}>
              {t('clipboard.emptyHint')}
            </p>
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="py-10 text-center rounded-2xl space-y-2.5" style={{ border: '1px solid var(--border)' }}>
            <Search className="w-5 h-5 mx-auto" style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
            <p className="text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>
              {t('clipboard.noSearchResults')}
            </p>
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="ab-btn ab-btn-ghost h-8 px-3 text-xs mx-auto"
            >
              {t('clipboard.clearSearch')}
            </button>
          </div>
        ) : recentItems.length > 0 ? (
          <div className="space-y-2.5">
            <AnimatePresence>
              {recentItems.map((item) => (
                <ClipboardHistoryCard
                  key={item.id}
                  item={item}
                  resolvedFrom={resolveClipboardSenderName(item, {
                    peerPreferences,
                    roomDirectoryMap,
                  })}
                  isCopied={copiedId === item.id}
                  canOpenUrlOnHost={canOpenUrlOnHost}
                  canDelete={Boolean(
                    onDeleteClipboardItem && canDeleteClipboardItem(item, isHost, myDeviceId)
                  )}
                  isDeleting={deletingIds.has(item.id)}
                  isPinning={pinningIds.has(item.id)}
                  isQrActive={qrItem?.id === item.id}
                  resolvedHostLabel={resolvedHostLabel}
                  onCopyItem={handleCopyItem}
                  onOpenQr={setQrItem}
                  onEditAndResend={handleEditAndResend}
                  onTogglePin={onTogglePinClipboardItem ? handleTogglePin : undefined}
                  onDeleteItem={handleDeleteItem}
                  onPreviewImage={setPreviewItem}
                  onOpenRemoteMacUrl={handleOpenRemoteMacUrl}
                  devices={devices}
                  myDeviceId={myDeviceId}
                  isConnected={isConnected}
                  onSendUrlToDevice={onSendUrlToDevice}
                />
              ))}
            </AnimatePresence>
          </div>
        ) : null}
      </div>

      <ConfirmModal
        isOpen={canClearClipboard && confirmState !== null}
        title={
          confirmState?.mode === 'matching'
            ? confirmState.targetIds.length === 1
              ? t('clipboard.clearMatchingTitleOne')
              : t('clipboard.clearMatchingTitleMany', { count: confirmState.targetIds.length })
            : t('common.clearAll')
        }
        message={
          confirmState?.mode === 'matching'
            ? confirmState.targetIds.length === 1
              ? t('clipboard.clearMatchingMessageOne', { query: confirmState.query })
              : t('clipboard.clearMatchingMessageMany', {
                  count: confirmState.targetIds.length,
                  query: confirmState.query,
                })
            : t('clipboard.clearConfirmUnpinned')
        }
        itemName={
          confirmState?.mode === 'matching'
            ? confirmState.targetIds.length === 1
              ? t('clipboard.clearMatchingScopeOne')
              : t('clipboard.clearMatchingScopeMany', { count: confirmState.targetIds.length })
            : undefined
        }
        itemType={confirmState?.mode === 'matching' ? 'clipboard' : 'general'}
        confirmLabel={
          confirmState?.mode === 'matching'
            ? t('clipboard.clearMatchingConfirm', { count: confirmState.targetIds.length })
            : t('common.clearAll')
        }
        pendingLabel={t('confirmModal.clearing')}
        onConfirm={handleConfirmClear}
        onClose={() => setConfirmState(null)}
      />

      {qrItem && (
        <Suspense
          fallback={
            <ModalLoadingShell
              title={t('clipboard.qrModalTitle')}
              onClose={() => setQrItem(null)}
            />
          }
        >
          <ClipboardQrModal
            item={qrItem}
            onClose={() => setQrItem(null)}
            showToast={showToast}
          />
        </Suspense>
      )}

      <AccessibleModal
        isOpen={Boolean(previewItem?.imageUrl)}
        onClose={() => setPreviewItem(null)}
        role="dialog"
        barePanel
        ariaLabel={previewItem?.filename || t('clipboard.imagePreviewAria')}
        backdropClassName="!bg-black/80 !backdrop-blur-sm"
        className="max-w-4xl max-h-[90vh] w-full flex flex-col items-center gap-3"
      >
        {previewItem?.imageUrl && (
          <>
            <button
              type="button"
              onClick={() => setPreviewItem(null)}
              aria-label={t('clipboard.closeImagePreviewAria')}
              className="apple-press self-end w-9 h-9 rounded-full bg-white/15 hover:bg-white/25 text-white flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
            >
              <X className="w-4 h-4" />
            </button>
            <img
              src={getClipboardImageSrc(previewItem.imageUrl)}
              alt={previewItem.filename || 'Synced clipboard image'}
              className="max-h-[75vh] max-w-full rounded-2xl object-contain shadow-2xl border border-white/10"
            />
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleCopyItem(previewItem)}
                className="ab-btn ab-btn-primary h-9 px-4 text-xs"
              >
                <M3CopyIcon className="w-3.5 h-3.5" />
                <span>{t('clipboard.copyImage')}</span>
              </button>
              <a
                href={getClipboardImageSrc(previewItem.imageUrl, true)}
                download={previewItem.filename || 'clipboard-image.png'}
                className="ab-btn ab-btn-ghost h-9 px-4 text-xs bg-white/10 text-white hover:bg-white/20"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{t('common.download')}</span>
              </a>
            </div>
          </>
        )}
      </AccessibleModal>
    </div>
  );
};
