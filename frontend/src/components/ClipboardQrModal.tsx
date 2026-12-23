import React, { useId, useState, useEffect, useRef } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { X, AlertTriangle } from 'lucide-react';
import type { ClipboardItem } from '../hooks/useWebSocket';
import { AccessibleModal } from './AccessibleModal';
import { M3CheckIcon, M3CopyIcon } from './M3Icons';
import { copyToClipboard, evaluateClipboardQrPayload } from '../utils/clipboard';
import { useTranslation } from '../i18n';

interface ClipboardQrModalProps {
  item: ClipboardItem | null;
  onClose: () => void;
  showToast: (msg: string, type?: 'info' | 'success' | 'error' | 'warning') => void;
}

export const ClipboardQrModal: React.FC<ClipboardQrModalProps> = ({
  item,
  onClose,
  showToast,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [prevItemId, setPrevItemId] = useState<string | null>(item?.id ?? null);
  if ((item?.id ?? null) !== prevItemId) {
    setPrevItemId(item?.id ?? null);
    setCopied(false);
  }

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const evaluation = evaluateClipboardQrPayload(item);

  const handleCopy = async () => {
    if (!item || item.kind === 'image' || !item.text) return;
    const ok = await copyToClipboard(item.text);
    if (ok) {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      setCopied(true);
      showToast(t('clipboard.copied'), 'success');
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 2000);
    } else {
      showToast(t('pairing.linkCopyFailed'), 'error');
    }
  };

  // Use error correction level 'L' for dense payloads (> 900 bytes) to keep modules scannable
  const qrLevel = evaluation.byteLength > 900 ? 'L' : 'M';

  return (
    <AccessibleModal
      isOpen={Boolean(item)}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      className="max-w-md w-full p-6 space-y-5"
      data-testid="clipboard-qr-modal"
    >
      <div className="flex items-center justify-between gap-3">
        <h2
          id={titleId}
          className="font-display text-base font-bold tracking-tight"
          style={{ color: 'var(--text-primary)' }}
        >
          {t('clipboard.qrModalTitle')}
        </h2>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('common.close')}
          className="apple-press w-8 h-8 rounded-lg flex items-center justify-center ab-icon-btn-muted transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      {item && (
        <>
          {evaluation.canRenderQr ? (
            <>
              <div
                className="rounded-xl p-6 flex items-center justify-center"
                style={{
                  background: 'var(--surface-alt)',
                  border: '1px solid var(--border)',
                }}
              >
                <div className="bg-white p-4 rounded-xl border border-black/10 shadow-sm">
                  <QRCodeSVG
                    value={item.text}
                    size={192}
                    level={qrLevel}
                    marginSize={0}
                    title={t('clipboard.qrSvgAria')}
                    aria-label={t('clipboard.qrSvgAria')}
                  />
                </div>
              </div>

              <p
                className="text-xs text-center leading-relaxed px-2"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('clipboard.qrModalCaption')}
              </p>
            </>
          ) : (
            <div
              className="rounded-xl p-4 flex items-start gap-3 bg-amber-500/10 border border-amber-500/30"
              data-testid="clipboard-qr-warning"
            >
              <AlertTriangle
                className="w-5 h-5 shrink-0 mt-0.5"
                style={{ color: 'var(--status-warning-text)' }}
                aria-hidden="true"
              />
              <div className="space-y-1 min-w-0">
                <p
                  className="text-sm font-semibold"
                  style={{ color: 'var(--status-warning-text)' }}
                >
                  {evaluation.reason === 'image'
                    ? t('clipboard.qrModalTitle')
                    : t('clipboard.qrTooLongTitle')}
                </p>
                <p
                  className="text-xs leading-relaxed"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {evaluation.reason === 'image'
                    ? t('clipboard.qrUnsupportedImage')
                    : t('clipboard.qrTooLongDesc', {
                        bytes: evaluation.byteLength.toLocaleString(),
                        maxBytes: evaluation.maxBytes.toLocaleString(),
                      })}
                </p>
              </div>
            </div>
          )}

          {item.kind !== 'image' && item.text && (
            <>
              <div
                className="rounded-xl px-3.5 py-2.5 text-xs font-mono truncate text-center"
                style={{
                  background: 'var(--surface-alt)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-primary)',
                }}
                title={item.text}
                data-testid="clipboard-qr-preview"
              >
                {item.text}
              </div>

              <button
                type="button"
                onClick={() => void handleCopy()}
                className="ab-btn ab-btn-primary w-full h-10 text-xs sm:text-sm"
                data-testid="clipboard-qr-copy-btn"
              >
                {copied ? (
                  <>
                    <M3CheckIcon className="w-4 h-4" />
                    <span>{t('common.copied')}</span>
                  </>
                ) : (
                  <>
                    <M3CopyIcon className="w-4 h-4" />
                    <span>{t('clipboard.qrCopyText')}</span>
                  </>
                )}
              </button>
            </>
          )}
        </>
      )}
    </AccessibleModal>
  );
};
