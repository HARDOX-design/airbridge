import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { isAbortError } from '../utils/abortError.ts';
import { getAuthHeaders } from '../utils/device.ts';
import { serverUrl } from '../utils/serverUrl.ts';
import type {
  ShareLinkRecord,
  ShareRequestDecisionResult,
} from '../utils/shareApprovalQueue.ts';
export {
  filterPendingShareRequests,
  collectPendingShareRequests,
  countPendingShareRequests,
  formatShareRequestActionText,
  formatShareRequestAnnouncement,
  type PendingShareRequest,
  type ShareLinkRecord,
  type QueuedShareRequest,
  type ShareRequestDecisionResult,
} from '../utils/shareApprovalQueue.ts';

export interface ShareLinkRevokeResult {
  ok: boolean;
  error?: string;
}

export function normalizeShareRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
}

export function formatShareCountdown(
  expiresAt: number,
  nowMs: number,
  expiredLabel = 'Expired'
): string {
  const diffMs = expiresAt - nowMs;
  if (diffMs <= 0) return expiredLabel;
  const totalSeconds = Math.ceil(diffMs / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.ceil(diffMs / 60000);
  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours >= 24) {
    const days = Math.floor(totalHours / 24);
    const remHours = totalHours % 24;
    return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
  }
  const mins = totalMinutes % 60;
  return mins > 0 ? `${totalHours}h ${mins}m` : `${totalHours}h`;
}

async function fetchShareLinksList(signal?: AbortSignal): Promise<ShareLinkRecord[] | null> {
  try {
    const res = await fetch(serverUrl('/api/share-links'), {
      headers: getAuthHeaders({ Accept: 'application/json' }),
      signal,
    });
    if (!res.ok || signal?.aborted) return null;
    const data = (await res.json()) as { links?: ShareLinkRecord[] };
    return Array.isArray(data.links) ? data.links : null;
  } catch (err: unknown) {
    if (isAbortError(err)) {
      return null;
    }
    return null;
  }
}

export async function revokeShareLinkApi(id: string): Promise<ShareLinkRevokeResult> {
  try {
    const res = await fetch(serverUrl(`/api/share-links/${encodeURIComponent(id)}`), {
      method: 'DELETE',
      headers: getAuthHeaders(),
    });
    if (!res.ok) {
      const errData = (await res.json().catch(() => ({}))) as { error?: string };
      const error = typeof errData.error === 'string' && errData.error.trim() ? errData.error : undefined;
      return error ? { ok: false, error } : { ok: false };
    }
    return { ok: true };
  } catch (err) {
    const error = err instanceof Error && err.message.trim() ? err.message : undefined;
    return error ? { ok: false, error } : { ok: false };
  }
}

export async function decideShareRequestApi(
  linkId: string,
  requestId: string,
  decision: 'accept' | 'decline'
): Promise<ShareRequestDecisionResult> {
  try {
    const res = await fetch(
      serverUrl(
        `/api/share-links/${encodeURIComponent(linkId)}/requests/${encodeURIComponent(requestId)}/decision`
      ),
      {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ decision }),
      }
    );
    if (!res.ok) {
      const errData = (await res.json().catch(() => ({}))) as { error?: string };
      const error = typeof errData.error === 'string' && errData.error.trim() ? errData.error : undefined;
      return error ? { ok: false, error } : { ok: false };
    }
    const data = (await res.json()) as { link?: ShareLinkRecord };
    return data.link ? { ok: true, link: data.link } : { ok: true };
  } catch (err) {
    const error = err instanceof Error && err.message.trim() ? err.message : undefined;
    return error ? { ok: false, error } : { ok: false };
  }
}

export function useShareLinks(enabled = true) {
  const [links, setLinks] = useState<ShareLinkRecord[]>([]);
  const abortRef = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    if (!enabled) return;
    if (abortRef.current) {
      abortRef.current.abort();
    }
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const next = await fetchShareLinksList(controller.signal);
      if (next && !controller.signal.aborted) {
        setLinks(next);
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    const initialController = new AbortController();
    void fetchShareLinksList(initialController.signal).then((next) => {
      if (next && !initialController.signal.aborted) {
        setLinks(next);
      }
    });

    const handleSync = () => {
      void refresh();
    };

    window.addEventListener('airbridge_share_links_updated', handleSync);
    window.addEventListener('airbridge_file_deleted', handleSync);
    return () => {
      initialController.abort();
      window.removeEventListener('airbridge_share_links_updated', handleSync);
      window.removeEventListener('airbridge_file_deleted', handleSync);
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
    };
  }, [enabled, refresh]);

  const revokeLink = useCallback(async (id: string): Promise<ShareLinkRevokeResult> => {
    const result = await revokeShareLinkApi(id);
    if (result.ok) {
      setLinks((prev) => prev.filter((item) => item.id !== id));
    }
    return result;
  }, []);

  const decideRequest = useCallback(
    async (
      linkId: string,
      requestId: string,
      decision: 'accept' | 'decline'
    ): Promise<ShareRequestDecisionResult> => {
      const result = await decideShareRequestApi(linkId, requestId, decision);
      if (!result.ok) {
        return result;
      }
      if (result.link) {
        const updatedLink = result.link;
        setLinks((prev) =>
          prev.map((item) => (item.id === updatedLink.id ? updatedLink : item))
        );
        return result;
      }
      setLinks((prev) =>
        prev.map((item) =>
          item.id === linkId
            ? {
                ...item,
                pendingRequests: (item.pendingRequests || []).filter((req) => req.id !== requestId),
              }
            : item
        )
      );
      return result;
    },
    []
  );

  const linksByPath = useMemo(() => {
    const map = new Map<string, ShareLinkRecord[]>();
    const appendKey = (rawPath: string, item: ShareLinkRecord) => {
      const key = normalizeShareRelPath(rawPath);
      if (!key) return;
      const list = map.get(key);
      if (list) {
        if (!list.includes(item)) list.push(item);
      } else {
        map.set(key, [item]);
      }
    };
    for (const item of links) {
      if (item.mode === 'receive') continue;
      if (Array.isArray(item.items) && item.items.length > 0) {
        for (const entry of item.items) {
          appendKey(entry.relPath, item);
        }
      } else {
        appendKey(item.path, item);
      }
    }
    return map;
  }, [links]);

  const activeLinkPaths = useMemo(() => new Set(linksByPath.keys()), [linksByPath]);

  return {
    links,
    linksByPath,
    activeLinkPaths,
    refresh,
    revokeLink,
    decideRequest,
  };
}
