import React, { useState, useEffect, useCallback, useId, useMemo, useRef } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { X, RefreshCw, Check, Copy, Lock, Loader2, Link2, RotateCw, ShieldCheck, Clock, Maximize2, AlertTriangle } from 'lucide-react';
import type { ServerInfo } from '../hooks/useWebSocket';
import {
  filterPendingShareRequests,
  type PendingShareRequest,
  type ShareLinkRecord,
} from '../hooks/useShareLinks';
import { useShareLinksContext } from '../hooks/useShareLinksContext';
import { useAnnouncer, useHasLiveAnnouncer } from '../hooks/useAnnouncer';
import { AccessibleModal } from './AccessibleModal';
import { AccessibleSwitch } from './AccessibleSwitch';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ShareRequestCard } from './ShareRequestCard';
import { isAbortError } from '../utils/abortError';
import { copyToClipboard } from '../utils/clipboard';
import { getAuthHeaders } from '../utils/device';
import { serverOrigin, serverUrl } from '../utils/serverUrl';
import { formatByteCount } from '../utils/formatDuration';
import {
  getFallbackLang,
  translateShareError,
  useTranslation,
  type TranslationKey,
  type TranslationParams,
} from '../i18n';
import {
  DEFAULT_CUSTOM_DOWNLOAD_LIMIT,
  MAX_CUSTOM_DOWNLOAD_LIMIT,
  buildShareQrUrl,
  countEncryptedShareTargets,
  createShareLinkSyncController,
  didShareLinkMaxDownloadsApply,
  mergeShareLinkRecord,
  parseCustomDownloadLimit,
  resolveShareLinkMaxDownloads,
  shouldWarnEncryptedBundleDownloadLimit,
} from '../utils/shareLinkSync';

export interface ShareLinkTarget {
  relPath: string;
  name: string;
  size: number;
  isDirectory?: boolean;
  fileCount?: number;
}

export type ShareLinkModalConfig =
  | { mode: 'send'; items: ShareLinkTarget[] }
  | { mode: 'receive'; linkId?: string };

type ExpiryOption = '15m' | '1h' | '24h' | '3d' | '7d';
interface ShareLinkModalProps {
  target?: ShareLinkTarget | null;
  config?: ShareLinkModalConfig | null;
  onClose: () => void;
  onActiveLinkChange?: (linkId: string | null) => void;
  serverInfo?: ServerInfo | null;
  showToast?: (msg: string) => void;
}

const EXPIRY_OPTIONS: Array<{ key: ExpiryOption; label: string }> = [
  { key: '15m', label: '15m' },
  { key: '1h', label: '1h' },
  { key: '24h', label: '24h' },
  { key: '3d', label: '3d' },
  { key: '7d', label: '7d' },
];

const DOWNLOAD_LIMIT_PRESET_VALUES = [1, 3, 5] as const;

function isExpiryOption(value: unknown): value is ExpiryOption {
  return (
    value === '15m' ||
    value === '1h' ||
    value === '24h' ||
    value === '3d' ||
    value === '7d'
  );
}

function resolveRecordMaxDownloads(record: ShareLinkRecord): number | null {
  return resolveShareLinkMaxDownloads(record);
}

function buildConfigKey(cfg: ShareLinkModalConfig | null): string | null {
  if (!cfg) return null;
  if (cfg.mode === 'receive') return cfg.linkId ? `receive:${cfg.linkId}` : 'receive';
  if (cfg.items.length === 0) return null;
  return `send:${cfg.items.map((item) => item.relPath).sort().join('|')}`;
}

function formatIncomingRequestAnnouncement(
  requests: PendingShareRequest[],
  t: (key: TranslationKey, params?: TranslationParams) => string
): string {
  return requests
    .map((req) => {
      if (req.action === 'upload') {
        return req.summary
          ? t('shareLink.incomingRequestUploadWithDetail', {
              device: req.deviceLabel,
              detail: req.summary,
            })
          : t('shareLink.incomingRequestUpload', { device: req.deviceLabel });
      }
      return req.summary
        ? t('shareLink.incomingRequestDownloadWithDetail', {
            device: req.deviceLabel,
            detail: req.summary,
          })
        : t('shareLink.incomingRequestDownload', { device: req.deviceLabel });
    })
    .join('. ');
}

export const ShareLinkModal: React.FC<ShareLinkModalProps> = ({
  target = null,
  config = null,
  onClose,
  onActiveLinkChange,
  serverInfo,
  showToast,
}) => {
  const { t, locale } = useTranslation();
  const titleId = useId();
  const qrZoomTitleId = useId();
  const customLimitErrorId = useId();
  const customLimitHintId = useId();
  const hasHttps = Boolean(serverInfo?.httpsPort);

  const resolvedConfig = useMemo<ShareLinkModalConfig | null>(() => {
    if (config) return config;
    if (target) return { mode: 'send', items: [target] };
    return null;
  }, [config, target]);

  const configKey = buildConfigKey(resolvedConfig);
  const encryptedItemsCount =
    resolvedConfig?.mode === 'send'
      ? countEncryptedShareTargets(resolvedConfig.items)
      : 0;
  const isEncryptedTarget = encryptedItemsCount > 0;
  const isEncryptedBundle = Boolean(
    resolvedConfig?.mode === 'send' &&
      resolvedConfig.items.length > 1 &&
      encryptedItemsCount > 0
  );
  const { announcePolite } = useAnnouncer();
  const hasLiveAnnouncer = useHasLiveAnnouncer();
  const {
    revokeShareLink,
    decideShareRequest,
    decidingShareRequestId,
    setOpenShareModalLinkId,
  } = useShareLinksContext();
  const [link, setLink] = useState<ShareLinkRecord | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [pinStatusMessage, setPinStatusMessage] = useState('');
  const [requestStatusMessage, setRequestStatusMessage] = useState('');
  const seenRequestIdsRef = useRef<Set<string>>(new Set());
  const seenRequestsLinkIdRef = useRef<string | null>(null);
  const [expiresIn, setExpiresIn] = useState<ExpiryOption>('1h');
  const [requirePin, setRequirePin] = useState(false);
  const [maxDownloads, setMaxDownloads] = useState<number | null>(null);
  const [customLimitOpen, setCustomLimitOpen] = useState(false);
  const [customLimitInput, setCustomLimitInput] = useState(String(DEFAULT_CUSTOM_DOWNLOAD_LIMIT));
  const [autoAccept, setAutoAccept] = useState(false);
  const [protocol, setProtocol] = useState<'http' | 'https'>(() =>
    isEncryptedTarget && hasHttps ? 'https' : 'http'
  );
  const [isLoading, setIsLoading] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [isRevoking, setIsRevoking] = useState(false);
  const [error, setError] = useState('');
  const [errorIsFallback, setErrorIsFallback] = useState(false);
  const [copied, setCopied] = useState(false);
  const [embedPinInQr, setEmbedPinInQr] = useState(true);
  const [qrZoomOpen, setQrZoomOpen] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [failedAction, setFailedAction] = useState<
    | { type: 'load' }
    | { type: 'create' }
    | {
        type: 'update';
        next: {
          expiresIn: ExpiryOption;
          requirePin: boolean;
          maxDownloads: number | null;
          autoAccept: boolean;
          regeneratePin?: boolean;
        };
      }
    | null
  >(null);

  const useHttps = hasHttps && protocol === 'https';

  const baseOrigin = serverInfo
    ? useHttps
      ? `https://${serverInfo.primaryIp}:${serverInfo.httpsPort}`
      : `http://${serverInfo.primaryIp}:${serverInfo.port}`
    : typeof window !== 'undefined'
      ? serverOrigin()
      : '';

  const shareUrl = link ? `${baseOrigin}${link.sharePath}` : '';
  const qrUrl = buildShareQrUrl(shareUrl, {
    requirePin,
    pin: link?.pin,
    embedPin: embedPinInQr,
  });

  const [prevConfigKey, setPrevConfigKey] = useState<string | null>(configKey);
  if (configKey !== prevConfigKey) {
    setPrevConfigKey(configKey);
    if (!configKey) {
      setLink(null);
      setExpiresIn('1h');
      setRequirePin(false);
      setMaxDownloads(null);
      setCustomLimitOpen(false);
      setCustomLimitInput(String(DEFAULT_CUSTOM_DOWNLOAD_LIMIT));
      setAutoAccept(false);
      setError('');
      setErrorIsFallback(false);
      setCopied(false);
      setEmbedPinInQr(true);
      setQrZoomOpen(false);
      setIsLoading(false);
      setIsCreating(false);
      setIsUpdating(false);
      setFailedAction(null);
    } else {
      setProtocol(isEncryptedTarget && hasHttps ? 'https' : 'http');
      setLink(null);
      setExpiresIn('1h');
      setRequirePin(false);
      setMaxDownloads(null);
      setCustomLimitOpen(false);
      setCustomLimitInput(String(DEFAULT_CUSTOM_DOWNLOAD_LIMIT));
      setAutoAccept(false);
      setIsLoading(true);
      setError('');
      setErrorIsFallback(false);
      setCopied(false);
      setEmbedPinInQr(true);
      setQrZoomOpen(false);
      setFailedAction(null);
    }
  }

  const syncFromLink = useCallback(
    (record: ShareLinkRecord, options?: { preserveCustomLimitDraft?: boolean }) => {
      if (seenRequestsLinkIdRef.current !== record.id) {
        seenRequestsLinkIdRef.current = record.id;
        seenRequestIdsRef.current = new Set((record.pendingRequests || []).map((req) => req.id));
      } else {
        for (const req of record.pendingRequests || []) {
          seenRequestIdsRef.current.add(req.id);
        }
      }
      setLink(record);
      setExpiresIn(isExpiryOption(record.expiresIn) ? record.expiresIn : '1h');
      setRequirePin(Boolean(record.requirePin));
      const resolvedMax = resolveRecordMaxDownloads(record);
      setMaxDownloads(resolvedMax);
      if (!options?.preserveCustomLimitDraft) {
        if (resolvedMax !== null && !DOWNLOAD_LIMIT_PRESET_VALUES.includes(resolvedMax as 1 | 3 | 5)) {
          setCustomLimitOpen(true);
          setCustomLimitInput(String(resolvedMax));
        } else {
          setCustomLimitOpen(false);
        }
      }
      setAutoAccept(Boolean(record.autoAccept));
    },
    []
  );

  useEffect(() => {
    if (!resolvedConfig || !configKey) {
      return;
    }

    let cancelled = false;
    const controller = new AbortController();

    (async () => {
      try {
        let existing: ShareLinkRecord | null = null;
        if (resolvedConfig.mode === 'receive') {
          if (resolvedConfig.linkId) {
            const singleRes = await fetch(
              serverUrl(`/api/share-links/${encodeURIComponent(resolvedConfig.linkId)}`),
              {
                headers: getAuthHeaders({ Accept: 'application/json' }),
                signal: controller.signal,
              }
            );
            if (!singleRes.ok) {
              const errData = await singleRes.json().catch(() => ({}));
              const resolved = translateShareError(
                locale,
                errData.errorCode,
                { waitSeconds: errData.waitSeconds ?? '' },
                errData.error,
                'shareLink.loadError'
              );
              throw Object.assign(new Error(resolved.text), { isFallback: resolved.isFallback });
            }
            existing = (await singleRes.json()) as ShareLinkRecord;
          } else {
            const listRes = await fetch(serverUrl('/api/share-links?mode=receive'), {
              headers: getAuthHeaders({ Accept: 'application/json' }),
              signal: controller.signal,
            });
            if (!listRes.ok) {
              const errData = await listRes.json().catch(() => ({}));
              const resolved = translateShareError(
                locale,
                errData.errorCode,
                { waitSeconds: errData.waitSeconds ?? '' },
                errData.error,
                'shareLink.loadManyError'
              );
              throw Object.assign(new Error(resolved.text), { isFallback: resolved.isFallback });
            }
            const data = (await listRes.json()) as { links?: ShareLinkRecord[] };
            existing = Array.isArray(data.links) && data.links.length > 0 ? data.links[0] : null;
          }
        } else if (resolvedConfig.items.length === 1) {
          const listRes = await fetch(
            serverUrl(`/api/share-links?path=${encodeURIComponent(resolvedConfig.items[0].relPath)}`),
            {
              headers: getAuthHeaders({ Accept: 'application/json' }),
              signal: controller.signal,
            }
          );
          if (!listRes.ok) {
            const errData = await listRes.json().catch(() => ({}));
            const resolved = translateShareError(
              locale,
              errData.errorCode,
              { waitSeconds: errData.waitSeconds ?? '' },
              errData.error,
              'shareLink.loadError'
            );
            throw Object.assign(new Error(resolved.text), { isFallback: resolved.isFallback });
          }
          const data = (await listRes.json()) as { links?: ShareLinkRecord[] };
          existing = Array.isArray(data.links) && data.links.length > 0 ? data.links[0] : null;
        } else {
          const listRes = await fetch(serverUrl('/api/share-links?mode=send'), {
            headers: getAuthHeaders({ Accept: 'application/json' }),
            signal: controller.signal,
          });
          if (!listRes.ok) {
            const errData = await listRes.json().catch(() => ({}));
            const resolved = translateShareError(
              locale,
              errData.errorCode,
              { waitSeconds: errData.waitSeconds ?? '' },
              errData.error,
              'shareLink.loadManyError'
            );
            throw Object.assign(new Error(resolved.text), { isFallback: resolved.isFallback });
          }
          const data = (await listRes.json()) as { links?: ShareLinkRecord[] };
          const targetKey = resolvedConfig.items.map((item) => item.relPath).sort().join('|');
          existing = (data.links || []).find((candidate) => {
            if (!candidate.isBundle || !Array.isArray(candidate.items)) return false;
            const candidateKey = candidate.items.map((i) => i.relPath).sort().join('|');
            return candidateKey === targetKey;
          }) || null;
        }

        if (!cancelled) {
          setFailedAction(null);
          setError('');
          setErrorIsFallback(false);
          if (existing) {
            syncFromLink(existing);
          } else {
            setLink(null);
          }
        }
      } catch (err: unknown) {
        if (cancelled) return;
        if (isAbortError(err)) {
          return;
        }
        const isFallback = Boolean(err && typeof err === 'object' && 'isFallback' in err && (err as { isFallback?: boolean }).isFallback);
        setError(err instanceof Error ? err.message : t('shareLink.loadError'));
        setErrorIsFallback(isFallback);
        setFailedAction({ type: 'load' });
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [configKey, locale, resolvedConfig, reloadNonce, syncFromLink, t]);

  // Sync live incoming guest requests and link updates via WebSocket push with guarded fallback polling
  const activeLinkId = link?.id ?? null;
  const activeLinkAutoAccept = Boolean(link?.autoAccept);
  useEffect(() => {
    if (!activeLinkId) return;

    const syncController = createShareLinkSyncController({
      activeLinkId,
      autoAccept: activeLinkAutoAccept,
      fetchLink: async (linkId, signal) => {
        const res = await fetch(serverUrl(`/api/share-links/${encodeURIComponent(linkId)}`), {
          headers: getAuthHeaders({ Accept: 'application/json' }),
          signal,
        });
        if (!res.ok || signal.aborted) return null;
        return (await res.json()) as ShareLinkRecord;
      },
      onLink: (fresh) => {
        const incoming = Array.isArray(fresh.pendingRequests) ? fresh.pendingRequests : [];
        if (seenRequestsLinkIdRef.current !== fresh.id) {
          seenRequestsLinkIdRef.current = fresh.id;
          seenRequestIdsRef.current = new Set(incoming.map((req) => req.id));
        } else {
          const newlyArrived = incoming.filter((req) => !seenRequestIdsRef.current.has(req.id));
          if (newlyArrived.length > 0) {
            for (const req of newlyArrived) {
              seenRequestIdsRef.current.add(req.id);
            }
            const announcement = formatIncomingRequestAnnouncement(newlyArrived, t);
            if (hasLiveAnnouncer) {
              announcePolite(announcement);
            } else {
              setRequestStatusMessage(announcement);
            }
          }
        }
        setLink((prev) => mergeShareLinkRecord(prev, fresh));
      },
    });

    return () => {
      syncController.dispose();
    };
  }, [activeLinkId, activeLinkAutoAccept, announcePolite, hasLiveAnnouncer, t]);

  const parsedCustomLimit = useMemo(
    () => parseCustomDownloadLimit(customLimitInput),
    [customLimitInput]
  );
  const isCustomLimitInvalid = customLimitOpen && !parsedCustomLimit.valid;
  const canSaveCustomLimit = Boolean(
    link && parsedCustomLimit.valid && parsedCustomLimit.value !== maxDownloads
  );

  const handleCreateLink = useCallback(async () => {
    if (!resolvedConfig) return;
    if (customLimitOpen && !parsedCustomLimit.valid) return;
    const effectiveMaxDownloads = customLimitOpen && parsedCustomLimit.valid
      ? parsedCustomLimit.value
      : maxDownloads;
    setIsCreating(true);
    setError('');
    setFailedAction(null);
    try {
      const payload = resolvedConfig.mode === 'receive'
        ? {
            mode: 'receive',
            expiresIn,
            requirePin,
            maxDownloads: effectiveMaxDownloads,
            singleUse: effectiveMaxDownloads === 1,
            autoAccept,
          }
        : resolvedConfig.items.length > 1
          ? {
              mode: 'send',
              paths: resolvedConfig.items.map((item) => item.relPath),
              expiresIn,
              requirePin,
              maxDownloads: effectiveMaxDownloads,
              singleUse: effectiveMaxDownloads === 1,
              autoAccept,
            }
          : {
              mode: 'send',
              path: resolvedConfig.items[0].relPath,
              expiresIn,
              requirePin,
              maxDownloads: effectiveMaxDownloads,
              singleUse: effectiveMaxDownloads === 1,
              autoAccept,
            };

      const res = await fetch(serverUrl('/api/share-links'), {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        const resolved = translateShareError(
          locale,
          errData.errorCode,
          { waitSeconds: errData.waitSeconds ?? '' },
          errData.error,
          'shareLink.createError'
        );
        throw Object.assign(new Error(resolved.text), { isFallback: resolved.isFallback });
      }
      const created = (await res.json()) as ShareLinkRecord;
      syncFromLink(created);
      if (created.requirePin && created.pin) {
        setPinStatusMessage(t('shareLink.pinEnabledStatus', { pin: created.pin }));
      }
      showToast?.(t('shareLink.createdToast'));
    } catch (err) {
      const isFallback = Boolean(err && typeof err === 'object' && 'isFallback' in err && (err as { isFallback?: boolean }).isFallback);
      setError(err instanceof Error ? err.message : t('shareLink.createError'));
      setErrorIsFallback(isFallback);
      setFailedAction({ type: 'create' });
    } finally {
      setIsCreating(false);
    }
  }, [
    resolvedConfig,
    customLimitOpen,
    parsedCustomLimit,
    expiresIn,
    requirePin,
    maxDownloads,
    autoAccept,
    locale,
    syncFromLink,
    showToast,
    t,
  ]);

  const applySettings = useCallback(
    async (next: {
      expiresIn: ExpiryOption;
      requirePin: boolean;
      maxDownloads: number | null;
      autoAccept: boolean;
      regeneratePin?: boolean;
    }) => {
      if (!resolvedConfig) return;

      // Configure-Before-Create mode: update draft settings locally without creating a link
      if (!link) {
        setExpiresIn(next.expiresIn);
        setRequirePin(next.requirePin);
        setMaxDownloads(next.maxDownloads);
        setAutoAccept(next.autoAccept);
        setError('');
        setFailedAction(null);
        return;
      }

      const previous = {
        expiresIn,
        requirePin,
        maxDownloads,
        autoAccept,
        pin: link.pin ?? null,
      };

      setExpiresIn(next.expiresIn);
      setRequirePin(next.requirePin);
      setMaxDownloads(next.maxDownloads);
      setAutoAccept(next.autoAccept);
      setIsUpdating(true);
      setError('');
      setFailedAction(null);

      try {
        const res = await fetch(serverUrl(`/api/share-links/${encodeURIComponent(link.id)}`), {
          method: 'PATCH',
          headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            expiresIn: next.expiresIn,
            requirePin: next.requirePin,
            maxDownloads: next.maxDownloads,
            singleUse: next.maxDownloads === 1,
            autoAccept: next.autoAccept,
            regeneratePin: Boolean(next.regeneratePin),
          }),
        });
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          const resolved = translateShareError(
            locale,
            errData.errorCode,
            { waitSeconds: errData.waitSeconds ?? '' },
            errData.error,
            'shareLink.updateError'
          );
          throw Object.assign(new Error(resolved.text), { isFallback: resolved.isFallback });
        }
        const updated = (await res.json()) as ShareLinkRecord;
        if (!didShareLinkMaxDownloadsApply(next.maxDownloads, updated)) {
          throw new Error(t('shareLink.updateError'));
        }
        const preserveCustomLimitDraft = next.maxDownloads === previous.maxDownloads;
        syncFromLink(updated, { preserveCustomLimitDraft });
        if (next.requirePin && updated.pin) {
          if (!previous.requirePin) {
            setPinStatusMessage(t('shareLink.pinEnabledStatus', { pin: updated.pin }));
          } else if (next.regeneratePin || updated.pin !== previous.pin) {
            setPinStatusMessage(t('shareLink.pinRegeneratedStatus', { pin: updated.pin }));
          }
        } else if (previous.requirePin && !next.requirePin) {
          setPinStatusMessage(t('shareLink.pinDisabledStatus'));
        }
        if (next.regeneratePin) {
          showToast?.(t('shareLink.pinRegeneratedToast'));
        } else if (next.autoAccept && !previous.autoAccept) {
          showToast?.(t('shareLink.autoAcceptEnabledToast'));
        }
      } catch (err) {
        // Roll back optimistic toggles on failure
        setExpiresIn(previous.expiresIn);
        setRequirePin(previous.requirePin);
        setMaxDownloads(previous.maxDownloads);
        setAutoAccept(previous.autoAccept);
        const isFallback = Boolean(err && typeof err === 'object' && 'isFallback' in err && (err as { isFallback?: boolean }).isFallback);
        setError(err instanceof Error ? err.message : t('shareLink.updateError'));
        setErrorIsFallback(isFallback);
        setFailedAction({ type: 'update', next });
      } finally {
        setIsUpdating(false);
      }
    },
    [resolvedConfig, link, expiresIn, requirePin, maxDownloads, autoAccept, locale, syncFromLink, showToast, t]
  );

  const handleSaveLiveCustomLimit = () => {
    if (!link || !parsedCustomLimit.valid || parsedCustomLimit.value === maxDownloads) {
      return;
    }
    void applySettings({
      expiresIn,
      requirePin,
      maxDownloads: parsedCustomLimit.value,
      autoAccept,
    });
  };

  const handleRetry = () => {
    if (!failedAction) return;
    if (failedAction.type === 'create') {
      void handleCreateLink();
    } else if (failedAction.type === 'update') {
      void applySettings(failedAction.next);
    } else if (failedAction.type === 'load') {
      setIsLoading(true);
      setError('');
      setFailedAction(null);
      setReloadNonce((n) => n + 1);
    }
  };

  const handleRequestDecision = async (requestId: string, decision: 'accept' | 'decline') => {
    if (!link) return;
    setError('');
    setFailedAction(null);
    const result = await decideShareRequest(link.id, requestId, decision, { showToast });
    if (result.ok) {
      if (result.link) {
        syncFromLink(result.link, { preserveCustomLimitDraft: true });
      }
    } else if (result.error) {
      setError(result.error);
      setErrorIsFallback(true);
    }
  };

  const handleCopy = async () => {
    if (!shareUrl) return;
    const ok = await copyToClipboard(shareUrl);
    if (ok) {
      setCopied(true);
      showToast?.(t('shareLink.copiedToast'));
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleRevoke = async () => {
    if (!link) {
      onClose();
      return;
    }
    setIsRevoking(true);
    setError('');
    setErrorIsFallback(false);
    setFailedAction(null);
    try {
      const result = await revokeShareLink(link.id, { showToast });
      if (!result.ok) {
        if (result.error && result.error.trim()) {
          setError(result.error);
          setErrorIsFallback(true);
        } else {
          setError(t('shareLink.revokeError'));
          setErrorIsFallback(false);
        }
        return;
      }
      seenRequestsLinkIdRef.current = null;
      seenRequestIdsRef.current.clear();
      setRequestStatusMessage('');
      setQrZoomOpen(false);
      setLink(null);
      onClose();
    } finally {
      setIsRevoking(false);
    }
  };

  const activeModalLinkId = link?.id ?? (resolvedConfig?.mode === 'receive' ? (resolvedConfig.linkId ?? null) : null);

  useEffect(() => {
    const nextLinkId = resolvedConfig ? activeModalLinkId : null;
    setOpenShareModalLinkId(nextLinkId);
    onActiveLinkChange?.(nextLinkId);
    return () => {
      setOpenShareModalLinkId(null);
      onActiveLinkChange?.(null);
    };
  }, [resolvedConfig, activeModalLinkId, onActiveLinkChange, setOpenShareModalLinkId]);

  const hasRawPendingRequests = Boolean(
    link && Array.isArray(link.pendingRequests) && link.pendingRequests.length > 0
  );
  useEffect(() => {
    if (!hasRawPendingRequests) return;
    const tick = setInterval(() => {
      setNowMs(Date.now());
    }, 5000);
    return () => clearInterval(tick);
  }, [hasRawPendingRequests]);

  const isReceiveMode = resolvedConfig?.mode === 'receive';
  const sendItems = resolvedConfig?.mode === 'send' ? resolvedConfig.items : [];
  const totalBundleSize = sendItems.reduce((sum, item) => sum + (item.size || 0), 0);
  const pendingRequests = useMemo(
    () => filterPendingShareRequests(link?.pendingRequests, nowMs),
    [link?.pendingRequests, nowMs]
  );

  const modalTitle = isReceiveMode ? t('shareLink.receiveTitle') : t('shareLink.title');
  const modalSubtitle = isReceiveMode
    ? t('shareLink.receiveSubtitle')
    : sendItems.length > 1
      ? t('shareLink.sendManySubtitle', {
          count: sendItems.length,
          size: formatByteCount(totalBundleSize),
        })
      : sendItems.length === 1
        ? sendItems[0].isDirectory
          ? t('shareLink.sendOneFolderSubtitle', {
              name: sendItems[0].name,
              size: formatByteCount(sendItems[0].size),
            })
          : t('shareLink.sendOneFileSubtitle', {
              name: sendItems[0].name,
              size: formatByteCount(sendItems[0].size),
            })
        : '';

  const qrLabel = shareUrl
    ? isReceiveMode
      ? t('shareLink.qrUploadAria', { url: shareUrl })
      : sendItems.length > 1
        ? t('shareLink.qrDownloadManyAria', { count: sendItems.length, url: shareUrl })
        : t('shareLink.qrDownloadItemAria', {
            name: sendItems[0]?.name || t('shareLink.sharedItemFallback'),
            url: shareUrl,
          })
    : t('shareLink.qrDefaultAria');

  const isBusy = isLoading || isCreating || isUpdating || isRevoking;

  return (
    <>
    <AccessibleModal
      isOpen={Boolean(resolvedConfig)}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-x-hidden overflow-y-auto"
      className="max-w-[760px] overflow-hidden p-0"
      panelInitial={{ opacity: 0, scale: 0.96, y: 8 }}
      panelAnimate={{ opacity: 1, scale: 1, y: 0 }}
      panelExit={{ opacity: 0, scale: 0.97, y: 6 }}
    >
      {/* Modal Header */}
      <div
        className="px-6 pt-5 pb-4 flex items-start justify-between gap-4"
        style={{ borderBottom: '1px solid var(--border)' }}
      >
        <div className="min-w-0">
          <h3
            id={titleId}
            className="font-display text-base font-semibold tracking-tight"
            style={{ color: 'var(--text-primary)' }}
          >
            {modalTitle}
          </h3>
          {modalSubtitle && (
            <p className="text-xs mt-0.5 truncate" style={{ color: 'var(--text-secondary)' }}>
              {modalSubtitle}
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('common.close')}
          className="group apple-press w-7 h-7 rounded-lg bg-black/[0.05] dark:bg-white/[0.05] hover:bg-black/[0.1] dark:hover:bg-white/[0.1] flex items-center justify-center shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
          style={{ color: 'var(--text-secondary)' }}
        >
          <X className="w-4 h-4 transition-transform duration-200 group-hover:rotate-90" aria-hidden="true" />
        </button>
      </div>

      {/* Modal Body: Two-Column Layout */}
      <div className="grid grid-cols-1 md:grid-cols-12">
        {/* Left Column: QR Code, URL Copy Bar & Settings */}
        <div className="md:col-span-6 p-6 flex flex-col items-center gap-5">
          {isLoading ? (
            <div className="py-12 flex flex-col items-center justify-center gap-3">
              <Loader2 className="w-7 h-7 animate-spin" style={{ color: 'var(--text-tertiary)' }} />
              <p className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                {t('shareLink.checkingActiveLink')}
              </p>
            </div>
          ) : (
            <>
              {link ? (
                <>
                  {hasHttps && (
                    <div
                      className="inline-flex items-center p-0.5 rounded-lg"
                      style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                      role="group"
                      aria-label={t('shareLink.protocolAria')}
                    >
                      <button
                        type="button"
                        onClick={() => setProtocol('http')}
                        aria-pressed={!useHttps}
                        className={`px-3 py-1 rounded-md text-[11px] font-semibold transition-colors ${
                          !useHttps
                            ? 'bg-[#111827] dark:bg-white text-white dark:text-black shadow-sm'
                            : 'text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-zinc-200'
                        }`}
                      >
                        HTTP
                      </button>
                      <button
                        type="button"
                        onClick={() => setProtocol('https')}
                        aria-pressed={useHttps}
                        className={`inline-flex items-center gap-1 px-3 py-1 rounded-md text-[11px] font-semibold transition-colors ${
                          useHttps
                            ? 'bg-[#111827] dark:bg-white text-white dark:text-black shadow-sm'
                            : 'text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-zinc-200'
                        }`}
                      >
                        <Lock className="w-3 h-3" />
                        <span>HTTPS</span>
                      </button>
                    </div>
                  )}

                  {/* Center QR Code Container */}
                  <div className="flex flex-col items-center gap-2.5">
                    <div className="p-3.5 bg-white rounded-2xl shadow-md border border-black/[0.06] flex items-center justify-center min-w-[172px] min-h-[172px]">
                      <QRCodeSVG
                        value={qrUrl}
                        size={144}
                        level="M"
                        marginSize={0}
                        title={qrLabel}
                        aria-label={qrLabel}
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => setQrZoomOpen(true)}
                      data-testid="share-qr-zoom-btn"
                      className="apple-press inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
                      style={{
                        background: 'var(--surface-alt)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      <Maximize2 className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>{t('shareLink.zoomQr')}</span>
                    </button>
                  </div>

                  {/* Recessed Link Box */}
                  <div
                    className="w-full flex items-center gap-2 p-1.5 rounded-xl"
                    style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                  >
                    <input
                      type="text"
                      readOnly
                      value={shareUrl}
                      aria-label={t('shareLink.scopedUrlAria')}
                      onFocus={(e) => e.currentTarget.select()}
                      className="w-full bg-transparent border-0 px-2.5 py-1 text-xs font-mono rounded-lg ab-focus-inset truncate"
                      style={{ color: 'var(--text-primary)' }}
                    />
                    <button
                      type="button"
                      onClick={() => void handleCopy()}
                      disabled={!shareUrl}
                      className="ab-btn ab-btn-primary h-8 px-3.5 rounded-lg text-xs shrink-0"
                    >
                      {copied ? (
                        <>
                          <Check className="w-3.5 h-3.5" />
                          <span>{t('common.copied')}</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          <span>{t('common.copy')}</span>
                        </>
                      )}
                    </button>
                  </div>
                </>
              ) : (
                <div
                  className="w-full rounded-xl p-4 flex items-start gap-3"
                  style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                >
                  <div
                    className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0"
                    style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                  >
                    <Link2 className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <p className="text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
                      {t('shareLink.setupTitle')}
                    </p>
                    <p className="text-xs mt-0.5 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                      {t('shareLink.setupDesc')}
                    </p>
                  </div>
                </div>
              )}

              <LiveStatusRegion
                politeness="assertive"
                active={Boolean(error)}
                lang={getFallbackLang(locale, errorIsFallback)}
                data-testid="share-link-error"
                className="w-full px-3 py-2.5 rounded-lg text-xs bg-rose-500/10 border border-rose-500/25 flex items-center justify-between gap-3"
                style={{ color: 'var(--status-danger-text)' }}
              >
                <span className="min-w-0">{error}</span>
                {failedAction ? (
                  <button
                    type="button"
                    onClick={handleRetry}
                    disabled={isBusy}
                    className="apple-press inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold shrink-0 border border-rose-500/30 hover:bg-rose-500/15 transition-colors disabled:opacity-50"
                    style={{ color: 'var(--status-danger-text)' }}
                  >
                    <RotateCw className="w-3 h-3" aria-hidden="true" />
                    <span>{t('common.retry')}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setError('')}
                    aria-label={t('common.dismiss')}
                    data-testid="share-link-error-dismiss"
                    className="apple-press inline-flex items-center justify-center w-6 h-6 rounded-md shrink-0 hover:bg-rose-500/15 transition-colors"
                    style={{ color: 'var(--status-danger-text)' }}
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                )}
              </LiveStatusRegion>

              {isEncryptedTarget && (
                <div
                  data-testid="share-link-encrypted-notice"
                  className="w-full px-3.5 py-2.5 rounded-xl flex items-start gap-2.5 text-xs"
                  style={{
                    background: 'rgba(16, 185, 129, 0.08)',
                    border: '1px solid rgba(16, 185, 129, 0.25)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <Lock className="w-3.5 h-3.5 shrink-0 mt-0.5" style={{ color: 'var(--success)' }} aria-hidden="true" />
                  <span>
                    {isEncryptedBundle
                      ? hasHttps
                        ? t('shareLink.encryptedBundleNoticeHttps')
                        : t('shareLink.encryptedBundleNoticeHttp')
                      : hasHttps
                        ? t('shareLink.encryptedNoticeHttps')
                        : t('shareLink.encryptedNoticeHttp')}
                  </span>
                </div>
              )}

              {/* Settings Stack */}
              <div className="w-full flex flex-col gap-3.5 pt-1">
                {/* Setting 1: Expires in */}
                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                    {t('shareLink.expiry')}
                  </span>
                  <div
                    className="grid grid-cols-5 items-center p-0.5 rounded-lg"
                    style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                    role="group"
                    aria-label={t('shareLink.expirationDurationAria')}
                  >
                    {EXPIRY_OPTIONS.map((opt) => {
                      const active = expiresIn === opt.key;
                      return (
                        <button
                          key={opt.key}
                          type="button"
                          disabled={isBusy}
                          aria-pressed={active}
                          onClick={() => void applySettings({ expiresIn: opt.key, requirePin, maxDownloads, autoAccept })}
                          className={`py-1.5 rounded-md text-[11px] transition-colors ${
                            active
                              ? 'font-semibold bg-[#111827] dark:bg-white text-white dark:text-black shadow-sm'
                              : 'font-medium text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-zinc-200'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Setting 2: Download / Upload Limit */}
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                      {resolvedConfig?.mode === 'receive'
                        ? t('shareLink.uploadLimit')
                        : t('shareLink.downloadLimit')}
                    </span>
                    {maxDownloads !== null && (
                      <span
                        className="text-[11px] font-mono tabular-nums"
                        style={{ color: 'var(--text-secondary)' }}
                        data-testid="share-link-limit-usage"
                      >
                        {t('shareLink.usedOfLimit', {
                          used:
                            resolvedConfig?.mode === 'receive'
                              ? (link?.uploadCount ?? 0)
                              : (link?.downloadCount ?? 0),
                          limit: maxDownloads,
                        })}
                      </span>
                    )}
                  </div>
                  <div
                    className="grid grid-cols-5 items-center p-0.5 rounded-lg"
                    style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                    role="group"
                    aria-label={
                      resolvedConfig?.mode === 'receive'
                        ? t('shareLink.uploadLimitAria')
                        : t('shareLink.downloadLimitAria')
                    }
                  >
                    <button
                      type="button"
                      disabled={isBusy}
                      aria-pressed={maxDownloads === null && !customLimitOpen}
                      onClick={() => {
                        setCustomLimitOpen(false);
                        void applySettings({ expiresIn, requirePin, maxDownloads: null, autoAccept });
                      }}
                      className={`py-1.5 rounded-md text-[11px] transition-colors ${
                        maxDownloads === null && !customLimitOpen
                          ? 'font-semibold bg-[#111827] dark:bg-white text-white dark:text-black shadow-sm'
                          : 'font-medium text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-zinc-200'
                      }`}
                    >
                      {t('shareLink.unlimited')}
                    </button>
                    {DOWNLOAD_LIMIT_PRESET_VALUES.map((presetVal) => {
                      const active = !customLimitOpen && maxDownloads === presetVal;
                      return (
                        <button
                          key={presetVal}
                          type="button"
                          disabled={isBusy}
                          aria-pressed={active}
                          onClick={() => {
                            setCustomLimitOpen(false);
                            void applySettings({ expiresIn, requirePin, maxDownloads: presetVal, autoAccept });
                          }}
                          className={`py-1.5 rounded-md text-[11px] tabular-nums transition-colors ${
                            active
                              ? 'font-semibold bg-[#111827] dark:bg-white text-white dark:text-black shadow-sm'
                              : 'font-medium text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-zinc-200'
                          }`}
                        >
                          {presetVal}
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      disabled={isBusy}
                      aria-pressed={customLimitOpen}
                      onClick={() => {
                        setCustomLimitOpen(true);
                        let nextDraft = customLimitInput;
                        if (
                          maxDownloads !== null &&
                          !DOWNLOAD_LIMIT_PRESET_VALUES.includes(maxDownloads as 1 | 3 | 5)
                        ) {
                          nextDraft = String(maxDownloads);
                        } else if (!parseCustomDownloadLimit(customLimitInput).valid) {
                          nextDraft = String(DEFAULT_CUSTOM_DOWNLOAD_LIMIT);
                        }
                        setCustomLimitInput(nextDraft);
                        if (!link) {
                          const parsed = parseCustomDownloadLimit(nextDraft);
                          setMaxDownloads(parsed.valid ? parsed.value : DEFAULT_CUSTOM_DOWNLOAD_LIMIT);
                        }
                      }}
                      className={`py-1.5 rounded-md text-[11px] transition-colors ${
                        customLimitOpen
                          ? 'font-semibold bg-[#111827] dark:bg-white text-white dark:text-black shadow-sm'
                          : 'font-medium text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-zinc-200'
                      }`}
                    >
                      {t('shareLink.custom')}
                    </button>
                  </div>

                  {customLimitOpen && (
                    <div className="flex flex-col gap-1.5 pt-0.5">
                      <div className="flex items-center gap-2">
                        <input
                          type="number"
                          min={1}
                          max={MAX_CUSTOM_DOWNLOAD_LIMIT}
                          step={1}
                          inputMode="numeric"
                          value={customLimitInput}
                          disabled={isBusy}
                          aria-label={t('shareLink.customLimitInputAria')}
                          aria-invalid={isCustomLimitInvalid ? 'true' : undefined}
                          aria-describedby={
                            isCustomLimitInvalid
                              ? customLimitErrorId
                              : !link
                                ? customLimitHintId
                                : undefined
                          }
                          data-testid="share-link-custom-limit-input"
                          onChange={(e) => {
                            const nextRaw = e.target.value;
                            setCustomLimitInput(nextRaw);
                            if (!link) {
                              const parsed = parseCustomDownloadLimit(nextRaw);
                              if (parsed.valid) {
                                setMaxDownloads(parsed.value);
                              }
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              if (link) {
                                handleSaveLiveCustomLimit();
                              }
                            }
                          }}
                          className={`ab-input h-8 text-xs font-mono tabular-nums flex-1 ${
                            isCustomLimitInvalid ? 'border-rose-500 focus:border-rose-500' : ''
                          }`}
                          placeholder={`1 - ${MAX_CUSTOM_DOWNLOAD_LIMIT}`}
                        />
                        {link && (
                          <button
                            type="button"
                            disabled={isBusy || !canSaveCustomLimit}
                            onClick={handleSaveLiveCustomLimit}
                            data-testid="share-link-custom-limit-save"
                            className="ab-btn ab-btn-ghost h-8 px-3 text-xs shrink-0 disabled:opacity-50"
                          >
                            {t('common.save')}
                          </button>
                        )}
                      </div>
                      {!isCustomLimitInvalid && !link && (
                        <p
                          id={customLimitHintId}
                          data-testid="share-link-custom-limit-hint"
                          className="text-[11px] leading-snug"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {t('shareLink.customLimitAutoApplyHint', {
                            max: MAX_CUSTOM_DOWNLOAD_LIMIT,
                          })}
                        </p>
                      )}
                    </div>
                  )}
                  <LiveStatusRegion
                    id={customLimitErrorId}
                    politeness="assertive"
                    active={Boolean(customLimitOpen && isCustomLimitInvalid)}
                    data-testid="share-link-custom-limit-error"
                    className="text-[11px] leading-snug"
                    style={{ color: 'var(--status-danger-text)' }}
                  >
                    {t('shareLink.customLimitError', { max: MAX_CUSTOM_DOWNLOAD_LIMIT })}
                  </LiveStatusRegion>

                  {resolvedConfig?.mode === 'send' &&
                    shouldWarnEncryptedBundleDownloadLimit({
                      itemCount: resolvedConfig.items.length,
                      encryptedCount: encryptedItemsCount,
                      maxDownloads,
                    }) && (
                      <div
                        data-testid="share-link-encrypted-bundle-limit-warning"
                        role="status"
                        className="w-full px-3 py-2 rounded-lg flex items-start gap-2 text-[11px] leading-snug ab-badge-warning"
                      >
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                        <span>{t('shareLink.encryptedBundleLimitWarning')}</span>
                      </div>
                    )}
                </div>

                {/* Setting 3: Require 4-digit PIN */}
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                      {t('shareLink.requirePin')}
                    </span>
                    <AccessibleSwitch
                      checked={requirePin}
                      aria-label={t('shareLink.requirePin')}
                      disabled={isBusy}
                      onChange={(nextRequirePin) =>
                        void applySettings({ expiresIn, requirePin: nextRequirePin, maxDownloads, autoAccept })
                      }
                    />
                  </div>

                  <span
                    role="status"
                    aria-live="polite"
                    aria-atomic="true"
                    className="sr-only"
                    data-testid="share-link-pin-status"
                  >
                    {pinStatusMessage}
                  </span>

                  {requirePin && link?.pin && (
                    <div className="flex flex-col gap-2">
                      <div className="flex items-center justify-end">
                        <div
                          className="inline-flex items-center gap-2 px-2.5 py-1 rounded-md"
                          style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                        >
                          <span
                            className="text-[11px] font-mono tracking-wider font-semibold"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            PIN: {link.pin}
                          </span>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() =>
                              void applySettings({
                                expiresIn,
                                requirePin: true,
                                maxDownloads,
                                autoAccept,
                                regeneratePin: true,
                              })
                            }
                            className="ab-target-min -my-1 -me-1 rounded text-ab-textSecondary hover:text-ab-textPrimary transition-colors disabled:opacity-50"
                            title={t('shareLink.regeneratePinAria')}
                            aria-label={t('shareLink.regeneratePinAria')}
                          >
                            <RefreshCw className={`w-3 h-3 ${isUpdating ? 'animate-spin' : ''}`} />
                          </button>
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-3">
                        <span className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                          {t('shareLink.embedPinInQr')}
                        </span>
                        <AccessibleSwitch
                          checked={embedPinInQr}
                          aria-label={t('shareLink.embedPinInQr')}
                          disabled={isBusy}
                          onChange={setEmbedPinInQr}
                        />
                      </div>
                    </div>
                  )}
                </div>

                {/* Setting 4: Auto Accept */}
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                    {t('shareLink.autoAccept')}
                  </span>
                  <AccessibleSwitch
                    checked={autoAccept}
                    aria-label={t('shareLink.autoAccept')}
                    disabled={isBusy}
                    onChange={(nextAutoAccept) =>
                      void applySettings({ expiresIn, requirePin, maxDownloads, autoAccept: nextAutoAccept })
                    }
                  />
                </div>

                {!link && (
                  <button
                    type="button"
                    disabled={isBusy || isCustomLimitInvalid}
                    onClick={() => void handleCreateLink()}
                    className="ab-btn ab-btn-primary w-full h-10 text-xs mt-1 disabled:opacity-50"
                  >
                    {isCreating ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        <span>{t('shareLink.generating')}</span>
                      </>
                    ) : (
                      <>
                        <Link2 className="w-3.5 h-3.5" />
                        <span>{t('shareLink.generate')}</span>
                      </>
                    )}
                  </button>
                )}
              </div>
            </>
          )}
        </div>

        {/* Right Column: Live Incoming Requests Queue */}
        <div
          className="md:col-span-6 p-6 flex flex-col justify-between gap-4 border-t md:border-t-0 md:border-s"
          style={{ borderColor: 'var(--border)' }}
        >
          <div className="space-y-3.5">
            <div className="flex items-center gap-2">
              <h4
                className="text-xs font-semibold uppercase tracking-wider"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('shareLink.incomingRequestsTitle')}
              </h4>
              <span
                className="inline-flex h-5 min-w-[20px] items-center justify-center rounded-full px-1.5 text-[11px] font-semibold"
                style={{
                  background: 'var(--surface-alt)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-primary)',
                }}
              >
                {pendingRequests.length}
              </span>
            </div>

            <span
              role="status"
              aria-live="polite"
              aria-atomic="true"
              className="sr-only"
              data-testid="share-link-requests-status"
            >
              {requestStatusMessage}
            </span>

            {pendingRequests.length > 0 ? (
              <div className="space-y-3 max-h-[280px] overflow-y-auto pe-0.5">
                {pendingRequests.map((reqItem) => (
                  <ShareRequestCard
                    key={reqItem.id}
                    request={reqItem}
                    variant="modal"
                    isDeciding={decidingShareRequestId === reqItem.id}
                    onDecide={(decision) => void handleRequestDecision(reqItem.id, decision)}
                  />
                ))}
              </div>
            ) : (
              <div
                className="rounded-xl p-5 text-center flex flex-col items-center justify-center gap-2 min-h-[160px]"
                style={{
                  background: 'var(--surface-alt)',
                  border: '1px dashed var(--border)',
                }}
              >
                {autoAccept ? (
                  <>
                    <ShieldCheck className="w-5 h-5 text-emerald-500" />
                    <p className="text-xs font-medium" style={{ color: 'var(--text-primary)' }}>
                      {t('shareLink.autoAcceptOnTitle')}
                    </p>
                    <p className="text-[11px] leading-relaxed max-w-[230px]" style={{ color: 'var(--text-secondary)' }}>
                      {isReceiveMode ? t('shareLink.autoAcceptOnUploads') : t('shareLink.autoAcceptOnDownloads')}
                    </p>
                  </>
                ) : (
                  <>
                    <Clock className="w-5 h-5" style={{ color: 'var(--text-tertiary)' }} />
                    <p className="text-xs font-medium" style={{ color: 'var(--text-primary)' }}>
                      {link ? t('shareLink.waitingForRequests') : t('shareLink.approvalQueueReady')}
                    </p>
                    <p className="text-[11px] leading-relaxed max-w-[230px]" style={{ color: 'var(--text-secondary)' }}>
                      {t('shareLink.approvalQueueHint')}
                    </p>
                  </>
                )}
              </div>
            )}
          </div>

          <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
            {t('shareLink.autoAcceptFooterHint')}
          </p>
        </div>
      </div>

      {/* Modal Footer */}
      <div
        className="px-6 py-4 flex items-center justify-between gap-3"
        style={{ background: 'var(--surface-alt)', borderTop: '1px solid var(--border)' }}
      >
        {link ? (
          <button
            type="button"
            disabled={isBusy}
            onClick={() => void handleRevoke()}
            className="apple-press px-3.5 py-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 text-ab-statusDanger hover:bg-rose-500/20 text-xs font-medium transition-colors disabled:opacity-40"
          >
            {isRevoking ? t('common.loading') : t('shareLink.revokeLink')}
          </button>
        ) : (
          <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
            {t('shareLink.noActiveLinks')}
          </span>
        )}
        <button
          type="button"
          onClick={onClose}
          className="apple-press px-4 py-1.5 rounded-lg bg-black/[0.06] dark:bg-[#232328] hover:bg-black/[0.1] dark:hover:bg-[#2c2c32] text-xs font-medium transition-colors"
          style={{ color: 'var(--text-primary)' }}
        >
          {link ? t('common.done') : t('common.cancel')}
        </button>
      </div>
    </AccessibleModal>

    <AccessibleModal
      isOpen={Boolean(resolvedConfig) && Boolean(link) && qrZoomOpen}
      onClose={() => setQrZoomOpen(false)}
      role="dialog"
      ariaLabelledBy={qrZoomTitleId}
      wrapperClassName="fixed inset-0 z-[60] flex items-center justify-center p-4 overflow-x-hidden overflow-y-auto"
      className="max-w-[440px] w-full overflow-hidden p-0"
      panelInitial={{ opacity: 0, scale: 0.96, y: 8 }}
      panelAnimate={{ opacity: 1, scale: 1, y: 0 }}
      panelExit={{ opacity: 0, scale: 0.97, y: 6 }}
    >
      <div
        className="px-6 pt-5 pb-4 flex items-start justify-between gap-4"
        style={{ borderBottom: '1px solid var(--border)' }}
      >
        <div className="min-w-0">
          <h3
            id={qrZoomTitleId}
            className="font-display text-base font-semibold tracking-tight"
            style={{ color: 'var(--text-primary)' }}
          >
            {t('shareLink.zoomQrTitle')}
          </h3>
          {modalSubtitle && (
            <p className="text-xs mt-0.5 truncate" style={{ color: 'var(--text-secondary)' }}>
              {modalSubtitle}
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={() => setQrZoomOpen(false)}
          aria-label={t('common.close')}
          className="apple-press w-7 h-7 rounded-lg bg-black/[0.05] dark:bg-white/[0.05] hover:bg-black/[0.1] dark:hover:bg-white/[0.1] flex items-center justify-center shrink-0 transition-colors"
          style={{ color: 'var(--text-secondary)' }}
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="p-6 flex flex-col items-center gap-4">
        <div className="p-5 bg-white rounded-2xl shadow-md border border-black/[0.06] flex items-center justify-center">
          <QRCodeSVG
            value={qrUrl}
            size={264}
            level="M"
            marginSize={0}
            title={qrLabel}
            aria-label={qrLabel}
          />
        </div>

        {requirePin && link?.pin && (
          <div
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl"
            style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
            data-testid="share-qr-zoom-pin"
          >
            <Lock className="w-4 h-4" style={{ color: 'var(--text-secondary)' }} aria-hidden="true" />
            <span
              className="font-mono text-base tracking-[0.25em] font-bold"
              style={{ color: 'var(--text-primary)' }}
            >
              PIN: {link.pin}
            </span>
          </div>
        )}

        <div
          className="w-full flex items-center gap-2 p-1.5 rounded-xl"
          style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
        >
          <input
            type="text"
            readOnly
            value={shareUrl}
            aria-label={t('shareLink.scopedUrlAria')}
            onFocus={(e) => e.currentTarget.select()}
            className="w-full bg-transparent border-0 px-2.5 py-1 text-xs font-mono rounded-lg ab-focus-inset truncate"
            style={{ color: 'var(--text-primary)' }}
          />
          <button
            type="button"
            onClick={() => void handleCopy()}
            disabled={!shareUrl}
            className="ab-btn ab-btn-primary h-8 px-3.5 rounded-lg text-xs shrink-0"
          >
            {copied ? (
              <>
                <Check className="w-3.5 h-3.5" />
                <span>{t('common.copied')}</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" />
                <span>{t('common.copy')}</span>
              </>
            )}
          </button>
        </div>
      </div>
    </AccessibleModal>
    </>
  );
};
