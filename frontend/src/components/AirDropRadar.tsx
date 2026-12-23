import React, { useState, useRef, Suspense } from 'react';
import { FolderUp, Upload, Clock, QrCode, Star, Pencil, MessageSquare } from 'lucide-react';
import type { ConnectedDevice, RoomDirectoryEntry, ServerInfo } from '../hooks/useWebSocket';
import { buildHttpsSwitchUrl, isWebCryptoAvailable } from '../utils/e2ee';
import { formatDurationMs, formatByteCount } from '../utils/formatDuration';
import {
  M3PhotosIcon,
  M3CameraIcon,
  M3AirDropIcon,
} from './M3Icons';
import { DeviceOsIcon } from './DeviceOsIcon';
import { InteractiveSurface, INTERACTIVE_FOCUS_RING_CLASS } from './InteractiveSurface';
import { PeerRenamePopover } from './PeerRenamePopover';
import { formatLastSeen } from '../utils/roomDirectory';
import {
  getOfflineFavorites,
  resolvePeerLabel,
  sortPeersWithFavorites,
  type PeerPreference,
} from '../utils/peerPreferences';
import type { PeerIdentityInput } from '../hooks/usePeerPreferences';
import { InlineLoadingShell } from './LoadingShells';
import {
  LazyCameraRapidSnap,
  LazyDevicePairingQR,
  LazyFirstRunPairingStage,
  LazyStagingQueueCard,
  createPrefetchHandlers,
} from '../utils/lazyRegistry';

const StagingQueueCard = LazyStagingQueueCard.Component;
import { UploadEncryptionPanel, UploadEncryptionToggle } from './UploadEncryptionControls';
import { scanDataTransferItems, extractFilesFromList, type TraversedFile } from '../utils/folderUpload';
import { formatRecipientSummary, type StagedItem } from '../utils/stagingQueue';
import { useTranslation } from '../i18n';

interface AirDropRadarProps {
  isConnected?: boolean;
  devices: ConnectedDevice[];
  roomDirectory?: RoomDirectoryEntry[];
  myDeviceId: string;
  serverInfo: ServerInfo | null;
  lastUploadSummary?: {
    label: string;
    totalBytes: number;
    durationMs: number;
    avgSpeedMBs: number;
    fileCount: number;
  } | null;
  selectedTargetIds?: string[];
  onToggleTargetDevice?: (deviceId: string) => void;
  onClearTargetDevices?: () => void;
  onMessagePeer?: (deviceId: string) => void;
  onUpdateRoomDirectoryEntry?: (
    deviceId: string,
    updates: { roomAlias?: string | null; isPinned?: boolean }
  ) => Promise<boolean>;
  onRemoveRoomDirectoryEntry?: (deviceId: string) => Promise<boolean>;
  peerPreferences?: Record<string, PeerPreference>;
  onToggleFavoritePeer?: (peer: PeerIdentityInput) => Promise<boolean> | void;
  onSetPeerNickname?: (peer: PeerIdentityInput, nickname: string | null) => Promise<string | null> | void;
  onOpenQR: () => void;
  onOpenDiagnostics?: () => void;
  onRingDevice: (target: 'android' | 'mac') => void;
  onDropFiles: (files: TraversedFile[] | FileList | File[], isFromInput?: boolean, explicitTargetIds?: string[]) => void;
  showToast: (message: string) => void;
  onOpenCameraSnap?: () => void;
  compactStage?: boolean;
  uploadsDisabled?: boolean;
  encryptEnabled?: boolean;
  encryptPassphrase?: string;
  onToggleEncrypt?: () => void;
  onChangeEncryptPassphrase?: (value: string) => void;
  stagedItems?: StagedItem[];
  onRemoveStagedItem?: (id: string) => void;
  onRemoveStagedItems?: (ids: Set<string>) => void;
  onClearStagedItems?: () => void;
  onSendStaged?: () => void;
  isSendingStaged?: boolean;
}

export const AirDropRadar: React.FC<AirDropRadarProps> = ({
  isConnected: _isConnected = true,
  devices,
  roomDirectory: _roomDirectory = [],
  myDeviceId,
  serverInfo,
  lastUploadSummary = null,
  selectedTargetIds = [],
  onToggleTargetDevice,
  onClearTargetDevices,
  onMessagePeer,
  onUpdateRoomDirectoryEntry: _onUpdateRoomDirectoryEntry,
  onRemoveRoomDirectoryEntry: _onRemoveRoomDirectoryEntry,
  peerPreferences = {},
  onToggleFavoritePeer,
  onSetPeerNickname,
  onOpenQR,
  onOpenDiagnostics: _onOpenDiagnostics,
  onRingDevice: _onRingDevice,
  onDropFiles,
  showToast,
  onOpenCameraSnap,
  compactStage = false,
  uploadsDisabled = false,
  encryptEnabled = false,
  encryptPassphrase = '',
  onToggleEncrypt,
  onChangeEncryptPassphrase,
  stagedItems = [],
  onRemoveStagedItem,
  onRemoveStagedItems,
  onClearStagedItems,
  onSendStaged,
  isSendingStaged = false,
}) => {
  const { t } = useTranslation();
  const [isDraggingStage, setIsDraggingStage] = useState(false);
  const [hoveredTargetPeerId, setHoveredTargetPeerId] = useState<string | null>(null);
  const [renamingDeviceId, setRenamingDeviceId] = useState<string | null>(null);
  const webCryptoReady = isWebCryptoAvailable();
  const httpsSwitchUrl = buildHttpsSwitchUrl(serverInfo?.httpsPort);
  const encryptionActive = encryptEnabled && webCryptoReady;

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const mediaInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);

  const otherDevices = devices.filter((d) => d.id !== myDeviceId);
  const sortedOnlinePeers = sortPeersWithFavorites(otherDevices, peerPreferences);
  const onlineDeviceIds = new Set(otherDevices.map((d) => d.id));
  const offlineFavorites = getOfflineFavorites(onlineDeviceIds, peerPreferences, myDeviceId);
  const resolvedOtherDevices = sortedOnlinePeers.map((d) => ({
    ...d,
    name: resolvePeerLabel(d, peerPreferences[d.id]).displayName,
  }));
  const recipientSummary = formatRecipientSummary(selectedTargetIds, resolvedOtherDevices);
  const hasStagedItems = stagedItems.length > 0;

  const handlePeerDrop = async (e: React.DragEvent, targetDeviceId: string) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingStage(false);
    setHoveredTargetPeerId(null);
    try {
      const scanned = await scanDataTransferItems(e.dataTransfer.items);
      if (scanned.length > 0) {
        onDropFiles(scanned, false, [targetDeviceId]);
        return;
      }
      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        onDropFiles(extractFilesFromList(e.dataTransfer.files), false, [targetDeviceId]);
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not read the dropped files. Select them again using Files or Folder.');
    }
  };

  const handleStageDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingStage(false);
    try {
      const scanned = await scanDataTransferItems(e.dataTransfer.items);
      if (scanned.length > 0) {
        onDropFiles(scanned, false);
        return;
      }
      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        onDropFiles(extractFilesFromList(e.dataTransfer.files), false);
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not read the dropped files. Select them again using Files or Folder.');
    }
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      onDropFiles(extractFilesFromList(e.target.files), true);
      e.target.value = '';
    }
  };

  const handleFolderInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      onDropFiles(extractFilesFromList(e.target.files), true);
      e.target.value = '';
    }
  };

  const handlePickFolder = () => {
    // File inputs retain names that native directory handles can filter on macOS.
    if (folderInputRef.current) {
      folderInputRef.current.value = '';
      (folderInputRef.current as any).webkitdirectory = true;
      (folderInputRef.current as any).directory = true;
      folderInputRef.current.setAttribute('webkitdirectory', '');
      folderInputRef.current.setAttribute('directory', '');
      folderInputRef.current.click();
    }
  };

  return (
    <div className="w-full">
      {/* Hidden File Inputs */}
      <input ref={fileInputRef} type="file" multiple className="hidden" onChange={handleFileInputChange} />
      <input
        ref={(el) => {
          folderInputRef.current = el;
          if (el) {
            (el as any).webkitdirectory = true;
            (el as any).directory = true;
            el.setAttribute('webkitdirectory', '');
            el.setAttribute('directory', '');
          }
        }}
        type="file"
        multiple
        className="hidden"
        onChange={handleFolderInputChange}
      />
      <input ref={mediaInputRef} type="file" multiple accept="image/*,video/*" className="hidden" onChange={handleFileInputChange} />
      <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={handleFileInputChange} />

      {/* Center Stage Drop Zone */}
      <div
        onDragEnter={() => { void LazyStagingQueueCard.preload(); }}
        onDragOver={(e) => { e.preventDefault(); setIsDraggingStage(true); }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setIsDraggingStage(false);
          }
        }}
        onDrop={handleStageDrop}
        className={`relative rounded-2xl transition-colors duration-150 ${
          isDraggingStage ? 'ring-2 ring-blue-500/40 bg-blue-50 dark:bg-blue-500/[0.06]' : ''
        }`}
        style={{
          border: `1.5px dashed ${isDraggingStage ? 'var(--accent)' : 'var(--border)'}`,
          background: !isDraggingStage && hasStagedItems ? 'var(--surface)' : undefined,
        }}
      >
        {hasStagedItems ? (
          <Suspense fallback={<InlineLoadingShell title={t('stagingQueue.title')} />}>
            <StagingQueueCard
              items={stagedItems}
              recipientSummary={recipientSummary}
              hostName={serverInfo?.hostname}
              availableUploadBytes={serverInfo?.availableUploadBytes}
              isDraggingStage={isDraggingStage}
              uploadsDisabled={uploadsDisabled}
              isSending={isSendingStaged}
              encryptEnabled={encryptEnabled}
              encryptPassphrase={encryptPassphrase}
              httpsSwitchUrl={httpsSwitchUrl}
              onToggleEncrypt={onToggleEncrypt}
              onChangeEncryptPassphrase={onChangeEncryptPassphrase}
              onPickFiles={() => fileInputRef.current?.click()}
              onPickFolder={handlePickFolder}
              onPickPhotos={() => mediaInputRef.current?.click()}
              onRemoveItem={(id) => onRemoveStagedItem?.(id)}
              onRemoveItems={(ids) => onRemoveStagedItems?.(ids)}
              onClearAll={() => onClearStagedItems?.()}
              onSend={() => onSendStaged?.()}
            />
          </Suspense>
        ) : (
        <div className={`flex flex-col items-center justify-center px-4 sm:px-6 ${compactStage ? 'py-7 sm:py-10' : 'py-10 sm:py-16'}`}>
          <div
            className="w-14 h-14 sm:w-16 sm:h-16 rounded-2xl flex items-center justify-center mb-4 sm:mb-5"
            style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
          >
            <M3AirDropIcon className="w-6 h-6 sm:w-7 sm:h-7" filled style={{ color: 'var(--accent)' }} />
          </div>

          <h1 className="font-display text-lg sm:text-xl font-bold tracking-tight text-center" style={{ color: 'var(--text-primary)' }}>
            {uploadsDisabled ? t('fileTransfer.uploadDisabled') : isDraggingStage ? t('fileTransfer.dragOverlayTitle') : t('fileTransfer.dropTitle')}
          </h1>
          <p className="text-xs sm:text-sm mt-1.5 text-center max-w-md" style={{ color: 'var(--text-tertiary)' }}>
            {uploadsDisabled
              ? t('fileTransfer.uploadDisabled')
              : t('fileTransfer.dropSubtitle')}
          </p>

          {!uploadsDisabled && (
            <div className="flex flex-col items-center w-full">
              <div className="grid grid-cols-2 sm:flex sm:flex-wrap sm:justify-center gap-2 mt-5 sm:mt-6 w-full max-w-xs sm:max-w-none sm:w-auto">
                <button type="button" onClick={() => fileInputRef.current?.click()} className="ab-btn ab-btn-primary text-xs h-9 px-4">
                  <Upload className="w-3.5 h-3.5 shrink-0" />
                  <span>{t('fileTransfer.chooseFiles')}</span>
                </button>
                <button type="button" onClick={handlePickFolder} className="ab-btn ab-btn-ghost text-xs h-9 px-4" title={t('fileTransfer.chooseFolder')}>
                  <FolderUp className="w-3.5 h-3.5 shrink-0" style={{ color: '#D97706' }} />
                  <span>{t('fileTransfer.chooseFolder')}</span>
                </button>
                <button type="button" onClick={() => mediaInputRef.current?.click()} className="ab-btn ab-btn-ghost text-xs h-9 px-4">
                  <M3PhotosIcon className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--success)' }} />
                  <span>{t('nav.files')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (onOpenCameraSnap) {
                      onOpenCameraSnap();
                    } else {
                      cameraInputRef.current?.click();
                    }
                  }}
                  {...(onOpenCameraSnap ? createPrefetchHandlers(LazyCameraRapidSnap.preload) : {})}
                  className="ab-btn ab-btn-ghost text-xs h-9 px-4"
                >
                  <M3CameraIcon className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                  <span>{t('header.cameraSnap')}</span>
                </button>
              </div>

              {onToggleEncrypt && (
                <div className="mt-3 flex flex-col items-center gap-2 w-full max-w-md">
                  <UploadEncryptionToggle
                    encryptEnabled={encryptEnabled}
                    encryptionActive={encryptionActive}
                    onToggle={onToggleEncrypt}
                    size="sm"
                  />

                  <UploadEncryptionPanel
                    encryptEnabled={encryptEnabled}
                    webCryptoReady={webCryptoReady}
                    encryptPassphrase={encryptPassphrase}
                    onChangeEncryptPassphrase={onChangeEncryptPassphrase}
                    httpsSwitchUrl={httpsSwitchUrl}
                    variant="radar"
                  />
                </div>
              )}
            </div>
          )}

          {lastUploadSummary && (
            <div
              className="mt-4 inline-flex items-center gap-2 px-3 py-1 rounded-full text-[11px] font-mono tabular-nums"
              style={{
                background: 'var(--surface-alt)',
                border: '1px solid var(--border)',
                color: 'var(--text-secondary)',
              }}
            >
              <Clock className="w-3 h-3 shrink-0" style={{ color: 'var(--success)' }} />
              <span className="truncate max-w-[200px] sm:max-w-[300px]">
                Uploaded {lastUploadSummary.label} ({formatByteCount(lastUploadSummary.totalBytes)})
              </span>
              <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
                in {formatDurationMs(lastUploadSummary.durationMs)}
              </span>
              {lastUploadSummary.avgSpeedMBs > 0 && (
                <span style={{ color: 'var(--success)' }}>
                  {lastUploadSummary.avgSpeedMBs} MB/s
                </span>
              )}
            </div>
          )}
        </div>
        )}
      </div>

      {/* Connected Peers Strip (or compact Pair prompt when zero remote peers are online) */}
      {sortedOnlinePeers.length === 0 ? (
        <div
          role="region"
          aria-label={t('radar.title')}
          className="mt-4 px-4 py-2.5 rounded-xl flex flex-wrap items-center justify-between gap-2 text-xs"
          style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
        >
          <span style={{ color: 'var(--text-secondary)' }}>
            {t('header.noPeers')}
          </span>
          <button
            type="button"
            onClick={onOpenQR}
            {...createPrefetchHandlers(() =>
              otherDevices.length === 0
                ? LazyFirstRunPairingStage.preload()
                : LazyDevicePairingQR.preload()
            )}
            className="ab-btn ab-btn-ghost h-8 px-3 text-xs shrink-0"
          >
            <QrCode className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{t('header.pair')}</span>
          </button>
        </div>
      ) : (
        <section
          aria-label={t('peerPrefs.connectedPeersCount', { count: sortedOnlinePeers.length })}
          className="mt-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5 px-1">
            <div className="flex items-center gap-2">
              <h2
                className="text-[11px] font-semibold uppercase tracking-wider"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('peerPrefs.connectedPeersCount', { count: sortedOnlinePeers.length })}
              </h2>
              {selectedTargetIds.length > 0 && (
                <span
                  className="text-[11px] font-mono px-2 py-0.5 rounded-full"
                  style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                >
                  {t('fileTransfer.selectedCount', { count: selectedTargetIds.length })}
                </span>
              )}
              {selectedTargetIds.length > 0 && onClearTargetDevices && (
                <button
                  type="button"
                  onClick={onClearTargetDevices}
                  className={`text-xs font-medium underline-offset-2 hover:underline rounded px-1 ${INTERACTIVE_FOCUS_RING_CLASS}`}
                  style={{ color: 'var(--accent)' }}
                >
                  {t('roomDirectory.clearTarget')}
                </button>
              )}
            </div>
            <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
              {t('peerPrefs.privateHint')}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 items-start">
            {sortedOnlinePeers.map((dev) => {
              const pref = peerPreferences[dev.id];
              const isFavorite = Boolean(pref?.isFavorite);
              const resolved = resolvePeerLabel(dev, pref);
              const isTargeted = selectedTargetIds.includes(dev.id);
              const isDropHover = hoveredTargetPeerId === dev.id;
              const isRenaming = renamingDeviceId === dev.id;

              const secondaryText = isDropHover
                ? 'Drop files to send directly'
                : resolved.isOverridden
                  ? `${resolved.rawName} · ${dev.os}`
                  : dev.os;

              const chipBorderColor =
                isDropHover || isTargeted
                  ? 'var(--accent)'
                  : isFavorite
                    ? 'rgba(245, 158, 11, 0.45)'
                    : 'var(--border)';

              const chipBackground =
                isDropHover || isTargeted ? 'var(--accent-soft)' : 'var(--surface-alt)';

              return (
                <div key={dev.id} className="relative">
                  <div
                    onDragOver={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      void LazyStagingQueueCard.preload();
                      setHoveredTargetPeerId(dev.id);
                    }}
                    onDragLeave={(e) => {
                      e.stopPropagation();
                      setHoveredTargetPeerId((c) => (c === dev.id ? null : c));
                    }}
                    onDrop={(e) => void handlePeerDrop(e, dev.id)}
                    className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl transition-colors"
                    style={{
                      background: chipBackground,
                      border: `1px solid ${chipBorderColor}`,
                      boxShadow: isFavorite ? '0 0 14px rgba(245, 158, 11, 0.06)' : undefined,
                    }}
                  >
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      {onToggleFavoritePeer && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void onToggleFavoritePeer({
                              deviceId: dev.id,
                              name: dev.name,
                              os: dev.os,
                              lastSeenAt: Date.now(),
                            });
                          }}
                          aria-pressed={isFavorite}
                          aria-label={
                            isFavorite
                              ? t('peerPrefs.unfavoritePeerAria', { name: resolved.displayName })
                              : t('peerPrefs.favoritePeerAria', { name: resolved.displayName })
                          }
                          title={
                            isFavorite
                              ? t('peerPrefs.unfavoritePeerAria', { name: resolved.displayName })
                              : t('peerPrefs.favoritePeerAria', { name: resolved.displayName })
                          }
                          className={`apple-press w-7 h-7 min-w-[28px] min-h-[28px] rounded-lg inline-flex items-center justify-center shrink-0 transition-colors ${INTERACTIVE_FOCUS_RING_CLASS}`}
                          style={{
                            color: isFavorite ? 'var(--status-warning-text)' : 'var(--text-secondary)',
                          }}
                        >
                          <Star
                            className="w-3.5 h-3.5"
                            fill={isFavorite ? 'currentColor' : 'none'}
                            aria-hidden="true"
                          />
                        </button>
                      )}

                      {onToggleTargetDevice ? (
                        <InteractiveSurface
                          onClick={() => {
                            if ('vibrate' in navigator) navigator.vibrate?.(8);
                            onToggleTargetDevice(dev.id);
                          }}
                          aria-pressed={isTargeted}
                          title={`Click to target ${resolved.displayName}`}
                          className="flex items-center gap-2.5 min-w-0 flex-1 rounded-lg text-start py-0.5"
                        >
                          <div
                            className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0"
                            style={{
                              background: 'var(--surface)',
                              border: '1px solid var(--border)',
                              color: 'var(--text-primary)',
                            }}
                          >
                            <DeviceOsIcon os={dev.os} className="w-4 h-4" active />
                          </div>
                          <div className="min-w-0 flex-1">
                            <p
                              className="text-xs font-semibold truncate"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              {resolved.displayName}
                            </p>
                            <p
                              className="text-[11px] truncate"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              {secondaryText}
                            </p>
                          </div>
                        </InteractiveSurface>
                      ) : (
                        <div className="flex items-center gap-2.5 min-w-0 flex-1">
                          <div
                            className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0"
                            style={{
                              background: 'var(--surface)',
                              border: '1px solid var(--border)',
                              color: 'var(--text-primary)',
                            }}
                          >
                            <DeviceOsIcon os={dev.os} className="w-4 h-4" active />
                          </div>
                          <div className="min-w-0 flex-1">
                            <p
                              className="text-xs font-semibold truncate"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              {resolved.displayName}
                            </p>
                            <p
                              className="text-[11px] truncate"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              {secondaryText}
                            </p>
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      {dev.battery && (
                        <span
                          className="px-1.5 py-0.5 rounded-md text-[10px] font-medium tabular-nums"
                          style={{
                            background: 'var(--surface)',
                            border: '1px solid rgba(16, 185, 129, 0.35)',
                            color: 'var(--status-success-text)',
                          }}
                        >
                          {dev.battery.level}%
                        </span>
                      )}

                      {onMessagePeer && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onMessagePeer(dev.id);
                          }}
                          aria-label={t('radar.messagePeer', { name: resolved.displayName })}
                          title={t('radar.messagePeer', { name: resolved.displayName })}
                          className={`apple-press w-7 h-7 min-w-[28px] min-h-[28px] rounded-lg inline-flex items-center justify-center transition-colors ${INTERACTIVE_FOCUS_RING_CLASS}`}
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          <MessageSquare className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      )}

                      {onSetPeerNickname && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setRenamingDeviceId((curr) => (curr === dev.id ? null : dev.id));
                          }}
                          aria-expanded={isRenaming}
                          aria-label={t('peerPrefs.renamePeerAria', { name: resolved.displayName })}
                          title={t('peerPrefs.renamePeerAria', { name: resolved.displayName })}
                          className={`apple-press w-7 h-7 min-w-[28px] min-h-[28px] rounded-lg inline-flex items-center justify-center transition-colors ${INTERACTIVE_FOCUS_RING_CLASS}`}
                          style={{
                            background: isRenaming ? 'var(--accent-soft)' : 'transparent',
                            color: isRenaming ? 'var(--accent)' : 'var(--text-secondary)',
                          }}
                        >
                          <Pencil className="w-3 h-3" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>

                  {isRenaming && onSetPeerNickname && (
                    <PeerRenamePopover
                      rawName={resolved.rawName}
                      currentNickname={pref?.nickname ?? null}
                      onSave={async (nextNickname) => {
                        await onSetPeerNickname(
                          {
                            deviceId: dev.id,
                            name: dev.name,
                            os: dev.os,
                            lastSeenAt: Date.now(),
                          },
                          nextNickname
                        );
                        setRenamingDeviceId(null);
                      }}
                      onCancel={() => setRenamingDeviceId(null)}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Offline Favorites Row (visible even when zero remote peers are online) */}
      {offlineFavorites.length > 0 && (
        <section
          aria-label={t('peerPrefs.offlineFavoritesCount', { count: offlineFavorites.length })}
          className="mt-5"
        >
          <div className="flex items-center justify-between mb-2.5 px-1">
            <h2
              className="text-[11px] font-semibold uppercase tracking-wider"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('peerPrefs.offlineFavoritesCount', { count: offlineFavorites.length })}
            </h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 items-start">
            {offlineFavorites.map((pref) => {
              const resolved = resolvePeerLabel(
                { deviceId: pref.deviceId, lastKnownName: pref.lastKnownName },
                pref
              );
              const isRenaming = renamingDeviceId === pref.deviceId;
              const lastSeenText = formatLastSeen(pref.lastSeenAt);

              return (
                <div key={pref.deviceId} className="relative">
                  <div
                    className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl transition-opacity opacity-80 hover:opacity-100"
                    style={{
                      background: 'var(--surface)',
                      border: '1px solid var(--border)',
                    }}
                  >
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      {onToggleFavoritePeer && (
                        <button
                          type="button"
                          onClick={() =>
                            void onToggleFavoritePeer({
                              deviceId: pref.deviceId,
                              name: pref.lastKnownName,
                              os: pref.lastKnownOs,
                              lastSeenAt: pref.lastSeenAt,
                            })
                          }
                          aria-pressed={true}
                          aria-label={t('peerPrefs.unfavoritePeerAria', { name: resolved.displayName })}
                          title={t('peerPrefs.unfavoritePeerAria', { name: resolved.displayName })}
                          className={`apple-press w-7 h-7 min-w-[28px] min-h-[28px] rounded-lg inline-flex items-center justify-center shrink-0 transition-colors ${INTERACTIVE_FOCUS_RING_CLASS}`}
                          style={{ color: 'var(--status-warning-text)' }}
                        >
                          <Star className="w-3.5 h-3.5" fill="currentColor" aria-hidden="true" />
                        </button>
                      )}

                      <div className="min-w-0 flex-1">
                        <p
                          className="text-xs font-medium truncate"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {resolved.displayName}
                        </p>
                        <p
                          className="text-[11px] truncate"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {t('peerPrefs.offlineLastSeen', { time: lastSeenText })}
                        </p>
                      </div>
                    </div>

                    {onSetPeerNickname && (
                      <button
                        type="button"
                        onClick={() =>
                          setRenamingDeviceId((curr) =>
                            curr === pref.deviceId ? null : pref.deviceId
                          )
                        }
                        aria-expanded={isRenaming}
                        aria-label={t('peerPrefs.renamePeerAria', { name: resolved.displayName })}
                        title={t('peerPrefs.renamePeerAria', { name: resolved.displayName })}
                        className={`apple-press w-7 h-7 min-w-[28px] min-h-[28px] rounded-lg inline-flex items-center justify-center shrink-0 transition-colors ${INTERACTIVE_FOCUS_RING_CLASS}`}
                        style={{
                          background: isRenaming ? 'var(--accent-soft)' : 'transparent',
                          color: isRenaming ? 'var(--accent)' : 'var(--text-secondary)',
                        }}
                      >
                        <Pencil className="w-3 h-3" aria-hidden="true" />
                      </button>
                    )}
                  </div>

                  {isRenaming && onSetPeerNickname && (
                    <PeerRenamePopover
                      rawName={resolved.rawName}
                      currentNickname={pref.nickname}
                      onSave={async (nextNickname) => {
                        await onSetPeerNickname(
                          {
                            deviceId: pref.deviceId,
                            name: pref.lastKnownName,
                            os: pref.lastKnownOs,
                            lastSeenAt: pref.lastSeenAt,
                          },
                          nextNickname
                        );
                        setRenamingDeviceId(null);
                      }}
                      onCancel={() => setRenamingDeviceId(null)}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
};
