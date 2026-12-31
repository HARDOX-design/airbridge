'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { compileGitignoreLayer } = require('../../server/lib/excludePatterns');
const { createAbortError, isAbortError } = require('./transferHelpers');

const DEFAULT_GIT_CHECK_IGNORE_BATCH_SIZE = 256;
const MAX_STDERR_BYTES = 64 * 1024;
const CHILD_KILL_WAIT_MS = 2000;

function toPosixPath(relPath) {
  return String(relPath || '').replace(/\\/g, '/');
}

function isPathWithinRoot(targetPath, rootPath) {
  const rel = path.relative(rootPath, targetPath);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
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
          let repoRootReal = repoRoot;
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

async function readFileIfExists(filePath, runLimited) {
  const reader = () => fs.promises.readFile(filePath, 'utf8');
  try {
    return await (typeof runLimited === 'function'
      ? runLimited(reader)
      : reader());
  } catch (err) {
    if (
      err &&
      (err.code === 'ENOENT' ||
        err.code === 'EISDIR' ||
        err.code === 'ENOTDIR' ||
        err.code === 'EACCES')
    ) {
      return null;
    }
    throw err;
  }
}

async function pathExists(targetPath, runLimited) {
  const checker = () => fs.promises.lstat(targetPath);
  try {
    return await (typeof runLimited === 'function'
      ? runLimited(checker)
      : checker());
  } catch {
    return null;
  }
}

/**
 * Native pure-JS ancestor `.gitignore` loader used when `git` is unavailable,
 * returns an environment error, or the target is outside a Git repository.
 *
 * Walks upward from the target to locate a `.git` root (or falls back to `cwd`
 * if the target is within `cwd`, otherwise the target's own directory) and
 * compiles `.git/info/exclude` plus all ancestor `.gitignore` files in order.
 */
async function loadNativeAncestorGitignore(
  targetPath,
  isDir,
  cwd,
  runLimited = null,
  options = {},
) {
  const { includeTargetDir = !isDir } = options || {};
  const resolvedTarget = path.resolve(targetPath);
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const startDir = isDir ? resolvedTarget : path.dirname(resolvedTarget);

  let gitAnchor = null;
  let gitEntryStat = null;
  let cursor = startDir;
  while (true) {
    const gitMarker = path.join(cursor, '.git');
    const stat = await pathExists(gitMarker, runLimited);
    if (stat) {
      gitAnchor = cursor;
      gitEntryStat = stat;
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }

  let anchorRoot;
  if (gitAnchor) {
    anchorRoot = gitAnchor;
  } else if (isPathWithinRoot(resolvedTarget, resolvedCwd)) {
    anchorRoot = resolvedCwd;
  } else {
    anchorRoot = startDir;
  }

  const layers = [];

  // Load .git/info/exclude if a .git directory exists at anchorRoot
  if (gitAnchor && gitEntryStat && gitEntryStat.isDirectory()) {
    const infoExcludePath = path.join(gitAnchor, '.git', 'info', 'exclude');
    const infoExcludeContent = await readFileIfExists(
      infoExcludePath,
      runLimited,
    );
    if (
      typeof infoExcludeContent === 'string' &&
      infoExcludeContent.length > 0
    ) {
      const layer = compileGitignoreLayer(infoExcludeContent, '');
      if (layer.rules.length > 0) {
        layers.push(layer);
      }
    }
  }

  // Build ordered directory chain from anchorRoot down to startDir
  const relStart = path.relative(anchorRoot, startDir);
  const segments =
    relStart && relStart !== '.'
      ? relStart.split(path.sep).filter(Boolean)
      : [];
  const dirChain = [anchorRoot];
  let current = anchorRoot;
  for (const seg of segments) {
    current = path.join(current, seg);
    dirChain.push(current);
  }

  const limit = includeTargetDir ? dirChain.length : dirChain.length - 1;
  for (let i = 0; i < limit; i += 1) {
    const dir = dirChain[i];
    const gitignorePath = path.join(dir, '.gitignore');
    const content = await readFileIfExists(gitignorePath, runLimited);
    if (typeof content === 'string' && content.length > 0) {
      const baseRel = toPosixPath(path.relative(anchorRoot, dir));
      const layer = compileGitignoreLayer(
        content,
        baseRel === '.' ? '' : baseRel,
      );
      if (layer.rules.length > 0) {
        layers.push(layer);
      }
    }
  }

  const rawTargetRel = path.relative(anchorRoot, resolvedTarget);
  const targetRelPosix =
    rawTargetRel && rawTargetRel !== '.' ? toPosixPath(rawTargetRel) : '';

  return {
    anchorRoot,
    targetRelPosix,
    layers,
  };
}

module.exports = {
  DEFAULT_GIT_CHECK_IGNORE_BATCH_SIZE,
  toPosixPath,
  createGitIgnoreEvaluator,
  loadNativeAncestorGitignore,
};
