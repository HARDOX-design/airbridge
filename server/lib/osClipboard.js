const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  execFile: defaultExecFile,
  spawn: defaultSpawn,
} = require('child_process');
const {
  MAX_CLIPBOARD_IMAGE_BYTES,
  detectImageFormat,
} = require('./clipboardImages');

const DEFAULT_MAX_BUFFER = 512 * 1024;

function buildMacUtf8Env(baseEnv = process.env) {
  return {
    ...baseEnv,
    LANG: 'en_US.UTF-8',
    LC_CTYPE: 'UTF-8',
  };
}

function execFileAsync(execFileFn, cmd, args, opts) {
  return new Promise((resolve, reject) => {
    execFileFn(cmd, args, opts, (err, stdout, stderr) => {
      if (err) return reject(err);
      resolve({ stdout, stderr });
    });
  });
}

function readOsClipboard({
  platform = process.platform,
  env = process.env,
  execFile = defaultExecFile,
} = {}) {
  return new Promise((resolve) => {
    if (platform === 'darwin') {
      execFile(
        'pbpaste',
        [],
        {
          timeout: 1000,
          maxBuffer: DEFAULT_MAX_BUFFER,
          encoding: 'utf8',
          env: buildMacUtf8Env(env),
        },
        (err, stdout) => {
          resolve(err ? '' : String(stdout || ''));
        },
      );
    } else if (platform === 'win32') {
      execFile(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw',
        ],
        {
          timeout: 1500,
          maxBuffer: DEFAULT_MAX_BUFFER,
          encoding: 'utf8',
          env,
        },
        (err, stdout) => {
          resolve(err ? '' : String(stdout || ''));
        },
      );
    } else {
      resolve('');
    }
  });
}

function runClipboardCommand(
  spawn,
  cmd,
  args,
  text,
  opts,
  timeoutMs = 3000,
  { unref = false } = {},
) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(Boolean(ok));
    };

    let proc;
    try {
      proc = spawn(cmd, args, opts);
    } catch {
      finish(false);
      return;
    }

    if (!proc || !proc.stdin || typeof proc.stdin.end !== 'function') {
      finish(false);
      return;
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          proc.kill?.('SIGTERM');
        } catch {}
        finish(false);
      }, timeoutMs);
      timer.unref?.();
    }

    if (unref) {
      proc.unref?.();
    }
    proc.on?.('error', () => finish(false));
    proc.stdin?.on?.('error', () => finish(false));
    proc.on?.('close', (code, signal) => finish(code === 0 && !signal));
    proc.on?.('exit', (code, signal) => finish(code === 0 && !signal));

    try {
      proc.stdin.end(text, 'utf8');
    } catch {
      finish(false);
    }
  });
}

function writeOsClipboard(
  text,
  {
    platform = process.platform,
    env = process.env,
    spawn = defaultSpawn,
    timeoutMs = 3000,
  } = {},
) {
  if (typeof text !== 'string' || text.length === 0) {
    return Promise.resolve(false);
  }
  if (platform === 'darwin') {
    return runClipboardCommand(
      spawn,
      'pbcopy',
      [],
      text,
      { env: buildMacUtf8Env(env) },
      timeoutMs,
      { unref: false },
    );
  }
  if (platform === 'win32') {
    return runClipboardCommand(
      spawn,
      'powershell',
      [
        '-NoProfile',
        '-Command',
        '[Console]::InputEncoding = [System.Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())',
      ],
      text,
      { env },
      timeoutMs,
      { unref: false },
    );
  }
  return Promise.resolve(false);
}

const MAC_CLIPBOARD_IMAGE_CLASSES = {
  PNGf: { appleClass: 'PNGf', ext: 'png', mimeType: 'image/png' },
  JPEG: { appleClass: 'JPEG', ext: 'jpg', mimeType: 'image/jpeg' },
  TIFF: { appleClass: 'TIFF', ext: 'tiff', mimeType: 'image/tiff' },
};

function normalizeMacImageDescriptor(descriptor) {
  if (!descriptor || typeof descriptor !== 'object') return null;
  const entry = MAC_CLIPBOARD_IMAGE_CLASSES[descriptor.appleClass];
  if (!entry) return null;
  const size = Number(descriptor.size);
  if (!Number.isFinite(size) || size <= 0) return null;
  return {
    appleClass: entry.appleClass,
    ext: entry.ext,
    mimeType: entry.mimeType,
    size,
    signature: `${entry.appleClass}:${size}`,
  };
}

function parseMacClipboardImageSignature(signature) {
  if (typeof signature !== 'string' || !signature) return null;
  const match = /^(PNGf|JPEG|TIFF):(\d+)$/.exec(signature.trim());
  if (!match) return null;
  return normalizeMacImageDescriptor({
    appleClass: match[1],
    size: Number(match[2]),
  });
}

function parseMacClipboardImageClass(infoOutput) {
  if (typeof infoOutput !== 'string' || !infoOutput) return null;
  const patterns = [
    { re: /«class PNGf»,\s*(\d+)/, appleClass: 'PNGf' },
    { re: /«class JPEG»,\s*(\d+)/, appleClass: 'JPEG' },
    { re: /«class TIFF»,\s*(\d+)/, appleClass: 'TIFF' },
  ];
  for (const entry of patterns) {
    const match = entry.re.exec(infoOutput);
    if (match) {
      const normalized = normalizeMacImageDescriptor({
        appleClass: entry.appleClass,
        size: Number(match[1]),
      });
      if (normalized) return normalized;
    }
  }
  return null;
}

async function getOsClipboardImageSignature({
  platform = process.platform,
  env = process.env,
  execFile = defaultExecFile,
} = {}) {
  try {
    if (platform === 'darwin') {
      const { stdout } = await execFileAsync(
        execFile,
        'osascript',
        ['-e', 'clipboard info'],
        {
          timeout: 1000,
          maxBuffer: 64 * 1024,
          encoding: 'utf8',
          env: buildMacUtf8Env(env),
        },
      );
      const parsed = parseMacClipboardImageClass(String(stdout || ''));
      return parsed ? parsed.signature : '';
    }
    if (platform === 'win32') {
      const { stdout } = await execFileAsync(
        execFile,
        'powershell',
        [
          '-STA',
          '-NoProfile',
          '-Command',
          'Add-Type -AssemblyName System.Windows.Forms; if ([System.Windows.Forms.Clipboard]::ContainsImage()) { $img = [System.Windows.Forms.Clipboard]::GetImage(); if ($img) { Write-Output ("WIN:" + $img.Width + "x" + $img.Height + ":" + $img.RawFormat.Guid.ToString()); $img.Dispose() } }',
        ],
        { timeout: 1500, maxBuffer: 16 * 1024, encoding: 'utf8', env },
      );
      return String(stdout || '').trim();
    }
  } catch {}
  return '';
}

async function readBoundedTempFile(filePath, maxBytes) {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let handle;
  try {
    handle = await fs.promises.open(filePath, openFlags);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) return null;
    return await handle.readFile();
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ELOOP')) return null;
    throw err;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

async function createPrivateTempDir() {
  const dir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'airbridge-clip-'),
  );
  await fs.promises.chmod(dir, 0o700).catch(() => {});
  return dir;
}

async function readOsClipboardImage({
  platform = process.platform,
  env = process.env,
  execFile = defaultExecFile,
  maxBytes = MAX_CLIPBOARD_IMAGE_BYTES,
  imageDescriptor = null,
  signature = '',
} = {}) {
  if (platform !== 'darwin' && platform !== 'win32') return null;
  let tmpDir = null;

  try {
    tmpDir = await createPrivateTempDir();
    const tmpRaw = path.join(tmpDir, 'read.raw');
    const tmpPng = path.join(tmpDir, 'read.png');
    if (platform === 'darwin') {
      const macEnv = buildMacUtf8Env(env);
      let parsed =
        normalizeMacImageDescriptor(imageDescriptor) ||
        parseMacClipboardImageSignature(signature);
      if (!parsed) {
        const { stdout } = await execFileAsync(
          execFile,
          'osascript',
          ['-e', 'clipboard info'],
          {
            timeout: 1000,
            maxBuffer: 64 * 1024,
            encoding: 'utf8',
            env: macEnv,
          },
        );
        parsed = parseMacClipboardImageClass(String(stdout || ''));
      }
      if (!parsed || parsed.size > maxBytes * 3) return null;

      const script = [
        'on run argv',
        'set targetPath to item 1 of argv',
        'set fRef to open for access (POSIX file targetPath) with write permission',
        'try',
        'set eof fRef to 0',
        `set imgData to the clipboard as «class ${parsed.appleClass}»`,
        'write imgData to fRef',
        'close access fRef',
        'on error errMsg number errNum',
        'try',
        'close access fRef',
        'end try',
        'error errMsg number errNum',
        'end try',
        'end run',
      ].join('\n');

      await execFileAsync(execFile, 'osascript', ['-e', script, '--', tmpRaw], {
        timeout: 4000,
        maxBuffer: 64 * 1024,
        env: macEnv,
      });

      let targetFile = tmpRaw;
      if (parsed.appleClass === 'TIFF') {
        await execFileAsync(
          execFile,
          '/usr/bin/sips',
          ['-s', 'format', 'png', tmpRaw, '--out', tmpPng],
          { timeout: 4000, maxBuffer: 64 * 1024, env: macEnv },
        );
        targetFile = tmpPng;
      }

      const buffer = await readBoundedTempFile(targetFile, maxBytes);
      if (!buffer) return null;
      const format = detectImageFormat(buffer);
      if (!format) return null;

      return {
        buffer,
        mimeType: format.mimeType,
        ext: format.ext,
        size: buffer.length,
        sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
        signature: parsed.signature,
      };
    }

    if (platform === 'win32') {
      await execFileAsync(
        execFile,
        'powershell',
        [
          '-STA',
          '-NoProfile',
          '-Command',
          'Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; if ([System.Windows.Forms.Clipboard]::ContainsImage()) { $img = [System.Windows.Forms.Clipboard]::GetImage(); if ($img) { $img.Save($env:AB_CLIP_OUT, [System.Drawing.Imaging.ImageFormat]::Png); $img.Dispose() } }',
        ],
        {
          timeout: 4000,
          maxBuffer: 64 * 1024,
          env: { ...env, AB_CLIP_OUT: tmpPng },
        },
      );

      const buffer = await readBoundedTempFile(tmpPng, maxBytes);
      if (!buffer) return null;
      const format = detectImageFormat(buffer);
      if (!format) return null;

      const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
      return {
        buffer,
        mimeType: format.mimeType,
        ext: format.ext,
        size: buffer.length,
        sha256,
        signature: `SHA:${sha256}`,
      };
    }
  } catch {
    return null;
  } finally {
    if (tmpDir) {
      await fs.promises
        .rm(tmpDir, { recursive: true, force: true })
        .catch(() => {});
    }
  }

  return null;
}

async function writeOsClipboardImage(
  filePath,
  mimeType = 'image/png',
  {
    platform = process.platform,
    env = process.env,
    execFile = defaultExecFile,
  } = {},
) {
  if (!filePath || typeof filePath !== 'string' || !path.isAbsolute(filePath))
    return false;
  if (platform !== 'darwin' && platform !== 'win32') return false;
  let tmpDir = null;

  try {
    tmpDir =
      platform === 'darwin' && mimeType !== 'image/png'
        ? await createPrivateTempDir()
        : null;
    const tmpPng = tmpDir ? path.join(tmpDir, 'write.png') : '';
    if (platform === 'darwin') {
      const macEnv = buildMacUtf8Env(env);
      let sourcePath = filePath;
      if (mimeType !== 'image/png') {
        await execFileAsync(
          execFile,
          '/usr/bin/sips',
          ['-s', 'format', 'png', filePath, '--out', tmpPng],
          { timeout: 4000, maxBuffer: 64 * 1024, env: macEnv },
        );
        sourcePath = tmpPng;
      }

      const script = [
        'on run argv',
        'set srcPath to item 1 of argv',
        'set the clipboard to (read (POSIX file srcPath) as «class PNGf»)',
        'end run',
      ].join('\n');

      await execFileAsync(
        execFile,
        'osascript',
        ['-e', script, '--', sourcePath],
        {
          timeout: 4000,
          maxBuffer: 64 * 1024,
          env: macEnv,
        },
      );
      return true;
    }

    if (platform === 'win32') {
      await execFileAsync(
        execFile,
        'powershell',
        [
          '-STA',
          '-NoProfile',
          '-Command',
          'Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $img = [System.Drawing.Image]::FromFile($env:AB_CLIP_IN); try { [System.Windows.Forms.Clipboard]::SetImage($img) } finally { $img.Dispose() }',
        ],
        {
          timeout: 4000,
          maxBuffer: 64 * 1024,
          env: { ...env, AB_CLIP_IN: filePath },
        },
      );
      return true;
    }
  } catch {
    return false;
  } finally {
    if (tmpDir) {
      await fs.promises
        .rm(tmpDir, { recursive: true, force: true })
        .catch(() => {});
    }
  }

  return false;
}

function buildMacClipboardWatcherScript(intervalMs) {
  const intervalSeconds = (
    Math.max(50, Math.round(Number(intervalMs) || 900)) / 1000
  ).toFixed(3);
  return [
    "ObjC.import('AppKit');",
    "ObjC.import('Foundation');",
    'const pb = $.NSPasteboard.generalPasteboard;',
    'const out = $.NSFileHandle.fileHandleWithStandardOutput;',
    'let last = Number(pb.changeCount);',
    'while (true) {',
    `  $.NSThread.sleepForTimeInterval(${intervalSeconds});`,
    '  const count = Number(pb.changeCount);',
    '  if (count !== last) {',
    '    last = count;',
    "    const data = $(String(count) + '\\n').dataUsingEncoding($.NSUTF8StringEncoding);",
    '    out.writeData(data);',
    '  }',
    '}',
  ].join('\n');
}

function buildWinClipboardWatcherScript(intervalMs) {
  const safeIntervalMs = Math.max(50, Math.round(Number(intervalMs) || 900));
  return [
    'Add-Type -TypeDefinition \'using System; using System.Runtime.InteropServices; public static class AirBridgeClipSeq { [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber(); }\'',
    '$last = [AirBridgeClipSeq]::GetClipboardSequenceNumber()',
    'while ($true) {',
    `  Start-Sleep -Milliseconds ${safeIntervalMs}`,
    '  $seq = [AirBridgeClipSeq]::GetClipboardSequenceNumber()',
    '  if ($seq -ne $last) {',
    '    $last = $seq',
    '    [Console]::Out.WriteLine($seq)',
    '    [Console]::Out.Flush()',
    '  }',
    '}',
  ].join('\n');
}

function createOsClipboardWatcher({
  platform = process.platform,
  env = process.env,
  spawn = defaultSpawn,
  pollIntervalMs = 900,
} = {}) {
  if (platform !== 'darwin' && platform !== 'win32') {
    return null;
  }

  let activeChild = null;
  let activeCleanup = null;

  function stop() {
    if (activeCleanup) {
      const cleanup = activeCleanup;
      activeCleanup = null;
      cleanup();
    }
  }

  function start({ onChange, onExit, onError } = {}) {
    if (activeChild) return true;

    const cmd = platform === 'darwin' ? 'osascript' : 'powershell';
    const args =
      platform === 'darwin'
        ? [
            '-l',
            'JavaScript',
            '-e',
            buildMacClipboardWatcherScript(pollIntervalMs),
          ]
        : [
            '-STA',
            '-NoProfile',
            '-Command',
            buildWinClipboardWatcherScript(pollIntervalMs),
          ];
    const spawnEnv = platform === 'darwin' ? buildMacUtf8Env(env) : env;

    let proc;
    try {
      proc = spawn(cmd, args, {
        env: spawnEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      onError?.(err);
      onExit?.({ code: null, signal: null, error: err });
      return false;
    }

    if (!proc) {
      const err = new Error('Failed to spawn OS clipboard watcher process');
      onError?.(err);
      onExit?.({ code: null, signal: null, error: err });
      return false;
    }

    let procStopped = false;
    let procExited = false;
    let stdoutBuffer = '';
    activeChild = proc;

    const killProc = () => {
      try {
        proc.kill?.('SIGTERM');
      } catch {}
    };

    const detachParentExit = () => {
      try {
        process.off('exit', killProc);
      } catch {}
    };

    process.once('exit', killProc);

    const finalize = () => {
      detachParentExit();
      if (activeChild === proc) {
        activeChild = null;
      }
      if (activeCleanup === stopProc) {
        activeCleanup = null;
      }
    };

    const stopProc = () => {
      if (procStopped) return;
      procStopped = true;
      finalize();
      try {
        proc.stdout?.removeAllListeners?.('data');
      } catch {}
      try {
        proc.stderr?.removeAllListeners?.('data');
      } catch {}
      killProc();
    };

    activeCleanup = stopProc;

    proc.stdout?.on?.('data', (chunk) => {
      if (procStopped) return;
      stdoutBuffer += String(chunk || '');
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() || '';
      for (const line of lines) {
        const seq = line.trim();
        if (seq) {
          onChange?.(seq);
        }
      }
    });

    // Drain stderr so child output never blocks on a full pipe buffer
    proc.stderr?.on?.('data', () => {});

    proc.on?.('error', (err) => {
      finalize();
      if (procStopped || procExited) return;
      procExited = true;
      onError?.(err);
      onExit?.({ code: null, signal: null, error: err });
    });

    proc.on?.('exit', (code, signal) => {
      finalize();
      if (procStopped || procExited) return;
      procExited = true;
      onExit?.({ code, signal, error: null });
    });

    return true;
  }

  return {
    platform,
    start,
    stop,
    isRunning: () => activeChild !== null,
  };
}

module.exports = {
  buildMacUtf8Env,
  parseMacClipboardImageClass,
  parseMacClipboardImageSignature,
  readOsClipboard,
  runClipboardCommand,
  writeOsClipboard,
  getOsClipboardImageSignature,
  readOsClipboardImage,
  writeOsClipboardImage,
  createOsClipboardWatcher,
};
