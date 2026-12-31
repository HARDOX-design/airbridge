import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  encodeVaultPathSegments,
  getParentVaultDir,
  getVaultBreadcrumbs,
  getVaultItemRelPath,
  isSameOrDescendantPath,
  joinVaultPath,
  normalizeVaultDir,
  prefixUploadRelativePath,
  shouldRefreshDirForVaultEvent,
} from '../src/utils/vaultExplorer.ts';

describe('vaultExplorer helpers', () => {
  it('normalizes directory paths safely', () => {
    assert.equal(normalizeVaultDir(''), '');
    assert.equal(normalizeVaultDir('///'), '');
    assert.equal(normalizeVaultDir('/a/b/'), 'a/b');
    assert.equal(normalizeVaultDir('a\\b\\c\\'), 'a/b/c');
    assert.equal(normalizeVaultDir('a//b///c'), 'a/b/c');
  });

  it('joins and computes parent directory paths', () => {
    assert.equal(joinVaultPath('', 'notes.txt'), 'notes.txt');
    assert.equal(joinVaultPath('docs/2026', 'notes.txt'), 'docs/2026/notes.txt');
    assert.equal(getParentVaultDir(''), '');
    assert.equal(getParentVaultDir('docs'), '');
    assert.equal(getParentVaultDir('docs/2026'), 'docs');
    assert.equal(getParentVaultDir('docs/2026/q1'), 'docs/2026');
  });

  it('encodes path segments without encoding slashes', () => {
    assert.equal(encodeVaultPathSegments('My Folder/sub #1/file name.txt'), 'My%20Folder/sub%20%231/file%20name.txt');
  });

  it('builds clickable breadcrumbs from root to active directory', () => {
    assert.deepEqual(getVaultBreadcrumbs('', 'Vault'), [{ label: 'Vault', path: '' }]);
    assert.deepEqual(getVaultBreadcrumbs('projects/airbridge/docs', 'Vault'), [
      { label: 'Vault', path: '' },
      { label: 'projects', path: 'projects' },
      { label: 'airbridge', path: 'projects/airbridge' },
      { label: 'docs', path: 'projects/airbridge/docs' },
    ]);
  });

  it('resolves item relPath from server field or currentDir fallback', () => {
    assert.equal(getVaultItemRelPath({ name: 'a.txt', relPath: 'x/y/a.txt' }, 'other'), 'x/y/a.txt');
    assert.equal(getVaultItemRelPath({ name: 'a.txt' }, 'x/y'), 'x/y/a.txt');
    assert.equal(getVaultItemRelPath({ name: 'a.txt' }, ''), 'a.txt');
  });

  it('detects self or descendant folder move targets', () => {
    assert.equal(isSameOrDescendantPath('docs', 'docs'), true);
    assert.equal(isSameOrDescendantPath('docs', 'docs/sub'), true);
    assert.equal(isSameOrDescendantPath('docs', 'docs/sub/deep'), true);
    assert.equal(isSameOrDescendantPath('docs', 'docs-archive'), false);
    assert.equal(isSameOrDescendantPath('docs', ''), false);
    assert.equal(isSameOrDescendantPath('docs/a', 'docs'), false);
  });

  it('prefixes upload relative paths when targeting a nested folder', () => {
    assert.equal(prefixUploadRelativePath('photo.jpg', ''), 'photo.jpg');
    assert.equal(prefixUploadRelativePath('photo.jpg', 'albums/2026'), 'albums/2026/photo.jpg');
    assert.equal(
      prefixUploadRelativePath('sub/photo.jpg', 'albums/2026'),
      'albums/2026/sub/photo.jpg'
    );
  });

  it('filters WebSocket refresh events for the active directory', () => {
    assert.equal(shouldRefreshDirForVaultEvent({ filename: 'a/b.txt' }, ''), true);
    assert.equal(shouldRefreshDirForVaultEvent(undefined, 'projects/docs'), true);
    assert.equal(shouldRefreshDirForVaultEvent({ fullRefresh: true }, 'projects/docs'), true);
    assert.equal(shouldRefreshDirForVaultEvent({ filename: 'projects/docs/readme.md' }, 'projects/docs'), true);
    assert.equal(shouldRefreshDirForVaultEvent({ affectedFolders: ['projects'] }, 'projects/docs'), true);
    assert.equal(shouldRefreshDirForVaultEvent({ filenames: ['unrelated/x.txt'] }, 'projects/docs'), false);
    assert.equal(shouldRefreshDirForVaultEvent({ filename: 'other/file.txt' }, 'projects/docs'), false);
  });
});
