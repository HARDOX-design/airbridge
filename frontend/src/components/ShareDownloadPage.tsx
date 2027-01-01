import React, { useState, useEffect, useRef, useCallback, useId } from 'react';
import { LazyMotion, m } from 'framer-motion';
import {
  Download,
  Upload,
  Lock,
  LockOpen,
  Clock,
  Shield,
  ShieldAlert,
  Loader2,
  CheckCircle2,
  FolderArchive,
  FolderOpen,
  FileText,
  FileCode2,
  Image as ImageIcon,
  Film,
  Music,
  Sparkles,
  RotateCw,
  X,
  Files,
  ShieldCheck,
  Eye,
  ZoomIn,
  ZoomOut,
  Info,
  RefreshCw,
  XCircle,
  Copy,
  Check,
} from 'lucide-react';
import { useTheme } from '../hooks/useTheme';
import { useFocusTransition } from '../hooks/useFocusTransition';
import { useStatusAnnouncement } from '../hooks/useStatusAnnouncement';
import { useVisibilityAwarePoll } from '../hooks/useVisibilityAwarePoll';
import {
  getFallbackLang,
  translateShareError,
  useTranslation,
  type TranslationKey,
  type TranslationParams,
} from '../i18n';
import { AirBridgeEmblem } from './AirBridgeLogo';
import { AccessibleModal } from './AccessibleModal';
import { DeferredEnglishText } from './DeferredEnglishText';
import { ExpiryCountdown } from './ExpiryCountdown';
import { CompactButton } from './CompactButton';
import { MediaPreviewSurface } from './MediaPreviewSurface';
import { EncryptedDecryptPanel } from './EncryptedDecryptPanel';
import { LiveStatusRegion } from './LiveStatusRegion';
import { PinCodeInput } from './PinCodeInput';
import { ProgressBar } from './ProgressBar';
import { ShareFolderBrowser, type ShareFolderEntry } from './ShareFolderBrowser';
import { isAbortError } from '../utils/abortError';
import { serverUrl } from '../utils/serverUrl';
import {
  AB_MODAL_BACKDROP_TRANSITION,
  AB_MODAL_PANEL_TRANSITION,
} from '../utils/motion';
import { buildShareEndpointUrl } from '../utils/shareUrlHelpers';
import { copyToClipboard } from '../utils/clipboard';
import { scheduleExpiryTimer } from '../utils/expiryCountdown';
import { formatByteCount } from '../utils/formatDuration';
import { classifyVaultFile } from '../utils/fileClassification';
import { fetchBoundedTextPreview, getPreviewKind } from '../utils/filePreview';
import {
  buildShareDecryptCacheKey,
  canPreviewSharedItem,
  countEncryptedShareTargets,
  extractAndStripSharePinFromUrl,
  resolveInactiveShareMeta,
  resolveShareErrorMode,
  type ShareLinkMode,
} from '../utils/shareLinkSync';
import {
  extractFilesFromList,
  scanDataTransferItems,
  type TraversedFile,
} from '../utils/folderUpload';
import {
  MAX_GUEST_UPLOAD_FILES,
  formatGuestUploadEta,
  stageGuestUploadFiles,
  summarizeGuestUploadSelection,
  uploadGuestFilesBatchedXhr,
  type GuestUploadItemStatus,
  type GuestUploadProgress,
} from '../utils/guestShareUpload';
import {
  isEncryptedPayloadFilename,
  stripEncryptedExtension,
} from '../utils/e2ee';
import { acquireSaveFileHandle } from '../hooks/useEncryptedFileDecrypt';
import {
  useShareEncryptedDownload,
  type ShareEncryptedErrorPayload,
  type ShareEncryptedErrorStatus,
} from '../hooks/useShareEncryptedDownload';

interface ShareMetaItem {
  index: number;
  name: string;
  isDirectory: boolean;
  size: number;
  fileCount: number | null;
}

interface ShareMeta {
  mode: 'send' | 'receive';
  name: string;
  isDirectory: boolean;
  isBundle: boolean;
  size: number;
  fileCount: number | null;
  items: ShareMetaItem[];
  expiresAt: number;
  requirePin: boolean;
  maxDownloads?: number | null;
  singleUse: boolean;
  autoAccept: boolean;
  downloadCount: number;
  uploadCount: number;
  verified: boolean;
  httpsPort?: number | null;
  revoked?: boolean;
  expired?: boolean;
  exhausted?: boolean;
}

type ShareErrorStatus = ShareEncryptedErrorStatus;

interface ShareSubFileTarget {
  path: string;
  name: string;
  size: number;
}

interface PendingApprovalState {
  requestId: string;
  action: 'download' | 'upload';
  itemIndex: number | null;
  subPath?: string | null;
  fileName?: string;
  fileSize?: number;
  label: string;
}

interface ApprovedDecryptState {
  approvalToken: string;
  label: string;
  itemIndex: number | null;
  subPath?: string | null;
  fileName?: string;
  fileSize?: number;
}

interface ShareDownloadPageProps {
  token: string;
}

interface SharePreviewTarget {
  name: string;
  size: number;
  itemIndex: number | null;
  subPath?: string | null;
}

const loadMotionFeatures = () => import('../motionFeatures').then((mod) => mod.default);

function getFileExtensionLabel(
  name: string,
  isDirectory: boolean,
  t: (key: TranslationKey, params?: TranslationParams) => string
): string {
  if (isDirectory) return t('shareDownload.folderZip');
  const dot = name.lastIndexOf('.');
  if (dot > 0 && dot < name.length - 1) {
    return name.slice(dot + 1).toUpperCase().slice(0, 8);
  }
  return t('shareDownload.fileBadge');
}

function renderGuestFileIcon(name: string): React.ReactNode {
  const { kind } = classifyVaultFile(name);
  switch (kind) {
    case 'image':
      return <ImageIcon className="w-4 h-4 shrink-0" style={{ color: 'var(--text-secondary)' }} aria-hidden="true" />;
    case 'video':
      return <Film className="w-4 h-4 shrink-0" style={{ color: 'var(--text-secondary)' }} aria-hidden="true" />;
    case 'audio':
      return <Music className="w-4 h-4 shrink-0" style={{ color: 'var(--text-secondary)' }} aria-hidden="true" />;
    default:
      return <FileText className="w-4 h-4 shrink-0" style={{ color: 'var(--text-secondary)' }} aria-hidden="true" />;
  }
}

export const ShareDownloadPage: React.FC<ShareDownloadPageProps> = ({ token }) => {
  // Initialize theme class on documentElement without mounting any room hooks or WebSockets
  useTheme();
  const { t, locale } = useTranslation();
  const previewTitleId = useId();
  const sharePinErrorId = useId();
  const approvalOverlayTitleId = useId();
  const approvalOverlayDescId = useId();
  const shareContentContainerRef = useRef<HTMLDivElement | null>(null);
  const approvalReturnFocusRef = useRef<HTMLElement | null>(null);

  const [meta, setMeta] = useState<ShareMeta | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorState, setErrorState] = useState<{
    status: ShareErrorStatus;
    message: string;
    mode?: ShareLinkMode;
    isFallback?: boolean;
  } | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  const [pinInput, setPinInput] = useState('');
  const [verifyingPin, setVerifyingPin] = useState(false);
  const [pinError, setPinError] = useState('');
  const [pinErrorIsFallback, setPinErrorIsFallback] = useState(false);
  const [accessToken, setAccessToken] = useState('');
  const [verified, setVerified] = useState(false);
  const [downloadStarted, setDownloadStarted] = useState<string | null>(null);
  const [unlockedFilename, setUnlockedFilename] = useState('');
  const [expandedEncryptItemIndex, setExpandedEncryptItemIndex] = useState<number | null>(null);
  const [expandedBundleFolderIndex, setExpandedBundleFolderIndex] = useState<number | null>(null);
  const [folderPathsByScope, setFolderPathsByScope] = useState<Record<string, string>>({});
  const [expandedFolderEncryptTarget, setExpandedFolderEncryptTarget] = useState<{
    itemIndex: number | null;
    path: string;
  } | null>(null);
  const [unlockedBundleItems, setUnlockedBundleItems] = useState<Record<number, string>>({});
  const [unlockedFolderEntries, setUnlockedFolderEntries] = useState<Record<string, string>>({});
  const [isPreflighting, setIsPreflighting] = useState(false);
  const [downloadError, setDownloadError] = useState('');

  const [pendingApproval, setPendingApproval] = useState<PendingApprovalState | null>(null);
  const [approvedDecrypt, setApprovedDecrypt] = useState<ApprovedDecryptState | null>(null);
  const [approvalFeedback, setApprovalFeedback] = useState('');
  const [approvalFeedbackIsFallback, setApprovalFeedbackIsFallback] = useState(false);
  const [isRequestingAccess, setIsRequestingAccess] = useState(false);
  const pendingDecryptPassphraseRef = useRef('');

  const buildDownloadUrl = useCallback(
    (itemIndex: number | null, approvalToken?: string, subPath?: string | null) =>
      buildShareEndpointUrl(token, 'download', { accessToken, approvalToken, itemIndex, subPath }),
    [accessToken, token]
  );

  const buildEncryptedHeaderUrl = useCallback(
    (itemIndex: number | null, approvalToken?: string, subPath?: string | null) =>
      buildShareEndpointUrl(token, 'encrypted-header', {
        accessToken,
        approvalToken,
        itemIndex,
        subPath,
      }),
    [accessToken, token]
  );

  const handleEncryptedUnauthorized = useCallback((message: string) => {
    pendingDecryptPassphraseRef.current = '';
    setPendingApproval(null);
    setApprovedDecrypt(null);
    setExpandedFolderEncryptTarget(null);
    setVerified(false);
    setPinError(message);
    setPinErrorIsFallback(false);
  }, []);

  const handleEncryptedForbidden = useCallback((message: string) => {
    setApprovalFeedback(message);
    setApprovalFeedbackIsFallback(false);
  }, []);

  const handleEncryptedUnavailable = useCallback((nextError: ShareEncryptedErrorPayload) => {
    setMeta(null);
    setErrorState(nextError);
  }, []);

  const handleEncryptedDecryptSuccess = useCallback(
    (decryptedName: string, itemIndex: number | null, subPath?: string | null) => {
      setUnlockedFilename(decryptedName);
      setDownloadStarted(decryptedName);
      if (subPath) {
        const unlockKey = `${itemIndex ?? 'root'}:${subPath}`;
        setUnlockedFolderEntries((prev) => ({ ...prev, [unlockKey]: decryptedName }));
        setExpandedFolderEncryptTarget((prev) =>
          prev && prev.itemIndex === itemIndex && prev.path === subPath ? null : prev
        );
      } else if (itemIndex !== null) {
        setUnlockedBundleItems((prev) => ({ ...prev, [itemIndex]: decryptedName }));
        setExpandedEncryptItemIndex((prev) => (prev === itemIndex ? null : prev));
      }
    },
    []
  );

  const {
    passphrase,
    setPassphrase,
    decryptStage,
    decryptProgress,
    decryptError,
    setDecryptError,
    webCryptoReady,
    httpsSwitchUrl,
    httpsRecoveryMode,
    hasCachedCiphertext,
    cancelDecrypt,
    decryptingItemIndex,
    decryptingSubPath,
    isDecryptDownloadActive,
    decryptAndSaveWithUrl,
  } = useShareEncryptedDownload({
    token,
    meta,
    locale,
    t,
    buildDownloadUrl,
    buildEncryptedHeaderUrl,
    onUnauthorized: handleEncryptedUnauthorized,
    onForbidden: handleEncryptedForbidden,
    onUnavailable: handleEncryptedUnavailable,
    onDecryptSuccess: handleEncryptedDecryptSuccess,
  });

  // Inline preview & lightbox state
  const [previewTarget, setPreviewTarget] = useState<SharePreviewTarget | null>(null);
  const [previewZoomed, setPreviewZoomed] = useState(false);
  const [previewCodeContent, setPreviewCodeContent] = useState<string | null>(null);
  const [previewCodeError, setPreviewCodeError] = useState<string | null>(null);
  const [previewCodeRetryNonce, setPreviewCodeRetryNonce] = useState(0);
  const [previewCodeLoading, setPreviewCodeLoading] = useState(false);
  const [inlineTextContent, setInlineTextContent] = useState<string | null>(null);
  const [inlineTextLoading, setInlineTextLoading] = useState(false);
  const [inlineTextError, setInlineTextError] = useState<string | null>(null);
  const [inlineTextCopied, setInlineTextCopied] = useState(false);
  const inlineCopyTimerRef = useRef<number | null>(null);
  const [inlineImageError, setInlineImageError] = useState(false);
  const inlineVideoRef = useRef<HTMLVideoElement | null>(null);
  const inlineAudioRef = useRef<HTMLAudioElement | null>(null);

  const pauseInlineMedia = useCallback(() => {
    const videoEl = inlineVideoRef.current;
    if (videoEl && !videoEl.paused) {
      try {
        videoEl.pause();
      } catch {}
    }
    const audioEl = inlineAudioRef.current;
    if (audioEl && !audioEl.paused) {
      try {
        audioEl.pause();
      } catch {}
    }
  }, []);

  const openPreviewTarget = useCallback(
    (target: SharePreviewTarget) => {
      pauseInlineMedia();
      setPreviewTarget(target);
    },
    [pauseInlineMedia]
  );

  // Receive-via-Link upload state
  const [selectedFiles, setSelectedFiles] = useState<TraversedFile[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<GuestUploadProgress | null>(null);
  const [uploadItemStatuses, setUploadItemStatuses] = useState<GuestUploadItemStatus[]>([]);
  const [uploadCanceled, setUploadCanceled] = useState(false);
  const [skippedHiddenCount, setSkippedHiddenCount] = useState(0);
  const [uploadError, setUploadError] = useState('');
  const [uploadDoneCount, setUploadDoneCount] = useState<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const selectedFilesRef = useRef<TraversedFile[]>([]);
  const activeUploadAbortRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    selectedFilesRef.current = selectedFiles;
  }, [selectedFiles]);

  const isEncrypted = Boolean(
    meta && meta.mode !== 'receive' && !meta.isBundle && !meta.isDirectory && isEncryptedPayloadFilename(meta.name)
  );
  const bundleEncryptedCount =
    meta && meta.mode !== 'receive' && meta.isBundle ? countEncryptedShareTargets(meta.items) : 0;
  const hasEncryptedBundleItems = bundleEncryptedCount > 0;

  const downloadStartedRef = useRef(false);
  useEffect(() => {
    downloadStartedRef.current = Boolean(downloadStarted);
  }, [downloadStarted]);

  const [prevToken, setPrevToken] = useState(token);
  if (token !== prevToken) {
    setPrevToken(token);
    setLoading(true);
    setErrorState(null);
    setDownloadStarted(null);
    setUnlockedFilename('');
    setExpandedEncryptItemIndex(null);
    setExpandedBundleFolderIndex(null);
    setFolderPathsByScope({});
    setExpandedFolderEncryptTarget(null);
    setUnlockedBundleItems({});
    setUnlockedFolderEntries({});
    setDownloadError('');
    setPinError('');
    setPinErrorIsFallback(false);
    setAccessToken('');
    setVerified(false);
    setPendingApproval(null);
    setApprovedDecrypt(null);
    setApprovalFeedback('');
    setApprovalFeedbackIsFallback(false);
    setPreviewTarget(null);
    setPreviewZoomed(false);
    setPreviewCodeContent(null);
    setPreviewCodeError(null);
    setPreviewCodeRetryNonce(0);
    setPreviewCodeLoading(false);
    setInlineImageError(false);
    setUploadDoneCount(null);
    setSelectedFiles([]);
    setIsUploading(false);
    setUploadProgress(null);
    setUploadItemStatuses([]);
    setUploadCanceled(false);
    setSkippedHiddenCount(0);
    setUploadError('');
  }

  useEffect(() => {
    pendingDecryptPassphraseRef.current = '';
    return () => {
      pendingDecryptPassphraseRef.current = '';
      activeUploadAbortRef.current?.();
      activeUploadAbortRef.current = null;
    };
  }, [token]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const extractedPin =
      typeof window !== 'undefined'
        ? extractAndStripSharePinFromUrl(window.location.href)
        : { pin: null, cleanPath: '' };

    if (
      typeof window !== 'undefined' &&
      window.location.search &&
      new URLSearchParams(window.location.search).has('pin')
    ) {
      window.history.replaceState(null, '', extractedPin.cleanPath);
    }

    fetch(serverUrl(`/api/share/${encodeURIComponent(token)}/meta`), {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) {
          const errBody = await res.json().catch(() => ({}));
          const status = (errBody.status as ShareErrorStatus) || (res.status === 404 ? 'not_found' : 'expired');
          if (!cancelled) {
            const resolved = translateShareError(
              locale,
              errBody.errorCode,
              { waitSeconds: errBody.waitSeconds ?? '' },
              errBody.error,
              res.status === 404 ? 'shareDownload.linkNotFound' : 'shareDownload.linkInactive'
            );
            setMeta(null);
            setErrorState({
              status,
              message: resolved.text,
              mode: resolveShareErrorMode(errBody.mode, null, errBody.error || resolved.text),
              isFallback: resolved.isFallback,
            });
          }
          return;
        }
        const data = (await res.json()) as ShareMeta;
        if (cancelled) return;

        const inactiveMeta = resolveInactiveShareMeta(data);
        if (inactiveMeta) {
          const resolved = translateShareError(
            locale,
            inactiveMeta.errorCode,
            undefined,
            undefined,
            'shareDownload.linkInactive'
          );
          setMeta(null);
          setErrorState({
            status: inactiveMeta.status,
            message: resolved.text,
            mode: inactiveMeta.mode,
            isFallback: resolved.isFallback,
          });
          return;
        }

        setMeta(data);
        setErrorState(null);

        if (data.requirePin && !data.verified && extractedPin.pin) {
          setVerified(false);
          setVerifyingPin(true);
          try {
            const verifyRes = await fetch(serverUrl(`/api/share/${encodeURIComponent(token)}/verify`), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ pin: extractedPin.pin }),
              signal: controller.signal,
            });
            const verifyData = await verifyRes.json().catch(() => ({}));
            if (cancelled) return;

            if (verifyRes.status === 410 || verifyRes.status === 404) {
              const resolved = translateShareError(
                locale,
                verifyData.errorCode,
                { waitSeconds: verifyData.waitSeconds ?? '' },
                verifyData.error,
                'shareDownload.linkInactive'
              );
              setMeta(null);
              setErrorState({
                status: (verifyData.status as ShareErrorStatus) || 'expired',
                message: resolved.text,
                mode: resolveShareErrorMode(verifyData.mode, data.mode, verifyData.error || resolved.text),
                isFallback: resolved.isFallback,
              });
              return;
            }

            if (verifyRes.ok && verifyData.verified) {
              if (typeof verifyData.accessToken === 'string') {
                setAccessToken(verifyData.accessToken);
              }
              setVerified(true);
              setPinError('');
              setPinErrorIsFallback(false);
            } else if (verifyRes.status === 429) {
              const resolved = translateShareError(
                locale,
                verifyData.errorCode,
                { waitSeconds: verifyData.waitSeconds ?? '' },
                verifyData.error,
                'shareDownload.pinLockedFallback'
              );
              setPinError(resolved.text);
              setPinErrorIsFallback(resolved.isFallback);
            } else if (typeof verifyData.remainingAttempts === 'number') {
              const base = translateShareError(
                locale,
                verifyData.errorCode,
                undefined,
                verifyData.error,
                'shareDownload.pinIncorrect'
              );
              const formatted =
                verifyData.remainingAttempts === 1
                  ? t('shareDownload.pinIncorrectRemainingOne', { message: base.text })
                  : t('shareDownload.pinIncorrectRemainingMany', {
                      message: base.text,
                      count: verifyData.remainingAttempts,
                    });
              setPinError(formatted);
              setPinErrorIsFallback(base.isFallback);
            } else {
              const resolved = translateShareError(
                locale,
                verifyData.errorCode,
                undefined,
                verifyData.error,
                'shareDownload.pinIncorrect'
              );
              setPinError(resolved.text);
              setPinErrorIsFallback(resolved.isFallback);
            }
          } catch (verifyErr) {
            if (cancelled || isAbortError(verifyErr)) return;
            setPinError(t('shareDownload.pinVerifyNetworkError'));
            setPinErrorIsFallback(false);
          } finally {
            if (!cancelled) setVerifyingPin(false);
          }
        } else {
          setVerified(Boolean(data.verified || !data.requirePin));
        }
      })
      .catch((err) => {
        if (cancelled || isAbortError(err)) return;
        setErrorState({
          status: 'error',
          message: t('shareDownload.hostUnreachable'),
        });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [locale, retryNonce, t, token]);

  const resetToTerminalShareState = useCallback(
    (nextError: {
      status: ShareErrorStatus;
      message: string;
      mode?: ShareLinkMode;
      isFallback?: boolean;
    }) => {
      pendingDecryptPassphraseRef.current = '';
      setPendingApproval(null);
      setApprovedDecrypt(null);
      setPassphrase('');
      setPreviewTarget(null);
      setExpandedBundleFolderIndex(null);
      setFolderPathsByScope({});
      setExpandedFolderEncryptTarget(null);
      setMeta(null);
      setErrorState(nextError);
    },
    [setPassphrase]
  );

  // One-shot automatic expiry transition (resyncs on visibilitychange)
  const expiresAt = meta?.expiresAt ?? null;
  useEffect(() => {
    if (expiresAt === null || errorState) return;
    return scheduleExpiryTimer(expiresAt, () => {
      resetToTerminalShareState({
        status: 'expired',
        message: t('shareDownload.linkExpired'),
      });
    });
  }, [expiresAt, errorState, resetToTerminalShareState, t]);

  // Subscribe to public SSE status events for immediate revocation, expiry, exhaustion, or PIN changes
  const isActiveMeta = Boolean(meta) && !errorState;
  const activeMetaMode: ShareLinkMode | null = meta?.mode ?? null;
  useEffect(() => {
    if (!isActiveMeta || typeof EventSource === 'undefined') return;
    const es = new EventSource(serverUrl(`/api/share/${encodeURIComponent(token)}/events`));

    const handleStatus = (ev: MessageEvent) => {
      try {
        const payload = JSON.parse(String(ev.data || '{}')) as {
          status?: string;
          mode?: ShareLinkMode;
          requirePin?: boolean;
          expiresAt?: number;
          maxDownloads?: number | null;
          singleUse?: boolean;
          autoAccept?: boolean;
          downloadCount?: number;
          uploadCount?: number;
        };
        const status = payload.status;
        if (status === 'revoked') {
          es.close();
          resetToTerminalShareState({
            status: 'revoked',
            message: t('shareDownload.statusRevoked'),
            mode: resolveShareErrorMode(payload.mode, activeMetaMode),
          });
        } else if (status === 'expired') {
          es.close();
          resetToTerminalShareState({
            status: 'expired',
            message: t('shareDownload.statusExpired'),
            mode: resolveShareErrorMode(payload.mode, activeMetaMode),
          });
        } else if (status === 'unavailable') {
          es.close();
          resetToTerminalShareState({
            status: 'unavailable',
            message: t('shareDownload.statusUnavailable'),
            mode: resolveShareErrorMode(payload.mode, activeMetaMode),
          });
        } else if (status === 'exhausted') {
          es.close();
          if (downloadStartedRef.current || isDecryptDownloadActive()) {
            setPreviewTarget(null);
            if (downloadStartedRef.current) {
              setDownloadStarted((prev) => prev || 'completed');
            }
            setMeta((prev) =>
              prev
                ? {
                    ...prev,
                    maxDownloads:
                      payload.maxDownloads !== undefined ? payload.maxDownloads : prev.maxDownloads,
                    downloadCount:
                      typeof payload.downloadCount === 'number'
                        ? payload.downloadCount
                        : Math.max(prev.maxDownloads ?? 1, prev.downloadCount),
                    uploadCount:
                      typeof payload.uploadCount === 'number' ? payload.uploadCount : prev.uploadCount,
                  }
                : prev
            );
          } else {
            const resolvedMode = resolveShareErrorMode(payload.mode, activeMetaMode) ?? 'send';
            const isSingleUseExhausted =
              payload.maxDownloads === 1 ||
              (payload.maxDownloads === undefined && payload.singleUse === true);
            const message =
              resolvedMode === 'receive'
                ? isSingleUseExhausted
                  ? t('shareDownload.uploadExhaustedSingleUse')
                  : t('shareDownload.uploadExhaustedLimit')
                : isSingleUseExhausted
                  ? t('shareDownload.statusSingleUseExhausted')
                  : t('shareDownload.statusDownloadLimitReached');
            resetToTerminalShareState({
              status: 'exhausted',
              message,
              mode: resolvedMode,
            });
          }
        } else if (status === 'pin_updated') {
          const nextRequirePin = Boolean(payload.requirePin);
          const previewDisallowed =
            payload.singleUse === true ||
            typeof payload.maxDownloads === 'number' ||
            payload.autoAccept === false;
          setMeta((prev) =>
            prev
              ? {
                  ...prev,
                  requirePin: nextRequirePin,
                  expiresAt: typeof payload.expiresAt === 'number' ? payload.expiresAt : prev.expiresAt,
                  maxDownloads:
                    payload.maxDownloads !== undefined ? payload.maxDownloads : prev.maxDownloads,
                  singleUse: typeof payload.singleUse === 'boolean' ? payload.singleUse : prev.singleUse,
                  autoAccept: typeof payload.autoAccept === 'boolean' ? payload.autoAccept : prev.autoAccept,
                }
              : prev
          );
          if (nextRequirePin) {
            pendingDecryptPassphraseRef.current = '';
            setPendingApproval(null);
            setApprovedDecrypt(null);
            setPreviewTarget(null);
            setExpandedBundleFolderIndex(null);
            setExpandedFolderEncryptTarget(null);
            setVerified(false);
            setAccessToken('');
            setPinInput('');
            setPinError(t('shareDownload.pinUpdatedPrompt'));
          } else {
            if (previewDisallowed) {
              setPreviewTarget(null);
            }
            setVerified(true);
            setPinError('');
          }
        } else if (status === 'updated') {
          const previewDisallowed =
            payload.singleUse === true ||
            typeof payload.maxDownloads === 'number' ||
            payload.autoAccept === false;
          setMeta((prev) =>
            prev
              ? {
                  ...prev,
                  expiresAt: typeof payload.expiresAt === 'number' ? payload.expiresAt : prev.expiresAt,
                  maxDownloads:
                    payload.maxDownloads !== undefined ? payload.maxDownloads : prev.maxDownloads,
                  singleUse: typeof payload.singleUse === 'boolean' ? payload.singleUse : prev.singleUse,
                  requirePin: typeof payload.requirePin === 'boolean' ? payload.requirePin : prev.requirePin,
                  autoAccept: typeof payload.autoAccept === 'boolean' ? payload.autoAccept : prev.autoAccept,
                  downloadCount:
                    typeof payload.downloadCount === 'number' ? payload.downloadCount : prev.downloadCount,
                  uploadCount:
                    typeof payload.uploadCount === 'number' ? payload.uploadCount : prev.uploadCount,
                }
              : prev
          );
          if (previewDisallowed) {
            setPreviewTarget(null);
          }
        }
      } catch {
        // Ignore malformed SSE frames
      }
    };

    es.addEventListener('status', handleStatus as EventListener);
    return () => {
      es.removeEventListener('status', handleStatus as EventListener);
      es.close();
    };
  }, [token, isActiveMeta, activeMetaMode, isDecryptDownloadActive, resetToTerminalShareState, t]);

  const handleRetryLoad = () => {
    setLoading(true);
    setErrorState(null);
    setRetryNonce((n) => n + 1);
  };

  const buildPreviewUrl = useCallback(
    (itemIndex: number | null, subPath?: string | null) =>
      buildShareEndpointUrl(token, 'preview', { accessToken, itemIndex, subPath }),
    [accessToken, token]
  );

  const canPreviewOpenTarget = Boolean(
    previewTarget &&
      meta &&
      !errorState &&
      (previewTarget.itemIndex === null || Boolean(meta.items[previewTarget.itemIndex])) &&
      canPreviewSharedItem({
        mode: meta.mode,
        verified,
        autoAccept: meta.autoAccept,
        singleUse: meta.singleUse,
        maxDownloads: meta.maxDownloads,
        isDirectory: previewTarget.subPath
          ? false
          : previewTarget.itemIndex !== null
            ? Boolean(meta.items[previewTarget.itemIndex]?.isDirectory)
            : meta.isDirectory,
        name: previewTarget.name,
      })
  );

  if (previewTarget && !canPreviewOpenTarget) {
    setPreviewTarget(null);
  }

  const activePreviewTarget = canPreviewOpenTarget ? previewTarget : null;
  const previewKind = activePreviewTarget ? getPreviewKind(activePreviewTarget.name) : 'unknown';
  const previewMediaUrl = activePreviewTarget
    ? buildPreviewUrl(activePreviewTarget.itemIndex, activePreviewTarget.subPath)
    : '';
  const previewKey = activePreviewTarget
    ? `${activePreviewTarget.itemIndex ?? 'single'}:${activePreviewTarget.subPath ?? ''}:${activePreviewTarget.name}:${activePreviewTarget.size}:${previewKind}:${accessToken}`
    : null;

  const [prevPreviewKey, setPrevPreviewKey] = useState<string | null>(previewKey);
  if (prevPreviewKey !== previewKey) {
    setPrevPreviewKey(previewKey);
    setPreviewZoomed(false);
    setPreviewCodeContent(null);
    setPreviewCodeError(null);
    setPreviewCodeRetryNonce(0);
    setPreviewCodeLoading(Boolean(activePreviewTarget && previewKind === 'code'));
  }

  useEffect(() => {
    if (!activePreviewTarget || previewKind !== 'code' || !previewMediaUrl) return;

    let cancelled = false;
    const controller = new AbortController();
    fetchBoundedTextPreview(previewMediaUrl, {
      signal: controller.signal,
      expectedFileSize: activePreviewTarget.size,
      includeRangeHeader: activePreviewTarget.size > 0,
    })
      .then((content) => {
        if (!cancelled) setPreviewCodeContent(content);
      })
      .catch((err) => {
        if (cancelled || isAbortError(err)) return;
        setPreviewCodeError(err?.message || t('shareDownload.previewLoadError'));
      })
      .finally(() => {
        if (!cancelled) setPreviewCodeLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [previewCodeRetryNonce, previewKind, previewMediaUrl, activePreviewTarget, t]);

  const handleRetryPreviewCode = () => {
    setPreviewCodeError(null);
    setPreviewCodeContent(null);
    setPreviewCodeLoading(true);
    setPreviewCodeRetryNonce((prev) => prev + 1);
  };

  const triggerBrowserDownload = useCallback(
    async (
      itemIndex: number | null,
      approvalToken?: string,
      subTarget?: ShareSubFileTarget | null
    ) => {
      if (!meta || isPreflighting) return;
      if (meta.singleUse && downloadStarted) return;

      const url = buildDownloadUrl(itemIndex, approvalToken, subTarget?.path);
      let downloadName = meta.isDirectory || meta.isBundle ? `${meta.name}.zip` : meta.name;
      if (subTarget) {
        downloadName = subTarget.name;
      } else if (itemIndex !== null && meta.items[itemIndex]) {
        const chosen = meta.items[itemIndex];
        downloadName = chosen.isDirectory ? `${chosen.name}.zip` : chosen.name;
      }

      setIsPreflighting(true);
      setDownloadError('');
      try {
        // Preflight with HEAD (does not consume single-use quota) to avoid navigating guests to error responses
        const headRes = await fetch(url, {
          method: 'HEAD',
          headers: { Accept: 'application/json' },
        });

        if (headRes.status === 401) {
          setPreviewTarget(null);
          setMeta((prev) => (prev ? { ...prev, requirePin: true } : prev));
          setVerified(false);
          setAccessToken('');
          setPinError(t('shareDownload.pinRequiredToDownload'));
          setPinErrorIsFallback(false);
          return;
        }

        if (headRes.status === 403) {
          setApprovalFeedback(t('shareDownload.hostApprovalRequired'));
          setApprovalFeedbackIsFallback(false);
          return;
        }

        if (headRes.status === 410 || headRes.status === 404) {
          const metaRes = await fetch(serverUrl(`/api/share/${encodeURIComponent(token)}/meta`), {
            headers: { Accept: 'application/json' },
          }).catch(() => null);
          const errBody = metaRes ? await metaRes.json().catch(() => ({})) : {};
          const resolved = translateShareError(
            locale,
            errBody.errorCode,
            { waitSeconds: errBody.waitSeconds ?? '' },
            errBody.error,
            'shareDownload.linkInactive'
          );
          setPreviewTarget(null);
          setMeta(null);
          setErrorState({
            status: (errBody.status as ShareErrorStatus) || (headRes.status === 404 ? 'not_found' : 'expired'),
            message: resolved.text,
            mode: resolveShareErrorMode(errBody.mode, meta.mode, errBody.error || resolved.text),
            isFallback: resolved.isFallback,
          });
          return;
        }

        if (!headRes.ok) {
          setDownloadError(t('shareDownload.downloadStartFailed'));
          return;
        }

        setUnlockedFilename('');
        setDownloadStarted(downloadName);
        const linkEl = document.createElement('a');
        linkEl.href = url;
        linkEl.download = downloadName;
        document.body.appendChild(linkEl);
        linkEl.click();
        linkEl.remove();
      } catch {
        setDownloadError(t('shareDownload.downloadNetworkError'));
      } finally {
        setIsPreflighting(false);
      }
    },
    [buildDownloadUrl, downloadStarted, isPreflighting, locale, meta, t, token]
  );

  const pickAndDecryptShareTarget = async ({
    suggestedName,
    activePassphrase,
    approvalToken,
    itemIndex,
    subTarget,
    beforeDecrypt,
  }: {
    suggestedName: string;
    activePassphrase: string;
    approvalToken?: string;
    itemIndex: number | null;
    subTarget?: ShareSubFileTarget | null;
    beforeDecrypt?: () => void;
  }) => {
    const pickerResult = await acquireSaveFileHandle(suggestedName);
    if (pickerResult.status === 'aborted') {
      return;
    }
    beforeDecrypt?.();
    await decryptAndSaveWithUrl(
      activePassphrase,
      approvalToken,
      itemIndex,
      pickerResult.handle,
      subTarget
        ? { subPath: subTarget.path, name: subTarget.name, size: subTarget.size }
        : null
    );
  };

  const startEncryptedShareDownload = async (
    item: ShareMetaItem | null,
    subTarget?: ShareSubFileTarget | null
  ) => {
    if (!meta || decryptStage !== 'idle' || isRequestingAccess) return;
    if ((item !== null || subTarget) && meta.singleUse && Boolean(downloadStarted)) return;
    if (!webCryptoReady) {
      setDecryptError(
        httpsRecoveryMode === 'manual'
          ? t('shareDownload.httpsManualGuidance')
          : t('shareDownload.httpsRequiredDecryptError')
      );
      return;
    }
    if (!passphrase) {
      setDecryptError(t('shareDownload.enterPassphraseError'));
      return;
    }
    const itemIndex = item ? item.index : null;
    const rawName = subTarget ? subTarget.name : item ? item.name : meta.name;
    const suggestedName = stripEncryptedExtension(rawName);
    const cacheKey = buildShareDecryptCacheKey(token, itemIndex, subTarget?.path);
    if (!meta.autoAccept && !hasCachedCiphertext(cacheKey)) {
      pendingDecryptPassphraseRef.current = passphrase;
      await requestHostApproval({
        action: 'download',
        itemIndex,
        subPath: subTarget?.path ?? null,
        fileName: subTarget?.name,
        fileSize: subTarget?.size,
        label: suggestedName,
      });
      return;
    }
    await pickAndDecryptShareTarget({
      suggestedName,
      activePassphrase: passphrase,
      itemIndex,
      subTarget,
    });
  };

  const handleDecryptAndSave = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    await startEncryptedShareDownload(null);
  };

  const handleConfirmApprovedDecrypt = async () => {
    if (!meta || !approvedDecrypt || decryptStage !== 'idle') return;
    const activePass = pendingDecryptPassphraseRef.current || passphrase;
    if (!activePass) {
      setApprovedDecrypt(null);
      setDecryptError(t('shareDownload.enterPassphraseError'));
      return;
    }
    const approvedItem =
      approvedDecrypt.itemIndex !== null
        ? (meta.items.find((entry) => entry.index === approvedDecrypt.itemIndex) ?? null)
        : null;
    const rawName = approvedDecrypt.fileName || (approvedItem ? approvedItem.name : meta.name);
    const suggestedName = stripEncryptedExtension(rawName);
    const { approvalToken, itemIndex, subPath, fileName, fileSize } = approvedDecrypt;
    await pickAndDecryptShareTarget({
      suggestedName,
      activePassphrase: activePass,
      approvalToken,
      itemIndex,
      subTarget: subPath
        ? { path: subPath, name: fileName || rawName, size: fileSize ?? 0 }
        : null,
      beforeDecrypt: () => {
        setApprovedDecrypt(null);
        pendingDecryptPassphraseRef.current = '';
      },
    });
  };

  const handleDecryptBundleItem = async (
    e: React.SubmitEvent<HTMLFormElement>,
    item: ShareMetaItem
  ) => {
    e.preventDefault();
    await startEncryptedShareDownload(item);
  };

  const handleDecryptFolderEntry = async (
    e: React.SubmitEvent<HTMLFormElement>,
    item: ShareMetaItem | null,
    entry: ShareFolderEntry
  ) => {
    e.preventDefault();
    await startEncryptedShareDownload(item, {
      path: entry.path,
      name: entry.name,
      size: entry.size,
    });
  };

  const executeGuestUpload = useCallback(
    async (filesToSend: TraversedFile[], approvalToken?: string) => {
      if (filesToSend.length === 0) return;
      if (meta?.singleUse && filesToSend.length > MAX_GUEST_UPLOAD_FILES) {
        setUploadError(
          t('shareDownload.singleUseFileLimit', {
            max: MAX_GUEST_UPLOAD_FILES,
            count: filesToSend.length,
          })
        );
        return;
      }

      const totalBytes = filesToSend.reduce((sum, item) => sum + item.file.size, 0);
      const totalBatches = Math.max(1, Math.ceil(filesToSend.length / MAX_GUEST_UPLOAD_FILES));
      setIsUploading(true);
      setUploadError('');
      setUploadDoneCount(null);
      setUploadCanceled(false);
      setUploadItemStatuses(filesToSend.map((_, idx) => (idx === 0 ? 'uploading' : 'queued')));
      setUploadProgress({
        loaded: 0,
        total: totalBytes,
        percent: 0,
        speedBytesPerSec: null,
        remainingSeconds: null,
        batchIndex: 0,
        totalBatches,
      });

      const handle = uploadGuestFilesBatchedXhr({
        url: serverUrl(`/api/share/${encodeURIComponent(token)}/upload`),
        items: filesToSend,
        accessToken: accessToken || undefined,
        approvalToken,
        batchSize: MAX_GUEST_UPLOAD_FILES,
        onProgress: (progress) => {
          setUploadProgress(progress);
        },
        onItemStatuses: (statuses) => {
          setUploadItemStatuses(statuses);
        },
      });
      activeUploadAbortRef.current = handle.abort;

      try {
        const outcome = await handle.promise;
        if (outcome.status === 'gone') {
          setMeta(null);
          setErrorState({
            status: outcome.errorStatus,
            message: outcome.message,
            mode: 'receive',
          });
          return;
        }
        if (outcome.status === 'aborted') {
          const persistedCount = outcome.uploadedCount ?? 0;
          setUploadCanceled(true);
          setUploadItemStatuses(
            filesToSend.map((_, idx) => (idx < persistedCount ? 'completed' : 'canceled'))
          );
          return;
        }
        if (outcome.status === 'error') {
          setUploadError(outcome.message);
          setUploadItemStatuses([]);
          return;
        }
        setUploadDoneCount(outcome.uploadedCount);
        selectedFilesRef.current = [];
        setSelectedFiles([]);
        setUploadItemStatuses([]);
        setSkippedHiddenCount(0);
      } finally {
        if (activeUploadAbortRef.current === handle.abort) {
          activeUploadAbortRef.current = null;
        }
        setIsUploading(false);
        setUploadProgress(null);
      }
    },
    [accessToken, meta, t, token]
  );

  const handleCancelUpload = () => {
    activeUploadAbortRef.current?.();
  };

  // Poll host approval status when a guest request is pending
  const pollApprovalStatus = useCallback(
    async (signal: AbortSignal) => {
      if (!pendingApproval) return true;

      const headers: Record<string, string> = { Accept: 'application/json' };
      if (accessToken) headers['x-airbridge-share-access'] = accessToken;

      const res = await fetch(
        serverUrl(`/api/share/${encodeURIComponent(token)}/request-status/${encodeURIComponent(pendingApproval.requestId)}`),
        { headers, signal }
      );
      const data = await res.json().catch(() => ({}));

      if (signal.aborted) return false;

      if (res.status === 410 || res.status === 404) {
        pendingDecryptPassphraseRef.current = '';
        setPendingApproval(null);
        setApprovedDecrypt(null);
        setPassphrase('');
        if (data.status === 'revoked' || data.status === 'expired' || data.status === 'exhausted' || data.status === 'unavailable') {
          const resolved = translateShareError(
            locale,
            data.errorCode,
            { waitSeconds: data.waitSeconds ?? '' },
            data.error,
            'shareDownload.linkInactive'
          );
          setMeta(null);
          setErrorState({
            status: data.status as ShareErrorStatus,
            message: resolved.text,
            mode: resolveShareErrorMode(
              data.mode,
              pendingApproval.action === 'upload' ? 'receive' : 'send',
              data.error || resolved.text
            ),
            isFallback: resolved.isFallback,
          });
        } else {
          const resolved = translateShareError(
            locale,
            data.errorCode,
            undefined,
            data.error,
            'shareDownload.approvalExpired'
          );
          setApprovalFeedback(resolved.text);
          setApprovalFeedbackIsFallback(resolved.isFallback);
        }
        return true;
      }

      if (data.status === 'approved' && typeof data.approvalToken === 'string') {
        const action = pendingApproval.action;
        const itemIdx = pendingApproval.itemIndex;
        const subPath = pendingApproval.subPath ?? null;
        const fileName = pendingApproval.fileName;
        const fileSize = pendingApproval.fileSize;
        const label = pendingApproval.label;
        setPendingApproval(null);
        setApprovalFeedback('');
        setApprovalFeedbackIsFallback(false);
        if (action === 'upload') {
          void executeGuestUpload(selectedFilesRef.current, data.approvalToken);
        } else if (pendingDecryptPassphraseRef.current) {
          setApprovedDecrypt({
            approvalToken: data.approvalToken,
            label,
            itemIndex: itemIdx,
            subPath,
            fileName,
            fileSize,
          });
        } else {
          void triggerBrowserDownload(
            itemIdx,
            data.approvalToken,
            subPath ? { path: subPath, name: fileName || label, size: fileSize ?? 0 } : null
          );
        }
        return true;
      }

      if (data.status === 'declined') {
        pendingDecryptPassphraseRef.current = '';
        setPendingApproval(null);
        setApprovedDecrypt(null);
        setExpandedFolderEncryptTarget(null);
        setPassphrase('');
        setApprovalFeedback(t('shareDownload.approvalDeclined'));
        setApprovalFeedbackIsFallback(false);
        return true;
      }

      if (data.status === 'expired') {
        pendingDecryptPassphraseRef.current = '';
        setPendingApproval(null);
        setApprovedDecrypt(null);
        setExpandedFolderEncryptTarget(null);
        setPassphrase('');
        setApprovalFeedback(t('shareDownload.approvalTimedOut'));
        setApprovalFeedbackIsFallback(false);
        return true;
      }

      return false;
    },
    [pendingApproval, accessToken, locale, token, executeGuestUpload, setPassphrase, t, triggerBrowserDownload]
  );

  useVisibilityAwarePoll({
    enabled: Boolean(pendingApproval),
    intervalMs: 1200,
    poll: pollApprovalStatus,
  });

  const handleVerifyPin = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    const cleaned = pinInput.trim();
    if (!cleaned) {
      setPinError(t('shareDownload.enterPinError'));
      setPinErrorIsFallback(false);
      return;
    }

    setVerifyingPin(true);
    setPinError('');
    setPinErrorIsFallback(false);
    try {
      const res = await fetch(serverUrl(`/api/share/${encodeURIComponent(token)}/verify`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: cleaned }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.status === 410 || res.status === 404) {
        const resolved = translateShareError(
          locale,
          data.errorCode,
          { waitSeconds: data.waitSeconds ?? '' },
          data.error,
          'shareDownload.linkInactive'
        );
        setMeta(null);
        setErrorState({
          status: (data.status as ShareErrorStatus) || 'expired',
          message: resolved.text,
          mode: resolveShareErrorMode(data.mode, meta?.mode, data.error || resolved.text),
          isFallback: resolved.isFallback,
        });
        return;
      }

      if (!res.ok || !data.verified) {
        if (res.status === 429) {
          const resolved = translateShareError(
            locale,
            data.errorCode,
            { waitSeconds: data.waitSeconds ?? '' },
            data.error,
            'shareDownload.pinLockedFallback'
          );
          setPinError(resolved.text);
          setPinErrorIsFallback(resolved.isFallback);
        } else if (typeof data.remainingAttempts === 'number') {
          const base = translateShareError(
            locale,
            data.errorCode,
            undefined,
            data.error,
            'shareDownload.pinIncorrect'
          );
          const formatted =
            data.remainingAttempts === 1
              ? t('shareDownload.pinIncorrectRemainingOne', { message: base.text })
              : t('shareDownload.pinIncorrectRemainingMany', {
                  message: base.text,
                  count: data.remainingAttempts,
                });
          setPinError(formatted);
          setPinErrorIsFallback(base.isFallback);
        } else {
          const resolved = translateShareError(
            locale,
            data.errorCode,
            undefined,
            data.error,
            'shareDownload.pinIncorrect'
          );
          setPinError(resolved.text);
          setPinErrorIsFallback(resolved.isFallback);
        }
        return;
      }

      if (typeof data.accessToken === 'string') {
        setAccessToken(data.accessToken);
      }
      setVerified(true);
    } catch {
      setPinError(t('shareDownload.pinVerifyNetworkError'));
      setPinErrorIsFallback(false);
    } finally {
      setVerifyingPin(false);
    }
  };

  const requestHostApproval = async (opts: {
    action: 'download' | 'upload';
    itemIndex: number | null;
    subPath?: string | null;
    fileName?: string;
    fileSize?: number;
    label: string;
    fileNames?: string[];
    totalSize?: number;
  }) => {
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      approvalReturnFocusRef.current = document.activeElement;
    }
    setIsRequestingAccess(true);
    setApprovalFeedback('');
    setApprovalFeedbackIsFallback(false);
    setUploadError('');
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (accessToken) headers['x-airbridge-share-access'] = accessToken;

      const res = await fetch(serverUrl(`/api/share/${encodeURIComponent(token)}/request-access`), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          action: opts.action,
          itemIndex: opts.itemIndex,
          ...(opts.subPath ? { path: opts.subPath } : {}),
          fileNames: opts.fileNames,
          totalSize: opts.totalSize,
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.status === 410 || res.status === 404) {
        pendingDecryptPassphraseRef.current = '';
        setApprovedDecrypt(null);
        setPassphrase('');
        const resolved = translateShareError(
          locale,
          data.errorCode,
          { waitSeconds: data.waitSeconds ?? '' },
          data.error,
          'shareDownload.linkInactive'
        );
        setPreviewTarget(null);
        setMeta(null);
        setErrorState({
          status: (data.status as ShareErrorStatus) || 'expired',
          message: resolved.text,
          mode: resolveShareErrorMode(
            data.mode,
            opts.action === 'upload' ? 'receive' : meta?.mode,
            data.error || resolved.text
          ),
          isFallback: resolved.isFallback,
        });
        return;
      }

      if (!res.ok) {
        pendingDecryptPassphraseRef.current = '';
        const resolved = translateShareError(
          locale,
          data.errorCode,
          { waitSeconds: data.waitSeconds ?? '' },
          data.error,
          'shareDownload.requestApprovalFailed'
        );
        setApprovalFeedback(resolved.text);
        setApprovalFeedbackIsFallback(resolved.isFallback);
        return;
      }

      if (data.status === 'approved' && typeof data.approvalToken === 'string') {
        if (opts.action === 'upload') {
          await executeGuestUpload(selectedFiles, data.approvalToken);
        } else if (pendingDecryptPassphraseRef.current) {
          setApprovedDecrypt({
            approvalToken: data.approvalToken,
            label: opts.label,
            itemIndex: opts.itemIndex,
            subPath: opts.subPath,
            fileName: opts.fileName,
            fileSize: opts.fileSize,
          });
        } else {
          await triggerBrowserDownload(
            opts.itemIndex,
            data.approvalToken,
            opts.subPath
              ? { path: opts.subPath, name: opts.fileName || opts.label, size: opts.fileSize ?? 0 }
              : null
          );
        }
      } else if (data.requestId) {
        setPreviewTarget(null);
        setPendingApproval({
          requestId: data.requestId,
          action: opts.action,
          itemIndex: opts.itemIndex,
          subPath: opts.subPath,
          fileName: opts.fileName,
          fileSize: opts.fileSize,
          label: opts.label,
        });
      }
    } catch {
      pendingDecryptPassphraseRef.current = '';
      setApprovalFeedback(t('shareDownload.requestApprovalNetworkError'));
      setApprovalFeedbackIsFallback(false);
    } finally {
      setIsRequestingAccess(false);
    }
  };

  const handleDownloadAction = (
    itemIndex: number | null = null,
    subTarget: ShareSubFileTarget | null = null
  ) => {
    if (!meta || (meta.singleUse && Boolean(downloadStarted))) return;
    setApprovalFeedback('');
    setApprovalFeedbackIsFallback(false);
    setDownloadError('');
    if (meta.autoAccept) {
      void triggerBrowserDownload(itemIndex, undefined, subTarget);
      return;
    }
    const label = subTarget
      ? subTarget.name
      : itemIndex !== null && meta.items[itemIndex]
        ? meta.items[itemIndex].name
        : meta.isBundle
          ? t('shareDownload.downloadAllCountLabel', { count: meta.items.length })
          : meta.name;
    void requestHostApproval({
      action: 'download',
      itemIndex,
      subPath: subTarget?.path ?? null,
      fileName: subTarget?.name,
      fileSize: subTarget?.size,
      label,
    });
  };

  const handleNavigateFolderPath = useCallback(
    (itemIndex: number | null, nextPath: string) => {
      const scopeKey = itemIndex === null ? 'root' : String(itemIndex);
      setFolderPathsByScope((prev) =>
        (prev[scopeKey] ?? '') === nextPath ? prev : { ...prev, [scopeKey]: nextPath }
      );
      if (expandedFolderEncryptTarget && expandedFolderEncryptTarget.itemIndex === itemIndex) {
        setExpandedFolderEncryptTarget(null);
        setPassphrase('');
      }
      setDecryptError('');
    },
    [expandedFolderEncryptTarget, setDecryptError, setPassphrase]
  );

  const handleExpandFolderEncrypt = useCallback(
    (itemIndex: number | null, entryPath: string) => {
      const isSwitchingTarget =
        expandedEncryptItemIndex !== null ||
        (expandedFolderEncryptTarget !== null &&
          (expandedFolderEncryptTarget.itemIndex !== itemIndex ||
            expandedFolderEncryptTarget.path !== entryPath));
      if (isSwitchingTarget) {
        setPassphrase('');
      }
      setExpandedEncryptItemIndex(null);
      setExpandedFolderEncryptTarget({ itemIndex, path: entryPath });
      setDecryptError('');
      setApprovalFeedback('');
      setApprovalFeedbackIsFallback(false);
    },
    [expandedEncryptItemIndex, expandedFolderEncryptTarget, setDecryptError, setPassphrase]
  );

  const handleDismissFolderEncrypt = useCallback(() => {
    setExpandedFolderEncryptTarget(null);
    setDecryptError('');
    setPassphrase('');
  }, [setDecryptError, setPassphrase]);

  const handleFolderUnauthorized = useCallback(() => {
    pendingDecryptPassphraseRef.current = '';
    setPendingApproval(null);
    setApprovedDecrypt(null);
    setPreviewTarget(null);
    setExpandedBundleFolderIndex(null);
    setExpandedFolderEncryptTarget(null);
    setMeta((prev) => (prev ? { ...prev, requirePin: true } : prev));
    setVerified(false);
    setAccessToken('');
    setPinError(t('shareDownload.pinRequiredToDownload'));
    setPinErrorIsFallback(false);
  }, [t]);

  const handleFolderLinkInactive = useCallback(
    (statusCode: number, errBody: Record<string, unknown>) => {
      const resolved = translateShareError(
        locale,
        typeof errBody.errorCode === 'string' ? errBody.errorCode : undefined,
        { waitSeconds: typeof errBody.waitSeconds === 'number' ? errBody.waitSeconds : '' },
        typeof errBody.error === 'string' ? errBody.error : undefined,
        statusCode === 404 ? 'shareDownload.linkNotFound' : 'shareDownload.linkInactive'
      );
      setPreviewTarget(null);
      setExpandedBundleFolderIndex(null);
      setFolderPathsByScope({});
      setExpandedFolderEncryptTarget(null);
      setMeta(null);
      setErrorState({
        status:
          (typeof errBody.status === 'string'
            ? (errBody.status as ShareErrorStatus)
            : null) || (statusCode === 404 ? 'not_found' : 'expired'),
        message: resolved.text,
        mode: resolveShareErrorMode(
          typeof errBody.mode === 'string' ? errBody.mode : undefined,
          meta?.mode,
          (typeof errBody.error === 'string' ? errBody.error : '') || resolved.text
        ),
        isFallback: resolved.isFallback,
      });
    },
    [locale, meta?.mode]
  );

  const handleUploadAction = () => {
    if (!meta || selectedFiles.length === 0) return;
    if (meta.singleUse && selectedFiles.length > MAX_GUEST_UPLOAD_FILES) {
      setUploadError(
        t('shareDownload.singleUseFileLimit', {
          max: MAX_GUEST_UPLOAD_FILES,
          count: selectedFiles.length,
        })
      );
      return;
    }
    if (!meta.autoAccept && selectedFiles.length > MAX_GUEST_UPLOAD_FILES) {
      setUploadError(
        t('shareDownload.hostApprovalFileLimit', {
          max: MAX_GUEST_UPLOAD_FILES,
          count: selectedFiles.length,
        })
      );
      return;
    }
    setApprovalFeedback('');
    setApprovalFeedbackIsFallback(false);
    setUploadError('');
    setUploadCanceled(false);
    if (meta.autoAccept) {
      void executeGuestUpload(selectedFiles);
      return;
    }
    const totalSize = selectedFiles.reduce((sum, item) => sum + item.file.size, 0);
    const label =
      selectedFiles.length === 1
        ? selectedFiles[0].relativePath
        : t('shareDownload.filesWithSizeLabel', {
            count: selectedFiles.length,
            size: formatByteCount(totalSize),
          });
    void requestHostApproval({
      action: 'upload',
      itemIndex: null,
      label,
      fileNames: selectedFiles.map((item) => item.relativePath),
      totalSize,
    });
  };

  const appendSelectedItems = (incoming: TraversedFile[]) => {
    if (incoming.length === 0 || isUploading) return;
    const maxAllowed = meta?.singleUse ? MAX_GUEST_UPLOAD_FILES : Number.POSITIVE_INFINITY;
    const result = stageGuestUploadFiles(selectedFilesRef.current, incoming, maxAllowed);
    setUploadDoneCount(null);
    setUploadCanceled(false);
    setUploadItemStatuses([]);
    if (result.skippedHiddenCount > 0) {
      setSkippedHiddenCount((prev) => prev + result.skippedHiddenCount);
    }
    if (result.limitExceeded) {
      setUploadError(
        t('shareDownload.singleUseFileLimit', {
          max: MAX_GUEST_UPLOAD_FILES,
          count: result.attemptedTotal,
        })
      );
      return;
    }
    setUploadError('');
    selectedFilesRef.current = result.nextFiles;
    setSelectedFiles(result.nextFiles);
  };

  const handlePickFolder = () => {
    if (isUploading || !folderInputRef.current) return;
    folderInputRef.current.value = '';
    (folderInputRef.current as HTMLInputElement & { webkitdirectory?: boolean; directory?: boolean }).webkitdirectory = true;
    (folderInputRef.current as HTMLInputElement & { webkitdirectory?: boolean; directory?: boolean }).directory = true;
    folderInputRef.current.setAttribute('webkitdirectory', '');
    folderInputRef.current.setAttribute('directory', '');
    folderInputRef.current.click();
  };

  const handleReceiveDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (isUploading) return;
    try {
      const scanned = await scanDataTransferItems(e.dataTransfer.items);
      if (scanned.length > 0) {
        appendSelectedItems(scanned);
        return;
      }
      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        appendSelectedItems(extractFilesFromList(e.dataTransfer.files));
      }
    } catch (err) {
      setUploadError(
        err instanceof Error
          ? err.message
          : t('shareDownload.droppedFilesReadError')
      );
    }
  };

  const removeSelectedFile = (index: number) => {
    if (isUploading) return;
    const next = selectedFilesRef.current.filter((_, i) => i !== index);
    selectedFilesRef.current = next;
    setSelectedFiles(next);
    setUploadCanceled(false);
    setUploadItemStatuses([]);
    if (next.length === 0) {
      setSkippedHiddenCount(0);
    }
  };

  const getErrorHeading = (status: ShareErrorStatus, mode?: ShareLinkMode) => {
    switch (status) {
      case 'revoked':
        return t('shareDownload.revokedTitle');
      case 'expired':
        return t('shareDownload.expiredTitle');
      case 'exhausted':
        return mode === 'receive'
          ? t('shareDownload.uploadExhaustedTitle')
          : t('shareDownload.exhaustedTitle');
      case 'unavailable':
        return t('shareDownload.unavailableTitle');
      case 'not_found':
        return t('shareDownload.notFoundTitle');
      default:
        return t('shareDownload.unavailableTitle');
    }
  };

  const isReceiveMode = meta?.mode === 'receive';
  const isApprovalOverlayOpen = Boolean(
    meta && !errorState && (!meta.requirePin || verified) && (pendingApproval || approvedDecrypt)
  );
  const handleCancelPendingApproval = useCallback(() => {
    pendingDecryptPassphraseRef.current = '';
    setPendingApproval(null);
    setExpandedFolderEncryptTarget(null);
    setPassphrase('');
  }, [setPassphrase]);
  const pendingApprovalAnnouncement = pendingApproval
    ? `${t('shareDownload.waitingApproval')}. ${
        pendingApproval.action === 'upload'
          ? t('shareDownload.uploadingLabel', { target: pendingApproval.label })
          : t('shareDownload.downloadingLabel', { target: pendingApproval.label })
      }`
    : null;
  const skippedHiddenAnnouncement =
    isReceiveMode && !pendingApproval && skippedHiddenCount > 0
      ? skippedHiddenCount === 1
        ? t('shareDownload.skippedHiddenOne')
        : t('shareDownload.skippedHiddenMany', { count: skippedHiddenCount })
      : null;

  useStatusAnnouncement(pendingApprovalAnnouncement, 'polite');
  useStatusAnnouncement(skippedHiddenAnnouncement, 'polite');

  const terminalErrorHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const terminalErrorDescription = errorState
    ? errorState.status === 'error'
      ? t('shareDownload.errorNetwork', { message: errorState.message.trim().replace(/\.+$/, '') })
      : t('shareDownload.errorExpired', { message: errorState.message.trim().replace(/\.+$/, '') })
    : '';
  const terminalErrorTransitionKey =
    !loading && errorState
      ? `${errorState.status}:${errorState.mode ?? ''}:${errorState.message}`
      : null;
  useFocusTransition({
    transitionKey: terminalErrorTransitionKey,
    enabled: Boolean(terminalErrorTransitionKey),
    allowProgrammaticTabIndex: true,
    resolveTarget: () => terminalErrorHeadingRef.current,
  });
  const isBundle = Boolean(meta?.isBundle && meta.items && meta.items.length > 1);
  const effectiveMaxDownloads = meta
    ? typeof meta.maxDownloads === 'number'
      ? meta.maxDownloads
      : meta.singleUse
        ? 1
        : null
    : null;
  const usedQuota = meta ? (isReceiveMode ? meta.uploadCount : meta.downloadCount) : 0;
  const remainingQuota =
    effectiveMaxDownloads !== null ? Math.max(0, effectiveMaxDownloads - usedQuota) : null;
  const isSingleUseCompleted =
    Boolean(meta?.singleUse && downloadStarted) ||
    (effectiveMaxDownloads !== null && remainingQuota === 0);
  const canPreviewSingleFile = Boolean(
    meta &&
      !isReceiveMode &&
      !isBundle &&
      canPreviewSharedItem({
        mode: meta.mode,
        verified,
        autoAccept: meta.autoAccept,
        singleUse: meta.singleUse,
        maxDownloads: meta.maxDownloads,
        isDirectory: meta.isDirectory,
        name: meta.name,
      })
  );
  const singlePreviewKind = canPreviewSingleFile && meta ? getPreviewKind(meta.name) : 'unknown';
  const isInlineTxtFile = Boolean(
    meta &&
      canPreviewSingleFile &&
      singlePreviewKind === 'code' &&
      /\.txt$/i.test(meta.name)
  );
  const singlePreviewUrl = canPreviewSingleFile ? buildPreviewUrl(null) : '';
  const [prevInlinePreviewUrl, setPrevInlinePreviewUrl] = useState(singlePreviewUrl);
  if (prevInlinePreviewUrl !== singlePreviewUrl) {
    setPrevInlinePreviewUrl(singlePreviewUrl);
    setInlineImageError(false);
    setInlineTextContent(null);
    setInlineTextError(null);
    setInlineTextCopied(false);
    setInlineTextLoading(isInlineTxtFile && Boolean(singlePreviewUrl));
  }

  useEffect(() => {
    return () => {
      if (inlineCopyTimerRef.current !== null) {
        window.clearTimeout(inlineCopyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!isInlineTxtFile || !singlePreviewUrl || !meta) return;
    let cancelled = false;
    const controller = new AbortController();
    const expectedSize = meta.size;

    fetchBoundedTextPreview(singlePreviewUrl, {
      credentials: 'same-origin',
      signal: controller.signal,
      expectedFileSize: expectedSize,
      includeRangeHeader: true,
    })
      .then((content) => {
        if (!cancelled) {
          setInlineTextContent(content);
          setInlineTextError(null);
        }
      })
      .catch((err) => {
        if (cancelled || isAbortError(err)) return;
        setInlineTextError(err?.message || t('shareDownload.previewLoadError'));
      })
      .finally(() => {
        if (!cancelled) setInlineTextLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [isInlineTxtFile, singlePreviewUrl, meta, t]);

  const handleCopyInlineText = async () => {
    if (inlineTextContent === null) return;
    const ok = await copyToClipboard(inlineTextContent);
    if (ok) {
      setInlineTextCopied(true);
      if (inlineCopyTimerRef.current !== null) {
        window.clearTimeout(inlineCopyTimerRef.current);
      }
      inlineCopyTimerRef.current = window.setTimeout(() => {
        setInlineTextCopied(false);
      }, 2000);
    }
  };
  const selectionSummary = summarizeGuestUploadSelection(selectedFiles);
  const totalSelectedUploadSize = selectionSummary.totalBytes;
  const badgeLabel = isReceiveMode
    ? t('shareDownload.receiveTitle')
    : isBundle
      ? t('shareDownload.bundleBadge')
      : meta
        ? meta.isDirectory
          ? t('shareDownload.folderZip')
          : t('shareDownload.fileBadge')
        : t('shareDownload.directLan');

  return (
    <div
      className="min-h-screen flex flex-col items-center justify-center p-4 sm:p-6"
      style={{ background: 'var(--surface)', color: 'var(--text-primary)' }}
    >
      {/* Minimal non-interactive brand header (intentionally never links to room dashboard) */}
      <div className="mb-6 flex items-center gap-2.5 select-none">
        <div className="w-8 h-8 rounded-full bg-[#111827] dark:bg-white text-white dark:text-[#111113] flex items-center justify-center shadow-sm">
          <AirBridgeEmblem className="w-[18px] h-[18px]" />
        </div>
        <span className="font-display text-sm font-semibold tracking-tight">AirBridge</span>
        <span
          className="px-2 py-0.5 rounded-full text-[11px] font-medium"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
        >
          {badgeLabel}
        </span>
      </div>

      {/* Main Centered Card */}
      <main
        className={`w-full ${isBundle || isReceiveMode ? 'max-w-[500px]' : 'max-w-[440px]'} rounded-2xl overflow-hidden shadow-xl`}
        style={{
          background: 'var(--surface)',
          border: '1px solid var(--border)',
        }}
      >
        <LiveStatusRegion
          politeness="assertive"
          visuallyHidden
          active={!loading && Boolean(errorState)}
          lang={getFallbackLang(locale, Boolean(errorState?.isFallback))}
          data-testid="share-terminal-error-status"
        >
          {terminalErrorDescription}
        </LiveStatusRegion>
        {loading ? (
          <div
            role="status"
            aria-live="polite"
            className="px-6 py-14 flex flex-col items-center justify-center text-center gap-3"
          >
            <Loader2 className="w-7 h-7 animate-spin" style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
            <p className="text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>
              {t('shareDownload.loading')}
            </p>
          </div>
        ) : errorState ? (
          <div className="px-6 py-10 flex flex-col items-center text-center gap-3">
            <div
              className="w-12 h-12 rounded-2xl bg-rose-500/10 border border-rose-500/20 flex items-center justify-center"
              style={{ color: 'var(--status-danger-text)' }}
            >
              <ShieldAlert className="w-6 h-6" />
            </div>
            <h1
              ref={terminalErrorHeadingRef}
              tabIndex={-1}
              className="font-display text-lg font-semibold tracking-tight focus:outline-none"
            >
              {getErrorHeading(errorState.status, errorState.mode)}
            </h1>
            <p className="text-xs leading-relaxed max-w-xs" style={{ color: 'var(--text-secondary)' }}>
              {terminalErrorDescription}
            </p>
            {errorState.status === 'error' && (
              <button
                type="button"
                onClick={handleRetryLoad}
                className="ab-btn ab-btn-primary h-9 px-4 text-xs mt-1"
              >
                <RotateCw className="w-3.5 h-3.5" />
                <span>{t('shareDownload.tryAgain')}</span>
              </button>
            )}
          </div>
        ) : meta ? (
          <>
            <div className="px-6 pt-6 pb-5 flex flex-col items-center text-center">
              <div
                className="relative w-14 h-14 rounded-2xl flex items-center justify-center mb-4"
                style={{
                  background: 'var(--surface-alt)',
                  border: '1px solid var(--border)',
                }}
              >
                {isReceiveMode ? (
                  <Upload className="w-7 h-7 text-emerald-500" />
                ) : isBundle ? (
                  <Files className="w-7 h-7" style={{ color: 'var(--accent)' }} />
                ) : meta.isDirectory ? (
                  <FolderArchive className="w-7 h-7 text-amber-500" />
                ) : (
                  <FileText className="w-7 h-7" style={{ color: isEncrypted ? 'var(--text-primary)' : 'var(--accent)' }} />
                )}
                {isEncrypted && (
                  <span
                    className="absolute -bottom-1.5 -end-1.5 w-6 h-6 rounded-full flex items-center justify-center"
                    style={{
                      background: 'var(--btn-success-bg)',
                      color: 'var(--btn-on-solid)',
                      border: '2px solid var(--surface)',
                    }}
                    aria-hidden="true"
                  >
                    <Lock className="w-3 h-3" />
                  </span>
                )}
              </div>

              <h1 className="font-display text-lg font-semibold tracking-tight break-all">
                {isReceiveMode
                  ? t('shareDownload.receiveTitle')
                  : isBundle
                    ? t('fileTransfer.itemsCount', { count: meta.items.length })
                    : isEncrypted
                      ? stripEncryptedExtension(meta.name)
                      : meta.name}
              </h1>

              <p
                className="text-xs font-mono tabular-nums mt-1.5"
                style={{ color: 'var(--text-secondary)' }}
              >
                {isReceiveMode ? (
                  t('shareDownload.receiveDropboxMeta')
                ) : isBundle ? (
                  `${t('shareDownload.bundleMeta', {
                    badge: t('shareDownload.bundleBadge'),
                    count: meta.items.length,
                    size: formatByteCount(meta.size),
                  })}${
                    hasEncryptedBundleItems
                      ? ` · ${t('shareDownload.bundleEncryptedSummary', { count: bundleEncryptedCount })}`
                      : ''
                  }`
                ) : (
                  <>
                    {isEncrypted ? t('shareDownload.encryptedBadge') : getFileExtensionLabel(meta.name, meta.isDirectory, t)} ·{' '}
                    {meta.isDirectory && meta.fileCount !== null
                      ? t('shareDownload.folderItemsPrefix', { count: meta.fileCount })
                      : ''}
                    {formatByteCount(meta.size)}
                  </>
                )}
              </p>

              {/* Status Pills */}
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                <span
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium font-mono tabular-nums"
                  style={{
                    background: 'var(--surface-alt)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <Clock className="w-3 h-3" />
                  <span>
                    <ExpiryCountdown expiresAt={meta.expiresAt} mode="localized" />
                  </span>
                </span>

                {meta.singleUse && (
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium ab-badge-warning">
                    <Sparkles className="w-3 h-3" />
                    <span>{t('shareDownload.singleUse')}</span>
                  </span>
                )}

                {effectiveMaxDownloads !== null &&
                  effectiveMaxDownloads > 1 &&
                  remainingQuota !== null && (
                    <span
                      data-testid="share-remaining-downloads"
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium font-mono tabular-nums"
                      style={{
                        background: 'var(--surface-alt)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <Download className="w-3 h-3" aria-hidden="true" />
                      <span>
                        {t(
                          isReceiveMode
                            ? 'shareDownload.uploadsRemaining'
                            : 'shareDownload.downloadsRemaining',
                          {
                            remaining: remainingQuota,
                            total: effectiveMaxDownloads,
                          }
                        )}
                      </span>
                    </span>
                  )}

                {!meta.autoAccept && (
                  <span
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium"
                    style={{
                      background: 'var(--surface-alt)',
                      border: '1px solid var(--border)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <ShieldCheck className="w-3 h-3" />
                    <span>{t('shareDownload.hostApprovalPill')}</span>
                  </span>
                )}
              </div>
            </div>

            <div
              ref={shareContentContainerRef}
              tabIndex={-1}
              className="px-6 py-5 focus:outline-none"
              style={{
                background: 'var(--surface-alt)',
                borderTop: '1px solid var(--border)',
              }}
            >
              {meta.requirePin && !verified ? (
                <form onSubmit={(e) => void handleVerifyPin(e)} className="flex flex-col gap-3">
                  <div className="flex items-center gap-2 text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                    <Lock className="w-3.5 h-3.5" />
                    <span>{t('shareDownload.pinPrompt')}</span>
                  </div>

                  <div className="flex items-center gap-2">
                    <PinCodeInput
                      mode="single"
                      maxLength={4}
                      autoFocus
                      value={pinInput}
                      onValueChange={(nextValue) => {
                        setPinInput(nextValue);
                        if (pinError) setPinError('');
                      }}
                      placeholder="••••"
                      aria-label={t('shareDownload.pinAriaLabel')}
                      isError={Boolean(pinError)}
                      errorId={sharePinErrorId}
                      renderErrorRegion={false}
                    />
                    <button
                      type="submit"
                      disabled={verifyingPin || pinInput.length < 4}
                      aria-busy={verifyingPin}
                      aria-label={verifyingPin ? t('shareDownload.verifyingPin') : undefined}
                      className="ab-btn ab-btn-primary h-10 px-5 shrink-0"
                    >
                      {verifyingPin ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                          <span className="sr-only">{t('shareDownload.verifyingPin')}</span>
                        </>
                      ) : (
                        t('common.unlock')
                      )}
                    </button>
                  </div>

                  <LiveStatusRegion
                    id={sharePinErrorId}
                    politeness="assertive"
                    active={Boolean(pinError)}
                    lang={getFallbackLang(locale, pinErrorIsFallback)}
                    data-testid="share-pin-error"
                    className="text-xs font-medium"
                    style={{ color: 'var(--status-danger-text)' }}
                  >
                    {pinError}
                  </LiveStatusRegion>
                </form>
              ) : isReceiveMode ? (
                <div className="flex flex-col gap-3.5">
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      if (e.target.files && e.target.files.length > 0) {
                        appendSelectedItems(extractFilesFromList(e.target.files));
                      }
                      e.target.value = '';
                    }}
                  />
                  <input
                    ref={(el) => {
                      folderInputRef.current = el;
                      if (el) {
                        (el as HTMLInputElement & { webkitdirectory?: boolean; directory?: boolean }).webkitdirectory = true;
                        (el as HTMLInputElement & { webkitdirectory?: boolean; directory?: boolean }).directory = true;
                        el.setAttribute('webkitdirectory', '');
                        el.setAttribute('directory', '');
                      }
                    }}
                    type="file"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      if (e.target.files && e.target.files.length > 0) {
                        appendSelectedItems(extractFilesFromList(e.target.files));
                      }
                      e.target.value = '';
                    }}
                  />

                  <div
                    role="region"
                    aria-label={t('shareDownload.receiveSubtitle')}
                    onClick={() => {
                      if (!isUploading) fileInputRef.current?.click();
                    }}
                    onDragOver={(e) => {
                      e.preventDefault();
                      if (!isUploading) setIsDragging(true);
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                        setIsDragging(false);
                      }
                    }}
                    onDrop={(e) => {
                      void handleReceiveDrop(e);
                    }}
                    className={`rounded-xl px-4 py-4 flex flex-col sm:flex-row items-center justify-between gap-3 transition-colors ${
                      isUploading ? 'opacity-60 cursor-not-allowed select-none' : 'cursor-pointer'
                    } ${isDragging ? 'border-blue-500 bg-blue-500/10' : ''}`}
                    style={{
                      background: isDragging ? undefined : 'var(--surface)',
                      border: `1.5px dashed ${isDragging ? '#3b82f6' : 'var(--border)'}`,
                    }}
                  >
                    <div className="flex items-center gap-2.5 min-w-0" style={{ color: 'var(--text-secondary)' }}>
                      <Upload className="w-4 h-4 shrink-0" aria-hidden="true" />
                      <span className="text-xs font-medium">
                        {t('shareDownload.dropFilesOrFolders')}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={isUploading}
                        onClick={(e) => {
                          e.stopPropagation();
                          fileInputRef.current?.click();
                        }}
                        className="px-2.5 h-8 rounded-lg text-xs font-medium transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                        style={{
                          background: 'var(--surface-alt)',
                          border: '1px solid var(--border)',
                          color: 'var(--text-primary)',
                        }}
                      >
                        {t('shareDownload.selectFiles')}
                      </button>
                      <button
                        type="button"
                        disabled={isUploading}
                        onClick={(e) => {
                          e.stopPropagation();
                          handlePickFolder();
                        }}
                        className="px-2.5 h-8 rounded-lg text-xs font-medium transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                        style={{
                          background: 'var(--surface-alt)',
                          border: '1px solid var(--border)',
                          color: 'var(--text-primary)',
                        }}
                      >
                        {t('shareDownload.selectFolder')}
                      </button>
                    </div>
                  </div>

                  {skippedHiddenCount > 0 && (
                    <div
                      data-testid="share-hidden-files-notice"
                      className="flex items-center gap-1.5 px-1 text-[11px] font-medium"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      <Info className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        {skippedHiddenCount === 1
                          ? t('shareDownload.skippedHiddenOne')
                          : t('shareDownload.skippedHiddenMany', { count: skippedHiddenCount })}
                      </span>
                    </div>
                  )}

                  {isUploading && uploadProgress && (
                    <div
                      data-testid="share-upload-progress-panel"
                      className="rounded-xl p-4 flex flex-col gap-3"
                      style={{
                        background: 'var(--surface)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className="text-xs font-semibold truncate"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {selectionSummary.commonRootFolder && selectedFiles.length > 1
                            ? t('shareDownload.uploadingFromFolder', {
                                count: selectedFiles.length,
                                folder: selectionSummary.commonRootFolder,
                              })
                            : selectedFiles.length === 1
                              ? t('shareDownload.uploadingOneFile')
                              : t('shareDownload.uploadingFilesCount', { count: selectedFiles.length })}
                          {uploadProgress.totalBatches && uploadProgress.totalBatches > 1
                            ? ` · ${t('shareDownload.batchProgress', {
                                current: (uploadProgress.batchIndex ?? 0) + 1,
                                total: uploadProgress.totalBatches,
                              })}`
                            : ''}
                        </span>
                        <span
                          className="text-xs font-mono font-semibold tabular-nums shrink-0"
                          style={{ color: 'var(--accent)' }}
                        >
                          {uploadProgress.percent}%
                        </span>
                      </div>

                      <ProgressBar
                        value={uploadProgress.percent}
                        label={t('shareDownload.sendingFiles')}
                        valueText={`${uploadProgress.percent}%`}
                        data-testid="share-upload-progress"
                        trackClassName="w-full h-1.5 rounded-full overflow-hidden"
                        trackStyle={{ background: 'var(--border)' }}
                        fillClassName="h-full rounded-full transition-all duration-200"
                        fillStyle={{ background: 'var(--accent)' }}
                      />

                      <div className="flex items-center justify-between gap-3 pt-0.5">
                        <span
                          className="text-[11px] font-mono tabular-nums"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {t('shareDownload.bytesOfTotal', {
                            loaded: formatByteCount(uploadProgress.loaded),
                            total: formatByteCount(uploadProgress.total),
                          })}
                          {uploadProgress.speedBytesPerSec !== null
                            ? ` · ${formatByteCount(uploadProgress.speedBytesPerSec)}/s`
                            : ''}
                          {uploadProgress.remainingSeconds !== null
                            ? ` · ${formatGuestUploadEta(uploadProgress.remainingSeconds)}`
                            : ''}
                        </span>
                        <button
                          type="button"
                          onClick={handleCancelUpload}
                          data-testid="share-upload-cancel"
                          className="px-2.5 h-7 rounded-lg text-xs font-medium transition-colors shrink-0 border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20"
                          style={{ color: 'var(--status-danger-text)' }}
                        >
                          {t('shareDownload.cancelUpload')}
                        </button>
                      </div>
                    </div>
                  )}

                  {selectedFiles.length > 0 && (
                    <div
                      className="rounded-xl overflow-hidden divide-y max-h-56 overflow-y-auto"
                      style={{
                        background: 'var(--surface)',
                        border: '1px solid var(--border)',
                        borderColor: 'var(--border)',
                      }}
                    >
                      {!isUploading && selectionSummary.folderCount > 0 && (
                        <div
                          data-testid="share-queue-folder-summary"
                          className="px-3.5 py-2 text-[11px] font-mono tabular-nums"
                          style={{
                            background: 'var(--surface-alt)',
                            color: 'var(--text-secondary)',
                            borderColor: 'var(--border)',
                          }}
                        >
                          {selectionSummary.folderCount === 1
                            ? t('shareDownload.queueSummaryOneFolder', {
                                files: selectionSummary.fileCount,
                                size: formatByteCount(selectionSummary.totalBytes),
                              })
                            : t('shareDownload.queueSummaryWithFolders', {
                                files: selectionSummary.fileCount,
                                folders: selectionSummary.folderCount,
                                size: formatByteCount(selectionSummary.totalBytes),
                              })}
                        </div>
                      )}
                      {selectedFiles.map((item, idx) => {
                        const itemStatus: GuestUploadItemStatus =
                          uploadItemStatuses[idx] || (isUploading ? 'queued' : 'staged');
                        const showStatus = isUploading || uploadCanceled;
                        return (
                          <div
                            key={`${item.relativePath}-${item.file.size}-${idx}`}
                            data-testid={`share-queue-item-${itemStatus}`}
                            className={`px-3.5 py-2.5 flex items-center justify-between gap-2.5 text-xs ${
                              itemStatus === 'uploading' ? 'bg-blue-500/5 dark:bg-blue-500/10' : ''
                            }`}
                            style={{ borderColor: 'var(--border)' }}
                          >
                            <div className="min-w-0 flex items-center gap-2.5">
                              {showStatus ? (
                                itemStatus === 'completed' ? (
                                  <CheckCircle2
                                    className="w-4 h-4 shrink-0"
                                    style={{ color: 'var(--status-success-text)' }}
                                    aria-hidden="true"
                                  />
                                ) : itemStatus === 'uploading' ? (
                                  <RefreshCw
                                    className="w-4 h-4 shrink-0 animate-spin"
                                    style={{ color: 'var(--accent)' }}
                                    aria-hidden="true"
                                  />
                                ) : itemStatus === 'canceled' ? (
                                  <XCircle
                                    className="w-4 h-4 shrink-0"
                                    style={{ color: 'var(--status-danger-text)' }}
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <Clock
                                    className="w-4 h-4 shrink-0"
                                    style={{ color: 'var(--text-tertiary)' }}
                                    aria-hidden="true"
                                  />
                                )
                              ) : (
                                renderGuestFileIcon(item.file.name)
                              )}
                              <span
                                className="truncate font-medium"
                                style={{
                                  color:
                                    showStatus && itemStatus === 'queued'
                                      ? 'var(--text-secondary)'
                                      : 'var(--text-primary)',
                                }}
                                title={item.relativePath}
                              >
                                {item.relativePath}
                              </span>
                            </div>
                            <div className="flex items-center gap-2.5 shrink-0">
                              <span
                                className="font-mono text-[11px] tabular-nums"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                {formatByteCount(item.file.size)}
                              </span>
                              {showStatus && (
                                <span
                                  className="font-mono text-[11px] font-medium min-w-[4.25rem] text-end"
                                  style={{
                                    color:
                                      itemStatus === 'completed'
                                        ? 'var(--status-success-text)'
                                        : itemStatus === 'uploading'
                                          ? 'var(--accent)'
                                          : itemStatus === 'canceled'
                                            ? 'var(--status-danger-text)'
                                            : 'var(--text-tertiary)',
                                  }}
                                >
                                  {itemStatus === 'completed'
                                    ? t('shareDownload.itemStatusDone')
                                    : itemStatus === 'uploading'
                                      ? t('shareDownload.itemStatusUploading')
                                      : itemStatus === 'canceled'
                                        ? t('shareDownload.itemStatusCanceled')
                                        : t('shareDownload.itemStatusQueued')}
                                </span>
                              )}
                              {!isUploading && (
                                <CompactButton
                                  variant="icon"
                                  expandTouchTarget
                                  onClick={() => removeSelectedFile(idx)}
                                  aria-label={t('stagingQueue.removeItem', { name: item.relativePath })}
                                  className="p-1 hover:bg-black/5 dark:hover:bg-white/10"
                                  style={{ color: 'var(--text-tertiary)' }}
                                >
                                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                                </CompactButton>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {!isUploading && (
                    <button
                      type="button"
                      disabled={selectedFiles.length === 0 || isRequestingAccess}
                      onClick={handleUploadAction}
                      className="ab-btn ab-btn-primary w-full h-11 text-sm disabled:opacity-50"
                    >
                      {isRequestingAccess ? (
                        <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                      ) : (
                        <Upload className="w-4 h-4" aria-hidden="true" />
                      )}
                      <span>
                        {isRequestingAccess
                          ? t('shareDownload.sendingFiles')
                          : selectedFiles.length === 1
                            ? t('shareDownload.sendOneFile', { size: formatByteCount(totalSelectedUploadSize) })
                            : selectedFiles.length > 1
                              ? t('shareDownload.sendManyFiles', { count: selectedFiles.length, size: formatByteCount(totalSelectedUploadSize) })
                              : t('shareDownload.sendFiles')}
                      </span>
                    </button>
                  )}

                  <LiveStatusRegion
                    politeness="assertive"
                    active={Boolean(approvalFeedback)}
                    lang={getFallbackLang(locale, approvalFeedbackIsFallback)}
                    data-testid="share-receive-approval-error"
                    className="text-xs font-medium text-center"
                    style={{ color: 'var(--status-danger-text)' }}
                  >
                    {approvalFeedback}
                  </LiveStatusRegion>

                  <LiveStatusRegion
                    politeness="assertive"
                    active={Boolean(uploadError)}
                    data-testid="share-upload-error"
                    className="text-xs font-medium text-center"
                    style={{ color: 'var(--status-danger-text)' }}
                  >
                    {uploadError}
                  </LiveStatusRegion>

                  <div
                    role="status"
                    aria-live="polite"
                    aria-atomic="true"
                    className={
                      uploadDoneCount !== null || uploadCanceled
                        ? 'flex items-center justify-center gap-1.5 text-xs font-medium'
                        : 'sr-only'
                    }
                    style={
                      uploadDoneCount !== null
                        ? { color: 'var(--status-success-text)' }
                        : uploadCanceled
                          ? { color: 'var(--text-secondary)' }
                          : undefined
                    }
                    data-testid="share-upload-status"
                  >
                    {uploadDoneCount !== null ? (
                      <>
                        <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>
                          {uploadDoneCount === 1
                            ? t('shareDownload.uploadedToVaultOne')
                            : t('shareDownload.uploadedToVaultMany', { count: uploadDoneCount })}
                          {meta.singleUse ? t('shareDownload.singleUseCompletedSuffix') : ''}
                        </span>
                      </>
                    ) : uploadCanceled ? (
                      <>
                        <XCircle className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>{t('shareDownload.uploadCanceled')}</span>
                      </>
                    ) : null}
                  </div>
                </div>
              ) : isEncrypted ? (
                <EncryptedDecryptPanel
                  webCryptoReady={webCryptoReady}
                  httpsSwitchUrl={httpsSwitchUrl}
                  manualHttpsGuidance={t('shareDownload.httpsManualGuidance')}
                  passphrase={passphrase}
                  onPassphraseChange={(value) => {
                    setPassphrase(value);
                    if (decryptError) setDecryptError('');
                  }}
                  isDecrypting={decryptStage !== 'idle'}
                  decryptStage={decryptStage}
                  decryptProgress={decryptProgress}
                  errorMessage={decryptError || approvalFeedback || null}
                  errorLang={getFallbackLang(locale, !decryptError && approvalFeedbackIsFallback)}
                  onSubmit={(e) => void handleDecryptAndSave(e)}
                  testIdPrefix="share-decrypt"
                  inputSize="lg"
                  inputId="share-passphrase"
                  inputLabel={t('shareDownload.encryptedTitle')}
                  inputDisabled={decryptStage !== 'idle' || isRequestingAccess}
                  surfaceBackground="var(--surface)"
                  fallbackContainerClassName="flex flex-col gap-3 text-center"
                  fallbackCardClassName="rounded-xl p-3.5 text-start text-xs space-y-1"
                  formClassName="flex flex-col gap-3.5"
                  fallbackActions={
                    <>
                      {httpsSwitchUrl && (
                        <a
                          href={httpsSwitchUrl}
                          className="ab-btn ab-btn-success w-full h-11 text-sm"
                        >
                          <Lock className="w-4 h-4" />
                          <span>{t('shareDownload.switchToHttps')}</span>
                        </a>
                      )}

                      <button
                        type="button"
                        disabled={isRequestingAccess || isPreflighting || isSingleUseCompleted}
                        onClick={() => handleDownloadAction(null)}
                        className="text-xs font-medium hover:underline py-1 disabled:opacity-50"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {t('shareDownload.downloadEncryptedFile')}
                      </button>

                      <LiveStatusRegion
                        politeness="assertive"
                        active={Boolean(downloadError || approvalFeedback)}
                        lang={getFallbackLang(locale, !downloadError && approvalFeedbackIsFallback)}
                        data-testid="share-encrypted-fallback-error"
                        className="text-xs font-medium text-center"
                        style={{ color: 'var(--status-danger-text)' }}
                      >
                        {downloadError || approvalFeedback}
                      </LiveStatusRegion>
                    </>
                  }
                  formActions={
                    <div className={decryptStage !== 'idle' ? 'flex items-center gap-2' : undefined}>
                      {decryptStage !== 'idle' && (
                        <button
                          type="button"
                          onClick={cancelDecrypt}
                          className="ab-btn ab-btn-ghost h-11 px-4 text-sm shrink-0"
                          data-testid="share-decrypt-cancel"
                        >
                          {t('common.cancel')}
                        </button>
                      )}
                      <button
                        type="submit"
                        disabled={decryptStage !== 'idle' || isRequestingAccess || !passphrase}
                        className="ab-btn ab-btn-success w-full h-11 text-sm"
                      >
                        {decryptStage !== 'idle' || isRequestingAccess ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <LockOpen className="w-4 h-4" />
                        )}
                        <span>
                          {decryptStage === 'decrypting' || decryptStage === 'streaming_decrypt'
                            ? t('shareDownload.decrypting')
                            : decryptStage === 'downloading'
                              ? t('shareDownload.downloadingEncrypted')
                              : isRequestingAccess
                                ? t('shareDownload.waitingApproval')
                                : t('shareDownload.decryptAndDownload')}
                        </span>
                      </button>
                    </div>
                  }
                  formFooter={
                    <>
                      <p
                        className="flex items-center justify-center gap-1.5 text-xs"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        <Shield className="w-3.5 h-3.5" style={{ color: 'var(--success)' }} />
                        <span>{t('shareDownload.decryptedLocally')}</span>
                      </p>

                      <div
                        role="status"
                        aria-live="polite"
                        aria-atomic="true"
                        className={
                          downloadStarted
                            ? 'flex items-center justify-center gap-1.5 text-xs font-medium'
                            : 'sr-only'
                        }
                        style={downloadStarted ? { color: 'var(--status-success-text)' } : undefined}
                        data-testid="share-download-status"
                      >
                        {downloadStarted ? (
                          <>
                            <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>
                              {unlockedFilename
                                ? meta.singleUse
                                  ? t('shareDownload.unlockedAndSavedSingleUse', { name: unlockedFilename })
                                  : t('shareDownload.unlockedAndSaved', { name: unlockedFilename })
                                : meta.singleUse
                                  ? t('shareDownload.downloadStartedSingleUse')
                                  : t('shareDownload.downloadStarted')}
                            </span>
                          </>
                        ) : null}
                      </div>
                    </>
                  }
                />
              ) : (
                <div className="flex flex-col gap-3">
                  {!isBundle && canPreviewSingleFile && meta && (
                    <div
                      className="rounded-xl overflow-hidden"
                      style={{
                        background: 'var(--surface)',
                        border: '1px solid var(--border)',
                      }}
                      data-testid="share-inline-preview"
                    >
                      {singlePreviewKind === 'image' && !inlineImageError && (
                        <button
                          type="button"
                          onClick={() =>
                            openPreviewTarget({
                              name: meta.name,
                              size: meta.size,
                              itemIndex: null,
                            })
                          }
                          aria-label={t('fileTransfer.previewItemAria', { name: meta.name })}
                          className="group relative block w-full bg-black/[0.03] dark:bg-white/[0.03] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] focus-visible:ring-inset"
                        >
                          <img
                            src={singlePreviewUrl}
                            alt={meta.name}
                            onError={() => setInlineImageError(true)}
                            className="w-full max-h-56 object-contain mx-auto"
                          />
                          <span className="absolute bottom-2.5 end-2.5 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-black/70 text-white backdrop-blur-sm">
                            <Eye className="w-3 h-3" aria-hidden="true" />
                            <span>{t('common.preview')}</span>
                          </span>
                        </button>
                      )}

                      {singlePreviewKind === 'video' && (
                        <div className="p-2.5 flex flex-col gap-2">
                          <video
                            ref={inlineVideoRef}
                            src={singlePreviewUrl}
                            controls
                            playsInline
                            preload="metadata"
                            className="w-full max-h-56 rounded-lg bg-black"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              openPreviewTarget({
                                name: meta.name,
                                size: meta.size,
                                itemIndex: null,
                              })
                            }
                            aria-label={t('fileTransfer.previewItemAria', { name: meta.name })}
                            className="ab-btn ab-btn-ghost w-full h-8 text-xs"
                          >
                            <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>{t('common.preview')}</span>
                          </button>
                        </div>
                      )}

                      {singlePreviewKind === 'audio' && (
                        <div className="p-3 flex flex-col gap-2.5">
                          <audio
                            ref={inlineAudioRef}
                            src={singlePreviewUrl}
                            controls
                            preload="metadata"
                            className="w-full"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              openPreviewTarget({
                                name: meta.name,
                                size: meta.size,
                                itemIndex: null,
                              })
                            }
                            aria-label={t('fileTransfer.previewItemAria', { name: meta.name })}
                            className="ab-btn ab-btn-ghost w-full h-8 text-xs"
                          >
                            <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>{t('common.preview')}</span>
                          </button>
                        </div>
                      )}

                      {isInlineTxtFile && (
                        <div className="flex flex-col">
                          <div
                            className="px-3 py-2 flex items-center justify-between gap-2"
                            style={{
                              background: 'var(--surface-alt)',
                              borderBottom: '1px solid var(--border)',
                            }}
                          >
                            <div className="flex items-center gap-1.5 min-w-0">
                              <FileText
                                className="w-3.5 h-3.5 shrink-0"
                                style={{ color: 'var(--accent)' }}
                                aria-hidden="true"
                              />
                              <span
                                className="text-[11px] font-semibold truncate"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                {t('shareDownload.textPreview')}
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                type="button"
                                disabled={inlineTextLoading || inlineTextContent === null}
                                onClick={() => void handleCopyInlineText()}
                                data-testid="share-inline-copy-text"
                                className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] disabled:opacity-50"
                                style={{ background: 'var(--surface)' }}
                              >
                                {inlineTextCopied ? (
                                  <>
                                    <Check className="w-3 h-3 text-emerald-500" aria-hidden="true" />
                                    <span>{t('common.copied')}</span>
                                  </>
                                ) : (
                                  <>
                                    <Copy className="w-3 h-3" aria-hidden="true" />
                                    <span>{t('shareDownload.copyText')}</span>
                                  </>
                                )}
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  setPreviewTarget({
                                    name: meta.name,
                                    size: meta.size,
                                    itemIndex: null,
                                  })
                                }
                                aria-label={t('fileTransfer.previewItemAria', { name: meta.name })}
                                className="ab-btn ab-btn-ghost h-7 w-7 p-0 justify-center"
                                style={{ background: 'var(--surface)' }}
                                title={t('common.preview')}
                              >
                                <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                              </button>
                            </div>
                          </div>
                          {inlineTextLoading ? (
                            <div
                              className="px-3 py-6 flex items-center justify-center gap-2 text-xs"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                              <span>{t('common.loading')}</span>
                            </div>
                          ) : inlineTextError ? (
                            <div className="px-3 py-4 flex items-center justify-between gap-2 text-xs">
                              <span style={{ color: 'var(--text-secondary)' }}>{inlineTextError}</span>
                              <button
                                type="button"
                                onClick={() =>
                                  setPreviewTarget({
                                    name: meta.name,
                                    size: meta.size,
                                    itemIndex: null,
                                  })
                                }
                                className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] shrink-0"
                              >
                                <Eye className="w-3 h-3" aria-hidden="true" />
                                <span>{t('common.preview')}</span>
                              </button>
                            </div>
                          ) : (
                            <pre
                              tabIndex={0}
                              role="region"
                              aria-label={t('shareDownload.textPreviewRegionAria', { name: meta.name })}
                              data-testid="share-inline-text-content"
                              className="p-3 text-xs font-mono leading-relaxed whitespace-pre-wrap break-words max-h-56 overflow-y-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] focus-visible:ring-inset"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              {inlineTextContent}
                            </pre>
                          )}
                        </div>
                      )}

                      {(singlePreviewKind === 'pdf' ||
                        (singlePreviewKind === 'code' && !isInlineTxtFile) ||
                        (singlePreviewKind === 'image' && inlineImageError)) && (
                        <button
                          type="button"
                          onClick={() =>
                            openPreviewTarget({
                              name: meta.name,
                              size: meta.size,
                              itemIndex: null,
                            })
                          }
                          aria-label={t('fileTransfer.previewItemAria', { name: meta.name })}
                          className="ab-btn ab-btn-ghost w-full h-10 text-xs rounded-none border-0"
                        >
                          <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>{t('common.preview')}</span>
                        </button>
                      )}
                    </div>
                  )}

                  {!isBundle && meta && meta.isDirectory && verified && (
                    <ShareFolderBrowser
                      token={token}
                      itemIndex={null}
                      rootName={meta.name}
                      mode={meta.mode}
                      verified={verified}
                      accessToken={accessToken}
                      currentPath={folderPathsByScope.root ?? ''}
                      onNavigatePath={(nextPath) => handleNavigateFolderPath(null, nextPath)}
                      expandedEncryptPath={
                        expandedFolderEncryptTarget?.itemIndex === null
                          ? expandedFolderEncryptTarget.path
                          : null
                      }
                      onExpandEncryptPath={(entryPath) => handleExpandFolderEncrypt(null, entryPath)}
                      onDismissEncrypt={handleDismissFolderEncrypt}
                      autoAccept={meta.autoAccept}
                      singleUse={meta.singleUse}
                      maxDownloads={meta.maxDownloads}
                      isRequestingAccess={isRequestingAccess}
                      isPreflighting={isPreflighting}
                      isSingleUseCompleted={isSingleUseCompleted}
                      webCryptoReady={webCryptoReady}
                      httpsSwitchUrl={httpsSwitchUrl}
                      httpsManualGuidance={t('shareDownload.httpsManualGuidance')}
                      passphrase={passphrase}
                      onPassphraseChange={setPassphrase}
                      decryptStage={decryptStage}
                      decryptProgress={decryptProgress}
                      decryptError={decryptError}
                      onClearDecryptError={() => setDecryptError('')}
                      decryptingItemIndex={decryptingItemIndex}
                      decryptingSubPath={decryptingSubPath}
                      unlockedEntries={unlockedFolderEntries}
                      onCancelDecrypt={cancelDecrypt}
                      onPreviewEntry={(entry) =>
                        openPreviewTarget({
                          name: entry.name,
                          size: entry.size,
                          itemIndex: null,
                          subPath: entry.path,
                        })
                      }
                      onDownloadEntry={(entry) =>
                        handleDownloadAction(null, {
                          path: entry.path,
                          name: entry.name,
                          size: entry.size,
                        })
                      }
                      onDecryptEntry={(e, entry) => void handleDecryptFolderEntry(e, null, entry)}
                      onUnauthorized={handleFolderUnauthorized}
                      onLinkInactive={handleFolderLinkInactive}
                      t={t}
                    />
                  )}

                  {isBundle && hasEncryptedBundleItems && !webCryptoReady && (
                    <div
                      className="rounded-xl p-3.5 text-xs space-y-2.5"
                      style={{
                        background: 'var(--surface)',
                        border: '1px solid var(--border)',
                      }}
                      data-testid="share-bundle-https-prompt"
                    >
                      <div className="space-y-1">
                        <p className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                          {t('shareDownload.webCryptoRequired')}
                        </p>
                        <p style={{ color: 'var(--text-secondary)' }}>
                          {httpsRecoveryMode === 'switch'
                            ? t('shareDownload.switchToHttps')
                            : t('shareDownload.httpsManualGuidance')}
                        </p>
                      </div>
                      {httpsSwitchUrl && (
                        <a
                          href={httpsSwitchUrl}
                          className="ab-btn ab-btn-success w-full h-10 text-xs"
                          data-testid="share-bundle-https-switch"
                        >
                          <Lock className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>{t('shareDownload.switchToHttps')}</span>
                        </a>
                      )}
                    </div>
                  )}

                  {isBundle && (
                    <div
                      className={`rounded-xl overflow-hidden divide-y ${
                        hasEncryptedBundleItems || expandedBundleFolderIndex !== null
                          ? 'max-h-[32rem]'
                          : 'max-h-60'
                      } overflow-y-auto`}
                      style={{
                        background: 'var(--surface)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      {meta.items.map((item) => {
                        const itemIsEncrypted = !item.isDirectory && isEncryptedPayloadFilename(item.name);
                        const displayItemName = itemIsEncrypted
                          ? stripEncryptedExtension(item.name)
                          : item.name;
                        const isExpanded =
                          itemIsEncrypted && webCryptoReady && expandedEncryptItemIndex === item.index;
                        const isFolderExpanded =
                          item.isDirectory && verified && expandedBundleFolderIndex === item.index;
                        const isThisItemDecrypting =
                          decryptingItemIndex === item.index &&
                          decryptingSubPath === null &&
                          decryptStage !== 'idle';
                        const isItemUnlocked = Boolean(unlockedBundleItems[item.index]);
                        const itemCanPreview = canPreviewSharedItem({
                          mode: meta.mode,
                          verified,
                          autoAccept: meta.autoAccept,
                          singleUse: meta.singleUse,
                          maxDownloads: meta.maxDownloads,
                          isDirectory: item.isDirectory,
                          name: item.name,
                        });
                        return (
                          <div
                            key={item.index}
                            className="px-3.5 py-2.5"
                            style={{ borderColor: 'var(--border)' }}
                            data-testid={`share-bundle-item-${item.index}`}
                          >
                            <div className="flex items-center justify-between gap-3">
                              <div className="min-w-0 flex items-center gap-2.5">
                                {item.isDirectory ? (
                                  <FolderArchive className="w-4 h-4 text-amber-500 shrink-0" aria-hidden="true" />
                                ) : (
                                  renderGuestFileIcon(displayItemName)
                                )}
                                <div className="min-w-0">
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <span
                                      className="text-xs font-medium truncate"
                                      style={{ color: 'var(--text-primary)' }}
                                    >
                                      {displayItemName}
                                    </span>
                                    {itemIsEncrypted && (
                                      <span
                                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold shrink-0"
                                        style={{
                                          background: 'rgba(16, 185, 129, 0.12)',
                                          border: '1px solid rgba(16, 185, 129, 0.28)',
                                          color: 'var(--status-success-text)',
                                        }}
                                        data-testid={`share-bundle-encrypted-badge-${item.index}`}
                                      >
                                        {isItemUnlocked ? (
                                          <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                                        ) : (
                                          <Lock className="w-3 h-3" aria-hidden="true" />
                                        )}
                                        <span>{t('shareDownload.encryptedItemBadge')}</span>
                                      </span>
                                    )}
                                  </div>
                                  <div className="text-[11px] font-mono tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
                                    {item.isDirectory && item.fileCount !== null ? (
                                      <DeferredEnglishText>{item.fileCount} items · </DeferredEnglishText>
                                    ) : (
                                      ''
                                    )}
                                    {formatByteCount(item.size)}
                                  </div>
                                </div>
                              </div>
                              <div className="flex items-center gap-1.5 shrink-0">
                                {item.isDirectory && verified && (
                                  <button
                                    type="button"
                                    aria-expanded={isFolderExpanded}
                                    aria-label={
                                      isFolderExpanded
                                        ? t('shareDownload.hideFolderAria', { name: item.name })
                                        : t('shareDownload.browseFolderAria', { name: item.name })
                                    }
                                    onClick={() => {
                                      if (expandedBundleFolderIndex === item.index) {
                                        if (expandedFolderEncryptTarget?.itemIndex === item.index) {
                                          handleDismissFolderEncrypt();
                                        }
                                        setExpandedBundleFolderIndex(null);
                                      } else {
                                        setExpandedBundleFolderIndex(item.index);
                                      }
                                    }}
                                    className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] shrink-0"
                                    data-testid={`share-bundle-browse-${item.index}`}
                                  >
                                    <FolderOpen className="w-3 h-3" aria-hidden="true" />
                                    <span>
                                      {isFolderExpanded
                                        ? t('shareDownload.hideFolder')
                                        : t('shareDownload.browseFolder')}
                                    </span>
                                  </button>
                                )}
                                {itemCanPreview && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      openPreviewTarget({
                                        name: item.name,
                                        size: item.size,
                                        itemIndex: item.index,
                                      })
                                    }
                                    className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] shrink-0"
                                    aria-label={t('fileTransfer.previewItemAria', { name: item.name })}
                                    data-testid={`share-bundle-preview-${item.index}`}
                                  >
                                    <Eye className="w-3 h-3" aria-hidden="true" />
                                    <span>{t('common.preview')}</span>
                                  </button>
                                )}
                                {itemIsEncrypted ? (
                                  !isExpanded && (
                                    <button
                                      type="button"
                                      disabled={
                                        !webCryptoReady ||
                                        decryptStage !== 'idle' ||
                                        isRequestingAccess ||
                                        isSingleUseCompleted
                                      }
                                      onClick={() => {
                                        if (expandedFolderEncryptTarget !== null) {
                                          setPassphrase('');
                                        }
                                        setExpandedEncryptItemIndex(item.index);
                                        setExpandedFolderEncryptTarget(null);
                                        setDecryptError('');
                                        setApprovalFeedback('');
                                      }}
                                      className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] shrink-0"
                                      aria-label={t('shareDownload.unlockItemAria', { name: displayItemName })}
                                      data-testid={`share-bundle-unlock-${item.index}`}
                                    >
                                      <LockOpen className="w-3 h-3" aria-hidden="true" />
                                      <span>{t('shareDownload.unlock')}</span>
                                    </button>
                                  )
                                ) : (
                                  <button
                                    type="button"
                                    disabled={isRequestingAccess || isPreflighting || isSingleUseCompleted}
                                    onClick={() => handleDownloadAction(item.index)}
                                    className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] shrink-0"
                                    aria-label={
                                      item.isDirectory
                                        ? t('shareDownload.downloadZipItemAria', { name: item.name })
                                        : t('shareDownload.downloadItemAria', { name: item.name })
                                    }
                                  >
                                    <Download className="w-3 h-3" aria-hidden="true" />
                                    <span>
                                      {item.isDirectory
                                        ? t('fileTransfer.downloadZip')
                                        : t('shareDownload.downloadNow')}
                                    </span>
                                  </button>
                                )}
                              </div>
                            </div>

                            {isFolderExpanded && (
                              <ShareFolderBrowser
                                compact
                                token={token}
                                itemIndex={item.index}
                                rootName={item.name}
                                mode={meta.mode}
                                verified={verified}
                                accessToken={accessToken}
                                currentPath={folderPathsByScope[String(item.index)] ?? ''}
                                onNavigatePath={(nextPath) =>
                                  handleNavigateFolderPath(item.index, nextPath)
                                }
                                expandedEncryptPath={
                                  expandedFolderEncryptTarget?.itemIndex === item.index
                                    ? expandedFolderEncryptTarget.path
                                    : null
                                }
                                onExpandEncryptPath={(entryPath) =>
                                  handleExpandFolderEncrypt(item.index, entryPath)
                                }
                                onDismissEncrypt={handleDismissFolderEncrypt}
                                autoAccept={meta.autoAccept}
                                singleUse={meta.singleUse}
                                maxDownloads={meta.maxDownloads}
                                isRequestingAccess={isRequestingAccess}
                                isPreflighting={isPreflighting}
                                isSingleUseCompleted={isSingleUseCompleted}
                                webCryptoReady={webCryptoReady}
                                httpsSwitchUrl={httpsSwitchUrl}
                                httpsManualGuidance={t('shareDownload.httpsManualGuidance')}
                                passphrase={passphrase}
                                onPassphraseChange={setPassphrase}
                                decryptStage={decryptStage}
                                decryptProgress={decryptProgress}
                                decryptError={decryptError}
                                onClearDecryptError={() => setDecryptError('')}
                                decryptingItemIndex={decryptingItemIndex}
                                decryptingSubPath={decryptingSubPath}
                                unlockedEntries={unlockedFolderEntries}
                                onCancelDecrypt={cancelDecrypt}
                                onPreviewEntry={(entry) =>
                                  openPreviewTarget({
                                    name: entry.name,
                                    size: entry.size,
                                    itemIndex: item.index,
                                    subPath: entry.path,
                                  })
                                }
                                onDownloadEntry={(entry) =>
                                  handleDownloadAction(item.index, {
                                    path: entry.path,
                                    name: entry.name,
                                    size: entry.size,
                                  })
                                }
                                onDecryptEntry={(e, entry) =>
                                  void handleDecryptFolderEntry(e, item, entry)
                                }
                                onUnauthorized={handleFolderUnauthorized}
                                onLinkInactive={handleFolderLinkInactive}
                                t={t}
                              />
                            )}

                            {isExpanded && (
                              <EncryptedDecryptPanel
                                layout="compact"
                                webCryptoReady={webCryptoReady}
                                httpsSwitchUrl={httpsSwitchUrl}
                                manualHttpsGuidance={t('shareDownload.httpsManualGuidance')}
                                passphrase={passphrase}
                                onPassphraseChange={(value) => {
                                  setPassphrase(value);
                                  if (decryptError) setDecryptError('');
                                }}
                                isDecrypting={isThisItemDecrypting}
                                decryptStage={decryptStage}
                                decryptProgress={decryptProgress}
                                errorMessage={decryptError || null}
                                onSubmit={(e) => void handleDecryptBundleItem(e, item)}
                                testIdPrefix={`share-bundle-decrypt-${item.index}`}
                                formTestId={`share-bundle-decrypt-form-${item.index}`}
                                inputId={`share-bundle-passphrase-${item.index}`}
                                inputTestId={`share-bundle-passphrase-${item.index}`}
                                inputPlaceholder={t('shareDownload.bundlePassphrasePlaceholder')}
                                inputAriaLabel={t('shareDownload.bundlePassphrasePlaceholder')}
                                inputSize="md"
                                inputDisabled={decryptStage !== 'idle' || isRequestingAccess}
                                progressBarTestId={`share-bundle-decrypt-progressbar-${item.index}`}
                                errorTestId={`share-bundle-decrypt-error-${item.index}`}
                                decryptingStageLabel={t('shareDownload.decrypting')}
                                downloadingStageLabel={t('shareDownload.downloadingEncrypted')}
                                surfaceBackground="var(--surface-alt)"
                                formClassName="mt-2.5 flex flex-col gap-2"
                                onDismiss={() => {
                                  setExpandedEncryptItemIndex(null);
                                  setDecryptError('');
                                  setApprovalFeedback('');
                                }}
                                dismissDisabled={isRequestingAccess}
                                dismissTestId={`share-bundle-decrypt-cancel-${item.index}`}
                                formActions={
                                  <>
                                    {isThisItemDecrypting && (
                                      <button
                                        type="button"
                                        onClick={cancelDecrypt}
                                        className="ab-btn ab-btn-ghost h-9 px-3 text-xs whitespace-nowrap shrink-0"
                                        data-testid={`share-bundle-decrypt-cancel-${item.index}`}
                                      >
                                        {t('common.cancel')}
                                      </button>
                                    )}
                                    <button
                                      type="submit"
                                      disabled={
                                        decryptStage !== 'idle' ||
                                        isRequestingAccess ||
                                        !passphrase ||
                                        isSingleUseCompleted
                                      }
                                      className="ab-btn ab-btn-success h-9 px-3.5 text-xs whitespace-nowrap shrink-0"
                                      data-testid={`share-bundle-unlock-submit-${item.index}`}
                                    >
                                      {isThisItemDecrypting || isRequestingAccess ? (
                                        <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                                      ) : (
                                        <LockOpen className="w-3.5 h-3.5" aria-hidden="true" />
                                      )}
                                      <span>
                                        {isThisItemDecrypting
                                          ? decryptStage === 'decrypting' || decryptStage === 'streaming_decrypt'
                                            ? t('shareDownload.decrypting')
                                            : t('shareDownload.downloadingEncrypted')
                                          : isRequestingAccess
                                            ? t('shareDownload.waitingApproval')
                                            : t('shareDownload.unlockAndSave')}
                                      </span>
                                    </button>
                                  </>
                                }
                              />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {isBundle && hasEncryptedBundleItems ? (
                    <div className="flex flex-col gap-2.5 pt-1">
                      <div
                        className="rounded-xl px-3.5 py-3 flex items-start gap-2.5 text-xs leading-relaxed"
                        style={{
                          background: 'var(--surface)',
                          border: '1px solid var(--border)',
                          color: 'var(--text-secondary)',
                        }}
                        data-testid="share-encrypted-bundle-notice"
                      >
                        <Shield
                          className="w-4 h-4 shrink-0 mt-0.5"
                          style={{ color: 'var(--status-success-text)' }}
                          aria-hidden="true"
                        />
                        <span>{t('shareDownload.encryptedBundleBanner')}</span>
                      </div>

                      <div className="text-center">
                        <button
                          type="button"
                          disabled={isRequestingAccess || isPreflighting || isSingleUseCompleted}
                          onClick={() => handleDownloadAction(null)}
                          className="text-xs font-medium underline underline-offset-4 py-1.5 px-2 rounded-md hover:opacity-80 transition-opacity disabled:opacity-50"
                          style={{ color: 'var(--text-secondary)' }}
                          data-testid="share-download-raw-archive"
                        >
                          {t('shareDownload.downloadRawEncryptedArchive')}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={isRequestingAccess || isPreflighting || isSingleUseCompleted}
                      onClick={() => handleDownloadAction(null)}
                      className="ab-btn ab-btn-primary w-full h-11 text-sm"
                    >
                      {isRequestingAccess || isPreflighting ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : isSingleUseCompleted ? (
                        <CheckCircle2 className="w-4 h-4" />
                      ) : (
                        <Download className="w-4 h-4" />
                      )}
                      <span>
                        {isPreflighting
                          ? t('common.loading')
                          : isSingleUseCompleted
                            ? t('shareDownload.downloadStarted')
                            : isBundle
                              ? t('shareDownload.downloadAll')
                              : meta.isDirectory
                                ? t('fileTransfer.downloadZip')
                                : t('shareDownload.downloadNow')}
                      </span>
                    </button>
                  )}

                  <LiveStatusRegion
                    politeness="assertive"
                    active={Boolean(downloadError || approvalFeedback)}
                    lang={getFallbackLang(locale, !downloadError && approvalFeedbackIsFallback)}
                    data-testid="share-download-error"
                    className="text-xs font-medium text-center"
                    style={{ color: 'var(--status-danger-text)' }}
                  >
                    {downloadError || approvalFeedback}
                  </LiveStatusRegion>

                  <div
                    role="status"
                    aria-live="polite"
                    aria-atomic="true"
                    className={
                      downloadStarted
                        ? 'flex items-center justify-center gap-1.5 text-xs font-medium'
                        : 'sr-only'
                    }
                    style={downloadStarted ? { color: 'var(--status-success-text)' } : undefined}
                    data-testid="share-download-status"
                  >
                    {downloadStarted ? (
                      <>
                        <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>
                          {unlockedFilename && unlockedFilename === downloadStarted
                            ? meta.singleUse
                              ? t('shareDownload.unlockedAndSavedSingleUse', { name: unlockedFilename })
                              : t('shareDownload.unlockedAndSaved', { name: unlockedFilename })
                            : meta.singleUse
                              ? t('shareDownload.downloadStartedSingleUse')
                              : t('shareDownload.downloadStartedWithName', { name: downloadStarted })}
                        </span>
                      </>
                    ) : null}
                  </div>
                </div>
              )}
            </div>
          </>
        ) : null}
      </main>

      <p className="mt-5 text-[11px] text-center" style={{ color: 'var(--text-tertiary)' }}>
        {isReceiveMode
          ? t('shareDownload.footerDirectLanReceive')
          : t('shareDownload.footerDirectLanSend')}
      </p>

      <LazyMotion features={loadMotionFeatures} strict>
        <AccessibleModal
          isOpen={isApprovalOverlayOpen}
          onClose={pendingApproval ? handleCancelPendingApproval : undefined}
          dismissible={Boolean(pendingApproval)}
          role="dialog"
          ariaLabelledBy={approvalOverlayTitleId}
          ariaDescribedBy={approvalOverlayDescId}
          focusTransitionKey={
            approvedDecrypt
              ? `approved:${approvedDecrypt.approvalToken}`
              : pendingApproval
                ? `pending:${pendingApproval.requestId}`
                : 'closed'
          }
          fallbackReturnFocusTarget={() =>
            approvalReturnFocusRef.current &&
            approvalReturnFocusRef.current.isConnected &&
            !approvalReturnFocusRef.current.hasAttribute('disabled')
              ? approvalReturnFocusRef.current
              : shareContentContainerRef.current
          }
          wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 overflow-x-hidden overflow-y-auto"
          className="w-full max-w-sm p-6"
        >
          <div data-testid="share-approval-overlay">
            {pendingApproval ? (
              <div className="py-2 flex flex-col items-center text-center gap-3">
                <div
                  data-testid="share-pending-approval-status"
                  className="flex flex-col items-center text-center gap-3"
                >
                  <Loader2 className="w-7 h-7 animate-spin text-blue-500" aria-hidden="true" />
                  <div className="space-y-1">
                    <p
                      id={approvalOverlayTitleId}
                      className="text-sm font-semibold"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {t('shareDownload.waitingApproval')}
                    </p>
                    <p
                      id={approvalOverlayDescId}
                      className="text-xs break-words"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {pendingApproval.action === 'upload'
                        ? t('shareDownload.uploadingLabel', { target: pendingApproval.label })
                        : t('shareDownload.downloadingLabel', { target: pendingApproval.label })}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleCancelPendingApproval}
                  className="ab-btn ab-btn-ghost h-9 px-4 text-xs mt-1"
                  data-testid="share-pending-approval-cancel"
                >
                  {t('common.cancel')}
                </button>
              </div>
            ) : approvedDecrypt ? (
              <div className="py-1 flex flex-col items-center text-center gap-3.5">
                <div
                  role="status"
                  aria-live="polite"
                  data-testid="share-approved-decrypt-status"
                  className="flex flex-col items-center text-center gap-2.5"
                >
                  <CheckCircle2
                    className="w-7 h-7"
                    style={{ color: 'var(--status-success-text)' }}
                    aria-hidden="true"
                  />
                  <div className="space-y-1">
                    <p
                      id={approvalOverlayTitleId}
                      className="text-sm font-semibold"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {t('shareDownload.approvalReadyTitle')}
                    </p>
                    <p
                      id={approvalOverlayDescId}
                      className="text-xs break-words"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {t('shareDownload.approvalReadyDesc', { target: approvedDecrypt.label })}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  data-testid="share-approved-decrypt-btn"
                  onClick={() => void handleConfirmApprovedDecrypt()}
                  className="ab-btn ab-btn-success w-full h-11 text-sm"
                >
                  <LockOpen className="w-4 h-4" aria-hidden="true" />
                  <span>{t('shareDownload.saveDecryptedFile')}</span>
                </button>
              </div>
            ) : null}
          </div>
        </AccessibleModal>

        <AccessibleModal
          isOpen={Boolean(activePreviewTarget)}
          onClose={() => setPreviewTarget(null)}
          role="dialog"
          ariaLabelledBy={previewTitleId}
          barePanel
          wrapperClassName="fixed inset-0 z-50 flex flex-col items-center justify-center p-3 sm:p-6"
          backdropClassName="!bg-black/85 !backdrop-blur-2xl"
          className="w-full h-full flex flex-col items-center justify-center"
          panelInitial={{ opacity: 0 }}
          panelAnimate={{ opacity: 1 }}
          panelExit={{ opacity: 0 }}
          panelTransition={AB_MODAL_PANEL_TRANSITION}
          backdropTransition={AB_MODAL_BACKDROP_TRANSITION}
        >
          {activePreviewTarget && (
            <>
              <m.div
                initial={{ opacity: 0, y: -10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -10 }}
                onClick={(e) => e.stopPropagation()}
                className="w-full max-w-5xl flex flex-col gap-2 px-4 py-3 mb-3 rounded-2xl bg-[#121621]/90 border border-white/10 text-white shadow-2xl"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-9 h-9 rounded-xl bg-white/10 flex items-center justify-center shrink-0 text-[#60A5FA]">
                      {previewKind === 'image' && <ImageIcon className="w-4 h-4" />}
                      {previewKind === 'video' && <Film className="w-4 h-4" />}
                      {previewKind === 'audio' && <Music className="w-4 h-4" />}
                      {previewKind === 'code' && <FileCode2 className="w-4 h-4" />}
                      {(previewKind === 'pdf' || previewKind === 'unknown') && <FileText className="w-4 h-4" />}
                    </div>
                    <div className="min-w-0">
                      <p id={previewTitleId} className="font-display text-xs sm:text-sm font-bold truncate text-white">
                        {activePreviewTarget.name}
                      </p>
                      <p className="font-mono text-[10px] text-slate-400">
                        {formatByteCount(activePreviewTarget.size)}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {previewKind === 'image' && (
                      <button
                        type="button"
                        onClick={() => setPreviewZoomed((z) => !z)}
                        aria-pressed={previewZoomed}
                        aria-label={
                          previewZoomed
                            ? `${t('filePreview.zoomOut')} ${activePreviewTarget.name}`
                            : `${t('filePreview.zoomIn')} ${activePreviewTarget.name}`
                        }
                        className="apple-press p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] focus-visible:ring-offset-2 focus-visible:ring-offset-[#121621]"
                        title={previewZoomed ? t('filePreview.resetZoom') : t('filePreview.zoomIn')}
                      >
                        {previewZoomed ? <ZoomOut className="w-4 h-4" /> : <ZoomIn className="w-4 h-4" />}
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={isRequestingAccess || isPreflighting || isSingleUseCompleted}
                      aria-busy={isRequestingAccess || isPreflighting || undefined}
                      onClick={() =>
                        handleDownloadAction(
                          activePreviewTarget.itemIndex,
                          activePreviewTarget.subPath
                            ? {
                                path: activePreviewTarget.subPath,
                                name: activePreviewTarget.name,
                                size: activePreviewTarget.size,
                              }
                            : null
                        )
                      }
                      data-testid="share-preview-download-btn"
                      className="apple-press flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-[#F8FAFC] hover:bg-[#E2E8F0] text-[#0B0D11] text-xs font-semibold transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                    >
                      {isRequestingAccess || isPreflighting ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                      ) : isSingleUseCompleted ? (
                        <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                      ) : (
                        <Download className="w-3.5 h-3.5" aria-hidden="true" />
                      )}
                      <span>
                        {isPreflighting
                          ? t('common.loading')
                          : isSingleUseCompleted
                            ? t('shareDownload.downloadStarted')
                            : t('filePreview.download')}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setPreviewTarget(null)}
                      className="apple-press p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white transition-colors"
                      aria-label={t('common.close')}
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                <LiveStatusRegion
                  politeness="assertive"
                  active={Boolean(downloadError || approvalFeedback)}
                  lang={getFallbackLang(locale, !downloadError && approvalFeedbackIsFallback)}
                  data-testid="share-preview-download-error"
                  className="flex items-center gap-2 rounded-xl bg-red-500/15 border border-red-400/30 px-3 py-2 text-xs font-medium text-red-200"
                >
                  <XCircle className="w-3.5 h-3.5 shrink-0 text-red-300" aria-hidden="true" />
                  <span>{downloadError || approvalFeedback}</span>
                </LiveStatusRegion>

                <LiveStatusRegion
                  politeness="polite"
                  active={Boolean(downloadStarted)}
                  data-testid="share-preview-download-status"
                  className="flex items-center gap-2 rounded-xl bg-emerald-500/15 border border-emerald-400/30 px-3 py-2 text-xs font-medium text-emerald-200"
                >
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-emerald-300" aria-hidden="true" />
                  <span>
                    {meta?.singleUse
                      ? t('shareDownload.downloadStartedSingleUse')
                      : t('shareDownload.downloadStartedWithName', { name: downloadStarted ?? '' })}
                  </span>
                </LiveStatusRegion>
              </m.div>

              <div
                onClick={(e) => e.stopPropagation()}
                className="relative w-full max-w-5xl flex-1 min-h-0 flex items-center justify-center"
              >
                <m.div
                  key={previewKey || activePreviewTarget.name}
                  initial={{ opacity: 0, scale: 0.97 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.97 }}
                  transition={{ duration: 0.2 }}
                  className="ab-preview-dark w-full h-full max-h-[82vh] flex items-center justify-center rounded-3xl overflow-hidden bg-[#0B0E14] border border-white/10 shadow-2xl"
                >
                  <MediaPreviewSurface
                    kind={previewKind}
                    fileName={activePreviewTarget.name}
                    mediaUrl={previewMediaUrl}
                    zoomed={previewZoomed}
                    onToggleZoom={() => setPreviewZoomed((z) => !z)}
                    onDownload={() =>
                      handleDownloadAction(
                        activePreviewTarget.itemIndex,
                        activePreviewTarget.subPath
                          ? {
                              path: activePreviewTarget.subPath,
                              name: activePreviewTarget.name,
                              size: activePreviewTarget.size,
                            }
                          : null
                      )
                    }
                    codeLoading={previewCodeLoading}
                    codeError={previewCodeError}
                    codeContent={previewCodeContent}
                    onRetryCode={handleRetryPreviewCode}
                    surfaceTone="dark"
                  />
                </m.div>
              </div>
            </>
          )}
        </AccessibleModal>
      </LazyMotion>
    </div>
  );
};
