import React, { useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { AirBridgeEmblem } from './AirBridgeLogo';
import { useTranslation } from '../i18n';
import { useModalFocusTrap } from '../hooks/useModalFocusTrap';
import { useRegisterSuspenseLoading } from '../utils/suspenseProgress';

interface SpinnerProps {
  size?: 'sm' | 'md';
}

const LoadingSpinner: React.FC<SpinnerProps> = ({ size = 'md' }) => {
  const dimensions = size === 'sm' ? 'w-6 h-6 border-2' : 'w-10 h-10 border-2';
  return (
    <div
      aria-hidden="true"
      className={`${dimensions} rounded-full ab-loading-spinner shrink-0`}
      style={{
        borderColor: 'var(--border)',
        borderTopColor: 'var(--accent)',
      }}
    />
  );
};

export interface RouteLoadingShellProps {
  statusText?: string;
}

export const RouteLoadingShell: React.FC<RouteLoadingShellProps> = ({ statusText }) => {
  const { t } = useTranslation();
  const label = statusText || t('common.loading');

  return (
    <div
      className="min-h-screen w-full flex items-center justify-center p-6"
      style={{ background: 'var(--surface)', color: 'var(--text-primary)' }}
    >
      <div
        role="status"
        aria-live="polite"
        aria-busy="true"
        data-testid="route-loading-shell"
        className="w-full max-w-sm ab-card p-8 flex flex-col items-center justify-center text-center gap-4 shadow-sm"
      >
        <div className="flex items-center gap-2.5">
          <span
            className="w-8 h-8 rounded-full flex items-center justify-center shrink-0"
            style={{ background: 'var(--accent)', color: 'var(--btn-on-solid)' }}
          >
            <AirBridgeEmblem className="w-4 h-4" />
          </span>
          <span className="font-display text-base font-bold tracking-tight">
            {t('header.brand')}
          </span>
        </div>
        <LoadingSpinner size="md" />
        <p className="text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>
          {label}
        </p>
      </div>
    </div>
  );
};

export interface TabLoadingShellProps {
  title: string;
  subtitle?: string;
  onCancel?: () => void;
  cancelLabel?: string;
}

export const TabLoadingShell: React.FC<TabLoadingShellProps> = ({
  title,
  subtitle,
  onCancel,
  cancelLabel,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  useRegisterSuspenseLoading(title);

  return (
    <section
      aria-labelledby={titleId}
      data-testid="tab-loading-shell"
      className="w-full max-w-xl mx-auto my-6 sm:my-10 ab-card p-6 sm:p-8 shadow-sm"
    >
      <div
        className="flex items-center justify-between gap-4 pb-5 border-b"
        style={{ borderColor: 'var(--border)' }}
      >
        <h2
          id={titleId}
          className="font-display text-lg font-semibold tracking-tight truncate"
          style={{ color: 'var(--text-primary)' }}
        >
          {title}
        </h2>
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            className="ab-btn ab-btn-ghost h-9 px-3 text-xs shrink-0"
          >
            {cancelLabel || t('common.cancel')}
          </button>
        )}
      </div>

      <div
        role="status"
        aria-live="polite"
        aria-busy="true"
        className="py-12 sm:py-16 flex flex-col items-center justify-center text-center"
      >
        <div className="mb-5">
          <LoadingSpinner size="md" />
        </div>
        <p className="text-sm font-semibold mb-1.5" style={{ color: 'var(--text-primary)' }}>
          {t('common.loading')}
        </p>
        {subtitle && (
          <p className="text-xs max-w-sm" style={{ color: 'var(--text-secondary)' }}>
            {subtitle}
          </p>
        )}
      </div>
    </section>
  );
};

export interface InlineLoadingShellProps {
  title: string;
  onCancel?: () => void;
  cancelLabel?: string;
}

export const InlineLoadingShell: React.FC<InlineLoadingShellProps> = ({
  title,
  onCancel,
  cancelLabel,
}) => {
  const { t } = useTranslation();
  useRegisterSuspenseLoading(title);

  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      data-testid="inline-loading-shell"
      className="w-full p-5 sm:p-6 rounded-2xl flex items-center justify-between gap-4"
      style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
    >
      <div className="flex items-center gap-3 min-w-0">
        <LoadingSpinner size="sm" />
        <div className="min-w-0">
          <p
            className="font-display text-sm font-semibold truncate"
            style={{ color: 'var(--text-primary)' }}
          >
            {title}
          </p>
          <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
            {t('common.loading')}
          </p>
        </div>
      </div>

      {onCancel && (
        <button
          type="button"
          onClick={onCancel}
          className="ab-btn ab-btn-ghost h-9 px-3 text-xs shrink-0"
        >
          {cancelLabel || t('common.close')}
        </button>
      )}
    </div>
  );
};

export interface ModalLoadingShellProps {
  title: string;
  onClose?: () => void;
  closeLabel?: string;
}

export const ModalLoadingShell: React.FC<ModalLoadingShellProps> = ({
  title,
  onClose,
  closeLabel,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const portalRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useRegisterSuspenseLoading(title);

  useModalFocusTrap({
    isOpen: true,
    containerRef: dialogRef,
    portalRef,
    dismissible: Boolean(onClose),
    onClose,
  });

  if (typeof document === 'undefined') {
    return null;
  }

  return createPortal(
    <div ref={portalRef} data-accessible-modal-portal="">
      <div
        className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 overflow-x-hidden overflow-y-auto"
        data-testid="modal-loading-shell"
      >
        <div
          className="ab-modal-backdrop"
          aria-hidden="true"
          onClick={onClose}
        />
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
          className="ab-modal outline-none max-w-md p-6 sm:p-7"
        >
          <div
            className="flex items-center justify-between gap-4 pb-4 border-b"
            style={{ borderColor: 'var(--border)' }}
          >
            <h2
              id={titleId}
              className="font-display text-base font-semibold tracking-tight truncate"
              style={{ color: 'var(--text-primary)' }}
            >
              {title}
            </h2>
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                className="ab-btn ab-btn-ghost h-9 px-3 text-xs shrink-0"
              >
                {closeLabel || t('common.close')}
              </button>
            )}
          </div>

          <div
            role="status"
            aria-live="polite"
            aria-busy="true"
            className="py-10 flex flex-col items-center justify-center text-center gap-3.5"
          >
            <LoadingSpinner size="md" />
            <p className="text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>
              {t('common.loading')}
            </p>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
};
