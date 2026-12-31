import React, { useEffect, useRef, useState } from 'react';
import { formatShareCountdown } from '../hooks/useShareLinks';
import { useTranslation } from '../i18n';
import {
  clampTimeoutDelay,
  getNextCountdownDelayMs,
  type ExpiryCountdownMode,
} from '../utils/expiryCountdown';

export interface ExpiryCountdownProps {
  expiresAt: number;
  mode: ExpiryCountdownMode;
}

export const ExpiryCountdown: React.FC<ExpiryCountdownProps> = React.memo(
  function ExpiryCountdown({ expiresAt, mode }) {
    const { t, formatDuration } = useTranslation();
    const [nowMs, setNowMs] = useState(() => Date.now());
    const hasMountedRef = useRef(false);

    useEffect(() => {
      let timerId: ReturnType<typeof setTimeout> | null = null;
      let syncTimerId: ReturnType<typeof setTimeout> | null = null;
      let disposed = false;

      const clearPending = () => {
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
      };

      const scheduleNext = (currentMs: number) => {
        if (disposed) return;
        clearPending();
        const nextDelay = getNextCountdownDelayMs(expiresAt, currentMs, mode);
        if (nextDelay === null) return;

        const delay = clampTimeoutDelay(nextDelay);
        timerId = setTimeout(() => {
          timerId = null;
          if (disposed) return;
          const wakeMs = Date.now();
          setNowMs(wakeMs);
          scheduleNext(wakeMs);
        }, delay);
      };

      const handleVisibilityChange = () => {
        if (disposed) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
          const wakeMs = Date.now();
          setNowMs(wakeMs);
          scheduleNext(wakeMs);
        }
      };

      const startMs = Date.now();
      if (hasMountedRef.current) {
        syncTimerId = setTimeout(() => {
          syncTimerId = null;
          if (!disposed) {
            setNowMs(Date.now());
          }
        }, 0);
      } else {
        hasMountedRef.current = true;
      }

      scheduleNext(startMs);
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', handleVisibilityChange);
      }

      return () => {
        disposed = true;
        clearPending();
        if (syncTimerId !== null) {
          clearTimeout(syncTimerId);
        }
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', handleVisibilityChange);
        }
      };
    }, [expiresAt, mode]);

    const diffMs = expiresAt - nowMs;
    if (diffMs <= 0) {
      return <>{t('shareDownload.expired')}</>;
    }

    if (mode === 'short') {
      return (
        <>
          {t('shareLink.expiresIn', {
            duration: formatShareCountdown(expiresAt, nowMs, t('shareDownload.expired')),
          })}
        </>
      );
    }

    return (
      <>
        {t('shareDownload.expiresIn', {
          duration: formatDuration(Math.ceil(diffMs / 1000)),
        })}
      </>
    );
  }
);
