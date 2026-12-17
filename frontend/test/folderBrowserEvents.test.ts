import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  shouldRefreshFolderForFileDeleted,
  shouldRefreshFolderForFilesArrived,
  shouldRefreshFolderForVaultChanged,
} from '../src/utils/folderBrowserEvents.ts';

describe('folderBrowserEvents', () => {
  describe('shouldRefreshFolderForVaultChanged', () => {
    it('returns true when detail is missing (backwards compatibility)', () => {
      assert.equal(shouldRefreshFolderForVaultChanged(undefined, 'Photos'), true);
      assert.equal(shouldRefreshFolderForVaultChanged(null, 'Photos'), true);
      assert.equal(shouldRefreshFolderForVaultChanged({}, 'Photos'), true);
    });

    it('returns true when fullRefresh is true even if affectedFolders is empty', () => {
      assert.equal(
        shouldRefreshFolderForVaultChanged({ affectedFolders: [], fullRefresh: true }, 'Photos'),
        true
      );
    });

    it('returns true when affectedFolders includes the open folder', () => {
      assert.equal(
        shouldRefreshFolderForVaultChanged({ affectedFolders: ['Docs', 'Photos'], fullRefresh: false }, 'Photos'),
        true
      );
    });

    it('returns false when affectedFolders only contains unrelated folders or is empty with fullRefresh false', () => {
      assert.equal(
        shouldRefreshFolderForVaultChanged({ affectedFolders: ['Docs'], fullRefresh: false }, 'Photos'),
        false
      );
      assert.equal(
        shouldRefreshFolderForVaultChanged({ affectedFolders: [], fullRefresh: false }, 'Photos'),
        false
      );
    });
  });

  describe('shouldRefreshFolderForFileDeleted', () => {
    it('returns true when deleted filename is inside the open folder or is the folder itself', () => {
      assert.equal(shouldRefreshFolderForFileDeleted({ filename: 'Photos/sub/img.png' }, 'Photos'), true);
      assert.equal(shouldRefreshFolderForFileDeleted({ filename: 'Photos' }, 'Photos'), true);
      assert.equal(shouldRefreshFolderForFileDeleted({ filenames: ['Docs/a.txt', 'Photos/b.txt'] }, 'Photos'), true);
    });

    it('returns false for unrelated files or sibling prefix folders', () => {
      assert.equal(shouldRefreshFolderForFileDeleted({ filename: 'readme.txt' }, 'Photos'), false);
      assert.equal(shouldRefreshFolderForFileDeleted({ filename: 'Photos2/img.png' }, 'Photos'), false);
      assert.equal(shouldRefreshFolderForFileDeleted({ filenames: ['Docs/a.txt'] }, 'Photos'), false);
    });

    it('falls back to true when detail has no filenames', () => {
      assert.equal(shouldRefreshFolderForFileDeleted({}, 'Photos'), true);
    });
  });

  describe('shouldRefreshFolderForFilesArrived', () => {
    it('returns true when arrived files match by folder or relativePath', () => {
      assert.equal(
        shouldRefreshFolderForFilesArrived({ files: [{ name: 'img.png', folder: 'Photos' }] }, 'Photos'),
        true
      );
      assert.equal(
        shouldRefreshFolderForFilesArrived({ files: [{ name: 'img.png', relativePath: 'Photos/nested/img.png' }] }, 'Photos'),
        true
      );
    });

    it('returns false when arrived files are loose root files or in another folder', () => {
      assert.equal(
        shouldRefreshFolderForFilesArrived({ files: [{ name: 'notes.txt', relativePath: 'notes.txt', folder: null }] }, 'Photos'),
        false
      );
      assert.equal(
        shouldRefreshFolderForFilesArrived({ files: [{ name: 'a.txt', relativePath: 'PhotosBackup/a.txt', folder: 'PhotosBackup' }] }, 'Photos'),
        false
      );
      assert.equal(shouldRefreshFolderForFilesArrived({ files: [] }, 'Photos'), false);
    });
  });
});
