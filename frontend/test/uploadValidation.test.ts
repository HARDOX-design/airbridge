import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadLocaleCatalog, translate } from '../src/i18n/locale.ts';
import type { TranslationKey, TranslationParams } from '../src/i18n/types.ts';
import {
  formatUploadValidationError,
  validatePreUpload,
} from '../src/utils/uploadValidation.ts';
import {
  createCameraSnapFile,
  executeGuardedCameraSnapSubmission,
  resolveCameraSnapDispatchMode,
} from '../src/utils/cameraSnap.ts';
import type { TraversedFile } from '../src/utils/folderUpload.ts';

const t = (key: TranslationKey, params?: TranslationParams) => translate('en', key, params);

function makeSnapItem(name = 'IMG_001.jpg', bytes = 1024, note = 'Receipt'): TraversedFile {
  const raw = new File([new Uint8Array(bytes)], name, { type: 'image/jpeg' });
  const prepared = createCameraSnapFile(raw, note, 1700000000000);
  return { file: prepared, relativePath: prepared.name };
}

describe('shared pre-upload validation helper (validatePreUpload)', () => {
  before(async () => {
    await loadLocaleCatalog('en');
  });

  it('blocks uploads when the room is locked with action-specific messages', () => {
    const stageRes = validatePreUpload({
      isOfficeLocked: true,
      isHost: false,
      lockAction: 'stage',
    });
    assert.equal(stageRes.ok, false);
    if (!stageRes.ok) {
      assert.equal(stageRes.code, 'room_locked');
      assert.equal(stageRes.messageKey, 'app.roomLockedStage');
      assert.equal(formatUploadValidationError(stageRes, t), t('app.roomLockedStage'));
    }

    const sendRes = validatePreUpload({
      isOfficeLocked: true,
      isHost: true,
      lockAction: 'send',
    });
    assert.equal(sendRes.ok, false);
    if (!sendRes.ok) {
      assert.equal(sendRes.code, 'room_locked');
      assert.equal(sendRes.messageKey, 'app.roomLockedSend');
      assert.equal(formatUploadValidationError(sendRes, t), t('app.roomLockedSend'));
    }
  });

  it('blocks non-host uploads when allowUploads is false but permits the host', () => {
    const peerRes = validatePreUpload({
      isOfficeLocked: false,
      isHost: false,
      allowUploads: false,
    });
    assert.equal(peerRes.ok, false);
    if (!peerRes.ok) {
      assert.equal(peerRes.code, 'uploads_disabled');
      assert.equal(peerRes.messageKey, 'app.uploadsDisabledByHost');
    }

    const hostRes = validatePreUpload({
      isOfficeLocked: false,
      isHost: true,
      allowUploads: false,
    });
    assert.equal(hostRes.ok, true);
  });

  it('blocks uploads that exceed availableUploadBytes with formatted shortfall', () => {
    const res = validatePreUpload({
      isOfficeLocked: false,
      isHost: true,
      totalBytes: 5 * 1024 * 1024,
      availableUploadBytes: 2 * 1024 * 1024,
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, 'over_capacity');
      assert.equal(res.messageKey, 'app.hostDiskSpaceShortfall');
      assert.ok(formatUploadValidationError(res, t).includes('3'));
    }
  });

  it('enforces WebCrypto availability and passphrase when checkEncryption & encryptEnabled are true', () => {
    const noHttps = validatePreUpload({
      isOfficeLocked: false,
      isHost: true,
      checkEncryption: true,
      encryptEnabled: true,
      encryptPassphrase: 'secret',
      webCryptoReady: false,
    });
    assert.equal(noHttps.ok, false);
    if (!noHttps.ok) {
      assert.equal(noHttps.code, 'encryption_requires_https');
      assert.equal(noHttps.messageKey, 'app.encryptionRequiresHttps');
    }

    const emptyPass = validatePreUpload({
      isOfficeLocked: false,
      isHost: true,
      checkEncryption: true,
      encryptEnabled: true,
      encryptPassphrase: '',
      webCryptoReady: true,
    });
    assert.equal(emptyPass.ok, false);
    if (!emptyPass.ok) {
      assert.equal(emptyPass.code, 'encryption_passphrase_required');
      assert.equal(emptyPass.messageKey, 'app.encryptionPassphraseRequired');
    }

    const valid = validatePreUpload({
      isOfficeLocked: false,
      isHost: true,
      checkEncryption: true,
      encryptEnabled: true,
      encryptPassphrase: 'correct-horse-battery',
      webCryptoReady: true,
    });
    assert.equal(valid.ok, true);
  });
});

describe('guarded CameraRapidSnap submission routing', () => {
  before(async () => {
    await loadLocaleCatalog('en');
  });

  it('resolves direct mode only when instantSend is on and no items are staged', () => {
    assert.equal(resolveCameraSnapDispatchMode({ instantSend: true, stagedItemCount: 0 }), 'direct');
    assert.equal(resolveCameraSnapDispatchMode({ instantSend: false, stagedItemCount: 0 }), 'stage');
    assert.equal(resolveCameraSnapDispatchMode({ instantSend: true, stagedItemCount: 2 }), 'stage');
  });

  it('dispatches directly with currentVaultDir prefixing and selectedTargetIds when E2EE is valid under Instant Send', async () => {
    const executed: Array<{ files: TraversedFile[]; targetIds?: string[]; silent?: boolean }> = [];
    const staged: Array<{ files: TraversedFile[]; dir?: string }> = [];

    const result = await executeGuardedCameraSnapSubmission({
      files: [makeSnapItem('IMG_001.jpg', 2048, 'Invoice')],
      isOfficeLocked: false,
      isHost: false,
      allowUploads: true,
      availableUploadBytes: 1024 * 1024,
      currentVaultDir: 'Finance/Receipts',
      selectedTargetIds: ['dev-macbook'],
      instantSend: true,
      stagedItemCount: 0,
      stagedTotalBytes: 0,
      encryptEnabled: true,
      encryptPassphrase: 'top-secret-passphrase',
      webCryptoReady: true,
      t,
      executeUpload: async (files, targetIds, options) => {
        executed.push({ files, targetIds, silent: options?.silent });
        return true;
      },
      stageUpload: (files, _isFromInput, _targets, dir) => {
        staged.push({ files, dir });
      },
    });

    assert.deepEqual(result, { accepted: true });
    assert.equal(staged.length, 0);
    assert.equal(executed.length, 1);
    assert.deepEqual(executed[0].targetIds, ['dev-macbook']);
    assert.equal(executed[0].silent, true);
    assert.equal(executed[0].files[0].relativePath, 'Finance/Receipts/Invoice_1700000000000.jpg');
  });

  it('routes to staging with currentVaultDir when instantSend is off or staged items exist', async () => {
    const executed: TraversedFile[][] = [];
    const staged: Array<{ files: TraversedFile[]; dir?: string }> = [];

    const stageFirstRes = await executeGuardedCameraSnapSubmission({
      files: [makeSnapItem('IMG_002.jpg', 1024, 'Notes')],
      isOfficeLocked: false,
      isHost: true,
      allowUploads: true,
      availableUploadBytes: 1024 * 1024,
      currentVaultDir: 'Meetings/Q1',
      selectedTargetIds: ['dev-ipad'],
      instantSend: false,
      stagedItemCount: 0,
      stagedTotalBytes: 0,
      encryptEnabled: false,
      encryptPassphrase: '',
      webCryptoReady: true,
      t,
      executeUpload: async (files) => {
        executed.push(files);
        return true;
      },
      stageUpload: (files, _isFromInput, _targets, dir) => {
        staged.push({ files, dir });
      },
    });

    assert.deepEqual(stageFirstRes, { accepted: true });
    assert.equal(executed.length, 0);
    assert.equal(staged.length, 1);
    assert.equal(staged[0].dir, 'Meetings/Q1');

    const withQueueRes = await executeGuardedCameraSnapSubmission({
      files: [makeSnapItem('IMG_003.jpg', 1024, 'Diagram')],
      isOfficeLocked: false,
      isHost: true,
      allowUploads: true,
      availableUploadBytes: 1024 * 1024,
      currentVaultDir: 'Meetings/Q1',
      selectedTargetIds: [],
      instantSend: true,
      stagedItemCount: 3,
      stagedTotalBytes: 4096,
      encryptEnabled: false,
      encryptPassphrase: '',
      webCryptoReady: true,
      t,
      executeUpload: async (files) => {
        executed.push(files);
        return true;
      },
      stageUpload: (files, _isFromInput, _targets, dir) => {
        staged.push({ files, dir });
      },
    });

    assert.deepEqual(withQueueRes, { accepted: true });
    assert.equal(executed.length, 0);
    assert.equal(staged.length, 2);
    assert.equal(staged[1].dir, 'Meetings/Q1');
  });

  it('rejects with inline error and skips dispatch when passphrase is missing, room is locked, uploads disabled, or quota exceeded', async () => {
    let called = 0;
    const base = {
      files: [makeSnapItem('IMG_004.jpg', 4096, 'Passport')],
      isOfficeLocked: false,
      isHost: false,
      allowUploads: true,
      availableUploadBytes: 1024 * 1024,
      currentVaultDir: 'Docs',
      selectedTargetIds: ['dev-1'],
      instantSend: true,
      stagedItemCount: 0,
      stagedTotalBytes: 0,
      encryptEnabled: true,
      encryptPassphrase: '',
      webCryptoReady: true,
      t,
      executeUpload: async () => {
        called += 1;
        return true;
      },
      stageUpload: () => {
        called += 1;
      },
    };

    const missingPass = await executeGuardedCameraSnapSubmission(base);
    assert.equal(missingPass.accepted, false);
    if (!missingPass.accepted) {
      assert.equal(missingPass.error, t('app.encryptionPassphraseRequired'));
    }

    const locked = await executeGuardedCameraSnapSubmission({
      ...base,
      isOfficeLocked: true,
      encryptPassphrase: 'pw',
    });
    assert.equal(locked.accepted, false);
    if (!locked.accepted) {
      assert.equal(locked.error, t('app.roomLockedSend'));
    }

    const disabled = await executeGuardedCameraSnapSubmission({
      ...base,
      allowUploads: false,
      encryptPassphrase: 'pw',
    });
    assert.equal(disabled.accepted, false);
    if (!disabled.accepted) {
      assert.equal(disabled.error, t('app.uploadsDisabledByHost'));
    }

    const overQuota = await executeGuardedCameraSnapSubmission({
      ...base,
      availableUploadBytes: 1024,
      encryptPassphrase: 'pw',
    });
    assert.equal(overQuota.accepted, false);
    if (!overQuota.accepted) {
      assert.ok(overQuota.error.includes('Not enough space on host'));
    }

    const stagedOverQuota = await executeGuardedCameraSnapSubmission({
      ...base,
      instantSend: false,
      stagedItemCount: 1,
      stagedTotalBytes: 8192,
      availableUploadBytes: 10000,
      encryptEnabled: false,
    });
    assert.equal(stagedOverQuota.accepted, false);
    if (!stagedOverQuota.accepted) {
      assert.ok(stagedOverQuota.error.includes('Not enough space on host'));
    }

    assert.equal(called, 0, 'Blocked submissions must never invoke executeUpload or stageUpload');
  });
});
