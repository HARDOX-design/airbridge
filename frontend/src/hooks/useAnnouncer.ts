import { createContext, useContext } from 'react';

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

export const LiveAnnouncerContext = createContext<LiveAnnouncerContextValue>(defaultContextValue);

export function useAnnouncer(): LiveAnnouncerContextValue {
  return useContext(LiveAnnouncerContext);
}

export function useHasLiveAnnouncer(): boolean {
  return useContext(LiveAnnouncerContext) !== defaultContextValue;
}
