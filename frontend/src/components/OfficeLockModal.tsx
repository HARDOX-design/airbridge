import { serverUrl } from '../utils/serverUrl';
import React, { useState, useCallback, useId, useRef } from 'react';
import { M3ShieldLockIcon, M3KeyIcon } from './M3Icons';
import { Loader2, Users, ArrowLeft } from 'lucide-react';
import {
  getDeviceId,
  getDeviceName,
  setDeviceName,
  MAX_DEVICE_NAME_LENGTH,
  getAuthHeaders,
} from '../utils/device';
import { AccessibleModal } from './AccessibleModal';
import { PinCodeInput } from './PinCodeInput';
import { SlidingIndicator } from './SlidingIndicator';
import { useAnnouncer } from '../hooks/useAnnouncer';
import { useTabList } from '../hooks/useTabList';
import { useVisibilityAwarePoll } from '../hooks/useVisibilityAwarePoll';
import { useTranslation } from '../i18n';
import { getFallbackLang } from '../i18n/locale';
import { getPairingApprovalCode } from '../utils/verificationCode';

type OfficeUnlockMode = 'pin' | 'code';

const OFFICE_UNLOCK_MODES: readonly OfficeUnlockMode[] = ['pin', 'code'];
const PAIRING_CODE_LENGTH = 6;

interface ApprovalStatusResponse {
  status?: 'approved' | 'pending' | 'denied' | 'expired';
  approved?: boolean;
  pending?: boolean;
  denied?: boolean;
  expired?: boolean;
}

export interface OfficeUnlockResult {
  success: boolean;
  pendingApproval?: boolean;
  message?: string;
  isFallback?: boolean;
}

interface OfficeLockModalProps {
  isOpen: boolean;
  isConnected: boolean;
  onVerifyPin: (
    pin: string,
    deviceName?: string
  ) => Promise<OfficeUnlockResult | boolean>;
  onRedeemPairingCode: (
    code: string,
    deviceName?: string
  ) => Promise<OfficeUnlockResult | boolean>;
  showToast: (msg: string) => void;
  serverInfo?: any;
}

export const OfficeLockModal: React.FC<OfficeLockModalProps> = ({
  isOpen,
  isConnected,
  onVerifyPin,
  onRedeemPairingCode,
  showToast,
  serverInfo,
}) => {
  const { t, locale } = useTranslation();
  const titleId = useId();
  const pinInputRef = useRef<HTMLInputElement | null>(null);
  const firstCodeInputRef = useRef<HTMLInputElement | null>(null);
  const [unlockMode, setUnlockMode] = useState<OfficeUnlockMode>('pin');
  const [pinInput, setPinInput] = useState('');
  const [codeDigits, setCodeDigits] = useState<string[]>(() =>
    Array<string>(PAIRING_CODE_LENGTH).fill('')
  );
  const [deviceNameInput, setDeviceNameInput] = useState(() => getDeviceName());
  const [isVerifying, setIsVerifying] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [errorIsFallback, setErrorIsFallback] = useState(false);
  const serverSecurityEnabled = serverInfo?.officeSecurity ? Boolean(serverInfo.officeSecurity.enabled) : true;
  const serverPendingApproval = Boolean(serverInfo?.officeSecurity?.isPendingApproval);
  const [isWaitingApproval, setIsWaitingApproval] = useState(
    () => Boolean(isOpen && serverSecurityEnabled && serverPendingApproval)
  );
  const { announceAssertive } = useAnnouncer();
  const pinErrorId = 'office-pin-error';

  const pairingCode = codeDigits.join('');

  const reportError = useCallback(
    (msg: string, isFallback = false) => {
      setErrorMsg(msg);
      setErrorIsFallback(isFallback);
      announceAssertive(msg);
    },
    [announceAssertive]
  );

  const handleModeChange = useCallback((nextMode: OfficeUnlockMode) => {
    setUnlockMode(nextMode);
    setErrorMsg('');
    setErrorIsFallback(false);
  }, []);

  const { getTabListProps, getTabProps, getTabPanelProps } = useTabList<OfficeUnlockMode>({
    tabs: OFFICE_UNLOCK_MODES,
    activeTab: unlockMode,
    onChange: handleModeChange,
    labelKey: 'officeLock.methodAriaLabel',
    panelMode: 'shared',
  });

  const [prevModalSync, setPrevModalSync] = useState({
    isOpen,
    serverSecurityEnabled,
    serverPendingApproval,
  });

  if (
    prevModalSync.isOpen !== isOpen ||
    prevModalSync.serverSecurityEnabled !== serverSecurityEnabled ||
    prevModalSync.serverPendingApproval !== serverPendingApproval
  ) {
    const wasOpen = prevModalSync.isOpen;
    setPrevModalSync({ isOpen, serverSecurityEnabled, serverPendingApproval });
    if (!wasOpen && isOpen) {
      setDeviceNameInput(getDeviceName());
      setErrorMsg('');
      setErrorIsFallback(false);
    }
    if (!isOpen || !serverSecurityEnabled) {
      setIsWaitingApproval(false);
    } else if (serverPendingApproval) {
      setIsWaitingApproval(true);
    }
  }

  // Fallback polling for approval resolution only when WebSocket is disconnected
  const pollApprovalStatus = useCallback(
    async (signal: AbortSignal) => {
      const headers = getAuthHeaders();
      const res = await fetch(serverUrl('/api/office/approval-status'), {
        headers,
        signal,
      });
      if (res.ok) {
        const data = (await res.json()) as ApprovalStatusResponse;
        if (signal.aborted) return false;
        if (data.approved || data.status === 'approved') {
          setIsWaitingApproval(false);
          showToast(t('officeLock.hostApproved'));
          window.location.reload();
          return true;
        }
        if (data.denied || data.status === 'denied') {
          setIsWaitingApproval(false);
          if (unlockMode === 'code') {
            setCodeDigits(Array<string>(PAIRING_CODE_LENGTH).fill(''));
            reportError(t('joinRoom.accessDenied'));
          } else {
            reportError(t('officeLock.requestDenied'));
          }
          return true;
        }
        if (data.expired || data.status === 'expired') {
          setIsWaitingApproval(false);
          if (unlockMode === 'code') {
            setCodeDigits(Array<string>(PAIRING_CODE_LENGTH).fill(''));
            reportError(t('joinRoom.requestExpired'));
          } else {
            reportError(t('officeLock.requestExpired'));
          }
          return true;
        }
      }
      return false;
    },
    [reportError, showToast, t, unlockMode]
  );

  useVisibilityAwarePoll({
    enabled: isOpen && isWaitingApproval && !isConnected,
    intervalMs: 2000,
    poll: pollApprovalStatus,
  });

  const handleBackFromWaiting = useCallback(() => {
    setIsWaitingApproval(false);
    setErrorMsg('');
    setErrorIsFallback(false);
    if (unlockMode === 'code') {
      setCodeDigits(Array<string>(PAIRING_CODE_LENGTH).fill(''));
    }
  }, [unlockMode]);

  const handleSubmit = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();

    if (unlockMode === 'code') {
      if (pairingCode.length !== PAIRING_CODE_LENGTH) {
        reportError(t('joinRoom.invalidCode'));
        return;
      }

      setIsVerifying(true);
      setErrorMsg('');
      setErrorIsFallback(false);

      const resolvedDeviceName = setDeviceName(deviceNameInput);
      setDeviceNameInput(resolvedDeviceName);

      try {
        const result = await onRedeemPairingCode(pairingCode, resolvedDeviceName);
        if (typeof result === 'object' && result.pendingApproval) {
          setIsWaitingApproval(true);
          setErrorMsg('');
          setErrorIsFallback(false);
        } else if (result === true || (typeof result === 'object' && result.success)) {
          setIsWaitingApproval(false);
          showToast(t('officeLock.accessGranted'));
          setCodeDigits(Array<string>(PAIRING_CODE_LENGTH).fill(''));
        } else {
          setCodeDigits(Array<string>(PAIRING_CODE_LENGTH).fill(''));
          const msg =
            typeof result === 'object' && result.message
              ? result.message
              : t('joinRoom.invalidCode');
          const isFallback = typeof result === 'object' && Boolean(result.isFallback);
          reportError(msg, isFallback);
          requestAnimationFrame(() => firstCodeInputRef.current?.focus());
        }
      } catch {
        reportError(t('joinRoom.networkError'));
      } finally {
        setIsVerifying(false);
      }
      return;
    }

    const clean = pinInput.trim();
    if (!clean) {
      reportError(t('officeLock.enterPinError'));
      return;
    }

    setIsVerifying(true);
    setErrorMsg('');
    setErrorIsFallback(false);

    const resolvedDeviceName = setDeviceName(deviceNameInput);
    setDeviceNameInput(resolvedDeviceName);

    try {
      const result = await onVerifyPin(clean, resolvedDeviceName);
      if (typeof result === 'object' && result.pendingApproval) {
        setIsWaitingApproval(true);
        setErrorMsg('');
        setErrorIsFallback(false);
      } else if (result === true || (typeof result === 'object' && result.success)) {
        setIsWaitingApproval(false);
        showToast(t('officeLock.accessGranted'));
        setPinInput('');
      } else {
        const msg =
          typeof result === 'object' && result.message
            ? result.message
            : t('officeLock.invalidPinError');
        const isFallback = typeof result === 'object' && Boolean(result.isFallback);
        reportError(msg, isFallback);
      }
    } catch {
      reportError(t('officeLock.verifyFailedError'));
    } finally {
      setIsVerifying(false);
    }
  };

  const isSubmitDisabled =
    isVerifying || (unlockMode === 'code' ? pairingCode.length !== PAIRING_CODE_LENGTH : !pinInput);

  return (
    <AccessibleModal
      isOpen={isOpen}
      role="dialog"
      ariaLabelledBy={titleId}
      dismissible={false}
      initialFocusRef={unlockMode === 'code' ? firstCodeInputRef : pinInputRef}
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-x-hidden overflow-y-auto"
      backdropClassName="!bg-[#090C12]/75 !backdrop-blur-xl"
      className="max-w-sm p-6 sm:p-7"
      panelInitial={{ opacity: 0, scale: 0.95, y: 10 }}
      panelAnimate={{ opacity: 1, scale: 1, y: 0 }}
      panelExit={{ opacity: 0, scale: 0.96, y: 8 }}
      backdropTransition={{ duration: 0.2 }}
    >
      {isWaitingApproval ? (
        /* State 2: Waiting for Host Approval */
        <div className="flex flex-col items-center text-center space-y-4">
          <div className="relative">
            <div className="w-14 h-14 rounded-2xl bg-[#2563EB]/10 text-[#2563EB] dark:text-[#60A5FA] flex items-center justify-center">
              <Users className="w-7 h-7" />
            </div>
            <div className="absolute -bottom-1 -end-1 bg-white dark:bg-[#12151C] p-1 rounded-full">
              <Loader2 className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA] animate-spin" />
            </div>
          </div>

          <div>
            <h3 id={titleId} className="font-display text-lg font-bold text-[#0F172A] dark:text-white">
              {t('officeLock.waitingTitle')}
            </h3>
            <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-1.5 leading-relaxed">
              {unlockMode === 'code' ? t('joinRoom.pendingApproval') : t('officeLock.waitingDesc')}
            </p>
          </div>

          <div className="w-full p-3 rounded-xl bg-[#F8FAFC] dark:bg-[#0E1117] border border-[#E2E8F0] dark:border-white/[0.08] text-start">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-ab-textSecondary">{t('officeLock.yourDevice')}</span>
              <span className="font-semibold text-[#0F172A] dark:text-white">{getDeviceName()}</span>
            </div>
            <div className="flex items-center justify-between text-[10px] text-ab-textSecondary mt-1">
              <span>{t('officeLock.deviceId')}</span>
              <span className="font-mono">{getDeviceId()}</span>
            </div>
            {getPairingApprovalCode(getDeviceId(), serverInfo?.tlsFingerprint) && (
              <div
                data-testid="office-lock-approval-sas"
                className="mt-2.5 pt-2.5 border-t border-[#E2E8F0] dark:border-white/[0.08] text-center"
              >
                <p className="text-[10px] text-ab-textSecondary">{t('pairing.verifyCodeHint')}</p>
                <p className="mt-0.5 font-mono text-base font-bold tracking-[0.18em] tabular-nums text-[#2563EB] dark:text-[#60A5FA]">
                  {getPairingApprovalCode(getDeviceId(), serverInfo?.tlsFingerprint)}
                </p>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={handleBackFromWaiting}
            className="apple-press flex items-center justify-center gap-1.5 text-xs font-medium text-[#64748B] hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:text-white transition-colors pt-2"
          >
            <ArrowLeft className="w-3.5 h-3.5 rtl:rotate-180" />
            <span>
              {unlockMode === 'code' ? t('officeLock.backToCode') : t('officeLock.backToPin')}
            </span>
          </button>
        </div>
      ) : (
        /* State 1: PIN or 6-Digit Pairing Code Input Form */
        <>
          <div className="flex flex-col items-center text-center space-y-3">
            <div className="w-12 h-12 rounded-xl bg-[#2563EB]/10 text-[#2563EB] dark:text-[#60A5FA] border border-[#2563EB]/20 flex items-center justify-center">
              <M3ShieldLockIcon className="w-6 h-6" filled />
            </div>

            <div>
              <h3 id={titleId} className="font-display text-lg font-bold text-[#0F172A] dark:text-white">
                {t('officeLock.title')}
              </h3>
              <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-1 leading-relaxed">
                {unlockMode === 'code' ? t('officeLock.codeSubtitle') : t('officeLock.subtitle')}
              </p>
            </div>
          </div>

          {/* Two-tab Segmented Control: Room PIN / 6-Digit Code */}
          <div
            {...getTabListProps()}
            className="mt-4 relative grid grid-cols-2 p-1 rounded-xl border"
            style={{
              background: 'var(--surface-alt)',
              borderColor: 'var(--border)',
            }}
          >
            <SlidingIndicator
              activeKey={unlockMode}
              className="rounded-lg bg-[var(--accent)] shadow-sm"
              stiffness={500}
              damping={36}
            />
            <button
              {...getTabProps('pin')}
              data-sliding-active={unlockMode === 'pin' ? 'true' : undefined}
              disabled={isVerifying}
              className={`apple-press ab-target-min relative z-10 py-1.5 px-3 rounded-lg text-xs transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:opacity-60 ${
                unlockMode === 'pin'
                  ? 'font-semibold text-[var(--accent-on)]'
                  : 'font-medium text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-white'
              }`}
            >
              {t('officeLock.tabRoomPin')}
            </button>
            <button
              {...getTabProps('code')}
              data-sliding-active={unlockMode === 'code' ? 'true' : undefined}
              disabled={isVerifying}
              className={`apple-press ab-target-min relative z-10 py-1.5 px-3 rounded-lg text-xs transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:opacity-60 ${
                unlockMode === 'code'
                  ? 'font-semibold text-[var(--accent-on)]'
                  : 'font-medium text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-white'
              }`}
            >
              {t('officeLock.tabSixDigitCode')}
            </button>
          </div>

          {/* Unlock Form */}
          <div {...getTabPanelProps()} className="mt-4">
            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                {unlockMode === 'code' ? (
                  <PinCodeInput
                    mode="segmented"
                    digits={codeDigits}
                    onDigitsChange={(nextDigits) => {
                      setCodeDigits(nextDigits);
                      if (errorMsg) {
                        setErrorMsg('');
                        setErrorIsFallback(false);
                      }
                    }}
                    length={PAIRING_CODE_LENGTH}
                    separatorAfter={3}
                    disabled={isVerifying}
                    groupAriaLabel={t('joinRoom.codeGroupLabel')}
                    getDigitAriaLabel={(index) => t('joinRoom.digitLabel', { index: index + 1 })}
                    groupClassName="grid grid-cols-[repeat(3,minmax(0,1fr))_auto_repeat(3,minmax(0,1fr))] items-center gap-1.5 sm:gap-2"
                    isError={Boolean(errorMsg)}
                    errorId={pinErrorId}
                    renderErrorRegion={false}
                    firstInputRef={firstCodeInputRef}
                  />
                ) : (
                  <div className="relative flex items-center">
                    <div className="absolute start-3.5 text-[#64748B] dark:text-[#94A3B8] pointer-events-none">
                      <M3KeyIcon className="w-4 h-4" aria-hidden="true" />
                    </div>
                    <input
                      ref={pinInputRef}
                      type="password"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      maxLength={8}
                      value={pinInput}
                      onChange={(e) => {
                        setPinInput(e.target.value.replace(/[^0-9]/g, ''));
                        if (errorMsg) {
                          setErrorMsg('');
                          setErrorIsFallback(false);
                        }
                      }}
                      placeholder={t('officeLock.pinPlaceholder')}
                      aria-label={t('officeLock.pinLabel')}
                      aria-invalid={Boolean(errorMsg)}
                      aria-describedby={errorMsg ? pinErrorId : undefined}
                      autoFocus
                      className="ab-input ps-10 pe-4 py-3 text-center text-xl font-mono tracking-widest font-black placeholder:text-xs placeholder:font-sans placeholder:tracking-normal placeholder:font-normal"
                    />
                  </div>
                )}

                {errorMsg && (
                  <p
                    id={pinErrorId}
                    role="alert"
                    lang={getFallbackLang(locale, errorIsFallback)}
                    className="text-[11px] font-semibold text-ab-danger text-center mt-2"
                  >
                    {errorMsg}
                  </p>
                )}
              </div>

              <div className="text-start">
                <label
                  htmlFor="office-device-name"
                  className="block text-xs font-medium text-ab-textSecondary mb-1.5"
                >
                  {t('officeLock.deviceNameLabel')}
                </label>
                <input
                  id="office-device-name"
                  data-testid="office-device-name"
                  type="text"
                  maxLength={MAX_DEVICE_NAME_LENGTH}
                  autoComplete="off"
                  value={deviceNameInput}
                  onChange={(e) => setDeviceNameInput(e.target.value)}
                  disabled={isVerifying}
                  placeholder={t('officeLock.deviceNamePlaceholder')}
                  className="ab-input h-10 text-sm disabled:opacity-60 disabled:cursor-not-allowed"
                />
              </div>

              <button
                type="submit"
                disabled={isSubmitDisabled}
                className="ab-btn ab-btn-primary w-full py-3 text-xs shadow-md"
              >
                {isVerifying ? t('officeLock.verifying') : t('officeLock.unlockButton')}
              </button>
            </form>
          </div>
        </>
      )}

      <div className="mt-4 pt-3 border-t border-black/[0.06] dark:border-white/[0.06] text-center">
        <p className="text-[10px] text-[#64748B] dark:text-[#94A3B8]">
          {t('officeLock.approvalHint')}
        </p>
      </div>
    </AccessibleModal>
  );
};
