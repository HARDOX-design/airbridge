import React from 'react';
import { AlertCircle, AlertTriangle, RefreshCw } from 'lucide-react';
import { useTranslation } from '../i18n';

export type AsyncStateNoticeVariant = 'skeleton' | 'empty' | 'error' | 'stale';
export type AsyncStateNoticeTone = 'surface' | 'dark';

export interface AsyncStateNoticeAction {
  label: string;
  onClick: () => void;
  icon?: React.ReactNode;
  variant?: 'primary' | 'ghost';
  disabled?: boolean;
  testId?: string;
}

export interface AsyncStateNoticeProps {
  variant: AsyncStateNoticeVariant;
  tone?: AsyncStateNoticeTone;
  title?: string;
  description?: string;
  detail?: string | null;
  icon?: React.ReactNode;
  onRetry?: () => void;
  retryLabel?: string;
  isRetrying?: boolean;
  secondaryAction?: AsyncStateNoticeAction;
  skeletonLayout?: 'list' | 'grid';
  skeletonCount?: number;
  className?: string;
  testId?: string;
}

export const AsyncStateNotice: React.FC<AsyncStateNoticeProps> = ({
  variant,
  tone = 'surface',
  title,
  description,
  detail,
  icon,
  onRetry,
  retryLabel,
  isRetrying = false,
  secondaryAction,
  skeletonLayout = 'list',
  skeletonCount = 4,
  className = '',
  testId,
}) => {
  const { t } = useTranslation();
  const isDarkStage = tone === 'dark';

  if (variant === 'skeleton') {
    const items = Array.from({ length: skeletonCount }, (_, idx) => idx);
    return (
      <div
        role="status"
        aria-live="polite"
        aria-busy="true"
        data-testid={testId || 'async-state-skeleton'}
        className={className}
      >
        <span className="sr-only">{title || t('common.loading')}</span>
        {skeletonLayout === 'grid' ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {items.map((idx) => (
              <div
                key={idx}
                className="rounded-xl p-3.5 space-y-3 animate-pulse"
                style={{
                  background: isDarkStage ? 'rgba(255, 255, 255, 0.04)' : 'var(--surface-alt)',
                  border: `1px solid ${isDarkStage ? 'rgba(255, 255, 255, 0.08)' : 'var(--border)'}`,
                }}
              >
                <div
                  className="w-full h-28 rounded-lg"
                  style={{ background: isDarkStage ? 'rgba(255, 255, 255, 0.08)' : 'var(--border)' }}
                />
                <div className="space-y-2">
                  <div
                    className="h-3.5 w-3/4 rounded"
                    style={{ background: isDarkStage ? 'rgba(255, 255, 255, 0.1)' : 'var(--border)' }}
                  />
                  <div
                    className="h-2.5 w-1/2 rounded"
                    style={{ background: isDarkStage ? 'rgba(255, 255, 255, 0.06)' : 'var(--border)' }}
                  />
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div
            className="rounded-2xl divide-y overflow-hidden"
            style={{
              background: isDarkStage ? 'rgba(255, 255, 255, 0.03)' : 'var(--surface)',
              border: `1px solid ${isDarkStage ? 'rgba(255, 255, 255, 0.1)' : 'var(--border)'}`,
              borderColor: isDarkStage ? 'rgba(255, 255, 255, 0.08)' : 'var(--border)',
            }}
          >
            {items.map((idx) => (
              <div key={idx} className="px-3 sm:px-4 py-3 flex items-center justify-between gap-3 animate-pulse">
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <div
                    className="w-9 h-9 rounded-lg shrink-0"
                    style={{ background: isDarkStage ? 'rgba(255, 255, 255, 0.08)' : 'var(--surface-alt)' }}
                  />
                  <div className="min-w-0 flex-1 space-y-2">
                    <div
                      className="h-3.5 rounded w-2/5 max-w-[220px]"
                      style={{ background: isDarkStage ? 'rgba(255, 255, 255, 0.1)' : 'var(--surface-alt)' }}
                    />
                    <div
                      className="h-2.5 rounded w-1/4 max-w-[140px]"
                      style={{ background: isDarkStage ? 'rgba(255, 255, 255, 0.06)' : 'var(--surface-alt)' }}
                    />
                  </div>
                </div>
                <div
                  className="h-8 w-20 rounded-lg shrink-0"
                  style={{ background: isDarkStage ? 'rgba(255, 255, 255, 0.08)' : 'var(--surface-alt)' }}
                />
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (variant === 'stale') {
    return (
      <div
        role="alert"
        data-testid={testId || 'async-state-stale'}
        className={`px-3.5 py-2.5 rounded-xl flex flex-wrap items-center justify-between gap-2.5 ${className}`}
        style={{
          background: isDarkStage ? 'rgba(245, 158, 11, 0.14)' : 'rgba(245, 158, 11, 0.1)',
          border: `1px solid ${isDarkStage ? 'rgba(251, 191, 36, 0.35)' : 'rgba(245, 158, 11, 0.3)'}`,
        }}
      >
        <div className="flex items-start gap-2.5 min-w-0 flex-1">
          <AlertTriangle
            className="w-4 h-4 shrink-0 mt-0.5"
            style={{ color: isDarkStage ? '#FBBF24' : 'var(--status-warning-text)' }}
            aria-hidden="true"
          />
          <div className="min-w-0">
            {title && (
              <p
                className="text-xs font-semibold"
                style={{ color: isDarkStage ? '#FEF3C7' : 'var(--status-warning-text)' }}
              >
                {title}
              </p>
            )}
            {(description || detail) && (
              <p
                className="text-xs mt-0.5 break-words"
                style={{ color: isDarkStage ? '#E2E8F0' : 'var(--text-secondary)' }}
              >
                {description}
                {description && detail ? ` (${detail})` : detail || ''}
              </p>
            )}
          </div>
        </div>

        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            disabled={isRetrying}
            data-testid="async-state-retry-btn"
            className={
              isDarkStage
                ? 'apple-press inline-flex items-center gap-1.5 h-8 px-3 rounded-lg text-xs font-semibold bg-white/15 hover:bg-white/25 text-white transition-colors disabled:opacity-50 shrink-0'
                : 'ab-btn ab-btn-ghost h-8 px-3 text-xs shrink-0'
            }
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRetrying ? 'animate-spin' : ''}`} />
            <span>{retryLabel || t('common.retry')}</span>
          </button>
        )}
      </div>
    );
  }

  if (variant === 'empty') {
    return (
      <div
        data-testid={testId || 'async-state-empty'}
        className={`py-10 px-4 text-center rounded-2xl ${className}`}
        style={{
          border: `1px solid ${isDarkStage ? 'rgba(255, 255, 255, 0.1)' : 'var(--border)'}`,
          background: isDarkStage ? 'rgba(255, 255, 255, 0.02)' : undefined,
        }}
      >
        {icon && <div className="mb-2.5 flex justify-center">{icon}</div>}
        {title && (
          <p
            className="text-sm font-medium"
            style={{ color: isDarkStage ? '#F8FAFC' : 'var(--text-secondary)' }}
          >
            {title}
          </p>
        )}
        {description && (
          <p
            className="text-xs mt-1"
            style={{ color: isDarkStage ? '#94A3B8' : 'var(--text-tertiary)' }}
          >
            {description}
          </p>
        )}
      </div>
    );
  }

  // variant === 'error'
  return (
    <div
      role="alert"
      data-testid={testId || 'async-state-error'}
      className={`py-8 px-5 text-center rounded-2xl flex flex-col items-center justify-center gap-3 ${className}`}
      style={{
        background: isDarkStage ? 'rgba(255, 255, 255, 0.03)' : 'var(--surface)',
        border: `1px solid ${isDarkStage ? 'rgba(248, 113, 113, 0.35)' : 'var(--border)'}`,
      }}
    >
      <div
        className="w-10 h-10 rounded-full flex items-center justify-center shrink-0"
        style={{
          background: isDarkStage ? 'rgba(248, 113, 113, 0.14)' : 'rgba(185, 28, 28, 0.1)',
          color: isDarkStage ? '#FCA5A5' : 'var(--status-danger-text)',
        }}
        aria-hidden="true"
      >
        {icon || <AlertCircle className="w-5 h-5" />}
      </div>

      <div className="space-y-1 max-w-md">
        {title && (
          <p
            className="text-sm font-semibold"
            style={{ color: isDarkStage ? '#F8FAFC' : 'var(--text-primary)' }}
          >
            {title}
          </p>
        )}
        {description && (
          <p
            className="text-xs"
            style={{ color: isDarkStage ? '#CBD5E1' : 'var(--text-secondary)' }}
          >
            {description}
          </p>
        )}
        {detail && (
          <p
            className="text-xs font-mono break-words"
            style={{ color: isDarkStage ? '#FCA5A5' : 'var(--status-danger-text)' }}
          >
            {detail}
          </p>
        )}
      </div>

      {(onRetry || secondaryAction) && (
        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              disabled={isRetrying}
              data-testid="async-state-retry-btn"
              className={
                isDarkStage
                  ? 'apple-press inline-flex items-center gap-1.5 h-9 px-4 rounded-xl text-xs font-semibold bg-[#F8FAFC] hover:bg-[#E2E8F0] text-[#0B0D11] transition-colors disabled:opacity-50'
                  : 'ab-btn ab-btn-primary h-9 px-4 text-xs'
              }
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isRetrying ? 'animate-spin' : ''}`} />
              <span>{retryLabel || t('common.retry')}</span>
            </button>
          )}
          {secondaryAction && (
            <button
              type="button"
              onClick={secondaryAction.onClick}
              disabled={secondaryAction.disabled}
              data-testid={secondaryAction.testId}
              className={
                isDarkStage
                  ? 'apple-press inline-flex items-center gap-1.5 h-9 px-4 rounded-xl text-xs font-semibold bg-white/10 hover:bg-white/20 text-white border border-white/15 transition-colors disabled:opacity-50'
                  : 'ab-btn ab-btn-ghost h-9 px-4 text-xs'
              }
            >
              {secondaryAction.icon}
              <span>{secondaryAction.label}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
};
