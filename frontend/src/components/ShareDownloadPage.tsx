import React, { useState, useEffect, useRef, useCallback } from 'react';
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
  Sparkles,
  Eye,
  EyeOff,
  RotateCw,
  X,
  Files,
  ShieldCheck,
} from 'lucide-react';
import { useTheme } from '../hooks/useTheme';
import { AirBridgeEmblem } from './AirBridgeLogo';
import { serverUrl } from '../utils/serverUrl';
import { formatByteCount } from '../utils/formatDuration';
import {
  buildHttpsSwitchUrl,
  decryptBufferAesGcm,
  isEncryptedPayloadFilename,
  isWebCryptoAvailable,
  readResponseWithProgress,
  stripEncryptedExtension,
  type DownloadProgress,
} from '../utils/e2ee';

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

function formatExpiryRemaining(expiresAt: number, nowMs: number): string {
  const diffMs = expiresAt - nowMs;
  if (diffMs <= 0) return 'Expired';
  const totalSeconds = Math.ceil(diffMs / 1000);
  if (totalSeconds < 60) {
    return `Expires in ${totalSeconds}s`;
  }
  const totalMinutes = Math.ceil(diffMs / 60000);
  if (totalMinutes < 60) {
    return `Expires in ${totalMinutes}m`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return mins > 0 ? `Expires in ${hours}h ${mins}m` : `Expires in ${hours}h`;
}

function getFileExtensionLabel(name: string, isDirectory: boolean): string {
  if (isDirectory) return 'FOLDER ZIP';
  const dot = name.lastIndexOf('.');
  if (dot > 0 && dot < name.length - 1) {
    return name.slice(dot + 1).toUpperCase().slice(0, 8);
  }
  return 'FILE';
}

function formatErrorSentence(message: string, status: ShareErrorStatus): string {
  const cleaned = message.trim().replace(/\.+$/, '');
  if (status === 'error') {
    return `${cleaned}. Check your Wi-Fi connection and try again.`;
  }
  return `${cleaned}. Ask the sender to generate a new share link if you still need this item.`;
}

export const ShareDownloadPage: React.FC<ShareDownloadPageProps> = ({ token }) => {
  // Initialize theme class on documentElement without mounting any room hooks or WebSockets
  useTheme();

  const [meta, setMeta] = useState<ShareMeta | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorState, setErrorState] = useState<{ status: ShareErrorStatus; message: string } | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [pinInput, setPinInput] = useState('');
  const [verifyingPin, setVerifyingPin] = useState(false);
  const [pinError, setPinError] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [verified, setVerified] = useState(false);
  const [downloadStarted, setDownloadStarted] = useState<string | null>(null);
  const [unlockedFilename, setUnlockedFilename] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [decryptStage, setDecryptStage] = useState<'idle' | 'downloading' | 'decrypting'>('idle');
  const [decryptProgress, setDecryptProgress] = useState<DownloadProgress | null>(null);
  const [decryptError, setDecryptError] = useState('');
  const [isPreflighting, setIsPreflighting] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  const cachedCiphertextRef = useRef<Uint8Array<ArrayBuffer> | null>(null);

  const [pendingApproval, setPendingApproval] = useState<PendingApprovalState | null>(null);
  const [approvalFeedback, setApprovalFeedback] = useState('');
  const [isRequestingAccess, setIsRequestingAccess] = useState(false);

  // Receive-via-Link upload state
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const [uploadDoneCount, setUploadDoneCount] = useState<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const selectedFilesRef = useRef<File[]>([]);

  useEffect(() => {
    selectedFilesRef.current = selectedFiles;
  }, [selectedFiles]);

  const webCryptoReady = isWebCryptoAvailable();
  const isEncrypted = Boolean(
    meta && meta.mode !== 'receive' && !meta.isBundle && !meta.isDirectory && isEncryptedPayloadFilename(meta.name)
  );
  const httpsSwitchUrl = buildHttpsSwitchUrl(meta?.httpsPort);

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
    setPassphrase('');
    setDecryptError('');
    setDecryptStage('idle');
    setDecryptProgress(null);
    setDownloadError('');
    setPinError('');
    setAccessToken('');
    setVerified(false);
    setPendingApproval(null);
    setApprovalFeedback('');
    setUploadDoneCount(null);
    setSelectedFiles([]);
  }

  useEffect(() => {
    cachedCiphertextRef.current = null;
  }, [token]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    fetch(serverUrl(`/api/share/${encodeURIComponent(token)}/meta`), {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) {
          const errBody = await res.json().catch(() => ({}));
          const status = (errBody.status as ShareErrorStatus) || (res.status === 404 ? 'not_found' : 'expired');
          if (!cancelled) {
            setMeta(null);
            setErrorState({
              status,
              message: errBody.error || (res.status === 404 ? 'Share link not found' : 'This share link is no longer active'),
            });
          }
          return;
        }
        const data = (await res.json()) as ShareMeta;
        if (!cancelled) {
          setMeta(data);
          setErrorState(null);
          setNowMs(Date.now());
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
  useEffect(() => {
    if (!isActiveMeta || typeof EventSource === 'undefined') return;
    const es = new EventSource(serverUrl(`/api/share/${encodeURIComponent(token)}/events`));

    const handleStatus = (ev: MessageEvent) => {
      try {
        const payload = JSON.parse(String(ev.data || '{}')) as {
          status?: string;
          requirePin?: boolean;
          expiresAt?: number;
          singleUse?: boolean;
        };
        const status = payload.status;
        if (status === 'revoked') {
          es.close();
          setMeta(null);
          setErrorState({ status: 'revoked', message: 'This share link has been revoked' });
        } else if (status === 'expired') {
          es.close();
          setMeta(null);
          setErrorState({ status: 'expired', message: 'This share link has expired' });
        } else if (status === 'unavailable') {
          es.close();
          setMeta(null);
          setErrorState({ status: 'unavailable', message: 'The shared item is no longer available' });
        } else if (status === 'exhausted') {
          es.close();
          if (downloadStartedRef.current) {
            setDownloadStarted((prev) => prev || 'completed');
            setMeta((prev) => (prev ? { ...prev, singleUse: true, downloadCount: Math.max(1, prev.downloadCount) } : prev));
          } else {
            setMeta(null);
            setErrorState({
              status: 'exhausted',
              message: 'This single-use share link has already been downloaded',
            });
          }
        } else if (status === 'pin_updated') {
          const nextRequirePin = Boolean(payload.requirePin);
          setMeta((prev) =>
            prev
              ? {
                  ...prev,
                  requirePin: nextRequirePin,
                  expiresAt: typeof payload.expiresAt === 'number' ? payload.expiresAt : prev.expiresAt,
                  singleUse: typeof payload.singleUse === 'boolean' ? payload.singleUse : prev.singleUse,
                }
              : prev
          );
          if (nextRequirePin) {
            setVerified(false);
            setAccessToken('');
            setPinInput('');
            setPinError('The sender updated the PIN. Enter the new 4-digit PIN to continue.');
          } else {
            setVerified(true);
            setPinError('');
          }
        } else if (status === 'updated') {
          setMeta((prev) =>
            prev
              ? {
                  ...prev,
                  expiresAt: typeof payload.expiresAt === 'number' ? payload.expiresAt : prev.expiresAt,
                  singleUse: typeof payload.singleUse === 'boolean' ? payload.singleUse : prev.singleUse,
                  requirePin: typeof payload.requirePin === 'boolean' ? payload.requirePin : prev.requirePin,
                }
              : prev
          );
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
  }, [token, isActiveMeta]);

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
          setMeta(null);
          setErrorState({
            status: (errBody.status as ShareErrorStatus) || (headRes.status === 404 ? 'not_found' : 'expired'),
            message: errBody.error || 'This share link is no longer active',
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
      if (!isWebCryptoAvailable()) {
        setDecryptError('Private decryption requires a secure HTTPS connection.');
        return;
      }
      if (!activePassphrase) {
        setDecryptError('Enter the passphrase to unlock this file.');
        return;
      }

      setDecryptError('');
      try {
        let cipherBytes = cachedCiphertextRef.current;

        if (!cipherBytes) {
          setDecryptStage('downloading');
          setDecryptProgress({
            loaded: 0,
            total: meta.size || 0,
            percent: meta.size > 0 ? 0 : null,
          });

          const res = await fetch(buildDownloadUrl(null, approvalToken), {
            credentials: 'same-origin',
          });

          if (res.status === 401) {
            setVerified(false);
            setPinError('PIN verification required');
            return;
          }

          if (res.status === 403) {
            setApprovalFeedback('Host approval is required before downloading.');
            return;
          }

          if (res.status === 410 || res.status === 404) {
            const errBody = await res.json().catch(() => ({}));
            setMeta(null);
            setErrorState({
              status: (errBody.status as ShareErrorStatus) || (res.status === 404 ? 'not_found' : 'expired'),
              message: errBody.error || 'This share link is no longer active',
            });
            return;
          }

          if (!res.ok) {
            throw new Error(`Could not download encrypted file (${res.status})`);
          }

          cipherBytes = await readResponseWithProgress(res, meta.size, (progress) => {
            setDecryptProgress(progress);
          });
          cachedCiphertextRef.current = cipherBytes;
        }

        setDecryptStage('decrypting');
        await new Promise((resolve) => setTimeout(resolve, 0));

        const decrypted = await decryptBufferAesGcm(cipherBytes, activePassphrase, meta.name);
        const blob = new Blob([decrypted.bytes], { type: decrypted.mimeType });
        const blobUrl = URL.createObjectURL(blob);

        const linkEl = document.createElement('a');
        linkEl.href = blobUrl;
        linkEl.download = decrypted.name;
        linkEl.style.display = 'none';
        document.body.appendChild(linkEl);
        linkEl.click();
        linkEl.remove();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);

        setUnlockedFilename(decrypted.name);
        setDownloadStarted(decrypted.name);
        setPassphrase('');
      } catch (err) {
        setDecryptError(err instanceof Error ? err.message : 'Incorrect passphrase. Please try again.');
      } finally {
        setDecryptStage('idle');
      }
    },
    [buildDownloadUrl, meta]
  );

  const pendingDecryptPassphraseRef = useRef('');

  const handleDecryptAndSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!meta) return;
    if (!isWebCryptoAvailable()) {
      setDecryptError('Private decryption requires a secure HTTPS connection.');
      return;
    }
    if (!passphrase) {
      setDecryptError('Enter the passphrase to unlock this file.');
      return;
    }
    if (!meta.autoAccept && !cachedCiphertextRef.current) {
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
    async (filesToSend: File[], approvalToken?: string) => {
      if (filesToSend.length === 0) return;
      setIsUploading(true);
      setUploadError('');
      try {
        const formData = new FormData();
        for (const file of filesToSend) {
          formData.append('files', file, file.name);
        }
        const headers: Record<string, string> = {};
        if (accessToken) headers['x-airbridge-share-access'] = accessToken;
        if (approvalToken) headers['x-airbridge-share-approval'] = approvalToken;

        const res = await fetch(serverUrl(`/api/share/${encodeURIComponent(token)}/upload`), {
          method: 'POST',
          headers,
          body: formData,
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 410 || res.status === 404) {
          setMeta(null);
          setErrorState({
            status: (data.status as ShareErrorStatus) || 'expired',
            message: data.error || 'This share link is no longer active',
          });
          return;
        }
        if (!res.ok) {
          throw new Error(data.error || 'Upload failed');
        }
        setUploadDoneCount(Number(data.uploadedCount) || filesToSend.length);
        setSelectedFiles([]);
      } catch (err) {
        setUploadError(err instanceof Error ? err.message : 'Upload failed');
      } finally {
        setIsUploading(false);
      }
    },
    [accessToken, token]
  );

  // Poll host approval status when a guest request is pending
  useEffect(() => {
    if (!pendingApproval) return;
    let cancelled = false;

    const checkStatus = async () => {
      try {
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (accessToken) headers['x-airbridge-share-access'] = accessToken;

        const res = await fetch(
          serverUrl(`/api/share/${encodeURIComponent(token)}/request-status/${encodeURIComponent(pendingApproval.requestId)}`),
          { headers }
        );
        const data = await res.json().catch(() => ({}));

        if (cancelled) return;

        if (res.status === 410 || res.status === 404) {
          setPendingApproval(null);
          if (data.status === 'revoked' || data.status === 'expired' || data.status === 'exhausted' || data.status === 'unavailable') {
            setMeta(null);
            setErrorState({
              status: data.status as ShareErrorStatus,
              message: data.error || 'This share link is no longer active',
            });
          } else {
            setApprovalFeedback(data.error || 'Approval request expired. Please try again.');
          }
          return;
        }

        if (data.status === 'approved' && typeof data.approvalToken === 'string') {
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
          pendingDecryptPassphraseRef.current = '';
          setPendingApproval(null);
          setApprovalFeedback('The host declined your request.');
        } else if (data.status === 'expired') {
          pendingDecryptPassphraseRef.current = '';
          setPendingApproval(null);
          setApprovalFeedback('Approval request timed out after 2 minutes. Please try again.');
        }
      } catch {
        // Ignore transient network poll hiccups
      }
    };

    const timer = setInterval(() => {
      void checkStatus();
    }, 1200);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [pendingApproval, accessToken, token, decryptAndSaveWithUrl, executeGuestUpload, triggerBrowserDownload]);

  const handleVerifyPin = async (e: React.FormEvent) => {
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
        setMeta(null);
        setErrorState({
          status: (data.status as ShareErrorStatus) || 'expired',
          message: data.error || 'This share link is no longer active',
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
        setMeta(null);
        setErrorState({
          status: (data.status as ShareErrorStatus) || 'expired',
          message: data.error || 'This share link is no longer active',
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
    setApprovalFeedback('');
    setUploadError('');
    if (meta.autoAccept) {
      void executeGuestUpload(selectedFiles);
      return;
    }
    const totalSize = selectedFiles.reduce((sum, f) => sum + f.size, 0);
    const label =
      selectedFiles.length === 1
        ? selectedFiles[0].name
        : `${selectedFiles.length} files (${formatByteCount(totalSize)})`;
    void requestHostApproval({
      action: 'upload',
      itemIndex: null,
      label,
      fileNames: selectedFiles.map((f) => f.name),
      totalSize,
    });
  };

  const appendSelectedFiles = (incoming: FileList | File[]) => {
    const arr = Array.from(incoming);
    if (arr.length === 0) return;
    setUploadDoneCount(null);
    setUploadError('');
    setSelectedFiles((prev) => [...prev, ...arr]);
  };

  const removeSelectedFile = (index: number) => {
    setSelectedFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const getErrorHeading = (status: ShareErrorStatus) => {
    switch (status) {
      case 'revoked':
        return 'Share link revoked';
      case 'expired':
        return 'Share link expired';
      case 'exhausted':
        return 'Link limit reached';
      case 'unavailable':
        return 'Item no longer available';
      case 'not_found':
        return 'Share link not found';
      default:
        return 'Unable to load share link';
    }
  };

  const isSingleUseCompleted = Boolean(meta?.singleUse && downloadStarted);
  const isReceiveMode = meta?.mode === 'receive';
  const isBundle = Boolean(meta?.isBundle && meta.items && meta.items.length > 1);
  const totalSelectedUploadSize = selectedFiles.reduce((sum, f) => sum + f.size, 0);
  const badgeLabel = isReceiveMode
    ? 'Receive Dropbox'
    : isBundle
      ? 'Shared Bundle'
      : meta
        ? meta.isDirectory
          ? 'Shared Folder'
          : 'Shared File'
        : 'Shared Link';

  return (
    <div
      className="min-h-screen flex flex-col items-center justify-center p-4 sm:p-6"
      style={{ background: 'var(--surface)', color: 'var(--text-primary)' }}
    >
      {/* Minimal non-interactive brand header (intentionally never links to room dashboard) */}
      <div className="mb-6 flex items-center gap-2.5 select-none">
        <div className="w-8 h-8 rounded-full bg-[#111827] dark:bg-white text-white dark:text-[#111113] flex items-center justify-center shadow-sm">
          <AirBridgeEmblem className="w-4 h-4" />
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
              Loading shared link…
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
              {getErrorHeading(errorState.status)}
            </h1>
            <p className="text-xs leading-relaxed max-w-xs" style={{ color: 'var(--text-secondary)' }}>
              {formatErrorSentence(errorState.message, errorState.status)}
            </p>
            {errorState.status === 'error' && (
              <button
                type="button"
                onClick={handleRetryLoad}
                className="ab-btn ab-btn-primary h-9 px-4 text-xs mt-1"
              >
                <RotateCw className="w-3.5 h-3.5" />
                <span>Retry</span>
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
                    className="absolute -bottom-1.5 -right-1.5 w-6 h-6 rounded-full flex items-center justify-center"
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
                  ? 'Send files to host'
                  : isBundle
                    ? `${meta.items.length} shared items`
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
                  <span>{formatExpiryRemaining(meta.expiresAt, nowMs)}</span>
                </span>

                {meta.singleUse && (
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium ab-badge-warning">
                    <Sparkles className="w-3 h-3" />
                    <span>Single-use</span>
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
                    <span>
                      Enter the 4-digit PIN to unlock this {isReceiveMode ? 'upload dropbox' : 'download'}
                    </span>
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
                      aria-label="4-digit share PIN"
                      className="ab-input text-center font-mono text-base tracking-[0.35em] font-semibold"
                    />
                    <button
                      type="submit"
                      disabled={verifyingPin || pinInput.length < 4}
                      aria-busy={verifyingPin}
                      aria-label={verifyingPin ? 'Verifying PIN' : undefined}
                      className="ab-btn ab-btn-primary h-10 px-5 shrink-0"
                    >
                      {verifyingPin ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                          <span className="sr-only">Verifying PIN</span>
                        </>
                      ) : (
                        'Unlock'
                      )}
                    </button>
                  </div>

                  {pinError && (
                    <p
                      role="alert"
                      className="text-xs font-medium"
                      style={{ color: 'var(--status-danger-text)' }}
                    >
                      {pinError}
                    </p>
                  )}
                </form>
              ) : pendingApproval ? (
                <div className="py-4 flex flex-col items-center text-center gap-3">
                  <div
                    role="status"
                    aria-live="polite"
                    aria-atomic="true"
                    data-testid="share-pending-approval-status"
                    className="flex flex-col items-center text-center gap-3"
                  >
                    <Loader2 className="w-7 h-7 animate-spin text-blue-500" aria-hidden="true" />
                    <div className="space-y-1">
                      <p className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                        Waiting for host approval…
                      </p>
                      <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                        {pendingApproval.action === 'upload' ? 'Uploading' : 'Downloading'}: {pendingApproval.label}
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
                    Cancel request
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
                      if (e.target.files) {
                        appendSelectedFiles(e.target.files);
                      }
                      e.target.value = '';
                    }}
                  />

                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => fileInputRef.current?.click()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        fileInputRef.current?.click();
                      }
                    }}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setIsDragging(true);
                    }}
                    onDragLeave={() => setIsDragging(false)}
                    onDrop={(e) => {
                      e.preventDefault();
                      setIsDragging(false);
                      if (e.dataTransfer.files) {
                        appendSelectedFiles(e.dataTransfer.files);
                      }
                    }}
                    className={`rounded-xl p-6 text-center cursor-pointer transition-colors ${
                      isDragging ? 'border-blue-500 bg-blue-500/10' : ''
                    }`}
                    style={{
                      background: isDragging ? undefined : 'var(--surface)',
                      border: `1.5px dashed ${isDragging ? '#3b82f6' : 'var(--border)'}`,
                    }}
                  >
                    <Upload className="w-6 h-6 mx-auto mb-2" style={{ color: 'var(--text-secondary)' }} />
                    <p className="text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
                      Drop files here or click to choose
                    </p>
                    <p className="text-[11px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
                      Files are saved directly to an isolated drop folder on the host
                    </p>
                  </div>

                  {selectedFiles.length > 0 && (
                    <div
                      className="rounded-xl overflow-hidden divide-y max-h-48 overflow-y-auto"
                      style={{
                        background: 'var(--surface)',
                        border: '1px solid var(--border)',
                        borderColor: 'var(--border)',
                      }}
                    >
                      {selectedFiles.map((file, idx) => (
                        <div
                          key={`${file.name}-${file.size}-${idx}`}
                          className="px-3 py-2 flex items-center justify-between gap-2 text-xs"
                          style={{ borderColor: 'var(--border)' }}
                        >
                          <div className="min-w-0 flex items-center gap-2">
                            <FileText className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-tertiary)' }} />
                            <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                              {file.name}
                            </span>
                            <span className="font-mono text-[11px] shrink-0" style={{ color: 'var(--text-tertiary)' }}>
                              {formatByteCount(file.size)}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => removeSelectedFile(idx)}
                            aria-label={`Remove ${file.name}`}
                            className="p-1 rounded-md hover:bg-black/5 dark:hover:bg-white/10"
                            style={{ color: 'var(--text-tertiary)' }}
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  <button
                    type="button"
                    disabled={selectedFiles.length === 0 || isUploading || isRequestingAccess}
                    onClick={handleUploadAction}
                    className="ab-btn ab-btn-primary w-full h-11 text-sm disabled:opacity-50"
                  >
                    {isUploading || isRequestingAccess ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Upload className="w-4 h-4" />
                    )}
                    <span>
                      {isUploading
                        ? 'Uploading…'
                        : selectedFiles.length > 0
                          ? `Send ${selectedFiles.length} ${selectedFiles.length === 1 ? 'file' : 'files'} (${formatByteCount(totalSelectedUploadSize)})`
                          : 'Select files to send'}
                    </span>
                  </button>

                  {approvalFeedback && (
                    <p role="alert" className="text-xs font-medium text-center" style={{ color: 'var(--status-danger-text)' }}>
                      {approvalFeedback}
                    </p>
                  )}

                  {uploadError && (
                    <p role="alert" className="text-xs font-medium text-center" style={{ color: 'var(--status-danger-text)' }}>
                      {uploadError}
                    </p>
                  )}

                  <div
                    role="status"
                    aria-live="polite"
                    aria-atomic="true"
                    className={
                      uploadDoneCount !== null
                        ? 'flex items-center justify-center gap-1.5 text-xs font-medium'
                        : 'sr-only'
                    }
                    style={uploadDoneCount !== null ? { color: 'var(--status-success-text)' } : undefined}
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
                    ) : null}
                  </div>
                </div>
              ) : isEncrypted ? (
                !webCryptoReady ? (
                  <div className="flex flex-col gap-3 text-center">
                    <div
                      className="rounded-xl p-3.5 text-left text-xs space-y-1"
                      style={{
                        background: 'var(--surface)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      <p className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                        Secure connection required to unlock
                      </p>
                      <p style={{ color: 'var(--text-secondary)' }}>
                        {httpsSwitchUrl
                          ? 'Switch to HTTPS so this file can be unlocked locally in your browser without sending your passphrase over the network.'
                          : 'Browser decryption requires HTTPS, which is not enabled on this host.'}
                      </p>
                    </div>

                    {httpsSwitchUrl && (
                      <a
                        href={httpsSwitchUrl}
                        className="ab-btn ab-btn-success w-full h-11 text-sm"
                      >
                        <Lock className="w-4 h-4" />
                        <span>Switch to HTTPS to decrypt</span>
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

                    {(downloadError || approvalFeedback) && (
                      <p
                        role="alert"
                        className="text-xs font-medium text-center"
                        style={{ color: 'var(--status-danger-text)' }}
                      >
                        {downloadError || approvalFeedback}
                      </p>
                    )}
                  </div>
                ) : (
                  <form onSubmit={(e) => void handleDecryptAndSave(e)} className="flex flex-col gap-3.5">
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor="share-passphrase"
                        className="text-xs font-semibold"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        Enter passphrase to unlock
                      </label>
                      <div className="relative flex items-center">
                        <input
                          id="share-passphrase"
                          type={showPassphrase ? 'text' : 'password'}
                          value={passphrase}
                          onChange={(e) => {
                            setPassphrase(e.target.value);
                            if (decryptError) setDecryptError('');
                          }}
                          placeholder="Enter passphrase"
                          autoFocus
                          disabled={decryptStage !== 'idle' || isRequestingAccess}
                          className="ab-input h-10 text-sm pr-10 w-full"
                        />
                        <button
                          type="button"
                          onClick={() => setShowPassphrase((p) => !p)}
                          className="absolute right-3 text-[#64748B] hover:text-[#0F172A] dark:hover:text-white"
                          aria-label={showPassphrase ? 'Hide passphrase' : 'Show passphrase'}
                        >
                          {showPassphrase ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                        </button>
                      </div>
                    </div>

                    {decryptStage !== 'idle' && (
                      <div className="space-y-1.5" role="status" aria-live="polite">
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
                        <div className="w-full h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--surface)' }}>
                          <div
                            className="h-full rounded-full transition-all duration-200"
                            style={{
                              background: 'var(--success)',
                              width: decryptStage === 'decrypting' ? '100%' : `${decryptProgress?.percent ?? 15}%`,
                            }}
                          />
                        </div>
                      </div>
                    )}

                    {(decryptError || approvalFeedback) && (
                      <p
                        role="alert"
                        className="text-xs font-medium"
                        style={{ color: 'var(--status-danger-text)' }}
                      >
                        {decryptError || approvalFeedback}
                      </p>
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
                        {decryptStage === 'decrypting'
                          ? 'Decrypting file...'
                          : decryptStage === 'downloading'
                            ? 'Downloading...'
                            : isRequestingAccess
                              ? 'Requesting approval...'
                              : 'Unlock & Save'}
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
                  {isBundle && (
                    <div
                      className="rounded-xl overflow-hidden divide-y max-h-60 overflow-y-auto"
                      style={{
                        background: 'var(--surface)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      {meta.items.map((item) => (
                        <div
                          key={item.index}
                          className="px-3.5 py-2.5 flex items-center justify-between gap-3"
                          style={{ borderColor: 'var(--border)' }}
                        >
                          <div className="min-w-0 flex items-center gap-2.5">
                            {item.isDirectory ? (
                              <FolderArchive className="w-4 h-4 text-amber-500 shrink-0" />
                            ) : (
                              <FileText className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} />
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
                          <button
                            type="button"
                            disabled={isRequestingAccess || isPreflighting || isSingleUseCompleted}
                            onClick={() => handleDownloadAction(item.index)}
                            className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] shrink-0"
                            aria-label={`Download ${item.name}`}
                          >
                            <Download className="w-3 h-3" />
                            <span>Download</span>
                          </button>
                        </div>
                      ))}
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
                        ? 'Preparing download…'
                        : isSingleUseCompleted
                          ? 'Download Started'
                          : isBundle
                            ? `Download All (${meta.items.length} items ZIP)`
                            : meta.isDirectory
                              ? 'Download ZIP'
                              : 'Download'}
                    </span>
                  </button>

                  {(downloadError || approvalFeedback) && (
                    <p
                      role="alert"
                      className="text-xs font-medium text-center"
                      style={{ color: 'var(--status-danger-text)' }}
                    >
                      {downloadError || approvalFeedback}
                    </p>
                  )}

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
    </div>
  );
};
