import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  LiveAnnouncerContext,
  type AnnouncePoliteness,
  type LiveAnnouncerContextValue,
  type ProgressAnnouncer,
  type TransferDirection,
} from '../hooks/useAnnouncer';
import { useTranslation } from '../i18n';

const PROGRESS_MILESTONES = [25, 50, 75] as const;
const ANNOUNCE_DELAY_MS = 50;

export const LiveAnnouncerProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { t } = useTranslation();
  const [politeEntry, setPoliteEntry] = useState<{ text: string; lang?: string }>({ text: '' });
  const [assertiveEntry, setAssertiveEntry] = useState<{ text: string; lang?: string }>({ text: '' });

  const politeTimerRef = useRef<number | null>(null);
  const assertiveTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (politeTimerRef.current !== null) {
        window.clearTimeout(politeTimerRef.current);
      }
      if (assertiveTimerRef.current !== null) {
        window.clearTimeout(assertiveTimerRef.current);
      }
    };
  }, []);

  const announce = useCallback(
    (message: string, politeness: AnnouncePoliteness = 'polite', lang?: string) => {
      const trimmed = message.trim();
      if (!trimmed) return;

      if (politeness === 'assertive') {
        if (assertiveTimerRef.current !== null) {
          window.clearTimeout(assertiveTimerRef.current);
        }
        // Clear first and re-insert after a short delay so identical consecutive
        // messages trigger a fresh DOM mutation for VoiceOver, NVDA, and JAWS.
        setAssertiveEntry({ text: '' });
        assertiveTimerRef.current = window.setTimeout(() => {
          setAssertiveEntry({ text: trimmed, lang });
          assertiveTimerRef.current = null;
        }, ANNOUNCE_DELAY_MS);
        return;
      }

      if (politeTimerRef.current !== null) {
        window.clearTimeout(politeTimerRef.current);
      }
      setPoliteEntry({ text: '' });
      politeTimerRef.current = window.setTimeout(() => {
        setPoliteEntry({ text: trimmed, lang });
        politeTimerRef.current = null;
      }, ANNOUNCE_DELAY_MS);
    },
    []
  );

  const announcePolite = useCallback(
    (message: string, lang?: string) => {
      announce(message, 'polite', lang);
    },
    [announce]
  );

  const announceAssertive = useCallback(
    (message: string, lang?: string) => {
      announce(message, 'assertive', lang);
    },
    [announce]
  );

  const createProgressTracker = useCallback(
    (direction: TransferDirection, label: string): ProgressAnnouncer => {
      let lastMilestone = 0;
      let finished = false;
      const target = label.trim() || t('liveAnnouncer.defaultTarget');

      return {
        start: () => {
          lastMilestone = 0;
          finished = false;
          announcePolite(
            direction === 'upload'
              ? t('liveAnnouncer.uploading', { target })
              : t('liveAnnouncer.downloading', { target })
          );
        },
        update: (percent: number) => {
          if (finished || !Number.isFinite(percent)) return;
          const clamped = Math.max(0, Math.min(100, Math.round(percent)));
          let nextMilestone = 0;
          for (const milestone of PROGRESS_MILESTONES) {
            if (clamped >= milestone && milestone > lastMilestone) {
              nextMilestone = milestone;
            }
          }
          if (nextMilestone > 0) {
            lastMilestone = nextMilestone;
            announcePolite(
              direction === 'upload'
                ? t('liveAnnouncer.uploadingProgress', { target, percent: nextMilestone })
                : t('liveAnnouncer.downloadingProgress', { target, percent: nextMilestone })
            );
          }
        },
        complete: (detail?: string) => {
          if (finished) return;
          finished = true;
          announcePolite(
            detail?.trim() ||
              (direction === 'upload'
                ? t('liveAnnouncer.uploadComplete', { target })
                : t('liveAnnouncer.downloadComplete', { target }))
          );
        },
        fail: (reason?: string) => {
          if (finished) return;
          finished = true;
          if (politeTimerRef.current !== null) {
            window.clearTimeout(politeTimerRef.current);
            politeTimerRef.current = null;
          }
          const trimmedReason = reason?.trim();
          announceAssertive(
            trimmedReason
              ? direction === 'upload'
                ? t('liveAnnouncer.uploadFailed', { reason: trimmedReason })
                : t('liveAnnouncer.downloadFailed', { reason: trimmedReason })
              : direction === 'upload'
              ? t('liveAnnouncer.uploadFailedFor', { target })
              : t('liveAnnouncer.downloadFailedFor', { target })
          );
        },
      };
    },
    [announcePolite, announceAssertive, t]
  );

  const value = useMemo<LiveAnnouncerContextValue>(
    () => ({
      announce,
      announcePolite,
      announceAssertive,
      createProgressTracker,
    }),
    [announce, announcePolite, announceAssertive, createProgressTracker]
  );

  return (
    <LiveAnnouncerContext value={value}>
      {children}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        lang={politeEntry.lang}
        className="sr-only"
        data-testid="live-announcer-polite"
      >
        {politeEntry.text}
      </div>
      <div
        role="alert"
        aria-live="assertive"
        aria-atomic="true"
        lang={assertiveEntry.lang}
        className="sr-only"
        data-testid="live-announcer-assertive"
      >
        {assertiveEntry.text}
      </div>
    </LiveAnnouncerContext>
  );
};
