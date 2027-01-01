import { evaluateStagingCapacity } from './stagingQueue.ts';
import { formatByteCount } from './formatDuration.ts';
import { isWebCryptoAvailable } from './e2ee.ts';
import type { TranslationKey, TranslationParams } from '../i18n/types.ts';

export type UploadValidationCode =
  | 'room_locked'
  | 'uploads_disabled'
  | 'over_capacity'
  | 'encryption_requires_https'
  | 'encryption_passphrase_required';

export interface UploadValidationFailure {
  ok: false;
  code: UploadValidationCode;
  messageKey: TranslationKey;
  messageParams?: TranslationParams;
}

export interface UploadValidationSuccess {
  ok: true;
}

export type UploadValidationResult = UploadValidationSuccess | UploadValidationFailure;

export interface ValidatePreUploadParams {
  isOfficeLocked: boolean;
  isHost: boolean;
  allowUploads?: boolean;
  /** 'stage' reports app.roomLockedStage; 'send' reports app.roomLockedSend */
  lockAction?: 'stage' | 'send';
  /** When provided, enforces evaluateStagingCapacity(totalBytes, availableUploadBytes) */
  totalBytes?: number;
  availableUploadBytes?: number | null;
  /** When true and encryptEnabled is set, enforces WebCrypto availability and non-empty passphrase */
  checkEncryption?: boolean;
  encryptEnabled?: boolean;
  encryptPassphrase?: string;
  /** Optional override for deterministic unit testing */
  webCryptoReady?: boolean;
}

export type TranslateFn = (key: TranslationKey, params?: TranslationParams) => string;

/**
 * Shared pre-upload validation helper used by handleGlobalUpload, executeUpload,
 * handleSendStaged, and CameraRapidSnap guarded submission.
 */
export function validatePreUpload({
  isOfficeLocked,
  isHost,
  allowUploads,
  lockAction = 'send',
  totalBytes,
  availableUploadBytes,
  checkEncryption = false,
  encryptEnabled = false,
  encryptPassphrase = '',
  webCryptoReady,
}: ValidatePreUploadParams): UploadValidationResult {
  if (isOfficeLocked) {
    return {
      ok: false,
      code: 'room_locked',
      messageKey: lockAction === 'stage' ? 'app.roomLockedStage' : 'app.roomLockedSend',
    };
  }

  if (!isHost && allowUploads === false) {
    return {
      ok: false,
      code: 'uploads_disabled',
      messageKey: 'app.uploadsDisabledByHost',
    };
  }

  if (totalBytes !== undefined) {
    const capacity = evaluateStagingCapacity(totalBytes, availableUploadBytes);
    if (capacity.isOverCapacity) {
      return {
        ok: false,
        code: 'over_capacity',
        messageKey: 'app.hostDiskSpaceShortfall',
        messageParams: { size: formatByteCount(capacity.shortfallBytes) },
      };
    }
  }

  if (checkEncryption && encryptEnabled) {
    const hasWebCrypto = webCryptoReady ?? isWebCryptoAvailable();
    if (!hasWebCrypto) {
      return {
        ok: false,
        code: 'encryption_requires_https',
        messageKey: 'app.encryptionRequiresHttps',
      };
    }
    if (!encryptPassphrase) {
      return {
        ok: false,
        code: 'encryption_passphrase_required',
        messageKey: 'app.encryptionPassphraseRequired',
      };
    }
  }

  return { ok: true };
}

export function formatUploadValidationError(
  failure: UploadValidationFailure,
  t: TranslateFn,
): string {
  return t(failure.messageKey, failure.messageParams);
}
