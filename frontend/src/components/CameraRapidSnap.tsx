import { serverUrl } from '../utils/serverUrl';
import React, { useState, useRef, useId } from 'react';
import { RefreshCw, X, Sparkles } from 'lucide-react';
import confetti from 'canvas-confetti';
import { M3CameraIcon, M3SendIcon } from './M3Icons';
import { getAuthHeaders } from '../utils/device';
import { AccessibleModal } from './AccessibleModal';
import { useTranslation } from '../i18n';

interface CameraRapidSnapProps {
  isOpen: boolean;
  onClose: () => void;
  deviceName: string;
  showToast: (msg: string) => void;
  confettiEnabled: boolean;
}

export const CameraRapidSnap: React.FC<CameraRapidSnapProps> = ({
  isOpen,
  onClose,
  deviceName,
  showToast,
  confettiEnabled,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const [photoData, setPhotoData] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [isSending, setIsSending] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleCapture = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      const reader = new FileReader();
      reader.onload = (uploadEvent) => {
        setPhotoData(uploadEvent.target?.result as string);
      };
      reader.readAsDataURL(file);
    }
  };

  const handleSendToMac = async () => {
    if (!photoData) return;

    setIsSending(true);
    try {
      const blob = await (await fetch(photoData)).blob();
      const formData = new FormData();
      const filename = `AndroidSnap_${Date.now()}.jpg`;
      formData.append('file', blob, filename);
      formData.append('sender', deviceName);
      if (note) formData.append('note', note);

      const res = await fetch(serverUrl('/api/upload-snap'), {
        method: 'POST',
        headers: getAuthHeaders(),
        body: formData,
      });

      if (res.ok) {
        if (confettiEnabled) {
          confetti({
            particleCount: 40,
            spread: 60,
            origin: { y: 0.7 },
            colors: ['#10B981', '#3B82F6', '#60A5FA'],
          });
        }
        showToast('Photo beamed straight to your Host Vault');
        setPhotoData(null);
        setNote('');
        onClose();
      } else {
        showToast('Failed to send photo');
      }
    } catch {
      showToast('Error sending photo');
    } finally {
      setIsSending(false);
    }
  };

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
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
              <div className="space-y-4">
                <div className="relative max-h-72 rounded-2xl overflow-hidden bg-black/[0.04] dark:bg-white/[0.04] border border-black/[0.08] dark:border-white/[0.08]">
                  <img
                    src={photoData}
                    alt="Snapped"
                    className="w-full h-auto max-h-72 object-contain mx-auto"
                  />
                  <button
                    onClick={() => setPhotoData(null)}
                    className="apple-press absolute top-2 end-2 p-2 rounded-full bg-black/60 text-white hover:bg-black/80 backdrop-blur-sm"
                  >
                    <RefreshCw className="w-4 h-4" />
                  </button>
                </div>

                <input
                  type="text"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Optional label (e.g. Receipt, Passport, Note)..."
                  className="ab-input text-xs px-4 py-2.5 font-sans"
                />

                <div className="flex items-center gap-3">
                  <button
                    onClick={() => fileInputRef.current?.click()}
                    className="ab-btn ab-btn-ghost flex-1 py-2.5 text-xs"
                  >
                    Retake
                  </button>

                  <button
                    onClick={handleSendToMac}
                    disabled={isSending}
                    className="ab-btn ab-btn-primary flex-[2] py-2.5 px-5 text-xs sm:text-sm"
                  >
                    {isSending ? (
                      <Sparkles className="w-4 h-4 animate-spin" />
                    ) : (
                      <M3SendIcon className="w-4 h-4" />
                    )}
                    <span>{t('camera.capture')}</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="py-8 flex flex-col items-center justify-center">
                <button
                  onClick={() => fileInputRef.current?.click()}
                  className="apple-press w-24 h-24 rounded-2xl bg-[#F1F5F9] dark:bg-[#181C26] hover:bg-[#E2E8F0] dark:hover:bg-[#1F2430] border border-[#E2E8F0] dark:border-white/[0.1] flex flex-col items-center justify-center gap-2 text-[#10B981] transition-colors"
                >
                  <M3CameraIcon className="w-8 h-8" />
                  <span className="text-[11px] font-semibold">{t('camera.capture')}</span>
                </button>
                <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-4 font-medium">
                  Tap to open camera and take picture
                </p>
              </div>
            )}
    </AccessibleModal>
  );
};
