import React from 'react';
import { X, ShieldCheck } from 'lucide-react';
import type { TraversedFile } from '../utils/folderUpload';
import { formatByteCount } from '../utils/formatDuration';
import { M3FolderIcon, M3AirDropIcon } from './M3Icons';
import { AccessibleModal } from './AccessibleModal';

export interface FolderBeamModalProps {
  isOpen: boolean;
  folderName: string;
  files: TraversedFile[];
  skippedHiddenCount?: number;
  onConfirm: (selectedFiles: TraversedFile[]) => void;
  onClose: () => void;
}

export const FolderBeamModal: React.FC<FolderBeamModalProps> = ({
  isOpen,
  folderName,
  files,
  skippedHiddenCount = 0,
  onConfirm,
  onClose,
}) => {
  const totalBytes = React.useMemo(() => {
    return files.reduce((acc, curr) => acc + (curr.file?.size || 0), 0);
  }, [files]);

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy="folder-transfer-title"
      className="max-w-md p-6 overflow-hidden"
      panelInitial={{ opacity: 0, scale: 0.96, y: 8 }}
      panelAnimate={{ opacity: 1, scale: 1, y: 0 }}
      panelExit={{ opacity: 0, scale: 0.96, y: 8 }}
      panelTransition={{ type: 'spring', stiffness: 460, damping: 34 }}
      backdropTransition={{ duration: 0.16 }}
    >
      <button
        type="button"
        onClick={onClose}
        className="apple-press absolute top-4 right-4 w-8 h-8 rounded-full flex items-center justify-center transition-colors"
        style={{ background: 'var(--surface-alt)', color: 'var(--text-secondary)' }}
        aria-label="Close dialog"
      >
        <X className="w-4 h-4" />
      </button>

            <div className="flex items-start gap-3.5">
              <div
                className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0"
                style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
              >
                <M3AirDropIcon className="w-5 h-5" filled />
              </div>

              <div className="min-w-0 pr-6">
                <span className="ab-kicker block">Folder Transfer</span>
                <h3 id="folder-transfer-title" className="font-display text-xl sm:text-2xl font-bold mt-1 leading-snug tracking-tight" style={{ color: 'var(--text-primary)' }}>
                  Ready to send?
                </h3>
                <p className="text-xs mt-1 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  Your folder is ready to share across your local network.
                </p>
              </div>
            </div>

            <div className="mt-5 space-y-2.5">
              <div
                className="p-3.5 rounded-xl flex items-center justify-between gap-3"
                style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div
                    className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0"
                    style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
                  >
                    <M3FolderIcon className="w-4 h-4 text-amber-500" />
                  </div>
                  <div className="min-w-0">
                    <p className="font-display text-xs sm:text-sm font-bold truncate" style={{ color: 'var(--text-primary)' }}>
                      {folderName}
                    </p>
                    <p className="text-[11px] font-mono" style={{ color: 'var(--text-tertiary)' }}>
                      Folder structure preserved
                    </p>
                  </div>
                </div>
                <div className="text-right shrink-0">
                  <p className="font-mono text-xs font-semibold tabular-nums" style={{ color: 'var(--text-primary)' }}>
                    {files.length.toLocaleString()} files
                  </p>
                  <p className="font-mono text-[11px] tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
                    {formatByteCount(totalBytes)}
                  </p>
                </div>
              </div>

              <div
                className="p-3 rounded-xl flex items-center gap-2.5 text-xs"
                style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
              >
                <ShieldCheck className="w-4 h-4 shrink-0" style={{ color: 'var(--success)' }} />
                <span style={{ color: 'var(--text-secondary)' }}>
                  Sent directly to your AirBridge host
                </span>
              </div>

              {skippedHiddenCount > 0 && (
                <div
                  className="p-3 rounded-xl text-xs"
                  style={{
                    background: 'var(--surface-alt)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  Skipped {skippedHiddenCount.toLocaleString()} hidden dotfile{skippedHiddenCount === 1 ? '' : 's'} (.git, .DS_Store, etc.) blocked by vault security.
                </div>
              )}
            </div>

            <div className="mt-6 flex flex-col-reverse sm:flex-row items-center justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="ab-btn ab-btn-ghost w-full sm:w-auto px-4 text-xs"
              >
                Cancel
              </button>

              <button
                type="button"
                onClick={() => onConfirm(files)}
                className="ab-btn ab-btn-primary w-full sm:flex-1 px-5 text-xs"
              >
                <M3AirDropIcon className="w-4 h-4" filled />
                <span>Send {files.length.toLocaleString()} {files.length === 1 ? 'file' : 'files'}</span>
              </button>
            </div>
    </AccessibleModal>
  );
};
