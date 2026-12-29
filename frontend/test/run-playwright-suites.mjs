import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_CONCURRENCY = 2;

const DEFAULT_CONCURRENCY_ENV_VARS = [
  'PLAYWRIGHT_SUITES_CONCURRENCY',
  'A11Y_FLOWS_CONCURRENCY',
];

export function parseConcurrency(
  rawValue,
  suiteCount = DEFAULT_CONCURRENCY,
  envVarName = 'PLAYWRIGHT_SUITES_CONCURRENCY',
) {
  const maxWorkers = Math.max(1, suiteCount);
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    return Math.min(DEFAULT_CONCURRENCY, maxWorkers);
  }

  const trimmed = String(rawValue).trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new Error(`Invalid ${envVarName}="${rawValue}"; expected a positive integer.`);
  }

  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid ${envVarName}="${rawValue}"; expected a positive integer.`);
  }

  return Math.min(parsed, maxWorkers);
}

function resolveConcurrencyFromEnv(env, envVarNames = DEFAULT_CONCURRENCY_ENV_VARS) {
  for (const envVarName of envVarNames) {
    const candidate = env[envVarName];
    if (candidate !== undefined && candidate !== null && String(candidate).trim() !== '') {
      return { value: candidate, envVarName };
    }
  }
  return { value: undefined, envVarName: envVarNames[0] ?? 'PLAYWRIGHT_SUITES_CONCURRENCY' };
}

export function formatDuration(durationMs) {
  return `${(durationMs / 1000).toFixed(2)}s`;
}

function formatFailureDetail(result) {
  if (result.error) {
    return `error: ${result.error.message}`;
  }
  if (result.signal) {
    return `signal ${result.signal}`;
  }
  return `exit ${result.code}`;
}

export function parseCliArgs(argv) {
  let label = 'Playwright';
  const suites = [];
  let positionalOnly = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    if (!positionalOnly && arg === '--') {
      positionalOnly = true;
      continue;
    }

    if (!positionalOnly && arg === '--label') {
      const nextValue = argv[i + 1];
      if (!nextValue || nextValue.trim() === '') {
        throw new Error('Missing value for --label option.');
      }
      label = nextValue.trim();
      i += 1;
      continue;
    }

    if (!positionalOnly && arg.startsWith('--label=')) {
      const value = arg.slice('--label='.length).trim();
      if (value === '') {
        throw new Error('Missing value for --label option.');
      }
      label = value;
      continue;
    }

    if (!positionalOnly && arg.startsWith('-')) {
      throw new Error(`Unknown option "${arg}".`);
    }

    suites.push(arg);
  }

  if (suites.length === 0) {
    throw new Error('No suite files specified. Pass one or more Playwright suite paths.');
  }

  return { label, suites };
}

export function runSuite(suite, options = {}) {
  const cwd = options.cwd ?? FRONTEND_ROOT;
  const baseEnv = options.env ?? process.env;
  const hasExplicitCacheDir = Boolean(
    baseEnv.VITE_CACHE_DIR && String(baseEnv.VITE_CACHE_DIR).trim(),
  );
  const tempCacheDir = hasExplicitCacheDir
    ? null
    : fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-vite-suite-'));
  const env = tempCacheDir ? { ...baseEnv, VITE_CACHE_DIR: tempCacheDir } : baseEnv;
  const startedAt = Date.now();

  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';

    const finish = (outcome) => {
      if (settled) {
        return;
      }
      settled = true;
      if (tempCacheDir) {
        try {
          fs.rmSync(tempCacheDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of per-suite temporary Vite cache directory.
        }
      }
      const durationMs = Date.now() - startedAt;
      const passed = !outcome.error && outcome.signal === null && outcome.code === 0;
      resolve({
        suite,
        passed,
        code: outcome.code,
        signal: outcome.signal,
        error: outcome.error,
        durationMs,
        stdout,
        stderr,
      });
    };

    let child;
    try {
      child = spawn(process.execPath, [suite], {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish({ code: null, signal: null, error });
      return;
    }

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
    }

    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
    }

    child.on('error', (error) => {
      finish({ code: null, signal: null, error });
    });

    child.on('close', (code, signal) => {
      finish({ code, signal, error: null });
    });
  });
}

function printSuiteResult(result, completedCount, totalCount) {
  const statusTag = result.passed ? 'PASS' : 'FAIL';
  const detail = result.passed
    ? formatDuration(result.durationMs)
    : `${formatFailureDetail(result)}, ${formatDuration(result.durationMs)}`;
  const header = `[${statusTag}] (${completedCount}/${totalCount}) ${result.suite} (${detail})`;

  if (result.passed) {
    process.stdout.write(`${header}\n`);
  } else {
    process.stderr.write(`${header}\n`);
  }

  if (result.stdout.trim().length > 0) {
    process.stdout.write(result.stdout.endsWith('\n') ? result.stdout : `${result.stdout}\n`);
  }

  if (result.stderr.trim().length > 0) {
    process.stderr.write(result.stderr.endsWith('\n') ? result.stderr : `${result.stderr}\n`);
  }

  if (result.error) {
    process.stderr.write(`Spawn error for ${result.suite}: ${result.error.message}\n`);
  }
}

export async function runSuites(suites, options = {}) {
  if (!Array.isArray(suites) || suites.length === 0) {
    throw new Error('No suite files specified. Pass one or more Playwright suite paths.');
  }

  const cwd = options.cwd ?? FRONTEND_ROOT;
  const env = options.env ?? process.env;
  const quiet = options.quiet ?? false;
  const label = options.label ?? 'Playwright';
  const summaryTitle = options.summaryTitle ?? `${label} Suite Summary`;
  const cachePrefix = options.cachePrefix ?? '.vite-playwright-';
  const concurrencyEnvVars = options.concurrencyEnvVars ?? DEFAULT_CONCURRENCY_ENV_VARS;

  const { value: envConcurrency, envVarName } =
    options.concurrency !== undefined
      ? {
          value: options.concurrency,
          envVarName:
            options.concurrencyEnvName ??
            options.concurrencyEnvVar ??
            concurrencyEnvVars[0] ??
            'PLAYWRIGHT_SUITES_CONCURRENCY',
        }
      : resolveConcurrencyFromEnv(env, concurrencyEnvVars);

  const concurrency = parseConcurrency(envConcurrency, suites.length, envVarName);
  const totalCount = suites.length;
  const results = new Array(totalCount);
  const startedAt = Date.now();

  if (!quiet) {
    const suiteLabel = /\bsuites$/i.test(label) ? label : `${label} suites`;
    process.stdout.write(
      `Running ${totalCount} ${suiteLabel} with concurrency ${concurrency}...\n`,
    );
  }

  const cacheBase = fs.existsSync(path.join(cwd, 'node_modules'))
    ? path.join(cwd, 'node_modules')
    : os.tmpdir();
  const hasExplicitCacheDir = Boolean(env.VITE_CACHE_DIR && String(env.VITE_CACHE_DIR).trim());

  let nextIndex = 0;
  let completedCount = 0;

  async function worker() {
    const workerCacheDir = hasExplicitCacheDir
      ? null
      : fs.mkdtempSync(path.join(cacheBase, cachePrefix));
    const workerEnv = workerCacheDir ? { ...env, VITE_CACHE_DIR: workerCacheDir } : env;

    try {
      while (nextIndex < totalCount) {
        const currentIndex = nextIndex;
        nextIndex += 1;
        const suite = suites[currentIndex];

        if (!quiet) {
          process.stdout.write(`[START] ${suite}\n`);
        }

        const result = await runSuite(suite, { cwd, env: workerEnv });
        results[currentIndex] = result;
        completedCount += 1;

        if (!quiet) {
          printSuiteResult(result, completedCount, totalCount);
        }
      }
    } finally {
      if (workerCacheDir) {
        try {
          fs.rmSync(workerCacheDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of per-worker temporary Vite cache directory.
        }
      }
    }
  }

  const workers = Array.from({ length: concurrency }, () => worker());
  await Promise.all(workers);

  const totalDurationMs = Date.now() - startedAt;
  const passedResults = results.filter((entry) => entry.passed);
  const failedResults = results.filter((entry) => !entry.passed);

  if (!quiet) {
    process.stdout.write(`\n=== ${summaryTitle} ===\n`);
    for (const result of results) {
      const status = result.passed ? 'PASS' : `FAIL (${formatFailureDetail(result)})`;
      process.stdout.write(
        `  [${status}] ${result.suite} (${formatDuration(result.durationMs)})\n`,
      );
    }
    process.stdout.write(
      `Summary: ${passedResults.length}/${totalCount} passed, ${failedResults.length} failed in ${formatDuration(totalDurationMs)} (concurrency=${concurrency})\n`,
    );
  }

  return {
    concurrency,
    totalCount,
    passedCount: passedResults.length,
    failedCount: failedResults.length,
    totalDurationMs,
    results,
  };
}

async function main(argv = process.argv.slice(2)) {
  try {
    const { label, suites } = parseCliArgs(argv);
    const summary = await runSuites(suites, { label });
    if (summary.failedCount > 0) {
      process.exitCode = 1;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`playwright-suites runner error: ${message}\n`);
    process.exitCode = 1;
  }
}

const isMainModule =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === __filename;

if (isMainModule) {
  await main();
}
