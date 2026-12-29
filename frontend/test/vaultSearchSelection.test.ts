import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  indexVaultFiles,
  filterIndexedVaultFiles,
} from '../src/utils/fileClassification.ts';
import {
  areAllVisibleFilesSelected,
  computeToggleSelectAll,
  getBulkDeleteFilenames,
  getVaultEmptyStateKind,
  getVisibleSelectedFiles,
  getVisibleSelectedItems,
  normalizeVaultSearchQuery,
  pruneSelectedFilesToVisible,
} from '../src/utils/vaultSearchSelection.ts';

const SAMPLE_FILES = [
  { name: 'Photos', isDirectory: true, size: 1024 },
  { name: 'Sunset.JPG', isDirectory: false, size: 4096 },
  { name: 'DemoClip.MP4', isDirectory: false, size: 8192 },
  { name: 'Quarterly-Report.pdf', isDirectory: false, size: 3072 },
  { name: 'Notes.txt', isDirectory: false, size: 512 },
];

describe('vaultSearchSelection query normalization & empty-state classification', () => {
  it('trims whitespace consistently with filterIndexedVaultFiles', () => {
    const index = indexVaultFiles(SAMPLE_FILES);

    assert.equal(normalizeVaultSearchQuery('   \t\n  '), '');
    assert.equal(normalizeVaultSearchQuery('  report  '), 'report');

    const whitespaceFiltered = filterIndexedVaultFiles(index.entries, 'all', '   ');
    assert.strictEqual(whitespaceFiltered, index.entries);

    const paddedMatch = filterIndexedVaultFiles(index.entries, 'all', '  report  ').map(
      (entry) => entry.file.name
    );
    assert.deepEqual(paddedMatch, ['Quarterly-Report.pdf']);
  });

  it('distinguishes truly empty vault from zero-match search results', () => {
    assert.equal(getVaultEmptyStateKind(0, 0, ''), 'vault-empty');
    assert.equal(getVaultEmptyStateKind(0, 0, 'quarterly-2025'), 'vault-empty');
    assert.equal(getVaultEmptyStateKind(5, 0, 'quarterly-2025'), 'no-matches');
    assert.equal(getVaultEmptyStateKind(5, 0, '  quarterly-2025  '), 'no-matches');
    assert.equal(getVaultEmptyStateKind(5, 2, 'pdf'), 'none');
    assert.equal(getVaultEmptyStateKind(5, 5, '   '), 'none');
  });
});

describe('vaultSearchSelection visible-scoped bulk selection', () => {
  it('intersects and prunes offscreen or removed entries on filter and file-list changes', () => {
    const index = indexVaultFiles(SAMPLE_FILES);
    const docsOnly = filterIndexedVaultFiles(index.entries, 'docs', '').map((e) => e.file);
    assert.deepEqual(
      docsOnly.map((f) => f.name),
      ['Quarterly-Report.pdf', 'Notes.txt']
    );

    const initialSelection = new Set(['Sunset.JPG', 'Quarterly-Report.pdf']);
    const visible = getVisibleSelectedFiles(initialSelection, docsOnly);
    assert.deepEqual([...visible], ['Quarterly-Report.pdf']);

    const pruned = pruneSelectedFilesToVisible(initialSelection, docsOnly);
    assert.deepEqual([...pruned], ['Quarterly-Report.pdf']);

    // Referentially stable when all selected items are already visible
    const stable = pruneSelectedFilesToVisible(pruned, docsOnly);
    assert.strictEqual(stable, pruned);

    // Simulates deleting the last docs file so the docs tab disappears and falls back to remaining files
    const remainingFiles = SAMPLE_FILES.filter((f) => f.name !== 'Quarterly-Report.pdf' && f.name !== 'Notes.txt');
    const afterDeletion = pruneSelectedFilesToVisible(pruned, remainingFiles);
    assert.equal(afterDeletion.size, 0);
  });

  it('selects visible items on toggleSelectAll when hidden and visible counts match', () => {
    const index = indexVaultFiles(SAMPLE_FILES);
    const docsVisible = filterIndexedVaultFiles(index.entries, 'docs', '').map((e) => e.file);
    assert.equal(docsVisible.length, 2);

    // 2 hidden media items selected, 0 of the 2 visible docs selected (counts both equal 2)
    const hiddenSelection = new Set(['Sunset.JPG', 'DemoClip.MP4']);
    assert.equal(areAllVisibleFilesSelected(hiddenSelection, docsVisible), false);

    // Clicking toggleSelectAll must select all 2 visible docs rather than clearing selection
    const toggledOn = computeToggleSelectAll(hiddenSelection, docsVisible);
    assert.deepEqual([...toggledOn].sort(), ['Notes.txt', 'Quarterly-Report.pdf']);
    assert.equal(areAllVisibleFilesSelected(toggledOn, docsVisible), true);

    // Clicking toggleSelectAll again when all visible items are selected clears selection
    const toggledOff = computeToggleSelectAll(toggledOn, docsVisible);
    assert.equal(toggledOff.size, 0);

    // Empty visible list never reports all-selected
    assert.equal(areAllVisibleFilesSelected(new Set(['Notes.txt']), []), false);
  });

  it('excludes offscreen items from bulk share targets and bulk delete payloads', () => {
    const index = indexVaultFiles(SAMPLE_FILES);
    const searchVisible = filterIndexedVaultFiles(index.entries, 'all', 'report').map(
      (e) => e.file
    );
    assert.deepEqual(
      searchVisible.map((f) => f.name),
      ['Quarterly-Report.pdf']
    );

    const mixedSelection = new Set(['Sunset.JPG', 'Quarterly-Report.pdf', 'Photos']);

    const bulkShareItems = getVisibleSelectedItems(mixedSelection, searchVisible);
    assert.deepEqual(
      bulkShareItems.map((f) => f.name),
      ['Quarterly-Report.pdf']
    );

    const bulkDeleteNames = getBulkDeleteFilenames(mixedSelection, searchVisible);
    assert.deepEqual(bulkDeleteNames, ['Quarterly-Report.pdf']);

    // Zero-match search produces empty share & delete lists
    const zeroMatch = filterIndexedVaultFiles(index.entries, 'all', 'quarterly-2025').map(
      (e) => e.file
    );
    assert.deepEqual(getVisibleSelectedItems(mixedSelection, zeroMatch), []);
    assert.deepEqual(getBulkDeleteFilenames(mixedSelection, zeroMatch), []);
  });
});

describe('FileTransfer root Vault search & bulk selection integration contract', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const fileTransferSrc = fs.readFileSync(
    path.resolve(testDir, '../src/components/FileTransfer.tsx'),
    'utf8'
  );

  it('wires inline search clear with focus restoration and colocated role="status" live region', () => {
    assert.ok(
      fileTransferSrc.includes('data-testid="vault-search-clear"'),
      'FileTransfer must render an inline clear button in the root Vault search bar'
    );
    assert.ok(
      fileTransferSrc.includes("trimmedSearchQuery ? 'pe-9' : 'pe-3'"),
      'FileTransfer search input must reserve pe-9 padding when the inline clear button is shown'
    );
    assert.ok(
      fileTransferSrc.includes('scheduleFocus(() => searchInputRef.current)'),
      'Clearing root Vault search must restore focus to the search input'
    );
    assert.ok(
      fileTransferSrc.includes('data-testid="vault-search-status"') &&
        fileTransferSrc.includes('role="status"'),
      'FileTransfer must render a colocated role="status" live region for search announcements'
    );
  });

  it('renders a dedicated zero-match recovery card separate from the empty vault upload hint', () => {
    assert.ok(
      fileTransferSrc.includes('allFiles.length === 0 ?'),
      'FileTransfer must guard fileTransfer.vaultEmpty and vaultEmptyHint behind allFiles.length === 0'
    );
    assert.ok(
      fileTransferSrc.includes('data-testid="vault-no-matches-state"') &&
        fileTransferSrc.includes('data-testid="vault-clear-search-btn"'),
      'FileTransfer must render a dedicated zero-match card with a Clear search recovery button'
    );
    assert.ok(
      fileTransferSrc.includes("t('folderBrowser.noMatchingFilesTitle')") &&
        fileTransferSrc.includes("t('fileTransfer.noMatchingFilesDesc', { query: trimmedSearchQuery })"),
      'Zero-match card must display No matching files title and active query context'
    );
  });

  it('scopes bulk bar, share modal, delete payload, and ConfirmModal to visibleSelectedFiles', () => {
    assert.ok(
      fileTransferSrc.includes('getVisibleSelectedFiles(selectedFiles, filteredFiles)'),
      'FileTransfer must derive visibleSelectedFiles from selectedFiles and filteredFiles'
    );
    assert.ok(
      fileTransferSrc.includes('pruneSelectedFilesToVisible(selectedFiles, filteredFiles)'),
      'FileTransfer must prune offscreen selections when filters or files change'
    );
    assert.ok(
      fileTransferSrc.includes('computeToggleSelectAll(prev, filteredFiles)'),
      'toggleSelectAll must use visible-scoped computeToggleSelectAll'
    );
    assert.ok(
      fileTransferSrc.includes('getVisibleSelectedItems(\n      visibleSelectedFiles,\n      filteredFiles'),
      'openBulkShareModal must scope items to visibleSelectedFiles and filteredFiles'
    );
    assert.ok(
      fileTransferSrc.includes('getBulkDeleteFilenames(visibleSelectedFiles, filteredFiles)'),
      'executeBulkDelete must scope /api/files/bulk-delete filenames to visibleSelectedFiles and filteredFiles'
    );
    assert.ok(
      fileTransferSrc.includes('!activeOpenedFolder && visibleSelectedFiles.size > 0'),
      'Bulk action bar visibility must bind to visibleSelectedFiles.size'
    );
  });
});
