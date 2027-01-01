#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const TRAY_TARGETS = {
  'macos-arm64': {
    os: 'darwin',
    arch: 'arm64',
    binName: 'airbridge-tray',
    source: path.join(__dirname, 'macos', 'airbridge-tray.m'),
  },
  'macos-x64': {
    os: 'darwin',
    arch: 'x86_64',
    binName: 'airbridge-tray',
    source: path.join(__dirname, 'macos', 'airbridge-tray.m'),
  },
  'linux-arm64': {
    os: 'linux',
    arch: 'arm64',
    binName: 'airbridge-tray',
    source: path.join(__dirname, 'linux', 'airbridge-tray.c'),
  },
  'linux-x64': {
    os: 'linux',
    arch: 'x64',
    binName: 'airbridge-tray',
    source: path.join(__dirname, 'linux', 'airbridge-tray.c'),
  },
  'windows-x64': {
    os: 'win32',
    arch: 'x64',
    binName: 'airbridge-tray.exe',
    source: path.join(__dirname, 'windows', 'airbridge-tray.c'),
  },
};

function hasCommand(cmd, args = ['--version']) {
  try {
    execFileSync(cmd, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function resolveDefaultTarget(
  platform = process.platform,
  arch = process.arch,
) {
  if (platform === 'darwin') {
    return arch === 'arm64' ? 'macos-arm64' : 'macos-x64';
  }
  if (platform === 'win32') {
    return 'windows-x64';
  }
  if (platform === 'linux') {
    return arch === 'arm64' ? 'linux-arm64' : 'linux-x64';
  }
  return '';
}

export function buildTrayHelper({ target, outPath }) {
  const spec = TRAY_TARGETS[target];
  if (!spec) {
    throw new Error(
      `Unsupported tray helper target "${target}". Expected one of: ${Object.keys(TRAY_TARGETS).join(', ')}`,
    );
  }

  const finalOut = outPath || path.join(__dirname, 'bin', target, spec.binName);
  fs.mkdirSync(path.dirname(finalOut), { recursive: true });

  if (spec.os === 'darwin') {
    execFileSync(
      'clang',
      [
        '-fobjc-arc',
        '-O2',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-arch',
        spec.arch,
        '-framework',
        'Cocoa',
        '-framework',
        'Carbon',
        '-o',
        finalOut,
        spec.source,
      ],
      { stdio: 'inherit' },
    );
    fs.chmodSync(finalOut, 0o755);
    return finalOut;
  }

  if (spec.os === 'linux') {
    const compiler = hasCommand('gcc') ? 'gcc' : 'clang';
    execFileSync(
      compiler,
      [
        '-O2',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-o',
        finalOut,
        spec.source,
        '-ldl',
        '-lpthread',
      ],
      { stdio: 'inherit' },
    );
    fs.chmodSync(finalOut, 0o755);
    return finalOut;
  }

  // Windows: prefer MinGW gcc (available on GitHub windows-latest), fall back to MSVC cl
  if (hasCommand('gcc')) {
    execFileSync(
      'gcc',
      [
        '-O2',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-mwindows',
        '-o',
        finalOut,
        spec.source,
        '-lshell32',
        '-luser32',
        '-lgdi32',
      ],
      { stdio: 'inherit' },
    );
    return finalOut;
  }

  execFileSync(
    'cl',
    [
      '/nologo',
      '/O2',
      '/W4',
      '/WX',
      `/Fe:${finalOut}`,
      spec.source,
      'shell32.lib',
      'user32.lib',
      'gdi32.lib',
      '/link',
      '/SUBSYSTEM:WINDOWS',
      '/ENTRY:mainCRTStartup',
    ],
    { stdio: 'inherit', cwd: path.dirname(finalOut) },
  );
  return finalOut;
}

function parseCliArgs(argv) {
  const options = {
    target: resolveDefaultTarget(),
    out: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target' && i + 1 < argv.length) {
      options.target = argv[++i];
    } else if (arg === '--out' && i + 1 < argv.length) {
      options.out = path.resolve(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node tools/tray-helper/build.mjs [--target <macos-arm64|macos-x64|linux-arm64|linux-x64|windows-x64>] [--out <path>]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const options = parseCliArgs(process.argv.slice(2));
  const builtPath = buildTrayHelper({
    target: options.target,
    outPath: options.out || undefined,
  });
  const sizeKb = (fs.statSync(builtPath).size / 1024).toFixed(1);
  console.log(
    `Built tray helper (${options.target}): ${builtPath} (${sizeKb} KB)`,
  );
}
