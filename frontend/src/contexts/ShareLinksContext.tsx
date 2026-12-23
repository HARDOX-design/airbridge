import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useShareLinks,
  type ShareLinkRevokeResult,
  type ShareRequestDecisionResult,
} from '../hooks/useShareLinks';
import {
  ShareLinksContext,
  type ShareLinksContextValue,
  type ShareMutationOptions,
  type ShareToastFn,
} from '../hooks/useShareLinksContext';
import { useTranslation } from '../i18n';

interface ShareLinksProviderProps {
  enabled?: boolean;
  showToast?: ShareToastFn;
  children: React.ReactNode;
}

export const ShareLinksProvider: React.FC<ShareLinksProviderProps> = ({
  enabled = true,
  showToast,
  children,
}) => {
  const { t } = useTranslation();
  const [overrideEnabled, setOverrideEnabled] = useState<boolean | undefined>(undefined);
  const effectiveEnabled = overrideEnabled ?? enabled;

  const {
    links,
    linksByPath,
    activeLinkPaths,
    refresh,
    revokeLink,
    decideRequest,
  } = useShareLinks(effectiveEnabled);

  const [decidingShareRequestId, setDecidingShareRequestId] = useState<string | null>(null);
  const decidingRequestIdRef = useRef<string | null>(null);
  const [openShareModalLinkId, setOpenShareModalLinkId] = useState<string | null>(null);

  const showToastRef = useRef<ShareToastFn | undefined>(showToast);
  useEffect(() => {
    showToastRef.current = showToast;
  }, [showToast]);

  const setShowToast = useCallback((fn: ShareToastFn | undefined) => {
    showToastRef.current = fn;
  }, []);

  const setEnabled = useCallback((nextEnabled: boolean) => {
    setOverrideEnabled(nextEnabled);
  }, []);

  const revokeShareLink = useCallback(
    async (id: string, options?: ShareMutationOptions): Promise<ShareLinkRevokeResult> => {
      const result = await revokeLink(id);
      const toast = options?.showToast ?? showToastRef.current;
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
      options?: ShareMutationOptions
    ): Promise<ShareRequestDecisionResult> => {
      if (decidingRequestIdRef.current) {
        return { ok: false };
      }
      decidingRequestIdRef.current = requestId;
      setDecidingShareRequestId(requestId);
      try {
        const result = await decideRequest(linkId, requestId, decision);
        const toast = options?.showToast ?? showToastRef.current;
        if (result.ok) {
          toast?.(decision === 'accept' ? 'Guest request accepted' : 'Guest request declined');
        } else {
          toast?.(result.error || 'Could not process guest request', 'error');
        }
        return result;
      } finally {
        if (decidingRequestIdRef.current === requestId) {
          decidingRequestIdRef.current = null;
        }
        setDecidingShareRequestId((curr) => (curr === requestId ? null : curr));
      }
    },
    [decideRequest]
  );

  const value = useMemo<ShareLinksContextValue>(
    () => ({
      links,
      linksByPath,
      activeLinkPaths,
      refresh,
      revokeShareLink,
      decideShareRequest,
      decidingShareRequestId,
      openShareModalLinkId,
      setOpenShareModalLinkId,
      setEnabled,
      setShowToast,
      isProvided: true,
    }),
    [
      links,
      linksByPath,
      activeLinkPaths,
      refresh,
      revokeShareLink,
      decideShareRequest,
      decidingShareRequestId,
      openShareModalLinkId,
      setEnabled,
      setShowToast,
    ]
  );

  return (
    <ShareLinksContext.Provider value={value}>
      {children}
    </ShareLinksContext.Provider>
  );
};
