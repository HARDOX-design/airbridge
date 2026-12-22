import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from '../i18n';
import { useModalFocusTrap } from '../hooks/useModalFocusTrap';
import { useRegisterSuspenseLoading } from '../utils/suspenseProgress';
import { DEFAULT_SKELETON_DELAY_MS, scheduleDelayedReveal } from '../utils/delayedReveal';

export interface DelayedRevealProps {
  /** Milliseconds to wait before revealing fallback children. Defaults to 150ms. */
  delayMs?: number;
  children: React.ReactNode;
}

/**
 * Renders nothing for the first `delayMs` milliseconds (default 150ms) so fast
 * chunk loads never flash a skeleton frame, then displays its fallback children
 * until the suspended chunk resolves. Clears its timer on unmount.
 */
export const DelayedReveal: React.FC<DelayedRevealProps> = ({
  delayMs = DEFAULT_SKELETON_DELAY_MS,
  children,
}) => {
  const [revealed, setRevealed] = useState(() => delayMs <= 0);

  useEffect(() => {
    if (delayMs <= 0) {
      return;
    }
    return scheduleDelayedReveal(delayMs, () => {
      setRevealed(true);
    });
  }, [delayMs]);

  if (delayMs > 0 && !revealed) {
    return null;
  }

  return <>{children}</>;
};

const SKELETON_BAR_PRIMARY: React.CSSProperties = {
  background: 'var(--border)',
};

const SKELETON_BAR_SECONDARY: React.CSSProperties = {
  background: 'var(--surface-alt)',
};

const TAB_ITEM_SKELETON_ROWS = [
  { primaryWidth: 'w-3/4', secondaryWidth: 'w-2/5', delay: '0ms' },
  { primaryWidth: 'w-4/5', secondaryWidth: 'w-1/3', delay: '150ms' },
  { primaryWidth: 'w-2/3', secondaryWidth: 'w-1/2', delay: '300ms' },
] as const;

export interface RouteLoadingShellProps {
  statusText?: string;
  delayMs?: number;
}

const RouteLoadingShellContent: React.FC<{ statusText?: string }> = ({ statusText }) => {
  const { t } = useTranslation();
  const label = statusText || t('common.loading');

  return (
    <div
      className="min-h-screen w-full flex flex-col items-center px-4 sm:px-6 pt-6 pb-16"
      style={{ background: 'var(--surface)', color: 'var(--text-primary)' }}
    >
      <div
        role="status"
        aria-live="polite"
        aria-busy="true"
        data-testid="route-loading-shell"
        className="w-full max-w-3xl flex flex-col items-center"
      >
        <span className="sr-only">{label}</span>

        {/* Top Dynamic Island pill header skeleton */}
        <div
          aria-hidden="true"
          className="w-full max-w-2xl h-12 rounded-full px-4 mb-10 flex items-center justify-between gap-4 ab-skeleton-pulse"
          style={{
            background: 'var(--surface)',
            border: '1px solid var(--border)',
          }}
        >
          <div className="flex items-center gap-2.5">
            <div className="w-7 h-7 rounded-full shrink-0" style={SKELETON_BAR_PRIMARY} />
            <div className="h-3.5 w-20 rounded-full" style={SKELETON_BAR_PRIMARY} />
          </div>
          <div className="hidden sm:flex items-center gap-2">
            <div className="h-6 w-16 rounded-full" style={SKELETON_BAR_SECONDARY} />
            <div className="h-6 w-20 rounded-full" style={SKELETON_BAR_PRIMARY} />
            <div className="h-6 w-14 rounded-full" style={SKELETON_BAR_SECONDARY} />
            <div className="h-6 w-14 rounded-full" style={SKELETON_BAR_SECONDARY} />
          </div>
          <div className="flex items-center gap-1.5">
            <div className="w-7 h-7 rounded-full" style={SKELETON_BAR_SECONDARY} />
            <div className="w-7 h-7 rounded-full" style={SKELETON_BAR_SECONDARY} />
          </div>
        </div>

        {/* Centered page body skeleton */}
        <div aria-hidden="true" className="w-full max-w-[680px] flex flex-col gap-5">
          <div className="ab-card p-5 sm:p-6 ab-skeleton-pulse">
            <div className="flex items-center justify-between gap-4 mb-4">
              <div className="h-4 w-36 rounded-full" style={SKELETON_BAR_PRIMARY} />
              <div className="h-3 w-20 rounded-full" style={SKELETON_BAR_SECONDARY} />
            </div>
            <div className="w-full h-32 rounded-xl mb-4" style={SKELETON_BAR_SECONDARY} />
            <div className="flex justify-end">
              <div className="h-9 w-28 rounded-full" style={SKELETON_BAR_PRIMARY} />
            </div>
          </div>

          <div className="flex flex-col gap-3.5">
            {TAB_ITEM_SKELETON_ROWS.slice(0, 2).map((row, idx) => (
              <div
                key={idx}
                className="ab-card p-4 flex items-center justify-between gap-4 ab-skeleton-pulse"
                style={{ animationDelay: row.delay }}
              >
                <div className="flex items-center gap-4 flex-1 min-w-0">
                  <div className="w-10 h-10 rounded-lg shrink-0" style={SKELETON_BAR_SECONDARY} />
                  <div className="flex flex-col gap-2.5 flex-1 min-w-0">
                    <div
                      className={`h-3.5 ${row.primaryWidth} rounded-full`}
                      style={SKELETON_BAR_PRIMARY}
                    />
                    <div
                      className={`h-3 ${row.secondaryWidth} rounded-full`}
                      style={SKELETON_BAR_SECONDARY}
                    />
                  </div>
                </div>
                <div className="w-9 h-9 rounded-lg shrink-0" style={SKELETON_BAR_SECONDARY} />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};

export const RouteLoadingShell: React.FC<RouteLoadingShellProps> = ({
  statusText,
  delayMs = DEFAULT_SKELETON_DELAY_MS,
}) => (
  <DelayedReveal delayMs={delayMs}>
    <RouteLoadingShellContent statusText={statusText} />
  </DelayedReveal>
);

export interface TabLoadingShellProps {
  title: string;
  subtitle?: string;
  onCancel?: () => void;
  cancelLabel?: string;
  delayMs?: number;
}

const TabLoadingShellContent: React.FC<Omit<TabLoadingShellProps, 'delayMs'>> = ({
  title,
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
      className="w-full max-w-[680px] mx-auto"
    >
      <div
        role="status"
        aria-live="polite"
        aria-busy="true"
        className="flex flex-col gap-5"
      >
        <h2 id={titleId} className="sr-only">
          {title}
        </h2>
        <span className="sr-only">{t('common.loading')}</span>

        {/* Primary composer / header card skeleton */}
        <div className="ab-card p-5 sm:p-6 ab-skeleton-pulse">
          <div className="flex items-center justify-between gap-4 mb-4">
            <div aria-hidden="true" className="h-4 w-36 rounded-full" style={SKELETON_BAR_PRIMARY} />
            {onCancel ? (
              <button
                type="button"
                onClick={onCancel}
                className="ab-btn ab-btn-ghost h-8 px-3 text-xs shrink-0"
              >
                {cancelLabel || t('common.cancel')}
              </button>
            ) : (
              <div aria-hidden="true" className="h-3 w-20 rounded-full" style={SKELETON_BAR_SECONDARY} />
            )}
          </div>

          <div
            aria-hidden="true"
            className="w-full h-32 rounded-xl mb-4"
            style={SKELETON_BAR_SECONDARY}
          />

          <div aria-hidden="true" className="flex justify-end">
            <div className="h-9 w-28 rounded-full" style={SKELETON_BAR_PRIMARY} />
          </div>
        </div>

        {/* Stacked history / item skeleton cards */}
        <div aria-hidden="true" className="flex flex-col gap-3.5">
          {TAB_ITEM_SKELETON_ROWS.map((row, idx) => (
            <div
              key={idx}
              className="ab-card p-4 flex items-center justify-between gap-4 ab-skeleton-pulse"
              style={{ animationDelay: row.delay }}
            >
              <div className="flex items-center gap-4 flex-1 min-w-0">
                <div className="w-10 h-10 rounded-lg shrink-0" style={SKELETON_BAR_SECONDARY} />
                <div className="flex flex-col gap-2.5 flex-1 min-w-0">
                  <div
                    className={`h-3.5 ${row.primaryWidth} rounded-full`}
                    style={SKELETON_BAR_PRIMARY}
                  />
                  <div
                    className={`h-3 ${row.secondaryWidth} rounded-full`}
                    style={SKELETON_BAR_SECONDARY}
                  />
                </div>
              </div>
              <div className="w-9 h-9 rounded-lg shrink-0" style={SKELETON_BAR_SECONDARY} />
            </div>
          ))}
        </div>
      </div>
    </section>
  );
};

export const TabLoadingShell: React.FC<TabLoadingShellProps> = ({
  delayMs = DEFAULT_SKELETON_DELAY_MS,
  ...props
}) => (
  <DelayedReveal delayMs={delayMs}>
    <TabLoadingShellContent {...props} />
  </DelayedReveal>
);

export interface InlineLoadingShellProps {
  title: string;
  onCancel?: () => void;
  cancelLabel?: string;
  delayMs?: number;
}

const InlineLoadingShellContent: React.FC<Omit<InlineLoadingShellProps, 'delayMs'>> = ({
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
      className="w-full p-4 sm:p-5 rounded-2xl flex flex-col gap-4 ab-skeleton-pulse"
      style={{ background: 'var(--surface)' }}
    >
      <span className="sr-only">
        {title} — {t('common.loading')}
      </span>

      {/* Staging card header row */}
      <div className="flex items-center justify-between gap-3">
        <div aria-hidden="true" className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-lg shrink-0" style={SKELETON_BAR_SECONDARY} />
          <div className="flex flex-col gap-2">
            <div className="h-3.5 w-32 rounded-full" style={SKELETON_BAR_PRIMARY} />
            <div className="h-2.5 w-20 rounded-full" style={SKELETON_BAR_SECONDARY} />
          </div>
        </div>
        {onCancel ? (
          <button
            type="button"
            onClick={onCancel}
            className="ab-btn ab-btn-ghost h-8 px-3 text-xs shrink-0"
          >
            {cancelLabel || t('common.close')}
          </button>
        ) : (
          <div aria-hidden="true" className="h-8 w-20 rounded-lg shrink-0" style={SKELETON_BAR_SECONDARY} />
        )}
      </div>

      {/* Staged file item rows */}
      <div aria-hidden="true" className="flex flex-col gap-2.5">
        <div
          className="rounded-xl px-3 py-2.5 flex items-center justify-between gap-3"
          style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
        >
          <div className="flex items-center gap-3 flex-1 min-w-0">
            <div className="w-8 h-8 rounded-lg shrink-0" style={SKELETON_BAR_PRIMARY} />
            <div className="flex flex-col gap-1.5 flex-1 min-w-0">
              <div className="h-3 w-3/5 rounded-full" style={SKELETON_BAR_PRIMARY} />
              <div className="h-2.5 w-1/4 rounded-full" style={SKELETON_BAR_PRIMARY} />
            </div>
          </div>
          <div className="w-7 h-7 rounded-lg shrink-0" style={SKELETON_BAR_PRIMARY} />
        </div>
        <div
          className="rounded-xl px-3 py-2.5 flex items-center justify-between gap-3"
          style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
        >
          <div className="flex items-center gap-3 flex-1 min-w-0">
            <div className="w-8 h-8 rounded-lg shrink-0" style={SKELETON_BAR_PRIMARY} />
            <div className="flex flex-col gap-1.5 flex-1 min-w-0">
              <div className="h-3 w-2/5 rounded-full" style={SKELETON_BAR_PRIMARY} />
              <div className="h-2.5 w-1/5 rounded-full" style={SKELETON_BAR_PRIMARY} />
            </div>
          </div>
          <div className="w-7 h-7 rounded-lg shrink-0" style={SKELETON_BAR_PRIMARY} />
        </div>
      </div>

      {/* Staging card footer actions */}
      <div aria-hidden="true" className="flex items-center justify-between gap-3 pt-1">
        <div className="h-7 w-28 rounded-full" style={SKELETON_BAR_SECONDARY} />
        <div className="h-9 w-28 rounded-xl" style={SKELETON_BAR_PRIMARY} />
      </div>
    </div>
  );
};

export const InlineLoadingShell: React.FC<InlineLoadingShellProps> = ({
  delayMs = DEFAULT_SKELETON_DELAY_MS,
  ...props
}) => (
  <DelayedReveal delayMs={delayMs}>
    <InlineLoadingShellContent {...props} />
  </DelayedReveal>
);

export interface ModalLoadingShellProps {
  title: string;
  onClose?: () => void;
  closeLabel?: string;
  variant?: 'modal' | 'drawer';
  delayMs?: number;
}

const ModalLoadingShellContent: React.FC<Omit<ModalLoadingShellProps, 'delayMs'>> = ({
  title,
  onClose,
  closeLabel,
  variant = 'modal',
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

  const isDrawer = variant === 'drawer';

  return createPortal(
    <div ref={portalRef} data-accessible-modal-portal="">
      <div
        className={
          isDrawer
            ? 'fixed inset-0 z-[70] flex justify-end'
            : 'fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 overflow-x-hidden overflow-y-auto'
        }
        data-testid={isDrawer ? 'drawer-loading-shell' : 'modal-loading-shell'}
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
          className={
            isDrawer
              ? 'relative z-10 w-full max-w-[380px] sm:w-[400px] h-full flex flex-col outline-none shadow-2xl'
              : 'ab-modal outline-none max-w-md p-6 sm:p-7'
          }
          style={
            isDrawer
              ? {
                  background: 'var(--surface)',
                  borderLeft: '1px solid var(--border)',
                  color: 'var(--text-primary)',
                }
              : undefined
          }
        >
          <div
            className={
              isDrawer
                ? 'flex items-center justify-between gap-4 px-5 py-4 border-b shrink-0'
                : 'flex items-center justify-between gap-4 pb-4 border-b'
            }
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
            className={
              isDrawer
                ? 'flex-1 overflow-y-auto p-5 flex flex-col gap-3.5'
                : 'pt-5 flex flex-col gap-4'
            }
          >
            <span className="sr-only">{t('common.loading')}</span>

            {isDrawer ? (
              <>
                {TAB_ITEM_SKELETON_ROWS.map((row, idx) => (
                  <div
                    key={idx}
                    aria-hidden="true"
                    className="rounded-xl p-4 flex flex-col gap-3 ab-skeleton-pulse"
                    style={{
                      background: 'var(--surface)',
                      border: '1px solid var(--border)',
                      animationDelay: row.delay,
                    }}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div
                        className={`h-3.5 ${row.primaryWidth} rounded-full`}
                        style={SKELETON_BAR_PRIMARY}
                      />
                      <div className="h-5 w-14 rounded-full shrink-0" style={SKELETON_BAR_SECONDARY} />
                    </div>
                    <div
                      className={`h-3 ${row.secondaryWidth} rounded-full`}
                      style={SKELETON_BAR_SECONDARY}
                    />
                    <div className="flex items-center gap-2 pt-1">
                      <div className="h-8 flex-1 rounded-lg" style={SKELETON_BAR_SECONDARY} />
                      <div className="h-8 w-16 rounded-lg shrink-0" style={SKELETON_BAR_SECONDARY} />
                    </div>
                  </div>
                ))}
              </>
            ) : (
              <div aria-hidden="true" className="flex flex-col gap-4 ab-skeleton-pulse">
                <div className="h-3.5 w-3/4 rounded-full" style={SKELETON_BAR_SECONDARY} />
                <div className="w-full h-28 rounded-xl" style={SKELETON_BAR_SECONDARY} />
                <div className="flex flex-col gap-2.5">
                  <div className="h-3 w-full rounded-full" style={SKELETON_BAR_SECONDARY} />
                  <div className="h-3 w-2/3 rounded-full" style={SKELETON_BAR_SECONDARY} />
                </div>
                <div className="flex items-center justify-end gap-2.5 pt-2">
                  <div className="h-9 w-20 rounded-xl" style={SKELETON_BAR_SECONDARY} />
                  <div className="h-9 w-28 rounded-xl" style={SKELETON_BAR_PRIMARY} />
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
};

export const ModalLoadingShell: React.FC<ModalLoadingShellProps> = ({
  delayMs = DEFAULT_SKELETON_DELAY_MS,
  ...props
}) => (
  <DelayedReveal delayMs={delayMs}>
    <ModalLoadingShellContent {...props} />
  </DelayedReveal>
);
