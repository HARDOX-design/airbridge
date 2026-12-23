import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  SHARED_SNIPPETS_FOLDER,
  formatDefaultSnippetFilename,
  validateSnippetFilename,
} from '../src/utils/textSnippet.ts';
import { formatShareCountdown } from '../src/hooks/useShareLinks.ts';

describe('textSnippet filename helpers', () => {
  it('formats default snippet filenames as snippet-YYYYMMDD-HHmm.txt', () => {
    const sample = new Date(2026, 11, 23, 9, 5, 0);
    assert.equal(formatDefaultSnippetFilename(sample), 'snippet-20261223-0905.txt');
  });

  it('validates clean filenames and appends .txt when omitted', () => {
    const withExt = validateSnippetFilename('release-notes.txt');
    assert.equal(withExt.ok, true);
    if (withExt.ok) {
      assert.equal(withExt.filename, 'release-notes.txt');
      assert.equal(withExt.relPath, `${SHARED_SNIPPETS_FOLDER}/release-notes.txt`);
    }

    const withoutExt = validateSnippetFilename('  deploy-checklist  ');
    assert.equal(withoutExt.ok, true);
    if (withoutExt.ok) {
      assert.equal(withoutExt.filename, 'deploy-checklist.txt');
      assert.equal(withoutExt.relPath, `${SHARED_SNIPPETS_FOLDER}/deploy-checklist.txt`);
    }
  });

  it('rejects hidden dot-prefixed names, traversal, separators, invalid chars, and reserved names', () => {
    const badNames = [
      '',
      '   ',
      '.env',
      '.hidden.txt',
      '../escape.txt',
      'sub/file.txt',
      'sub\\file.txt',
      'bad..name.txt',
      'bad:name.txt',
      'bad*name.txt',
      'CON.txt',
      'nul',
      'trailing.',
      `bad\x00null.txt`,
      `${'a'.repeat(130)}.txt`,
    ];
    for (const candidate of badNames) {
      const result = validateSnippetFilename(candidate);
      assert.equal(result.ok, false, `Expected "${candidate}" to be rejected`);
    }
  });
});

describe('formatShareCountdown', () => {
  it('formats seconds, minutes, hours, and multi-day durations cleanly', () => {
    const now = 1_700_000_000_000;
    const sec = 1000;
    const min = 60 * sec;
    const hour = 60 * min;
    const day = 24 * hour;

    assert.equal(formatShareCountdown(now - 1000, now), 'Expired');
    assert.equal(formatShareCountdown(now + 45 * sec, now), '45s');
    assert.equal(formatShareCountdown(now + 15 * min, now), '15m');
    assert.equal(formatShareCountdown(now + 2 * hour + 30 * min, now), '2h 30m');
    assert.equal(formatShareCountdown(now + 1 * day, now), '1d');
    assert.equal(formatShareCountdown(now + 3 * day + 4 * hour, now), '3d 4h');
    assert.equal(formatShareCountdown(now + 7 * day, now), '7d');
  });
});
