import React, { useState, useEffect, useCallback, useId, useRef } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { X, RefreshCw, Check, Copy, Lock, Loader2 } from 'lucide-react';
import type { ServerInfo } from '../hooks/useWebSocket';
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

interface ShareLinkRecord {
  id: string;
  token: string;
  sharePath: string;
  path: string;
  name: string;
  isDirectory: boolean;
  size: number;
  fileCount: number | null;
  createdAt: number;
  expiresAt: number;
  expiresIn: string;
  requirePin: boolean;
  pin: string | null;
  singleUse: boolean;
  downloadCount: number;
  revoked: boolean;
}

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
  const [isUpdating, setIsUpdating] = useState(false);
  const [isRevoking, setIsRevoking] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const activeLinkIdRef = useRef<string | null>(null);

  const useHttps = hasHttps && protocol === 'https';

  const baseOrigin = serverInfo
    ? useHttps
      ? `https://${serverInfo.primaryIp}:${serverInfo.httpsPort}`
      : `http://${serverInfo.primaryIp}:${serverInfo.port}`
    : typeof window !== 'undefined'
      ? serverOrigin()
      : '';

  const shareUrl = link ? `${baseOrigin}${link.sharePath}` : '';

  const createLink = useCallback(
    async (
      relPath: string,
      opts: { expiresIn: ExpiryOption; requirePin: boolean; singleUse: boolean },
      previousLinkId?: string | null
    ) => {
      setError('');
      const res = await fetch(serverUrl('/api/share-links'), {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          path: relPath,
          expiresIn: opts.expiresIn,
          requirePin: opts.requirePin,
          singleUse: opts.singleUse,
        }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Could not create share link');
      }
      const created = (await res.json()) as ShareLinkRecord;
      if (previousLinkId && previousLinkId !== created.id) {
        void fetch(serverUrl(`/api/share-links/${encodeURIComponent(previousLinkId)}`), {
          method: 'DELETE',
          headers: getAuthHeaders(),
        }).catch(() => {});
      }
      return created;
    },
    []
  );

  const targetRelPath = target?.relPath ?? null;
  const [prevTargetRelPath, setPrevTargetRelPath] = useState<string | null>(targetRelPath);
  if (targetRelPath !== prevTargetRelPath) {
    setPrevTargetRelPath(targetRelPath);
    if (!targetRelPath) {
      setLink(null);
      setError('');
      setCopied(false);
      setIsLoading(false);
    } else {
      setProtocol(isEncryptedTarget && hasHttps ? 'https' : 'http');
      setIsLoading(true);
      setError('');
      setCopied(false);
    }
  }

  useEffect(() => {
    if (!target) {
      activeLinkIdRef.current = null;
      return;
    }

    let cancelled = false;

    (async () => {
      try {
        const listRes = await fetch(
          serverUrl(`/api/share-links?path=${encodeURIComponent(target.relPath)}`),
          { headers: getAuthHeaders({ Accept: 'application/json' }) }
        );
        if (listRes.ok) {
          const data = (await listRes.json()) as { links?: ShareLinkRecord[] };
          const existing = Array.isArray(data.links) && data.links.length > 0 ? data.links[0] : null;
          if (existing && !cancelled) {
            setLink(existing);
            activeLinkIdRef.current = existing.id;
            setExpiresIn(
              existing.expiresIn === '15m' || existing.expiresIn === '24h' ? existing.expiresIn : '1h'
            );
            setRequirePin(Boolean(existing.requirePin));
            setSingleUse(Boolean(existing.singleUse));
            return;
          }
        }

        const created = await createLink(target.relPath, {
          expiresIn: '1h',
          requirePin: false,
          singleUse: false,
        });
        if (!cancelled) {
          setLink(created);
          activeLinkIdRef.current = created.id;
          setExpiresIn('1h');
          setRequirePin(Boolean(created.requirePin));
          setSingleUse(Boolean(created.singleUse));
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to create share link');
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [target, createLink]);

  const applySettings = async (next: {
    expiresIn: ExpiryOption;
    requirePin: boolean;
    singleUse: boolean;
  }) => {
    if (!target) return;
    setExpiresIn(next.expiresIn);
    setRequirePin(next.requirePin);
    setSingleUse(next.singleUse);
    setIsUpdating(true);
    try {
      const created = await createLink(target.relPath, next, activeLinkIdRef.current);
      setLink(created);
      activeLinkIdRef.current = created.id;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update share link');
    } finally {
      setIsUpdating(false);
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
      activeLinkIdRef.current = null;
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
              {target.name} · {formatByteCount(target.size)} - Guest sees only this{' '}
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
          {isLoading ? (
            <Loader2 className="w-7 h-7 animate-spin text-zinc-400" />
          ) : shareUrl ? (
            <QRCodeSVG
              value={shareUrl}
              size={148}
              level="M"
              includeMargin={false}
              title={qrLabel}
              aria-label={qrLabel}
            />
          ) : (
            <span className="text-xs text-zinc-500 px-3 text-center">Link unavailable</span>
          )}
        </div>

        {/* Recessed Link Box */}
        <div
          className="w-full flex items-center gap-2 p-1.5 rounded-xl"
          style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
        >
          <input
            type="text"
            readOnly
            value={isLoading ? 'Generating scoped link…' : shareUrl}
            aria-label="Scoped share URL"
            onFocus={(e) => e.currentTarget.select()}
            className="w-full bg-transparent border-0 px-2.5 py-1 text-xs font-mono focus:ring-0 focus:outline-none truncate"
            style={{ color: 'var(--text-primary)' }}
          />
          <button
            type="button"
            onClick={() => void handleCopy()}
            disabled={!shareUrl || isLoading}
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

        {error && (
          <div
            role="alert"
            className="w-full px-3 py-2 rounded-lg text-xs bg-rose-500/10 border border-rose-500/25 text-ab-statusDanger"
          >
            {error}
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
                    disabled={isLoading || isUpdating}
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
                disabled={isLoading || isUpdating}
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
                    disabled={isUpdating}
                    onClick={() => void applySettings({ expiresIn, requirePin: true, singleUse })}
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
              disabled={isLoading || isUpdating}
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
        </div>
      </div>

      {/* Modal Footer */}
      <div
        className="px-6 py-4 flex items-center justify-between gap-3"
        style={{ background: 'var(--surface-alt)', borderTop: '1px solid var(--border)' }}
      >
        <button
          type="button"
          disabled={!link || isLoading || isRevoking}
          onClick={() => void handleRevoke()}
          className="apple-press px-3.5 py-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 text-ab-statusDanger hover:bg-rose-500/20 text-xs font-medium transition-colors disabled:opacity-40"
        >
          {isRevoking ? 'Revoking…' : 'Revoke Link'}
        </button>
        <button
          type="button"
          onClick={onClose}
          className="apple-press px-4 py-1.5 rounded-lg bg-black/[0.06] dark:bg-[#232328] hover:bg-black/[0.1] dark:hover:bg-[#2c2c32] text-xs font-medium transition-colors"
          style={{ color: 'var(--text-primary)' }}
        >
          Done
        </button>
      </div>
    </AccessibleModal>
  );
};
