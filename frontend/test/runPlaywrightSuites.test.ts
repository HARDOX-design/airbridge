import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

interface SuiteResult {
  suite: string;
  passed: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  error: Error | null;
  durationMs: number;
  stdout: string;
  stderr: string;
}

interface RunSuitesSummary {
  concurrency: number;
  totalCount: number;
  passedCount: number;
  failedCount: number;
  totalDurationMs: number;
  results: SuiteResult[];
}

interface SharedRunnerModule {
  DEFAULT_CONCURRENCY: number;
  formatDuration: (durationMs: number) => string;
  parseCliArgs: (argv: string[]) => { label: string; suites: string[] };
  parseConcurrency: (rawValue: unknown, suiteCount?: number, envVarName?: string) => number;
  runSuite: (suite: string, options?: Record<string, unknown>) => Promise<SuiteResult>;
  runSuites: (suites: string[], options?: Record<string, unknown>) => Promise<RunSuitesSummary>;
}

interface A11yRunnerModule {
  A11Y_FLOW_SUITES: string[];
  DEFAULT_CONCURRENCY: number;
  formatDuration: (durationMs: number) => string;
  parseConcurrency: (rawValue: unknown, suiteCount?: number, envVarName?: string) => number;
  runSuite: (suite: string, options?: Record<string, unknown>) => Promise<SuiteResult>;
  runSuites: (suites?: string[], options?: Record<string, unknown>) => Promise<RunSuitesSummary>;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNNER_PATH = path.join(__dirname, 'run-playwright-suites.mjs');
const A11Y_RUNNER_PATH = path.join(__dirname, 'run-a11y-flows.mjs');

const {
  DEFAULT_CONCURRENCY,
  formatDuration,
  parseCliArgs,
  parseConcurrency,
  runSuite,
  runSuites,
} = (await import(pathToFileURL(RUNNER_PATH).href)) as SharedRunnerModule;

const {
  A11Y_FLOW_SUITES,
  DEFAULT_CONCURRENCY: A11Y_DEFAULT_CONCURRENCY,
  formatDuration: a11yFormatDuration,
  parseConcurrency: a11yParseConcurrency,
  runSuite: a11yRunSuite,
  runSuites: a11yRunSuites,
} = (await import(pathToFileURL(A11Y_RUNNER_PATH).href)) as A11yRunnerModule;

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeScript(dir: string, name: string, source: string): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, source, 'utf8');
  return filePath;
}

describe('run-playwright-suites shared runner', () => {
  it('runs all suites to completion on partial failure and exits non-zero via CLI', () => {
    const tempDir = createTempDir('airbridge-runner-partial-');
    try {
      const markerPath = path.join(tempDir, 'ran.txt');
      const failFirst = writeScript(
        tempDir,
        '01-fail.mjs',
        `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(markerPath)}, 'first\\n');
console.error('first failed intentionally');
process.exit(1);
`,
      );
      const passSecond = writeScript(
        tempDir,
        '02-pass.mjs',
        `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(markerPath)}, 'second\\n');
console.log('second passed');
`,
      );
      const passThird = writeScript(
        tempDir,
        '03-pass.mjs',
        `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(markerPath)}, 'third\\n');
console.log('third passed');
`,
      );

      const result = spawnSync(
        process.execPath,
        [RUNNER_PATH, '--label', 'undo-flows', failFirst, passSecond, passThird],
        {
          cwd: tempDir,
          env: {
            ...process.env,
            PLAYWRIGHT_SUITES_CONCURRENCY: '1',
            A11Y_FLOWS_CONCURRENCY: '',
            VITE_CACHE_DIR: '',
          },
          encoding: 'utf8',
        },
      );

      assert.equal(result.status, 1);
      const executed = fs.readFileSync(markerPath, 'utf8').trim().split('\n');
      assert.deepEqual(executed, ['first', 'second', 'third']);
      assert.match(result.stdout, /=== undo-flows Suite Summary ===/);
      assert.match(result.stdout, /\[FAIL \(exit 1\)\]/);
      assert.match(result.stdout, /Summary: 2\/3 passed, 1 failed/);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('exits with code 0 when all suites pass via CLI', () => {
    const tempDir = createTempDir('airbridge-runner-pass-');
    try {
      const passOne = writeScript(tempDir, 'one.mjs', `console.log('ok-1');\n`);
      const passTwo = writeScript(tempDir, 'two.mjs', `console.log('ok-2');\n`);

      const result = spawnSync(
        process.execPath,
        [RUNNER_PATH, '--label=docs-a11y', passOne, passTwo],
        {
          cwd: tempDir,
          env: {
            ...process.env,
            PLAYWRIGHT_SUITES_CONCURRENCY: '2',
            A11Y_FLOWS_CONCURRENCY: '',
            VITE_CACHE_DIR: '',
          },
          encoding: 'utf8',
        },
      );

      assert.equal(result.status, 0);
      assert.match(result.stdout, /Running 2 docs-a11y suites with concurrency 2/);
      assert.match(result.stdout, /=== docs-a11y Suite Summary ===/);
      assert.match(result.stdout, /Summary: 2\/2 passed, 0 failed/);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects invalid concurrency values in parseConcurrency and CLI', () => {
    assert.throws(
      () => parseConcurrency('0', 3, 'PLAYWRIGHT_SUITES_CONCURRENCY'),
      /Invalid PLAYWRIGHT_SUITES_CONCURRENCY="0"/,
    );
    assert.throws(
      () => parseConcurrency('abc', 3, 'PLAYWRIGHT_SUITES_CONCURRENCY'),
      /Invalid PLAYWRIGHT_SUITES_CONCURRENCY="abc"/,
    );
    assert.throws(
      () => a11yParseConcurrency('-2', 3),
      /Invalid A11Y_FLOWS_CONCURRENCY="-2"/,
    );

    const tempDir = createTempDir('airbridge-runner-concurrency-');
    try {
      const passOne = writeScript(tempDir, 'one.mjs', `console.log('ok');\n`);

      const invalidPrimary = spawnSync(process.execPath, [RUNNER_PATH, passOne], {
        cwd: tempDir,
        env: {
          ...process.env,
          PLAYWRIGHT_SUITES_CONCURRENCY: '0',
          A11Y_FLOWS_CONCURRENCY: '',
        },
        encoding: 'utf8',
      });
      assert.equal(invalidPrimary.status, 1);
      assert.match(invalidPrimary.stderr, /Invalid PLAYWRIGHT_SUITES_CONCURRENCY="0"/);

      const invalidFallback = spawnSync(process.execPath, [RUNNER_PATH, passOne], {
        cwd: tempDir,
        env: {
          ...process.env,
          PLAYWRIGHT_SUITES_CONCURRENCY: '',
          A11Y_FLOWS_CONCURRENCY: 'nope',
        },
        encoding: 'utf8',
      });
      assert.equal(invalidFallback.status, 1);
      assert.match(invalidFallback.stderr, /Invalid A11Y_FLOWS_CONCURRENCY="nope"/);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects empty suite lists in CLI and runSuites', async () => {
    assert.throws(() => parseCliArgs([]), /No suite files specified/);
    await assert.rejects(() => runSuites([], { quiet: true }), /No suite files specified/);

    const cliResult = spawnSync(process.execPath, [RUNNER_PATH, '--label', 'empty'], {
      encoding: 'utf8',
    });
    assert.equal(cliResult.status, 1);
    assert.match(cliResult.stderr, /No suite files specified/);
  });

  it('isolates VITE_CACHE_DIR per worker and cleans it up after failures and signals', async () => {
    const tempDir = createTempDir('airbridge-runner-cache-');
    try {
      const cacheLog = path.join(tempDir, 'cache-dirs.txt');
      const failSuite = writeScript(
        tempDir,
        'fail-cache.mjs',
        `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(cacheLog)}, (process.env.VITE_CACHE_DIR || '') + '\\n');
process.exit(1);
`,
      );
      const signalSuite = writeScript(
        tempDir,
        'signal-cache.mjs',
        `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(cacheLog)}, (process.env.VITE_CACHE_DIR || '') + '\\n');
process.kill(process.pid, 'SIGTERM');
`,
      );

      const summary = await runSuites([failSuite, signalSuite], {
        cwd: tempDir,
        env: { ...process.env, VITE_CACHE_DIR: '' },
        concurrency: 2,
        quiet: true,
      });

      assert.equal(summary.totalCount, 2);
      assert.equal(summary.passedCount, 0);
      assert.equal(summary.failedCount, 2);
      assert.equal(summary.results[0].code, 1);
      assert.equal(summary.results[1].signal, 'SIGTERM');

      const recordedDirs = fs
        .readFileSync(cacheLog, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean);
      assert.equal(recordedDirs.length, 2);
      assert.notEqual(recordedDirs[0], recordedDirs[1]);
      for (const dir of recordedDirs) {
        assert.equal(fs.existsSync(dir), false, `expected temp cache dir ${dir} to be removed`);
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('preserves backward-compatible exports in run-a11y-flows.mjs', async () => {
    assert.equal(DEFAULT_CONCURRENCY, 2);
    assert.equal(A11Y_DEFAULT_CONCURRENCY, 2);
    assert.equal(A11Y_FLOW_SUITES.length, 15);
    assert.equal(typeof a11yParseConcurrency, 'function');
    assert.equal(typeof a11yFormatDuration, 'function');
    assert.equal(typeof a11yRunSuite, 'function');
    assert.equal(typeof a11yRunSuites, 'function');
    assert.equal(a11yFormatDuration(1500), formatDuration(1500));
    assert.equal(a11yParseConcurrency(undefined), 2);
    assert.throws(
      () => a11yParseConcurrency('bad', 3, 'BROWSER_SUITES_CONCURRENCY'),
      /Invalid BROWSER_SUITES_CONCURRENCY="bad"/,
    );
    await assert.rejects(
      () =>
        a11yRunSuites(['test/nonexistent.test.mjs'], {
          concurrency: '0',
          concurrencyEnvName: 'BROWSER_SUITES_CONCURRENCY',
          quiet: true,
        }),
      /Invalid BROWSER_SUITES_CONCURRENCY="0"/,
    );
    assert.equal(typeof runSuite, 'function');
  });
});
