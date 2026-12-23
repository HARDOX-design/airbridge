import React from 'react';
import { RefreshCw } from 'lucide-react';
import type { PendingShareRequest } from '../hooks/useShareLinks';
import { useTranslation } from '../i18n';

interface ShareRequestCardProps {
  request: PendingShareRequest;
  variant: 'drawer' | 'modal';
  isDeciding: boolean;
  onDecide?: (decision: 'accept' | 'decline') => void;
}

export const ShareRequestCard: React.FC<ShareRequestCardProps> = ({
  request,
  variant,
  isDeciding,
  onDecide,
}) => {
  const { t } = useTranslation();
  const requestLabel =
    request.summary?.trim() ||
    (request.action === 'upload' ? 'Upload request' : 'Download request');

  if (variant === 'drawer') {
    return (
      <div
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
            {request.deviceLabel} · {requestLabel}
          </span>
        </div>
        {onDecide && (
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={isDeciding}
              onClick={() => onDecide('accept')}
              className="ab-btn ab-btn-success w-full h-8 text-xs"
            >
              {isDeciding && (
                <RefreshCw
                  className="w-3 h-3 animate-spin"
                  aria-hidden="true"
                />
              )}
              <span>{t('common.accept')}</span>
            </button>
            <button
              type="button"
              disabled={isDeciding}
              onClick={() => onDecide('decline')}
              className="apple-press w-full h-8 rounded-lg text-xs font-semibold transition-colors disabled:opacity-50 hover:bg-rose-500/20"
              style={{
                background: 'rgba(225, 29, 72, 0.12)',
                border: '1px solid rgba(225, 29, 72, 0.28)',
                color: 'var(--status-danger-text)',
              }}
            >
              {t('incomingTransfer.decline')}
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className="rounded-xl p-3.5 space-y-3"
      style={{
        background: 'var(--surface-alt)',
        border: '1px solid var(--border)',
      }}
    >
      <div>
        <div className="text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
          {request.deviceLabel}
        </div>
        <div className="mt-0.5 text-xs" style={{ color: 'var(--text-secondary)' }}>
          {requestLabel}
        </div>
      </div>
      {onDecide && (
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={isDeciding}
            onClick={() => onDecide('accept')}
            className="apple-press ab-btn-success flex-1 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors disabled:opacity-50"
          >
            {t('common.accept')}
          </button>
          <button
            type="button"
            disabled={isDeciding}
            onClick={() => onDecide('decline')}
            className="apple-press flex-1 rounded-lg border border-rose-500/30 bg-rose-500/15 hover:bg-rose-500/25 px-3 py-1.5 text-xs font-medium text-ab-statusDanger transition-colors disabled:opacity-50"
          >
            {t('incomingTransfer.decline')}
          </button>
        </div>
      )}
    </div>
  );
};
