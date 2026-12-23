import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import {
  useShareLinks,
  type ShareLinkRecord,
  type ShareLinkRevokeResult,
  type ShareRequestDecisionResult,
} from './useShareLinks';
import { useTranslation } from '../i18n';

export type ShareToastFn = (
  msg: string,
  type?: 'info' | 'success' | 'error' | 'warning'
) => void;

export interface ShareMutationOptions {
  showToast?: ShareToastFn;
}

export interface ShareLinksContextValue {
  links: ShareLinkRecord[];
  linksByPath: Map<string, ShareLinkRecord[]>;
  activeLinkPaths: Set<string>;
  refresh: () => Promise<void>;
  revokeShareLink: (
    id: string,
    options?: ShareMutationOptions
  ) => Promise<ShareLinkRevokeResult>;
  decideShareRequest: (
    linkId: string,
    requestId: string,
    decision: 'accept' | 'decline',
    options?: ShareMutationOptions
  ) => Promise<ShareRequestDecisionResult>;
  decidingShareRequestId: string | null;
  openShareModalLinkId: string | null;
  setOpenShareModalLinkId: (linkId: string | null) => void;
  setEnabled: (enabled: boolean) => void;
  setShowToast: (fn: ShareToastFn | undefined) => void;
  isProvided: boolean;
}

export const ShareLinksContext = createContext<ShareLinksContextValue | null>(null);

export interface UseShareLinksContextOptions {
  /**
   * When mounted standalone outside ShareLinksProvider (for example in
   * standalone FileTransfer test harnesses), opt in to fetching /api/share-links.
   */
  standaloneFetch?: boolean;
}

export function useShareLinksContext(
  options?: UseShareLinksContextOptions
): ShareLinksContextValue {
  const ctx = useContext(ShareLinksContext);
  const shouldRunStandalone = !ctx && Boolean(options?.standaloneFetch);
  const { t } = useTranslation();
  const {
    links,
    linksByPath,
    activeLinkPaths,
    refresh,
    revokeLink,
    decideRequest,
  } = useShareLinks(shouldRunStandalone);

  const [localDecidingShareRequestId, setLocalDecidingShareRequestId] = useState<string | null>(
    null
  );
  const localDecidingRef = useRef<string | null>(null);
  const [localOpenShareModalLinkId, setLocalOpenShareModalLinkId] = useState<string | null>(null);
  const localToastRef = useRef<ShareToastFn | undefined>(undefined);

  const setShowToast = useCallback((fn: ShareToastFn | undefined) => {
    localToastRef.current = fn;
  }, []);

  const setEnabled = useCallback((_enabled: boolean) => {
    // No-op in standalone fallback mode.
  }, []);

  const revokeShareLink = useCallback(
    async (id: string, callOptions?: ShareMutationOptions): Promise<ShareLinkRevokeResult> => {
      const result = await revokeLink(id);
      const toast = callOptions?.showToast ?? localToastRef.current;
      if (result.ok) {
        toast?.(t('shareLink.revoked'));
      } else {
        toast?.(result.error || 'Could not revoke share link', 'error');
      }
      return result;
    },
    [revokeLink, t]
  );

  const decideShareRequest = useCallback(
    async (
      linkId: string,
      requestId: string,
      decision: 'accept' | 'decline',
      callOptions?: ShareMutationOptions
    ): Promise<ShareRequestDecisionResult> => {
      if (localDecidingRef.current) {
        return { ok: false };
      }
      localDecidingRef.current = requestId;
      setLocalDecidingShareRequestId(requestId);
      try {
        const result = await decideRequest(linkId, requestId, decision);
        const toast = callOptions?.showToast ?? localToastRef.current;
        if (result.ok) {
          toast?.(decision === 'accept' ? 'Guest request accepted' : 'Guest request declined');
        } else {
          toast?.(result.error || 'Could not process guest request', 'error');
        }
        return result;
      } finally {
        if (localDecidingRef.current === requestId) {
          localDecidingRef.current = null;
        }
        setLocalDecidingShareRequestId((curr) => (curr === requestId ? null : curr));
      }
    },
    [decideRequest]
  );

  const standaloneValue = useMemo<ShareLinksContextValue>(
    () => ({
      links,
      linksByPath,
      activeLinkPaths,
      refresh,
      revokeShareLink,
      decideShareRequest,
      decidingShareRequestId: localDecidingShareRequestId,
      openShareModalLinkId: localOpenShareModalLinkId,
      setOpenShareModalLinkId: setLocalOpenShareModalLinkId,
      setEnabled,
      setShowToast,
      isProvided: false,
    }),
    [
      links,
      linksByPath,
      activeLinkPaths,
      refresh,
      revokeShareLink,
      decideShareRequest,
      localDecidingShareRequestId,
      localOpenShareModalLinkId,
      setEnabled,
      setShowToast,
    ]
  );

  return ctx ?? standaloneValue;
}
