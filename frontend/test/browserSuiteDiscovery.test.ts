import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { A11Y_FLOW_SUITES } from './run-a11y-flows.mjs';
import {
  discoverUnregisteredBrowserSuites,
  extractWiredSuitesFromPackageJson,
  isBrowserSuiteFile,
} from './run-browser-suites.mjs';

test('isBrowserSuiteFile matches only *.test.mjs and *.audit.mjs files', () => {
  assert.equal(isBrowserSuiteFile('directDropBatchSession.test.mjs'), true);
  assert.equal(isBrowserSuiteFile('contrast.audit.mjs'), true);
  assert.equal(isBrowserSuiteFile('liveRegionHelpers.mjs'), false);
  assert.equal(isBrowserSuiteFile('run-a11y-flows.mjs'), false);
  assert.equal(isBrowserSuiteFile('run-browser-suites.mjs'), false);
  assert.equal(isBrowserSuiteFile('aria.test.ts'), false);
});

test('discoverUnregisteredBrowserSuites selects the unwired suites and excludes helpers and already-wired suites', () => {
  const { allSuites, wiredSuites, unregisteredSuites } =
    discoverUnregisteredBrowserSuites();

  assert.deepEqual(unregisteredSuites, [
    'test/cameraRapidSnap.test.mjs',
    'test/directDropBatchSession.test.mjs',
    'test/directDropRelayRace.test.mjs',
    'test/docs-downloads-os-scoping.test.mjs',
    'test/docs-landing-demo.test.mjs',
    'test/hostClipboardPrivacyPill.test.mjs',
    'test/httpsSwitchModal.test.mjs',
    'test/remoteInputModifiers.test.mjs',
    'test/saveFolderPicker.test.mjs',
    'test/shareFolderNavigationAndUnlock.test.mjs',
    'test/shareHostApprovalOverlay.test.mjs',
    'test/sharedFocusLiveStatus.test.mjs',
    'test/systemAboutManualRestart.test.mjs',
    'test/toolsSplit.test.mjs',
  ]);

  assert.equal(allSuites.includes('test/liveRegionHelpers.mjs'), false);
  assert.equal(allSuites.includes('test/run-a11y-flows.mjs'), false);
  assert.equal(allSuites.includes('test/run-browser-suites.mjs'), false);

  for (const suite of A11Y_FLOW_SUITES) {
    assert.equal(wiredSuites.has(suite), true, `expected ${suite} to be in wiredSuites`);
    assert.equal(
      unregisteredSuites.includes(suite),
      false,
      `expected ${suite} not to be re-run in unregisteredSuites`,
    );
  }

  for (const suite of wiredSuites) {
    assert.equal(
      unregisteredSuites.includes(suite),
      false,
      `expected wired suite ${suite} to be excluded from unregisteredSuites`,
    );
  }

  assert.equal(wiredSuites.size + unregisteredSuites.length, allSuites.length);
});

test('extractWiredSuitesFromPackageJson parses single, chained, and ./-prefixed test:* scripts', () => {
  const wired = extractWiredSuitesFromPackageJson({
    scripts: {
      build: 'tsc -b && vite build',
      test: 'node --test test/*.test.ts',
      'test:single': 'node test/contrast.audit.mjs',
      'test:chained':
        'node ./test/docs-a11y.audit.mjs && node test/docs-mobile-handoff.test.mjs',
      'test:browser-suites': 'node test/run-browser-suites.mjs',
    },
  });

  assert.deepEqual([...wired].sort(), [
    'test/contrast.audit.mjs',
    'test/docs-a11y.audit.mjs',
    'test/docs-mobile-handoff.test.mjs',
  ]);
});

test('discoverUnregisteredBrowserSuites picks up newly added suites and skips manually sharded ones', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-suite-discovery-'));
  try {
    fs.writeFileSync(path.join(tempDir, 'existingA11y.test.mjs'), '');
    fs.writeFileSync(path.join(tempDir, 'sharded.test.mjs'), '');
    fs.writeFileSync(path.join(tempDir, 'newFeature.test.mjs'), '');
    fs.writeFileSync(path.join(tempDir, 'newSurface.audit.mjs'), '');
    fs.writeFileSync(path.join(tempDir, 'liveRegionHelpers.mjs'), '');
    fs.writeFileSync(path.join(tempDir, 'run-a11y-flows.mjs'), '');
    fs.writeFileSync(path.join(tempDir, 'unit.test.ts'), '');

    const result = discoverUnregisteredBrowserSuites({
      testDir: tempDir,
      packageJson: {
        scripts: {
          'test:sharded': 'node test/sharded.test.mjs',
        },
      },
      a11yFlowSuites: ['test/existingA11y.test.mjs'],
    });

    assert.deepEqual(result.unregisteredSuites, [
      'test/newFeature.test.mjs',
      'test/newSurface.audit.mjs',
    ]);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('discoverUnregisteredBrowserSuites returns empty list when all suites are wired and throws when directory has none', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-suite-empty-'));
  try {
    assert.throws(
      () =>
        discoverUnregisteredBrowserSuites({
          testDir: tempDir,
          packageJson: { scripts: { 'test:one': 'node test/one.test.mjs' } },
          a11yFlowSuites: [],
        }),
      /No browser test suites/,
    );

    fs.writeFileSync(path.join(tempDir, 'one.test.mjs'), '');
    const allWired = discoverUnregisteredBrowserSuites({
      testDir: tempDir,
      packageJson: { scripts: { 'test:one': 'node test/one.test.mjs' } },
      a11yFlowSuites: [],
    });
    assert.deepEqual(allWired.unregisteredSuites, []);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
