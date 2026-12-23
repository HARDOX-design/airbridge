import { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import type { TraversedFile } from '../utils/folderUpload';
import {
  buildStagedTextItem,
  mergeStagedItems,
  summarizeStagedItems,
  type StagedItem,
} from '../utils/stagingQueue';

const MAX_THUMBNAIL_BYTES = 25 * 1024 * 1024; // 25 MB cap for client-side thumbnail preview URLs

function maybeCreateThumbnailUrl(item: StagedItem): string | undefined {
  if (item.kind !== 'image') return undefined;
  if (item.size > MAX_THUMBNAIL_BYTES) return undefined;
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return undefined;
  try {
    return URL.createObjectURL(item.file);
  } catch {
    return undefined;
  }
}

function safeRevokeObjectUrl(url?: string): void {
  if (!url) return;
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return;
  try {
    URL.revokeObjectURL(url);
  } catch {}
}

export interface StageFilesOutcome {
  addedCount: number;
  duplicateCount: number;
  totalCount: number;
}

export function useStagingQueue() {
  const [stagedItems, setStagedItems] = useState<StagedItem[]>([]);
  const stagedItemsRef = useRef<StagedItem[]>([]);

  useEffect(() => {
    return () => {
      for (const item of stagedItemsRef.current) {
        safeRevokeObjectUrl(item.thumbnailUrl);
      }
      stagedItemsRef.current = [];
    };
  }, []);

  const stageFiles = useCallback((incoming: TraversedFile[]): StageFilesOutcome => {
    const current = stagedItemsRef.current;
    const { addedItems, addedCount, duplicateCount } = mergeStagedItems(current, incoming);

    if (addedCount === 0) {
      return {
        addedCount: 0,
        duplicateCount,
        totalCount: current.length,
      };
    }

    const hydratedAdded = addedItems.map((item) => {
      const thumbnailUrl = maybeCreateThumbnailUrl(item);
      return thumbnailUrl ? { ...item, thumbnailUrl } : item;
    });

    const next = [...current, ...hydratedAdded];
    stagedItemsRef.current = next;
    setStagedItems(next);

    return {
      addedCount,
      duplicateCount,
      totalCount: next.length,
    };
  }, []);

  const stageTextSnippet = useCallback((text: string): StagedItem | null => {
    if (!text || !text.trim()) return null;
    const item = buildStagedTextItem(text);
    const next = [...stagedItemsRef.current, item];
    stagedItemsRef.current = next;
    setStagedItems(next);
    return item;
  }, []);

  const updateStagedTextSnippet = useCallback((id: string, text: string): StagedItem | null => {
    if (!id || !text || !text.trim()) return null;
    const current = stagedItemsRef.current;
    const target = current.find((item) => item.id === id);
    if (!target) return null;
    const updated = buildStagedTextItem(text, {
      existingId: target.id,
      existingName: target.name,
    });
    const next = current.map((item) => (item.id === id ? updated : item));
    stagedItemsRef.current = next;
    setStagedItems(next);
    return updated;
  }, []);

  const removeStagedItem = useCallback((id: string) => {
    const current = stagedItemsRef.current;
    const target = current.find((item) => item.id === id);
    if (!target) return;

    safeRevokeObjectUrl(target.thumbnailUrl);
    const next = current.filter((item) => item.id !== id);
    stagedItemsRef.current = next;
    setStagedItems(next);
  }, []);

  const removeStagedItems = useCallback((ids: Set<string>) => {
    if (ids.size === 0) return;
    const current = stagedItemsRef.current;
    const next: StagedItem[] = [];
    let changed = false;

    for (const item of current) {
      if (ids.has(item.id)) {
        safeRevokeObjectUrl(item.thumbnailUrl);
        changed = true;
      } else {
        next.push(item);
      }
    }

    if (!changed) return;
    stagedItemsRef.current = next;
    setStagedItems(next);
  }, []);

  const clearStagedItems = useCallback(() => {
    const current = stagedItemsRef.current;
    if (current.length === 0) return;
    for (const item of current) {
      safeRevokeObjectUrl(item.thumbnailUrl);
    }
    stagedItemsRef.current = [];
    setStagedItems([]);
  }, []);

  const summary = useMemo(() => summarizeStagedItems(stagedItems), [stagedItems]);

  return {
    stagedItems,
    stagedCount: summary.fileCount,
    stagedTotalBytes: summary.totalBytes,
    stageFiles,
    stageTextSnippet,
    updateStagedTextSnippet,
    removeStagedItem,
    removeStagedItems,
    clearStagedItems,
  };
}
