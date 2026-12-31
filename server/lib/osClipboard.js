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
const MAX_CLIPBOARD_TEXT_BYTES = 256 * 1024;
const LINUX_IMAGE_MIME_TYPES = [
  { mimeType: 'image/png', ext: 'png' },
  { mimeType: 'image/jpeg', ext: 'jpg' },
  { mimeType: 'image/webp', ext: 'webp' },
  { mimeType: 'image/gif', ext: 'gif' },
];
const LINUX_IMAGE_MIME_SET = new Set(
  LINUX_IMAGE_MIME_TYPES.map((entry) => entry.mimeType),
);

let cachedDefaultLinuxTools = null;

function findExecutableInPath(binName, env = process.env) {
  if (typeof binName !== 'string' || !binName) return '';
  if (path.isAbsolute(binName)) {
    try {
      const stat = fs.statSync(binName);
      if (stat.isFile()) {
        fs.accessSync(binName, fs.constants.X_OK);
        return binName;
      }
    } catch {}
    return '';
  }
  const rawPath = env && typeof env.PATH === 'string' ? env.PATH : '';
  if (!rawPath) return '';
  for (const dir of rawPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binName);
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {}
  }
  return '';
}

function probeLinuxClipboardTools({ env = process.env, lookPath = null } = {}) {
  const useDefaultCache = env === process.env && !lookPath;
  if (useDefaultCache && cachedDefaultLinuxTools) {
    return cachedDefaultLinuxTools;
  }

  const resolveBin =
    typeof lookPath === 'function'
      ? (name) => {
          try {
            const p = lookPath(name);
            return typeof p === 'string' && p.trim() ? p.trim() : '';
          } catch {
            return '';
          }
        }
      : (name) => findExecutableInPath(name, env);

  const hasWayland =
    Boolean(env) &&
    typeof env.WAYLAND_DISPLAY === 'string' &&
    env.WAYLAND_DISPLAY.trim().length > 0;
  const hasX11 =
    Boolean(env) &&
    typeof env.DISPLAY === 'string' &&
    env.DISPLAY.trim().length > 0;

  let readTool = '';
  let readPath = '';
  let writeTool = '';
  let writePath = '';

  if (hasWayland) {
    const wlPaste = resolveBin('wl-paste');
    if (wlPaste) {
      readTool = 'wl-paste';
      readPath = wlPaste;
    }
    const wlCopy = resolveBin('wl-copy');
    if (wlCopy) {
      writeTool = 'wl-copy';
      writePath = wlCopy;
    }
  }

  if (hasX11) {
    if (!readTool) {
      const xclip = resolveBin('xclip');
      if (xclip) {
        readTool = 'xclip';
        readPath = xclip;
      } else {
        const xsel = resolveBin('xsel');
        if (xsel) {
          readTool = 'xsel';
          readPath = xsel;
        }
      }
    }
    if (!writeTool) {
      const xclip = resolveBin('xclip');
      if (xclip) {
        writeTool = 'xclip';
        writePath = xclip;
      } else {
        const xsel = resolveBin('xsel');
        if (xsel) {
          writeTool = 'xsel';
          writePath = xsel;
        }
      }
    }
  }

  const canRead = readTool !== '';
  const canWrite = writeTool !== '';
  const canReadImage = readTool === 'wl-paste' || readTool === 'xclip';
  const canWriteImage = writeTool === 'wl-copy' || writeTool === 'xclip';
  const canWatch = readTool === 'wl-paste';
  const displayServer = hasWayland ? 'wayland' : hasX11 ? 'x11' : 'none';

  let status;
  let hint;
  if (displayServer === 'none') {
    status = 'unavailable';
    hint = '';
  } else if (canRead && canWrite && canReadImage && canWriteImage) {
    status = 'ready';
    hint = '';
  } else if (canRead || canWrite) {
    status = 'partial';
    const usesXsel = readTool === 'xsel' || writeTool === 'xsel';
    if (hasWayland) {
      hint = usesXsel
        ? 'xsel only supports text clipboard sync. Install wl-clipboard (Wayland) or xclip (X11) to enable image clipboard sync (e.g. sudo apt install wl-clipboard).'
        : 'Install wl-clipboard for full Wayland clipboard text and image sync (e.g. sudo apt install wl-clipboard).';
    } else {
      hint = usesXsel
        ? 'xsel only supports text clipboard sync. Install xclip to enable image clipboard sync (e.g. sudo apt install xclip).'
        : 'Install xclip for full X11 clipboard text and image sync (e.g. sudo apt install xclip).';
    }
  } else {
    status = 'unavailable';
    if (hasWayland && hasX11) {
      hint =
        'Install wl-clipboard (Wayland) or xclip (X11) to enable host clipboard sync (e.g. sudo apt install wl-clipboard).';
    } else if (hasWayland) {
      hint =
        'Install wl-clipboard to enable Wayland host clipboard sync (e.g. sudo apt install wl-clipboard).';
    } else {
      hint =
        'Install xclip to enable X11 host clipboard sync (e.g. sudo apt install xclip).';
    }
  }

  const result = {
    hasWayland,
    hasX11,
    displayServer,
    status,
    readTool,
    readPath,
    writeTool,
    writePath,
    canRead,
    canWrite,
    canReadImage,
    canWriteImage,
    canWatch,
    hint,
  };

  if (useDefaultCache) {
    cachedDefaultLinuxTools = result;
  }
  return result;
}

function probeOsClipboardCapabilities({
  platform = process.platform,
  env = process.env,
  lookPath = null,
} = {}) {
  if (platform === 'darwin' || platform === 'win32') {
    return {
      platform,
      displayServer: 'native',
      status: 'ready',
      canRead: true,
      canWrite: true,
      canReadImage: true,
      canWriteImage: true,
      canWatch: true,
      readTool: '',
      writeTool: '',
      hint: '',
    };
  }
  if (platform === 'linux') {
    return {
      platform,
      ...probeLinuxClipboardTools({ env, lookPath }),
    };
  }
  return {
    platform,
    displayServer: 'none',
    status: 'unavailable',
    canRead: false,
    canWrite: false,
    canReadImage: false,
    canWriteImage: false,
    canWatch: false,
    readTool: '',
    writeTool: '',
    hint: '',
  };
}

function formatHostClipboardStatus(caps = null) {
  const src =
    caps && typeof caps === 'object' ? caps : probeOsClipboardCapabilities();
  const status =
    src.status === 'ready' ||
    src.status === 'partial' ||
    src.status === 'unavailable'
      ? src.status
      : 'unavailable';
  return {
    platform:
      typeof src.platform === 'string' ? src.platform : process.platform,
    displayServer:
      typeof src.displayServer === 'string' ? src.displayServer : 'none',
    status,
    canRead: Boolean(src.canRead),
    canWrite: Boolean(src.canWrite),
    canReadImage: Boolean(src.canReadImage),
    canWriteImage: Boolean(src.canWriteImage),
    canWatch: Boolean(src.canWatch),
    readTool: typeof src.readTool === 'string' ? src.readTool : '',
    writeTool: typeof src.writeTool === 'string' ? src.writeTool : '',
    hint: typeof src.hint === 'string' ? src.hint : '',
  };
}

function parseLinuxClipboardTargets(output) {
  if (typeof output !== 'string' || !output) return null;
  const offered = new Set();
  for (const rawLine of output.split(/\r?\n/)) {
    const cleaned = rawLine.split(';')[0].trim().toLowerCase();
    if (cleaned) {
      offered.add(cleaned);
    }
  }
  for (const entry of LINUX_IMAGE_MIME_TYPES) {
    if (offered.has(entry.mimeType)) {
      return entry;
    }
  }
  return null;
}

function parseLinuxImageSignature(signature) {
  if (typeof signature !== 'string' || !signature) return null;
  const match = /^LINUX:(image\/(?:png|jpeg|webp|gif)):([a-f0-9]{64})$/i.exec(
    signature.trim(),
  );
  if (!match) return null;
  const mimeType = match[1].toLowerCase();
  const entry = LINUX_IMAGE_MIME_TYPES.find((e) => e.mimeType === mimeType);
  if (!entry) return null;
  return {
    mimeType: entry.mimeType,
    ext: entry.ext,
    sha256: match[2].toLowerCase(),
    signature: `LINUX:${entry.mimeType}:${match[2].toLowerCase()}`,
  };
}

function spawnBoundedBinaryCommand(
  spawn,
  cmd,
  args,
  opts,
  maxBytes = MAX_CLIPBOARD_IMAGE_BYTES,
  timeoutMs = 4000,
) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const chunks = [];
    let totalBytes = 0;

    const finish = (buf) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(buf);
    };

    let proc;
    try {
      proc = spawn(cmd, args, {
        ...opts,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      finish(null);
      return;
    }

    if (!proc || !proc.stdout) {
      finish(null);
      return;
    }

    const killProc = () => {
      try {
        proc.kill?.('SIGTERM');
      } catch {}
    };

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        killProc();
        finish(null);
      }, timeoutMs);
      timer.unref?.();
    }

    proc.stdout.on?.('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        killProc();
        finish(null);
        return;
      }
      chunks.push(buf);
    });

    proc.on?.('error', () => finish(null));
    proc.on?.('close', (code, signal) => {
      if (code !== 0 || signal || totalBytes === 0 || totalBytes > maxBytes) {
        finish(null);
        return;
      }
      finish(Buffer.concat(chunks, totalBytes));
    });
  });
}

const MAC_EXCLUDED_PASTEBOARD_TYPES = [
  'org.nspasteboard.ConcealedType',
  'org.nspasteboard.TransientType',
  'org.nspasteboard.AutoGeneratedType',
];

const WIN_EXCLUDED_CLIPBOARD_FORMATS = [
  'ExcludeClipboardContentFromMonitorProcessing',
  'CanIncludeInClipboardHistory',
];

function buildMacConcealedCheckScript() {
  const excludedList = JSON.stringify(MAC_EXCLUDED_PASTEBOARD_TYPES);
  return [
    "ObjC.import('AppKit');",
    'const pb = $.NSPasteboard.generalPasteboard;',
    'const types = pb.types;',
    `const excluded = new Set(${excludedList});`,
    'let found = false;',
    'if (types) {',
    '  const len = Number(types.count);',
    '  for (let i = 0; i < len; i++) {',
    '    const t = ObjC.unwrap(types.objectAtIndex(i));',
    '    if (excluded.has(t)) { found = true; break; }',
    '  }',
    '}',
    "found ? 'CONCEALED' : 'OK';",
  ].join('\n');
}

function isMacConcealedCheckOutput(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return false;
  if (trimmed === 'CONCEALED') return true;
  return MAC_EXCLUDED_PASTEBOARD_TYPES.some((marker) =>
    trimmed.includes(marker),
  );
}

function buildWinReadClipboardCommand({ excludePasswords = true } = {}) {
  if (!excludePasswords) {
    return '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw';
  }
  return [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
    'Add-Type -TypeDefinition \'using System; using System.Runtime.InteropServices; public static class AirBridgeClipFilter { [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern uint RegisterClipboardFormat(string lpszFormat); [DllImport("user32.dll")] public static extern bool IsClipboardFormatAvailable(uint format); }\';',
    '$fmtExclude = [AirBridgeClipFilter]::RegisterClipboardFormat("ExcludeClipboardContentFromMonitorProcessing");',
    '$fmtHistory = [AirBridgeClipFilter]::RegisterClipboardFormat("CanIncludeInClipboardHistory");',
    'if (($fmtExclude -ne 0 -and [AirBridgeClipFilter]::IsClipboardFormatAvailable($fmtExclude)) -or ($fmtHistory -ne 0 -and [AirBridgeClipFilter]::IsClipboardFormatAvailable($fmtHistory))) { return };',
    'Get-Clipboard -Raw',
  ].join(' ');
}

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
  excludePasswords = true,
  lookPath = null,
} = {}) {
  return new Promise((resolve) => {
    if (platform === 'darwin') {
      const macEnv = buildMacUtf8Env(env);
      const readMacText = () => {
        execFile(
          'pbpaste',
          [],
          {
            timeout: 1000,
            maxBuffer: DEFAULT_MAX_BUFFER,
            encoding: 'utf8',
            env: macEnv,
          },
          (err, stdout) => {
            resolve(err ? '' : String(stdout || ''));
          },
        );
      };
      if (!excludePasswords) {
        readMacText();
        return;
      }
      execFile(
        'osascript',
        ['-l', 'JavaScript', '-e', buildMacConcealedCheckScript()],
        {
          timeout: 1000,
          maxBuffer: 64 * 1024,
          encoding: 'utf8',
          env: macEnv,
        },
        (checkErr, checkStdout) => {
          if (checkErr || isMacConcealedCheckOutput(checkStdout)) {
            resolve('');
            return;
          }
          readMacText();
        },
      );
    } else if (platform === 'win32') {
      execFile(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          buildWinReadClipboardCommand({ excludePasswords }),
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
    } else if (platform === 'linux') {
      const tools = probeLinuxClipboardTools({ env, lookPath });
      let cmd = '';
      let args = [];
      if (tools.readTool === 'wl-paste') {
        cmd = tools.readPath || 'wl-paste';
        args = ['--no-newline'];
      } else if (tools.readTool === 'xclip') {
        cmd = tools.readPath || 'xclip';
        args = ['-selection', 'clipboard', '-o'];
      } else if (tools.readTool === 'xsel') {
        cmd = tools.readPath || 'xsel';
        args = ['--clipboard', '--output'];
      } else {
        resolve('');
        return;
      }
      execFile(
        cmd,
        args,
        {
          timeout: 1500,
          maxBuffer: MAX_CLIPBOARD_TEXT_BYTES,
          encoding: 'utf8',
          env,
        },
        (err, stdout) => {
          if (err) {
            resolve('');
            return;
          }
          const text = String(stdout || '');
          if (Buffer.byteLength(text, 'utf8') > MAX_CLIPBOARD_TEXT_BYTES) {
            resolve('');
            return;
          }
          resolve(text);
        },
      );
    } else {
      resolve('');
    }
  });
}

function buildWinReadClipboardWithStatusCommand({
  excludePasswords = true,
} = {}) {
  if (!excludePasswords) {
    return '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw';
  }
  return [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
    'Add-Type -TypeDefinition \'using System; using System.Runtime.InteropServices; public static class AirBridgeClipFilter { [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern uint RegisterClipboardFormat(string lpszFormat); [DllImport("user32.dll")] public static extern bool IsClipboardFormatAvailable(uint format); }\';',
    '$fmtExclude = [AirBridgeClipFilter]::RegisterClipboardFormat("ExcludeClipboardContentFromMonitorProcessing");',
    '$fmtHistory = [AirBridgeClipFilter]::RegisterClipboardFormat("CanIncludeInClipboardHistory");',
    'if (($fmtExclude -ne 0 -and [AirBridgeClipFilter]::IsClipboardFormatAvailable($fmtExclude)) -or ($fmtHistory -ne 0 -and [AirBridgeClipFilter]::IsClipboardFormatAvailable($fmtHistory))) { exit 3 };',
    'Get-Clipboard -Raw',
  ].join(' ');
}

function readOsClipboardWithStatus({
  platform = process.platform,
  env = process.env,
  execFile = defaultExecFile,
  excludePasswords = true,
  lookPath = null,
} = {}) {
  return new Promise((resolve) => {
    const finishText = (err, stdout, { emptyOnExit1 = false } = {}) => {
      if (err) {
        if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          resolve({ status: 'too_large', text: '' });
          return;
        }
        if (err.code === 'ENOENT') {
          resolve({ status: 'unavailable', text: '' });
          return;
        }
        if (emptyOnExit1 && err.code === 1 && !String(stdout || '').trim()) {
          resolve({ status: 'empty', text: '' });
          return;
        }
        resolve({ status: 'error', text: '' });
        return;
      }
      const text = String(stdout || '');
      if (Buffer.byteLength(text, 'utf8') > MAX_CLIPBOARD_TEXT_BYTES) {
        resolve({ status: 'too_large', text: '' });
        return;
      }
      if (!text.trim()) {
        resolve({ status: 'empty', text: '' });
        return;
      }
      resolve({ status: 'ok', text });
    };

    if (platform === 'darwin') {
      const macEnv = buildMacUtf8Env(env);
      const readMacText = () => {
        execFile(
          'pbpaste',
          [],
          {
            timeout: 1000,
            maxBuffer: DEFAULT_MAX_BUFFER,
            encoding: 'utf8',
            env: macEnv,
          },
          (err, stdout) => {
            finishText(err, stdout);
          },
        );
      };
      if (!excludePasswords) {
        readMacText();
        return;
      }
      execFile(
        'osascript',
        ['-l', 'JavaScript', '-e', buildMacConcealedCheckScript()],
        {
          timeout: 1000,
          maxBuffer: 64 * 1024,
          encoding: 'utf8',
          env: macEnv,
        },
        (checkErr, checkStdout) => {
          if (checkErr || isMacConcealedCheckOutput(checkStdout)) {
            resolve({ status: 'excluded', text: '' });
            return;
          }
          readMacText();
        },
      );
    } else if (platform === 'win32') {
      execFile(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          buildWinReadClipboardWithStatusCommand({ excludePasswords }),
        ],
        {
          timeout: 1500,
          maxBuffer: DEFAULT_MAX_BUFFER,
          encoding: 'utf8',
          env,
        },
        (err, stdout) => {
          if (err && err.code === 3) {
            resolve({ status: 'excluded', text: '' });
            return;
          }
          finishText(err, stdout);
        },
      );
    } else if (platform === 'linux') {
      const tools = probeLinuxClipboardTools({ env, lookPath });
      let cmd = '';
      let args = [];
      if (tools.readTool === 'wl-paste') {
        cmd = tools.readPath || 'wl-paste';
        args = ['--no-newline'];
      } else if (tools.readTool === 'xclip') {
        cmd = tools.readPath || 'xclip';
        args = ['-selection', 'clipboard', '-o'];
      } else if (tools.readTool === 'xsel') {
        cmd = tools.readPath || 'xsel';
        args = ['--clipboard', '--output'];
      } else {
        resolve({ status: 'unavailable', text: '' });
        return;
      }
      execFile(
        cmd,
        args,
        {
          timeout: 1500,
          maxBuffer: MAX_CLIPBOARD_TEXT_BYTES + 1024,
          encoding: 'utf8',
          env,
        },
        (err, stdout) => {
          finishText(err, stdout, { emptyOnExit1: true });
        },
      );
    } else {
      resolve({ status: 'unavailable', text: '' });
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
      if (Buffer.isBuffer(text)) {
        proc.stdin.end(text);
      } else {
        proc.stdin.end(text, 'utf8');
      }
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
    lookPath = null,
    timeoutMs = 3000,
  } = {},
) {
  if (
    typeof text !== 'string' ||
    text.length === 0 ||
    Buffer.byteLength(text, 'utf8') > MAX_CLIPBOARD_TEXT_BYTES
  ) {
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
  if (platform === 'linux') {
    const tools = probeLinuxClipboardTools({ env, lookPath });
    let cmd = '';
    let args = [];
    if (tools.writeTool === 'wl-copy') {
      cmd = tools.writePath || 'wl-copy';
      args = [];
    } else if (tools.writeTool === 'xclip') {
      cmd = tools.writePath || 'xclip';
      args = ['-selection', 'clipboard', '-i'];
    } else if (tools.writeTool === 'xsel') {
      cmd = tools.writePath || 'xsel';
      args = ['--clipboard', '--input'];
    } else {
      return Promise.resolve(false);
    }
    return runClipboardCommand(
      spawn,
      cmd,
      args,
      text,
      { env, stdio: ['pipe', 'ignore', 'ignore'] },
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

async function listLinuxClipboardImageTarget({ tools, env, execFile }) {
  let cmd = '';
  let args = [];
  if (tools.readTool === 'wl-paste') {
    cmd = tools.readPath || 'wl-paste';
    args = ['--list-types'];
  } else if (tools.readTool === 'xclip') {
    cmd = tools.readPath || 'xclip';
    args = ['-selection', 'clipboard', '-o', '-t', 'TARGETS'];
  } else {
    return null;
  }
  const { stdout } = await execFileAsync(execFile, cmd, args, {
    timeout: 1500,
    maxBuffer: 64 * 1024,
    encoding: 'utf8',
    env,
  });
  return parseLinuxClipboardTargets(String(stdout || ''));
}

async function readLinuxClipboardImageBytes({
  tools,
  mimeType,
  env,
  spawn,
  maxBytes = MAX_CLIPBOARD_IMAGE_BYTES,
}) {
  let cmd = '';
  let args = [];
  if (tools.readTool === 'wl-paste') {
    cmd = tools.readPath || 'wl-paste';
    args = ['--type', mimeType];
  } else if (tools.readTool === 'xclip') {
    cmd = tools.readPath || 'xclip';
    args = ['-selection', 'clipboard', '-o', '-t', mimeType];
  } else {
    return null;
  }
  const buffer = await spawnBoundedBinaryCommand(
    spawn,
    cmd,
    args,
    { env },
    maxBytes,
    4000,
  );
  if (!buffer || buffer.length === 0 || buffer.length > maxBytes) return null;
  const format = detectImageFormat(buffer);
  if (!format) return null;
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  return {
    buffer,
    mimeType: format.mimeType,
    ext: format.ext,
    size: buffer.length,
    sha256,
    signature: `LINUX:${format.mimeType}:${sha256}`,
  };
}

async function getOsClipboardImageSignature({
  platform = process.platform,
  env = process.env,
  execFile = defaultExecFile,
  spawn = defaultSpawn,
  lookPath = null,
  maxBytes = MAX_CLIPBOARD_IMAGE_BYTES,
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
    if (platform === 'linux') {
      const tools = probeLinuxClipboardTools({ env, lookPath });
      if (!tools.canReadImage) return '';
      const target = await listLinuxClipboardImageTarget({
        tools,
        env,
        execFile,
      });
      if (!target) return '';
      const img = await readLinuxClipboardImageBytes({
        tools,
        mimeType: target.mimeType,
        env,
        spawn,
        maxBytes,
      });
      return img ? img.signature : '';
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
  spawn = defaultSpawn,
  lookPath = null,
  maxBytes = MAX_CLIPBOARD_IMAGE_BYTES,
  imageDescriptor = null,
  signature = '',
} = {}) {
  if (platform === 'linux') {
    try {
      const tools = probeLinuxClipboardTools({ env, lookPath });
      if (!tools.canReadImage) return null;
      const parsedSig = parseLinuxImageSignature(signature);
      let mimeType = parsedSig ? parsedSig.mimeType : '';
      if (!mimeType) {
        const target = await listLinuxClipboardImageTarget({
          tools,
          env,
          execFile,
        });
        if (!target) return null;
        mimeType = target.mimeType;
      }
      return await readLinuxClipboardImageBytes({
        tools,
        mimeType,
        env,
        spawn,
        maxBytes,
      });
    } catch {
      return null;
    }
  }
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
    spawn = defaultSpawn,
    lookPath = null,
    maxBytes = MAX_CLIPBOARD_IMAGE_BYTES,
    timeoutMs = 4000,
  } = {},
) {
  if (!filePath || typeof filePath !== 'string' || !path.isAbsolute(filePath))
    return false;
  if (platform === 'linux') {
    const tools = probeLinuxClipboardTools({ env, lookPath });
    if (!tools.canWriteImage) return false;
    const normalizedMime =
      typeof mimeType === 'string' && mimeType.trim()
        ? mimeType.trim().toLowerCase()
        : 'image/png';
    if (!LINUX_IMAGE_MIME_SET.has(normalizedMime)) return false;

    let buffer;
    try {
      buffer = await readBoundedTempFile(filePath, maxBytes);
    } catch {
      return false;
    }
    if (!buffer || buffer.length === 0) return false;

    const cmd =
      tools.writeTool === 'wl-copy'
        ? tools.writePath || 'wl-copy'
        : tools.writePath || 'xclip';
    const args =
      tools.writeTool === 'wl-copy'
        ? ['--type', normalizedMime]
        : ['-selection', 'clipboard', '-t', normalizedMime, '-i'];

    return runClipboardCommand(
      spawn,
      cmd,
      args,
      buffer,
      { env, stdio: ['pipe', 'ignore', 'ignore'] },
      timeoutMs,
      { unref: false },
    );
  }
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

function buildMacClipboardWatcherScript(
  intervalMs,
  { excludePasswords = true } = {},
) {
  const intervalSeconds = (
    Math.max(50, Math.round(Number(intervalMs) || 900)) / 1000
  ).toFixed(3);
  const excludedList = JSON.stringify(MAC_EXCLUDED_PASTEBOARD_TYPES);
  return [
    "ObjC.import('AppKit');",
    "ObjC.import('Foundation');",
    'const pb = $.NSPasteboard.generalPasteboard;',
    'const out = $.NSFileHandle.fileHandleWithStandardOutput;',
    `const excludePasswords = ${excludePasswords ? 'true' : 'false'};`,
    `const excludedTypes = new Set(${excludedList});`,
    'function hasExcludedType() {',
    '  if (!excludePasswords) return false;',
    '  const types = pb.types;',
    '  if (!types) return false;',
    '  const len = Number(types.count);',
    '  for (let i = 0; i < len; i++) {',
    '    const t = ObjC.unwrap(types.objectAtIndex(i));',
    '    if (excludedTypes.has(t)) return true;',
    '  }',
    '  return false;',
    '}',
    'let last = Number(pb.changeCount);',
    'while (true) {',
    `  $.NSThread.sleepForTimeInterval(${intervalSeconds});`,
    '  const count = Number(pb.changeCount);',
    '  if (count !== last) {',
    '    last = count;',
    '    if (hasExcludedType()) continue;',
    "    const data = $(String(count) + '\\n').dataUsingEncoding($.NSUTF8StringEncoding);",
    '    out.writeData(data);',
    '  }',
    '}',
  ].join('\n');
}

function buildWinClipboardWatcherScript(
  intervalMs,
  { excludePasswords = true } = {},
) {
  const safeIntervalMs = Math.max(50, Math.round(Number(intervalMs) || 900));
  return [
    'Add-Type -TypeDefinition \'using System; using System.Runtime.InteropServices; public static class AirBridgeClipSeq { [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber(); [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern uint RegisterClipboardFormat(string lpszFormat); [DllImport("user32.dll")] public static extern bool IsClipboardFormatAvailable(uint format); }\'',
    `$excludePasswords = ${excludePasswords ? '$true' : '$false'}`,
    '$fmtExclude = [AirBridgeClipSeq]::RegisterClipboardFormat("ExcludeClipboardContentFromMonitorProcessing")',
    '$fmtHistory = [AirBridgeClipSeq]::RegisterClipboardFormat("CanIncludeInClipboardHistory")',
    '$last = [AirBridgeClipSeq]::GetClipboardSequenceNumber()',
    'while ($true) {',
    `  Start-Sleep -Milliseconds ${safeIntervalMs}`,
    '  $seq = [AirBridgeClipSeq]::GetClipboardSequenceNumber()',
    '  if ($seq -ne $last) {',
    '    $last = $seq',
    '    if ($excludePasswords -and (($fmtExclude -ne 0 -and [AirBridgeClipSeq]::IsClipboardFormatAvailable($fmtExclude)) -or ($fmtHistory -ne 0 -and [AirBridgeClipSeq]::IsClipboardFormatAvailable($fmtHistory)))) {',
    '      continue',
    '    }',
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
  lookPath = null,
  pollIntervalMs = 900,
} = {}) {
  let linuxWatchPath = '';
  if (platform === 'linux') {
    const tools = probeLinuxClipboardTools({ env, lookPath });
    if (!tools.canWatch) {
      return null;
    }
    linuxWatchPath = tools.readPath || 'wl-paste';
  } else if (platform !== 'darwin' && platform !== 'win32') {
    return null;
  }

  let activeChild = null;
  let activeCleanup = null;
  let linuxSeq = 0;

  function stop() {
    if (activeCleanup) {
      const cleanup = activeCleanup;
      activeCleanup = null;
      cleanup();
    }
  }

  function start({ onChange, onExit, onError, excludePasswords = true } = {}) {
    if (activeChild) return true;

    let cmd;
    let args;
    let spawnEnv = env;
    if (platform === 'darwin') {
      cmd = 'osascript';
      args = [
        '-l',
        'JavaScript',
        '-e',
        buildMacClipboardWatcherScript(pollIntervalMs, {
          excludePasswords,
        }),
      ];
      spawnEnv = buildMacUtf8Env(env);
    } else if (platform === 'win32') {
      cmd = 'powershell';
      args = [
        '-STA',
        '-NoProfile',
        '-Command',
        buildWinClipboardWatcherScript(pollIntervalMs, {
          excludePasswords,
        }),
      ];
    } else {
      cmd = linuxWatchPath;
      args = ['--watch', 'echo', 'changed'];
    }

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
          if (platform === 'linux') {
            linuxSeq += 1;
            onChange?.(String(linuxSeq));
          } else {
            onChange?.(seq);
          }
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
  MAC_EXCLUDED_PASTEBOARD_TYPES,
  WIN_EXCLUDED_CLIPBOARD_FORMATS,
  MAX_CLIPBOARD_TEXT_BYTES,
  buildMacUtf8Env,
  buildMacConcealedCheckScript,
  buildWinReadClipboardCommand,
  buildMacClipboardWatcherScript,
  buildWinClipboardWatcherScript,
  findExecutableInPath,
  probeLinuxClipboardTools,
  probeOsClipboardCapabilities,
  formatHostClipboardStatus,
  parseLinuxClipboardTargets,
  parseLinuxImageSignature,
  parseMacClipboardImageClass,
  parseMacClipboardImageSignature,
  readOsClipboard,
  readOsClipboardWithStatus,
  runClipboardCommand,
  writeOsClipboard,
  getOsClipboardImageSignature,
  readOsClipboardImage,
  writeOsClipboardImage,
  createOsClipboardWatcher,
};
