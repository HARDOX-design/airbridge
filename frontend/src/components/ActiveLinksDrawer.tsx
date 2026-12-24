import React, { useEffect, useId, useState } from 'react';
import { X, Copy, Check, Info, Link2, Inbox } from 'lucide-react';
import type { ServerInfo } from '../hooks/useWebSocket';
import {
  filterPendingShareRequests,
  type ShareLinkRecord,
  type ShareLinkRevokeResult,
  type ShareRequestDecisionResult,
} from '../hooks/useShareLinks';
import { useShareLinksContext } from '../hooks/useShareLinksContext';
import { AccessibleModal } from './AccessibleModal';
import { ExpiryCountdown } from './ExpiryCountdown';
import { M3DocumentIcon, M3FolderIcon } from './M3Icons';
import { ShareRequestCard } from './ShareRequestCard';
import { copyToClipboard } from '../utils/clipboard';
import { getEarliestActiveExpiry, scheduleExpiryTimer } from '../utils/expiryCountdown';
import { serverOrigin } from '../utils/serverUrl';
import { useTranslation } from '../i18n';

interface ActiveLinksDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  links?: ShareLinkRecord[];
  serverInfo?: ServerInfo | null;
  onEditLink: (link: ShareLinkRecord) => void;
  onRevokeLink?: (id: string) => Promise<boolean | ShareLinkRevokeResult>;
  onDecideRequest?: (
    linkId: string,
    requestId: string,
    decision: 'accept' | 'decline'
  ) => Promise<boolean | ShareRequestDecisionResult>;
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
  decidingRequestId,
  showToast,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const shareLinksContext = useShareLinksContext();
  const resolvedLinks = links ?? shareLinksContext.links;
  const effectiveDecidingRequestId =
    decidingRequestId !== undefined ? decidingRequestId : shareLinksContext.decidingShareRequestId;
  const [expiryClockMs, setExpiryClockMs] = useState(() => Date.now());
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [localDecidingRequestId, setLocalDecidingRequestId] = useState<string | null>(null);

  const nextExpiryAt = getEarliestActiveExpiry(resolvedLinks, expiryClockMs);

  useEffect(() => {
    if (!isOpen || nextExpiryAt === null) return;
    return scheduleExpiryTimer(nextExpiryAt, (nowMs) => {
      setExpiryClockMs(nowMs);
    });
  }, [isOpen, nextExpiryAt]);

  const baseOrigin = serverInfo
    ? `http://${serverInfo.primaryIp}:${serverInfo.port}`
    : typeof window !== 'undefined'
      ? serverOrigin()
      : '';

  const activeLinks = resolvedLinks.filter(
    (item) => !item.revoked && item.expiresAt > expiryClockMs
  );

  const handleCopyUrl = async (item: ShareLinkRecord) => {
    const fullUrl = `${baseOrigin}${item.sharePath}`;
    const ok = await copyToClipboard(fullUrl);
    if (ok) {
      setCopiedId(item.id);
      showToast?.(t('common.copied'));
      setTimeout(() => {
        setCopiedId((curr) => (curr === item.id ? null : curr));
      }, 1600);
    }
  };

  const handleRevoke = async (item: ShareLinkRecord) => {
    setRevokingId(item.id);
    try {
      if (onRevokeLink) {
        const result = await onRevokeLink(item.id);
        const ok = typeof result === 'boolean' ? result : result.ok;
        if (ok) {
          showToast?.(t('shareLink.revoked'));
        } else {
          const errorMsg =
            typeof result === 'object' && result?.error
              ? result.error
              : 'Could not revoke share link';
          showToast?.(errorMsg);
        }
      } else {
        await shareLinksContext.revokeShareLink(item.id, { showToast });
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
    if (onDecideRequest) {
      setLocalDecidingRequestId(requestId);
      try {
        await onDecideRequest(linkId, requestId, decision);
      } finally {
        setLocalDecidingRequestId((curr) => (curr === requestId ? null : curr));
      }
      return;
    }
    await shareLinksContext.decideShareRequest(linkId, requestId, decision, { showToast });
  };

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      barePanel
      wrapperClassName="fixed inset-0 z-[70] flex justify-end"
      backdropClassName="!bg-black/25 dark:!bg-black/50 !backdrop-blur-[2px]"
      className="w-full max-w-[380px] sm:w-[400px] h-full"
      panelInitial={{ x: '100%' }}
      panelAnimate={{ x: 0 }}
      panelExit={{ x: '100%' }}
      panelTransition={{ type: 'spring', stiffness: 420, damping: 38 }}
      backdropTransition={{ duration: 0.18 }}
    >
      {/* Slide-over Drawer Panel */}
      <div
        className="h-full w-full flex flex-col justify-between shadow-2xl overflow-hidden border-s"
        style={{
          background: 'var(--surface)',
          borderColor: 'var(--border)',
          color: 'var(--text-primary)',
        }}
      >
        {/* Header + Scrollable Link Cards */}
        <div className="flex-1 overflow-y-auto p-5 sm:p-6">
          <div className="flex items-start justify-between gap-3 mb-5">
            <div>
              <h2
                id={titleId}
                className="font-display text-base font-semibold tracking-tight"
                style={{ color: 'var(--text-primary)' }}
              >
                {t('fileTransfer.activeLinks')} ({activeLinks.length})
              </h2>
                  <div className="flex items-center gap-1.5 mt-1">
                    <span className="w-2 h-2 rounded-full bg-emerald-500" aria-hidden="true" />
                    <span
                      className="text-xs font-medium"
                      style={{ color: 'var(--status-success-text)' }}
                    >
                      {t('common.active')}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label={t('shareLink.closeDrawer')}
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
                    {t('shareLink.noActiveLinks')}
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
                    const countValue = isReceive ? item.uploadCount : item.downloadCount;
                    const countLabel = isReceive
                      ? countValue === 1
                        ? 'upload'
                        : 'uploads'
                      : countValue === 1
                        ? 'download'
                        : 'downloads';
                    const pendingRequests = filterPendingShareRequests(
                      item.pendingRequests,
                      expiryClockMs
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
                                <ExpiryCountdown expiresAt={item.expiresAt} mode="short" />
                              </span>
                              {item.requirePin ? ' · 4-digit PIN' : ''}
                              {item.singleUse ? ' · Single-use' : ''}
                              {' · '}
                              <span
                                className="font-mono tabular-nums font-medium"
                                style={{ color: 'var(--text-primary)' }}
                              >
                                {typeof item.maxDownloads === 'number' && item.maxDownloads > 1
                                  ? `${countValue}/${item.maxDownloads}`
                                  : countValue}
                              </span>{' '}
                              {countLabel}
                            </p>
                          </div>
                        </div>

                        {pendingRequests.length > 0 && (
                          <div
                            role="group"
                            className="space-y-2"
                            aria-label={t('shareLink.pendingRequestsFor', { name: item.name })}
                          >
                            {pendingRequests.map((reqItem) => {
                              const isDeciding =
                                effectiveDecidingRequestId === reqItem.id ||
                                localDecidingRequestId === reqItem.id;
                              return (
                                <ShareRequestCard
                                  key={reqItem.id}
                                  request={reqItem}
                                  variant="drawer"
                                  isDeciding={isDeciding}
                                  onDecide={(decision) =>
                                    void handleRequestDecision(item.id, reqItem.id, decision)
                                  }
                                />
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
                                <span>{t('common.copied')}</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3.5 h-3.5" />
                                <span>{t('shareLink.copyUrl')}</span>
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
                            {t('common.edit')}
                          </button>
                          <button
                            type="button"
                            disabled={isRevoking}
                            onClick={() => void handleRevoke(item)}
                            className="apple-press px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors hover:bg-rose-500/10 disabled:opacity-50"
                            style={{ color: 'var(--status-danger-text)' }}
                          >
                            {isRevoking ? t('common.loading') : t('shareLink.revokeLink')}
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
      </div>
    </AccessibleModal>
  );
};
