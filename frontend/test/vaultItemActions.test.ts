import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildVaultItemInteractiveSurfaceProps,
  formatDecryptButtonLabel,
  formatDownloadButtonLabel,
  getDecryptProgressBarWidth,
  hasActiveShareLink,
  normalizeVaultShareRelPath,
} from '../src/utils/vaultItemActions.ts';

describe('vaultItemActions utilities', () => {
  describe('normalizeVaultShareRelPath and hasActiveShareLink', () => {
    it('normalizes backslashes, duplicate slashes, and leading/trailing slashes', () => {
      assert.equal(normalizeVaultShareRelPath('/docs//report.pdf/'), 'docs/report.pdf');
      assert.equal(normalizeVaultShareRelPath('\\\\folder\\\\sub\\file.txt\\'), 'folder/sub/file.txt');
      assert.equal(normalizeVaultShareRelPath('///'), '');
      assert.equal(normalizeVaultShareRelPath('photo.png'), 'photo.png');
    });

    it('detects active share links after normalizing paths', () => {
      const activePaths = new Set(['photo.png', 'Design_Assets/hero.png']);

      assert.equal(hasActiveShareLink(activePaths, 'photo.png'), true);
      assert.equal(hasActiveShareLink(activePaths, '/Design_Assets//hero.png/'), true);
      assert.equal(hasActiveShareLink(activePaths, 'Design_Assets\\hero.png'), true);
      assert.equal(hasActiveShareLink(activePaths, 'missing.pdf'), false);
    });

    it('returns false for null, undefined, empty sets, or blank paths', () => {
      assert.equal(hasActiveShareLink(null, 'photo.png'), false);
      assert.equal(hasActiveShareLink(undefined, 'photo.png'), false);
      assert.equal(hasActiveShareLink(new Set(), 'photo.png'), false);
      assert.equal(hasActiveShareLink(new Set(['photo.png']), '///'), false);
    });
  });

  describe('formatDownloadButtonLabel', () => {
    it('formats idle Save and ZIP labels for files and directories', () => {
      assert.equal(
        formatDownloadButtonLabel({
          layout: 'list',
          isDirectory: false,
          isDownloading: false,
          idleSaveLabel: 'Save',
          queuedLabel: 'Queued',
        }),
        'Save'
      );
      assert.equal(
        formatDownloadButtonLabel({
          layout: 'grid',
          isDirectory: true,
          isDownloading: false,
          idleSaveLabel: 'Save',
          queuedLabel: 'Queued',
        }),
        'ZIP'
      );
    });

    it('formats queued state when downloading without active status', () => {
      assert.equal(
        formatDownloadButtonLabel({
          layout: 'list',
          isDirectory: false,
          isDownloading: true,
          activeDownload: { status: 'queued', percent: 0 },
          idleSaveLabel: 'Save',
          queuedLabel: 'Queued',
        }),
        'Queued'
      );
      assert.equal(
        formatDownloadButtonLabel({
          layout: 'folder',
          isDirectory: false,
          isDownloading: true,
          activeDownload: null,
          idleSaveLabel: 'Save',
          queuedLabel: 'Active',
        }),
        'Active'
      );
    });

    it('formats active progress with speed and elapsed time in list and grid views', () => {
      assert.equal(
        formatDownloadButtonLabel({
          layout: 'list',
          isDirectory: false,
          isDownloading: true,
          activeDownload: { status: 'active', percent: 42.6, speedMBs: 18.4, elapsedSecs: 3.5 },
          idleSaveLabel: 'Save',
          queuedLabel: 'Queued',
        }),
        '43% · 18.4 MB/s · 3.50s'
      );
      assert.equal(
        formatDownloadButtonLabel({
          layout: 'grid',
          isDirectory: true,
          isDownloading: true,
          activeDownload: { status: 'active', percent: 75, elapsedSecs: 12 },
          idleSaveLabel: 'Save',
          queuedLabel: 'Queued',
        }),
        '75% · 12.0s'
      );
    });

    it('formats compact percentage-only active progress in folder view', () => {
      assert.equal(
        formatDownloadButtonLabel({
          layout: 'folder',
          isDirectory: false,
          isDownloading: true,
          activeDownload: { status: 'active', percent: 64.2, speedMBs: 22.1, elapsedSecs: 4 },
          idleSaveLabel: 'Save',
          queuedLabel: 'Active',
        }),
        '64%'
      );
    });
  });

  describe('formatDecryptButtonLabel and getDecryptProgressBarWidth', () => {
    it('returns idle label when not decrypting', () => {
      assert.equal(
        formatDecryptButtonLabel({
          layout: 'list',
          isDecrypting: false,
          idleLabel: 'Decrypt & Save',
        }),
        'Decrypt & Save'
      );
      assert.equal(
        formatDecryptButtonLabel({
          layout: 'folder',
          isDecrypting: false,
          idleLabel: 'Decrypt & Download',
        }),
        'Decrypt & Download'
      );
    });

    it('formats decrypting stage labels for list/folder vs grid', () => {
      assert.equal(
        formatDecryptButtonLabel({
          layout: 'list',
          isDecrypting: true,
          decryptStage: 'decrypting',
          idleLabel: 'Decrypt & Save',
        }),
        'Decrypting file...'
      );
      assert.equal(
        formatDecryptButtonLabel({
          layout: 'grid',
          isDecrypting: true,
          decryptStage: 'decrypting',
          idleLabel: 'Decrypt & Save',
        }),
        'Decrypting...'
      );
    });

    it('formats downloading encrypted payload progress for determinate and indeterminate states', () => {
      assert.equal(
        formatDecryptButtonLabel({
          layout: 'list',
          isDecrypting: true,
          decryptStage: 'downloading',
          decryptProgress: { loaded: 524288, total: 1048576, percent: 50 },
          idleLabel: 'Decrypt & Save',
        }),
        'Downloading 50% · 512 KB / 1 MB'
      );
      assert.equal(
        formatDecryptButtonLabel({
          layout: 'list',
          isDecrypting: true,
          decryptStage: 'downloading',
          decryptProgress: { loaded: 2048, total: 0, percent: null },
          idleLabel: 'Decrypt & Save',
        }),
        'Downloading 2 KB'
      );
      assert.equal(
        formatDecryptButtonLabel({
          layout: 'grid',
          isDecrypting: true,
          decryptStage: 'downloading',
          decryptProgress: { loaded: 524288, total: 1048576, percent: 50 },
          idleLabel: 'Decrypt & Save',
        }),
        '50%'
      );
      assert.equal(
        formatDecryptButtonLabel({
          layout: 'grid',
          isDecrypting: true,
          decryptStage: 'downloading',
          decryptProgress: { loaded: 2048, total: 0, percent: null },
          idleLabel: 'Decrypt & Save',
        }),
        'Downloading...'
      );
    });

    it('computes clamped progress bar width for decrypt stages', () => {
      assert.equal(getDecryptProgressBarWidth('decrypting', { loaded: 50, total: 100, percent: 50 }), '100%');
      assert.equal(getDecryptProgressBarWidth('downloading', { loaded: 50, total: 100, percent: 62 }), '62%');
      assert.equal(getDecryptProgressBarWidth('downloading', { loaded: 50, total: 0, percent: null }), '15%');
      assert.equal(getDecryptProgressBarWidth('downloading', null), '15%');
      assert.equal(getDecryptProgressBarWidth('downloading', { loaded: 200, total: 100, percent: 140 }), '100%');
    });
  });

  describe('buildVaultItemInteractiveSurfaceProps', () => {
    it('builds folder open surface props for directories', () => {
      const onOpenFolder = () => {};
      const onPreview = () => {};
      const props = buildVaultItemInteractiveSurfaceProps({
        name: 'Photos',
        isDirectory: true,
        canPreview: false,
        onOpenFolder,
        onPreview,
      });
      assert.equal(props.onClick, onOpenFolder);
      assert.equal(props['aria-label'], 'Open folder Photos');
    });

    it('builds preview surface props for previewable files', () => {
      const onPreview = () => {};
      const props = buildVaultItemInteractiveSurfaceProps({
        name: 'vacation.jpg',
        isDirectory: false,
        canPreview: true,
        onPreview,
      });
      assert.equal(props.onClick, onPreview);
      assert.equal(props['aria-label'], 'Preview vacation.jpg');
    });

    it('returns empty props for non-previewable files or when callbacks are omitted', () => {
      assert.deepEqual(
        buildVaultItemInteractiveSurfaceProps({
          name: 'archive.bin',
          isDirectory: false,
          canPreview: false,
          onPreview: () => {},
        }),
        {}
      );
      assert.deepEqual(
        buildVaultItemInteractiveSurfaceProps({
          name: 'Photos',
          isDirectory: true,
          canPreview: true,
          onPreview: () => {},
        }),
        {}
      );
      assert.deepEqual(
        buildVaultItemInteractiveSurfaceProps({
          name: 'vacation.jpg',
          isDirectory: false,
          canPreview: true,
        }),
        {}
      );
    });
  });
});
