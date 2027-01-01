import React, { useState, useRef, useId, useEffect, useCallback } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { M3CameraIcon, M3SendIcon } from './M3Icons';
import { AccessibleModal } from './AccessibleModal';
import { useTranslation } from '../i18n';
import { createCameraSnapFile } from '../utils/cameraSnap';
import type { TraversedFile } from '../utils/folderUpload';

interface CameraRapidSnapProps {
  isOpen: boolean;
  onClose: () => void;
  onSendSnap: (files: TraversedFile[]) => void;
}

export const CameraRapidSnap: React.FC<CameraRapidSnapProps> = ({
  isOpen,
  onClose,
  onSendSnap,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const [capturedFile, setCapturedFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const captureButtonRef = useRef<HTMLButtonElement | null>(null);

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
    setCapturedFile(file);
    setPreviewUrl(URL.createObjectURL(file));
  };

  const handleClearPhoto = () => {
    setCapturedFile(null);
    setPreviewUrl(null);
    resetFileInput();
  };

  const handleRetake = () => {
    resetFileInput();
    fileInputRef.current?.click();
  };

  const handleSend = () => {
    if (!capturedFile) return;
    const trimmedNote = note.trim();
    const preparedFile = createCameraSnapFile(capturedFile, trimmedNote);
    setCapturedFile(null);
    setPreviewUrl(null);
    setNote('');
    resetFileInput();
    onSendSnap([{ file: preparedFile, relativePath: preparedFile.name }]);
    onClose();
  };

  const safePreviewUrl = previewUrl && previewUrl.startsWith('blob:') ? encodeURI(previewUrl) : null;

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      initialFocusRef={captureButtonRef}
      focusTransitionKey={capturedFile && safePreviewUrl ? 'preview' : 'capture'}
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-x-hidden overflow-y-auto"
      className="max-w-md p-6 sm:p-7 transition-colors"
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

      <div className="text-center mb-5">
        <div className="inline-flex p-3.5 rounded-2xl bg-[#10B981]/15 text-[#10B981] border border-[#10B981]/25 mb-2.5 shadow-sm">
          <M3CameraIcon className="w-7 h-7" />
        </div>
        <h3 id={titleId} className="font-display text-xl font-extrabold tracking-tight text-[#0F1115] dark:text-[#F3F4F6]">
          {t('camera.title')}
        </h3>
        <p className="text-xs text-[var(--text-secondary)] mt-1">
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

      {capturedFile && safePreviewUrl ? (
        <div className="space-y-4">
          <div className="relative max-h-72 rounded-2xl overflow-hidden bg-black/[0.04] dark:bg-white/[0.04] border border-black/[0.08] dark:border-white/[0.08]">
            <img
              src={safePreviewUrl}
              alt={t('camera.previewAlt')}
              className="w-full h-auto max-h-72 object-contain mx-auto"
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

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={handleRetake}
              className="ab-btn ab-btn-ghost flex-1 py-2.5 text-xs"
            >
              {t('camera.retake')}
            </button>

            <button
              type="button"
              onClick={handleSend}
              className="ab-btn ab-btn-primary flex-[2] py-2.5 px-5 text-xs sm:text-sm"
            >
              <M3SendIcon className="w-4 h-4" />
              <span>{t('camera.send')}</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="py-8 flex flex-col items-center justify-center">
          <button
            ref={captureButtonRef}
            type="button"
            onClick={handleRetake}
            className="apple-press w-24 h-24 rounded-2xl bg-[var(--surface-alt)] hover:bg-[var(--surface-hover)] border border-[var(--input-border)] flex flex-col items-center justify-center gap-2 text-[var(--status-success-text)] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
          >
            <M3CameraIcon className="w-8 h-8" />
            <span className="text-[11px] font-semibold">{t('camera.capture')}</span>
          </button>
          <p className="text-xs text-[var(--text-secondary)] mt-4 font-medium">
            {t('camera.tapHint')}
          </p>
        </div>
      )}
    </AccessibleModal>
  );
};
