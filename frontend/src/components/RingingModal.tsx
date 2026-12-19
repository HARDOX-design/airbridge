import React, { useId } from 'react';
import { motion } from 'framer-motion';
import { Volume2, CheckCircle } from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { useTranslation } from '../i18n';

interface RingingModalProps {
  isOpen: boolean;
  ringSource: string;
  onDismiss: () => void;
}

export const RingingModal: React.FC<RingingModalProps> = ({
  isOpen,
  ringSource,
  onDismiss,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const descriptionId = useId();

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onDismiss}
      role="alertdialog"
      ariaLabelledBy={titleId}
      ariaDescribedBy={descriptionId}
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-x-hidden overflow-y-auto"
      backdropClassName="!bg-[#090C12]/65 !backdrop-blur-xl"
      className="max-w-sm border-2 border-red-500/45 p-7 text-center"
      panelInitial={{ opacity: 0, scale: 0.96, filter: 'blur(4px)', y: 6 }}
      panelAnimate={{ opacity: 1, scale: 1, filter: 'blur(0px)', y: 0 }}
      panelExit={{ opacity: 0, scale: 0.97, filter: 'blur(3px)', y: 4 }}
    >
      {/* Pulsing Alert Icon */}
      <motion.div
        animate={{ scale: [1, 1.08, 1] }}
        transition={{ repeat: Infinity, duration: 1.2, ease: 'easeInOut' }}
        className="w-20 h-20 mx-auto rounded-3xl bg-red-500/15 text-ab-danger flex items-center justify-center mb-4 shadow-sm"
      >
        <Volume2 className="w-10 h-10" />
      </motion.div>

      <h3 id={titleId} className="font-display text-2xl font-extrabold tracking-tight text-[#0F1115] dark:text-[#F3F4F6]">
        {t('ringing.title')}
      </h3>
      <p id={descriptionId} className="text-xs text-ab-textSecondary mt-1.5">
        {t('ringing.from', { source: ringSource || t('common.unknownDevice') })}
      </p>

      <button
        type="button"
        onClick={onDismiss}
        className="apple-press mt-6 w-full py-3 px-6 rounded-2xl font-bold text-sm ab-btn-danger shadow-lg transition-colors flex items-center justify-center gap-2"
      >
        <CheckCircle className="w-4 h-4" />
        <span>{t('ringing.dismiss')}</span>
      </button>
    </AccessibleModal>
  );
};
