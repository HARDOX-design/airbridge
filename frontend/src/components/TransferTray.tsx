import React, { useEffect, useRef, useState } from 'react';
import { m, AnimatePresence } from 'framer-motion';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  ExternalLink,
  FolderUp,
  Loader2,
  Lock,
  Pause,
  Play,
  RotateCcw,
  Share2,
  Slash,
  Upload,
  X,
} from 'lucide-react';
import {
  getDisclosurePanelProps,
  getDisclosureTriggerProps,
  useDisclosure,
} from '../hooks/useDisclosure';
import { useTransferManager } from '../hooks/useTransferManager';
import { isAbortError } from '../utils/abortError';
import type {
  TransferEncryptedSource,
  TransferFileEntry,
  TransferJob,
} from '../utils/transferManager';
import { isMobileDevice } from '../utils/downloadCapabilities';
import { formatByteCount, formatDurationMs, formatSecondsCompact } from '../utils/formatDuration';
import { useTranslation, type TranslationKey } from '../i18n';
import { createAutoClearTimerController, type AutoClearTimerController } from '../utils/autoClearTransfers';
import { LiveStatusRegion } from './LiveStatusRegion';

type PauseSnapshot = Record<
  string,
  { status: TransferJob['status']; pausedReason?: TransferJob['pausedReason'] }
>;

function buildPauseSnapshot(jobs: TransferJob[]): PauseSnapshot {
  const snapshot: PauseSnapshot = {};
  for (const job of jobs) {
    snapshot[job.id] = { status: job.status, pausedReason: job.pausedReason };
  }
  return snapshot;
}

function getPauseTransitionAnnouncement(prev: PauseSnapshot, jobs: TransferJob[]): string | null {
  const announcements: string[] = [];
  for (const job of jobs) {
    if (job.status !== 'paused') continue;
    const previous = prev[job.id];
    const enteredPaused = !previous || previous.status !== 'paused';
    const enteredReasonPause =
      previous?.status === 'paused' &&
      previous.pausedReason !== job.pausedReason &&
      (job.pausedReason === 'offline' || job.pausedReason === 'background');
    if (enteredPaused || enteredReasonPause) {
      const reasonSuffix =
        job.pausedReason === 'offline'
          ? ' (offline)'
          : job.pausedReason === 'background'
            ? ' (screen locked)'
            : '';
      announcements.push(`${job.label} paused${reasonSuffix}`);
    }
  }
  return announcements.length > 0 ? announcements.join('. ') : null;
}

function getPausedSavedBytes(
  job: Pick<TransferJob, 'kind' | 'hasCheckpoint' | 'loadedBytes' | 'totalBytes' | 'percent'>
): number {
  if (job.kind === 'download') {
    return job.hasCheckpoint && job.loadedBytes && job.loadedBytes > 0 ? job.loadedBytes : 0;
  }
  if (job.loadedBytes && job.loadedBytes > 0) {
    return job.loadedBytes;
  }
  if (job.totalBytes && job.percent > 0) {
    return Math.round((job.totalBytes * job.percent) / 100);
  }
  return 0;
}

function getStatusBadge(
  job: TransferJob,
  t: (key: TranslationKey, params?: Record<string, string | number>) => string
): {
  label: string;
  color: string;
  bg: string;
} {
  switch (job.status) {
    case 'queued':
      return {
        label: t('transferTray.queued'),
        color: 'var(--text-secondary)',
        bg: 'var(--surface-alt)',
      };
    case 'active':
      if (job.waitingApproval) {
        return {
          label: t('transferTray.pendingApproval'),
          color: 'var(--status-warning-text)',
          bg: 'rgba(245, 158, 11, 0.14)',
        };
      }
      return {
        label: `${Math.round(job.percent)}%`,
        color: 'var(--accent)',
        bg: 'var(--accent-soft)',
      };
    case 'paused':
      return {
        label: t('transferTray.pausedPercent', { percent: Math.round(job.percent) }),
        color: 'var(--status-warning-text)',
        bg: 'rgba(245, 158, 11, 0.14)',
      };
    case 'completed':
      return {
        label: t('transferTray.completed'),
        color: 'var(--status-success-text)',
        bg: 'rgba(16, 185, 129, 0.12)',
      };
    case 'started_native':
      return {
        label: t('shareDownload.downloadStarted'),
        color: 'var(--status-info-text)',
        bg: 'rgba(56, 189, 248, 0.12)',
      };
    case 'partial':
      return {
        label: `${job.failedCount || 1} ${t('transferTray.failed')}`,
        color: 'var(--status-warning-text)',
        bg: 'rgba(245, 158, 11, 0.14)',
      };
    case 'failed':
      return {
        label: t('transferTray.failed'),
        color: 'var(--status-danger-text)',
        bg: 'rgba(244, 63, 94, 0.12)',
      };
    case 'cancelled':
      return {
        label: t('transferTray.cancelled'),
        color: 'var(--text-secondary)',
        bg: 'var(--surface-alt)',
      };
  }
}

interface TransferTrayProps {
  onUnlockEncryptedDownload?: (target: TransferEncryptedSource) => void;
  showToast?: (msg: string) => void;
  autoClearCompletedTransfers?: boolean;
}

export const TransferTray: React.FC<TransferTrayProps> = ({
  onUnlockEncryptedDownload,
  showToast,
  autoClearCompletedTransfers = false,
}) => {
  const { t } = useTranslation();
  const {
    jobs,
    activeCount,
    queuedCount,
    pausedCount,
    failedCount,
    pauseTransfer,
    resumeTransfer,
    cancelTransfer,
    retryTransfer,
    retryTransferFile,
    skipTransferFile,
    redownloadTransfer,
    dismissTransfer,
    clearCompleted,
  } = useTransferManager();

  const [isCollapsed, setIsCollapsed] = useState(false);
  const {
    getTriggerProps: getTrayTriggerProps,
    getPanelProps: getTrayPanelProps,
  } = useDisclosure({
    isOpen: !isCollapsed,
    onOpenChange: (nextOpen) => setIsCollapsed(!nextOpen),
    panelId: 'transfer-tray-list',
  });
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});
  const [prevPauseSnapshot, setPrevPauseSnapshot] = useState<PauseSnapshot>(() => buildPauseSnapshot(jobs));
  const [pauseAnnouncement, setPauseAnnouncement] = useState('');
  const autoClearRef = useRef<AutoClearTimerController | null>(null);
  const dismissTransferRef = useRef(dismissTransfer);
  useEffect(() => {
    dismissTransferRef.current = dismissTransfer;
  }, [dismissTransfer]);

  const pauseSnapshotChanged =
    Object.keys(prevPauseSnapshot).length !== jobs.length ||
    jobs.some((job) => {
      const prev = prevPauseSnapshot[job.id];
      return !prev || prev.status !== job.status || prev.pausedReason !== job.pausedReason;
    });

  if (pauseSnapshotChanged) {
    const nextAnnouncement = getPauseTransitionAnnouncement(prevPauseSnapshot, jobs);
    setPrevPauseSnapshot(buildPauseSnapshot(jobs));
    if (nextAnnouncement) {
      setPauseAnnouncement(nextAnnouncement);
    } else if (pauseAnnouncement && jobs.every((job) => job.status !== 'paused')) {
      setPauseAnnouncement('');
    }
  }

  useEffect(() => {
    const controller = createAutoClearTimerController((jobId) => {
      dismissTransferRef.current(jobId);
    });
    autoClearRef.current = controller;
    return () => {
      controller.clearAll();
      autoClearRef.current = null;
    };
  }, []);

  useEffect(() => {
    autoClearRef.current?.sync(jobs, autoClearCompletedTransfers);
  }, [jobs, autoClearCompletedTransfers]);

  if (jobs.length === 0) return null;

  const canMobileShare =
    isMobileDevice() &&
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function';

  const handleShareJobBlob = async (job: TransferJob) => {
    if (!job.blobUrl || typeof navigator === 'undefined' || typeof navigator.share !== 'function') return;
    try {
      const resp = await fetch(job.blobUrl);
      const blob = await resp.blob();
      const shareFile = new File([blob], job.label, {
        type: job.mimeType || blob.type || 'application/octet-stream',
      });
      if (typeof navigator.canShare === 'function' && !navigator.canShare({ files: [shareFile] })) {
        showToast?.(t('transferTray.shareSaveHint'));
        return;
      }
      await navigator.share({
        files: [shareFile],
        title: job.label,
      });
    } catch (err: any) {
      if (!isAbortError(err)) {
        showToast?.(t('transferTray.shareSheetError'));
      }
    }
  };

  const inFlightCount = activeCount + queuedCount;
  const hasClearable = jobs.some(
    (j) => j.status === 'completed' || j.status === 'started_native' || j.status === 'cancelled'
  );

  const headline =
    inFlightCount > 0 && pausedCount > 0
      ? t('transferTray.headlineActiveAndPaused', {
          total: inFlightCount + pausedCount,
          paused: pausedCount,
        })
      : inFlightCount > 0
        ? `${t('transferTray.title')} (${inFlightCount})`
        : pausedCount > 0
          ? pausedCount === 1
            ? t('transferTray.headlinePausedOne')
            : t('transferTray.headlinePausedMany', { count: pausedCount })
          : failedCount > 0
            ? `${t('transferTray.failed')} (${failedCount})`
            : `${t('transferTray.title')} (${jobs.length})`;

  return (
    <aside
      aria-label={t('transferTray.title')}
      data-testid="transfer-tray"
      className="fixed bottom-[calc(4.75rem+env(safe-area-inset-bottom))] inset-x-3 md:inset-x-auto md:bottom-4 md:end-4 md:w-[25.5rem] max-w-md md:max-w-[calc(100vw-2rem)] mx-auto md:mx-0 z-40 pointer-events-auto"
    >
      <LiveStatusRegion
        politeness="polite"
        visuallyHidden
        data-testid="transfer-tray-pause-status"
      >
        {pauseAnnouncement}
      </LiveStatusRegion>
      <div
        className="rounded-2xl shadow-2xl overflow-hidden backdrop-blur-xl transition-colors"
        style={{
          background: 'var(--surface)',
          border: '1px solid var(--border-hover)',
        }}
      >
        {/* Tray Header */}
        <div
          className="px-3.5 py-2.5 flex items-center justify-between gap-2"
          style={{
            background: 'var(--surface-alt)',
            borderBottom: isCollapsed ? 'none' : '1px solid var(--border)',
          }}
        >
          <button
            {...getTrayTriggerProps()}
            className="flex items-center justify-between gap-2 min-w-0 flex-1 text-start rounded-lg"
          >
            <span className="flex items-center gap-2 min-w-0 flex-1">
              {inFlightCount > 0 ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
              ) : pausedCount > 0 ? (
                <Pause className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--status-warning-text)' }} aria-hidden="true" />
              ) : failedCount > 0 ? (
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--status-danger-text)' }} aria-hidden="true" />
              ) : (
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--status-success-text)' }} aria-hidden="true" />
              )}
              <span className="font-display text-xs font-bold truncate" style={{ color: 'var(--text-primary)' }}>
                {headline}
              </span>
              {inFlightCount > 0 && failedCount > 0 && (
                <span
                  className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full shrink-0"
                  style={{
                    background: 'rgba(244, 63, 94, 0.12)',
                    color: 'var(--status-danger-text)',
                  }}
                >
                  {failedCount} {t('transferTray.failed')}
                </span>
              )}
            </span>
            <span
              className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 transition-colors"
              style={{ color: 'var(--text-secondary)' }}
              aria-hidden="true"
            >
              {isCollapsed ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            </span>
          </button>

          {hasClearable && (
            <button
              type="button"
              onClick={clearCompleted}
              className="text-[11px] font-medium px-2 py-1 rounded-lg transition-colors hover:underline shrink-0"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('transferTray.clearCompleted')}
            </button>
          )}
        </div>

        {/* Tray Body */}
        <AnimatePresence initial={false}>
          {!isCollapsed && (
            <m.div
              {...getTrayPanelProps()}
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.16, ease: 'easeOut' }}
              className="overflow-hidden"
            >
              <ul
                className="max-h-[60vh] md:max-h-[30rem] overflow-y-auto divide-y"
                style={{ borderColor: 'var(--border)' }}
              >
                {jobs.map((job) => {
                  const badge = getStatusBadge(job, t);
                  const isRunning = job.status === 'active' || job.status === 'queued';
                  const isPaused = job.status === 'paused';
                  const hasPerFileDrawer =
                    job.kind === 'upload' &&
                    (job.totalFiles ?? 0) > 1 &&
                    Boolean(job.files && job.files.length > 0);
                  const hasFileFailures = job.status === 'partial' || job.status === 'failed';
                  const isJobExpanded =
                    hasPerFileDrawer && (expandedOverrides[job.id] ?? hasFileFailures);
                  const drawerId = `transfer-files-${job.id}`;
                  const isResumableInterrupted =
                    Boolean(job.canPause) &&
                    job.canRetry &&
                    (job.status === 'failed' || job.status === 'partial') &&
                    (job.kind === 'upload' || (job.kind === 'download' && Boolean(job.hasCheckpoint)));
                  const isRetryable =
                    !isResumableInterrupted &&
                    job.canRetry &&
                    (job.status === 'failed' || job.status === 'partial' || job.status === 'cancelled');
                  const savedBytes = getPausedSavedBytes(job);

                  return (
                    <li
                      key={job.id}
                      data-testid="transfer-tray-item"
                      data-transfer-status={job.status}
                      className="px-3.5 py-2.5 space-y-2"
                      style={{ borderColor: 'var(--border)' }}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-start gap-2 min-w-0 flex-1">
                          <span
                            className="mt-0.5 w-6 h-6 rounded-lg flex items-center justify-center shrink-0"
                            style={{
                              background: 'var(--surface-alt)',
                              border: '1px solid var(--border)',
                              color:
                                job.status === 'failed'
                                  ? 'var(--status-danger-text)'
                                  : job.status === 'partial' ||
                                      job.status === 'paused' ||
                                      (job.status === 'active' && job.waitingApproval)
                                    ? 'var(--status-warning-text)'
                                    : job.status === 'completed'
                                      ? 'var(--status-success-text)'
                                      : 'var(--accent)',
                            }}
                            aria-hidden="true"
                          >
                            {job.status === 'failed' ? (
                              <AlertCircle className="w-3.5 h-3.5" />
                            ) : job.status === 'active' && job.waitingApproval ? (
                              <Clock className="w-3.5 h-3.5" />
                            ) : job.status === 'partial' ? (
                              hasPerFileDrawer ? (
                                <FolderUp className="w-3.5 h-3.5" />
                              ) : (
                                <AlertTriangle className="w-3.5 h-3.5" />
                              )
                            ) : job.status === 'paused' ? (
                              <Pause className="w-3.5 h-3.5" />
                            ) : job.status === 'cancelled' ? (
                              <Slash className="w-3.5 h-3.5" />
                            ) : job.status === 'started_native' ? (
                              <ExternalLink className="w-3.5 h-3.5" />
                            ) : job.kind === 'upload' ? (
                              hasPerFileDrawer ? (
                                <FolderUp className="w-3.5 h-3.5" />
                              ) : (
                                <ArrowUp className="w-3.5 h-3.5" />
                              )
                            ) : (
                              <ArrowDown className="w-3.5 h-3.5" />
                            )}
                          </span>

                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span
                                className="text-xs font-semibold truncate"
                                style={{ color: 'var(--text-primary)' }}
                                title={job.label}
                              >
                                {job.label}
                              </span>
                              <span
                                className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full shrink-0 font-mono tabular-nums"
                                style={{ background: badge.bg, color: badge.color }}
                              >
                                {badge.label}
                              </span>
                              {hasPerFileDrawer && (
                                <button
                                  {...getDisclosureTriggerProps({
                                    isOpen: isJobExpanded,
                                    panelId: drawerId,
                                    onToggle: () =>
                                      setExpandedOverrides((prev) => ({
                                        ...prev,
                                        [job.id]: !isJobExpanded,
                                      })),
                                  })}
                                  aria-label={
                                    isJobExpanded
                                      ? t('transferTray.collapseFiles', { label: job.label })
                                      : t('transferTray.expandFiles', { label: job.label })
                                  }
                                  data-testid="transfer-job-toggle"
                                  className="w-6 h-6 rounded-md flex items-center justify-center shrink-0 transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                                  style={{ color: 'var(--text-secondary)' }}
                                >
                                  {isJobExpanded ? (
                                    <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
                                  ) : (
                                    <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                                  )}
                                </button>
                              )}
                            </div>

                            {/* Secondary metadata line */}
                            {job.status === 'active' && job.waitingApproval && (
                              <p
                                className="text-[11px] mt-0.5 font-medium truncate"
                                style={{ color: 'var(--status-warning-text)' }}
                              >
                                {t('app.waitingApproval')}
                              </p>
                            )}
                            {job.status === 'active' && !job.waitingApproval && (
                              <div
                                className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-0.5 text-[11px] font-mono tabular-nums"
                                style={{ color: 'var(--text-tertiary)' }}
                              >
                                {job.totalFiles && job.totalFiles > 1 && (
                                  <span>
                                    {job.fileIndex || 1}/{job.totalFiles} {t('common.files')}
                                  </span>
                                )}
                                {job.speedMBs !== undefined && job.speedMBs > 0 && (
                                  <span style={{ color: 'var(--status-success-text)' }}>
                                    {job.speedMBs} MB/s
                                  </span>
                                )}
                                {job.etaSecs !== undefined && job.etaSecs > 0.3 && (
                                  <span>{t('transferTray.etaLeft', { eta: formatSecondsCompact(job.etaSecs) })}</span>
                                )}
                                {(!job.speedMBs || job.speedMBs <= 0) && (
                                  <span>{job.kind === 'upload' ? t('common.upload') : t('common.download')}</span>
                                )}
                              </div>
                            )}

                            {job.status === 'paused' && (
                              <p
                                className="text-[11px] mt-0.5 font-mono tabular-nums truncate"
                                style={{ color: 'var(--text-tertiary)' }}
                              >
                                {job.pausedReason === 'offline'
                                  ? t('transferTray.pausedOffline')
                                  : job.pausedReason === 'background'
                                    ? t('transferTray.pausedBackground')
                                    : t('transferTray.paused')}
                                {savedBytes > 0 && (job.kind !== 'download' || Boolean(job.hasCheckpoint))
                                  ? ` · ${t(
                                      job.kind === 'download'
                                        ? 'transferTray.downloadedBytes'
                                        : 'transferTray.savedOnHost',
                                      { size: formatByteCount(savedBytes) }
                                    )}`
                                  : ''}
                              </p>
                            )}

                            {job.status === 'queued' && (
                              <p className="text-[11px] mt-0.5 flex items-center gap-1" style={{ color: 'var(--text-tertiary)' }}>
                                <Clock className="w-3 h-3 shrink-0" aria-hidden="true" />
                                <span>{t('transferTray.waitingForSlot')}</span>
                              </p>
                            )}

                            {job.status === 'completed' && job.kind === 'download' && (
                              <>
                                {job.blobUrl && job.isEncryptedSource && (
                                  <p className="text-[11px] mt-0.5 truncate" style={{ color: 'var(--text-secondary)' }}>
                                    {t('transferTray.unlockedFromVault')}
                                  </p>
                                )}
                                {!job.blobUrl && job.blobUrlExpired && (
                                  <p className="text-[11px] mt-0.5 truncate" style={{ color: 'var(--text-secondary)' }}>
                                    {t('transferTray.linkExpired2m')}
                                  </p>
                                )}
                              </>
                            )}

                            {job.status === 'completed' && job.kind === 'upload' && (
                              <p className="text-[11px] mt-0.5 font-mono tabular-nums truncate" style={{ color: 'var(--text-tertiary)' }}>
                                {job.skippedCount && job.skippedCount > 0
                                  ? t('transferTray.uploadedAndSkipped', {
                                      uploaded: job.uploadedCount ?? 0,
                                      skipped: job.skippedCount,
                                    })
                                  : job.durationMs
                                    ? formatDurationMs(job.durationMs)
                                    : t('common.done')}
                                {!job.skippedCount && job.avgSpeedMBs && job.avgSpeedMBs > 0
                                  ? ` · ${job.avgSpeedMBs} MB/s`
                                  : ''}
                              </p>
                            )}

                            {job.status === 'started_native' && (
                              <p className="text-[11px] mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                                {t('transferTray.nativeDownloadTookOver')}
                                {job.saveHint ? ` · ${job.saveHint}` : ''}
                              </p>
                            )}

                            {hasPerFileDrawer && (job.status === 'failed' || job.status === 'partial') && (
                              <p
                                className="text-[11px] mt-0.5 font-mono tabular-nums truncate"
                                style={{ color: 'var(--text-tertiary)' }}
                              >
                                {t('transferTray.uploadedOfTotal', {
                                  uploaded: job.uploadedCount ?? 0,
                                  total: job.totalFiles ?? 0,
                                })}
                                {job.skippedCount && job.skippedCount > 0
                                  ? ` · ${t('transferTray.skippedCount', { count: job.skippedCount })}`
                                  : ''}
                                {job.totalBytes && job.totalBytes > 0
                                  ? ` · ${formatByteCount(job.totalBytes)}`
                                  : ''}
                              </p>
                            )}

                            {(job.status === 'failed' || job.status === 'partial') &&
                              job.error &&
                              !isJobExpanded && (
                                <p
                                  className="text-[11px] mt-0.5 leading-snug break-words"
                                  style={{
                                    color:
                                      job.status === 'failed'
                                        ? 'var(--status-danger-text)'
                                        : 'var(--status-warning-text)',
                                  }}
                                >
                                  {job.error}
                                </p>
                              )}
                          </div>
                        </div>

                        {/* Per-item Action Buttons */}
                        <div className="flex items-center gap-1 shrink-0">
                          {job.status === 'active' && job.canPause && (
                            <button
                              type="button"
                              onClick={() => pauseTransfer(job.id)}
                              aria-label={t('transferTray.pauseAria', { label: job.label })}
                              className="ab-btn ab-btn-ghost h-6 px-2 text-[11px] gap-1"
                            >
                              <Pause className="w-3 h-3" aria-hidden="true" />
                              <span>{t('transferTray.pause')}</span>
                            </button>
                          )}
                          {(isPaused || isResumableInterrupted) && (
                            <button
                              type="button"
                              onClick={() => resumeTransfer(job.id)}
                              aria-label={t('transferTray.resumeAria', { label: job.label })}
                              className="ab-btn ab-btn-primary h-6 px-2 text-[11px] gap-1"
                            >
                              <Play className="w-3 h-3" aria-hidden="true" />
                              <span>{t('transferTray.resume')}</span>
                            </button>
                          )}
                          {(isRunning || isPaused) && (
                            <button
                              type="button"
                              onClick={() => cancelTransfer(job.id)}
                              aria-label={`${t('transferTray.cancelTransfer')}: ${job.label}`}
                              className="ab-btn ab-btn-ghost h-6 px-2 text-[11px]"
                            >
                              {t('common.cancel')}
                            </button>
                          )}
                          {isRetryable && (
                            <button
                              type="button"
                              onClick={() => retryTransfer(job.id)}
                              aria-label={`${t('transferTray.retryTransfer')}: ${job.label}`}
                              className="ab-btn ab-btn-primary h-6 px-2 text-[11px] gap-1"
                            >
                              <RotateCcw className="w-3 h-3" aria-hidden="true" />
                              <span>{t('common.retry')}</span>
                            </button>
                          )}
                          {job.status === 'completed' && job.blobUrl && (
                            <>
                              <a
                                href={job.blobUrl}
                                download={job.label}
                                className="ab-btn ab-btn-primary h-7 px-2.5 text-[11px] rounded-full whitespace-nowrap"
                                title={t('common.save')}
                              >
                                <Download className="w-3 h-3 shrink-0" aria-hidden="true" />
                                <span>{t('common.save')}</span>
                              </a>
                              {canMobileShare && (
                                <button
                                  type="button"
                                  onClick={() => handleShareJobBlob(job)}
                                  aria-label={`${t('common.share')} ${job.label}`}
                                  className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] rounded-full whitespace-nowrap"
                                  title={t('common.share')}
                                >
                                  <Share2 className="w-3 h-3 shrink-0" aria-hidden="true" />
                                  <span>{t('common.share')}</span>
                                </button>
                              )}
                            </>
                          )}
                          {job.status === 'completed' &&
                            job.kind === 'download' &&
                            !job.blobUrl &&
                            job.isEncryptedSource &&
                            job.encryptedSource &&
                            onUnlockEncryptedDownload && (
                              <button
                                type="button"
                                onClick={() => onUnlockEncryptedDownload(job.encryptedSource!)}
                                aria-label={t('transferTray.unlockAgainAria', { label: job.label })}
                                className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] rounded-full whitespace-nowrap"
                                title={t('transferTray.unlockAgainTitle')}
                              >
                                <Lock className="w-3 h-3 shrink-0" aria-hidden="true" />
                                <span>{t('transferTray.unlockAgain')}</span>
                              </button>
                            )}
                          {job.status === 'completed' &&
                            job.kind === 'download' &&
                            !job.blobUrl &&
                            !job.isEncryptedSource &&
                            job.canRedownload && (
                              <button
                                type="button"
                                onClick={() => redownloadTransfer(job.id)}
                                aria-label={t('transferTray.downloadAgainAria', { label: job.label })}
                                className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] rounded-full whitespace-nowrap"
                                title={t('transferTray.downloadAgainTitle')}
                              >
                                <span>{t('transferTray.downloadAgain')}</span>
                              </button>
                            )}
                          {!isRunning && !isPaused && (
                            <button
                              type="button"
                              onClick={() => dismissTransfer(job.id)}
                              aria-label={`${t('common.dismiss')} ${job.label}`}
                              className="w-6 h-6 rounded-md flex items-center justify-center transition-colors shrink-0"
                              style={{ color: 'var(--text-tertiary)' }}
                              title={t('common.dismiss')}
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>

                      {job.status === 'completed' && job.kind === 'download' && (
                        <p className="text-[11px] font-mono tabular-nums truncate ps-8" style={{ color: 'var(--text-tertiary)' }}>
                          {job.durationMs ? t('transferTray.inDuration', { duration: formatDurationMs(job.durationMs) }) : t('common.done')}
                          {job.avgSpeedMBs && job.avgSpeedMBs > 0 ? ` · ${job.avgSpeedMBs} MB/s` : ''}
                          {job.saveHint ? ` · ${job.saveHint}` : ''}
                        </p>
                      )}

                      {/* Progress Bar for active and paused transfers */}
                      {(job.status === 'active' || job.status === 'paused') && (
                        <div
                          role="progressbar"
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={
                            job.status === 'active' && job.waitingApproval
                              ? undefined
                              : Math.round(Math.min(100, Math.max(0, job.percent)))
                          }
                          aria-label={
                            job.status === 'active' && job.waitingApproval
                              ? t('app.waitingApproval')
                              : job.status === 'paused'
                                ? t('transferTray.progressPaused', { label: job.label })
                                : job.kind === 'upload'
                                  ? t('liveAnnouncer.uploading', { target: job.label })
                                  : t('liveAnnouncer.downloading', { target: job.label })
                          }
                          className="w-full h-1.5 rounded-full overflow-hidden"
                          style={{
                            background:
                              job.status === 'active' && job.waitingApproval
                                ? 'rgba(245, 158, 11, 0.18)'
                                : 'var(--surface-alt)',
                          }}
                        >
                          <div
                            className={
                              job.status === 'active' && job.waitingApproval
                                ? 'h-full rounded-full motion-safe:animate-pulse'
                                : job.status === 'active'
                                  ? 'h-full rounded-full transition-[width] duration-150'
                                  : 'h-full rounded-full'
                            }
                            style={{
                              width:
                                job.status === 'active' && job.waitingApproval
                                  ? '40%'
                                  : `${Math.min(100, Math.max(2, job.percent))}%`,
                              background:
                                job.status === 'paused' ||
                                (job.status === 'active' && job.waitingApproval)
                                  ? 'var(--status-warning-text)'
                                  : 'var(--accent)',
                              opacity: job.status === 'paused' ? 0.8 : 1,
                            }}
                          />
                        </div>
                      )}

                      {/* Expandable per-file drawer for multi-file upload jobs */}
                      <AnimatePresence initial={false}>
                        {hasPerFileDrawer && isJobExpanded && job.files && (
                          <m.div
                            initial={{ height: 0, opacity: 0 }}
                            animate={{ height: 'auto', opacity: 1 }}
                            exit={{ height: 0, opacity: 0 }}
                            transition={{ duration: 0.16, ease: 'easeOut' }}
                            className="overflow-hidden"
                          >
                            <div
                              {...getDisclosurePanelProps(drawerId)}
                              role="region"
                              aria-label={t('transferTray.filesInJob', { label: job.label })}
                              tabIndex={0}
                              data-testid="transfer-file-drawer"
                              className="max-h-52 md:max-h-60 overflow-y-auto rounded-xl border"
                              style={{
                                background: 'var(--surface-alt)',
                                borderColor: 'var(--border)',
                              }}
                            >
                              <ul className="divide-y" style={{ borderColor: 'var(--border)' }}>
                                {job.files.map((file: TransferFileEntry) => {
                                  const displayName = file.relativePath || file.name;
                                  const isFileActive =
                                    file.status === 'uploading' || file.status === 'encrypting';
                                  return (
                                    <li
                                      key={file.fileKey}
                                      data-testid="transfer-file-row"
                                      data-file-status={file.status}
                                      className="px-3 py-2 flex flex-col gap-1.5"
                                      style={{ borderColor: 'var(--border)' }}
                                    >
                                      <div className="flex items-center justify-between gap-2">
                                        <div className="flex items-center gap-2 min-w-0">
                                          {file.status === 'completed' ? (
                                            <Check
                                              className="w-3.5 h-3.5 shrink-0"
                                              style={{ color: 'var(--status-success-text)' }}
                                              aria-hidden="true"
                                            />
                                          ) : file.status === 'uploading' ? (
                                            <Upload
                                              className="w-3.5 h-3.5 shrink-0"
                                              style={{ color: 'var(--accent)' }}
                                              aria-hidden="true"
                                            />
                                          ) : file.status === 'encrypting' ? (
                                            <Lock
                                              className="w-3.5 h-3.5 shrink-0"
                                              style={{ color: 'var(--accent-purple-text)' }}
                                              aria-hidden="true"
                                            />
                                          ) : file.status === 'failed' ? (
                                            <AlertCircle
                                              className="w-3.5 h-3.5 shrink-0"
                                              style={{ color: 'var(--status-danger-text)' }}
                                              aria-hidden="true"
                                            />
                                          ) : file.status === 'skipped' ? (
                                            <Slash
                                              className="w-3.5 h-3.5 shrink-0"
                                              style={{ color: 'var(--text-tertiary)' }}
                                              aria-hidden="true"
                                            />
                                          ) : (
                                            <Clock
                                              className="w-3.5 h-3.5 shrink-0"
                                              style={{ color: 'var(--text-tertiary)' }}
                                              aria-hidden="true"
                                            />
                                          )}
                                          <span
                                            className="text-xs font-medium truncate"
                                            style={{
                                              color:
                                                file.status === 'skipped'
                                                  ? 'var(--text-tertiary)'
                                                  : 'var(--text-primary)',
                                            }}
                                            title={displayName}
                                          >
                                            {displayName}
                                          </span>
                                          <span
                                            className="font-mono tabular-nums text-[11px] shrink-0"
                                            style={{ color: 'var(--text-tertiary)' }}
                                          >
                                            {formatByteCount(file.size)}
                                          </span>
                                        </div>

                                        {file.status === 'completed' ? (
                                          <span
                                            className="text-[11px] font-medium shrink-0"
                                            style={{ color: 'var(--status-success-text)' }}
                                          >
                                            {t('transferTray.fileUploaded')}
                                          </span>
                                        ) : file.status === 'uploading' ? (
                                          <span
                                            className="font-mono tabular-nums text-[11px] font-medium shrink-0"
                                            style={{ color: 'var(--accent)' }}
                                          >
                                            {Math.round(file.percent)}%
                                          </span>
                                        ) : file.status === 'encrypting' ? (
                                          <span
                                            className="text-[11px] font-medium shrink-0"
                                            style={{ color: 'var(--accent-purple-text)' }}
                                          >
                                            {t('transferTray.fileEncrypting')}
                                          </span>
                                        ) : file.status === 'failed' ? (
                                          <span
                                            className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold shrink-0"
                                            style={{
                                              background: 'rgba(244, 63, 94, 0.12)',
                                              color: 'var(--status-danger-text)',
                                              border: '1px solid rgba(244, 63, 94, 0.22)',
                                            }}
                                          >
                                            {t('transferTray.failed')}
                                          </span>
                                        ) : file.status === 'skipped' ? (
                                          <span
                                            className="text-[11px] font-medium shrink-0"
                                            style={{ color: 'var(--text-tertiary)' }}
                                          >
                                            {t('transferTray.fileSkipped')}
                                          </span>
                                        ) : (
                                          <span
                                            className="text-[11px] font-medium shrink-0"
                                            style={{ color: 'var(--text-tertiary)' }}
                                          >
                                            {t('transferTray.queued')}
                                          </span>
                                        )}
                                      </div>

                                      {isFileActive && (
                                        <div
                                          role="progressbar"
                                          aria-valuemin={0}
                                          aria-valuemax={100}
                                          aria-valuenow={Math.round(Math.min(100, Math.max(0, file.percent)))}
                                          aria-label={
                                            file.status === 'encrypting'
                                              ? t('transferTray.fileEncryptingProgress', { name: displayName })
                                              : t('liveAnnouncer.uploading', { target: displayName })
                                          }
                                          className="w-full h-1 rounded-full overflow-hidden"
                                          style={{ background: 'var(--border)' }}
                                        >
                                          <div
                                            className="h-full rounded-full transition-[width] duration-150"
                                            style={{
                                              width: `${Math.min(100, Math.max(4, file.percent))}%`,
                                              background:
                                                file.status === 'encrypting'
                                                  ? 'var(--accent-purple-text)'
                                                  : 'var(--accent)',
                                            }}
                                          />
                                        </div>
                                      )}

                                      {file.status === 'failed' && (
                                        <div className="flex items-start justify-between gap-2 ps-5">
                                          <p
                                            className="text-[11px] leading-snug break-words min-w-0 flex-1"
                                            style={{ color: 'var(--status-danger-text)' }}
                                          >
                                            {file.error || t('transferTray.uploadFailed')}
                                          </p>
                                          <div className="flex items-center gap-1.5 shrink-0">
                                            {file.canRetry && (
                                              <>
                                                <button
                                                  type="button"
                                                  onClick={() => retryTransferFile(job.id, file.fileKey)}
                                                  aria-label={t('transferTray.retryFileAria', { name: displayName })}
                                                  className="ab-target-min text-[11px] font-semibold underline underline-offset-2 rounded px-2 py-0.5 transition-colors hover:opacity-80"
                                                  style={{ color: 'var(--text-primary)' }}
                                                >
                                                  {t('common.retry')}
                                                </button>
                                                <span
                                                  className="text-[10px]"
                                                  style={{ color: 'var(--text-tertiary)' }}
                                                  aria-hidden="true"
                                                >
                                                  ·
                                                </span>
                                              </>
                                            )}
                                            <button
                                              type="button"
                                              onClick={() => skipTransferFile(job.id, file.fileKey)}
                                              aria-label={t('transferTray.skipFileAria', { name: displayName })}
                                              className="ab-target-min text-[11px] font-medium rounded px-2 py-0.5 transition-colors hover:underline"
                                              style={{ color: 'var(--text-secondary)' }}
                                            >
                                              {t('transferTray.skip')}
                                            </button>
                                          </div>
                                        </div>
                                      )}
                                    </li>
                                  );
                                })}
                              </ul>
                            </div>
                          </m.div>
                        )}
                      </AnimatePresence>
                    </li>
                  );
                })}
              </ul>
            </m.div>
          )}
        </AnimatePresence>
      </div>
    </aside>
  );
};
