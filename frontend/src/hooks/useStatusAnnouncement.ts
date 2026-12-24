import { useEffect, useRef } from 'react';
import { useAnnouncer, type AnnouncePoliteness } from './useAnnouncer';

/**
 * Announces non-empty status or alert message transitions through
 * LiveAnnouncerProvider while deduplicating identical consecutive renders
 * (including React.StrictMode double-invoked effects). Clearing the message
 * resets the dedupe key so repeated identical messages announce again.
 */
export function useStatusAnnouncement(
  message: string | null | undefined,
  politeness: AnnouncePoliteness = 'polite'
): void {
  const { announce } = useAnnouncer();
  const lastAnnouncedRef = useRef('');

  useEffect(() => {
    const trimmed = typeof message === 'string' ? message.trim() : '';
    if (!trimmed) {
      lastAnnouncedRef.current = '';
      return;
    }

    const key = `${politeness}:${trimmed}`;
    if (lastAnnouncedRef.current === key) {
      return;
    }

    lastAnnouncedRef.current = key;
    announce(trimmed, politeness);
  }, [message, politeness, announce]);
}
