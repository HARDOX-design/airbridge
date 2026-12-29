import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { A11Y_FLOW_SUITES, runSuites } from './run-a11y-flows.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '..');
const DEFAULT_PACKAGE_JSON_PATH = path.join(FRONTEND_ROOT, 'package.json');

const BROWSER_SUITE_FILE_PATTERN = /\.(?:test|audit)\.mjs$/;
const PACKAGE_SCRIPT_SUITE_PATTERN =
  /(?:^|[\s"'`;&|])(?:\.\/)?(test\/[A-Za-z0-9._-]+\.(?:test|audit)\.mjs)(?=$|[\s"'`;&|])/g;

function normalizeSuitePath(suitePath) {
  return String(suitePath).replace(/\\/g, '/').replace(/^\.\//, '');
}

export function isBrowserSuiteFile(filename) {
  return BROWSER_SUITE_FILE_PATTERN.test(filename);
}

export function extractWiredSuitesFromPackageJson(pkg) {
  const wiredSuites = new Set();
  const scripts = pkg && typeof pkg === 'object' ? pkg.scripts : null;
  if (!scripts || typeof scripts !== 'object') {
    return wiredSuites;
  }

  for (const [scriptName, command] of Object.entries(scripts)) {
    if (!scriptName.startsWith('test:') || typeof command !== 'string') {
      continue;
    }

    PACKAGE_SCRIPT_SUITE_PATTERN.lastIndex = 0;
    let match = PACKAGE_SCRIPT_SUITE_PATTERN.exec(command);
    while (match !== null) {
      wiredSuites.add(normalizeSuitePath(match[1]));
      match = PACKAGE_SCRIPT_SUITE_PATTERN.exec(command);
    }
  }

  return wiredSuites;
}

export function discoverAllBrowserSuites(testDir = __dirname) {
  const entries = fs.readdirSync(testDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && isBrowserSuiteFile(entry.name))
    .map((entry) => `test/${entry.name}`)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function discoverUnregisteredBrowserSuites(options = {}) {
  const testDir = options.testDir ?? __dirname;
  const packageJsonPath = options.packageJsonPath ?? DEFAULT_PACKAGE_JSON_PATH;
  const a11yFlowSuites = options.a11yFlowSuites ?? A11Y_FLOW_SUITES;
  const pkg =
    options.packageJson ?? JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));

  const allSuites = discoverAllBrowserSuites(testDir);
  if (allSuites.length === 0) {
    throw new Error(
      `No browser test suites (*.test.mjs or *.audit.mjs) found in ${testDir}.`,
    );
  }

  const wiredSuites = extractWiredSuitesFromPackageJson(pkg);
  for (const suite of a11yFlowSuites) {
    const normalized = normalizeSuitePath(suite);
    if (isBrowserSuiteFile(normalized)) {
      wiredSuites.add(normalized);
    }
  }

  if (wiredSuites.size === 0) {
    throw new Error(
      `No wired browser suites found in ${packageJsonPath} or A11Y_FLOW_SUITES; refusing to run with empty exclusion set.`,
    );
  }

  const unregisteredSuites = allSuites.filter((suite) => !wiredSuites.has(suite));

  return {
    allSuites,
    wiredSuites,
    unregisteredSuites,
  };
}

export async function runUnregisteredBrowserSuites(options = {}) {
  const { allSuites, wiredSuites, unregisteredSuites } =
    discoverUnregisteredBrowserSuites(options);

  if (unregisteredSuites.length === 0) {
    if (!options.quiet) {
      process.stdout.write(
        `Notice: All ${allSuites.length} discovered browser suites are already wired into dedicated scripts or A11Y_FLOW_SUITES; 0 unregistered suites to run.\n`,
      );
    }
    return {
      allSuites,
      wiredSuites,
      unregisteredSuites,
      concurrency: 0,
      totalCount: 0,
      passedCount: 0,
      failedCount: 0,
      totalDurationMs: 0,
      results: [],
    };
  }

  const hasBrowserConcurrency =
    process.env.BROWSER_SUITES_CONCURRENCY !== undefined &&
    String(process.env.BROWSER_SUITES_CONCURRENCY).trim() !== '';
  const concurrency =
    options.concurrency ??
    (hasBrowserConcurrency
      ? process.env.BROWSER_SUITES_CONCURRENCY
      : process.env.A11Y_FLOWS_CONCURRENCY);
  const concurrencyEnvName = hasBrowserConcurrency
    ? 'BROWSER_SUITES_CONCURRENCY'
    : 'A11Y_FLOWS_CONCURRENCY';

  const summary = await runSuites(unregisteredSuites, {
    ...options,
    concurrency,
    concurrencyEnvName,
    label: options.label ?? 'unregistered browser suites',
    summaryTitle: options.summaryTitle ?? 'Unregistered Browser Suite Summary',
  });

  return {
    allSuites,
    wiredSuites,
    unregisteredSuites,
    ...summary,
  };
}

async function main() {
  try {
    const summary = await runUnregisteredBrowserSuites();
    if (summary.failedCount > 0) {
      process.exitCode = 1;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`browser-suites runner error: ${message}\n`);
    process.exitCode = 1;
  }
}

const isMainModule =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === __filename;

if (isMainModule) {
  await main();
}
