import React, { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronRight,
  Download,
  Eye,
  FileText,
  Film,
  Folder,
  Image as ImageIcon,
  Loader2,
  Lock,
  LockOpen,
  Music,
  RefreshCw,
} from 'lucide-react';
import type { TranslationKey, TranslationParams } from '../i18n';
import { isAbortError } from '../utils/abortError';
import { classifyVaultFile } from '../utils/fileClassification';
import { formatByteCount } from '../utils/formatDuration';
import { buildShareEndpointUrl } from '../utils/shareUrlHelpers';
import { canPreviewSharedItem, type ShareLinkMode } from '../utils/shareLinkSync';
import { isEncryptedPayloadFilename, stripEncryptedExtension } from '../utils/e2ee';
import type { DownloadProgress } from '../utils/e2ee';
import type { DecryptStage } from '../hooks/useEncryptedFileDecrypt';
import { useFocusTransition } from '../hooks/useFocusTransition';
import { EncryptedDecryptPanel } from './EncryptedDecryptPanel';
import { LiveStatusRegion } from './LiveStatusRegion';

export interface ShareFolderEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
  fileCount: number | null;
}

interface ShareEntriesResponse {
  itemIndex: number | null;
  rootName: string;
  path: string;
  entries: ShareFolderEntry[];
}

export interface ShareFolderBrowserProps {
  token: string;
  itemIndex: number | null;
  rootName: string;
  mode: ShareLinkMode;
  verified: boolean;
  accessToken: string;
  currentPath: string;
  onNavigatePath: (nextPath: string) => void;
  expandedEncryptPath: string | null;
  onExpandEncryptPath: (entryPath: string) => void;
  onDismissEncrypt: () => void;
  autoAccept: boolean;
  singleUse: boolean;
  maxDownloads: number | null | undefined;
  isRequestingAccess: boolean;
  isPreflighting: boolean;
  isSingleUseCompleted: boolean;
  webCryptoReady: boolean;
  httpsSwitchUrl: string | null;
  httpsManualGuidance: string;
  passphrase: string;
  onPassphraseChange: (value: string) => void;
  decryptStage: DecryptStage;
  decryptProgress: DownloadProgress | null;
  decryptError: string;
  onClearDecryptError: () => void;
  decryptingItemIndex: number | null;
  decryptingSubPath: string | null;
  unlockedEntries: Record<string, string>;
  onCancelDecrypt: () => void;
  onPreviewEntry: (entry: ShareFolderEntry) => void;
  onDownloadEntry: (entry: ShareFolderEntry) => void;
  onDecryptEntry: (e: React.SubmitEvent<HTMLFormElement>, entry: ShareFolderEntry) => void;
  onUnauthorized: () => void;
  onLinkInactive: (status: number, errBody: Record<string, unknown>) => void;
  t: (key: TranslationKey, params?: TranslationParams) => string;
  compact?: boolean;
}

function renderEntryFileIcon(name: string): React.ReactNode {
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

export const ShareFolderBrowser: React.FC<ShareFolderBrowserProps> = ({
  token,
  itemIndex,
  rootName,
  mode,
  verified,
  accessToken,
  currentPath,
  onNavigatePath,
  expandedEncryptPath,
  onExpandEncryptPath,
  onDismissEncrypt,
  autoAccept,
  singleUse,
  maxDownloads,
  isRequestingAccess,
  isPreflighting,
  isSingleUseCompleted,
  webCryptoReady,
  httpsSwitchUrl,
  httpsManualGuidance,
  passphrase,
  onPassphraseChange,
  decryptStage,
  decryptProgress,
  decryptError,
  onClearDecryptError,
  decryptingItemIndex,
  decryptingSubPath,
  unlockedEntries,
  onCancelDecrypt,
  onPreviewEntry,
  onDownloadEntry,
  onDecryptEntry,
  onUnauthorized,
  onLinkInactive,
  t,
  compact = false,
}) => {
  const [reloadNonce, setReloadNonce] = useState(0);
  const [navigationSequence, setNavigationSequence] = useState(0);
  const [fetchResult, setFetchResult] = useState<{
    key: string;
    entries: ShareFolderEntry[];
    error: string | null;
  } | null>(null);
  const browserContainerRef = useRef<HTMLDivElement | null>(null);
  const activeBreadcrumbRef = useRef<HTMLButtonElement | null>(null);

  useFocusTransition({
    transitionKey: navigationSequence,
    enabled: navigationSequence > 0,
    resolveTarget: () => activeBreadcrumbRef.current,
    fallbackTarget: () => browserContainerRef.current,
  });

  const scopeKey = `${token}:${itemIndex ?? 'root'}`;
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  if (scopeKey !== prevScopeKey) {
    setPrevScopeKey(scopeKey);
    setFetchResult(null);
  }

  const requestKey = `${scopeKey}:${currentPath}:${accessToken}:${reloadNonce}`;
  const isCurrentResult = fetchResult !== null && fetchResult.key === requestKey;
  const loading = verified && !isCurrentResult;
  const entries = isCurrentResult ? fetchResult.entries : [];
  const loadError = isCurrentResult ? fetchResult.error : null;

  useEffect(() => {
    if (!verified) return;
    let cancelled = false;
    const controller = new AbortController();
    const url = buildShareEndpointUrl(token, 'entries', {
      accessToken,
      itemIndex,
      subPath: currentPath || undefined,
    });

    fetch(url, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
      .then(async (res) => {
        if (cancelled) return;
        if (res.status === 401) {
          onUnauthorized();
          return;
        }
        if (res.status === 410) {
          const errBody = (await res.json().catch(() => ({}))) as Record<string, unknown>;
          if (!cancelled) onLinkInactive(res.status, errBody);
          return;
        }
        if (!res.ok) {
          const errBody = (await res.json().catch(() => ({}))) as { status?: string; error?: string };
          if (res.status === 404 && errBody.status === 'not_found' && !currentPath) {
            onLinkInactive(res.status, errBody as Record<string, unknown>);
            return;
          }
          setFetchResult({
            key: requestKey,
            entries: [],
            error: t('shareDownload.folderLoadError'),
          });
          return;
        }
        const data = (await res.json()) as ShareEntriesResponse;
        if (cancelled) return;
        setFetchResult({
          key: requestKey,
          entries: Array.isArray(data.entries) ? data.entries : [],
          error: null,
        });
      })
      .catch((err) => {
        if (cancelled || isAbortError(err)) return;
        setFetchResult({
          key: requestKey,
          entries: [],
          error: t('shareDownload.folderLoadError'),
        });
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [accessToken, currentPath, itemIndex, onLinkInactive, onUnauthorized, requestKey, t, token, verified]);

  const segments = currentPath ? currentPath.split('/').filter(Boolean) : [];
  const hasEncryptedChild = entries.some(
    (entry) => !entry.isDirectory && isEncryptedPayloadFilename(entry.name)
  );

  const navigateToPath = (nextPath: string) => {
    if (nextPath !== currentPath) {
      setNavigationSequence((seq) => seq + 1);
    }
    onNavigatePath(nextPath);
  };

  const testIdSuffix = itemIndex !== null ? `item-${itemIndex}` : 'root';

  return (
    <div
      ref={browserContainerRef}
      tabIndex={-1}
      className={`rounded-xl overflow-hidden focus:outline-none ${compact ? 'mt-2.5' : ''}`}
      style={{
        background: compact ? 'var(--surface-alt)' : 'var(--surface)',
        border: '1px solid var(--border)',
      }}
      data-testid={`share-folder-browser-${testIdSuffix}`}
    >
      <nav
        aria-label={t('shareDownload.folderBreadcrumbAria')}
        className="px-3 py-2 flex items-center gap-1 overflow-x-auto text-xs"
        style={{
          background: compact ? 'var(--surface)' : 'var(--surface-alt)',
          borderBottom: '1px solid var(--border)',
        }}
        data-testid={`share-folder-breadcrumbs-${testIdSuffix}`}
      >
        <ol className="flex items-center gap-1 min-w-0">
          <li className="flex items-center gap-1 shrink-0">
            <button
              ref={segments.length === 0 ? activeBreadcrumbRef : undefined}
              type="button"
              onClick={() => navigateToPath('')}
              aria-current={segments.length === 0 ? 'location' : undefined}
              className={`inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
                segments.length === 0 ? 'font-semibold' : 'hover:underline'
              }`}
              style={{
                color: segments.length === 0 ? 'var(--text-primary)' : 'var(--text-secondary)',
              }}
              data-testid={`share-folder-crumb-root-${testIdSuffix}`}
            >
              <Folder className="w-3.5 h-3.5 text-amber-500 shrink-0" aria-hidden="true" />
              <span className="truncate max-w-[160px]">{rootName}</span>
            </button>
          </li>
          {segments.map((seg, idx) => {
            const targetPath = segments.slice(0, idx + 1).join('/');
            const isLast = idx === segments.length - 1;
            return (
              <li key={targetPath} className="flex items-center gap-1 shrink-0">
                <ChevronRight
                  className="w-3.5 h-3.5 rtl:rotate-180 shrink-0"
                  style={{ color: 'var(--text-tertiary)' }}
                  aria-hidden="true"
                />
                <button
                  ref={isLast ? activeBreadcrumbRef : undefined}
                  type="button"
                  onClick={() => navigateToPath(targetPath)}
                  aria-current={isLast ? 'location' : undefined}
                  className={`px-1.5 py-0.5 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
                    isLast ? 'font-semibold' : 'hover:underline'
                  }`}
                  style={{
                    color: isLast ? 'var(--text-primary)' : 'var(--text-secondary)',
                  }}
                  data-testid={`share-folder-crumb-${idx}`}
                >
                  <span className="truncate max-w-[140px] block">{seg}</span>
                </button>
              </li>
            );
          })}
        </ol>
      </nav>

      {hasEncryptedChild && !webCryptoReady && (
        <div
          className="px-3 py-2.5 text-xs space-y-2"
          style={{
            background: 'var(--surface)',
            borderBottom: '1px solid var(--border)',
          }}
        >
          <p className="font-semibold" style={{ color: 'var(--text-primary)' }}>
            {t('shareDownload.webCryptoRequired')}
          </p>
          <p style={{ color: 'var(--text-secondary)' }}>
            {httpsSwitchUrl ? t('shareDownload.switchToHttps') : httpsManualGuidance}
          </p>
          {httpsSwitchUrl && (
            <a href={httpsSwitchUrl} className="ab-btn ab-btn-success w-full h-9 text-xs">
              <Lock className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('shareDownload.switchToHttps')}</span>
            </a>
          )}
        </div>
      )}

      <LiveStatusRegion
        politeness="polite"
        active={loading}
        className="px-3 py-6 flex items-center justify-center gap-2 text-xs"
        style={{ color: 'var(--text-secondary)' }}
        data-testid={`share-folder-loading-${testIdSuffix}`}
      >
        <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
        <span>{t('common.loading')}</span>
      </LiveStatusRegion>

      <LiveStatusRegion
        politeness="assertive"
        active={!loading && Boolean(loadError)}
        className="px-3 py-4 flex items-center justify-between gap-2 text-xs"
        data-testid={`share-folder-error-${testIdSuffix}`}
      >
        <span style={{ color: 'var(--status-danger-text)' }}>{loadError}</span>
        <button
          type="button"
          onClick={() => {
            setNavigationSequence((seq) => seq + 1);
            setReloadNonce((n) => n + 1);
          }}
          className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] shrink-0"
        >
          <RefreshCw className="w-3 h-3" aria-hidden="true" />
          <span>{t('common.retry')}</span>
        </button>
      </LiveStatusRegion>

      <LiveStatusRegion
        politeness="polite"
        active={!loading && !loadError && entries.length === 0}
        className="px-3 py-6 text-center text-xs"
        style={{ color: 'var(--text-secondary)' }}
        data-testid={`share-folder-empty-${testIdSuffix}`}
      >
        {t('shareDownload.emptyFolder')}
      </LiveStatusRegion>

      {!loading && !loadError && entries.length > 0 && (
        <div className="divide-y max-h-72 overflow-y-auto" style={{ borderColor: 'var(--border)' }}>
          {entries.map((entry) => {
            if (entry.isDirectory) {
              return (
                <button
                  key={entry.path}
                  type="button"
                  onClick={() => navigateToPath(entry.path)}
                  aria-label={t('shareDownload.openFolderAria', { name: entry.name })}
                  className="w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-start hover:bg-black/[0.03] dark:hover:bg-white/[0.04] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] focus-visible:ring-inset"
                  style={{ borderColor: 'var(--border)' }}
                  data-testid={`share-folder-dir-${entry.path}`}
                >
                  <div className="min-w-0 flex items-center gap-2.5">
                    <Folder className="w-4 h-4 text-amber-500 shrink-0" aria-hidden="true" />
                    <div className="min-w-0">
                      <div
                        className="text-xs font-medium truncate"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {entry.name}
                      </div>
                      <div
                        className="text-[11px] font-mono tabular-nums"
                        style={{ color: 'var(--text-tertiary)' }}
                      >
                        {entry.fileCount !== null
                          ? `${t('shareDownload.folderItemCount', { count: entry.fileCount })} · `
                          : ''}
                        {formatByteCount(entry.size)}
                      </div>
                    </div>
                  </div>
                  <ChevronRight
                    className="w-4 h-4 rtl:rotate-180 shrink-0"
                    style={{ color: 'var(--text-tertiary)' }}
                    aria-hidden="true"
                  />
                </button>
              );
            }

            const entryIsEncrypted = isEncryptedPayloadFilename(entry.name);
            const displayName = entryIsEncrypted ? stripEncryptedExtension(entry.name) : entry.name;
            const unlockKey = `${itemIndex ?? 'root'}:${entry.path}`;
            const isUnlocked = Boolean(unlockedEntries[unlockKey]);
            const isExpanded =
              entryIsEncrypted && webCryptoReady && expandedEncryptPath === entry.path;
            const isThisEntryDecrypting =
              decryptStage !== 'idle' &&
              decryptingItemIndex === itemIndex &&
              decryptingSubPath === entry.path;
            const canPreview = canPreviewSharedItem({
              mode,
              verified,
              autoAccept,
              singleUse,
              maxDownloads,
              isDirectory: false,
              name: entry.name,
            });

            return (
              <div
                key={entry.path}
                className="px-3.5 py-2.5"
                style={{ borderColor: 'var(--border)' }}
                data-testid={`share-folder-file-${entry.path}`}
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0 flex items-center gap-2.5">
                    {renderEntryFileIcon(displayName)}
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className="text-xs font-medium truncate"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {displayName}
                        </span>
                        {entryIsEncrypted && (
                          <span
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold shrink-0"
                            style={{
                              background: 'rgba(16, 185, 129, 0.12)',
                              border: '1px solid rgba(16, 185, 129, 0.28)',
                              color: 'var(--status-success-text)',
                            }}
                          >
                            {isUnlocked ? (
                              <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                            ) : (
                              <Lock className="w-3 h-3" aria-hidden="true" />
                            )}
                            <span>{t('shareDownload.encryptedItemBadge')}</span>
                          </span>
                        )}
                      </div>
                      <div
                        className="text-[11px] font-mono tabular-nums"
                        style={{ color: 'var(--text-tertiary)' }}
                      >
                        {formatByteCount(entry.size)}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {canPreview && (
                      <button
                        type="button"
                        onClick={() => onPreviewEntry(entry)}
                        className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] shrink-0"
                        aria-label={t('fileTransfer.previewItemAria', { name: entry.name })}
                        data-testid={`share-folder-preview-${entry.path}`}
                      >
                        <Eye className="w-3 h-3" aria-hidden="true" />
                        <span>{t('common.preview')}</span>
                      </button>
                    )}
                    {entryIsEncrypted ? (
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
                            onExpandEncryptPath(entry.path);
                          }}
                          className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] shrink-0"
                          aria-label={t('shareDownload.unlockItemAria', { name: displayName })}
                          data-testid={`share-folder-unlock-${entry.path}`}
                        >
                          <LockOpen className="w-3 h-3" aria-hidden="true" />
                          <span>{t('shareDownload.unlock')}</span>
                        </button>
                      )
                    ) : (
                      <button
                        type="button"
                        disabled={isRequestingAccess || isPreflighting || isSingleUseCompleted}
                        onClick={() => onDownloadEntry(entry)}
                        className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] shrink-0"
                        aria-label={t('shareDownload.downloadItemAria', { name: entry.name })}
                        data-testid={`share-folder-download-${entry.path}`}
                      >
                        <Download className="w-3 h-3" aria-hidden="true" />
                        <span>{t('shareDownload.downloadNow')}</span>
                      </button>
                    )}
                  </div>
                </div>

                {isExpanded && (
                  <EncryptedDecryptPanel
                    layout="compact"
                    webCryptoReady={webCryptoReady}
                    httpsSwitchUrl={httpsSwitchUrl}
                    manualHttpsGuidance={httpsManualGuidance}
                    passphrase={passphrase}
                    onPassphraseChange={(value) => {
                      onPassphraseChange(value);
                      if (decryptError) onClearDecryptError();
                    }}
                    isDecrypting={isThisEntryDecrypting}
                    decryptStage={decryptStage}
                    decryptProgress={decryptProgress}
                    errorMessage={decryptError || null}
                    onSubmit={(e) => onDecryptEntry(e, entry)}
                    testIdPrefix={`share-folder-decrypt-${entry.path}`}
                    formTestId={`share-folder-decrypt-form-${entry.path}`}
                    inputId={`share-folder-passphrase-${entry.path}`}
                    inputTestId={`share-folder-passphrase-${entry.path}`}
                    inputPlaceholder={t('shareDownload.bundlePassphrasePlaceholder')}
                    inputAriaLabel={t('shareDownload.bundlePassphrasePlaceholder')}
                    inputSize="md"
                    inputDisabled={decryptStage !== 'idle' || isRequestingAccess}
                    progressBarTestId={`share-folder-decrypt-progressbar-${entry.path}`}
                    errorTestId={`share-folder-decrypt-error-${entry.path}`}
                    decryptingStageLabel={t('shareDownload.decrypting')}
                    downloadingStageLabel={t('shareDownload.downloadingEncrypted')}
                    surfaceBackground={compact ? 'var(--surface)' : 'var(--surface-alt)'}
                    formClassName="mt-2.5 flex flex-col gap-2"
                    onDismiss={onDismissEncrypt}
                    dismissDisabled={decryptStage !== 'idle' || isRequestingAccess}
                    dismissTestId={`share-folder-decrypt-cancel-${entry.path}`}
                    formActions={
                      <>
                        {isThisEntryDecrypting && (
                          <button
                            type="button"
                            onClick={onCancelDecrypt}
                            className="ab-btn ab-btn-ghost h-9 px-3 text-xs whitespace-nowrap shrink-0"
                            data-testid={`share-folder-decrypt-cancel-${entry.path}`}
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
                          data-testid={`share-folder-unlock-submit-${entry.path}`}
                        >
                          {isThisEntryDecrypting || isRequestingAccess ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                          ) : (
                            <LockOpen className="w-3.5 h-3.5" aria-hidden="true" />
                          )}
                          <span>
                            {isThisEntryDecrypting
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
    </div>
  );
};
