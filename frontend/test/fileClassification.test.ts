import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  IMAGE_EXTENSIONS,
  VIDEO_EXTENSIONS,
  AUDIO_EXTENSIONS,
  PACKAGE_EXTENSIONS,
  classifyVaultFile,
  indexVaultFiles,
  filterIndexedVaultFiles,
} from '../src/utils/fileClassification.ts';
import { formatByteCount } from '../src/utils/formatDuration.ts';

describe('classifyVaultFile', () => {
  it('classifies directories regardless of filename extension', () => {
    assert.deepEqual(classifyVaultFile('Photos', true), {
      kind: 'folder',
      label: 'FOLDER',
      type: 'folder',
    });
    assert.deepEqual(classifyVaultFile('vacation.jpg', true), {
      kind: 'folder',
      label: 'FOLDER',
      type: 'folder',
    });
    assert.deepEqual(classifyVaultFile('', true), {
      kind: 'folder',
      label: 'FOLDER',
      type: 'folder',
    });
  });

  it('classifies all supported image extensions as media', () => {
    for (const ext of IMAGE_EXTENSIONS) {
      assert.deepEqual(classifyVaultFile(`sample.${ext}`), {
        kind: 'image',
        label: ext.toUpperCase(),
        type: 'media',
      });
    }
  });

  it('classifies all supported video extensions as media', () => {
    for (const ext of VIDEO_EXTENSIONS) {
      assert.deepEqual(classifyVaultFile(`clip.${ext}`), {
        kind: 'video',
        label: ext.toUpperCase(),
        type: 'media',
      });
    }
  });

  it('classifies all supported audio extensions as media', () => {
    for (const ext of AUDIO_EXTENSIONS) {
      assert.deepEqual(classifyVaultFile(`track.${ext}`), {
        kind: 'audio',
        label: ext.toUpperCase(),
        type: 'media',
      });
    }
  });

  it('classifies apk packages as docs with APK label', () => {
    for (const ext of PACKAGE_EXTENSIONS) {
      assert.deepEqual(classifyVaultFile(`release.${ext}`), {
        kind: 'package',
        label: 'APK',
        type: 'docs',
      });
    }
  });

  it('handles mixed-case extensions consistently', () => {
    assert.deepEqual(classifyVaultFile('IMG_001.JpEg'), {
      kind: 'image',
      label: 'JPEG',
      type: 'media',
    });
    assert.deepEqual(classifyVaultFile('Movie.MKV'), {
      kind: 'video',
      label: 'MKV',
      type: 'media',
    });
    assert.deepEqual(classifyVaultFile('Podcast.FlAc'), {
      kind: 'audio',
      label: 'FLAC',
      type: 'media',
    });
    assert.deepEqual(classifyVaultFile('Installer.ApK'), {
      kind: 'package',
      label: 'APK',
      type: 'docs',
    });
  });

  it('falls back to docs for unknown extensions, extensionless names, and trailing dots', () => {
    assert.deepEqual(classifyVaultFile('report.pdf'), {
      kind: 'file',
      label: 'PDF',
      type: 'docs',
    });
    assert.deepEqual(classifyVaultFile('archive.tar.gz'), {
      kind: 'file',
      label: 'GZ',
      type: 'docs',
    });
    assert.deepEqual(classifyVaultFile('README'), {
      kind: 'file',
      label: 'README',
      type: 'docs',
    });
    assert.deepEqual(classifyVaultFile('trailing.'), {
      kind: 'file',
      label: 'FILE',
      type: 'docs',
    });
    assert.deepEqual(classifyVaultFile(''), {
      kind: 'file',
      label: 'FILE',
      type: 'docs',
    });
  });
});

describe('indexVaultFiles and filterIndexedVaultFiles', () => {
  const sampleFiles = [
    { name: 'Photos', isDirectory: true, size: 1024 },
    { name: 'vacation.jpg', isDirectory: true, size: 2048 },
    { name: 'Sunset.JPG', isDirectory: false, size: 4096 },
    { name: 'DemoClip.MKV', size: 8192 },
    { name: 'Track01.flac', size: 512 },
    { name: 'AirBridge.apk', size: 16384 },
    { name: 'Quarterly-Report.pdf', size: 3072 },
    { name: 'README', size: 256 },
    { name: 'trailing.', size: 128 },
  ];

  it('handles empty arrays cleanly with zero counts', () => {
    const index = indexVaultFiles([]);
    assert.deepEqual(index, {
      entries: [],
      folderCount: 0,
      mediaCount: 0,
      docCount: 0,
    });
    assert.deepEqual(filterIndexedVaultFiles(index.entries, 'all', ''), []);
    assert.deepEqual(filterIndexedVaultFiles(index.entries, 'media', 'sunset'), []);
  });

  it('computes single-pass counts and cached classifications matching classifyVaultFile', () => {
    const index = indexVaultFiles(sampleFiles);

    assert.equal(index.entries.length, sampleFiles.length);
    assert.equal(index.folderCount, 2);
    assert.equal(index.mediaCount, 3);
    assert.equal(index.docCount, 4);

    for (let i = 0; i < sampleFiles.length; i += 1) {
      const entry = index.entries[i];
      const expected = classifyVaultFile(sampleFiles[i].name, sampleFiles[i].isDirectory);
      assert.strictEqual(entry.file, sampleFiles[i]);
      assert.deepEqual(entry.classification, expected);
      assert.equal(entry.classification.label, expected.label);
      assert.equal(entry.nameLower, sampleFiles[i].name.toLowerCase());
    }
  });

  it('filters by category while treating directories with media-like names as folders', () => {
    const index = indexVaultFiles(sampleFiles);

    const allEntries = filterIndexedVaultFiles(index.entries, 'all', '');
    assert.strictEqual(allEntries, index.entries);

    const folderNames = filterIndexedVaultFiles(index.entries, 'folders', '').map(
      (entry) => entry.file.name
    );
    assert.deepEqual(folderNames, ['Photos', 'vacation.jpg']);

    const mediaNames = filterIndexedVaultFiles(index.entries, 'media', '').map(
      (entry) => entry.file.name
    );
    assert.deepEqual(mediaNames, ['Sunset.JPG', 'DemoClip.MKV', 'Track01.flac']);

    const docNames = filterIndexedVaultFiles(index.entries, 'docs', '').map(
      (entry) => entry.file.name
    );
    assert.deepEqual(docNames, ['AirBridge.apk', 'Quarterly-Report.pdf', 'README', 'trailing.']);
  });

  it('supports case-insensitive search, whitespace-only queries, and combined category filters', () => {
    const index = indexVaultFiles(sampleFiles);

    const whitespaceQueryResult = filterIndexedVaultFiles(index.entries, 'all', '   \t\n  ');
    assert.strictEqual(whitespaceQueryResult, index.entries);

    const jpgSearchAll = filterIndexedVaultFiles(index.entries, 'all', 'JPG').map(
      (entry) => entry.file.name
    );
    assert.deepEqual(jpgSearchAll, ['vacation.jpg', 'Sunset.JPG']);

    const jpgSearchMedia = filterIndexedVaultFiles(index.entries, 'media', 'JPG').map(
      (entry) => entry.file.name
    );
    assert.deepEqual(jpgSearchMedia, ['Sunset.JPG']);

    const jpgSearchFolders = filterIndexedVaultFiles(index.entries, 'folders', 'JPG').map(
      (entry) => entry.file.name
    );
    assert.deepEqual(jpgSearchFolders, ['vacation.jpg']);

    const docSearch = filterIndexedVaultFiles(index.entries, 'docs', 'readme').map(
      (entry) => entry.file.name
    );
    assert.deepEqual(docSearch, ['README']);
  });
});

describe('formatByteCount', () => {
  it('returns 0 B for zero, negative, and non-finite inputs', () => {
    assert.equal(formatByteCount(0), '0 B');
    assert.equal(formatByteCount(-1), '0 B');
    assert.equal(formatByteCount(-1024 * 1024), '0 B');
    assert.equal(formatByteCount(Number.NaN), '0 B');
    assert.equal(formatByteCount(Number.POSITIVE_INFINITY), '0 B');
    assert.equal(formatByteCount(Number.NEGATIVE_INFINITY), '0 B');
  });

  it('formats bytes and kilobytes with zero decimal places', () => {
    assert.equal(formatByteCount(1), '1 B');
    assert.equal(formatByteCount(512), '512 B');
    assert.equal(formatByteCount(1023), '1023 B');
    assert.equal(formatByteCount(1024), '1 KB');
    assert.equal(formatByteCount(1536), '2 KB');
    assert.equal(formatByteCount(512 * 1024), '512 KB');
  });

  it('formats megabytes, gigabytes, and terabytes with up to one decimal place', () => {
    assert.equal(formatByteCount(1024 ** 2), '1 MB');
    assert.equal(formatByteCount(1.5 * 1024 ** 2), '1.5 MB');
    assert.equal(formatByteCount(1024 ** 3), '1 GB');
    assert.equal(formatByteCount(2.25 * 1024 ** 3), '2.3 GB');
    assert.equal(formatByteCount(1024 ** 4), '1 TB');
    assert.equal(formatByteCount(3.5 * 1024 ** 4), '3.5 TB');
    assert.equal(formatByteCount(2 * 1024 ** 5), '2048 TB');
  });
});
