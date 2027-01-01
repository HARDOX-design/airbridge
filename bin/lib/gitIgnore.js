'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { createAbortError, isAbortError } = require('./transferHelpers');

const DEFAULT_GIT_CHECK_IGNORE_BATCH_SIZE = 256;
const MAX_STDERR_BYTES = 64 * 1024;
const CHILD_KILL_WAIT_MS = 2000;

function toPosixPath(relPath) {
  return String(relPath || '').replace(/\\/g, '/');
}

function killChildProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  try {
    if (process.platform === 'win32') {
      child.kill();
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    // Ignore ESRCH or already-exited errors
  }
}

function isNotGitRepoError(stderrText) {
  return /not a git repository/i.test(String(stderrText || ''));
}

/**
 * Creates a scoped Git ignore evaluator that delegates ignore checks to
 * `git rev-parse --show-toplevel` and `git check-ignore --stdin -z` while
 * tracking and terminating active child processes on abort or disposal.
 */
function createGitIgnoreEvaluator(options = {}) {
  const {
    gitBin = 'git',
    env = process.env,
    signal = null,
    maxBatchSize = DEFAULT_GIT_CHECK_IGNORE_BATCH_SIZE,
  } = options || {};

  const batchLimit = Math.max(
    1,
    Math.floor(Number(maxBatchSize) || DEFAULT_GIT_CHECK_IGNORE_BATCH_SIZE),
  );
  const activeChildren = new Set();
  const activeClosePromises = new Set();
  const probeCache = new Map();

  let gitAvailable = true;
  let disposed = false;

  function killAllChildren() {
    for (const child of activeChildren) {
      killChildProcess(child);
    }
  }

  const onAbort = () => {
    disposed = true;
    killAllChildren();
  };

  if (signal) {
    if (signal.aborted) {
      disposed = true;
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  function runGitCommand(args, cwd, stdinData = null) {
    if (disposed || (signal && signal.aborted)) {
      return Promise.reject(createAbortError('Upload cancelled.'));
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let stdoutChunks = [];
      let stderrBytes = 0;
      let stderrChunks = [];

      let child;
      try {
        child = spawn(gitBin, args, {
          cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (spawnErr) {
        reject(spawnErr);
        return;
      }

      activeChildren.add(child);

      let resolveClose;
      const closePromise = new Promise((res) => {
        resolveClose = res;
      });
      activeClosePromises.add(closePromise);

      const finishClose = () => {
        activeChildren.delete(child);
        activeClosePromises.delete(closePromise);
        resolveClose();
      };

      const settleResolve = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };

      const settleReject = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      const onLocalAbort = () => {
        killChildProcess(child);
        settleReject(createAbortError('Upload cancelled.'));
      };

      if (signal) {
        if (signal.aborted) {
          onLocalAbort();
        } else {
          signal.addEventListener('abort', onLocalAbort, { once: true });
        }
      }

      const cleanupListeners = () => {
        if (signal) {
          signal.removeEventListener('abort', onLocalAbort);
        }
      };

      if (child.stdout) {
        child.stdout.on('data', (chunk) => {
          stdoutChunks.push(chunk);
        });
      }

      if (child.stderr) {
        child.stderr.on('data', (chunk) => {
          if (stderrBytes < MAX_STDERR_BYTES) {
            stderrChunks.push(chunk);
            stderrBytes += chunk.length;
          }
        });
      }

      if (child.stdin) {
        child.stdin.on('error', () => {
          // Ignore EPIPE when git exits before consuming stdin
        });
        if (stdinData !== null && stdinData !== undefined) {
          child.stdin.end(stdinData);
        } else {
          child.stdin.end();
        }
      }

      child.on('error', (err) => {
        cleanupListeners();
        finishClose();
        if (disposed || (signal && signal.aborted)) {
          settleReject(createAbortError('Upload cancelled.'));
          return;
        }
        settleReject(err);
      });

      child.on('close', (code, exitSignal) => {
        cleanupListeners();
        finishClose();
        if (disposed || (signal && signal.aborted)) {
          settleReject(createAbortError('Upload cancelled.'));
          return;
        }
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        stdoutChunks = [];
        stderrChunks = [];
        settleResolve({ code, signal: exitSignal, stdout, stderr });
      });
    });
  }

  /**
   * Probes the Git repository root for `dirPath` via `git rev-parse --show-toplevel`.
   * Returns `{ repoRoot, repoRootReal }` when inside a Git repository, or `null`
   * when outside a Git repository or when `git` is unavailable.
   */
  async function probeRepoRoot(dirPath) {
    if (disposed || (signal && signal.aborted)) {
      throw createAbortError('Upload cancelled.');
    }
    if (!gitAvailable) {
      return null;
    }

    const normalizedDir = path.resolve(dirPath);
    if (probeCache.has(normalizedDir)) {
      return probeCache.get(normalizedDir);
    }

    const probePromise = (async () => {
      try {
        const res = await runGitCommand(
          ['rev-parse', '--show-toplevel'],
          normalizedDir,
        );
        if (res.code === 0) {
          const rawRoot = res.stdout.replace(/\r?\n$/, '');
          if (!rawRoot) {
            return null;
          }
          const repoRoot = path.resolve(rawRoot);
          let repoRootReal;
          try {
            repoRootReal = await fs.promises.realpath(repoRoot);
          } catch {
            repoRootReal = repoRoot;
          }
          return { repoRoot, repoRootReal };
        }
        if (res.code === 128 && isNotGitRepoError(res.stderr)) {
          return null;
        }
        // Environment or unexpected git error -> fall back to native .gitignore
        gitAvailable = false;
        return null;
      } catch (err) {
        if (isAbortError(err, signal)) {
          throw createAbortError('Upload cancelled.');
        }
        gitAvailable = false;
        return null;
      }
    })();

    probeCache.set(normalizedDir, probePromise);
    return probePromise;
  }

  /**
   * Evaluates `repoRelativePosixPaths` against `git check-ignore --stdin -z`
   * in bounded batches.
   *
   * Returns a `Set<string>` of ignored paths, or `null` if `git` failed with
   * an environment/fatal error and the caller should fall back to native
   * `.gitignore` resolution.
   */
  async function checkIgnoredBatch(repoRoot, repoRelativePosixPaths) {
    if (disposed || (signal && signal.aborted)) {
      throw createAbortError('Upload cancelled.');
    }
    if (!gitAvailable) {
      return null;
    }
    if (
      !Array.isArray(repoRelativePosixPaths) ||
      repoRelativePosixPaths.length === 0
    ) {
      return new Set();
    }

    const ignored = new Set();
    for (let i = 0; i < repoRelativePosixPaths.length; i += batchLimit) {
      if (disposed || (signal && signal.aborted)) {
        throw createAbortError('Upload cancelled.');
      }
      const chunk = repoRelativePosixPaths.slice(i, i + batchLimit);
      const stdinPayload = `${chunk.join('\0')}\0`;

      let res;
      try {
        res = await runGitCommand(
          ['check-ignore', '--stdin', '-z'],
          repoRoot,
          stdinPayload,
        );
      } catch (err) {
        if (isAbortError(err, signal)) {
          throw createAbortError('Upload cancelled.');
        }
        gitAvailable = false;
        return null;
      }

      if (res.code === 0) {
        const parts = res.stdout.split('\0');
        for (const entry of parts) {
          if (entry.length > 0) {
            ignored.add(entry);
          }
        }
      } else if (res.code === 1) {
        // Exit code 1 means none of the candidate paths in this chunk were ignored
      } else {
        // Exit code 128 or other fatal/environment error -> fall back to native
        gitAvailable = false;
        return null;
      }
    }

    return ignored;
  }

  async function dispose() {
    disposed = true;
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
    killAllChildren();
    if (activeClosePromises.size > 0) {
      const waitAll = Promise.allSettled(Array.from(activeClosePromises));
      const timeout = new Promise((resolve) => {
        const timer = setTimeout(resolve, CHILD_KILL_WAIT_MS);
        timer.unref();
      });
      await Promise.race([waitAll, timeout]);
    }
  }

  return {
    probeRepoRoot,
    checkIgnoredBatch,
    dispose,
    isAvailable: () => gitAvailable,
  };
}

module.exports = {
  DEFAULT_GIT_CHECK_IGNORE_BATCH_SIZE,
  toPosixPath,
  createGitIgnoreEvaluator,
};
