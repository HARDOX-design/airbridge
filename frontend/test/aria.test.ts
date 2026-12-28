import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeAriaDescribedBy } from '../src/utils/aria.ts';

test('mergeAriaDescribedBy returns undefined when all inputs are empty', () => {
  assert.equal(mergeAriaDescribedBy(), undefined);
  assert.equal(mergeAriaDescribedBy(undefined, null, '', '   '), undefined);
});

test('mergeAriaDescribedBy merges and deduplicates space-separated tokens in order', () => {
  assert.equal(mergeAriaDescribedBy('hint-id', 'error-id'), 'hint-id error-id');
  assert.equal(mergeAriaDescribedBy('  hint-a   hint-b ', 'hint-b error-id'), 'hint-a hint-b error-id');
  assert.equal(mergeAriaDescribedBy(undefined, 'error-id', null), 'error-id');
});
