import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildCounterRenames,
  buildRandomRenames,
  sanitizeCounterPrefix,
  splitRelativePath,
  validateCounterPrefix,
} from '../src/utils/incomingTransferBatchActions.ts';

describe('incomingTransferBatchActions', () => {
  it('validates and sanitizes counter prefixes against preflight rename rules', () => {
    assert.deepEqual(validateCounterPrefix(''), { valid: true });
    assert.deepEqual(validateCounterPrefix('photo_'), { valid: true });
    assert.deepEqual(validateCounterPrefix('Trip 2027 - '), { valid: true });

    assert.deepEqual(validateCounterPrefix('bad/prefix'), {
      valid: false,
      reason: 'invalidChars',
    });
    assert.deepEqual(validateCounterPrefix('bad\\prefix'), {
      valid: false,
      reason: 'invalidChars',
    });
    assert.deepEqual(validateCounterPrefix('bad:name*'), {
      valid: false,
      reason: 'invalidChars',
    });
    assert.deepEqual(validateCounterPrefix('bad\x07ctrl'), {
      valid: false,
      reason: 'invalidChars',
    });
    assert.deepEqual(validateCounterPrefix('.hidden'), {
      valid: false,
      reason: 'leadingDot',
    });
    assert.deepEqual(validateCounterPrefix('  .hidden'), {
      valid: false,
      reason: 'leadingDot',
    });
    assert.deepEqual(validateCounterPrefix('a'.repeat(121)), {
      valid: false,
      reason: 'tooLong',
    });

    assert.equal(sanitizeCounterPrefix('  ..foo/bar\\baz:*'), 'foobarbaz');
  });

  it('splits relative paths while handling nested folders, extensionless files, and dotfiles', () => {
    assert.deepEqual(splitRelativePath('hero.png'), {
      dir: '',
      baseName: 'hero.png',
      ext: '.png',
    });
    assert.deepEqual(splitRelativePath('Design_Assets/nested/hero.final.png'), {
      dir: 'Design_Assets/nested',
      baseName: 'hero.final.png',
      ext: '.png',
    });
    assert.deepEqual(splitRelativePath('docs/README'), {
      dir: 'docs',
      baseName: 'README',
      ext: '',
    });
    assert.deepEqual(splitRelativePath('.env'), {
      dir: '',
      baseName: '.env',
      ext: '',
    });
    assert.deepEqual(splitRelativePath('config/.gitignore'), {
      dir: 'config',
      baseName: '.gitignore',
      ext: '',
    });
    assert.deepEqual(splitRelativePath('config/.env.local'), {
      dir: 'config',
      baseName: '.env.local',
      ext: '.local',
    });
    assert.deepEqual(splitRelativePath('trailingdot.'), {
      dir: '',
      baseName: 'trailingdot.',
      ext: '',
    });
  });

  it('builds Counter renames with optional prefix, zero-padding, and alphabetical sorting', () => {
    const files = [
      { relativePath: 'zeta.jpg' },
      { relativePath: 'Design_Assets/alpha.png' },
      { relativePath: 'Makefile' },
      { relativePath: 'config/.env' },
    ];

    assert.deepEqual(buildCounterRenames(files), {
      'zeta.jpg': '1.jpg',
      'Design_Assets/alpha.png': 'Design_Assets/2.png',
      Makefile: '3',
      'config/.env': 'config/4',
    });

    assert.deepEqual(
      buildCounterRenames(files, {
        prefix: 'shot_',
        zeroPad: true,
        sortAlphabetically: false,
      }),
      {
        'zeta.jpg': 'shot_01.jpg',
        'Design_Assets/alpha.png': 'Design_Assets/shot_02.png',
        Makefile: 'shot_03',
        'config/.env': 'config/shot_04',
      }
    );

    assert.deepEqual(
      buildCounterRenames(files, {
        prefix: 'item-',
        zeroPad: true,
        sortAlphabetically: true,
      }),
      {
        'config/.env': 'config/item-01',
        'Design_Assets/alpha.png': 'Design_Assets/item-02.png',
        Makefile: 'item-03',
        'zeta.jpg': 'item-04.jpg',
      }
    );
  });

  it('scales Counter zero-padding width for 100+ items and omits unchanged paths', () => {
    const files = Array.from({ length: 100 }, (_, i) => ({
      relativePath: `file_${i + 1}.txt`,
    }));

    const renames = buildCounterRenames(files, { zeroPad: true });
    assert.equal(renames['file_1.txt'], '001.txt');
    assert.equal(renames['file_10.txt'], '010.txt');
    assert.equal(renames['file_100.txt'], '100.txt');

    const alreadyMatching = buildCounterRenames([{ relativePath: '1.txt' }], {
      zeroPad: false,
    });
    assert.deepEqual(alreadyMatching, {});
  });

  it('builds unique Random renames preserving folders and extensions even on generator collisions', () => {
    const files = [
      { relativePath: 'Design_Assets/hero.png' },
      { relativePath: 'Design_Assets/banner.png' },
      { relativePath: 'README' },
      { relativePath: 'config/.env' },
    ];

    // Simulate duplicate generator output to verify uniqueness guard
    const renames = buildRandomRenames(files, {
      generateId: () => 'same-uuid-1234',
    });

    assert.equal(Object.keys(renames).length, files.length);
    const values = Object.values(renames);
    assert.equal(new Set(values).size, files.length, 'Random renames must be unique');

    assert.match(renames['Design_Assets/hero.png'], /^Design_Assets\/[a-zA-Z0-9_-]+\.png$/);
    assert.match(renames['Design_Assets/banner.png'], /^Design_Assets\/[a-zA-Z0-9_-]+\.png$/);
    assert.match(renames.README, /^[a-zA-Z0-9_-]+$/);
    assert.match(renames['config/.env'], /^config\/[a-zA-Z0-9_-]+$/);
    assert.equal(renames['config/.env'].startsWith('config/.'), false);
  });

  it('builds Random renames with default crypto.randomUUID generator', () => {
    const files = [
      { relativePath: 'a.pdf' },
      { relativePath: 'nested/b.pdf' },
    ];
    const renames = buildRandomRenames(files);
    assert.equal(Object.keys(renames).length, 2);
    assert.notEqual(renames['a.pdf'], 'a.pdf');
    assert.ok(renames['a.pdf'].endsWith('.pdf'));
    assert.ok(renames['nested/b.pdf'].startsWith('nested/'));
    assert.ok(renames['nested/b.pdf'].endsWith('.pdf'));
  });
});
