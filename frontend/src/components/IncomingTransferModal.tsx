import React, { useState, useId, useRef, useEffect } from 'react';
import { X, Folder, Image as ImageIcon, FileText, Pencil, Check, AlertTriangle } from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { ScrollableRegion } from './ScrollableRegion';
import type {
  IncomingTransferReview,
  PreflightConflictAction,
  TransferReviewDecisionPayload,
} from '../hooks/useWebSocket';

interface IncomingTransferModalProps {
  session: IncomingTransferReview;
  onRespond: (
    sessionId: string,
    decision: TransferReviewDecisionPayload
  ) => Promise<{ ok: boolean; status?: string; error?: string }>;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

function isImagePath(filePath: string): boolean {
  return /\.(png|jpe?g|gif|webp|avif|bmp|heic|svg)$/i.test(filePath);
}

const CONFLICT_OPTIONS: Array<{ value: PreflightConflictAction; label: string }> = [
  { value: 'keep_both', label: 'Keep Both' },
  { value: 'replace', label: 'Replace' },
  { value: 'skip', label: 'Skip' },
];

export const IncomingTransferModal: React.FC<IncomingTransferModalProps> = ({
  session,
  onRespond,
}) => {
  const titleId = useId();
  const [isEditingFolder, setIsEditingFolder] = useState(false);
  const [folderOverrideInput, setFolderOverrideInput] = useState(session.defaultDestinationDisplay);
  const [appliedFolderOverride, setAppliedFolderOverride] = useState<string | null>(null);
  const overrideFolderButtonRef = useRef<HTMLButtonElement | null>(null);
  const restoreFolderFocusRef = useRef(false);

  const [renames, setRenames] = useState<Record<string, string>>({});
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const restoreRenameFocusPathRef = useRef<string | null>(null);
  const skipRenameCommitOnBlurRef = useRef(false);

  const [conflictActions, setConflictActions] = useState<Record<string, PreflightConflictAction>>(() => {
    const initial: Record<string, PreflightConflictAction> = {};
    for (const file of session.files) {
      if (file.hasCollision) {
        initial[file.relativePath] = 'keep_both';
      }
    }
    return initial;
  });

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');

  const effectiveDisplayFolder = appliedFolderOverride || session.defaultDestinationDisplay;
  const acceptedCount = session.files.filter(
    (f) => conflictActions[f.relativePath] !== 'skip'
  ).length;

  useEffect(() => {
    if (!isEditingFolder && restoreFolderFocusRef.current) {
      restoreFolderFocusRef.current = false;
      overrideFolderButtonRef.current?.focus();
    }
  }, [isEditingFolder]);

  useEffect(() => {
    if (editingPath !== null) return;
    skipRenameCommitOnBlurRef.current = false;
    const pathToRestore = restoreRenameFocusPathRef.current;
    if (pathToRestore) {
      restoreRenameFocusPathRef.current = null;
      renameButtonRefs.current.get(pathToRestore)?.focus();
    }
  }, [editingPath]);

  const startEditingName = (relativePath: string) => {
    const currentDisplay = renames[relativePath] || relativePath;
    skipRenameCommitOnBlurRef.current = false;
    restoreRenameFocusPathRef.current = null;
    setEditingPath(relativePath);
    setEditDraft(currentDisplay);
    setTimeout(() => {
      const input = renameInputRef.current;
      if (!input) return;
      input.focus();
      const slashIdx = currentDisplay.lastIndexOf('/');
      const dotIdx = currentDisplay.lastIndexOf('.');
      const start = slashIdx >= 0 ? slashIdx + 1 : 0;
      const end = dotIdx > start ? dotIdx : currentDisplay.length;
      input.setSelectionRange(start, end);
    }, 0);
  };

  const commitInlineRename = (originalRelPath: string) => {
    const trimmed = editDraft.trim();
    if (!trimmed || trimmed === originalRelPath) {
      setRenames((prev) => {
        if (!(originalRelPath in prev)) return prev;
        const next = { ...prev };
        delete next[originalRelPath];
        return next;
      });
    } else {
      setRenames((prev) => ({ ...prev, [originalRelPath]: trimmed }));
    }
    setEditingPath(null);
    setEditDraft('');
  };

  const cancelInlineRename = (relativePath?: string) => {
    skipRenameCommitOnBlurRef.current = true;
    restoreRenameFocusPathRef.current = relativePath ?? null;
    setEditingPath(null);
    setEditDraft('');
  };

  const handleApplyFolderOverride = () => {
    const trimmed = folderOverrideInput.trim();
    if (!trimmed || trimmed === session.defaultDestinationDisplay) {
      setAppliedFolderOverride(null);
    } else {
      setAppliedFolderOverride(trimmed);
    }
    setErrorMessage('');
    setIsEditingFolder(false);
  };

  const handleDecline = async () => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    setErrorMessage('');
    try {
      const result = await onRespond(session.sessionId, { approved: false });
      if (!result.ok && result.error) {
        setErrorMessage(result.error);
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleAccept = async () => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    setErrorMessage('');
    try {
      const activeOverride = isEditingFolder
        ? (folderOverrideInput.trim() && folderOverrideInput.trim() !== session.defaultDestinationDisplay
          ? folderOverrideInput.trim()
          : null)
        : appliedFolderOverride;

      const finalRenames = { ...renames };
      if (editingPath && editDraft.trim() && editDraft.trim() !== editingPath) {
        finalRenames[editingPath] = editDraft.trim();
      }

      const result = await onRespond(session.sessionId, {
        approved: true,
        destinationOverride: activeOverride,
        renames: finalRenames,
        conflictActions,
      });
      if (!result.ok && result.error) {
        setErrorMessage(result.error);
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <AccessibleModal
      isOpen={true}
      onClose={handleDecline}
      role="dialog"
      ariaLabelledBy={titleId}
      barePanel={true}
      backdropClassName="bg-black/65 backdrop-blur-sm"
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-x-hidden overflow-y-auto"
      className="w-full max-w-2xl overflow-hidden rounded-2xl bg-white dark:bg-[#141416] border border-black/10 dark:border-[#242428] shadow-[0_24px_60px_rgba(0,0,0,0.45)] dark:shadow-[0_24px_60px_rgba(0,0,0,0.85)]"
    >
      {/* Modal Header */}
      <div className="flex items-start justify-between gap-4 border-b border-black/[0.08] dark:border-[#242428] px-6 py-4">
        <div className="min-w-0">
          <h2
            id={titleId}
            className="text-base font-semibold tracking-tight text-[#0F1115] dark:text-white truncate"
          >
            Incoming Transfer from {session.sender}
          </h2>
          <p className="mt-0.5 font-mono text-xs text-[#64748B] dark:text-zinc-400">
            {session.files.length} {session.files.length === 1 ? 'file' : 'files'} · {formatBytes(session.totalBytes)}
            {session.collisionCount > 0
              ? ` · ${session.collisionCount} filename ${session.collisionCount === 1 ? 'conflict' : 'conflicts'} detected`
              : ' · Review required'}
          </p>
        </div>
        <button
          type="button"
          onClick={handleDecline}
          disabled={isSubmitting}
          aria-label="Close modal"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[#64748B] dark:text-zinc-400 hover:bg-black/[0.05] dark:hover:bg-zinc-800 hover:text-[#0F1115] dark:hover:text-zinc-200 transition-colors cursor-pointer"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Session Save Folder Row */}
      <div className="border-b border-black/[0.08] dark:border-[#242428] bg-black/[0.015] dark:bg-white/[0.015] px-6 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <p className="text-xs font-medium text-[#475569] dark:text-zinc-400">
              Save folder for this transfer
            </p>
            {isEditingFolder ? (
              <div className="mt-1.5 flex items-center gap-2">
                <input
                  type="text"
                  aria-label="Session destination folder override"
                  value={folderOverrideInput}
                  onChange={(e) => setFolderOverrideInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleApplyFolderOverride();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      restoreFolderFocusRef.current = true;
                      setIsEditingFolder(false);
                      setFolderOverrideInput(effectiveDisplayFolder);
                    }
                  }}
                  placeholder="~/Downloads/AirBridge/Design_Review"
                  className="w-full rounded-md bg-white dark:bg-[#0B0B0C] border border-blue-500 px-2.5 py-1 font-mono text-xs text-[#0F1115] dark:text-white ring-2 ring-blue-500/25 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={handleApplyFolderOverride}
                  aria-label="Apply folder override"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-blue-600 text-white hover:bg-blue-500 transition-colors cursor-pointer"
                >
                  <Check className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : (
              <div className="mt-1 flex items-center gap-2">
                <Folder className="h-4 w-4 shrink-0 text-[#64748B] dark:text-zinc-400" />
                <span className="truncate font-mono text-xs font-medium text-[#0F1115] dark:text-zinc-200">
                  {effectiveDisplayFolder}
                </span>
              </div>
            )}
            <p className="mt-1 font-mono text-[11px] text-[#64748B] dark:text-zinc-500 truncate">
              Default: {session.defaultDestinationDisplay}
            </p>
          </div>
          {!isEditingFolder ? (
            <button
              ref={overrideFolderButtonRef}
              type="button"
              onClick={() => {
                setFolderOverrideInput(effectiveDisplayFolder);
                setIsEditingFolder(true);
              }}
              className="shrink-0 rounded-lg border border-black/10 dark:border-[#242428] bg-transparent px-3 py-1.5 text-xs font-medium text-[#334155] dark:text-zinc-300 hover:border-black/20 dark:hover:border-zinc-700 hover:bg-black/[0.04] dark:hover:bg-zinc-800/60 hover:text-[#0F1115] dark:hover:text-white transition-colors cursor-pointer"
            >
              Override folder
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                setAppliedFolderOverride(null);
                setFolderOverrideInput(session.defaultDestinationDisplay);
                setIsEditingFolder(false);
              }}
              className="shrink-0 rounded-lg border border-black/10 dark:border-[#242428] bg-transparent px-3 py-1.5 text-xs font-medium text-[#475569] dark:text-zinc-400 hover:bg-black/[0.04] dark:hover:bg-zinc-800/60 transition-colors cursor-pointer"
            >
              Use default
            </button>
          )}
        </div>
      </div>

      {/* Incoming Files List */}
      <ScrollableRegion
        role="region"
        aria-label="Incoming transfer files"
        className="max-h-[45vh] overflow-y-auto divide-y divide-black/[0.08] dark:divide-[#242428]"
      >
        {session.files.map((file) => {
          const isEditing = editingPath === file.relativePath;
          const renamedPath = renames[file.relativePath];
          const displayPath = renamedPath || file.relativePath;
          const isImg = isImagePath(displayPath);
          const action = conflictActions[file.relativePath] || 'keep_both';
          const isSkipped = file.hasCollision && action === 'skip';

          return (
            <div
              key={file.relativePath}
              className={`flex flex-wrap items-center justify-between gap-3 px-6 py-3.5 transition-colors ${
                isEditing ? 'bg-black/[0.02] dark:bg-white/[0.015]' : ''
              } ${isSkipped ? 'opacity-60' : ''}`}
            >
              <div className="flex items-center gap-3 min-w-0 flex-1">
                <div
                  className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border ${
                    file.hasCollision
                      ? 'bg-amber-500/10 border-amber-500/25 text-amber-600 dark:text-amber-400'
                      : 'bg-blue-500/10 border-blue-500/20 text-blue-600 dark:text-blue-400'
                  }`}
                >
                  {isImg ? <ImageIcon className="h-4 w-4" /> : <FileText className="h-4 w-4" />}
                </div>

                <div className="min-w-0 flex-1">
                  {isEditing ? (
                    <div className="flex items-center gap-1.5">
                      <input
                        ref={renameInputRef}
                        type="text"
                        aria-label={`Edit filename for ${file.relativePath}`}
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                        onBlur={() => {
                          if (skipRenameCommitOnBlurRef.current) {
                            skipRenameCommitOnBlurRef.current = false;
                            return;
                          }
                          commitInlineRename(file.relativePath);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            commitInlineRename(file.relativePath);
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            e.stopPropagation();
                            cancelInlineRename(file.relativePath);
                          }
                        }}
                        className="w-full max-w-xs rounded-md bg-white dark:bg-[#0B0B0C] border border-blue-500 px-2.5 py-1 text-sm font-medium text-[#0F1115] dark:text-white ring-2 ring-blue-500/30 focus:outline-none"
                      />
                    </div>
                  ) : (
                    <div className="flex items-center gap-2">
                      <p className="truncate text-sm font-medium text-[#0F1115] dark:text-zinc-100">
                        {displayPath}
                      </p>
                      {file.hasCollision && (
                        <span className="inline-flex shrink-0 items-center rounded-full bg-amber-500/15 border border-amber-500/30 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-400">
                          Conflict
                        </span>
                      )}
                    </div>
                  )}

                  <p className="mt-0.5 font-mono text-xs text-[#64748B] dark:text-zinc-500 truncate">
                    {renamedPath ? `${file.relativePath} · ${formatBytes(file.size)}` : formatBytes(file.size)}
                  </p>
                </div>
              </div>

              {!isEditing && (
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    ref={(el) => {
                      if (el) {
                        renameButtonRefs.current.set(file.relativePath, el);
                      } else {
                        renameButtonRefs.current.delete(file.relativePath);
                      }
                    }}
                    type="button"
                    onClick={() => startEditingName(file.relativePath)}
                    aria-label={`Rename ${displayPath}`}
                    title="Rename before saving"
                    className="flex h-7 w-7 items-center justify-center rounded-lg text-[#64748B] dark:text-zinc-400 hover:bg-black/[0.06] dark:hover:bg-zinc-800 hover:text-[#0F1115] dark:hover:text-zinc-200 transition-colors cursor-pointer"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>

                  {file.hasCollision ? (
                    <div
                      className="inline-flex items-center rounded-lg bg-[#F1F5F9] dark:bg-[#0B0B0C] border border-black/10 dark:border-[#242428] p-0.5"
                      role="group"
                      aria-label={`Conflict action for ${file.relativePath}`}
                    >
                      {CONFLICT_OPTIONS.map((opt) => {
                        const active = action === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            aria-pressed={active}
                            onClick={() =>
                              setConflictActions((prev) => ({
                                ...prev,
                                [file.relativePath]: opt.value,
                              }))
                            }
                            className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                              active
                                ? 'bg-white dark:bg-[#1C1C20] text-[#0F1115] dark:text-white shadow-sm'
                                : 'text-[#475569] dark:text-zinc-400 hover:text-[#0F1115] dark:hover:text-zinc-200'
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <span className="text-xs font-medium text-emerald-700 dark:text-emerald-400">
                      Ready
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </ScrollableRegion>

      {/* Inline Validation Error */}
      {errorMessage && (
        <div
          role="alert"
          className="flex items-center gap-2 border-t border-red-500/20 bg-red-500/10 px-6 py-2.5 text-xs font-medium text-red-700 dark:text-red-300"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      {/* Modal Footer */}
      <div className="flex items-center justify-between gap-3 border-t border-black/[0.08] dark:border-[#242428] bg-white dark:bg-[#141416] px-6 py-4">
        <button
          type="button"
          onClick={handleDecline}
          disabled={isSubmitting}
          className="rounded-lg border border-black/15 dark:border-[#242428] bg-transparent px-4 py-2 text-xs font-medium text-[#334155] dark:text-zinc-300 hover:border-black/25 dark:hover:border-zinc-700 hover:bg-black/[0.04] dark:hover:bg-zinc-800/60 hover:text-[#0F1115] dark:hover:text-white transition-colors disabled:opacity-50 cursor-pointer"
        >
          Decline
        </button>
        <button
          type="button"
          onClick={handleAccept}
          disabled={isSubmitting}
          className="rounded-lg bg-[#0F1115] dark:bg-white px-4 py-2 text-xs font-semibold text-white dark:text-[#0B0B0C] hover:bg-[#1E293B] dark:hover:bg-zinc-200 transition-colors shadow-sm disabled:opacity-50 cursor-pointer"
        >
          {isSubmitting
            ? 'Approving...'
            : `Accept Transfer (${acceptedCount} ${acceptedCount === 1 ? 'file' : 'files'})`}
        </button>
      </div>
    </AccessibleModal>
  );
};
