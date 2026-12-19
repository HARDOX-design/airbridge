import React, { useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  ExternalLink,
  Loader2,
  Lock,
  RotateCcw,
  Share2,
  Slash,
  X,
} from 'lucide-react';
import { useTransferManager } from '../hooks/useTransferManager';
import type { TransferEncryptedSource, TransferJob } from '../utils/transferManager';
import { isMobileDevice } from '../utils/download';
import { formatDurationMs, formatSecondsCompact } from '../utils/formatDuration';

function getStatusBadge(job: TransferJob): {
  label: string;
  color: string;
  bg: string;
} {
  switch (job.status) {
    case 'queued':
      return {
        label: 'Queued',
        color: 'var(--text-secondary)',
        bg: 'var(--surface-alt)',
      };
    case 'active':
      return {
        label: `${Math.round(job.percent)}%`,
        color: 'var(--accent)',
        bg: 'var(--accent-soft)',
      };
    case 'completed':
      return {
        label: job.kind === 'download' ? 'Saved' : 'Uploaded',
        color: 'var(--status-success-text)',
        bg: 'rgba(16, 185, 129, 0.12)',
      };
    case 'started_native':
      return {
        label: 'Started in browser',
        color: 'var(--status-info-text)',
        bg: 'rgba(56, 189, 248, 0.12)',
      };
    case 'partial':
      return {
        label: `${job.failedCount || 1} failed`,
        color: 'var(--status-warning-text)',
        bg: 'rgba(245, 158, 11, 0.14)',
      };
    case 'failed':
      return {
        label: 'Failed',
        color: 'var(--status-danger-text)',
        bg: 'rgba(244, 63, 94, 0.12)',
      };
    case 'cancelled':
      return {
        label: 'Cancelled',
        color: 'var(--text-secondary)',
        bg: 'var(--surface-alt)',
      };
  }
}

interface TransferTrayProps {
  onUnlockEncryptedDownload?: (target: TransferEncryptedSource) => void;
  showToast?: (msg: string) => void;
}

export const TransferTray: React.FC<TransferTrayProps> = ({
  onUnlockEncryptedDownload,
  showToast,
}) => {
  const {
    jobs,
    activeCount,
    queuedCount,
    failedCount,
    cancelTransfer,
    retryTransfer,
    redownloadTransfer,
    dismissTransfer,
    clearCompleted,
  } = useTransferManager();

  const [isCollapsed, setIsCollapsed] = useState(false);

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
        showToast?.('Use Save to store directly in Downloads');
        return;
      }
      await navigator.share({
        files: [shareFile],
        title: job.label,
      });
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        showToast?.('Could not open share sheet');
      }
    }
  };

  const inFlightCount = activeCount + queuedCount;
  const hasClearable = jobs.some(
    (j) => j.status === 'completed' || j.status === 'started_native' || j.status === 'cancelled'
  );

  const headline =
    inFlightCount > 0
      ? `${inFlightCount} active transfer${inFlightCount === 1 ? '' : 's'}`
      : failedCount > 0
        ? `${failedCount} transfer${failedCount === 1 ? ' needs' : 's need'} attention`
        : `${jobs.length} recent transfer${jobs.length === 1 ? '' : 's'}`;

  return (
    <aside
      aria-label="Transfer queue"
      data-testid="transfer-tray"
      className="fixed bottom-[calc(4.75rem+env(safe-area-inset-bottom))] inset-x-3 md:inset-x-auto md:bottom-4 md:right-4 md:w-[23rem] max-w-md md:max-w-[calc(100vw-2rem)] mx-auto md:mx-0 z-40 pointer-events-auto"
    >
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
            type="button"
            onClick={() => setIsCollapsed((prev) => !prev)}
            aria-expanded={!isCollapsed}
            aria-controls="transfer-tray-list"
            className="flex items-center justify-between gap-2 min-w-0 flex-1 text-left rounded-lg"
          >
            <span className="flex items-center gap-2 min-w-0 flex-1">
              {inFlightCount > 0 ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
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
                  {failedCount} failed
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
              Clear completed
            </button>
          )}
        </div>

        {/* Tray Body */}
        <AnimatePresence initial={false}>
          {!isCollapsed && (
            <motion.div
              id="transfer-tray-list"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.16, ease: 'easeOut' }}
              className="overflow-hidden"
            >
              <ul
                className="max-h-52 md:max-h-80 overflow-y-auto divide-y"
                style={{ borderColor: 'var(--border)' }}
              >
                {jobs.map((job) => {
                  const badge = getStatusBadge(job);
                  const isRunning = job.status === 'active' || job.status === 'queued';
                  const isRetryable =
                    job.canRetry &&
                    (job.status === 'failed' || job.status === 'partial' || job.status === 'cancelled');

                  return (
                    <li
                      key={job.id}
                      data-testid="transfer-tray-item"
                      data-transfer-status={job.status}
                      className="px-3.5 py-2.5 space-y-1.5"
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
                                  : job.status === 'partial'
                                    ? 'var(--status-warning-text)'
                                    : job.status === 'completed'
                                      ? 'var(--status-success-text)'
                                      : 'var(--accent)',
                            }}
                            aria-hidden="true"
                          >
                            {job.status === 'failed' ? (
                              <AlertCircle className="w-3.5 h-3.5" />
                            ) : job.status === 'partial' ? (
                              <AlertTriangle className="w-3.5 h-3.5" />
                            ) : job.status === 'cancelled' ? (
                              <Slash className="w-3.5 h-3.5" />
                            ) : job.status === 'started_native' ? (
                              <ExternalLink className="w-3.5 h-3.5" />
                            ) : job.kind === 'upload' ? (
                              <ArrowUp className="w-3.5 h-3.5" />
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
                            </div>

                            {/* Secondary metadata line */}
                            {job.status === 'active' && (
                              <div
                                className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-0.5 text-[11px] font-mono tabular-nums"
                                style={{ color: 'var(--text-tertiary)' }}
                              >
                                {job.totalFiles && job.totalFiles > 1 && (
                                  <span>
                                    {job.fileIndex || 1}/{job.totalFiles} files
                                  </span>
                                )}
                                {job.speedMBs !== undefined && job.speedMBs > 0 && (
                                  <span style={{ color: 'var(--status-success-text)' }}>
                                    {job.speedMBs} MB/s
                                  </span>
                                )}
                                {job.etaSecs !== undefined && job.etaSecs > 0.3 && (
                                  <span>~{formatSecondsCompact(job.etaSecs)} left</span>
                                )}
                                {(!job.speedMBs || job.speedMBs <= 0) && (
                                  <span>{job.kind === 'upload' ? 'Uploading...' : 'Downloading...'}</span>
                                )}
                              </div>
                            )}

                            {job.status === 'queued' && (
                              <p className="text-[11px] mt-0.5 flex items-center gap-1" style={{ color: 'var(--text-tertiary)' }}>
                                <Clock className="w-3 h-3 shrink-0" aria-hidden="true" />
                                <span>Waiting for transfer slot...</span>
                              </p>
                            )}

                            {job.status === 'completed' && job.kind === 'download' && (
                              <>
                                {job.blobUrl && job.isEncryptedSource && (
                                  <p className="text-[11px] mt-0.5 truncate" style={{ color: 'var(--text-secondary)' }}>
                                    unlocked from vault
                                  </p>
                                )}
                                {!job.blobUrl && job.blobUrlExpired && (
                                  <p className="text-[11px] mt-0.5 truncate" style={{ color: 'var(--text-secondary)' }}>
                                    link expired after 2 minutes
                                  </p>
                                )}
                              </>
                            )}

                            {job.status === 'completed' && job.kind === 'upload' && (
                              <p className="text-[11px] mt-0.5 font-mono tabular-nums truncate" style={{ color: 'var(--text-tertiary)' }}>
                                {job.durationMs ? `in ${formatDurationMs(job.durationMs)}` : 'Done'}
                                {job.avgSpeedMBs && job.avgSpeedMBs > 0 ? ` · ${job.avgSpeedMBs} MB/s` : ''}
                              </p>
                            )}

                            {job.status === 'started_native' && (
                              <p className="text-[11px] mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                                Browser download manager took over
                                {job.saveHint ? ` · ${job.saveHint}` : ''}
                              </p>
                            )}

                            {(job.status === 'failed' || job.status === 'partial') && job.error && (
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
                          {isRunning && (
                            <button
                              type="button"
                              onClick={() => cancelTransfer(job.id)}
                              aria-label={`Cancel ${job.label}`}
                              className="ab-btn ab-btn-ghost h-6 px-2 text-[11px]"
                            >
                              Cancel
                            </button>
                          )}
                          {isRetryable && (
                            <button
                              type="button"
                              onClick={() => retryTransfer(job.id)}
                              aria-label={`Retry ${job.label}`}
                              className="ab-btn ab-btn-primary h-6 px-2 text-[11px]"
                            >
                              <RotateCcw className="w-3 h-3" aria-hidden="true" />
                              <span>Retry</span>
                            </button>
                          )}
                          {job.status === 'completed' && job.blobUrl && (
                            <>
                              <a
                                href={job.blobUrl}
                                download={job.label}
                                className="ab-btn ab-btn-primary h-7 px-2.5 text-[11px] rounded-full whitespace-nowrap"
                                title="Save downloaded file again"
                              >
                                <Download className="w-3 h-3 shrink-0" aria-hidden="true" />
                                <span>Save</span>
                              </a>
                              {canMobileShare && (
                                <button
                                  type="button"
                                  onClick={() => handleShareJobBlob(job)}
                                  aria-label={`Share ${job.label}`}
                                  className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] rounded-full whitespace-nowrap"
                                  title="Share downloaded file"
                                >
                                  <Share2 className="w-3 h-3 shrink-0" aria-hidden="true" />
                                  <span>Share</span>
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
                                aria-label={`Unlock ${job.label} again`}
                                className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] rounded-full whitespace-nowrap"
                                title="Reopen passphrase dialog to unlock this file again"
                              >
                                <Lock className="w-3 h-3 shrink-0" aria-hidden="true" />
                                <span>Unlock again</span>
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
                                aria-label={`Download ${job.label} again`}
                                className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] rounded-full whitespace-nowrap"
                                title="Start a fresh download"
                              >
                                <span>Download again</span>
                              </button>
                            )}
                          {!isRunning && (
                            <button
                              type="button"
                              onClick={() => dismissTransfer(job.id)}
                              aria-label={`Dismiss ${job.label}`}
                              className="w-6 h-6 rounded-md flex items-center justify-center transition-colors shrink-0"
                              style={{ color: 'var(--text-tertiary)' }}
                              title="Dismiss"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>

                      {job.status === 'completed' && job.kind === 'download' && (
                        <p className="text-[11px] font-mono tabular-nums truncate pl-8" style={{ color: 'var(--text-tertiary)' }}>
                          {job.durationMs ? `in ${formatDurationMs(job.durationMs)}` : 'Done'}
                          {job.avgSpeedMBs && job.avgSpeedMBs > 0 ? ` · ${job.avgSpeedMBs} MB/s` : ''}
                          {job.saveHint ? ` · ${job.saveHint}` : ''}
                        </p>
                      )}

                      {/* Progress Bar for active transfers */}
                      {job.status === 'active' && (
                        <div
                          role="progressbar"
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={Math.round(Math.min(100, Math.max(0, job.percent)))}
                          aria-label={`${job.kind === 'upload' ? 'Uploading' : 'Downloading'} ${job.label}`}
                          className="w-full h-1.5 rounded-full overflow-hidden"
                          style={{ background: 'var(--surface-alt)' }}
                        >
                          <div
                            className="h-full rounded-full transition-[width] duration-150"
                            style={{
                              width: `${Math.min(100, Math.max(2, job.percent))}%`,
                              background: 'var(--accent)',
                            }}
                          />
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </aside>
  );
};
