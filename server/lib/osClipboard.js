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

function writeOsClipboard(
  text,
  { platform = process.platform, env = process.env, spawn = defaultSpawn } = {},
) {
  if (!text) return;
  try {
    if (platform === 'darwin') {
      const p = spawn('pbcopy', [], { env: buildMacUtf8Env(env) });
      p.on?.('error', () => {});
      p.stdin?.on?.('error', () => {});
      p.stdin?.end(text, 'utf8');
    } else if (platform === 'win32') {
      const p = spawn(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          '[Console]::InputEncoding = [System.Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())',
        ],
        { env },
      );
      p.on?.('error', () => {});
      p.stdin?.on?.('error', () => {});
      p.stdin?.end(text, 'utf8');
    }
  } catch {}
}

function parseMacClipboardImageClass(infoOutput) {
  if (typeof infoOutput !== 'string' || !infoOutput) return null;
  const patterns = [
    {
      re: /«class PNGf»,\s*(\d+)/,
      appleClass: 'PNGf',
      ext: 'png',
      mimeType: 'image/png',
    },
    {
      re: /«class JPEG»,\s*(\d+)/,
      appleClass: 'JPEG',
      ext: 'jpg',
      mimeType: 'image/jpeg',
    },
    {
      re: /«class TIFF»,\s*(\d+)/,
      appleClass: 'TIFF',
      ext: 'tiff',
      mimeType: 'image/tiff',
    },
  ];
  for (const entry of patterns) {
    const match = entry.re.exec(infoOutput);
    if (match) {
      const size = Number(match[1]);
      if (Number.isFinite(size) && size > 0) {
        return {
          appleClass: entry.appleClass,
          ext: entry.ext,
          mimeType: entry.mimeType,
          size,
          signature: `${entry.appleClass}:${size}`,
        };
      }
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
} = {}) {
  if (platform !== 'darwin' && platform !== 'win32') return null;
  let tmpDir = null;

  try {
    tmpDir = await createPrivateTempDir();
    const tmpRaw = path.join(tmpDir, 'read.raw');
    const tmpPng = path.join(tmpDir, 'read.png');
    if (platform === 'darwin') {
      const macEnv = buildMacUtf8Env(env);
      const { stdout } = await execFileAsync(
        execFile,
        'osascript',
        ['-e', 'clipboard info'],
        { timeout: 1000, maxBuffer: 64 * 1024, encoding: 'utf8', env: macEnv },
      );
      const parsed = parseMacClipboardImageClass(String(stdout || ''));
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

module.exports = {
  buildMacUtf8Env,
  parseMacClipboardImageClass,
  readOsClipboard,
  writeOsClipboard,
  getOsClipboardImageSignature,
  readOsClipboardImage,
  writeOsClipboardImage,
};
