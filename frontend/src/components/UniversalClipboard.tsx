import { serverUrl } from '../utils/serverUrl';
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { ExternalLink, Clock, Trash2 } from 'lucide-react';
import type { ClipboardItem } from '../hooks/useWebSocket';
import { M3ClipboardIcon, M3CopyIcon, M3CheckIcon, M3SendIcon } from './M3Icons';
import { DeviceOsIcon } from './DeviceOsIcon';
import { ConfirmModal } from './ConfirmModal';
import { ScrollableRegion } from './ScrollableRegion';
import { LinkifiedText } from './LinkifiedText';
import { copyToClipboard } from '../utils/clipboard';
import { getAuthHeaders } from '../utils/device';
import { tokenizeTextWithLinks } from '../utils/urlLinks';

interface ClipboardComposerProps {
  onSendClipboard: (text: string) => boolean;
  onPasteFiles?: (clipboardData: DataTransfer | null) => boolean;
  initialDraft?: string;
  onConsumeDraft?: () => void;
}

const ClipboardComposer: React.FC<ClipboardComposerProps> = ({
  onSendClipboard,
  onPasteFiles,
  initialDraft,
  onConsumeDraft,
}) => {
  const [inputText, setInputText] = useState(initialDraft || '');
  const [prevInitialDraft, setPrevInitialDraft] = useState(initialDraft);

  if (initialDraft !== prevInitialDraft) {
    setPrevInitialDraft(initialDraft);
    if (initialDraft) {
      setInputText(initialDraft);
    }
  }

  useEffect(() => {
    if (initialDraft) {
      onConsumeDraft?.();
    }
  }, [initialDraft, onConsumeDraft]);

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
          Universal Clipboard
        </h1>
        <span className="ab-kicker">Real-Time Sync</span>
      </div>

      <form onSubmit={handleSubmit} className="space-y-3">
        <textarea
          value={inputText}
          onChange={(e) => setInputText(e.target.value)}
          onPaste={(e) => {
            if (onPasteFiles?.(e.clipboardData)) {
              e.preventDefault();
              e.stopPropagation();
              e.nativeEvent.stopPropagation();
            }
          }}
          placeholder="Paste text, links, screenshots, or code snippets to sync..."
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
            ⌘ / Ctrl + Enter to sync
          </span>

          <button
            type="submit"
            disabled={!inputText.trim()}
            className="ab-btn ab-btn-primary ml-auto text-xs h-9 px-4"
          >
            <M3SendIcon className="w-3.5 h-3.5" />
            <span>Sync</span>
          </button>
        </div>
      </form>
    </div>
  );
};

interface ClipboardHistoryCardProps {
  item: ClipboardItem;
  isCopied: boolean;
  isHost: boolean;
  resolvedHostLabel: string;
  onCopyItem: (item: ClipboardItem) => void;
  onOpenRemoteMacUrl: (url: string) => void;
}

const ClipboardHistoryCard: React.FC<ClipboardHistoryCardProps> = React.memo(({
  item,
  isCopied,
  isHost,
  resolvedHostLabel,
  onCopyItem,
  onOpenRemoteMacUrl,
}) => {
  const { segments, primaryUrl } = useMemo(() => {
    const tokenized = tokenizeTextWithLinks(item.text);
    const firstLink = tokenized.find((segment) => segment.type === 'link');
    return {
      segments: tokenized,
      primaryUrl: firstLink ? { text: firstLink.text, href: firstLink.href } : null,
    };
  }, [item.text]);

  const formattedTime = useMemo(
    () => new Date(item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    [item.timestamp],
  );

  return (
    <motion.div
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
            {item.from}
          </span>
        </div>

        <span className="flex items-center gap-1 text-[11px] font-mono tabular-nums shrink-0" style={{ color: 'var(--text-tertiary)' }}>
          <Clock className="w-3 h-3" />
          {formattedTime}
        </span>
      </div>

      <ScrollableRegion
        role="group"
        aria-label={`Clipboard entry from ${item.from}`}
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

      <div className="flex items-center gap-2">
        <button onClick={() => onCopyItem(item)} className="ab-btn ab-btn-ghost h-8 px-3 text-xs">
          {isCopied ? (
            <>
              <M3CheckIcon className="w-3.5 h-3.5" style={{ color: 'var(--success)' }} />
              <span style={{ color: 'var(--success)' }}>Copied</span>
            </>
          ) : (
            <>
              <M3CopyIcon className="w-3.5 h-3.5" />
              <span>Copy</span>
            </>
          )}
        </button>

        {primaryUrl && (
          isHost ? (
            <button
              type="button"
              onClick={() => onOpenRemoteMacUrl(primaryUrl.href)}
              className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
              style={{ color: 'var(--accent)' }}
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Open on {resolvedHostLabel}</span>
            </button>
          ) : (
            <a
              href={primaryUrl.href}
              target="_blank"
              rel="noopener noreferrer"
              className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
              style={{ color: 'var(--accent)' }}
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Open</span>
            </a>
          )
        )}
      </div>
    </motion.div>
  );
});

ClipboardHistoryCard.displayName = 'ClipboardHistoryCard';

interface UniversalClipboardProps {
  items: ClipboardItem[];
  onSendClipboard: (text: string) => boolean;
  onPasteFiles?: (clipboardData: DataTransfer | null) => boolean;
  onClearClipboard?: () => Promise<boolean> | void;
  isMac: boolean;
  isWindows?: boolean;
  hostLabel?: string;
  isHost?: boolean;
  showToast: (msg: string) => void;
  initialDraft?: string;
  onConsumeDraft?: () => void;
}

export const UniversalClipboard: React.FC<UniversalClipboardProps> = ({
  items,
  onSendClipboard,
  onPasteFiles,
  onClearClipboard,
  isMac,
  isWindows = false,
  hostLabel,
  isHost = false,
  showToast,
  initialDraft,
  onConsumeDraft,
}) => {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [isConfirmOpen, setIsConfirmOpen] = useState(false);
  const copyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const canClearClipboard = Boolean(isHost);

  const [prevCanClearClipboard, setPrevCanClearClipboard] = useState(canClearClipboard);
  if (canClearClipboard !== prevCanClearClipboard) {
    setPrevCanClearClipboard(canClearClipboard);
    if (!canClearClipboard) {
      setIsConfirmOpen(false);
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
    const success = await copyToClipboard(item.text);
    if (success) {
      if (copyTimeoutRef.current !== null) {
        clearTimeout(copyTimeoutRef.current);
      }
      setCopiedId(item.id);
      showToast('Copied to clipboard');
      copyTimeoutRef.current = setTimeout(() => {
        copyTimeoutRef.current = null;
        setCopiedId(null);
      }, 2000);
    } else {
      showToast('Copy failed');
    }
  }, [showToast]);

  const handleOpenRemoteMacUrl = useCallback(async (url: string) => {
    try {
      const res = await fetch(serverUrl('/api/open-url'), {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ url }),
      });
      if (res.ok) {
        showToast(`Opened on ${resolvedHostLabel}`);
      } else if (res.status === 403) {
        const data = await res.json().catch(() => null);
        showToast(data?.error || `Only ${resolvedHostLabel} can open URLs in the host browser`);
      } else {
        showToast(`Failed to open on ${resolvedHostLabel}`);
      }
    } catch {
      showToast('Failed to trigger browser');
    }
  }, [resolvedHostLabel, showToast]);

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      {/* Composer */}
      <ClipboardComposer
        onSendClipboard={onSendClipboard}
        onPasteFiles={onPasteFiles}
        initialDraft={initialDraft}
        onConsumeDraft={onConsumeDraft}
      />

      {/* History Feed */}
      <div className="space-y-3">
        <div className="flex items-center justify-between px-1">
          <div className="flex items-baseline gap-2">
            <h2 className="font-display text-sm font-bold" style={{ color: 'var(--text-primary)' }}>
              History
            </h2>
            <span className="text-xs font-mono tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
              {items.length}
            </span>
          </div>

          {canClearClipboard && items.length > 0 && onClearClipboard && (
            <button
              onClick={() => setIsConfirmOpen(true)}
              className="apple-press p-1.5 rounded-lg ab-icon-btn-muted transition-colors"
              title="Clear history for everyone in the room"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          )}
        </div>

        {items.length === 0 ? (
          <div className="py-12 text-center rounded-2xl" style={{ border: '1px solid var(--border)' }}>
            <M3ClipboardIcon className="w-6 h-6 mx-auto mb-2.5" style={{ color: 'var(--text-tertiary)' }} />
            <p className="text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>
              Nothing synced yet
            </p>
            <p className="text-xs mt-1" style={{ color: 'var(--text-tertiary)' }}>
              Paste anything above to share across connected devices
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            <AnimatePresence>
              {items.map((item) => (
                <ClipboardHistoryCard
                  key={item.id}
                  item={item}
                  isCopied={copiedId === item.id}
                  isHost={isHost}
                  resolvedHostLabel={resolvedHostLabel}
                  onCopyItem={handleCopyItem}
                  onOpenRemoteMacUrl={handleOpenRemoteMacUrl}
                />
              ))}
            </AnimatePresence>
          </div>
        )}
      </div>

      <ConfirmModal
        isOpen={canClearClipboard && isConfirmOpen}
        title="Clear Clipboard History?"
        message="This will permanently clear all synced clipboard history for all connected devices in the room."
        confirmLabel="Clear All"
        onConfirm={() => {
          setIsConfirmOpen(false);
          if (canClearClipboard && onClearClipboard) void onClearClipboard();
        }}
        onClose={() => setIsConfirmOpen(false)}
      />
    </div>
  );
};
