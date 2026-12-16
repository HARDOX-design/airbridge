import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

export type AnnouncePoliteness = 'polite' | 'assertive';
export type TransferDirection = 'upload' | 'download';

export interface ProgressAnnouncer {
  start: () => void;
  update: (percent: number) => void;
  complete: (detail?: string) => void;
  fail: (reason?: string) => void;
}

export interface LiveAnnouncerContextValue {
  announce: (message: string, politeness?: AnnouncePoliteness) => void;
  announcePolite: (message: string) => void;
  announceAssertive: (message: string) => void;
  createProgressTracker: (direction: TransferDirection, label: string) => ProgressAnnouncer;
}

const PROGRESS_MILESTONES = [25, 50, 75] as const;
const ANNOUNCE_DELAY_MS = 50;

const noopProgressTracker: ProgressAnnouncer = {
  start: () => {},
  update: () => {},
  complete: () => {},
  fail: () => {},
};

const defaultContextValue: LiveAnnouncerContextValue = {
  announce: () => {},
  announcePolite: () => {},
  announceAssertive: () => {},
  createProgressTracker: () => noopProgressTracker,
};

const LiveAnnouncerContext = createContext<LiveAnnouncerContextValue>(defaultContextValue);

export const LiveAnnouncerProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [politeMessage, setPoliteMessage] = useState('');
  const [assertiveMessage, setAssertiveMessage] = useState('');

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

  const announce = useCallback((message: string, politeness: AnnouncePoliteness = 'polite') => {
    const trimmed = message.trim();
    if (!trimmed) return;

    if (politeness === 'assertive') {
      if (assertiveTimerRef.current !== null) {
        window.clearTimeout(assertiveTimerRef.current);
      }
      // Clear first and re-insert after a short delay so identical consecutive
      // messages trigger a fresh DOM mutation for VoiceOver, NVDA, and JAWS.
      setAssertiveMessage('');
      assertiveTimerRef.current = window.setTimeout(() => {
        setAssertiveMessage(trimmed);
        assertiveTimerRef.current = null;
      }, ANNOUNCE_DELAY_MS);
      return;
    }

    if (politeTimerRef.current !== null) {
      window.clearTimeout(politeTimerRef.current);
    }
    setPoliteMessage('');
    politeTimerRef.current = window.setTimeout(() => {
      setPoliteMessage(trimmed);
      politeTimerRef.current = null;
    }, ANNOUNCE_DELAY_MS);
  }, []);

  const announcePolite = useCallback(
    (message: string) => {
      announce(message, 'polite');
    },
    [announce]
  );

  const announceAssertive = useCallback(
    (message: string) => {
      announce(message, 'assertive');
    },
    [announce]
  );

  const createProgressTracker = useCallback(
    (direction: TransferDirection, label: string): ProgressAnnouncer => {
      let lastMilestone = 0;
      let finished = false;
      const target = label.trim() || 'file';
      const actionVerb = direction === 'upload' ? 'Uploading' : 'Downloading';
      const noun = direction === 'upload' ? 'Upload' : 'Download';

      return {
        start: () => {
          lastMilestone = 0;
          finished = false;
          announcePolite(`${actionVerb} ${target}`);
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
            announcePolite(`${actionVerb} ${target}, ${nextMilestone}% complete`);
          }
        },
        complete: (detail?: string) => {
          if (finished) return;
          finished = true;
          announcePolite(detail?.trim() || `${noun} complete: ${target}`);
        },
        fail: (reason?: string) => {
          if (finished) return;
          finished = true;
          announceAssertive(
            reason?.trim() ? `${noun} failed: ${reason.trim()}` : `${noun} failed for ${target}`
          );
        },
      };
    },
    [announcePolite, announceAssertive]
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
    <LiveAnnouncerContext.Provider value={value}>
      {children}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid="live-announcer-polite"
      >
        {politeMessage}
      </div>
      <div
        role="alert"
        aria-live="assertive"
        aria-atomic="true"
        className="sr-only"
        data-testid="live-announcer-assertive"
      >
        {assertiveMessage}
      </div>
    </LiveAnnouncerContext.Provider>
  );
};

export function useAnnouncer(): LiveAnnouncerContextValue {
  return useContext(LiveAnnouncerContext);
}
