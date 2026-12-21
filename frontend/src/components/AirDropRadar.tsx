import React, { useState, useRef, Suspense } from 'react';
import { FolderUp, Upload, Clock, Lock, Unlock, QrCode, MessageSquare } from 'lucide-react';
import type { ConnectedDevice, ServerInfo } from '../hooks/useWebSocket';
import { buildHttpsSwitchUrl, isWebCryptoAvailable } from '../utils/e2ee';
import { formatDurationMs, formatByteCount } from '../utils/formatDuration';
import {
  M3PhotosIcon,
  M3CameraIcon,
  M3AirDropIcon,
  M3BatteryPill,
} from './M3Icons';
import { DeviceOsIcon } from './DeviceOsIcon';
import { InteractiveSurface, INTERACTIVE_FOCUS_RING_CLASS } from './InteractiveSurface';
import { InlineLoadingShell } from './LoadingShells';
import {
  LazyCameraRapidSnap,
  LazyDevicePairingQR,
  LazyFirstRunPairingStage,
  LazyStagingQueueCard,
  createPrefetchHandlers,
} from '../utils/lazyRegistry';

const StagingQueueCard = LazyStagingQueueCard.Component;
import { PassphraseInput } from './PassphraseInput';
import { scanDataTransferItems, extractFilesFromList, type TraversedFile } from '../utils/folderUpload';
import { formatRecipientSummary, type StagedItem } from '../utils/stagingQueue';
import { useTranslation } from '../i18n';

interface AirDropRadarProps {
  devices: ConnectedDevice[];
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
  onOpenQR: () => void;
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
  devices,
  myDeviceId,
  serverInfo,
  lastUploadSummary = null,
  selectedTargetIds = [],
  onToggleTargetDevice,
  onClearTargetDevices,
  onMessagePeer,
  onOpenQR,
  onRingDevice,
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
  const webCryptoReady = isWebCryptoAvailable();
  const httpsSwitchUrl = buildHttpsSwitchUrl(serverInfo?.httpsPort);
  const encryptionActive = encryptEnabled && webCryptoReady;

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const mediaInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);

  const otherDevices = devices.filter((d) => d.id !== myDeviceId);
  const recipientSummary = formatRecipientSummary(selectedTargetIds, otherDevices);
  const hasStagedItems = stagedItems.length > 0;

  const handleDeviceClick = (device: ConnectedDevice) => {
    if (device.os === 'Android' || device.os === 'iOS') {
      onRingDevice('android');
    } else {
      onRingDevice('mac');
    }
  };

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
                  <button
                    type="button"
                    onClick={onToggleEncrypt}
                    aria-pressed={encryptEnabled}
                    className="apple-press inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-semibold border transition-colors"
                    style={{
                      background: encryptionActive ? 'rgba(16, 185, 129, 0.12)' : 'var(--surface-alt)',
                      borderColor: encryptionActive ? 'rgba(16, 185, 129, 0.35)' : 'var(--border)',
                      color: encryptionActive ? 'var(--success)' : 'var(--text-secondary)',
                    }}
                    title={t('fileTransfer.encryptUpload')}
                  >
                    {encryptionActive ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
                    <span>{t('fileTransfer.encryptUpload')}</span>
                  </button>

                  {encryptEnabled && (
                    webCryptoReady ? (
                      <div className="w-full max-w-xs sm:max-w-sm space-y-1.5">
                        <PassphraseInput
                          size="sm"
                          value={encryptPassphrase}
                          onChange={(e) => onChangeEncryptPassphrase?.(e.target.value)}
                          placeholder={t('stagingQueue.passphrasePlaceholder')}
                          aria-label={t('stagingQueue.passphrasePlaceholder')}
                        />
                        <p className="text-[11px] text-center" style={{ color: 'var(--text-tertiary)' }}>
                          Encrypted in your browser before upload. Share the passphrase separately with recipients.
                        </p>
                      </div>
                    ) : (
                      <div
                        role="status"
                        className="w-full rounded-xl px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-start"
                        style={{
                          background: 'var(--surface-alt)',
                          border: '1px solid var(--border)',
                        }}
                      >
                        <div className="flex items-start sm:items-center gap-2.5 min-w-0">
                          <div
                            className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
                            style={{
                              background: 'var(--surface)',
                              border: '1px solid var(--border)',
                              color: 'var(--text-secondary)',
                            }}
                          >
                            <Lock className="w-4 h-4" />
                          </div>
                          <div className="min-w-0">
                            <p className="text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
                              {t('fileTransfer.encryptUpload')}
                            </p>
                            <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                              {t('shareDownload.webCryptoRequired')}
                            </p>
                          </div>
                        </div>
                        {httpsSwitchUrl && (
                          <a
                            href={httpsSwitchUrl}
                            className="ab-btn ab-btn-success h-8 px-3 text-xs shrink-0 justify-center"
                          >
                            <Lock className="w-3.5 h-3.5" />
                            <span>{t('shareDownload.switchToHttps')}</span>
                          </a>
                        )}
                      </div>
                    )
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
      {otherDevices.length === 0 ? (
        <div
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
        <div className="mt-5 space-y-2.5">
          <div className="flex items-center justify-between gap-2 px-1">
            <span className="ab-kicker flex items-center gap-1.5">
              {t('radar.title')} ({otherDevices.length})
              {selectedTargetIds.length > 0 && (
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-full" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>
                  {t('fileTransfer.selectedCount', { count: selectedTargetIds.length })}
                </span>
              )}
            </span>
            {selectedTargetIds.length > 0 && (
              <button type="button" onClick={() => onClearTargetDevices?.()} className="text-[11px] font-medium" style={{ color: 'var(--accent)' }}>
                {t('common.clear')}
              </button>
            )}
          </div>

          <div className="flex items-center gap-2 overflow-x-auto py-1 px-0.5 scrollbar-none">
            {otherDevices.map((dev) => {
              const isTargeted = selectedTargetIds.includes(dev.id);
              const isDropHover = hoveredTargetPeerId === dev.id;
              return (
                <div
                  key={dev.id}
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
                  onDrop={(e) => handlePeerDrop(e, dev.id)}
                  className="flex items-center rounded-xl shrink-0 transition-all duration-150"
                  style={{
                    background: isDropHover || isTargeted ? 'var(--accent-soft)' : 'var(--surface-alt)',
                    border: `1px solid ${isDropHover || isTargeted ? 'var(--accent)' : 'var(--border)'}`,
                  }}
                >
                  <InteractiveSurface
                    onClick={() => {
                      if (onToggleTargetDevice) {
                        if ('vibrate' in navigator) navigator.vibrate?.(8);
                        onToggleTargetDevice(dev.id);
                      } else {
                        handleDeviceClick(dev);
                      }
                    }}
                    aria-pressed={onToggleTargetDevice ? isTargeted : undefined}
                    className="apple-press flex items-center gap-2 px-3 py-2 rounded-xl transition-all duration-150"
                    title={`Click to target ${dev.name}`}
                  >
                    <DeviceOsIcon os={dev.os} className="w-4 h-4 shrink-0" active />
                    <span className="min-w-0 block">
                      <span className="block text-xs font-semibold truncate max-w-[100px]" style={{ color: 'var(--text-primary)' }}>
                        {dev.name}
                      </span>
                      <span className="block text-[10px] font-mono" style={{ color: 'var(--text-tertiary)' }}>
                        {isDropHover ? 'Drop here' : dev.os}
                      </span>
                    </span>
                    {dev.battery && <M3BatteryPill level={dev.battery.level} charging={dev.battery.charging} className="ms-0.5" />}
                  </InteractiveSurface>
                  {onMessagePeer && (
                    <button
                      type="button"
                      onClick={() => onMessagePeer(dev.id)}
                      className={`apple-press min-w-[28px] min-h-[28px] me-1.5 rounded-lg inline-flex items-center justify-center shrink-0 transition-colors ab-icon-btn-muted ${INTERACTIVE_FOCUS_RING_CLASS}`}
                      title={t('radar.messagePeer', { name: dev.name })}
                      aria-label={t('radar.messagePeer', { name: dev.name })}
                    >
                      <MessageSquare className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
