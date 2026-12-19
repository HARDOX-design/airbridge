import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { X, Copy, Check, Info, Link2, Inbox, RefreshCw } from 'lucide-react';
import type { ServerInfo } from '../hooks/useWebSocket';
import { formatShareCountdown, type ShareLinkRecord } from '../hooks/useShareLinks';
import { M3DocumentIcon, M3FolderIcon } from './M3Icons';
import { copyToClipboard } from '../utils/clipboard';
import { serverOrigin } from '../utils/serverUrl';

interface ActiveLinksDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  links: ShareLinkRecord[];
  serverInfo?: ServerInfo | null;
  onEditLink: (link: ShareLinkRecord) => void;
  onRevokeLink: (id: string) => Promise<boolean>;
  onDecideRequest?: (
    linkId: string,
    requestId: string,
    decision: 'accept' | 'decline'
  ) => Promise<boolean>;
  decidingRequestId?: string | null;
  showToast?: (msg: string) => void;
}

export const ActiveLinksDrawer: React.FC<ActiveLinksDrawerProps> = ({
  isOpen,
  onClose,
  links,
  serverInfo,
  onEditLink,
  onRevokeLink,
  onDecideRequest,
  decidingRequestId = null,
  showToast,
}) => {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [localDecidingRequestId, setLocalDecidingRequestId] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    const tick = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      clearInterval(tick);
    };
  }, [isOpen, onClose]);

  const baseOrigin = serverInfo
    ? `http://${serverInfo.primaryIp}:${serverInfo.port}`
    : typeof window !== 'undefined'
      ? serverOrigin()
      : '';

  const activeLinks = links.filter((item) => !item.revoked && item.expiresAt > nowMs);

  const handleCopyUrl = async (item: ShareLinkRecord) => {
    const fullUrl = `${baseOrigin}${item.sharePath}`;
    const ok = await copyToClipboard(fullUrl);
    if (ok) {
      setCopiedId(item.id);
      showToast?.('Share link copied');
      setTimeout(() => {
        setCopiedId((curr) => (curr === item.id ? null : curr));
      }, 1600);
    }
  };

  const handleRevoke = async (item: ShareLinkRecord) => {
    setRevokingId(item.id);
    try {
      const ok = await onRevokeLink(item.id);
      if (ok) {
        showToast?.(`Revoked share link for ${item.name}`);
      } else {
        showToast?.('Could not revoke share link');
      }
    } finally {
      setRevokingId((curr) => (curr === item.id ? null : curr));
    }
  };

  const handleRequestDecision = async (
    linkId: string,
    requestId: string,
    decision: 'accept' | 'decline'
  ) => {
    if (!onDecideRequest) return;
    setLocalDecidingRequestId(requestId);
    try {
      await onDecideRequest(linkId, requestId, decision);
    } finally {
      setLocalDecidingRequestId((curr) => (curr === requestId ? null : curr));
    }
  };

  const drawerContent = (
    <AnimatePresence>
      {isOpen && (
        <div className="fixed inset-0 z-[70] flex justify-end">
          {/* Backdrop */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            onClick={onClose}
            aria-hidden="true"
            className="fixed inset-0 bg-black/25 dark:bg-black/50 backdrop-blur-[2px]"
          />

          {/* Slide-over Drawer Panel */}
          <motion.aside
            role="dialog"
            aria-modal="true"
            aria-label="Active share links"
            initial={{ x: '100%' }}
            animate={{ x: 0 }}
            exit={{ x: '100%' }}
            transition={{ type: 'spring', stiffness: 420, damping: 38 }}
            className="relative z-10 w-full max-w-[380px] sm:w-[400px] h-full flex flex-col justify-between shadow-2xl overflow-hidden"
            style={{
              background: 'var(--surface)',
              borderLeft: '1px solid var(--border)',
              color: 'var(--text-primary)',
            }}
          >
            {/* Header + Scrollable Link Cards */}
            <div className="flex-1 overflow-y-auto p-5 sm:p-6">
              <div className="flex items-start justify-between gap-3 mb-5">
                <div>
                  <h2
                    className="font-display text-base font-semibold tracking-tight"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    Active Links ({activeLinks.length})
                  </h2>
                  <div className="flex items-center gap-1.5 mt-1">
                    <span className="w-2 h-2 rounded-full bg-emerald-500" aria-hidden="true" />
                    <span
                      className="text-xs font-medium"
                      style={{ color: 'var(--status-success-text)' }}
                    >
                      Live sync
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="Close Active Links drawer"
                  className="apple-press w-8 h-8 rounded-lg flex items-center justify-center transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {activeLinks.length === 0 ? (
                <div
                  className="rounded-xl p-6 text-center flex flex-col items-center gap-2.5"
                  style={{
                    background: 'var(--surface-alt)',
                    border: '1px solid var(--border)',
                  }}
                >
                  <div
                    className="w-10 h-10 rounded-xl flex items-center justify-center"
                    style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
                  >
                    <Link2 className="w-5 h-5" style={{ color: 'var(--text-tertiary)' }} />
                  </div>
                  <p className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                    No active share links
                  </p>
                  <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                    Click the link icon on any file or folder in the vault to configure and create a share link.
                  </p>
                </div>
              ) : (
                <div className="space-y-3.5">
                  {activeLinks.map((item) => {
                    const isCopied = copiedId === item.id;
                    const isRevoking = revokingId === item.id;
                    const isReceive = item.mode === 'receive';
                    const countdown = formatShareCountdown(item.expiresAt, nowMs);
                    const countValue = isReceive ? item.uploadCount : item.downloadCount;
                    const countLabel = isReceive
                      ? countValue === 1
                        ? 'upload'
                        : 'uploads'
                      : countValue === 1
                        ? 'download'
                        : 'downloads';
                    const pendingRequests = (item.pendingRequests || []).filter(
                      (req) => (!req.status || req.status === 'pending') && req.expiresAt > nowMs
                    );

                    return (
                      <article
                        key={item.id}
                        className="rounded-xl p-4 transition-colors space-y-3"
                        style={{
                          background: 'var(--surface)',
                          border: '1px solid var(--border)',
                        }}
                      >
                        <div className="flex items-start gap-3 min-w-0">
                          <div
                            className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0"
                            style={
                              isReceive
                                ? {
                                    background: 'rgba(16, 185, 129, 0.12)',
                                    border: '1px solid rgba(16, 185, 129, 0.25)',
                                    color: 'var(--status-success-text)',
                                  }
                                : {
                                    background: 'var(--accent-soft)',
                                    border: '1px solid var(--border)',
                                  }
                            }
                          >
                            {isReceive ? (
                              <Inbox className="w-4 h-4" aria-hidden="true" />
                            ) : item.isDirectory ? (
                              <M3FolderIcon className="w-4 h-4 text-amber-500 shrink-0" />
                            ) : (
                              <M3DocumentIcon
                                className="w-4 h-4 shrink-0"
                                style={{ color: 'var(--accent)' }}
                              />
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 min-w-0">
                              <h3
                                className="text-sm font-semibold truncate"
                                style={{ color: 'var(--text-primary)' }}
                                title={isReceive ? item.name : item.path}
                              >
                                {item.name}
                              </h3>
                              {isReceive && (
                                <span
                                  className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold shrink-0"
                                  style={{
                                    background: 'rgba(16, 185, 129, 0.12)',
                                    border: '1px solid rgba(16, 185, 129, 0.25)',
                                    color: 'var(--status-success-text)',
                                  }}
                                >
                                  Receive
                                </span>
                              )}
                            </div>

                            <p
                              className="text-xs leading-relaxed mt-0.5"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              Expires in{' '}
                              <span
                                className="font-mono tabular-nums font-medium"
                                style={{ color: 'var(--text-primary)' }}
                              >
                                {countdown}
                              </span>
                              {item.requirePin ? ' · 4-digit PIN' : ''}
                              {item.singleUse ? ' · Single-use' : ''}
                              {' · '}
                              <span
                                className="font-mono tabular-nums font-medium"
                                style={{ color: 'var(--text-primary)' }}
                              >
                                {countValue}
                              </span>{' '}
                              {countLabel}
                            </p>
                          </div>
                        </div>

                        {pendingRequests.length > 0 && (
                          <div className="space-y-2" aria-label={`Pending requests for ${item.name}`}>
                            {pendingRequests.map((reqItem) => {
                              const isDeciding =
                                decidingRequestId === reqItem.id || localDecidingRequestId === reqItem.id;
                              const requestLabel =
                                reqItem.summary?.trim() ||
                                (reqItem.action === 'upload' ? 'Upload request' : 'Download request');
                              return (
                                <div
                                  key={reqItem.id}
                                  className="rounded-xl p-3 space-y-2.5"
                                  style={{
                                    background: 'rgba(245, 158, 11, 0.10)',
                                    border: '1px solid rgba(245, 158, 11, 0.28)',
                                  }}
                                >
                                  <div
                                    className="flex items-center gap-2 text-xs font-medium min-w-0"
                                    style={{ color: 'var(--status-warning-text)' }}
                                  >
                                    <span
                                      className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0"
                                      aria-hidden="true"
                                    />
                                    <span className="truncate">
                                      {reqItem.deviceLabel} · {requestLabel}
                                    </span>
                                  </div>
                                  {onDecideRequest && (
                                    <div className="grid grid-cols-2 gap-2">
                                      <button
                                        type="button"
                                        disabled={isDeciding}
                                        onClick={() =>
                                          void handleRequestDecision(item.id, reqItem.id, 'accept')
                                        }
                                        className="ab-btn ab-btn-success w-full h-8 text-xs"
                                      >
                                        {isDeciding && (
                                          <RefreshCw
                                            className="w-3 h-3 animate-spin"
                                            aria-hidden="true"
                                          />
                                        )}
                                        <span>Accept</span>
                                      </button>
                                      <button
                                        type="button"
                                        disabled={isDeciding}
                                        onClick={() =>
                                          void handleRequestDecision(item.id, reqItem.id, 'decline')
                                        }
                                        className="apple-press w-full h-8 rounded-lg text-xs font-semibold transition-colors disabled:opacity-50 hover:bg-rose-500/20"
                                        style={{
                                          background: 'rgba(225, 29, 72, 0.12)',
                                          border: '1px solid rgba(225, 29, 72, 0.28)',
                                          color: 'var(--status-danger-text)',
                                        }}
                                      >
                                        Decline
                                      </button>
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}

                        <div
                          className="flex items-center gap-2 pt-2.5"
                          style={{ borderTop: '1px solid var(--border)' }}
                        >
                          <button
                            type="button"
                            onClick={() => void handleCopyUrl(item)}
                            className="apple-press flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
                            style={{
                              background: 'var(--surface-alt)',
                              border: '1px solid var(--border)',
                              color: 'var(--text-primary)',
                            }}
                          >
                            {isCopied ? (
                              <>
                                <Check className="w-3.5 h-3.5" />
                                <span>Copied</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3.5 h-3.5" />
                                <span>Copy URL</span>
                              </>
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => onEditLink(item)}
                            className="apple-press px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
                            style={{
                              background: 'var(--surface-alt)',
                              border: '1px solid var(--border)',
                              color: 'var(--text-primary)',
                            }}
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            disabled={isRevoking}
                            onClick={() => void handleRevoke(item)}
                            className="apple-press px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors hover:bg-rose-500/10 disabled:opacity-50"
                            style={{ color: 'var(--status-danger-text)' }}
                          >
                            {isRevoking ? 'Revoking…' : 'Revoke'}
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Bottom Helper Note */}
            <div className="p-5 sm:p-6 pt-0">
              <div
                className="rounded-lg p-3 flex items-start gap-2.5"
                style={{
                  background: 'var(--surface-alt)',
                  border: '1px solid var(--border)',
                }}
              >
                <Info
                  className="w-4 h-4 shrink-0 mt-0.5"
                  style={{ color: 'var(--text-secondary)' }}
                />
                <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  Changes sync immediately to open guest share pages.
                </p>
              </div>
            </div>
          </motion.aside>
        </div>
      )}
    </AnimatePresence>
  );

  if (typeof document === 'undefined') {
    return null;
  }

  return createPortal(drawerContent, document.body);
};
