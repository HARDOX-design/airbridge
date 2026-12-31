import { serverUrl } from '../utils/serverUrl';
import React, { useState, useRef, useId, useEffect, useCallback } from 'react';
import { RefreshCw, X, Loader2, AlertCircle } from 'lucide-react';
import confetti from 'canvas-confetti';
import { M3CameraIcon, M3SendIcon } from './M3Icons';
import { getAuthHeaders } from '../utils/device';
import { uploadCameraSnapWithPreflight } from '../utils/cameraSnapUpload';
import { AccessibleModal } from './AccessibleModal';
import { useTranslation } from '../i18n';

interface CameraRapidSnapProps {
  isOpen: boolean;
  onClose: () => void;
  deviceName: string;
  showToast: (msg: string, type?: 'info' | 'success' | 'error' | 'warning') => void;
  confettiEnabled: boolean;
}

type TransferPhase = 'idle' | 'preflight' | 'pending' | 'uploading';

export const CameraRapidSnap: React.FC<CameraRapidSnapProps> = ({
  isOpen,
  onClose,
  deviceName,
  showToast,
  confettiEnabled,
}) => {
  const { t, translatePreflightError } = useTranslation();
  const titleId = useId();
  const noteInputId = useId();
  const [photoData, setPhotoData] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [transferPhase, setTransferPhase] = useState<TransferPhase>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const isBusy = transferPhase !== 'idle';
  const isPendingApproval = transferPhase === 'pending';

  const abortActiveTransfer = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
  }, []);

  const resetFileInput = useCallback(() => {
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }, []);

  useEffect(() => {
    if (!isOpen) {
      abortActiveTransfer();
    }
  }, [isOpen, abortActiveTransfer]);

  useEffect(() => {
    return () => {
      abortActiveTransfer();
    };
  }, [abortActiveTransfer]);

  const handleClose = useCallback(() => {
    abortActiveTransfer();
    setTransferPhase('idle');
    onClose();
  }, [abortActiveTransfer, onClose]);

  const handleCapture = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      const reader = new FileReader();
      reader.onload = (uploadEvent) => {
        setPhotoData(uploadEvent.target?.result as string);
        setErrorMessage(null);
      };
      reader.readAsDataURL(file);
    }
  };

  const handleClearPhoto = () => {
    abortActiveTransfer();
    setTransferPhase('idle');
    setPhotoData(null);
    setErrorMessage(null);
    resetFileInput();
  };

  const handleRetake = () => {
    abortActiveTransfer();
    setTransferPhase('idle');
    setErrorMessage(null);
    resetFileInput();
    fileInputRef.current?.click();
  };

  const handleCancelPending = () => {
    abortActiveTransfer();
    setTransferPhase('idle');
  };

  const handleSendToMac = async () => {
    if (!photoData || isBusy) return;

    const controller = new AbortController();
    abortControllerRef.current = controller;
    setErrorMessage(null);
    setTransferPhase('preflight');

    try {
      const blob = await (await fetch(photoData, { signal: controller.signal })).blob();
      const filename = `AndroidSnap_${Date.now()}.jpg`;

      const result = await uploadCameraSnapWithPreflight({
        blob,
        filename,
        sender: deviceName,
        note,
        preflightUrl: serverUrl('/api/upload-preflight'),
        preflightStatusUrl: (sessionId) =>
          serverUrl(`/api/upload-preflight/${encodeURIComponent(sessionId)}/status?waitMs=5000`),
        uploadUrl: serverUrl('/api/upload-snap'),
        getAuthHeaders,
        translatePreflightError: (errorCode, fallback) =>
          translatePreflightError(errorCode, fallback),
        fallbackUploadError: t('camera.sendFailed'),
        onPending: () => {
          if (!controller.signal.aborted) {
            setTransferPhase('pending');
          }
        },
        onUploading: () => {
          if (!controller.signal.aborted) {
            setTransferPhase('uploading');
          }
        },
        signal: controller.signal,
      });

      if (result.status === 'uploaded') {
        if (confettiEnabled) {
          confetti({
            particleCount: 40,
            spread: 60,
            origin: { y: 0.7 },
            colors: ['#10B981', '#3B82F6', '#60A5FA'],
          });
        }
        showToast(t('camera.sentToast'), 'success');
        setPhotoData(null);
        setNote('');
        setErrorMessage(null);
        resetFileInput();
        onClose();
      } else if (result.status === 'failed') {
        setErrorMessage(result.error);
        showToast(result.error, 'error');
      }
    } catch {
      if (!controller.signal.aborted) {
        const fallback = t('camera.sendFailed');
        setErrorMessage(fallback);
        showToast(fallback, 'error');
      }
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      setTransferPhase('idle');
    }
  };

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={handleClose}
      role="dialog"
      ariaLabelledBy={titleId}
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-x-hidden overflow-y-auto"
      className="max-w-md p-6 sm:p-7 transition-colors"
      panelInitial={{ opacity: 0, scale: 0.96, filter: 'blur(4px)', y: 6 }}
      panelAnimate={{ opacity: 1, scale: 1, filter: 'blur(0px)', y: 0 }}
      panelExit={{ opacity: 0, scale: 0.97, filter: 'blur(3px)', y: 4 }}
    >
      {/* Close Button */}
      <button
        type="button"
        onClick={handleClose}
        className="group apple-press absolute top-4 end-4 w-8 h-8 rounded-full bg-black/[0.05] dark:bg-white/[0.08] hover:bg-black/[0.1] dark:hover:bg-white/[0.14] text-[#64748B] dark:text-[#94A3B8] flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
        aria-label={t('common.close')}
      >
        <X className="w-4 h-4 transition-transform duration-200 group-hover:rotate-90" aria-hidden="true" />
      </button>

      <div className="text-center mb-5">
        <div className="inline-flex p-3.5 rounded-2xl bg-[#10B981]/15 text-[#10B981] border border-[#10B981]/25 mb-2.5 shadow-sm">
          <M3CameraIcon className="w-7 h-7" />
        </div>
        <h3 id={titleId} className="font-display text-xl font-extrabold tracking-tight text-[#0F1115] dark:text-[#F3F4F6]">
          {t('camera.title')}
        </h3>
        <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-1">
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

      {photoData ? (
        <div className="space-y-3.5">
          <div className="relative max-h-60 rounded-2xl overflow-hidden bg-black/[0.04] dark:bg-white/[0.04] border border-black/[0.08] dark:border-white/[0.08]">
            <img
              src={photoData}
              alt={t('camera.previewAlt')}
              className="w-full h-auto max-h-60 object-contain mx-auto"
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

          <div>
            <label htmlFor={noteInputId} className="sr-only">
              {t('camera.noteLabel')}
            </label>
            <input
              id={noteInputId}
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={t('camera.notePlaceholder')}
              disabled={isBusy}
              className="ab-input text-xs px-4 py-2.5 font-sans disabled:opacity-60"
            />
          </div>

          {isPendingApproval && (
            <div
              role="status"
              aria-live="polite"
              data-testid="camera-snap-pending-banner"
              className="rounded-xl bg-[#FFFBEB] dark:bg-amber-950/35 border border-[#F59E0B]/40 dark:border-amber-500/35 px-3.5 py-2.5 flex items-center justify-between gap-2.5"
            >
              <div className="flex items-start gap-2.5 min-w-0">
                <Loader2
                  className="w-4 h-4 text-[#B45309] dark:text-amber-300 animate-spin shrink-0 mt-0.5"
                  aria-hidden="true"
                />
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-[#92400E] dark:text-amber-200 leading-snug">
                    {t('camera.waitingApprovalTitle')}
                  </p>
                  <p className="text-[11px] text-[#B45309] dark:text-amber-300/90 leading-snug">
                    {t('camera.waitingApprovalDesc')}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={handleCancelPending}
                className="apple-press shrink-0 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-[#92400E] dark:text-amber-200 hover:bg-[#F59E0B]/15 dark:hover:bg-amber-500/20 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
              >
                {t('camera.cancelWait')}
              </button>
            </div>
          )}

          {errorMessage && !isBusy && (
            <div
              role="alert"
              data-testid="camera-snap-error-banner"
              className="rounded-xl bg-red-500/10 dark:bg-red-500/15 border border-red-500/30 px-3.5 py-2.5 flex items-center justify-between gap-2.5"
            >
              <div className="flex items-start gap-2 min-w-0">
                <AlertCircle
                  className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0 mt-0.5"
                  aria-hidden="true"
                />
                <p className="text-xs font-medium text-red-700 dark:text-red-300 break-words leading-snug">
                  {errorMessage}
                </p>
              </div>
              <button
                type="button"
                onClick={handleSendToMac}
                className="apple-press shrink-0 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-red-700 dark:text-red-300 hover:bg-red-500/15 dark:hover:bg-red-500/20 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
              >
                {t('common.retry')}
              </button>
            </div>
          )}

          <div className="flex items-center gap-3 pt-0.5">
            <button
              type="button"
              onClick={handleRetake}
              disabled={isBusy}
              className="ab-btn ab-btn-ghost flex-1 min-h-[44px] py-2.5 text-xs disabled:opacity-50"
            >
              {t('camera.retake')}
            </button>

            <button
              type="button"
              onClick={handleSendToMac}
              disabled={isBusy}
              className="ab-btn ab-btn-primary flex-[1.6] min-h-[44px] py-2.5 px-4 text-xs sm:text-sm"
            >
              {isBusy ? (
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              ) : (
                <M3SendIcon className="w-4 h-4" />
              )}
              <span>{errorMessage && !isBusy ? t('camera.retrySend') : t('camera.send')}</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="py-8 flex flex-col items-center justify-center">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="apple-press w-24 h-24 rounded-2xl bg-[#F1F5F9] dark:bg-[#181C26] hover:bg-[#E2E8F0] dark:hover:bg-[#1F2430] border border-[#E2E8F0] dark:border-white/[0.1] flex flex-col items-center justify-center gap-2 text-[#10B981] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
          >
            <M3CameraIcon className="w-8 h-8" />
            <span className="text-[11px] font-semibold">{t('camera.capture')}</span>
          </button>
          <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-4 font-medium">
            {t('camera.tapToCapture')}
          </p>
        </div>
      )}
    </AccessibleModal>
  );
};
