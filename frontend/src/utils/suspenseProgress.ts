import { useEffect, useSyncExternalStore } from 'react';

export interface SuspenseLoadingSnapshot {
  pendingCount: number;
  isLoading: boolean;
  label: string | null;
}

interface PendingEntry {
  id: number;
  label: string | null;
}

let nextEntryId = 1;
const pendingEntries: PendingEntry[] = [];
const listeners = new Set<() => void>();

let currentSnapshot: SuspenseLoadingSnapshot = {
  pendingCount: 0,
  isLoading: false,
  label: null,
};

function emitChange(): void {
  const count = pendingEntries.length;
  const latestLabel = count > 0 ? pendingEntries[count - 1].label : null;
  currentSnapshot = {
    pendingCount: count,
    isLoading: count > 0,
    label: latestLabel,
  };
  for (const listener of listeners) {
    listener();
  }
}

export function registerPendingLoadingShell(label?: string | null): () => void {
  const id = nextEntryId++;
  const normalizedLabel = label && label.trim().length > 0 ? label.trim() : null;
  pendingEntries.push({ id, label: normalizedLabel });
  emitChange();

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const index = pendingEntries.findIndex((entry) => entry.id === id);
    if (index !== -1) {
      pendingEntries.splice(index, 1);
      emitChange();
    }
  };
}

export function getSuspenseLoadingSnapshot(): SuspenseLoadingSnapshot {
  return currentSnapshot;
}

export function subscribeSuspenseLoading(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSuspenseLoadingState(): SuspenseLoadingSnapshot {
  return useSyncExternalStore(
    subscribeSuspenseLoading,
    getSuspenseLoadingSnapshot,
    getSuspenseLoadingSnapshot
  );
}

export function useRegisterSuspenseLoading(label?: string | null): void {
  useEffect(() => registerPendingLoadingShell(label), [label]);
}
