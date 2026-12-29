'use strict';

const DEFAULT_THROTTLE_MS = 80;

function formatBytes(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return '0 B';
  if (num < 1024) return `${Math.round(num)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = num / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toFixed(1)} ${units[idx]}`;
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '--';
  const totalSec = Math.round(seconds);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return `${mins}m ${secs}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${remMins}m`;
}

function formatSpeed(bytesPerSec) {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 B/s';
  return `${formatBytes(bytesPerSec)}/s`;
}

function renderBar(ratio, width = 20) {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * width);
  if (filled >= width) {
    return `[${'='.repeat(width)}]`;
  }
  if (filled <= 0) {
    return `[${'-'.repeat(width)}]`;
  }
  return `[${'='.repeat(filled - 1)}>${'-'.repeat(width - filled)}]`;
}

function truncateLine(line, maxCols) {
  const limit = Math.max(20, (Number(maxCols) || 80) - 1);
  if (line.length <= limit) return line;
  return `${line.slice(0, limit - 3)}...`;
}

function createProgressReporter(options = {}) {
  const {
    stderr = process.stderr,
    enabled = true,
    isTTY = Boolean(stderr && stderr.isTTY),
    throttleMs = DEFAULT_THROTTLE_MS,
    now = () => Date.now(),
    getColumns = () =>
      stderr && Number.isFinite(stderr.columns) ? stderr.columns : 80,
  } = options;

  const active = Boolean(
    enabled && isTTY && stderr && typeof stderr.write === 'function',
  );

  const state = {
    phase: 'Transferring',
    label: '',
    transferredBytes: 0,
    preexistingBytes: 0,
    totalBytes: null,
    completedFiles: 0,
    totalFiles: null,
    startedAt: now(),
    lastRenderAt: 0,
    hasRendered: false,
    pauseCount: 0,
    finished: false,
  };

  function buildLine() {
    const elapsedSec = Math.max(0.001, (now() - state.startedAt) / 1000);
    const speed = state.transferredBytes / elapsedSec;
    const completedBytes = state.preexistingBytes + state.transferredBytes;
    const parts = [state.phase];

    const hasKnownTotal =
      Number.isFinite(state.totalBytes) && state.totalBytes > 0;
    if (hasKnownTotal) {
      const ratio = Math.min(1, completedBytes / state.totalBytes);
      const pct = Math.round(ratio * 100);
      parts.push(renderBar(ratio, 20));
      parts.push(`${String(pct).padStart(3, ' ')}%`);
      parts.push(
        `${formatBytes(completedBytes)} / ${formatBytes(state.totalBytes)}`,
      );
      parts.push(formatSpeed(speed));
      if (speed > 0 && completedBytes < state.totalBytes) {
        const remainingSec = (state.totalBytes - completedBytes) / speed;
        parts.push(`ETA ${formatDuration(remainingSec)}`);
      }
    } else {
      parts.push(formatBytes(completedBytes));
      parts.push(formatSpeed(speed));
      parts.push(formatDuration(elapsedSec));
    }

    if (Number.isFinite(state.totalFiles) && state.totalFiles > 0) {
      const done = Math.min(state.completedFiles, state.totalFiles);
      parts.push(`(${done}/${state.totalFiles})`);
    } else if (state.completedFiles > 0) {
      parts.push(`(${state.completedFiles} files)`);
    }

    if (state.label) {
      parts.push(state.label);
    }

    return truncateLine(parts.join(' '), getColumns());
  }

  function render(force = false) {
    if (!active || state.finished || state.pauseCount > 0) return;
    const current = now();
    if (
      !force &&
      state.hasRendered &&
      current - state.lastRenderAt < throttleMs
    ) {
      return;
    }
    state.lastRenderAt = current;
    state.hasRendered = true;
    stderr.write(`\r\x1b[K${buildLine()}`);
  }

  function start(opts = {}) {
    if (opts.phase !== undefined) state.phase = String(opts.phase);
    if (opts.label !== undefined) state.label = String(opts.label || '');
    if (opts.transferredBytes !== undefined) {
      state.transferredBytes = Math.max(0, Number(opts.transferredBytes) || 0);
    } else {
      state.transferredBytes = 0;
    }
    if (opts.preexistingBytes !== undefined) {
      state.preexistingBytes = Math.max(0, Number(opts.preexistingBytes) || 0);
    } else {
      state.preexistingBytes = 0;
    }
    if (opts.totalBytes !== undefined) {
      state.totalBytes =
        opts.totalBytes === null ? null : Math.max(0, Number(opts.totalBytes));
    }
    if (opts.completedFiles !== undefined) {
      state.completedFiles = Math.max(0, Number(opts.completedFiles) || 0);
    } else {
      state.completedFiles = 0;
    }
    if (opts.totalFiles !== undefined) {
      state.totalFiles =
        opts.totalFiles === null ? null : Math.max(0, Number(opts.totalFiles));
    }
    state.startedAt = now();
    state.lastRenderAt = 0;
    state.finished = false;
    render(true);
  }

  function update(patch = {}, force = false) {
    if (patch.phase !== undefined) state.phase = String(patch.phase);
    if (patch.label !== undefined) state.label = String(patch.label || '');
    if (patch.transferredBytes !== undefined) {
      state.transferredBytes = Math.max(0, Number(patch.transferredBytes) || 0);
    }
    if (patch.preexistingBytes !== undefined) {
      state.preexistingBytes = Math.max(0, Number(patch.preexistingBytes) || 0);
    }
    if (patch.totalBytes !== undefined) {
      state.totalBytes =
        patch.totalBytes === null
          ? null
          : Math.max(0, Number(patch.totalBytes));
    }
    if (patch.completedFiles !== undefined) {
      state.completedFiles = Math.max(0, Number(patch.completedFiles) || 0);
    }
    if (patch.totalFiles !== undefined) {
      state.totalFiles =
        patch.totalFiles === null
          ? null
          : Math.max(0, Number(patch.totalFiles));
    }
    render(force);
  }

  function addBytes(delta, label) {
    const inc = Number(delta);
    if (Number.isFinite(inc) && inc > 0) {
      state.transferredBytes += inc;
    }
    if (label !== undefined) {
      state.label = String(label || '');
    }
    render(false);
  }

  function addPreexistingBytes(delta, label) {
    const inc = Number(delta);
    if (Number.isFinite(inc) && inc > 0) {
      state.preexistingBytes += inc;
    }
    if (label !== undefined) {
      state.label = String(label || '');
    }
    render(false);
  }

  function addTotalBytes(delta) {
    const inc = Number(delta);
    if (!Number.isFinite(inc) || inc <= 0) return;
    if (state.totalBytes === null) {
      state.totalBytes = inc;
    } else {
      state.totalBytes += inc;
    }
    render(false);
  }

  function incrementFiles(label) {
    state.completedFiles += 1;
    if (label !== undefined) {
      state.label = String(label || '');
    }
    render(false);
  }

  function pause() {
    state.pauseCount += 1;
    if (state.pauseCount === 1) {
      clear();
    }
  }

  function resume() {
    if (state.pauseCount <= 0) return;
    state.pauseCount -= 1;
    if (state.pauseCount === 0 && active && !state.finished) {
      render(true);
    }
  }

  function clear() {
    if (!active || !state.hasRendered) return;
    stderr.write('\r\x1b[K');
    state.hasRendered = false;
  }

  function finish() {
    state.finished = true;
    clear();
  }

  return {
    active,
    start,
    update,
    addBytes,
    addPreexistingBytes,
    addTotalBytes,
    incrementFiles,
    render,
    pause,
    resume,
    clear,
    finish,
  };
}

module.exports = {
  DEFAULT_THROTTLE_MS,
  formatBytes,
  formatDuration,
  formatSpeed,
  createProgressReporter,
};
