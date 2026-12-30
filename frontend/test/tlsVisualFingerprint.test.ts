import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  TLS_VISUAL_CELL_COUNT,
  TLS_VISUAL_COLOR_TOKENS,
  TLS_VISUAL_ICON_KEYS,
  buildTlsVisualFingerprint,
  normalizeTlsFingerprintHex,
} from '../src/utils/tlsVisualFingerprint.ts';

const SAMPLE_SHA256_UPPER =
  'A1:B2:C3:D4:E5:F6:07:18:29:3A:4B:5C:6D:7E:8F:90:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00';
const SAMPLE_SHA256_LOWER_NO_COLONS =
  'a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00';
const SAMPLE_SHA256_HYPHEN_SPACED =
  '  A1-B2-C3-D4 E5-F6-07-18 29-3A-4B-5C 6D-7E-8F-90 11-22-33-44 55-66-77-88 99-AA-BB-CC DD-EE-FF-00  ';

describe('tlsVisualFingerprint utility', () => {
  it('returns an empty array for absent or whitespace-only inputs', () => {
    assert.deepEqual(buildTlsVisualFingerprint(undefined), []);
    assert.deepEqual(buildTlsVisualFingerprint(null), []);
    assert.deepEqual(buildTlsVisualFingerprint(''), []);
    assert.deepEqual(buildTlsVisualFingerprint('   \t\n  '), []);
  });

  it('produces 16 deterministic cells with valid row, col, icon, and color tokens', () => {
    const first = buildTlsVisualFingerprint(SAMPLE_SHA256_UPPER);
    const second = buildTlsVisualFingerprint(SAMPLE_SHA256_UPPER);

    assert.equal(first.length, TLS_VISUAL_CELL_COUNT);
    assert.deepEqual(first, second);

    for (let i = 0; i < TLS_VISUAL_CELL_COUNT; i++) {
      const cell = first[i];
      assert.equal(cell.index, i);
      assert.equal(cell.row, Math.floor(i / 4));
      assert.equal(cell.col, i % 4);
      assert.ok(TLS_VISUAL_ICON_KEYS.includes(cell.icon), `Unexpected icon key: ${cell.icon}`);
      assert.ok(
        TLS_VISUAL_COLOR_TOKENS.includes(cell.color),
        `Unexpected color token: ${cell.color}`,
      );
    }
  });

  it('normalizes casing, colons, hyphens, and whitespace to identical grids', () => {
    assert.equal(
      normalizeTlsFingerprintHex(SAMPLE_SHA256_UPPER),
      SAMPLE_SHA256_LOWER_NO_COLONS,
    );
    assert.equal(
      normalizeTlsFingerprintHex(SAMPLE_SHA256_HYPHEN_SPACED),
      SAMPLE_SHA256_LOWER_NO_COLONS,
    );

    const upper = buildTlsVisualFingerprint(SAMPLE_SHA256_UPPER);
    const lower = buildTlsVisualFingerprint(SAMPLE_SHA256_LOWER_NO_COLONS);
    const hyphenated = buildTlsVisualFingerprint(SAMPLE_SHA256_HYPHEN_SPACED);

    assert.deepEqual(upper, lower);
    assert.deepEqual(upper, hyphenated);
  });

  it('changes the visual grid when a single bit of a 32-byte digest changes', () => {
    const baseline = buildTlsVisualFingerprint(SAMPLE_SHA256_LOWER_NO_COLONS);
    // Flip the highest bit of the first byte (0xa1 -> 0x21)
    const flippedFirst = buildTlsVisualFingerprint(
      `2${SAMPLE_SHA256_LOWER_NO_COLONS.slice(1)}`,
    );
    // Flip the lowest bit of the last byte (0x00 -> 0x01)
    const flippedLast = buildTlsVisualFingerprint(
      `${SAMPLE_SHA256_LOWER_NO_COLONS.slice(0, -1)}1`,
    );

    assert.notDeepEqual(baseline, flippedFirst);
    assert.notDeepEqual(baseline, flippedLast);
    assert.notDeepEqual(flippedFirst, flippedLast);
  });

  it('handles short hex fixtures, odd-length hex, and non-hex stubs deterministically', () => {
    const fixtures = [
      'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99', // 16-byte fixture
      'AA:BB:CC:DD:EE:FF:11:22:33:44:55:66', // 12-byte fixture
      'AB', // 1-byte fixture
      'ABC', // odd-length hex fixture
      'stub-cert-fingerprint', // non-hex stub
    ];

    for (const fixture of fixtures) {
      const cellsA = buildTlsVisualFingerprint(fixture);
      const cellsB = buildTlsVisualFingerprint(fixture);
      assert.equal(cellsA.length, TLS_VISUAL_CELL_COUNT, `Expected 16 cells for ${fixture}`);
      assert.deepEqual(cellsA, cellsB, `Expected deterministic output for ${fixture}`);
    }
  });
});
