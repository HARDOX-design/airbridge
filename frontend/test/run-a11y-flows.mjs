import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_CONCURRENCY,
  formatDuration,
  parseConcurrency as parseSharedConcurrency,
  runSuite,
  runSuites as runSharedSuites,
} from './run-playwright-suites.mjs';

const __filename = fileURLToPath(import.meta.url);

export { DEFAULT_CONCURRENCY, formatDuration, runSuite };

export const A11Y_FLOW_SUITES = [
  'test/colocatedLiveRegions.test.mjs',
  'test/activeLinksDrawer.test.mjs',
  'test/incomingTransferModalEscape.test.mjs',
  'test/vaultInlineRenameFocus.test.mjs',
  'test/dynamicIslandKeyboard.test.mjs',
  'test/clipboardLightboxA11y.test.mjs',
  'test/peerChatAndBadgesA11y.test.mjs',
  'test/stackedModalAndPeerRenameA11y.test.mjs',
  'test/wizardAndRoomLimitA11y.test.mjs',
  'test/outboxTransitions.test.mjs',
  'test/joinRoom.test.mjs',
  'test/focusHandoffFlows.test.mjs',
  'test/slidingIndicatorReducedMotion.test.mjs',
  'test/videoPreviewPlayerA11y.test.mjs',
  'test/directDropModalA11y.test.mjs',
];

export function parseConcurrency(
  rawValue,
  suiteCount = A11Y_FLOW_SUITES.length,
  envVarName = 'A11Y_FLOWS_CONCURRENCY',
) {
  return parseSharedConcurrency(rawValue, suiteCount, envVarName);
}

export async function runSuites(suites = A11Y_FLOW_SUITES, options = {}) {
  return runSharedSuites(suites, {
    label: 'accessibility flow',
    summaryTitle: 'Accessibility Flow Suite Summary',
    cachePrefix: '.vite-a11y-',
    concurrencyEnvVars: ['A11Y_FLOWS_CONCURRENCY', 'PLAYWRIGHT_SUITES_CONCURRENCY'],
    ...options,
  });
}

async function main() {
  try {
    const summary = await runSuites(A11Y_FLOW_SUITES);
    if (summary.failedCount > 0) {
      process.exitCode = 1;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`a11y-flows runner error: ${message}\n`);
    process.exitCode = 1;
  }
}

const isMainModule =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === __filename;

if (isMainModule) {
  await main();
}
