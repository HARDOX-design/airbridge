import React, { useState, useRef, useId, useEffect, useCallback } from 'react';
import { AlertTriangle, Folder, Layers, Lock, RefreshCw, ShieldAlert, Users, X, Zap } from 'lucide-react';
import { M3CameraIcon, M3SendIcon } from './M3Icons';
import { AccessibleModal } from './AccessibleModal';
import { LiveStatusRegion } from './LiveStatusRegion';
import { UploadEncryptionPanel, UploadEncryptionToggle } from './UploadEncryptionControls';
import { useTranslation } from '../i18n';
import { createCameraSnapFile, type CameraSnapSendResult } from '../utils/cameraSnap';
import { isWebCryptoAvailable } from '../utils/e2ee';
import { normalizeVaultDir } from '../utils/vaultExplorer';
import type { TraversedFile } from '../utils/folderUpload';

export interface CameraRapidSnapProps {
  isOpen: boolean;
  onClose: () => void;
  onSendSnap: (files: TraversedFile[]) => CameraSnapSendResult | Promise<CameraSnapSendResult> | void;
  recipientSummary?: string;
  currentVaultDir?: string;
  instantSend?: boolean;
  stagedItemCount?: number;
  encryptEnabled?: boolean;
  encryptPassphrase?: string;
  httpsSwitchUrl?: string | null;
  onToggleEncrypt?: () => void;
  onChangeEncryptPassphrase?: (value: string) => void;
  isOfficeLocked?: boolean;
  uploadsDisabled?: boolean;
}

export const CameraRapidSnap: React.FC<CameraRapidSnapProps> = ({
  isOpen,
  onClose,
  onSendSnap,
  recipientSummary,
  currentVaultDir = '',
  instantSend = true,
  stagedItemCount = 0,
  encryptEnabled = false,
  encryptPassphrase = '',
  httpsSwitchUrl = null,
  onToggleEncrypt,
  onChangeEncryptPassphrase,
  isOfficeLocked = false,
  uploadsDisabled = false,
}) => {
  const { t, locale } = useTranslation();
  const titleId = useId();
  const [capturedFile, setCapturedFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const captureButtonRef = useRef<HTMLButtonElement | null>(null);

  const webCryptoReady = isWebCryptoAvailable();
  const encryptionActive = Boolean(encryptEnabled && webCryptoReady);
  const willStage = !instantSend || stagedItemCount > 0;
  const normalizedVaultDir = normalizeVaultDir(currentVaultDir);

  useEffect(() => {
    if (!previewUrl) return undefined;
    return () => {
      URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const resetFileInput = useCallback(() => {
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }, []);

  const handleCapture = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setSubmitError(null);
    setCapturedFile(file);
    setPreviewUrl(URL.createObjectURL(file));
  };

  const handleClearPhoto = () => {
    setSubmitError(null);
    setCapturedFile(null);
    setPreviewUrl(null);
    resetFileInput();
  };

  const handleRetake = () => {
    resetFileInput();
    fileInputRef.current?.click();
  };

  const handleToggleEncrypt = () => {
    setSubmitError(null);
    onToggleEncrypt?.();
  };

  const handleChangePassphrase = (value: string) => {
    setSubmitError(null);
    onChangeEncryptPassphrase?.(value);
  };

  const handleSend = async () => {
    if (!capturedFile || isSubmitting) return;
    setSubmitError(null);
    const trimmedNote = note.trim();
    const preparedFile = createCameraSnapFile(capturedFile, trimmedNote);
    setIsSubmitting(true);
    try {
      const result = await onSendSnap([{ file: preparedFile, relativePath: preparedFile.name }]);
      if (result && !result.accepted) {
        setSubmitError(result.error);
        return;
      }
      setCapturedFile(null);
      setPreviewUrl(null);
      setNote('');
      setSubmitError(null);
      resetFileInput();
      onClose();
    } finally {
      setIsSubmitting(false);
    }
  };

  const safePreviewUrl = previewUrl && previewUrl.startsWith('blob:') ? encodeURI(previewUrl) : null;
  const stageModeLabel =
    stagedItemCount > 0
      ? t('camera.stageModeWithQueue', { count: stagedItemCount.toLocaleString(locale) })
      : t('camera.stageModeNote');

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      initialFocusRef={captureButtonRef}
      focusTransitionKey={capturedFile && safePreviewUrl ? 'preview' : 'capture'}
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 overflow-x-hidden overflow-y-auto"
      className="max-w-md w-full max-h-[90dvh] flex flex-col p-5 sm:p-6 transition-colors"
      panelInitial={{ opacity: 0, scale: 0.96, filter: 'blur(4px)', y: 6 }}
      panelAnimate={{ opacity: 1, scale: 1, filter: 'blur(0px)', y: 0 }}
      panelExit={{ opacity: 0, scale: 0.97, filter: 'blur(3px)', y: 4 }}
    >
      {/* Close Button */}
      <button
        type="button"
        onClick={onClose}
        className="group apple-press absolute top-4 end-4 w-8 h-8 rounded-full bg-black/[0.05] dark:bg-white/[0.08] hover:bg-black/[0.1] dark:hover:bg-white/[0.14] text-[#64748B] dark:text-[#94A3B8] flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
        aria-label={t('common.close')}
      >
        <X className="w-4 h-4 transition-transform duration-200 group-hover:rotate-90" aria-hidden="true" />
      </button>

      <div className="shrink-0 text-center mb-3.5">
        <div className="inline-flex p-3 rounded-2xl bg-[#10B981]/15 text-[#10B981] border border-[#10B981]/25 mb-2 shadow-sm">
          <M3CameraIcon className="w-6 h-6" />
        </div>
        <h3 id={titleId} className="font-display text-lg sm:text-xl font-extrabold tracking-tight text-[#0F1115] dark:text-[#F3F4F6]">
          {t('camera.title')}
        </h3>
        <p className="text-xs text-[var(--text-secondary)] mt-0.5">
          {t('tools.cameraSnapDesc')}
        </p>
      </div>

      {/* Hidden Camera Input */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={handleCapture}
      />

      <div className="flex-1 min-h-0 overflow-y-auto space-y-3 px-0.5 py-0.5">
        {/* Active Transfer Stage Context Strip */}
        <div
          className="rounded-xl p-3 space-y-2.5 text-start"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
          }}
          data-testid="camera-transfer-context"
        >
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
            {recipientSummary && (
              <div className="inline-flex items-center gap-1.5 min-w-0 max-w-full" data-testid="camera-recipient-summary">
                <Users className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
                <span style={{ color: 'var(--text-secondary)' }}>{t('stagingQueue.targetPeers')}:</span>
                <strong className="font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                  {recipientSummary}
                </strong>
              </div>
            )}

            <div className="inline-flex items-center gap-1.5 min-w-0 max-w-full" data-testid="camera-vault-folder">
              <Folder className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
              <span style={{ color: 'var(--text-secondary)' }}>{t('camera.destinationFolder')}:</span>
              <strong className="font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                {normalizedVaultDir || t('camera.vaultRoot')}
              </strong>
            </div>
          </div>

          <div
            className="flex flex-wrap items-center justify-between gap-2 pt-2"
            style={{ borderTop: '1px solid var(--border)' }}
          >
            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
              <span
                className="inline-flex items-center gap-1 text-[11px] font-medium"
                style={{ color: willStage ? 'var(--accent)' : 'var(--text-secondary)' }}
                data-testid="camera-delivery-mode"
              >
                {willStage ? (
                  <Layers className="w-3 h-3 shrink-0" aria-hidden="true" />
                ) : (
                  <Zap className="w-3 h-3 shrink-0" aria-hidden="true" />
                )}
                <span>{willStage ? stageModeLabel : t('radar.instantSendOn')}</span>
              </span>

              {isOfficeLocked && (
                <span
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-rose-500/10 border border-rose-500/30"
                  style={{ color: 'var(--status-danger-text)' }}
                  data-testid="camera-room-locked-badge"
                >
                  <Lock className="w-3 h-3 shrink-0" aria-hidden="true" />
                  <span>{t('camera.roomLockedBadge')}</span>
                </span>
              )}

              {!isOfficeLocked && uploadsDisabled && (
                <span
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-rose-500/10 border border-rose-500/30"
                  style={{ color: 'var(--status-danger-text)' }}
                  data-testid="camera-uploads-disabled-badge"
                >
                  <ShieldAlert className="w-3 h-3 shrink-0" aria-hidden="true" />
                  <span>{t('camera.uploadsDisabledBadge')}</span>
                </span>
              )}
            </div>

            {onToggleEncrypt && (
              <UploadEncryptionToggle
                encryptEnabled={encryptEnabled}
                encryptionActive={encryptionActive}
                onToggle={handleToggleEncrypt}
                size="sm"
              />
            )}
          </div>

          {onToggleEncrypt && encryptEnabled && (
            <div className="[&>div]:mb-0 pt-0.5">
              <UploadEncryptionPanel
                encryptEnabled={encryptEnabled}
                webCryptoReady={webCryptoReady}
                encryptPassphrase={encryptPassphrase}
                onChangeEncryptPassphrase={handleChangePassphrase}
                httpsSwitchUrl={httpsSwitchUrl}
                variant="staging"
              />
            </div>
          )}
        </div>

        {/* Inline Validation / Guardrail Error Alert */}
        <LiveStatusRegion
          politeness="assertive"
          active={Boolean(submitError)}
          data-testid="camera-snap-error"
        >
          {submitError && (
            <div
              role="alert"
              className="flex items-start gap-2 px-3 py-2.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-start"
            >
              <AlertTriangle
                className="w-4 h-4 shrink-0 mt-0.5"
                style={{ color: 'var(--status-danger-text)' }}
                aria-hidden="true"
              />
              <p className="text-xs font-medium" style={{ color: 'var(--status-danger-text)' }}>
                {submitError}
              </p>
            </div>
          )}
        </LiveStatusRegion>

        {capturedFile && safePreviewUrl ? (
          <div className="space-y-3">
            <div className="relative max-h-48 sm:max-h-56 rounded-2xl overflow-hidden bg-black/[0.04] dark:bg-white/[0.04] border border-black/[0.08] dark:border-white/[0.08]">
              <img
                src={safePreviewUrl}
                alt={t('camera.previewAlt')}
                className="w-full h-auto max-h-48 sm:max-h-56 object-contain mx-auto"
              />
              <button
                type="button"
                onClick={handleClearPhoto}
                aria-label={t('camera.clearPhoto')}
                className="apple-press absolute top-2 end-2 p-2 rounded-full bg-black/60 text-white hover:bg-black/80 backdrop-blur-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
              >
                <RefreshCw className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={t('camera.notePlaceholder')}
              aria-label={t('camera.noteAria')}
              className="ab-input text-xs px-4 py-2.5 font-sans"
            />
          </div>
        ) : (
          <div className="py-6 flex flex-col items-center justify-center">
            <button
              ref={captureButtonRef}
              type="button"
              onClick={handleRetake}
              className="apple-press w-24 h-24 rounded-2xl bg-[var(--surface-alt)] hover:bg-[var(--surface-hover)] border border-[var(--input-border)] flex flex-col items-center justify-center gap-2 text-[var(--status-success-text)] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
            >
              <M3CameraIcon className="w-8 h-8" />
              <span className="text-[11px] font-semibold">{t('camera.capture')}</span>
            </button>
            <p className="text-xs text-[var(--text-secondary)] mt-3.5 font-medium">
              {t('camera.tapHint')}
            </p>
          </div>
        )}
      </div>

      {capturedFile && safePreviewUrl && (
        <div
          className="shrink-0 flex items-center gap-3 pt-3 mt-3"
          style={{ borderTop: '1px solid var(--border)' }}
        >
          <button
            ref={captureButtonRef}
            type="button"
            onClick={handleRetake}
            className="ab-btn ab-btn-ghost flex-1 py-2.5 text-xs"
          >
            {t('camera.retake')}
          </button>

          <button
            type="button"
            onClick={() => void handleSend()}
            disabled={isSubmitting}
            className="ab-btn ab-btn-primary flex-[2] py-2.5 px-5 text-xs sm:text-sm"
            data-testid="camera-send-btn"
          >
            <M3SendIcon className="w-4 h-4" />
            <span>{willStage ? t('camera.addToStage') : t('camera.send')}</span>
          </button>
        </div>
      )}
    </AccessibleModal>
  );
};
