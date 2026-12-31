import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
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

export interface UseShareLinksControllerOptions {
  enabled: boolean;
  isProvided: boolean;
  allowEnableOverride: boolean;
  showToast?: ShareToastFn;
}

export function useShareLinksController({
  enabled,
  isProvided,
  allowEnableOverride,
  showToast,
}: UseShareLinksControllerOptions): ShareLinksContextValue {
  const { t } = useTranslation();
  const [overrideEnabled, setOverrideEnabled] = useState<boolean | undefined>(undefined);
  const effectiveEnabled = allowEnableOverride ? (overrideEnabled ?? enabled) : enabled;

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
    if (isProvided) {
      showToastRef.current = showToast;
    }
  }, [isProvided, showToast]);

  const setShowToast = useCallback((fn: ShareToastFn | undefined) => {
    showToastRef.current = fn;
  }, []);

  const setEnabled = useCallback(
    (nextEnabled: boolean) => {
      if (!allowEnableOverride) return;
      setOverrideEnabled(nextEnabled);
    },
    [allowEnableOverride]
  );

  const revokeShareLink = useCallback(
    async (id: string, callOptions?: ShareMutationOptions): Promise<ShareLinkRevokeResult> => {
      const result = await revokeLink(id);
      const toast = callOptions?.showToast ?? showToastRef.current;
      if (result.ok) {
        toast?.(t('shareLink.revoked'));
      } else {
        toast?.(result.error || t('shareLink.revokeError'), 'error');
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
      if (decidingRequestIdRef.current) {
        return { ok: false };
      }
      decidingRequestIdRef.current = requestId;
      setDecidingShareRequestId(requestId);
      try {
        const result = await decideRequest(linkId, requestId, decision);
        const toast = callOptions?.showToast ?? showToastRef.current;
        if (result.ok) {
          toast?.(
            decision === 'accept'
              ? t('shareLink.requestAcceptedToast')
              : t('shareLink.requestDeclinedToast')
          );
        } else {
          toast?.(result.error || t('shareLink.requestDecisionError'), 'error');
        }
        return result;
      } finally {
        if (decidingRequestIdRef.current === requestId) {
          decidingRequestIdRef.current = null;
        }
        setDecidingShareRequestId((curr) => (curr === requestId ? null : curr));
      }
    },
    [decideRequest, t]
  );

  return useMemo<ShareLinksContextValue>(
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
      isProvided,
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
      isProvided,
    ]
  );
}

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
  const standaloneValue = useShareLinksController({
    enabled: shouldRunStandalone,
    isProvided: false,
    allowEnableOverride: false,
  });

  return ctx ?? standaloneValue;
}
