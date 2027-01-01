import React, { useState, useRef, Suspense } from 'react';
import { FolderUp, Upload, Clock, QrCode, FileText, ClipboardPaste, Zap } from 'lucide-react';
import type { ConnectedDevice, RoomDirectoryEntry, ServerInfo, ShowToastOptions } from '../hooks/useWebSocket';
import { buildHttpsSwitchUrl, isWebCryptoAvailable } from '../utils/e2ee';
import { formatDurationMs, formatByteCount } from '../utils/formatDuration';
import {
  M3PhotosIcon,
  M3CameraIcon,
  M3AirDropIcon,
} from './M3Icons';
import {
  resolvePeerLabel,
  type PeerPreference,
} from '../utils/peerPreferences';
import type { PeerIdentityInput } from '../hooks/usePeerPreferences';
import { InlineLoadingShell } from './LoadingShells';
import {
  LazyCameraRapidSnap,
  LazyDevicePairingQR,
  LazyFirstRunPairingStage,
  LazyRoomDirectoryCard,
  LazyStageTextModal,
  LazyStagingQueueCard,
  createPrefetchHandlers,
} from '../utils/lazyRegistry';

const StagingQueueCard = LazyStagingQueueCard.Component;
const RoomDirectoryCard = LazyRoomDirectoryCard.Component;
import { UploadEncryptionPanel, UploadEncryptionToggle } from './UploadEncryptionControls';
import { scanDataTransferItems, extractFilesFromList, type TraversedFile } from '../utils/folderUpload';
import { formatRecipientSummary, type StagedItem } from '../utils/stagingQueue';
import { getDeferredEnglishLang, useTranslation } from '../i18n';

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
  onDirectDrop?: (deviceId: string, displayName: string) => void;
  onPeerDropFiles?: (deviceId: string, displayName: string, files: TraversedFile[]) => void;
  offlineDmDeviceIds?: ReadonlySet<string>;
  onUpdateRoomDirectoryEntry?: (
    deviceId: string,
    updates: { roomAlias?: string | null; isPinned?: boolean }
  ) => Promise<boolean>;
  onRemoveRoomDirectoryEntry?: (deviceId: string) => Promise<boolean>;
  pendingRoomDirectoryRemovals?: RoomDirectoryEntry[];
  peerPreferences?: Record<string, PeerPreference>;
  onToggleFavoritePeer?: (peer: PeerIdentityInput) => Promise<boolean> | void;
  onRestorePeerPreference?: (snapshot: PeerPreference) => Promise<void> | void;
  onSetPeerNickname?: (peer: PeerIdentityInput, nickname: string | null) => Promise<string | null> | void;
  onOpenQR: () => void;
  onOpenDiagnostics?: () => void;
  onDropFiles: (files: TraversedFile[] | FileList | File[], isFromInput?: boolean, explicitTargetIds?: string[]) => void;
  showToast: (
    message: string,
    type?: 'info' | 'success' | 'error' | 'warning',
    options?: ShowToastOptions
  ) => void;
  onOpenCameraSnap?: () => void;
  compactStage?: boolean;
  uploadsDisabled?: boolean;
  encryptEnabled?: boolean;
  encryptPassphrase?: string;
  onToggleEncrypt?: () => void;
  onChangeEncryptPassphrase?: (value: string) => void;
  instantSend?: boolean;
  onToggleInstantSend?: () => void;
  stagedItems?: StagedItem[];
  onPickText?: () => void;
  onPickClipboard?: () => void;
  onEditStagedTextItem?: (item: StagedItem) => void;
  onRemoveStagedItem?: (id: string) => void;
  onRemoveStagedItems?: (ids: Set<string>) => void;
  onClearStagedItems?: () => void;
  onSendStaged?: () => void;
  isSendingStaged?: boolean;
  isGlobalDragging?: boolean;
}

export const AirDropRadar: React.FC<AirDropRadarProps> = ({
  isConnected = true,
  devices,
  roomDirectory = [],
  myDeviceId,
  serverInfo,
  lastUploadSummary = null,
  selectedTargetIds = [],
  onToggleTargetDevice,
  onClearTargetDevices,
  onMessagePeer,
  onDirectDrop,
  onPeerDropFiles,
  offlineDmDeviceIds,
  onUpdateRoomDirectoryEntry,
  onRemoveRoomDirectoryEntry,
  pendingRoomDirectoryRemovals = [],
  peerPreferences = {},
  onToggleFavoritePeer,
  onRestorePeerPreference,
  onSetPeerNickname,
  onOpenQR,
  onOpenDiagnostics,
  onDropFiles,
  showToast,
  onOpenCameraSnap,
  compactStage = false,
  uploadsDisabled = false,
  encryptEnabled = false,
  encryptPassphrase = '',
  onToggleEncrypt,
  onChangeEncryptPassphrase,
  instantSend = true,
  onToggleInstantSend,
  stagedItems = [],
  onPickText,
  onPickClipboard,
  onEditStagedTextItem,
  onRemoveStagedItem,
  onRemoveStagedItems,
  onClearStagedItems,
  onSendStaged,
  isSendingStaged = false,
  isGlobalDragging = false,
}) => {
  const { t, locale } = useTranslation();
  const [isDraggingStage, setIsDraggingStage] = useState(false);
  const [hoveredTargetPeerId, setHoveredTargetPeerId] = useState<string | null>(null);
  const [wasGlobalDragging, setWasGlobalDragging] = useState(isGlobalDragging);
  if (wasGlobalDragging !== isGlobalDragging) {
    setWasGlobalDragging(isGlobalDragging);
    if (!isGlobalDragging) {
      setIsDraggingStage(false);
      setHoveredTargetPeerId(null);
    }
  }
  const webCryptoReady = isWebCryptoAvailable();
  const httpsSwitchUrl = buildHttpsSwitchUrl(serverInfo?.httpsPort);
  const encryptionActive = encryptEnabled && webCryptoReady;

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const mediaInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);

  const otherDevices = devices.filter((d) => d.id !== myDeviceId);
  const resolvedOtherDevices = otherDevices.map((d) => ({
    ...d,
    name: resolvePeerLabel(d, peerPreferences[d.id]).displayName,
  }));
  const recipientSummary = formatRecipientSummary(selectedTargetIds, resolvedOtherDevices);
  const hasStagedItems = stagedItems.length > 0;
  const isHost = Boolean(serverInfo?.isHost);

  const effectiveDirectory: RoomDirectoryEntry[] =
    roomDirectory.length > 0 || pendingRoomDirectoryRemovals.length > 0
      ? roomDirectory
      : devices.map((dev) => ({
          deviceId: dev.id,
          roomAlias: dev.roomAlias ?? null,
          isPinned: Boolean(dev.isPinned),
          lastKnownName: dev.name,
          os: dev.os,
          lastSeenAt: dev.connectedAt,
          isOnline: isConnected,
          battery: dev.battery ?? null,
          ip: dev.ip,
        }));
  const hasLocalFavoritePeers = Object.values(peerPreferences).some(
    (pref) => pref.isFavorite && pref.deviceId !== myDeviceId
  );
  const hasDirectoryPeers =
    effectiveDirectory.some((entry) => entry.deviceId !== myDeviceId) ||
    pendingRoomDirectoryRemovals.length > 0 ||
    hasLocalFavoritePeers;

  const handleDrop = async (e: React.DragEvent, targetDeviceId?: string) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingStage(false);
    if (targetDeviceId) setHoveredTargetPeerId(null);
    const targetIds = targetDeviceId ? [targetDeviceId] : undefined;
    const dispatchDropped = (items: TraversedFile[]) => {
      if (targetDeviceId && onPeerDropFiles) {
        const entry = effectiveDirectory.find((d) => d.deviceId === targetDeviceId);
        const peerName = entry
          ? resolvePeerLabel(entry, peerPreferences[targetDeviceId]).displayName
          : targetDeviceId;
        onPeerDropFiles(targetDeviceId, peerName, items);
        return;
      }
      onDropFiles(items, false, targetIds);
    };
    try {
      const scanned = await scanDataTransferItems(e.dataTransfer.items);
      if (scanned.length > 0) {
        dispatchDropped(scanned);
        return;
      }
      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        dispatchDropped(extractFilesFromList(e.dataTransfer.files));
      }
    } catch (error) {
      if (error instanceof Error && error.message.trim().length > 0) {
        showToast(error.message, 'error', { lang: getDeferredEnglishLang(locale) });
      } else {
        showToast(t('radar.dropReadError'), 'error');
      }
    }
  };

  const handlePeerDrop = (e: React.DragEvent, targetDeviceId: string) => handleDrop(e, targetDeviceId);
  const handleStageDrop = (e: React.DragEvent) => handleDrop(e);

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
              onPickText={onPickText}
              onPickClipboard={onPickClipboard}
              onEditTextItem={onEditStagedTextItem}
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
                {onPickText && (
                  <button
                    type="button"
                    onClick={onPickText}
                    {...createPrefetchHandlers(LazyStageTextModal.preload)}
                    className="ab-btn ab-btn-ghost text-xs h-9 px-4"
                    data-testid="radar-pick-text-btn"
                  >
                    <FileText className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
                    <span>{t('fileTransfer.pickText')}</span>
                  </button>
                )}
                {onPickClipboard && (
                  <button
                    type="button"
                    onClick={onPickClipboard}
                    className="ab-btn ab-btn-ghost text-xs h-9 px-4"
                    data-testid="radar-pick-clipboard-btn"
                  >
                    <ClipboardPaste className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>{t('fileTransfer.pickClipboard')}</span>
                  </button>
                )}
              </div>

              {(onToggleEncrypt || onToggleInstantSend) && (
                <div className="mt-3 flex flex-col items-center gap-2 w-full max-w-md">
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    {onToggleInstantSend && (
                      <button
                        type="button"
                        onClick={onToggleInstantSend}
                        aria-pressed={instantSend}
                        title={t('radar.instantSendTitle')}
                        className="apple-press inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full text-[11px] font-medium border transition-colors"
                        style={
                          instantSend && !encryptEnabled
                            ? {
                                background: 'var(--accent-soft)',
                                borderColor: 'var(--accent)',
                                color: 'var(--accent)',
                              }
                            : {
                                background: 'var(--surface-alt)',
                                borderColor: 'var(--border)',
                                color: 'var(--text-secondary)',
                              }
                        }
                      >
                        <Zap className="w-3 h-3 shrink-0" aria-hidden="true" />
                        <span>{instantSend ? t('radar.instantSendOn') : t('radar.stageFirst')}</span>
                      </button>
                    )}
                    {onToggleEncrypt && (
                      <UploadEncryptionToggle
                        encryptEnabled={encryptEnabled}
                        encryptionActive={encryptionActive}
                        onToggle={onToggleEncrypt}
                        size="sm"
                      />
                    )}
                  </div>

                  {onToggleEncrypt && (
                    <UploadEncryptionPanel
                      encryptEnabled={encryptEnabled}
                      webCryptoReady={webCryptoReady}
                      encryptPassphrase={encryptPassphrase}
                      onChangeEncryptPassphrase={onChangeEncryptPassphrase}
                      httpsSwitchUrl={httpsSwitchUrl}
                      variant="radar"
                    />
                  )}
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
                {t('radar.uploadedSummary', {
                  label: lastUploadSummary.label,
                  size: formatByteCount(lastUploadSummary.totalBytes),
                })}
              </span>
              <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
                {t('radar.uploadedInDuration', {
                  duration: formatDurationMs(lastUploadSummary.durationMs),
                })}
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

      {/* Room Directory / Connected Peers Strip */}
      {!hasDirectoryPeers ? (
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
        <Suspense fallback={<InlineLoadingShell title={t('radar.title')} />}>
          <RoomDirectoryCard
            className="mt-4"
            entries={effectiveDirectory}
            isHost={isHost}
            myDeviceId={myDeviceId}
            isConnected={isConnected}
            excludeDeviceId={myDeviceId}
            selectedTargetIds={selectedTargetIds}
            hoveredTargetPeerId={hoveredTargetPeerId}
            isGlobalDragging={isGlobalDragging}
            onToggleTargetDevice={onToggleTargetDevice}
            onClearTargetDevices={onClearTargetDevices}
            onMessagePeer={onMessagePeer}
            onDirectDrop={onDirectDrop}
            offlineDmDeviceIds={offlineDmDeviceIds}
            onPeerDragOver={(e, deviceId) => {
              e.preventDefault();
              e.stopPropagation();
              void LazyStagingQueueCard.preload();
              setHoveredTargetPeerId(deviceId);
            }}
            onPeerDragLeave={(e, deviceId) => {
              e.stopPropagation();
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setHoveredTargetPeerId((c) => (c === deviceId ? null : c));
              }
            }}
            onPeerDrop={handlePeerDrop}
            onUpdateEntry={onUpdateRoomDirectoryEntry}
            onRemoveEntry={onRemoveRoomDirectoryEntry}
            pendingRemovals={pendingRoomDirectoryRemovals}
            peerPreferences={peerPreferences}
            onToggleFavoritePeer={onToggleFavoritePeer}
            onRestorePeerPreference={onRestorePeerPreference}
            onSetPeerNickname={onSetPeerNickname}
            showToast={showToast}
            onOpenDiagnostics={onOpenDiagnostics}
          />
        </Suspense>
      )}
    </div>
  );
};
