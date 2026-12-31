import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useFocusTransition } from '../hooks/useFocusTransition';
import { useTheme } from '../hooks/useTheme';
import {
  getFallbackLang,
  translateOfficeError,
  translateOfficeStatus,
  useTranslation,
} from '../i18n';
import { getDeviceName, MAX_DEVICE_NAME_LENGTH, setDeviceName } from '../utils/device';
import { isCapabilitySupported, type ServerCapabilities } from '../utils/serverCapabilities';
import { serverUrl } from '../utils/serverUrl';
import { getPairingApprovalCode } from '../utils/verificationCode';
import { AirBridgeEmblem } from './AirBridgeLogo';
import { LiveStatusRegion } from './LiveStatusRegion';
import { PinCodeInput } from './PinCodeInput';

const DIGIT_COUNT = 6;
const APPROVAL_POLL_INTERVAL_MS = 2000;

type StatusTone = 'neutral' | 'success' | 'error';

interface RedeemCodeResponse {
  success?: boolean;
  deviceId?: string;
  token?: string;
  deviceToken?: string;
  pendingApproval?: boolean;
  statusCode?: string;
  message?: string;
  errorCode?: string;
  error?: string;
  waitSeconds?: number;
  currentCount?: number;
  maxParticipants?: number;
  maxLength?: number;
}

interface ApprovalStatusResponse {
  status?: 'approved' | 'pending' | 'denied' | 'expired';
  approved?: boolean;
  pending?: boolean;
  denied?: boolean;
  expired?: boolean;
}

function getStoredDeviceId(): string {
  try {
    return localStorage.getItem('airbridge_device_id') || '';
  } catch {
    return '';
  }
}

export const JoinRoomPage: React.FC = () => {
  useTheme();
  const { t, locale } = useTranslation();

  const [digits, setDigits] = useState<string[]>(() => Array<string>(DIGIT_COUNT).fill(''));
  const [deviceName, setDeviceNameState] = useState<string>(() => getDeviceName());
  const [submitting, setSubmitting] = useState(false);
  const [pendingApproval, setPendingApproval] = useState(false);
  const [pendingDeviceId, setPendingDeviceId] = useState('');
  const [tlsFingerprint, setTlsFingerprint] = useState('');
  const [statusMessage, setStatusMessage] = useState('');
  const [statusIsFallback, setStatusIsFallback] = useState(false);
  const [statusTone, setStatusTone] = useState<StatusTone>('neutral');

  const firstDigitInputRef = useRef<HTMLInputElement | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const eventSourceRef = useRef<EventSource | null>(null);
  const pollGenerationRef = useRef(0);
  const isWatchingApprovalRef = useRef(false);
  const activeDeviceIdRef = useRef('');
  const pendingFirstDigitFocusRef = useRef(false);
  const pairingEventsSupportedRef = useRef<boolean | null>(null);
  const capabilityProbePromiseRef = useRef<Promise<boolean> | null>(null);

  const code = digits.join('');
  const inputsDisabled = submitting || pendingApproval;
  const submitDisabled = inputsDisabled || code.length !== DIGIT_COUNT;

  useFocusTransition({
    transitionKey: inputsDisabled,
    resolveTarget: (disabled, wasDisabled) => {
      if (wasDisabled && !disabled && pendingFirstDigitFocusRef.current) {
        pendingFirstDigitFocusRef.current = false;
        return firstDigitInputRef.current;
      }
      return null;
    },
  });

  const stopApprovalWatch = useCallback(() => {
    isWatchingApprovalRef.current = false;
    pollGenerationRef.current += 1;
    if (eventSourceRef.current) {
      try {
        eventSourceRef.current.close();
      } catch {}
      eventSourceRef.current = null;
    }
    if (pollTimerRef.current !== null) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    const previousTitle = document.title;
    document.title = `AirBridge - ${t('joinRoom.submit')}`;
    return () => {
      document.title = previousTitle;
    };
  }, [t]);

  useEffect(() => {
    const controller = new AbortController();
    const probe = fetch(serverUrl('/api/info'), {
      credentials: 'same-origin',
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) return true;
        const info = (await res.json().catch(() => null)) as {
          capabilities?: ServerCapabilities;
          tlsFingerprint?: string;
        } | null;
        if (typeof info?.tlsFingerprint === 'string' && info.tlsFingerprint.trim()) {
          setTlsFingerprint(info.tlsFingerprint.trim());
        }
        return isCapabilitySupported(info?.capabilities, 'pairingEvents');
      })
      .catch(() => true)
      .then((supported) => {
        pairingEventsSupportedRef.current = supported;
        return supported;
      });
    capabilityProbePromiseRef.current = probe;
    return () => {
      controller.abort();
    };
  }, []);

  useEffect(() => {
    return () => {
      stopApprovalWatch();
    };
  }, [stopApprovalWatch]);

  const handleApprovalResolution = useCallback(
    (data: ApprovalStatusResponse | null, fromSse: boolean) => {
      if (!data || !isWatchingApprovalRef.current) return;

      if (data.approved || data.status === 'approved') {
        stopApprovalWatch();
        setStatusMessage(t('joinRoom.connected'));
        setStatusIsFallback(false);
        setStatusTone('success');
        window.location.replace('/');
        return;
      }

      const isExpired = Boolean(data.expired || data.status === 'expired');
      const isDenied = Boolean(
        data.denied ||
          data.status === 'denied' ||
          (fromSse && data.approved === false && !isExpired && !data.pending && data.status !== 'pending')
      );

      if (isDenied || isExpired) {
        stopApprovalWatch();
        pendingFirstDigitFocusRef.current = true;
        setSubmitting(false);
        setPendingApproval(false);
        setDigits(Array<string>(DIGIT_COUNT).fill(''));
        setStatusMessage(isDenied ? t('joinRoom.accessDenied') : t('joinRoom.requestExpired'));
        setStatusIsFallback(false);
        setStatusTone('error');
      }
    },
    [stopApprovalWatch, t]
  );

  const checkApprovalStatusOnce = useCallback(
    (activeGeneration: number) => {
      if (!isWatchingApprovalRef.current || activeGeneration !== pollGenerationRef.current) return;
      const deviceId = getStoredDeviceId() || activeDeviceIdRef.current;
      const headers: Record<string, string> = {};
      if (deviceId) {
        headers['x-airbridge-device-id'] = deviceId;
      }

      void fetch(serverUrl('/api/office/approval-status'), {
        credentials: 'same-origin',
        headers,
      })
        .then((res) => (res.ok ? (res.json() as Promise<ApprovalStatusResponse>) : null))
        .then((data) => {
          if (!data || !isWatchingApprovalRef.current || activeGeneration !== pollGenerationRef.current) {
            return;
          }
          handleApprovalResolution(data, false);
        })
        .catch(() => {});
    },
    [handleApprovalResolution]
  );

  const startApprovalPoll = useCallback(() => {
    if (!isWatchingApprovalRef.current || pollTimerRef.current !== null) return;
    const activeGeneration = pollGenerationRef.current;
    checkApprovalStatusOnce(activeGeneration);
    pollTimerRef.current = setInterval(() => {
      checkApprovalStatusOnce(activeGeneration);
    }, APPROVAL_POLL_INTERVAL_MS);
  }, [checkApprovalStatusOnce]);

  const startApprovalWatch = useCallback(() => {
    stopApprovalWatch();
    isWatchingApprovalRef.current = true;
    const activeGeneration = pollGenerationRef.current;

    const beginWatch = (pairingEventsSupported: boolean) => {
      if (!isWatchingApprovalRef.current || activeGeneration !== pollGenerationRef.current) {
        return;
      }
      if (!pairingEventsSupported || typeof EventSource !== 'function') {
        startApprovalPoll();
        return;
      }

      try {
        const es = new EventSource(serverUrl('/api/office/pairing-events'));
        eventSourceRef.current = es;
        es.addEventListener('approval_resolved', (event: MessageEvent<string>) => {
          if (eventSourceRef.current !== es || !isWatchingApprovalRef.current) return;
          try {
            const payload = JSON.parse(event.data || '{}') as ApprovalStatusResponse;
            handleApprovalResolution(payload, true);
          } catch {}
        });
        es.onerror = () => {
          if (eventSourceRef.current !== es || !isWatchingApprovalRef.current) return;
          try {
            es.close();
          } catch {}
          eventSourceRef.current = null;
          startApprovalPoll();
        };
      } catch {
        startApprovalPoll();
      }
    };

    if (pairingEventsSupportedRef.current !== null) {
      beginWatch(pairingEventsSupportedRef.current);
      return;
    }

    if (capabilityProbePromiseRef.current) {
      void capabilityProbePromiseRef.current.then(beginWatch);
      return;
    }

    beginWatch(true);
  }, [handleApprovalResolution, startApprovalPoll, stopApprovalWatch]);

  const handleCancelWaiting = useCallback(() => {
    stopApprovalWatch();
    pendingFirstDigitFocusRef.current = true;
    setSubmitting(false);
    setPendingApproval(false);
    setDigits(Array<string>(DIGIT_COUNT).fill(''));
    setStatusMessage('');
    setStatusIsFallback(false);
    setStatusTone('neutral');
  }, [stopApprovalWatch]);

  const redeemCode = useCallback(
    async (pairingCode: string) => {
      if (submitting || pendingApproval || pairingCode.length !== DIGIT_COUNT) return;
      setSubmitting(true);
      setStatusMessage(t('joinRoom.verifying'));
      setStatusIsFallback(false);
      setStatusTone('neutral');

      const deviceId = getStoredDeviceId();
      const resolvedDeviceName = setDeviceName(deviceName);
      setDeviceNameState(resolvedDeviceName);
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (deviceId) {
        headers['x-airbridge-device-id'] = deviceId;
      }

      try {
        const res = await fetch(serverUrl('/api/office/redeem-code'), {
          method: 'POST',
          credentials: 'same-origin',
          headers,
          body: JSON.stringify({
            code: pairingCode,
            deviceId: deviceId || undefined,
            deviceName: resolvedDeviceName,
          }),
        });

        let data: RedeemCodeResponse | null = null;
        try {
          data = (await res.json()) as RedeemCodeResponse;
        } catch {
          data = null;
        }

        if (res.ok && data && data.success) {
          activeDeviceIdRef.current = data.deviceId || deviceId;
          try {
            if (data.deviceId) {
              localStorage.setItem('airbridge_device_id', data.deviceId);
            }
            if (data.token) {
              sessionStorage.setItem('airbridge_session_token', data.token);
            }
            if (data.deviceToken) {
              sessionStorage.setItem('airbridge_device_token', data.deviceToken);
            }
          } catch {}

          if (data.pendingApproval) {
            setSubmitting(false);
            setPendingDeviceId(activeDeviceIdRef.current);
            setPendingApproval(true);
            const resolved = translateOfficeStatus(
              locale,
              data.statusCode,
              data.message,
              'joinRoom.pendingApproval'
            );
            setStatusMessage(resolved.text);
            setStatusIsFallback(resolved.isFallback);
            setStatusTone('success');
            startApprovalWatch();
            return;
          }

          setStatusMessage(t('joinRoom.connected'));
          setStatusIsFallback(false);
          setStatusTone('success');
          window.location.replace('/');
          return;
        }

        pendingFirstDigitFocusRef.current = true;
        setSubmitting(false);
        const resolvedError = translateOfficeError(
          locale,
          data?.errorCode,
          {
            waitSeconds: data?.waitSeconds ?? '',
            currentCount: data?.currentCount ?? '',
            maxParticipants: data?.maxParticipants ?? '',
            maxLength: data?.maxLength ?? '',
          },
          data?.error,
          'joinRoom.invalidCode'
        );
        setStatusMessage(resolvedError.text);
        setStatusIsFallback(resolvedError.isFallback);
        setStatusTone('error');
        setDigits(Array<string>(DIGIT_COUNT).fill(''));
      } catch {
        pendingFirstDigitFocusRef.current = true;
        setSubmitting(false);
        setStatusMessage(t('joinRoom.networkError'));
        setStatusIsFallback(false);
        setStatusTone('error');
      }
    },
    [deviceName, locale, pendingApproval, startApprovalWatch, submitting, t]
  );

  const handleSubmit = useCallback(
    (e: React.SubmitEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (code.length === DIGIT_COUNT) {
        void redeemCode(code);
      }
    },
    [code, redeemCode]
  );

  const statusColor =
    statusTone === 'error'
      ? 'var(--danger)'
      : statusTone === 'success'
        ? 'var(--status-success-text)'
        : 'var(--text-secondary)';
  const isStatusError = statusTone === 'error' && Boolean(statusMessage);

  return (
    <div
      className="min-h-screen w-full flex items-center justify-center px-3 sm:px-5 py-6"
      style={{ background: 'var(--surface-alt)', color: 'var(--text-primary)' }}
    >
      <main
        className="w-full max-w-[420px] ab-card p-4 sm:p-7 text-center shadow-xl"
        style={{ background: 'var(--surface)', color: 'var(--text-primary)' }}
      >
        <div className="inline-flex items-center gap-2 mb-4 font-bold text-[15px] tracking-tight">
          <span
            className="w-7 h-7 rounded-full inline-flex items-center justify-center shrink-0"
            style={{ background: 'var(--text-primary)', color: 'var(--surface)' }}
            aria-hidden="true"
          >
            <AirBridgeEmblem className="w-4 h-4" />
          </span>
          <span>AirBridge</span>
        </div>

        <h1 className="font-display text-xl font-bold tracking-tight mb-2">
          {t('joinRoom.title')}
        </h1>
        <p
          className="text-[13px] leading-relaxed mb-5"
          style={{ color: 'var(--text-secondary)' }}
        >
          {t('joinRoom.subtitle')}
        </p>

        <form id="join-form" onSubmit={handleSubmit} noValidate>
          <PinCodeInput
            mode="segmented"
            digits={digits}
            onDigitsChange={setDigits}
            length={DIGIT_COUNT}
            separatorAfter={3}
            disabled={inputsDisabled}
            autoFocus
            groupAriaLabel={t('joinRoom.codeGroupLabel')}
            getDigitAriaLabel={(index) => t('joinRoom.digitLabel', { index: index + 1 })}
            isError={isStatusError}
            errorId="join-status"
            renderErrorRegion={false}
            firstInputRef={firstDigitInputRef}
          />

          <div className="mb-4 text-start">
            <label
              htmlFor="join-device-name"
              className="block text-xs font-medium mb-1.5"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('joinRoom.deviceNameLabel')}
            </label>
            <input
              id="join-device-name"
              data-testid="join-device-name"
              type="text"
              maxLength={MAX_DEVICE_NAME_LENGTH}
              autoComplete="off"
              value={deviceName}
              onChange={(e) => setDeviceNameState(e.target.value)}
              disabled={inputsDisabled}
              placeholder={t('joinRoom.deviceNamePlaceholder')}
              className="ab-input h-10 rounded-xl text-sm disabled:opacity-60 disabled:cursor-not-allowed"
            />
          </div>

          <button
            id="join-submit"
            type="submit"
            disabled={submitDisabled}
            className="ab-btn ab-btn-primary w-full h-11 rounded-xl text-sm font-semibold"
          >
            {t('joinRoom.submit')}
          </button>

          <div className="min-h-[20px] mt-3.5">
            <LiveStatusRegion
              id="join-status"
              data-testid="join-status"
              politeness={statusTone === 'error' ? 'assertive' : 'polite'}
              active={Boolean(statusMessage)}
              lang={getFallbackLang(locale, statusIsFallback)}
              className="text-[13px] leading-snug font-medium inline-flex items-center justify-center gap-1.5"
              style={{ color: statusColor }}
            >
              {statusTone === 'error' && statusMessage && (
                <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
              )}
              <span>{statusMessage}</span>
            </LiveStatusRegion>
          </div>

          {pendingApproval && getPairingApprovalCode(pendingDeviceId, tlsFingerprint) && (
            <div
              data-testid="join-approval-sas"
              className="mt-3 px-3 py-2.5 rounded-xl border text-center"
              style={{ background: 'var(--surface-alt)', borderColor: 'var(--border)' }}
            >
              <p className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                {t('pairing.verifyCodeHint')}
              </p>
              <p
                className="mt-1 font-mono text-lg font-bold tracking-[0.18em] tabular-nums"
                style={{ color: 'var(--accent)' }}
              >
                {getPairingApprovalCode(pendingDeviceId, tlsFingerprint)}
              </p>
            </div>
          )}

          {pendingApproval && (
            <button
              id="join-cancel"
              data-testid="join-cancel"
              type="button"
              onClick={handleCancelWaiting}
              className="ab-btn ab-btn-ghost ab-target-min w-full h-10 mt-3 rounded-xl text-[13px] font-semibold"
            >
              {t('joinRoom.cancelWaiting')}
            </button>
          )}
        </form>

        <div className="mt-2.5">
          <a
            href="/"
            className="ab-target-min px-3 py-1.5 rounded-lg text-[13px] font-medium underline underline-offset-4 transition-colors"
            style={{ color: 'var(--text-secondary)' }}
          >
            {t('joinRoom.openDirectly')}
          </a>
        </div>
      </main>
    </div>
  );
};

export default JoinRoomPage;
