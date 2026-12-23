import { useCallback, useEffect, useRef, useState } from 'react';
import {
  buildHttpsSwitchUrl,
  decryptBufferAesGcm,
  isWebCryptoAvailable,
  readResponseWithProgress,
  type DecryptedPayload,
  type DownloadProgress,
} from '../utils/e2ee';

export type DecryptStage = 'idle' | 'downloading' | 'decrypting';

export interface DecryptCacheEntry {
  key: string;
  bytes: Uint8Array<ArrayBuffer>;
}

export interface DecryptAndSaveSuccess {
  decrypted: DecryptedPayload;
  blobUrl: string;
  durationMs: number;
}

export const DECRYPT_FETCH_ABORT = Symbol('DECRYPT_FETCH_ABORT');
export type DecryptFetchResult = Response | typeof DECRYPT_FETCH_ABORT;

export interface DecryptAndSaveOptions {
  cacheKey: string;
  fallbackName: string;
  fallbackTotalBytes?: number;
  passphrase?: string;
  fetchCiphertext: () => Promise<DecryptFetchResult>;
  revokeAfterMs?: number;
  onSuccess?: (result: DecryptAndSaveSuccess) => void;
  emptyPassphraseError?: string;
  fallbackDecryptError?: string;
}

export type DecryptAndSaveResult =
  | { status: 'success'; decrypted: DecryptedPayload; blobUrl: string; durationMs: number }
  | { status: 'aborted' }
  | { status: 'error'; error: string };

export interface ExecuteEncryptedFileDecryptCallbacks {
  getCache: () => DecryptCacheEntry | null;
  setCache: (entry: DecryptCacheEntry | null) => void;
  setIsDecrypting: (value: boolean) => void;
  setDecryptStage: (stage: DecryptStage) => void;
  setDecryptProgress: (progress: DownloadProgress | null) => void;
  setDecryptError: (error: string) => void;
  clearPassphrase: () => void;
}

export interface ExecuteEncryptedFileDecryptOptions extends DecryptAndSaveOptions {
  passphrase: string;
}

const WEB_CRYPTO_REQUIRED_ERROR = 'Private decryption requires a secure HTTPS connection.';
const DEFAULT_EMPTY_PASSPHRASE_ERROR = 'Enter the passphrase to unlock this file.';
const DEFAULT_FALLBACK_DECRYPT_ERROR = 'Decryption failed';

function getNowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

export async function executeEncryptedFileDecrypt(
  options: ExecuteEncryptedFileDecryptOptions,
  callbacks: ExecuteEncryptedFileDecryptCallbacks
): Promise<DecryptAndSaveResult> {
  const {
    cacheKey,
    fallbackName,
    fallbackTotalBytes,
    passphrase,
    fetchCiphertext,
    revokeAfterMs,
    onSuccess,
    emptyPassphraseError = DEFAULT_EMPTY_PASSPHRASE_ERROR,
    fallbackDecryptError = DEFAULT_FALLBACK_DECRYPT_ERROR,
  } = options;

  if (!isWebCryptoAvailable()) {
    callbacks.setDecryptError(WEB_CRYPTO_REQUIRED_ERROR);
    return { status: 'error', error: WEB_CRYPTO_REQUIRED_ERROR };
  }
  if (!passphrase) {
    callbacks.setDecryptError(emptyPassphraseError);
    return { status: 'error', error: emptyPassphraseError };
  }

  callbacks.setIsDecrypting(true);
  callbacks.setDecryptError('');

  try {
    const startedAt = getNowMs();
    const cached = callbacks.getCache();
    let cipherBytes = cached && cached.key === cacheKey ? cached.bytes : null;

    if (!cipherBytes) {
      const totalBytes =
        typeof fallbackTotalBytes === 'number' && fallbackTotalBytes > 0 ? fallbackTotalBytes : 0;
      callbacks.setDecryptStage('downloading');
      callbacks.setDecryptProgress({
        loaded: 0,
        total: totalBytes,
        percent: totalBytes > 0 ? 0 : null,
      });

      const response = await fetchCiphertext();
      if (response === DECRYPT_FETCH_ABORT) {
        return { status: 'aborted' };
      }

      cipherBytes = await readResponseWithProgress(response, fallbackTotalBytes, (progress) => {
        callbacks.setDecryptProgress(progress);
      });
      callbacks.setCache({ key: cacheKey, bytes: cipherBytes });
    }

    callbacks.setDecryptStage('decrypting');
    await new Promise((resolve) => setTimeout(resolve, 0));

    const decrypted = await decryptBufferAesGcm(cipherBytes, passphrase, fallbackName);
    const blob = new Blob([decrypted.bytes], { type: decrypted.mimeType });
    const blobUrl = URL.createObjectURL(blob);

    const anchor = document.createElement('a');
    anchor.href = blobUrl;
    anchor.download = decrypted.name;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);

    if (typeof revokeAfterMs === 'number') {
      setTimeout(() => URL.revokeObjectURL(blobUrl), revokeAfterMs);
    }

    const durationMs = Math.max(1, Math.round(getNowMs() - startedAt));
    callbacks.clearPassphrase();
    onSuccess?.({ decrypted, blobUrl, durationMs });

    return { status: 'success', decrypted, blobUrl, durationMs };
  } catch (err) {
    const message =
      err instanceof Error && err.message ? err.message : fallbackDecryptError;
    callbacks.setDecryptError(message);
    return { status: 'error', error: message };
  } finally {
    callbacks.setIsDecrypting(false);
    callbacks.setDecryptStage('idle');
  }
}

export interface UseEncryptedFileDecryptOptions {
  httpsPort?: number | null;
  resetKey?: string | null;
}

export interface UseEncryptedFileDecryptResult {
  passphrase: string;
  setPassphrase: (value: string) => void;
  isDecrypting: boolean;
  decryptStage: DecryptStage;
  decryptProgress: DownloadProgress | null;
  decryptError: string;
  setDecryptError: (value: string) => void;
  webCryptoReady: boolean;
  httpsSwitchUrl: string | null;
  hasCachedCiphertext: (cacheKey: string) => boolean;
  clearCache: () => void;
  reset: () => void;
  decryptAndSave: (options: DecryptAndSaveOptions) => Promise<DecryptAndSaveResult>;
}

export function useEncryptedFileDecrypt({
  httpsPort,
  resetKey,
}: UseEncryptedFileDecryptOptions = {}): UseEncryptedFileDecryptResult {
  const [passphrase, setPassphraseState] = useState('');
  const [isDecrypting, setIsDecrypting] = useState(false);
  const [decryptStage, setDecryptStage] = useState<DecryptStage>('idle');
  const [decryptProgress, setDecryptProgress] = useState<DownloadProgress | null>(null);
  const [decryptError, setDecryptError] = useState('');
  const [prevResetKey, setPrevResetKey] = useState(resetKey);

  const cacheRef = useRef<DecryptCacheEntry | null>(null);
  const passphraseRef = useRef('');

  if (resetKey !== prevResetKey) {
    setPrevResetKey(resetKey);
    setPassphraseState('');
    setIsDecrypting(false);
    setDecryptStage('idle');
    setDecryptProgress(null);
    setDecryptError('');
  }

  useEffect(() => {
    cacheRef.current = null;
    passphraseRef.current = '';
  }, [resetKey]);

  const setPassphrase = useCallback((value: string) => {
    passphraseRef.current = value;
    setPassphraseState(value);
  }, []);

  const clearCache = useCallback(() => {
    cacheRef.current = null;
  }, []);

  const hasCachedCiphertext = useCallback((cacheKey: string) => {
    return Boolean(cacheRef.current && cacheRef.current.key === cacheKey);
  }, []);

  const reset = useCallback(() => {
    cacheRef.current = null;
    passphraseRef.current = '';
    setPassphraseState('');
    setIsDecrypting(false);
    setDecryptStage('idle');
    setDecryptProgress(null);
    setDecryptError('');
  }, []);

  const decryptAndSave = useCallback((options: DecryptAndSaveOptions) => {
    const activePassphrase =
      options.passphrase !== undefined ? options.passphrase : passphraseRef.current;

    return executeEncryptedFileDecrypt(
      {
        ...options,
        passphrase: activePassphrase,
      },
      {
        getCache: () => cacheRef.current,
        setCache: (entry) => {
          cacheRef.current = entry;
        },
        setIsDecrypting,
        setDecryptStage,
        setDecryptProgress,
        setDecryptError,
        clearPassphrase: () => {
          passphraseRef.current = '';
          setPassphraseState('');
        },
      }
    );
  }, []);

  const webCryptoReady = isWebCryptoAvailable();
  const httpsSwitchUrl = buildHttpsSwitchUrl(httpsPort);

  return {
    passphrase,
    setPassphrase,
    isDecrypting,
    decryptStage,
    decryptProgress,
    decryptError,
    setDecryptError,
    webCryptoReady,
    httpsSwitchUrl,
    hasCachedCiphertext,
    clearCache,
    reset,
    decryptAndSave,
  };
}
