import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { X, Copy, Check, Info, Link2 } from 'lucide-react';
import type { ServerInfo } from '../hooks/useWebSocket';
import { formatShareCountdown, type ShareLinkRecord } from '../hooks/useShareLinks';
import { M3DocumentIcon, M3FolderIcon } from './M3Icons';
import { copyToClipboard } from '../utils/clipboard';
import { serverOrigin } from '../utils/serverUrl';
import { useTranslation } from '../i18n';

interface ActiveLinksDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  links: ShareLinkRecord[];
  serverInfo?: ServerInfo | null;
  onEditLink: (link: ShareLinkRecord) => void;
  onRevokeLink: (id: string) => Promise<boolean>;
  showToast?: (msg: string) => void;
}

export const ActiveLinksDrawer: React.FC<ActiveLinksDrawerProps> = ({
  isOpen,
  onClose,
  links,
  serverInfo,
  onEditLink,
  onRevokeLink,
  showToast,
}) => {
  const { t } = useTranslation();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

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
      showToast?.(t('common.copied'));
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
        showToast?.(t('shareLink.revoked'));
      } else {
        showToast?.('Could not revoke share link');
      }
    } finally {
      setRevokingId((curr) => (curr === item.id ? null : curr));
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
            aria-label={t('shareLink.activeLinks')}
            initial={{ x: '100%' }}
            animate={{ x: 0 }}
            exit={{ x: '100%' }}
            transition={{ type: 'spring', stiffness: 420, damping: 38 }}
            className="relative z-10 w-full max-w-[380px] sm:w-[400px] h-full flex flex-col justify-between shadow-2xl overflow-hidden border-s"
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
                    className="font-display text-base font-semibold tracking-tight"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {t('shareLink.activeLinks')} ({activeLinks.length})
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
                  aria-label={t('common.close')}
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
                    const countdown = formatShareCountdown(item.expiresAt, nowMs);
                    const downloadLabel = item.downloadCount === 1 ? 'download' : 'downloads';

                    return (
                      <div
                        key={item.id}
                        className="rounded-xl p-4 transition-colors"
                        style={{
                          background: 'var(--surface)',
                          border: '1px solid var(--border)',
                        }}
                      >
                        <div className="flex items-center gap-2.5 min-w-0 mb-2">
                          {item.isDirectory ? (
                            <M3FolderIcon className="w-4 h-4 text-amber-500 shrink-0" />
                          ) : (
                            <M3DocumentIcon
                              className="w-4 h-4 shrink-0"
                              style={{ color: 'var(--accent)' }}
                            />
                          )}
                          <p
                            className="text-sm font-semibold truncate"
                            style={{ color: 'var(--text-primary)' }}
                            title={item.path}
                          >
                            {item.name}
                          </p>
                        </div>

                        <p
                          className="text-xs leading-relaxed mb-3.5"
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
                            {item.downloadCount}
                          </span>{' '}
                          {downloadLabel}
                        </p>

                        <div className="flex items-center gap-2">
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
                            {t('common.open')}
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
                      </div>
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
                  Changes sync immediately to open guest download pages.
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
