import React, { useState, useEffect, useCallback, useId } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { X, RefreshCw, Check, Copy, Lock, Loader2, Link2, RotateCw } from 'lucide-react';
import type { ServerInfo } from '../hooks/useWebSocket';
import type { ShareLinkRecord } from '../hooks/useShareLinks';
import { AccessibleModal } from './AccessibleModal';
import { copyToClipboard } from '../utils/clipboard';
import { getAuthHeaders } from '../utils/device';
import { serverOrigin, serverUrl } from '../utils/serverUrl';
import { formatByteCount } from '../utils/formatDuration';
import { isEncryptedPayloadFilename } from '../utils/e2ee';

export interface ShareLinkTarget {
  relPath: string;
  name: string;
  size: number;
  isDirectory?: boolean;
  fileCount?: number;
}

type ExpiryOption = '15m' | '1h' | '24h';

interface ShareLinkModalProps {
  target: ShareLinkTarget | null;
  onClose: () => void;
  serverInfo?: ServerInfo | null;
  showToast?: (msg: string) => void;
}

const EXPIRY_OPTIONS: Array<{ key: ExpiryOption; label: string }> = [
  { key: '15m', label: '15m' },
  { key: '1h', label: '1h' },
  { key: '24h', label: '24h' },
];

export const ShareLinkModal: React.FC<ShareLinkModalProps> = ({
  target,
  onClose,
  serverInfo,
  showToast,
}) => {
  const titleId = useId();
  const hasHttps = Boolean(serverInfo?.httpsPort);
  const isEncryptedTarget = Boolean(target && !target.isDirectory && isEncryptedPayloadFilename(target.name));
  const [link, setLink] = useState<ShareLinkRecord | null>(null);
  const [expiresIn, setExpiresIn] = useState<ExpiryOption>('1h');
  const [requirePin, setRequirePin] = useState(false);
  const [singleUse, setSingleUse] = useState(false);
  const [protocol, setProtocol] = useState<'http' | 'https'>(() =>
    isEncryptedTarget && hasHttps ? 'https' : 'http'
  );
  const [isLoading, setIsLoading] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [isRevoking, setIsRevoking] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [failedAction, setFailedAction] = useState<
    | { type: 'load' }
    | { type: 'create' }
    | {
        type: 'update';
        next: {
          expiresIn: ExpiryOption;
          requirePin: boolean;
          singleUse: boolean;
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

  const targetRelPath = target?.relPath ?? null;
  const [prevTargetRelPath, setPrevTargetRelPath] = useState<string | null>(targetRelPath);
  if (targetRelPath !== prevTargetRelPath) {
    setPrevTargetRelPath(targetRelPath);
    if (!targetRelPath) {
      setLink(null);
      setExpiresIn('1h');
      setRequirePin(false);
      setSingleUse(false);
      setError('');
      setCopied(false);
      setIsLoading(false);
      setIsCreating(false);
      setIsUpdating(false);
      setFailedAction(null);
    } else {
      setProtocol(isEncryptedTarget && hasHttps ? 'https' : 'http');
      setLink(null);
      setExpiresIn('1h');
      setRequirePin(false);
      setSingleUse(false);
      setIsLoading(true);
      setError('');
      setCopied(false);
      setFailedAction(null);
    }
  }

  useEffect(() => {
    if (!target) {
      return;
    }

    let cancelled = false;
    const controller = new AbortController();

    (async () => {
      try {
        const listRes = await fetch(
          serverUrl(`/api/share-links?path=${encodeURIComponent(target.relPath)}`),
          {
            headers: getAuthHeaders({ Accept: 'application/json' }),
            signal: controller.signal,
          }
        );
        if (!listRes.ok) {
          const errData = await listRes.json().catch(() => ({}));
          throw new Error(errData.error || 'Could not load active share link');
        }
        const data = (await listRes.json()) as { links?: ShareLinkRecord[] };
        const existing = Array.isArray(data.links) && data.links.length > 0 ? data.links[0] : null;
        if (!cancelled) {
          setFailedAction(null);
          setError('');
          if (existing) {
            setLink(existing);
            setExpiresIn(
              existing.expiresIn === '15m' || existing.expiresIn === '24h' ? existing.expiresIn : '1h'
            );
            setRequirePin(Boolean(existing.requirePin));
            setSingleUse(Boolean(existing.singleUse));
          } else {
            setLink(null);
          }
        }
      } catch (err: unknown) {
        if (cancelled) return;
        if (err && typeof err === 'object' && 'name' in err && (err as { name?: string }).name === 'AbortError') {
          return;
        }
        setError(err instanceof Error ? err.message : 'Failed to load share link');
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
  }, [target, reloadNonce]);

  const handleCreateLink = useCallback(async () => {
    if (!target) return;
    setIsCreating(true);
    setError('');
    setFailedAction(null);
    try {
      const res = await fetch(serverUrl('/api/share-links'), {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          path: target.relPath,
          expiresIn,
          requirePin,
          singleUse,
        }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Could not create share link');
      }
      const created = (await res.json()) as ShareLinkRecord;
      setLink(created);
      setExpiresIn(
        created.expiresIn === '15m' || created.expiresIn === '24h' ? created.expiresIn : '1h'
      );
      setRequirePin(Boolean(created.requirePin));
      setSingleUse(Boolean(created.singleUse));
      showToast?.('Share link created');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create share link');
      setFailedAction({ type: 'create' });
    } finally {
      setIsCreating(false);
    }
  }, [target, expiresIn, requirePin, singleUse, showToast]);

  const applySettings = useCallback(
    async (next: {
      expiresIn: ExpiryOption;
      requirePin: boolean;
      singleUse: boolean;
      regeneratePin?: boolean;
    }) => {
      if (!target) return;

      // Configure-Before-Create mode: update draft settings locally without creating a link
      if (!link) {
        setExpiresIn(next.expiresIn);
        setRequirePin(next.requirePin);
        setSingleUse(next.singleUse);
        setError('');
        setFailedAction(null);
        return;
      }

      const previous = {
        expiresIn,
        requirePin,
        singleUse,
      };

      setExpiresIn(next.expiresIn);
      setRequirePin(next.requirePin);
      setSingleUse(next.singleUse);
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
            singleUse: next.singleUse,
            regeneratePin: Boolean(next.regeneratePin),
          }),
        });
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || 'Could not update share link');
        }
        const updated = (await res.json()) as ShareLinkRecord;
        setLink(updated);
        setExpiresIn(
          updated.expiresIn === '15m' || updated.expiresIn === '24h' ? updated.expiresIn : '1h'
        );
        setRequirePin(Boolean(updated.requirePin));
        setSingleUse(Boolean(updated.singleUse));
        if (next.regeneratePin) {
          showToast?.('Share PIN regenerated');
        }
      } catch (err) {
        // Roll back optimistic toggles on failure
        setExpiresIn(previous.expiresIn);
        setRequirePin(previous.requirePin);
        setSingleUse(previous.singleUse);
        setError(err instanceof Error ? err.message : 'Failed to update share link');
        setFailedAction({ type: 'update', next });
      } finally {
        setIsUpdating(false);
      }
    },
    [target, link, expiresIn, requirePin, singleUse, showToast]
  );

  const handleRetry = () => {
    if (failedAction?.type === 'create') {
      void handleCreateLink();
    } else if (failedAction?.type === 'update') {
      void applySettings(failedAction.next);
    } else {
      setIsLoading(true);
      setError('');
      setFailedAction(null);
      setReloadNonce((n) => n + 1);
    }
  };

  const handleCopy = async () => {
    if (!shareUrl) return;
    const ok = await copyToClipboard(shareUrl);
    if (ok) {
      setCopied(true);
      showToast?.('Share link copied');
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
    try {
      const res = await fetch(serverUrl(`/api/share-links/${encodeURIComponent(link.id)}`), {
        method: 'DELETE',
        headers: getAuthHeaders(),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Could not revoke share link');
      }
      setLink(null);
      showToast?.('Share link revoked');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke share link');
    } finally {
      setIsRevoking(false);
    }
  };

  const qrLabel = shareUrl
    ? `QR code to download ${target?.name || 'shared item'} at ${shareUrl}`
    : 'Share link QR code';

  const isBusy = isLoading || isCreating || isUpdating || isRevoking;

  return (
    <AccessibleModal
      isOpen={Boolean(target)}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-x-hidden overflow-y-auto"
      className="max-w-[440px] overflow-hidden p-0"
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
            Share via Link
          </h3>
          {target && (
            <p className="text-xs mt-0.5 truncate" style={{ color: 'var(--text-secondary)' }}>
              {target.name} · {formatByteCount(target.size)} · Guest sees only this{' '}
              {target.isDirectory ? 'folder' : 'file'}
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close modal"
          className="apple-press w-7 h-7 rounded-lg bg-black/[0.05] dark:bg-white/[0.05] hover:bg-black/[0.1] dark:hover:bg-white/[0.1] flex items-center justify-center shrink-0 transition-colors"
          style={{ color: 'var(--text-secondary)' }}
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Modal Body */}
      <div className="px-6 py-5 flex flex-col items-center gap-5">
        {isLoading ? (
          <div className="py-10 flex flex-col items-center justify-center gap-3">
            <Loader2 className="w-7 h-7 animate-spin" style={{ color: 'var(--text-tertiary)' }} />
            <p className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
              Checking active share link…
            </p>
          </div>
        ) : link ? (
          <>
            {hasHttps && (
              <div
                className="inline-flex items-center p-0.5 rounded-lg"
                style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                role="group"
                aria-label="Share link protocol"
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
            <div className="p-3.5 bg-white rounded-2xl shadow-md border border-black/[0.06] flex items-center justify-center min-w-[176px] min-h-[176px]">
              <QRCodeSVG
                value={shareUrl}
                size={148}
                level="M"
                includeMargin={false}
                title={qrLabel}
                aria-label={qrLabel}
              />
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
                aria-label="Share URL"
                onFocus={(e) => e.currentTarget.select()}
                className="w-full bg-transparent border-0 px-2.5 py-1 text-xs font-mono focus:ring-0 focus:outline-none truncate"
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
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    <span>Copy</span>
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
                Configure access before creating a link
              </p>
              <p className="text-xs mt-0.5 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                Choose expiry, PIN protection, or single-use limits below, then create your link. You can update settings in place later without changing the URL.
              </p>
            </div>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="w-full px-3 py-2.5 rounded-lg text-xs bg-rose-500/10 border border-rose-500/25 flex items-center justify-between gap-3"
            style={{ color: 'var(--status-danger-text)' }}
          >
            <span className="min-w-0">{error}</span>
            <button
              type="button"
              onClick={handleRetry}
              disabled={isBusy}
              className="apple-press inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold shrink-0 border border-rose-500/30 hover:bg-rose-500/15 transition-colors disabled:opacity-50"
              style={{ color: 'var(--status-danger-text)' }}
            >
              <RotateCw className="w-3 h-3" />
              <span>Retry</span>
            </button>
          </div>
        )}

        {isEncryptedTarget && (
          <div
            className="w-full px-3.5 py-2.5 rounded-xl flex items-start gap-2.5 text-xs"
            style={{
              background: 'rgba(16, 185, 129, 0.08)',
              border: '1px solid rgba(16, 185, 129, 0.25)',
              color: 'var(--text-secondary)',
            }}
          >
            <Lock className="w-3.5 h-3.5 shrink-0 mt-0.5" style={{ color: 'var(--success)' }} />
            <span>
              {hasHttps
                ? 'Encrypted file · Share the passphrase separately so your recipient can unlock it in their browser.'
                : 'Encrypted file · Share the passphrase separately. Enable HTTPS on this host so recipients can unlock it in their browser.'}
            </span>
          </div>
        )}

        {/* Settings Stack */}
        {!isLoading && (
          <div className="w-full flex flex-col gap-3.5 pt-1">
            {/* Setting 1: Expires in */}
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                Expires in
              </span>
              <div
                className="inline-flex items-center p-0.5 rounded-lg"
                style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                role="group"
                aria-label="Link expiration duration"
              >
                {EXPIRY_OPTIONS.map((opt) => {
                  const active = expiresIn === opt.key;
                  return (
                    <button
                      key={opt.key}
                      type="button"
                      disabled={isBusy}
                      aria-pressed={active}
                      onClick={() => void applySettings({ expiresIn: opt.key, requirePin, singleUse })}
                      className={`px-2.5 py-1 rounded-md text-[11px] transition-colors ${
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

            {/* Setting 2: Require 4-digit PIN */}
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                  Require 4-digit PIN
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={requirePin}
                  aria-label="Require 4-digit PIN"
                  disabled={isBusy}
                  onClick={() => void applySettings({ expiresIn, requirePin: !requirePin, singleUse })}
                  className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out disabled:opacity-50 ${
                    requirePin ? 'bg-emerald-500' : 'bg-zinc-300 dark:bg-zinc-700'
                  }`}
                >
                  <span
                    className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                      requirePin ? 'translate-x-4' : 'translate-x-0'
                    }`}
                  />
                </button>
              </div>

              {requirePin && link?.pin && (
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
                          singleUse,
                          regeneratePin: true,
                        })
                      }
                      className="text-ab-textSecondary hover:text-ab-textPrimary transition-colors disabled:opacity-50"
                      title="Regenerate PIN"
                      aria-label="Regenerate PIN"
                    >
                      <RefreshCw className={`w-3 h-3 ${isUpdating ? 'animate-spin' : ''}`} />
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Setting 3: Single-use download */}
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                Single-use download
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={singleUse}
                aria-label="Single-use download"
                disabled={isBusy}
                onClick={() => void applySettings({ expiresIn, requirePin, singleUse: !singleUse })}
                className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out disabled:opacity-50 ${
                  singleUse ? 'bg-emerald-500' : 'bg-zinc-300 dark:bg-zinc-700'
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                    singleUse ? 'translate-x-4' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>

            {!link && (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleCreateLink()}
                className="ab-btn ab-btn-primary w-full h-10 text-xs mt-1"
              >
                {isCreating ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Creating Share Link…</span>
                  </>
                ) : (
                  <>
                    <Link2 className="w-3.5 h-3.5" />
                    <span>Create Share Link</span>
                  </>
                )}
              </button>
            )}
          </div>
        )}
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
            {isRevoking ? 'Revoking…' : 'Revoke Link'}
          </button>
        ) : (
          <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
            No link created yet
          </span>
        )}
        <button
          type="button"
          onClick={onClose}
          className="apple-press px-4 py-1.5 rounded-lg bg-black/[0.06] dark:bg-[#232328] hover:bg-black/[0.1] dark:hover:bg-[#2c2c32] text-xs font-medium transition-colors"
          style={{ color: 'var(--text-primary)' }}
        >
          {link ? 'Done' : 'Cancel'}
        </button>
      </div>
    </AccessibleModal>
  );
};
