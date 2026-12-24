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
import { useStatusAnnouncement } from '../hooks/useStatusAnnouncement';
import { useTranslation } from '../i18n';
import { AirBridgeEmblem } from './AirBridgeLogo';
import { AccessibleModal } from './AccessibleModal';
import { CompactButton } from './CompactButton';
import { MediaPreviewSurface } from './MediaPreviewSurface';
import { PassphraseInput } from './PassphraseInput';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ProgressBar } from './ProgressBar';
import { serverUrl } from '../utils/serverUrl';
import { copyToClipboard } from '../utils/clipboard';
import { formatByteCount } from '../utils/formatDuration';
import { classifyVaultFile } from '../utils/fileClassification';
import { fetchBoundedTextPreview, getPreviewKind } from '../utils/filePreview';
import {
  canPreviewSharedItem,
  extractAndStripSharePinFromUrl,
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
import {
  DECRYPT_FETCH_ABORT,
  useEncryptedFileDecrypt,
} from '../hooks/useEncryptedFileDecrypt';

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
}

type ShareErrorStatus = 'not_found' | 'revoked' | 'expired' | 'exhausted' | 'unavailable' | 'error';

interface PendingApprovalState {
  requestId: string;
  action: 'download' | 'upload';
  itemIndex: number | null;
  label: string;
}

interface ShareDownloadPageProps {
  token: string;
}

interface SharePreviewTarget {
  name: string;
  size: number;
  itemIndex: number | null;
}

const loadMotionFeatures = () => import('../motionFeatures').then((mod) => mod.default);

function getFileExtensionLabel(name: string, isDirectory: boolean): string {
  if (isDirectory) return 'FOLDER ZIP';
  const dot = name.lastIndexOf('.');
  if (dot > 0 && dot < name.length - 1) {
    return name.slice(dot + 1).toUpperCase().slice(0, 8);
  }
  return 'FILE';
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
  const { t, formatDuration } = useTranslation();
  const previewTitleId = useId();

  const formatExpiry = (expiresAtMs: number, currentMs: number): string => {
    const diffMs = expiresAtMs - currentMs;
    if (diffMs <= 0) return t('shareDownload.expired');
    return t('shareDownload.expiresIn', { duration: formatDuration(Math.ceil(diffMs / 1000)) });
  };

  const [meta, setMeta] = useState<ShareMeta | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorState, setErrorState] = useState<{
    status: ShareErrorStatus;
    message: string;
    mode?: ShareLinkMode;
  } | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [pinInput, setPinInput] = useState('');
  const [verifyingPin, setVerifyingPin] = useState(false);
  const [pinError, setPinError] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [verified, setVerified] = useState(false);
  const [downloadStarted, setDownloadStarted] = useState<string | null>(null);
  const [unlockedFilename, setUnlockedFilename] = useState('');
  const [isPreflighting, setIsPreflighting] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  const {
    passphrase,
    setPassphrase,
    decryptStage,
    decryptProgress,
    decryptError,
    setDecryptError,
    webCryptoReady,
    httpsSwitchUrl,
    hasCachedCiphertext,
    decryptAndSave,
  } = useEncryptedFileDecrypt({
    httpsPort: meta?.httpsPort,
    resetKey: token,
  });

  const [pendingApproval, setPendingApproval] = useState<PendingApprovalState | null>(null);
  const [approvalFeedback, setApprovalFeedback] = useState('');
  const [isRequestingAccess, setIsRequestingAccess] = useState(false);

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
      videoEl.pause();
    }
    const audioEl = inlineAudioRef.current;
    if (audioEl && !audioEl.paused) {
      audioEl.pause();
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
    setDownloadError('');
    setPinError('');
    setAccessToken('');
    setVerified(false);
    setPendingApproval(null);
    setApprovalFeedback('');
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
    return () => {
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
            const errorMessage =
              errBody.error || (res.status === 404 ? 'Share link not found' : 'This share link is no longer active');
            setMeta(null);
            setErrorState({
              status,
              message: errorMessage,
              mode: resolveShareErrorMode(errBody.mode, null, errorMessage),
            });
          }
          return;
        }
        const data = (await res.json()) as ShareMeta;
        if (cancelled) return;

        setMeta(data);
        setErrorState(null);
        setNowMs(Date.now());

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
              const errorMessage = verifyData.error || 'This share link is no longer active';
              setMeta(null);
              setErrorState({
                status: (verifyData.status as ShareErrorStatus) || 'expired',
                message: errorMessage,
                mode: resolveShareErrorMode(verifyData.mode, data.mode, errorMessage),
              });
              return;
            }

            if (verifyRes.ok && verifyData.verified) {
              if (typeof verifyData.accessToken === 'string') {
                setAccessToken(verifyData.accessToken);
              }
              setVerified(true);
              setPinError('');
            } else if (verifyRes.status === 429) {
              setPinError(verifyData.error || 'Too many failed PIN attempts. Please try again later.');
            } else if (typeof verifyData.remainingAttempts === 'number') {
              setPinError(
                `${verifyData.error || 'Incorrect PIN'} (${verifyData.remainingAttempts} ${
                  verifyData.remainingAttempts === 1 ? 'attempt' : 'attempts'
                } remaining)`
              );
            } else {
              setPinError(verifyData.error || 'Incorrect PIN');
            }
          } catch (verifyErr) {
            if (cancelled || (verifyErr instanceof Error && verifyErr.name === 'AbortError')) return;
            setPinError('Could not verify PIN. Check your connection.');
          } finally {
            if (!cancelled) setVerifyingPin(false);
          }
        } else {
          setVerified(Boolean(data.verified || !data.requirePin));
        }
      })
      .catch((err) => {
        if (cancelled || err?.name === 'AbortError') return;
        setErrorState({
          status: 'error',
          message: 'Could not reach the AirBridge host on this network',
        });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [token, retryNonce]);

  // Live countdown timer and automatic expiry transition
  const expiresAt = meta?.expiresAt ?? null;
  useEffect(() => {
    if (expiresAt === null || errorState) return;
    const interval = setInterval(() => {
      const current = Date.now();
      setNowMs(current);
      if (current >= expiresAt) {
        setPreviewTarget(null);
        setMeta(null);
        setErrorState({
          status: 'expired',
          message: 'This share link has expired',
        });
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [expiresAt, errorState]);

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
          setPreviewTarget(null);
          setMeta(null);
          setErrorState({
            status: 'revoked',
            message: t('shareDownload.statusRevoked'),
            mode: resolveShareErrorMode(payload.mode, activeMetaMode),
          });
        } else if (status === 'expired') {
          es.close();
          setPreviewTarget(null);
          setMeta(null);
          setErrorState({
            status: 'expired',
            message: t('shareDownload.statusExpired'),
            mode: resolveShareErrorMode(payload.mode, activeMetaMode),
          });
        } else if (status === 'unavailable') {
          es.close();
          setPreviewTarget(null);
          setMeta(null);
          setErrorState({
            status: 'unavailable',
            message: t('shareDownload.statusUnavailable'),
            mode: resolveShareErrorMode(payload.mode, activeMetaMode),
          });
        } else if (status === 'exhausted') {
          es.close();
          setPreviewTarget(null);
          if (downloadStartedRef.current) {
            setDownloadStarted((prev) => prev || 'completed');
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
            setMeta(null);
            setErrorState({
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
            setPreviewTarget(null);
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
          setNowMs(Date.now());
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
  }, [token, isActiveMeta, activeMetaMode, t]);

  const handleRetryLoad = () => {
    setLoading(true);
    setErrorState(null);
    setRetryNonce((n) => n + 1);
  };

  const buildDownloadUrl = useCallback(
    (itemIndex: number | null, approvalToken?: string) => {
      const params = new URLSearchParams();
      if (accessToken) params.set('access', accessToken);
      if (approvalToken) params.set('approval', approvalToken);
      if (itemIndex !== null) params.set('item', String(itemIndex));

      const query = params.toString();
      const base = serverUrl(`/api/share/${encodeURIComponent(token)}/download`);
      return query ? `${base}?${query}` : base;
    },
    [accessToken, token]
  );

  const buildPreviewUrl = useCallback(
    (itemIndex: number | null) => {
      const params = new URLSearchParams();
      if (accessToken) params.set('access', accessToken);
      if (itemIndex !== null) params.set('item', String(itemIndex));

      const query = params.toString();
      const base = serverUrl(`/api/share/${encodeURIComponent(token)}/preview`);
      return query ? `${base}?${query}` : base;
    },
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
        isDirectory:
          previewTarget.itemIndex !== null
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
  const previewMediaUrl = activePreviewTarget ? buildPreviewUrl(activePreviewTarget.itemIndex) : '';
  const previewKey = activePreviewTarget
    ? `${activePreviewTarget.itemIndex ?? 'single'}:${activePreviewTarget.name}:${activePreviewTarget.size}:${previewKind}:${accessToken}`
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
        if (cancelled || err?.name === 'AbortError') return;
        setPreviewCodeError(err?.message || 'Unable to load preview');
      })
      .finally(() => {
        if (!cancelled) setPreviewCodeLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [previewCodeRetryNonce, previewKind, previewMediaUrl, activePreviewTarget]);

  const handleRetryPreviewCode = () => {
    setPreviewCodeError(null);
    setPreviewCodeContent(null);
    setPreviewCodeLoading(true);
    setPreviewCodeRetryNonce((prev) => prev + 1);
  };

  const triggerBrowserDownload = useCallback(
    async (itemIndex: number | null, approvalToken?: string) => {
      if (!meta || isPreflighting) return;
      if (meta.singleUse && downloadStarted) return;

      const url = buildDownloadUrl(itemIndex, approvalToken);
      let downloadName = meta.isDirectory || meta.isBundle ? `${meta.name}.zip` : meta.name;
      if (itemIndex !== null && meta.items[itemIndex]) {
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
          setPinError('PIN verification required. Enter the 4-digit PIN to download.');
          return;
        }

        if (headRes.status === 403) {
          setApprovalFeedback('Host approval is required before downloading.');
          return;
        }

        if (headRes.status === 410 || headRes.status === 404) {
          const metaRes = await fetch(serverUrl(`/api/share/${encodeURIComponent(token)}/meta`), {
            headers: { Accept: 'application/json' },
          }).catch(() => null);
          const errBody = metaRes ? await metaRes.json().catch(() => ({})) : {};
          const errorMessage = errBody.error || 'This share link is no longer active';
          setPreviewTarget(null);
          setMeta(null);
          setErrorState({
            status: (errBody.status as ShareErrorStatus) || (headRes.status === 404 ? 'not_found' : 'expired'),
            message: errorMessage,
            mode: resolveShareErrorMode(errBody.mode, meta.mode, errorMessage),
          });
          return;
        }

        if (!headRes.ok) {
          setDownloadError('Could not start download. Please try again.');
          return;
        }

        setDownloadStarted(downloadName);
        const linkEl = document.createElement('a');
        linkEl.href = url;
        linkEl.download = downloadName;
        document.body.appendChild(linkEl);
        linkEl.click();
        linkEl.remove();
      } catch {
        setDownloadError('Could not reach the AirBridge host. Check your connection and try again.');
      } finally {
        setIsPreflighting(false);
      }
    },
    [buildDownloadUrl, downloadStarted, isPreflighting, meta, token]
  );

  const decryptAndSaveWithUrl = useCallback(
    async (activePassphrase: string, approvalToken?: string) => {
      if (!meta) return;

      await decryptAndSave({
        cacheKey: token,
        fallbackName: meta.name,
        fallbackTotalBytes: meta.size,
        passphrase: activePassphrase,
        emptyPassphraseError: 'Enter the passphrase to unlock this file.',
        fallbackDecryptError: 'Incorrect passphrase. Please try again.',
        revokeAfterMs: 60_000,
        fetchCiphertext: async () => {
          const res = await fetch(buildDownloadUrl(null, approvalToken), {
            credentials: 'same-origin',
          });

          if (res.status === 401) {
            setVerified(false);
            setPinError('PIN verification required');
            return DECRYPT_FETCH_ABORT;
          }

          if (res.status === 403) {
            setApprovalFeedback('Host approval is required before downloading.');
            return DECRYPT_FETCH_ABORT;
          }

          if (res.status === 410 || res.status === 404) {
            const errBody = await res.json().catch(() => ({}));
            const errorMessage = errBody.error || 'This share link is no longer active';
            setMeta(null);
            setErrorState({
              status: (errBody.status as ShareErrorStatus) || (res.status === 404 ? 'not_found' : 'expired'),
              message: errorMessage,
              mode: resolveShareErrorMode(errBody.mode, meta.mode, errorMessage),
            });
            return DECRYPT_FETCH_ABORT;
          }

          if (!res.ok) {
            throw new Error(`Could not download encrypted file (${res.status})`);
          }

          return res;
        },
        onSuccess: ({ decrypted }) => {
          setUnlockedFilename(decrypted.name);
          setDownloadStarted(decrypted.name);
        },
      });
    },
    [buildDownloadUrl, decryptAndSave, meta, token]
  );

  const pendingDecryptPassphraseRef = useRef('');

  const handleDecryptAndSave = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!meta) return;
    if (!webCryptoReady) {
      setDecryptError('Private decryption requires a secure HTTPS connection.');
      return;
    }
    if (!passphrase) {
      setDecryptError('Enter the passphrase to unlock this file.');
      return;
    }
    if (!meta.autoAccept && !hasCachedCiphertext(token)) {
      pendingDecryptPassphraseRef.current = passphrase;
      await requestHostApproval({
        action: 'download',
        itemIndex: null,
        label: stripEncryptedExtension(meta.name),
      });
      return;
    }
    await decryptAndSaveWithUrl(passphrase);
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
  useEffect(() => {
    if (!pendingApproval) return;
    let cancelled = false;
    let resolved = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let activeController: AbortController | null = null;

    const clearPendingTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const scheduleNext = () => {
      if (cancelled || resolved || document.hidden) return;
      clearPendingTimer();
      timer = setTimeout(() => {
        timer = null;
        void checkStatus();
      }, 1200);
    };

    const checkStatus = async () => {
      if (cancelled || resolved || inFlight) return;
      inFlight = true;
      clearPendingTimer();
      const controller = new AbortController();
      activeController = controller;

      try {
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (accessToken) headers['x-airbridge-share-access'] = accessToken;

        const res = await fetch(
          serverUrl(`/api/share/${encodeURIComponent(token)}/request-status/${encodeURIComponent(pendingApproval.requestId)}`),
          { headers, signal: controller.signal }
        );
        const data = await res.json().catch(() => ({}));

        if (cancelled || controller.signal.aborted) return;

        if (res.status === 410 || res.status === 404) {
          resolved = true;
          setPendingApproval(null);
          if (data.status === 'revoked' || data.status === 'expired' || data.status === 'exhausted' || data.status === 'unavailable') {
            const errorMessage = data.error || 'This share link is no longer active';
            setMeta(null);
            setErrorState({
              status: data.status as ShareErrorStatus,
              message: errorMessage,
              mode: resolveShareErrorMode(
                data.mode,
                pendingApproval.action === 'upload' ? 'receive' : 'send',
                errorMessage
              ),
            });
          } else {
            setApprovalFeedback(data.error || 'Approval request expired. Please try again.');
          }
          return;
        }

        if (data.status === 'approved' && typeof data.approvalToken === 'string') {
          resolved = true;
          const action = pendingApproval.action;
          const itemIdx = pendingApproval.itemIndex;
          setPendingApproval(null);
          setApprovalFeedback('');
          if (action === 'upload') {
            void executeGuestUpload(selectedFilesRef.current, data.approvalToken);
          } else if (pendingDecryptPassphraseRef.current) {
            const activePass = pendingDecryptPassphraseRef.current;
            pendingDecryptPassphraseRef.current = '';
            void decryptAndSaveWithUrl(activePass, data.approvalToken);
          } else {
            void triggerBrowserDownload(itemIdx, data.approvalToken);
          }
        } else if (data.status === 'declined') {
          resolved = true;
          pendingDecryptPassphraseRef.current = '';
          setPendingApproval(null);
          setApprovalFeedback('The host declined your request.');
        } else if (data.status === 'expired') {
          resolved = true;
          pendingDecryptPassphraseRef.current = '';
          setPendingApproval(null);
          setApprovalFeedback('Approval request timed out after 2 minutes. Please try again.');
        }
      } catch {
        // Ignore transient network poll hiccups and aborts
      } finally {
        if (activeController === controller) {
          activeController = null;
        }
        inFlight = false;
        if (!cancelled && !resolved && !document.hidden) {
          scheduleNext();
        }
      }
    };

    const handleVisibilityChange = () => {
      if (cancelled || resolved) return;
      if (document.hidden) {
        clearPendingTimer();
        return;
      }
      if (!inFlight) {
        clearPendingTimer();
        void checkStatus();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    scheduleNext();

    return () => {
      cancelled = true;
      clearPendingTimer();
      activeController?.abort();
      activeController = null;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [pendingApproval, accessToken, token, decryptAndSaveWithUrl, executeGuestUpload, triggerBrowserDownload]);

  const handleVerifyPin = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    const cleaned = pinInput.trim();
    if (!cleaned) {
      setPinError('Enter the 4-digit PIN');
      return;
    }

    setVerifyingPin(true);
    setPinError('');
    try {
      const res = await fetch(serverUrl(`/api/share/${encodeURIComponent(token)}/verify`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: cleaned }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.status === 410 || res.status === 404) {
        const errorMessage = data.error || 'This share link is no longer active';
        setMeta(null);
        setErrorState({
          status: (data.status as ShareErrorStatus) || 'expired',
          message: errorMessage,
          mode: resolveShareErrorMode(data.mode, meta?.mode, errorMessage),
        });
        return;
      }

      if (!res.ok || !data.verified) {
        if (res.status === 429) {
          setPinError(data.error || 'Too many failed PIN attempts. Please try again later.');
        } else if (typeof data.remainingAttempts === 'number') {
          setPinError(
            `${data.error || 'Incorrect PIN'} (${data.remainingAttempts} ${
              data.remainingAttempts === 1 ? 'attempt' : 'attempts'
            } remaining)`
          );
        } else {
          setPinError(data.error || 'Incorrect PIN');
        }
        return;
      }

      if (typeof data.accessToken === 'string') {
        setAccessToken(data.accessToken);
      }
      setVerified(true);
    } catch {
      setPinError('Could not verify PIN. Check your connection.');
    } finally {
      setVerifyingPin(false);
    }
  };

  const requestHostApproval = async (opts: {
    action: 'download' | 'upload';
    itemIndex: number | null;
    label: string;
    fileNames?: string[];
    totalSize?: number;
  }) => {
    setIsRequestingAccess(true);
    setApprovalFeedback('');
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
          fileNames: opts.fileNames,
          totalSize: opts.totalSize,
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.status === 410 || res.status === 404) {
        const errorMessage = data.error || 'This share link is no longer active';
        setPreviewTarget(null);
        setMeta(null);
        setErrorState({
          status: (data.status as ShareErrorStatus) || 'expired',
          message: errorMessage,
          mode: resolveShareErrorMode(
            data.mode,
            opts.action === 'upload' ? 'receive' : meta?.mode,
            errorMessage
          ),
        });
        return;
      }

      if (!res.ok) {
        setApprovalFeedback(data.error || 'Could not request host approval');
        return;
      }

      if (data.status === 'approved' && typeof data.approvalToken === 'string') {
        if (opts.action === 'upload') {
          await executeGuestUpload(selectedFiles, data.approvalToken);
        } else if (pendingDecryptPassphraseRef.current) {
          const activePass = pendingDecryptPassphraseRef.current;
          pendingDecryptPassphraseRef.current = '';
          await decryptAndSaveWithUrl(activePass, data.approvalToken);
        } else {
          await triggerBrowserDownload(opts.itemIndex, data.approvalToken);
        }
      } else if (data.requestId) {
        setPreviewTarget(null);
        setPendingApproval({
          requestId: data.requestId,
          action: opts.action,
          itemIndex: opts.itemIndex,
          label: opts.label,
        });
      }
    } catch {
      setApprovalFeedback('Could not reach host for approval. Check your connection.');
    } finally {
      setIsRequestingAccess(false);
    }
  };

  const handleDownloadAction = (itemIndex: number | null = null) => {
    if (!meta || (meta.singleUse && Boolean(downloadStarted))) return;
    setApprovalFeedback('');
    setDownloadError('');
    if (meta.autoAccept) {
      void triggerBrowserDownload(itemIndex);
      return;
    }
    const label =
      itemIndex !== null && meta.items[itemIndex]
        ? meta.items[itemIndex].name
        : meta.isBundle
          ? `Download All (${meta.items.length} files)`
          : meta.name;
    void requestHostApproval({ action: 'download', itemIndex, label });
  };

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
        `You can send up to ${MAX_GUEST_UPLOAD_FILES} files per host-approved transfer (${selectedFiles.length} selected). Remove some files or send in smaller batches.`
      );
      return;
    }
    setApprovalFeedback('');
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
        : `${selectedFiles.length} files (${formatByteCount(totalSize)})`;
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
          : 'Could not read the dropped files. Select them again using Select Files or Add Folder.'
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
        if (cancelled || err?.name === 'AbortError') return;
        setInlineTextError(err?.message || 'Unable to load preview');
      })
      .finally(() => {
        if (!cancelled) setInlineTextLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [isInlineTxtFile, singlePreviewUrl, meta]);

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
            <h1 className="font-display text-lg font-semibold tracking-tight">
              {getErrorHeading(errorState.status, errorState.mode)}
            </h1>
            <p className="text-xs leading-relaxed max-w-xs" style={{ color: 'var(--text-secondary)' }}>
              {errorState.status === 'error'
                ? t('shareDownload.errorNetwork', { message: errorState.message.trim().replace(/\.+$/, '') })
                : t('shareDownload.errorExpired', { message: errorState.message.trim().replace(/\.+$/, '') })}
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
                  'Isolated upload dropbox · Vault contents remain private'
                ) : isBundle ? (
                  `BUNDLE · ${meta.items.length} items · ${formatByteCount(meta.size)}`
                ) : (
                  <>
                    {isEncrypted ? 'ENCRYPTED' : getFileExtensionLabel(meta.name, meta.isDirectory)} ·{' '}
                    {meta.isDirectory && meta.fileCount !== null ? `${meta.fileCount} items · ` : ''}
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
                  <span>{formatExpiry(meta.expiresAt, nowMs)}</span>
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
                    <span>Host approval</span>
                  </span>
                )}
              </div>
            </div>

            <div
              className="px-6 py-5"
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
                    <input
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      maxLength={4}
                      autoComplete="one-time-code"
                      autoFocus
                      value={pinInput}
                      onChange={(e) => {
                        setPinInput(e.target.value.replace(/[^0-9]/g, '').slice(0, 4));
                        if (pinError) setPinError('');
                      }}
                      placeholder="••••"
                      aria-label={t('shareDownload.pinAriaLabel')}
                      className="ab-input text-center font-mono text-base tracking-[0.35em] font-semibold"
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
                    politeness="assertive"
                    active={Boolean(pinError)}
                    data-testid="share-pin-error"
                    className="text-xs font-medium"
                    style={{ color: 'var(--status-danger-text)' }}
                  >
                    {pinError}
                  </LiveStatusRegion>
                </form>
              ) : pendingApproval ? (
                <div className="py-4 flex flex-col items-center text-center gap-3">
                  <div
                    data-testid="share-pending-approval-status"
                    className="flex flex-col items-center text-center gap-3"
                  >
                    <Loader2 className="w-7 h-7 animate-spin text-blue-500" aria-hidden="true" />
                    <div className="space-y-1">
                      <p className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                        {t('shareDownload.waitingApproval')}
                      </p>
                      <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                        {pendingApproval.action === 'upload'
                          ? t('shareDownload.uploadingLabel', { target: pendingApproval.label })
                          : t('shareDownload.downloadingLabel', { target: pendingApproval.label })}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      pendingDecryptPassphraseRef.current = '';
                      setPendingApproval(null);
                    }}
                    className="ab-btn ab-btn-ghost h-8 px-3.5 text-xs mt-1"
                  >
                    {t('common.cancel')}
                  </button>
                </div>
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
                          Uploaded {uploadDoneCount} {uploadDoneCount === 1 ? 'file' : 'files'} to host vault
                          {meta.singleUse ? ' · Single-use link completed' : ''}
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
                !webCryptoReady ? (
                  <div className="flex flex-col gap-3 text-center">
                    <div
                      className="rounded-xl p-3.5 text-start text-xs space-y-1"
                      style={{
                        background: 'var(--surface)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      <p className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                        {t('shareDownload.webCryptoRequired')}
                      </p>
                      <p style={{ color: 'var(--text-secondary)' }}>
                        {httpsSwitchUrl
                          ? t('shareDownload.switchToHttps')
                          : t('shareDownload.webCryptoRequired')}
                      </p>
                    </div>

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
                      Download encrypted file
                    </button>

                    <LiveStatusRegion
                      politeness="assertive"
                      active={Boolean(downloadError || approvalFeedback)}
                      data-testid="share-encrypted-fallback-error"
                      className="text-xs font-medium text-center"
                      style={{ color: 'var(--status-danger-text)' }}
                    >
                      {downloadError || approvalFeedback}
                    </LiveStatusRegion>
                  </div>
                ) : (
                  <form onSubmit={(e) => void handleDecryptAndSave(e)} className="flex flex-col gap-3.5">
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor="share-passphrase"
                        className="text-xs font-semibold"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {t('shareDownload.encryptedTitle')}
                      </label>
                      <PassphraseInput
                        id="share-passphrase"
                        size="lg"
                        value={passphrase}
                        onChange={(e) => {
                          setPassphrase(e.target.value);
                          if (decryptError) setDecryptError('');
                        }}
                        placeholder={t('shareDownload.passphrasePlaceholder')}
                        autoFocus
                        disabled={decryptStage !== 'idle' || isRequestingAccess}
                      />
                    </div>

                    <LiveStatusRegion
                      politeness="polite"
                      visuallyHidden
                      active={decryptStage !== 'idle'}
                      data-testid="share-decrypt-stage-status"
                    >
                      {decryptStage === 'decrypting'
                        ? 'Decrypting file...'
                        : decryptStage === 'downloading'
                          ? 'Downloading encrypted file...'
                          : null}
                    </LiveStatusRegion>

                    {decryptStage !== 'idle' && (
                      <div className="space-y-1.5">
                        <div
                          className="flex items-center justify-between text-[11px] font-mono tabular-nums"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          <span>
                            {decryptStage === 'decrypting'
                              ? 'Decrypting file...'
                              : decryptProgress && decryptProgress.percent !== null
                                ? `Downloading ${decryptProgress.percent}%`
                                : 'Downloading...'}
                          </span>
                          {decryptStage === 'downloading' && decryptProgress && (
                            <span>
                              {decryptProgress.total > 0
                                ? `${formatByteCount(decryptProgress.loaded)} / ${formatByteCount(decryptProgress.total)}`
                                : formatByteCount(decryptProgress.loaded)}
                            </span>
                          )}
                        </div>
                        <ProgressBar
                          value={decryptStage === 'decrypting' ? 100 : (decryptProgress?.percent ?? 15)}
                          label={decryptStage === 'decrypting' ? 'Decrypting file progress' : 'Encrypted file download progress'}
                          valueText={
                            decryptStage === 'decrypting'
                              ? 'Decrypting file'
                              : decryptProgress && decryptProgress.percent !== null
                                ? `Downloading ${decryptProgress.percent}%`
                                : 'Downloading'
                          }
                          trackStyle={{ background: 'var(--surface)' }}
                          fillStyle={{ background: 'var(--success)' }}
                          data-testid="share-decrypt-progressbar"
                        />
                      </div>
                    )}

                    <LiveStatusRegion
                      politeness="assertive"
                      active={Boolean(decryptError || approvalFeedback)}
                      data-testid="share-decrypt-error"
                      className="text-xs font-medium"
                      style={{ color: 'var(--status-danger-text)' }}
                    >
                      {decryptError || approvalFeedback}
                    </LiveStatusRegion>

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
                        {decryptStage === 'decrypting'
                          ? t('shareDownload.decrypting')
                          : decryptStage === 'downloading'
                            ? t('shareDownload.downloadingEncrypted')
                            : isRequestingAccess
                              ? t('shareDownload.waitingApproval')
                              : t('shareDownload.decryptAndDownload')}
                      </span>
                    </button>

                    <p
                      className="flex items-center justify-center gap-1.5 text-xs"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      <Shield className="w-3.5 h-3.5" style={{ color: 'var(--success)' }} />
                      <span>Decrypted locally in your browser</span>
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
                                ? `Unlocked & saved ${unlockedFilename} · This single-use link is now used`
                                : `Unlocked & saved ${unlockedFilename}`
                              : meta.singleUse
                                ? 'Download started · This single-use link is now used'
                                : 'Download started'}
                          </span>
                        </>
                      ) : null}
                    </div>
                  </form>
                )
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

                  {isBundle && (
                    <div
                      className="rounded-xl overflow-hidden divide-y max-h-60 overflow-y-auto"
                      style={{
                        background: 'var(--surface)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      {meta.items.map((item) => {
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
                            className="px-3.5 py-2.5 flex items-center justify-between gap-3"
                            style={{ borderColor: 'var(--border)' }}
                          >
                            <div className="min-w-0 flex items-center gap-2.5">
                              {item.isDirectory ? (
                                <FolderArchive className="w-4 h-4 text-amber-500 shrink-0" />
                              ) : (
                                renderGuestFileIcon(item.name)
                              )}
                              <div className="min-w-0">
                                <div className="text-xs font-medium truncate" style={{ color: 'var(--text-primary)' }}>
                                  {item.name}
                                </div>
                                <div className="text-[11px] font-mono tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
                                  {item.isDirectory && item.fileCount !== null ? `${item.fileCount} items · ` : ''}
                                  {formatByteCount(item.size)}
                                </div>
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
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
                              <button
                                type="button"
                                disabled={isRequestingAccess || isPreflighting || isSingleUseCompleted}
                                onClick={() => handleDownloadAction(item.index)}
                                className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] shrink-0"
                                aria-label={t('shareDownload.downloadItemAria', { name: item.name })}
                              >
                                <Download className="w-3 h-3" />
                                <span>{t('shareDownload.downloadNow')}</span>
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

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

                  <LiveStatusRegion
                    politeness="assertive"
                    active={Boolean(downloadError || approvalFeedback)}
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
                          {meta.singleUse
                            ? 'Download started · This single-use link is now used'
                            : `Download started (${downloadStarted})`}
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
        Direct LAN transfer · {isReceiveMode ? 'Uploads only · Vault contents stay private' : 'Access scoped strictly to shared items'}
      </p>

      <LazyMotion features={loadMotionFeatures} strict>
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
          panelTransition={{ duration: 0.18 }}
          backdropTransition={{ duration: 0.18 }}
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
                      onClick={() => handleDownloadAction(activePreviewTarget.itemIndex)}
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
                      ? 'Download started · This single-use link is now used'
                      : `Download started (${downloadStarted})`}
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
                  className="w-full h-full max-h-[82vh] flex items-center justify-center rounded-3xl overflow-hidden bg-[#0B0E14] border border-white/10 shadow-2xl"
                >
                  <MediaPreviewSurface
                    kind={previewKind}
                    fileName={activePreviewTarget.name}
                    mediaUrl={previewMediaUrl}
                    zoomed={previewZoomed}
                    onToggleZoom={() => setPreviewZoomed((z) => !z)}
                    onDownload={() => handleDownloadAction(activePreviewTarget.itemIndex)}
                    codeLoading={previewCodeLoading}
                    codeError={previewCodeError}
                    codeContent={previewCodeContent}
                    onRetryCode={handleRetryPreviewCode}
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
