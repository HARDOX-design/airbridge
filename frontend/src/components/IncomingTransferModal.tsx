import React, { useState, useId, useRef, useEffect } from 'react';
import {
  X,
  Folder,
  FolderOpen,
  Image as ImageIcon,
  FileText,
  Pencil,
  Check,
  AlertTriangle,
  Sparkles,
  RotateCcw,
} from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ScrollableRegion } from './ScrollableRegion';
import { ShortcutKeyBadge } from './ShortcutKeyBadge';
import { useTabList } from '../hooks/useTabList';
import { useTranslation } from '../i18n';
import { getAsyncActionControlState } from '../utils/aria';
import { formatByteCount } from '../utils/formatDuration';
import {
  buildCounterRenames,
  buildRandomRenames,
  validateCounterPrefix,
  type BatchRenameMode,
} from '../utils/incomingTransferBatchActions';
import {
  isEditableTarget,
  isLinkTarget,
  isNonAcceptButtonTarget,
  shouldIgnoreModalShortcutEvent,
} from '../utils/modalShortcutGuards';
import type {
  IncomingTransferReview,
  IncomingTransferReviewFile,
  PickVaultFolderResult,
  PreflightConflictAction,
  TransferReviewDecisionPayload,
  TransferReviewPreviewPayload,
  TransferReviewPreviewResult,
} from '../hooks/useWebSocket';

interface IncomingTransferModalProps {
  session: IncomingTransferReview;
  queueCount?: number;
  canPickFolder?: boolean;
  onPickFolder?: (initialPath?: string) => Promise<PickVaultFolderResult>;
  onPreview: (
    sessionId: string,
    payload: TransferReviewPreviewPayload
  ) => Promise<TransferReviewPreviewResult>;
  onRespond: (
    sessionId: string,
    decision: TransferReviewDecisionPayload
  ) => Promise<{ ok: boolean; status?: string; error?: string; errorCode?: string }>;
}

function isImagePath(filePath: string): boolean {
  return /\.(png|jpe?g|gif|webp|avif|bmp|heic|svg)$/i.test(filePath);
}

const BATCH_RENAME_MODES: readonly BatchRenameMode[] = ['counter', 'random'];

export const IncomingTransferModal: React.FC<IncomingTransferModalProps> = ({
  session,
  queueCount = 1,
  canPickFolder = true,
  onPickFolder,
  onPreview,
  onRespond,
}) => {
  const { t, translatePreflightError } = useTranslation();
  const titleId = useId();
  const browseFolderDescId = useId();
  const quickActionsPopoverId = useId();
  const counterPrefixInputId = useId();
  const counterPrefixErrorId = useId();
  const conflictOptions: Array<{ value: PreflightConflictAction; label: string }> = [
    { value: 'keep_both', label: t('incomingTransfer.keepBoth') },
    { value: 'replace', label: t('incomingTransfer.replace') },
    { value: 'skip', label: t('incomingTransfer.skip') },
  ];
  const [files, setFiles] = useState<IncomingTransferReviewFile[]>(() => session.files);
  const [collisionCount, setCollisionCount] = useState<number>(() => session.collisionCount);
  const [isRechecking, setIsRechecking] = useState(false);
  const [hasRechecked, setHasRechecked] = useState(false);
  const [isPickingFolder, setIsPickingFolder] = useState(false);
  const isPickingFolderRef = useRef(false);
  const [isEditingFolder, setIsEditingFolder] = useState(false);
  const [folderOverrideInput, setFolderOverrideInput] = useState(session.defaultDestinationDisplay);
  const [appliedFolderOverride, setAppliedFolderOverride] = useState<string | null>(null);
  const [previewDestinationDisplay, setPreviewDestinationDisplay] = useState<string | null>(null);
  const overrideFolderButtonRef = useRef<HTMLButtonElement | null>(null);
  const acceptButtonRef = useRef<HTMLButtonElement | null>(null);
  const restoreFolderFocusRef = useRef(false);

  const [renames, setRenames] = useState<Record<string, string>>({});
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameActionHandledRef = useRef(false);
  const previewSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const renameButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const restoreRenameFocusPathRef = useRef<string | null>(null);
  const skipRenameCommitOnBlurRef = useRef(false);

  const [isQuickActionsOpen, setIsQuickActionsOpen] = useState(false);
  const [batchMode, setBatchMode] = useState<BatchRenameMode>('counter');
  const [counterPrefix, setCounterPrefix] = useState('');
  const [counterZeroPad, setCounterZeroPad] = useState(true);
  const [counterSortAlphabetically, setCounterSortAlphabetically] = useState(false);
  const quickActionsButtonRef = useRef<HTMLButtonElement | null>(null);
  const quickActionsPopoverRef = useRef<HTMLDivElement | null>(null);
  const restoreQuickActionsFocusRef = useRef(false);

  const { getTabListProps, getTabProps, getTabPanelProps } = useTabList<BatchRenameMode>({
    tabs: BATCH_RENAME_MODES,
    activeTab: batchMode,
    onChange: setBatchMode,
    labelKey: 'incomingTransfer.quickActionsTabsAria',
    panelMode: 'per-tab',
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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

  const effectiveDisplayFolder =
    previewDestinationDisplay || appliedFolderOverride || session.defaultDestinationDisplay;
  const acceptedCount = files.filter(
    (f) => !(f.hasCollision && conflictActions[f.relativePath] === 'skip')
  ).length;
  const activeRenameCount = Object.keys(renames).length;
  const prefixValidation = validateCounterPrefix(counterPrefix);
  const isCounterApplyDisabled = isSubmitting || files.length === 0 || !prefixValidation.valid;
  const isRandomApplyDisabled = isSubmitting || files.length === 0;
  const collidingFiles = files.filter((f) => f.hasCollision);
  const activeBulkConflictAction: PreflightConflictAction | null =
    collidingFiles.length > 0
      ? (() => {
          const first = conflictActions[collidingFiles[0].relativePath] || 'keep_both';
          return collidingFiles.every(
            (f) => (conflictActions[f.relativePath] || 'keep_both') === first
          )
            ? first
            : null;
        })()
      : null;

  const runCollisionPreview = async (
    nextOverride: string | null,
    nextRenames: Record<string, string>
  ) => {
    const seq = ++previewSeqRef.current;
    setIsRechecking(true);
    const result = await onPreview(session.sessionId, {
      destinationOverride: nextOverride,
      renames: nextRenames,
    });
    if (!mountedRef.current || seq !== previewSeqRef.current) {
      return;
    }
    setIsRechecking(false);
    if (result.ok && Array.isArray(result.files)) {
      const updatedFiles = result.files;
      setFiles(updatedFiles);
      setCollisionCount(
        typeof result.collisionCount === 'number'
          ? result.collisionCount
          : updatedFiles.filter((f) => f.hasCollision).length
      );
      setHasRechecked(true);
      setPreviewDestinationDisplay(
        nextOverride ? (result.destinationDisplay || nextOverride) : null
      );
      setConflictActions((prev) => {
        const next: Record<string, PreflightConflictAction> = {};
        for (const file of updatedFiles) {
          if (file.hasCollision) {
            next[file.relativePath] = prev[file.relativePath] || 'keep_both';
          }
        }
        return next;
      });
      setErrorMessage('');
    } else if (!result.ok && result.error) {
      setHasRechecked(false);
      setPreviewDestinationDisplay(null);
      setErrorMessage(result.error);
    }
  };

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

  useEffect(() => {
    if (!isQuickActionsOpen && restoreQuickActionsFocusRef.current) {
      restoreQuickActionsFocusRef.current = false;
      quickActionsButtonRef.current?.focus();
    }
  }, [isQuickActionsOpen]);

  useEffect(() => {
    if (!isQuickActionsOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (
        quickActionsPopoverRef.current?.contains(target) ||
        quickActionsButtonRef.current?.contains(target)
      ) {
        return;
      }
      restoreQuickActionsFocusRef.current = false;
      setIsQuickActionsOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
    };
  }, [isQuickActionsOpen]);

  const startEditingName = (relativePath: string) => {
    const currentDisplay = renames[relativePath] || relativePath;
    renameActionHandledRef.current = false;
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
    if (renameActionHandledRef.current) return;
    renameActionHandledRef.current = true;
    const trimmed = editDraft.trim();
    const prevValue = renames[originalRelPath];
    let nextRenames = renames;
    let changed = false;

    if (!trimmed || trimmed === originalRelPath) {
      if (originalRelPath in renames) {
        nextRenames = { ...renames };
        delete nextRenames[originalRelPath];
        changed = true;
      }
    } else if (prevValue !== trimmed) {
      nextRenames = { ...renames, [originalRelPath]: trimmed };
      changed = true;
    }

    if (changed) {
      setRenames(nextRenames);
    }
    setEditingPath(null);
    setEditDraft('');

    if (changed) {
      void runCollisionPreview(appliedFolderOverride, nextRenames);
    }
  };

  const cancelInlineRename = (relativePath?: string) => {
    renameActionHandledRef.current = true;
    skipRenameCommitOnBlurRef.current = true;
    restoreRenameFocusPathRef.current = relativePath ?? null;
    setEditingPath(null);
    setEditDraft('');
  };

  const closeQuickActions = (restoreFocus: boolean) => {
    restoreQuickActionsFocusRef.current = restoreFocus;
    setIsQuickActionsOpen(false);
  };

  const handleToggleQuickActions = () => {
    if (editingPath !== null) {
      cancelInlineRename();
    }
    if (isQuickActionsOpen) {
      closeQuickActions(false);
    } else {
      restoreQuickActionsFocusRef.current = false;
      setIsQuickActionsOpen(true);
    }
  };

  const handleApplyBatchRename = () => {
    if (isSubmitting || files.length === 0) return;
    if (batchMode === 'counter' && !prefixValidation.valid) return;
    if (editingPath !== null) {
      cancelInlineRename();
    }
    const nextRenames =
      batchMode === 'counter'
        ? buildCounterRenames(files, {
            prefix: counterPrefix,
            zeroPad: counterZeroPad,
            sortAlphabetically: counterSortAlphabetically,
          })
        : buildRandomRenames(files);
    setRenames(nextRenames);
    closeQuickActions(true);
    void runCollisionPreview(appliedFolderOverride, nextRenames);
  };

  const handleResetAllRenames = () => {
    if (isSubmitting) return;
    if (editingPath !== null) {
      cancelInlineRename();
    }
    if (isQuickActionsOpen) {
      closeQuickActions(false);
    }
    if (Object.keys(renames).length === 0) return;
    const cleared: Record<string, string> = {};
    setRenames(cleared);
    void runCollisionPreview(appliedFolderOverride, cleared);
  };

  const handleBulkConflictAction = (nextAction: PreflightConflictAction) => {
    if (isSubmitting) return;
    setConflictActions((prev) => {
      const next: Record<string, PreflightConflictAction> = { ...prev };
      for (const file of files) {
        if (file.hasCollision) {
          next[file.relativePath] = nextAction;
        }
      }
      return next;
    });
  };

  const handleApplyFolderOverride = () => {
    const trimmed = folderOverrideInput.trim();
    const nextOverride =
      !trimmed || trimmed === session.defaultDestinationDisplay ? null : trimmed;
    setAppliedFolderOverride(nextOverride);
    if (!nextOverride) {
      setPreviewDestinationDisplay(null);
    }
    setErrorMessage('');
    setIsEditingFolder(false);
    void runCollisionPreview(nextOverride, renames);
  };

  const showBrowseFolder = Boolean(onPickFolder) && canPickFolder !== false;
  const browseButtonState = getAsyncActionControlState(isSubmitting, isPickingFolder);

  const handleBrowseFolder = async () => {
    if (!onPickFolder || !browseButtonState.isInteractive || isPickingFolderRef.current) return;
    isPickingFolderRef.current = true;
    setIsPickingFolder(true);
    try {
      const result = await onPickFolder(effectiveDisplayFolder);
      if (!mountedRef.current) return;
      if (result.ok && !result.cancelled && result.path) {
        const picked = result.path.trim();
        const nextOverride =
          !picked || picked === session.defaultDestinationDisplay ? null : picked;
        setFolderOverrideInput(picked || session.defaultDestinationDisplay);
        setAppliedFolderOverride(nextOverride);
        if (!nextOverride) {
          setPreviewDestinationDisplay(null);
        }
        setErrorMessage('');
        setIsEditingFolder(false);
        void runCollisionPreview(nextOverride, renames);
      } else if (!result.ok && result.error) {
        setErrorMessage(result.error);
      }
    } finally {
      isPickingFolderRef.current = false;
      if (mountedRef.current) {
        setIsPickingFolder(false);
      }
    }
  };

  const handleUseDefaultFolder = () => {
    setAppliedFolderOverride(null);
    setPreviewDestinationDisplay(null);
    setFolderOverrideInput(session.defaultDestinationDisplay);
    setErrorMessage('');
    setIsEditingFolder(false);
    void runCollisionPreview(null, renames);
  };

  const handleDecline = async () => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    setErrorMessage('');
    try {
      const result = await onRespond(session.sessionId, { approved: false });
      if (!result.ok && (result.errorCode || result.error)) {
        setErrorMessage(translatePreflightError(result.errorCode, result.error));
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleAccept = async () => {
    if (isSubmitting || acceptedCount === 0) return;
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
      if (!result.ok && (result.errorCode || result.error)) {
        setErrorMessage(translatePreflightError(result.errorCode, result.error));
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDeclineRef = useRef(handleDecline);
  const handleAcceptRef = useRef(handleAccept);

  useEffect(() => {
    handleDeclineRef.current = handleDecline;
    handleAcceptRef.current = handleAccept;
  });

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (shouldIgnoreModalShortcutEvent(e)) return;
      if (isSubmitting) return;

      if (isQuickActionsOpen) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          restoreQuickActionsFocusRef.current = true;
          setIsQuickActionsOpen(false);
        }
        return;
      }

      if (isEditingFolder || editingPath !== null) return;
      if (isEditableTarget(e.target)) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        void handleDeclineRef.current();
        return;
      }

      if (e.key === 'Enter') {
        if (acceptedCount === 0) return;
        if (
          isLinkTarget(e.target) ||
          isNonAcceptButtonTarget(e.target, acceptButtonRef.current)
        ) {
          return;
        }
        e.preventDefault();
        void handleAcceptRef.current();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [acceptedCount, editingPath, isEditingFolder, isQuickActionsOpen, isSubmitting]);

  return (
    <AccessibleModal
      isOpen={true}
      onClose={handleDecline}
      dismissible={false}
      initialFocusRef={acceptButtonRef}
      role="dialog"
      ariaLabelledBy={titleId}
      barePanel={true}
      backdropClassName="bg-black/65 backdrop-blur-sm"
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-x-hidden overflow-y-auto"
      className="w-full max-w-2xl overflow-hidden rounded-2xl bg-ab-surface border border-black/10 dark:border-[#242428] shadow-[0_24px_60px_rgba(0,0,0,0.45)] dark:shadow-[0_24px_60px_rgba(0,0,0,0.85)]"
    >
      {/* Modal Header */}
      <div className="flex items-start justify-between gap-4 border-b border-black/[0.08] dark:border-[#242428] px-6 py-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <h2
              id={titleId}
              className="text-base font-semibold tracking-tight text-[#0F1115] dark:text-white truncate"
            >
              {t('incomingTransfer.fromSender', { sender: session.sender })}
            </h2>
            {queueCount > 1 && (
              <span className="inline-flex shrink-0 items-center rounded-full bg-blue-500/10 border border-blue-500/25 px-2 py-0.5 text-[11px] font-medium text-blue-700 dark:text-blue-300">
                <span aria-hidden="true">1 / {queueCount}</span>
                <span className="sr-only">
                  {t('incomingTransfer.queuedForReviewAria', { count: queueCount })}
                </span>
              </span>
            )}
          </div>
          <div className="mt-0.5 font-mono text-xs text-[#64748B] dark:text-zinc-400">
            {t('incomingTransfer.fileCountSummary', { count: files.length, size: formatByteCount(session.totalBytes) })}
            <LiveStatusRegion
              politeness="polite"
              active={isRechecking || collisionCount > 0 || hasRechecked}
              data-testid="incoming-transfer-conflict-status"
              className="inline"
            >
              {isRechecking ? (
                ` · ${t('incomingTransfer.checkingConflicts')}`
              ) : collisionCount > 0 ? (
                ` · ${t('incomingTransfer.collisionWarning', { count: collisionCount })}`
              ) : hasRechecked ? (
                <span className="sr-only">{t('incomingTransfer.readyStatus')}</span>
              ) : null}
            </LiveStatusRegion>
          </div>
        </div>
        <button
          type="button"
          onClick={handleDecline}
          disabled={isSubmitting}
          aria-label={t('common.close')}
          className="group flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[#64748B] dark:text-zinc-400 hover:bg-black/[0.05] dark:hover:bg-zinc-800 hover:text-[#0F1115] dark:hover:text-zinc-200 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
        >
          <X className="h-4 w-4 transition-transform duration-200 group-hover:rotate-90" aria-hidden="true" />
        </button>
      </div>

      {/* Session Save Folder Row */}
      <div className="border-b border-black/[0.08] dark:border-[#242428] bg-black/[0.015] dark:bg-white/[0.015] px-6 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <p className="text-xs font-medium text-[#475569] dark:text-zinc-400">
              {t('incomingTransfer.saveDestination')}
            </p>
            {isEditingFolder ? (
              <div className="mt-1.5 flex items-center gap-2">
                <input
                  type="text"
                  aria-label={t('incomingTransfer.folderOverrideLabel')}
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
                  placeholder={t('incomingTransfer.destinationPlaceholder')}
                  className="ab-input h-8 px-2.5 py-1 rounded-md font-mono text-xs"
                />
                <button
                  type="button"
                  onClick={handleApplyFolderOverride}
                  aria-label={t('common.apply')}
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
            <p className="mt-1 font-mono text-[11px] text-ab-textTertiary truncate">
              {session.defaultDestinationDisplay}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {showBrowseFolder && (
              <>
                <button
                  type="button"
                  onClick={() => void handleBrowseFolder()}
                  disabled={browseButtonState.disabled}
                  aria-disabled={browseButtonState['aria-disabled']}
                  aria-busy={browseButtonState['aria-busy']}
                  aria-describedby={browseFolderDescId}
                  className={`inline-flex items-center gap-1.5 shrink-0 rounded-lg border border-black/10 dark:border-[#242428] bg-transparent px-3 py-1.5 text-xs font-medium text-[#334155] dark:text-zinc-300 hover:border-black/20 dark:hover:border-zinc-700 hover:bg-black/[0.04] dark:hover:bg-zinc-800/60 hover:text-[#0F1115] dark:hover:text-white transition-colors disabled:opacity-50 ${
                    browseButtonState.isBusyOnly ? 'opacity-50 cursor-progress' : 'cursor-pointer'
                  }`}
                >
                  <FolderOpen className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    {isPickingFolder
                      ? t('incomingTransfer.browsingFolder')
                      : t('incomingTransfer.browseFolder')}
                  </span>
                </button>
                <span id={browseFolderDescId} className="sr-only">
                  {t('incomingTransfer.browseFolderAria')}
                </span>
              </>
            )}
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
                {t('incomingTransfer.changeDestination')}
              </button>
            ) : (
              <button
                type="button"
                onClick={handleUseDefaultFolder}
                className="shrink-0 rounded-lg border border-black/10 dark:border-[#242428] bg-transparent px-3 py-1.5 text-xs font-medium text-[#475569] dark:text-zinc-400 hover:bg-black/[0.04] dark:hover:bg-zinc-800/60 transition-colors cursor-pointer"
              >
                {t('common.reset')}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Batch Quick Actions & Bulk Conflict Toolbar */}
      <div className="border-b border-black/[0.08] dark:border-[#242428] bg-black/[0.01] dark:bg-white/[0.01] px-6 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <button
              ref={quickActionsButtonRef}
              type="button"
              disabled={isSubmitting || files.length === 0}
              aria-expanded={isQuickActionsOpen}
              aria-haspopup="dialog"
              aria-controls={quickActionsPopoverId}
              onMouseDown={() => {
                if (editingPath !== null) {
                  skipRenameCommitOnBlurRef.current = true;
                }
              }}
              onClick={handleToggleQuickActions}
              className={`inline-flex min-h-[28px] items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50 cursor-pointer ${
                isQuickActionsOpen
                  ? 'border-[#0071E3]/40 bg-[#0071E3]/10 text-[#0055B3] dark:border-blue-400/40 dark:bg-blue-500/15 dark:text-blue-300'
                  : 'border-black/10 dark:border-[#242428] bg-transparent text-[#334155] dark:text-zinc-300 hover:border-black/20 dark:hover:border-zinc-700 hover:bg-black/[0.04] dark:hover:bg-zinc-800/60 hover:text-[#0F1115] dark:hover:text-white'
              }`}
            >
              <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{t('incomingTransfer.quickActions')}</span>
            </button>

            {activeRenameCount > 0 && (
              <button
                type="button"
                disabled={isSubmitting}
                onMouseDown={() => {
                  if (editingPath !== null) {
                    skipRenameCommitOnBlurRef.current = true;
                  }
                }}
                onClick={handleResetAllRenames}
                className="inline-flex min-h-[28px] items-center gap-1.5 rounded-lg border border-black/10 dark:border-[#242428] bg-transparent px-2.5 py-1 text-xs font-medium text-[#334155] dark:text-zinc-300 hover:border-black/20 dark:hover:border-zinc-700 hover:bg-black/[0.04] dark:hover:bg-zinc-800/60 hover:text-[#0F1115] dark:hover:text-white transition-colors disabled:opacity-50 cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{t('incomingTransfer.resetAllRenames')}</span>
              </button>
            )}
          </div>

          {collisionCount > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-medium text-[#475569] dark:text-zinc-400">
                {t('incomingTransfer.applyToAllConflicts')}
              </span>
              <div
                className="inline-flex items-center rounded-lg bg-[#F1F5F9] dark:bg-[#0B0B0C] border border-black/10 dark:border-[#242428] p-0.5"
                role="group"
                aria-label={t('incomingTransfer.applyToAllConflicts')}
              >
                {conflictOptions.map((opt) => {
                  const active = activeBulkConflictAction === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      disabled={isSubmitting}
                      aria-pressed={active}
                      onClick={() => handleBulkConflictAction(opt.value)}
                      className={`min-h-[24px] rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors disabled:opacity-50 cursor-pointer ${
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
            </div>
          )}
        </div>

        {isQuickActionsOpen && (
          <div
            id={quickActionsPopoverId}
            ref={quickActionsPopoverRef}
            role="dialog"
            aria-label={t('incomingTransfer.quickActions')}
            className="mt-2.5 rounded-xl border border-black/10 dark:border-[#242428] bg-white dark:bg-[#141418] p-3.5 shadow-lg"
          >
            <div
              {...getTabListProps()}
              className="inline-flex items-center rounded-lg bg-[#F1F5F9] dark:bg-[#0B0B0C] border border-black/10 dark:border-[#242428] p-0.5"
            >
              <button
                {...getTabProps('counter')}
                className={`min-h-[28px] rounded-md px-3 py-1 text-xs font-medium transition-colors cursor-pointer ${
                  batchMode === 'counter'
                    ? 'bg-white dark:bg-[#1C1C20] text-[#0F1115] dark:text-white shadow-sm'
                    : 'text-[#475569] dark:text-zinc-400 hover:text-[#0F1115] dark:hover:text-zinc-200'
                }`}
              >
                {t('incomingTransfer.batchModeCounter')}
              </button>
              <button
                {...getTabProps('random')}
                className={`min-h-[28px] rounded-md px-3 py-1 text-xs font-medium transition-colors cursor-pointer ${
                  batchMode === 'random'
                    ? 'bg-white dark:bg-[#1C1C20] text-[#0F1115] dark:text-white shadow-sm'
                    : 'text-[#475569] dark:text-zinc-400 hover:text-[#0F1115] dark:hover:text-zinc-200'
                }`}
              >
                {t('incomingTransfer.batchModeRandom')}
              </button>
            </div>

            {batchMode === 'counter' ? (
              <div {...getTabPanelProps('counter')} className="mt-3 space-y-3">
                <div>
                  <label
                    htmlFor={counterPrefixInputId}
                    className="block text-xs font-medium text-[#334155] dark:text-zinc-300"
                  >
                    {t('incomingTransfer.counterPrefix')}
                  </label>
                  <input
                    id={counterPrefixInputId}
                    type="text"
                    value={counterPrefix}
                    onChange={(e) => setCounterPrefix(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !isCounterApplyDisabled) {
                        e.preventDefault();
                        handleApplyBatchRename();
                      }
                    }}
                    placeholder={t('incomingTransfer.counterPrefixPlaceholder')}
                    aria-invalid={!prefixValidation.valid}
                    aria-describedby={!prefixValidation.valid ? counterPrefixErrorId : undefined}
                    className="ab-input mt-1 h-8 w-full px-2.5 py-1 rounded-md font-mono text-xs"
                  />
                  {!prefixValidation.valid && (
                    <p
                      id={counterPrefixErrorId}
                      role="alert"
                      className="mt-1 text-[11px] font-medium text-red-700 dark:text-red-300"
                    >
                      {t('incomingTransfer.counterPrefixInvalid')}
                    </p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-4">
                  <label className="inline-flex min-h-[24px] items-center gap-2 text-xs text-[#334155] dark:text-zinc-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={counterZeroPad}
                      onChange={(e) => setCounterZeroPad(e.target.checked)}
                      className="h-4 w-4 rounded border-black/20 dark:border-zinc-700 accent-[#0071E3] cursor-pointer"
                    />
                    <span>{t('incomingTransfer.counterZeroPad')}</span>
                  </label>
                  <label className="inline-flex min-h-[24px] items-center gap-2 text-xs text-[#334155] dark:text-zinc-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={counterSortAlphabetically}
                      onChange={(e) => setCounterSortAlphabetically(e.target.checked)}
                      className="h-4 w-4 rounded border-black/20 dark:border-zinc-700 accent-[#0071E3] cursor-pointer"
                    />
                    <span>{t('incomingTransfer.counterSortAlphabetically')}</span>
                  </label>
                </div>

                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={isCounterApplyDisabled}
                    onClick={handleApplyBatchRename}
                    className="inline-flex min-h-[28px] items-center rounded-lg bg-[#0F1115] dark:bg-white px-3 py-1.5 text-xs font-semibold text-white dark:text-[#0B0B0C] hover:bg-[#1E293B] dark:hover:bg-zinc-200 transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                  >
                    {t('incomingTransfer.applyBatchRename')}
                  </button>
                </div>
              </div>
            ) : (
              <div {...getTabPanelProps('random')} className="mt-3 space-y-3">
                <p className="text-xs text-[#475569] dark:text-zinc-400">
                  {t('incomingTransfer.randomRenameDescription')}
                </p>
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={isRandomApplyDisabled}
                    onClick={handleApplyBatchRename}
                    className="inline-flex min-h-[28px] items-center rounded-lg bg-[#0F1115] dark:bg-white px-3 py-1.5 text-xs font-semibold text-white dark:text-[#0B0B0C] hover:bg-[#1E293B] dark:hover:bg-zinc-200 transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                  >
                    {t('incomingTransfer.applyBatchRename')}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Incoming Files List */}
      <ScrollableRegion
        role="region"
        aria-label={t('incomingTransfer.filesRegionAria')}
        className="max-h-[45vh] overflow-y-auto divide-y divide-black/[0.08] dark:divide-[#242428]"
      >
        {files.map((file) => {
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
                        aria-label={t('incomingTransfer.editFilenameAria', { path: file.relativePath })}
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
                        className="ab-input h-8 max-w-xs px-2.5 py-1 rounded-md text-sm font-medium"
                      />
                    </div>
                  ) : (
                    <div className="flex items-center gap-2">
                      <p className="truncate text-sm font-medium text-[#0F1115] dark:text-zinc-100">
                        {displayPath}
                      </p>
                      {file.hasCollision && (
                        <span className="inline-flex shrink-0 items-center rounded-full ab-badge-warning px-2 py-0.5 text-[10px] font-medium">
                          {t('incomingTransfer.conflictBadge')}
                        </span>
                      )}
                    </div>
                  )}

                  <p className="mt-0.5 font-mono text-xs text-ab-textTertiary truncate">
                    {renamedPath ? `${file.relativePath} · ${formatByteCount(file.size)}` : formatByteCount(file.size)}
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
                    aria-label={`${t('common.rename')} ${displayPath}`}
                    title={t('incomingTransfer.renameFile')}
                    className="flex h-7 w-7 items-center justify-center rounded-lg text-[#64748B] dark:text-zinc-400 hover:bg-black/[0.06] dark:hover:bg-zinc-800 hover:text-[#0F1115] dark:hover:text-zinc-200 transition-colors cursor-pointer"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>

                  {file.hasCollision ? (
                    <div
                      className="inline-flex items-center rounded-lg bg-[#F1F5F9] dark:bg-[#0B0B0C] border border-black/10 dark:border-[#242428] p-0.5"
                      role="group"
                      aria-label={file.relativePath}
                    >
                      {conflictOptions.map((opt) => {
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
                      {t('incomingTransfer.readyStatus')}
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </ScrollableRegion>

      {/* Inline Validation Error */}
      <LiveStatusRegion
        politeness="assertive"
        active={Boolean(errorMessage)}
        data-testid="incoming-transfer-error"
        className="flex items-center gap-2 border-t border-red-500/20 bg-red-500/10 px-6 py-2.5 text-xs font-medium text-red-700 dark:text-red-300"
      >
        <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>{errorMessage}</span>
      </LiveStatusRegion>

      {/* Modal Footer */}
      <div className="flex items-center justify-between gap-3 border-t border-black/[0.08] dark:border-[#242428] bg-ab-surface px-6 py-4">
        <button
          type="button"
          onClick={handleDecline}
          disabled={isSubmitting}
          aria-keyshortcuts="Escape"
          className="inline-flex items-center gap-2 rounded-lg border border-black/15 dark:border-[#242428] bg-transparent px-4 py-2 text-xs font-medium text-[#334155] dark:text-zinc-300 hover:border-black/25 dark:hover:border-zinc-700 hover:bg-black/[0.04] dark:hover:bg-zinc-800/60 hover:text-[#0F1115] dark:hover:text-white transition-colors disabled:opacity-50 cursor-pointer"
        >
          <span>{t('incomingTransfer.decline')}</span>
          <ShortcutKeyBadge className="border-black/15 dark:border-white/20 bg-black/[0.04] dark:bg-white/[0.08]">
            Esc
          </ShortcutKeyBadge>
        </button>
        <button
          ref={acceptButtonRef}
          type="button"
          onClick={handleAccept}
          disabled={isSubmitting || acceptedCount === 0}
          aria-keyshortcuts="Enter"
          className="inline-flex items-center gap-2 rounded-lg bg-[#0F1115] dark:bg-white px-4 py-2 text-xs font-semibold text-white dark:text-[#0B0B0C] hover:bg-[#1E293B] dark:hover:bg-zinc-200 transition-colors shadow-sm disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
        >
          <span>
            {isSubmitting
              ? t('incomingTransfer.submitting')
              : t('incomingTransfer.accept', { count: acceptedCount })}
          </span>
          {!isSubmitting && (
            <ShortcutKeyBadge className="border-white/25 dark:border-black/20 bg-white/15 dark:bg-black/10">
              Enter
            </ShortcutKeyBadge>
          )}
        </button>
      </div>
    </AccessibleModal>
  );
};
