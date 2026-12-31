import { useCallback, useEffect, useRef, useState } from 'react';
import { translateShareError } from '../i18n/locale';
import type {
  SupportedLocale,
  TranslationKey,
  TranslationParams,
} from '../i18n/types';
import {
  buildShareDecryptCacheKey,
  resolveShareErrorMode,
  type ShareLinkMode,
} from '../utils/shareLinkSync';
import {
  DECRYPT_FETCH_ABORT,
  DECRYPT_HEADER_UNSUPPORTED,
  useEncryptedFileDecrypt,
  type DecryptStage,
} from './useEncryptedFileDecrypt';
import type { DownloadProgress } from '../utils/e2ee';

export type ShareEncryptedErrorStatus =
  | 'not_found'
  | 'revoked'
  | 'expired'
  | 'exhausted'
  | 'unavailable'
  | 'error';

export interface ShareEncryptedErrorPayload {
  status: ShareEncryptedErrorStatus;
  message: string;
  mode?: ShareLinkMode;
  isFallback?: boolean;
}

export interface ShareEncryptedTargetItem {
  index: number;
  name: string;
  size: number;
}

export interface ShareEncryptedMeta {
  mode: ShareLinkMode;
  name: string;
  size: number;
  items: ShareEncryptedTargetItem[];
  httpsPort?: number | null;
}

export interface ShareEncryptedResponseContext {
  locale: SupportedLocale;
  metaMode: ShareLinkMode;
  t: (key: TranslationKey, params?: TranslationParams) => string;
  allowUnsupportedHeader?: boolean;
  onBeforeAbortOrThrow?: () => void;
  onUnauthorized: (message: string) => void;
  onForbidden: (message: string) => void;
  onUnavailable: (error: ShareEncryptedErrorPayload) => void;
  clearPassphrase: () => void;
}

export type ShareEncryptedResponseOutcome =
  | 'ok'
  | typeof DECRYPT_FETCH_ABORT
  | typeof DECRYPT_HEADER_UNSUPPORTED;

export async function handleShareEncryptedHttpResponse(
  res: Response,
  context: ShareEncryptedResponseContext
): Promise<ShareEncryptedResponseOutcome> {
  if (res.status === 401) {
    context.onBeforeAbortOrThrow?.();
    context.onUnauthorized(context.t('shareDownload.pinRequired'));
    return DECRYPT_FETCH_ABORT;
  }

  if (res.status === 403) {
    context.onBeforeAbortOrThrow?.();
    context.clearPassphrase();
    context.onForbidden(context.t('shareDownload.hostApprovalRequired'));
    return DECRYPT_FETCH_ABORT;
  }

  if (res.status === 410 || res.status === 404) {
    context.onBeforeAbortOrThrow?.();
    context.clearPassphrase();
    const errBody = await res.json().catch(() => ({}));
    const resolved = translateShareError(
      context.locale,
      errBody.errorCode,
      { waitSeconds: errBody.waitSeconds ?? '' },
      errBody.error,
      'shareDownload.linkInactive'
    );
    context.onUnavailable({
      status:
        (errBody.status as ShareEncryptedErrorStatus) ||
        (res.status === 404 ? 'not_found' : 'expired'),
      message: resolved.text,
      mode: resolveShareErrorMode(errBody.mode, context.metaMode, errBody.error || resolved.text),
      isFallback: resolved.isFallback,
    });
    return DECRYPT_FETCH_ABORT;
  }

  if (context.allowUnsupportedHeader && res.status === 415) {
    return DECRYPT_HEADER_UNSUPPORTED;
  }

  if (!res.ok) {
    context.onBeforeAbortOrThrow?.();
    throw new Error(context.t('shareDownload.encryptedDownloadFailed', { status: res.status }));
  }

  return 'ok';
}

export interface ShareEncryptedSubTarget {
  subPath: string;
  name: string;
  size: number;
}

export interface UseShareEncryptedDownloadOptions {
  token: string;
  meta: ShareEncryptedMeta | null;
  locale: SupportedLocale;
  t: (key: TranslationKey, params?: TranslationParams) => string;
  buildDownloadUrl: (itemIndex: number | null, approvalToken?: string, subPath?: string | null) => string;
  buildEncryptedHeaderUrl: (
    itemIndex: number | null,
    approvalToken?: string,
    subPath?: string | null
  ) => string;
  onUnauthorized: (message: string) => void;
  onForbidden: (message: string) => void;
  onUnavailable: (error: ShareEncryptedErrorPayload) => void;
  onDecryptSuccess: (
    decryptedName: string,
    itemIndex: number | null,
    subPath?: string | null
  ) => void;
}

export type ShareHttpsRecoveryMode = 'none' | 'switch' | 'manual';

export function resolveShareHttpsRecoveryMode(
  webCryptoReady: boolean,
  httpsSwitchUrl: string | null
): ShareHttpsRecoveryMode {
  if (webCryptoReady) return 'none';
  return httpsSwitchUrl ? 'switch' : 'manual';
}

export interface UseShareEncryptedDownloadResult {
  passphrase: string;
  setPassphrase: (value: string) => void;
  decryptStage: DecryptStage;
  decryptProgress: DownloadProgress | null;
  decryptError: string;
  setDecryptError: (value: string) => void;
  webCryptoReady: boolean;
  httpsSwitchUrl: string | null;
  httpsRecoveryMode: ShareHttpsRecoveryMode;
  hasCachedCiphertext: (cacheKey: string) => boolean;
  cancelDecrypt: () => void;
  decryptingItemIndex: number | null;
  decryptingSubPath: string | null;
  isDecryptDownloadActive: () => boolean;
  decryptAndSaveWithUrl: (
    activePassphrase: string,
    approvalToken?: string,
    itemIndex?: number | null,
    fileHandle?: FileSystemFileHandle | null,
    subTarget?: ShareEncryptedSubTarget | null
  ) => Promise<void>;
}

export function useShareEncryptedDownload({
  token,
  meta,
  locale,
  t,
  buildDownloadUrl,
  buildEncryptedHeaderUrl,
  onUnauthorized,
  onForbidden,
  onUnavailable,
  onDecryptSuccess,
}: UseShareEncryptedDownloadOptions): UseShareEncryptedDownloadResult {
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
    cancelDecrypt,
    decryptAndSave,
  } = useEncryptedFileDecrypt({
    httpsPort: meta?.httpsPort,
    resetKey: token,
  });
  const httpsRecoveryMode = resolveShareHttpsRecoveryMode(webCryptoReady, httpsSwitchUrl);

  const [decryptingItemIndex, setDecryptingItemIndex] = useState<number | null>(null);
  const [decryptingSubPath, setDecryptingSubPath] = useState<string | null>(null);
  const [prevToken, setPrevToken] = useState(token);
  const activeDecryptDownloadRef = useRef(false);

  if (token !== prevToken) {
    setPrevToken(token);
    setDecryptingItemIndex(null);
    setDecryptingSubPath(null);
  }

  useEffect(() => {
    activeDecryptDownloadRef.current = false;
    return () => {
      activeDecryptDownloadRef.current = false;
    };
  }, [token]);

  const isDecryptDownloadActive = useCallback(() => activeDecryptDownloadRef.current, []);

  const decryptAndSaveWithUrl = useCallback(
    async (
      activePassphrase: string,
      approvalToken?: string,
      itemIndex: number | null = null,
      fileHandle?: FileSystemFileHandle | null,
      subTarget?: ShareEncryptedSubTarget | null
    ) => {
      if (!meta) return;
      const itemMeta =
        itemIndex !== null ? (meta.items.find((entry) => entry.index === itemIndex) ?? null) : null;
      const subPath = subTarget?.subPath ?? null;
      const fallbackName = subTarget ? subTarget.name : itemMeta ? itemMeta.name : meta.name;
      const fallbackTotalBytes = subTarget ? subTarget.size : itemMeta ? itemMeta.size : meta.size;
      const cacheKey = buildShareDecryptCacheKey(token, itemIndex, subPath);
      const clearPassphrase = () => setPassphrase('');

      if (itemIndex !== null) {
        setDecryptingItemIndex(itemIndex);
      }
      if (subPath) {
        setDecryptingSubPath(subPath);
      }

      try {
        await decryptAndSave({
          cacheKey,
          fallbackName,
          fallbackTotalBytes,
          passphrase: activePassphrase,
          clearPassphraseOnSuccess: itemIndex === null && !subPath,
          fileHandle,
          emptyPassphraseError: t('shareDownload.enterPassphraseError'),
          fallbackDecryptError: t('shareDownload.incorrectPassphraseError'),
          revokeAfterMs: 60_000,
          fetchHeaderPrefix: async (signal) => {
            const res = await fetch(buildEncryptedHeaderUrl(itemIndex, approvalToken, subPath), {
              credentials: 'same-origin',
              signal,
            });

            const outcome = await handleShareEncryptedHttpResponse(res, {
              locale,
              metaMode: meta.mode,
              t,
              allowUnsupportedHeader: true,
              onUnauthorized,
              onForbidden,
              onUnavailable,
              clearPassphrase,
            });
            if (outcome !== 'ok') {
              return outcome;
            }

            return new Uint8Array(await res.arrayBuffer());
          },
          fetchCiphertext: async (signal) => {
            activeDecryptDownloadRef.current = true;
            const res = await fetch(buildDownloadUrl(itemIndex, approvalToken, subPath), {
              credentials: 'same-origin',
              signal,
            });

            const outcome = await handleShareEncryptedHttpResponse(res, {
              locale,
              metaMode: meta.mode,
              t,
              onBeforeAbortOrThrow: () => {
                activeDecryptDownloadRef.current = false;
              },
              onUnauthorized,
              onForbidden,
              onUnavailable,
              clearPassphrase,
            });
            if (outcome === DECRYPT_FETCH_ABORT) {
              return DECRYPT_FETCH_ABORT;
            }

            return res;
          },
          onSuccess: ({ decrypted }) => {
            onDecryptSuccess(decrypted.name, itemIndex, subPath);
          },
        });
      } finally {
        activeDecryptDownloadRef.current = false;
        if (itemIndex !== null) {
          setDecryptingItemIndex((prev) => (prev === itemIndex ? null : prev));
        }
        if (subPath) {
          setDecryptingSubPath((prev) => (prev === subPath ? null : prev));
        }
      }
    },
    [
      buildDownloadUrl,
      buildEncryptedHeaderUrl,
      decryptAndSave,
      locale,
      meta,
      onDecryptSuccess,
      onForbidden,
      onUnauthorized,
      onUnavailable,
      setPassphrase,
      t,
      token,
    ]
  );

  return {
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
  };
}
