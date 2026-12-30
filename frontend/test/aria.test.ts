import assert from 'node:assert/strict';
import test from 'node:test';
import { getAsyncActionControlState, mergeAriaDescribedBy } from '../src/utils/aria.ts';

test('mergeAriaDescribedBy returns undefined when all inputs are empty', () => {
  assert.equal(mergeAriaDescribedBy(), undefined);
  assert.equal(mergeAriaDescribedBy(undefined, null, '', '   '), undefined);
});

test('mergeAriaDescribedBy merges and deduplicates space-separated tokens in order', () => {
  assert.equal(mergeAriaDescribedBy('hint-id', 'error-id'), 'hint-id error-id');
  assert.equal(mergeAriaDescribedBy('  hint-a   hint-b ', 'hint-b error-id'), 'hint-a hint-b error-id');
  assert.equal(mergeAriaDescribedBy(undefined, 'error-id', null), 'error-id');
});

test('getAsyncActionControlState preserves focus with aria-disabled and aria-busy when busy only', () => {
  assert.deepEqual(getAsyncActionControlState(false, false), {
    disabled: false,
    'aria-disabled': undefined,
    'aria-busy': undefined,
    isBusyOnly: false,
    isInteractive: true,
  });

  assert.deepEqual(getAsyncActionControlState(false, true), {
    disabled: false,
    'aria-disabled': true,
    'aria-busy': true,
    isBusyOnly: true,
    isInteractive: false,
  });

  assert.deepEqual(getAsyncActionControlState(true, false), {
    disabled: true,
    'aria-disabled': undefined,
    'aria-busy': undefined,
    isBusyOnly: false,
    isInteractive: false,
  });

  assert.deepEqual(getAsyncActionControlState(true, true), {
    disabled: true,
    'aria-disabled': undefined,
    'aria-busy': undefined,
    isBusyOnly: false,
    isInteractive: false,
  });
});
