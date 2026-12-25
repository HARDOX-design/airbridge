import React, { useCallback, useEffect, useId, useRef } from 'react';
import { m, AnimatePresence, useReducedMotion } from 'framer-motion';
import {
  X,
  MonitorSmartphone,
  Laptop,
  Smartphone,
  Cable,
  Download,
  Radio,
  Check,
  CheckCircle2,
  Info,
  ExternalLink,
  ArrowRight,
} from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { useFocusTransition } from '../hooks/useFocusTransition';
import { useTranslation } from '../i18n';
import {
  useOnTheGoSetup,
  DESKTOP_OS_OPTIONS,
  MOBILE_OS_OPTIONS,
  MODE_OPTIONS,
  type OnTheGoTab,
} from '../hooks/useOnTheGoSetup';

export type { OnTheGoTab };

const EASE_OUT_EXPO: [number, number, number, number] = [0.22, 1, 0.36, 1];
const SUCCESS_STEP_ACCENT_CLASS = 'bg-[#047857] dark:bg-[#34D399] text-white dark:text-[#0B0D11]';

interface OnTheGoModalProps {
  isOpen: boolean;
  onClose: () => void;
  deferredPrompt: unknown;
  onInstallPwa: () => void;
  initialTab?: OnTheGoTab;
}

const stepPanelVariants = {
  initial: ({ dir, reduced }: { dir: number; reduced: boolean }) =>
    reduced ? { opacity: 0 } : { opacity: 0, x: dir * 18 },
  animate: {
    opacity: 1,
    x: 0,
  },
  exit: ({ dir, reduced }: { dir: number; reduced: boolean }) =>
    reduced ? { opacity: 0 } : { opacity: 0, x: dir * -14 },
};

export const OnTheGoModal: React.FC<OnTheGoModalProps> = ({
  isOpen,
  onClose,
  deferredPrompt,
  onInstallPwa,
  initialTab,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const progressLabelId = useId();
  const shouldReduceMotion = Boolean(useReducedMotion());
  const step1HeadingRef = useRef<HTMLHeadingElement | null>(null);
  const step2HeadingRef = useRef<HTMLHeadingElement | null>(null);
  const firstChecklistStepRef = useRef<HTMLButtonElement | null>(null);
  const pendingStepFocusRef = useRef<1 | 2 | null>(null);
  const { scheduleFocus, cancel: cancelFocusTransition } = useFocusTransition();

  useEffect(() => {
    if (!isOpen) {
      pendingStepFocusRef.current = null;
      cancelFocusTransition();
    }
  }, [cancelFocusTransition, isOpen]);

  const {
    state,
    detectedDefaults,
    checklist,
    completedCount,
    totalCount,
    progressPercent,
    pwaStatus,
    setDesktopOs,
    setMobileOs,
    setMode,
    confirmDevicesAndContinue,
    goToDeviceSelection,
    toggleStep,
    resetCurrentProgress,
  } = useOnTheGoSetup({
    initialMode: initialTab,
    deferredPrompt,
  });

  const firstUncheckedStepId = checklist.steps.find(
    (item) => !state.checkedSteps[item.id]
  )?.id;

  const desktopShortLabel =
    DESKTOP_OS_OPTIONS.find((opt) => opt.id === state.desktopOs)?.shortLabel ?? 'Computer';
  const mobileShortLabel =
    MOBILE_OS_OPTIONS.find((opt) => opt.id === state.mobileOs)?.shortLabel ?? 'Phone';

  const stepDirection = state.step === 2 ? 1 : -1;

  const handleContinueToSetup = useCallback(() => {
    pendingStepFocusRef.current = 2;
    confirmDevicesAndContinue();
  }, [confirmDevicesAndContinue]);

  const handleGoToDeviceSelection = useCallback(() => {
    pendingStepFocusRef.current = 1;
    goToDeviceSelection();
  }, [goToDeviceSelection]);

  const handleResetProgress = useCallback(() => {
    resetCurrentProgress();
    scheduleFocus(() => firstChecklistStepRef.current);
  }, [resetCurrentProgress, scheduleFocus]);

  const handleStep1HeadingRef = useCallback(
    (el: HTMLHeadingElement | null) => {
      step1HeadingRef.current = el;
      if (el && pendingStepFocusRef.current === 1) {
        pendingStepFocusRef.current = null;
        scheduleFocus(() => step1HeadingRef.current);
      }
    },
    [scheduleFocus]
  );

  const handleStep2HeadingRef = useCallback(
    (el: HTMLHeadingElement | null) => {
      step2HeadingRef.current = el;
      if (el && pendingStepFocusRef.current === 2) {
        pendingStepFocusRef.current = null;
        scheduleFocus(() => step2HeadingRef.current);
      }
    },
    [scheduleFocus]
  );

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-x-hidden overflow-y-auto"
      className="max-w-[620px] p-6 sm:p-7 max-h-[90vh] overflow-y-auto transition-colors"
      panelInitial={{ opacity: 0, scale: 0.96, filter: 'blur(4px)', y: 6 }}
      panelAnimate={{ opacity: 1, scale: 1, filter: 'blur(0px)', y: 0 }}
      panelExit={{ opacity: 0, scale: 0.97, filter: 'blur(3px)', y: 4 }}
    >
      {/* Top-Right Circular Close Button */}
      <button
        type="button"
        onClick={onClose}
        className="group apple-press absolute top-5 end-5 w-8 h-8 rounded-full bg-[#F3F4F6] dark:bg-white/[0.08] hover:bg-[#E5E7EB] dark:hover:bg-white/[0.14] text-ab-textSecondary hover:text-[#111827] dark:hover:text-[#FAFAFA] flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]"
        aria-label={t('common.close')}
      >
        <X className="w-4 h-4 transition-transform duration-200 group-hover:rotate-90" aria-hidden="true" />
      </button>

      {/* Modal Header */}
      <div className="text-center mb-5">
        <div className="mx-auto w-11 h-11 rounded-xl bg-[#EFF6FF] dark:bg-[#1E3A8A]/40 text-ab-accent flex items-center justify-center mb-3 shadow-sm">
          <MonitorSmartphone className="w-5 h-5" aria-hidden="true" />
        </div>
        <h2
          id={titleId}
          className="font-display text-xl font-bold tracking-tight text-[#111827] dark:text-[#FAFAFA]"
        >
          {t('onTheGo.title')}
        </h2>
        {state.step === 1 && (
          <p className="text-xs sm:text-sm text-ab-textSecondary mt-1">{t('onTheGo.subtitle')}</p>
        )}

        {/* 2-Step Horizontal Wizard Progress Header */}
        <nav aria-label={t('onTheGo.setupProgress')} className="mt-4">
          <ol className="flex items-center justify-center gap-3">
            <li>
              {state.step === 2 ? (
                <button
                  type="button"
                  onClick={handleGoToDeviceSelection}
                  className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg text-sm font-medium text-ab-textSecondary hover:text-[#111827] dark:hover:text-[#FAFAFA] hover:bg-black/[0.04] dark:hover:bg-white/[0.06] transition-colors min-h-[28px]"
                >
                  <span className="w-5 h-5 rounded-full bg-[#10B981]/15 text-ab-statusSuccess flex items-center justify-center">
                    <Check className="w-3 h-3 stroke-[3]" aria-hidden="true" />
                  </span>
                  <span>{t('onTheGo.stepDevices')}</span>
                </button>
              ) : (
                <div aria-current="step" className="inline-flex items-center gap-1.5 px-2 py-1">
                  <span className="w-5 h-5 rounded-full bg-[#111827] dark:bg-[#FAFAFA] text-white dark:text-[#111113] text-[11px] font-semibold flex items-center justify-center">
                    1
                  </span>
                  <span className="text-sm font-semibold text-[#111827] dark:text-[#FAFAFA]">
                    {t('onTheGo.stepDevices')}
                  </span>
                </div>
              )}
            </li>

            <li className="w-12 h-[1.5px] bg-[#D1D5DB] dark:bg-white/[0.16]" aria-hidden="true" />

            <li>
              {state.step === 2 ? (
                <div aria-current="step" className="inline-flex items-center gap-1.5 px-2 py-1">
                  <span className="w-5 h-5 rounded-full bg-[#111827] dark:bg-[#FAFAFA] text-white dark:text-[#111113] text-[11px] font-semibold flex items-center justify-center">
                    2
                  </span>
                  <span className="text-sm font-semibold text-[#111827] dark:text-[#FAFAFA]">
                    {t('onTheGo.stepSetup')}
                  </span>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={handleContinueToSetup}
                  className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg text-sm font-medium text-ab-textSecondary hover:text-[#111827] dark:hover:text-[#FAFAFA] hover:bg-black/[0.04] dark:hover:bg-white/[0.06] transition-colors min-h-[28px]"
                >
                  <span className="w-5 h-5 rounded-full border border-ab-inputBorder text-ab-textSecondary text-[11px] font-semibold flex items-center justify-center">
                    2
                  </span>
                  <span>{t('onTheGo.stepSetup')}</span>
                </button>
              )}
            </li>
          </ol>
        </nav>
      </div>

      {/* Wizard Step Content */}
      <div className="relative overflow-hidden -m-1.5 p-1.5">
        <AnimatePresence mode="wait" initial={false} custom={{ dir: stepDirection, reduced: shouldReduceMotion }}>
          {state.step === 1 ? (
            <m.div
              key="wizard-step-1"
              custom={{ dir: stepDirection, reduced: shouldReduceMotion }}
              variants={stepPanelVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              transition={{ duration: shouldReduceMotion ? 0.1 : 0.2, ease: EASE_OUT_EXPO }}
              className="space-y-5"
            >
              {/* Computer (Host) Selection */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <h3
                    ref={handleStep1HeadingRef}
                    tabIndex={-1}
                    className="text-xs font-semibold uppercase tracking-wide text-ab-textSecondary flex items-center gap-1.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB] rounded"
                  >
                    <Laptop className="w-3.5 h-3.5" aria-hidden="true" />
                    {t('onTheGo.computerHost')}
                  </h3>
                  {detectedDefaults.detectedPlatform === 'desktop' && (
                    <span className="text-xs text-ab-textSecondary">
                      {t('onTheGo.autoDetected')}
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {DESKTOP_OS_OPTIONS.map((option) => {
                    const isSelected = state.desktopOs === option.id;
                    const isDetected =
                      detectedDefaults.detectedPlatform === 'desktop' &&
                      detectedDefaults.desktopOs === option.id;
                    return (
                      <button
                        key={option.id}
                        type="button"
                        onClick={() => setDesktopOs(option.id)}
                        aria-pressed={isSelected}
                        className={`apple-press min-h-[44px] px-3 py-2.5 rounded-xl border text-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] ${
                          isSelected
                            ? 'bg-[#EFF6FF] dark:bg-[#1E3A8A]/35 border-[#1D4ED8] dark:border-[#60A5FA] text-[#111827] dark:text-[#FAFAFA] font-semibold'
                            : 'bg-white dark:bg-[#16181F] border-ab-inputBorder text-[#111827] dark:text-[#FAFAFA] hover:bg-[#F9FAFB] dark:hover:bg-white/[0.05]'
                        }`}
                      >
                        <span className="block text-sm">{option.label}</span>
                        {isDetected && (
                          <span className="block text-[11px] text-ab-accent font-medium mt-0.5">
                            {t('onTheGo.detected')}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Phone (Receiver) Selection */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-ab-textSecondary flex items-center gap-1.5">
                    <Smartphone className="w-3.5 h-3.5" aria-hidden="true" />
                    {t('onTheGo.phoneReceiver')}
                  </h3>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {MOBILE_OS_OPTIONS.map((option) => {
                    const isSelected = state.mobileOs === option.id;
                    const isDetected =
                      detectedDefaults.detectedPlatform === 'mobile' &&
                      detectedDefaults.mobileOs === option.id;
                    return (
                      <button
                        key={option.id}
                        type="button"
                        onClick={() => setMobileOs(option.id)}
                        aria-pressed={isSelected}
                        className={`apple-press min-h-[44px] px-3 py-2.5 rounded-xl border text-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] ${
                          isSelected
                            ? 'bg-[#EFF6FF] dark:bg-[#1E3A8A]/35 border-[#1D4ED8] dark:border-[#60A5FA] text-[#111827] dark:text-[#FAFAFA] font-semibold'
                            : 'bg-white dark:bg-[#16181F] border-ab-inputBorder text-[#111827] dark:text-[#FAFAFA] hover:bg-[#F9FAFB] dark:hover:bg-white/[0.05]'
                        }`}
                      >
                        <span className="block text-sm">{option.label}</span>
                        {isDetected && (
                          <span className="block text-[11px] text-ab-accent font-medium mt-0.5">
                            {t('onTheGo.detected')}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Connection Mode Selection */}
              <div className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-ab-textSecondary block">
                  {t('onTheGo.offlineMode')}
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {MODE_OPTIONS.map((option) => {
                    const isSelected = state.mode === option.id;
                    const modeTitle = t(option.labelKey);
                    return (
                      <button
                        key={option.id}
                        type="button"
                        onClick={() => setMode(option.id)}
                        aria-pressed={isSelected}
                        className={`apple-press min-h-[56px] px-3 py-2.5 rounded-xl border text-start transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] ${
                          isSelected
                            ? 'bg-[#EFF6FF] dark:bg-[#1E3A8A]/35 border-[#1D4ED8] dark:border-[#60A5FA] text-[#111827] dark:text-[#FAFAFA]'
                            : 'bg-white dark:bg-[#16181F] border-ab-inputBorder text-[#111827] dark:text-[#FAFAFA] hover:bg-[#F9FAFB] dark:hover:bg-white/[0.05]'
                        }`}
                      >
                        <div className="flex items-center gap-1.5 text-sm font-semibold">
                          {option.id === 'install' && (
                            <Download className="w-3.5 h-3.5 text-ab-accent shrink-0" aria-hidden="true" />
                          )}
                          {option.id === 'hotspot' && (
                            <Radio className="w-3.5 h-3.5 text-ab-statusSuccess shrink-0" aria-hidden="true" />
                          )}
                          {option.id === 'usb' && (
                            <Cable className="w-3.5 h-3.5 text-ab-accentPurple shrink-0" aria-hidden="true" />
                          )}
                          <span>{modeTitle}</span>
                        </div>
                        <p className="text-xs text-ab-textSecondary mt-1 leading-snug">
                          {t(option.descriptionKey)}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Step 1 Footer */}
              <div className="pt-2 flex items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={onClose}
                  className="ab-btn ab-btn-ghost !h-10 px-4 text-xs sm:text-sm"
                >
                  {t('common.done')}
                </button>
                <button
                  type="button"
                  onClick={handleContinueToSetup}
                  className="ab-btn ab-btn-primary !h-10 px-5 text-xs sm:text-sm"
                >
                  <span>{t('onTheGo.continueToSetup')}</span>
                  <ArrowRight className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>
            </m.div>
          ) : (
            <m.div
              key="wizard-step-2"
              custom={{ dir: stepDirection, reduced: shouldReduceMotion }}
              variants={stepPanelVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              transition={{ duration: shouldReduceMotion ? 0.1 : 0.2, ease: EASE_OUT_EXPO }}
              className="space-y-4"
            >
              {/* Paired-Device Summary Bar */}
              <div className="bg-[#F3F4F6] dark:bg-[#1E2028] rounded-full px-4 py-2 flex items-center justify-between gap-3 border border-black/[0.05] dark:border-white/[0.07]">
                <span className="text-xs sm:text-sm font-medium text-[#111827] dark:text-[#FAFAFA] truncate">
                  {desktopShortLabel} &harr; {mobileShortLabel} &middot;{' '}
                  <span className="text-ab-textSecondary font-normal">{t(checklist.modeLabelKey)}</span>
                </span>
                <button
                  type="button"
                  onClick={handleGoToDeviceSelection}
                  className="text-xs sm:text-sm font-medium text-ab-accent hover:underline whitespace-nowrap py-1 px-2 -me-1 rounded-md min-h-[28px] transition-colors"
                >
                  {t('onTheGo.changeDevices')}
                </button>
              </div>

              {/* Single Focused Checklist Card */}
              <div className="bg-white dark:bg-[#16181F] border border-[#E5E7EB] dark:border-white/[0.1] rounded-xl p-5 space-y-4">
                {/* 1. Linear Progress Row */}
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3
                      ref={handleStep2HeadingRef}
                      id={progressLabelId}
                      tabIndex={-1}
                      className="text-sm font-semibold text-[#111827] dark:text-[#FAFAFA] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB] rounded"
                    >
                      {t('onTheGo.setupProgress')}
                    </h3>
                    <span className="text-xs text-ab-textSecondary tabular-nums">
                      {t('onTheGo.stepsCompleteSaved', {
                        completed: completedCount,
                        total: totalCount,
                      })}
                    </span>
                  </div>
                  <div
                    role="progressbar"
                    aria-labelledby={progressLabelId}
                    aria-valuenow={completedCount}
                    aria-valuemin={0}
                    aria-valuemax={totalCount}
                    className="w-full h-1.5 bg-[#E5E7EB] dark:bg-white/[0.12] rounded-full overflow-hidden"
                  >
                    <div
                      className="h-full bg-[#1D4ED8] dark:bg-[#60A5FA] rounded-full transition-all duration-300"
                      style={{ width: `${progressPercent}%` }}
                    />
                  </div>
                </div>

                {/* 2. Verified Runtime PWA Status Strip (Static, no pulsing dot) */}
                <div className="bg-[#F3F4F6] dark:bg-[#1E2028] rounded-lg px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
                  <div className="flex items-center gap-2 text-xs sm:text-[13px] text-ab-textSecondary">
                    {pwaStatus === 'installed' ? (
                      <CheckCircle2
                        className="w-4 h-4 text-ab-statusSuccess shrink-0"
                        aria-hidden="true"
                      />
                    ) : (
                      <Info
                        className="w-4 h-4 text-ab-textSecondary shrink-0"
                        aria-hidden="true"
                      />
                    )}
                    <span>
                      {t('onTheGo.mobileWebAppStatus')}{' '}
                      <span className="font-semibold text-[#111827] dark:text-[#FAFAFA]">
                        {pwaStatus === 'installed' && t('onTheGo.statusInstalled')}
                        {pwaStatus === 'installable' && t('onTheGo.statusInstallable')}
                        {pwaStatus === 'manual-ios' && t('onTheGo.statusManualIos')}
                        {pwaStatus === 'manual-android' && t('onTheGo.statusManualAndroid')}
                      </span>
                    </span>
                  </div>

                  {pwaStatus === 'installable' && (
                    <button
                      type="button"
                      onClick={onInstallPwa}
                      className="ab-btn ab-btn-success !h-8 !px-3 text-xs shrink-0"
                    >
                      <Download className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>{t('onTheGo.installButton')}</span>
                    </button>
                  )}
                </div>

                {/* 3. Interactive Checkable Steps */}
                <div className="divide-y divide-black/[0.06] dark:divide-white/[0.08]">
                  {checklist.steps.map((step, index) => {
                    const isChecked = Boolean(state.checkedSteps[step.id]);
                    const isNextActive = !isChecked && step.id === firstUncheckedStepId;
                    return (
                      <button
                        key={step.id}
                        ref={index === 0 ? firstChecklistStepRef : undefined}
                        type="button"
                        onClick={() => toggleStep(step.id)}
                        aria-pressed={isChecked}
                        className="group w-full min-h-[42px] py-3 flex items-start gap-3 text-start transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] rounded-lg"
                      >
                        <span
                          className={`mt-0.5 w-5 h-5 rounded-full flex items-center justify-center shrink-0 text-[11px] font-semibold transition-colors ${
                            isChecked
                              ? SUCCESS_STEP_ACCENT_CLASS
                              : isNextActive
                                ? 'border-2 border-[#1D4ED8] dark:border-[#60A5FA] text-ab-accent'
                                : 'border border-ab-inputBorder text-ab-textSecondary'
                          }`}
                          aria-hidden="true"
                        >
                          {isChecked ? (
                            <Check className="w-3 h-3 stroke-[3]" />
                          ) : (
                            index + 1
                          )}
                        </span>
                        <span
                          className={`text-sm leading-relaxed transition-colors ${
                            isChecked
                              ? 'text-ab-textSecondary line-through'
                              : isNextActive
                                ? 'font-medium text-[#111827] dark:text-[#FAFAFA] group-hover:text-ab-accent'
                                : 'text-[#111827] dark:text-[#FAFAFA] group-hover:text-ab-accent'
                          }`}
                        >
                          {t(step.textKey, step.textParams)}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {/* 4. Inline Download Action & Reset Progress */}
                <div className="pt-1 flex flex-wrap items-center justify-between gap-3">
                  <a
                    href={checklist.binary.releaseUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="ab-btn ab-btn-accent !h-9 !px-4 text-xs sm:text-sm"
                  >
                    <Download className="w-4 h-4" aria-hidden="true" />
                    <span>{t(checklist.binary.buttonLabelKey, checklist.binary.buttonLabelParams)}</span>
                    <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                  </a>

                  <button
                    type="button"
                    onClick={handleResetProgress}
                    disabled={completedCount === 0}
                    className="text-xs sm:text-sm font-medium text-ab-textSecondary hover:text-[#111827] dark:hover:text-[#FAFAFA] disabled:opacity-45 disabled:pointer-events-none px-2 py-1.5 rounded-lg transition-colors min-h-[32px]"
                  >
                    {t('onTheGo.resetProgress')}
                  </button>
                </div>
              </div>

              {/* Step 2 Footer Split Action Row */}
              <div className="pt-1 flex items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={handleGoToDeviceSelection}
                  className="ab-btn ab-btn-ghost !h-10 px-4 text-xs sm:text-sm"
                >
                  {t('onTheGo.backToDevices')}
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="ab-btn ab-btn-primary !h-10 px-6 text-xs sm:text-sm"
                >
                  {t('common.done')}
                </button>
              </div>
            </m.div>
          )}
        </AnimatePresence>
      </div>
    </AccessibleModal>
  );
};
