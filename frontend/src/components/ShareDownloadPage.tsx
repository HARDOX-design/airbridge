import React, { useState, useEffect, useRef } from 'react';
import {
  Download,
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

interface ShareMeta {
  name: string;
  isDirectory: boolean;
  size: number;
  fileCount: number | null;
  expiresAt: number;
  requirePin: boolean;
  singleUse: boolean;
  downloadCount: number;
  verified: boolean;
  httpsPort?: number | null;
}

type ShareErrorStatus = 'not_found' | 'revoked' | 'expired' | 'exhausted' | 'unavailable' | 'error';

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
  const [downloadStarted, setDownloadStarted] = useState(false);
  const [unlockedFilename, setUnlockedFilename] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [decryptStage, setDecryptStage] = useState<'idle' | 'downloading' | 'decrypting'>('idle');
  const [decryptProgress, setDecryptProgress] = useState<DownloadProgress | null>(null);
  const [decryptError, setDecryptError] = useState('');
  const [isPreflighting, setIsPreflighting] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  const cachedCiphertextRef = useRef<Uint8Array<ArrayBuffer> | null>(null);

  const webCryptoReady = isWebCryptoAvailable();
  const isEncrypted = Boolean(meta && !meta.isDirectory && isEncryptedPayloadFilename(meta.name));
  const httpsSwitchUrl = buildHttpsSwitchUrl(meta?.httpsPort);

  const downloadStartedRef = useRef(false);
  useEffect(() => {
    downloadStartedRef.current = downloadStarted;
  }, [downloadStarted]);

  const [prevToken, setPrevToken] = useState(token);
  if (token !== prevToken) {
    setPrevToken(token);
    setLoading(true);
    setErrorState(null);
    setDownloadStarted(false);
    setUnlockedFilename('');
    setPassphrase('');
    setDecryptError('');
    setDecryptStage('idle');
    setDecryptProgress(null);
    setDownloadError('');
    setPinError('');
    setAccessToken('');
    setVerified(false);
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
            setDownloadStarted(true);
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

  const buildDownloadUrl = () => {
    const base = serverUrl(`/api/share/${encodeURIComponent(token)}/download`);
    if (accessToken) {
      return `${base}?access=${encodeURIComponent(accessToken)}`;
    }
    return base;
  };

  const handleDownload = async () => {
    if (!meta || isPreflighting || (meta.singleUse && downloadStarted)) return;
    setIsPreflighting(true);
    setDownloadError('');

    const dlUrl = buildDownloadUrl();
    try {
      // Preflight with HEAD (does not consume single-use quota) to avoid navigating guests to error responses
      const headRes = await fetch(dlUrl, {
        method: 'HEAD',
        headers: { Accept: 'application/json' },
      });

      if (headRes.status === 401) {
        setVerified(false);
        setAccessToken('');
        setPinError('PIN verification required. Enter the 4-digit PIN to download.');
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

      setDownloadStarted(true);
      const linkEl = document.createElement('a');
      linkEl.href = dlUrl;
      linkEl.download = meta.isDirectory ? `${meta.name}.zip` : meta.name;
      document.body.appendChild(linkEl);
      linkEl.click();
      linkEl.remove();
    } catch {
      setDownloadError('Could not reach the AirBridge host. Check your connection and try again.');
    } finally {
      setIsPreflighting(false);
    }
  };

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

        const res = await fetch(buildDownloadUrl(), {
          credentials: 'same-origin',
        });

        if (res.status === 401) {
          setVerified(false);
          setPinError('PIN verification required');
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

      const decrypted = await decryptBufferAesGcm(cipherBytes, passphrase, meta.name);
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
      setDownloadStarted(true);
      setPassphrase('');
    } catch (err) {
      setDecryptError(err instanceof Error ? err.message : 'Incorrect passphrase. Please try again.');
    } finally {
      setDecryptStage('idle');
    }
  };

  const getErrorHeading = (status: ShareErrorStatus) => {
    switch (status) {
      case 'revoked':
        return 'Share link revoked';
      case 'expired':
        return 'Share link expired';
      case 'exhausted':
        return 'Download limit reached';
      case 'unavailable':
        return 'Item no longer available';
      case 'not_found':
        return 'Share link not found';
      default:
        return 'Unable to load share link';
    }
  };

  const isSingleUseCompleted = Boolean(meta?.singleUse && downloadStarted);
  const badgeLabel = meta ? (meta.isDirectory ? 'Shared Folder' : 'Shared File') : 'Shared Link';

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
        className="w-full max-w-[440px] rounded-2xl overflow-hidden shadow-xl"
        style={{
          background: 'var(--surface)',
          border: '1px solid var(--border)',
        }}
      >
        {loading ? (
          <div className="px-6 py-14 flex flex-col items-center justify-center text-center gap-3">
            <Loader2 className="w-7 h-7 animate-spin" style={{ color: 'var(--text-tertiary)' }} />
            <p className="text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>
              Loading shared item…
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
                {meta.isDirectory ? (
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
                {isEncrypted ? stripEncryptedExtension(meta.name) : meta.name}
              </h1>

              <p
                className="text-xs font-mono tabular-nums mt-1.5"
                style={{ color: 'var(--text-secondary)' }}
              >
                {isEncrypted ? 'ENCRYPTED' : getFileExtensionLabel(meta.name, meta.isDirectory)} ·{' '}
                {meta.isDirectory && meta.fileCount !== null ? `${meta.fileCount} items · ` : ''}
                {formatByteCount(meta.size)}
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
                    <span>Enter the 4-digit PIN to unlock this download</span>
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
                      className="ab-btn ab-btn-primary h-10 px-5 shrink-0"
                    >
                      {verifyingPin ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Unlock'}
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
                      onClick={handleDownload}
                      className="text-xs font-medium hover:underline py-1"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      Download encrypted file
                    </button>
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
                          disabled={decryptStage !== 'idle'}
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

                    {decryptError && (
                      <p
                        role="alert"
                        className="text-xs font-medium"
                        style={{ color: 'var(--status-danger-text)' }}
                      >
                        {decryptError}
                      </p>
                    )}

                    <button
                      type="submit"
                      disabled={decryptStage !== 'idle' || !passphrase}
                      className="ab-btn ab-btn-success w-full h-11 text-sm"
                    >
                      {decryptStage !== 'idle' ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <LockOpen className="w-4 h-4" />
                      )}
                      <span>
                        {decryptStage === 'decrypting'
                          ? 'Decrypting file...'
                          : decryptStage === 'downloading'
                            ? 'Downloading...'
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

                    {downloadStarted && (
                      <div
                        className="flex items-center justify-center gap-1.5 text-xs font-medium"
                        style={{ color: 'var(--status-success-text)' }}
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>
                          {unlockedFilename
                            ? meta.singleUse
                              ? `Unlocked & saved ${unlockedFilename} · This single-use link is now used`
                              : `Unlocked & saved ${unlockedFilename}`
                            : meta.singleUse
                              ? 'Download started · This single-use link is now used'
                              : 'Download started'}
                        </span>
                      </div>
                    )}
                  </form>
                )
              ) : (
                <div className="flex flex-col gap-3">
                  <button
                    type="button"
                    disabled={isPreflighting || isSingleUseCompleted}
                    onClick={() => void handleDownload()}
                    className="ab-btn ab-btn-primary w-full h-11 text-sm"
                  >
                    {isPreflighting ? (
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
                          : meta.isDirectory
                            ? 'Download ZIP'
                            : 'Download'}
                    </span>
                  </button>

                  {downloadError && (
                    <p
                      role="alert"
                      className="text-xs font-medium text-center"
                      style={{ color: 'var(--status-danger-text)' }}
                    >
                      {downloadError}
                    </p>
                  )}

                  {downloadStarted && (
                    <div
                      className="flex items-center justify-center gap-1.5 text-xs font-medium"
                      style={{ color: 'var(--status-success-text)' }}
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>
                        {meta.singleUse
                          ? 'Download started · This single-use link is now used'
                          : 'Download started'}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        ) : null}
      </main>

      <p className="mt-5 text-[11px] text-center" style={{ color: 'var(--text-tertiary)' }}>
        Direct local network transfer · Only this shared item is accessible
      </p>
    </div>
  );
};
