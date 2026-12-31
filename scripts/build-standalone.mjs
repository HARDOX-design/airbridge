#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTrayHelper } from '../tools/tray-helper/build.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const TARGETS = {
  'macos-arm64': {
    os: 'darwin',
    binName: 'AirBridge-macos-arm64',
    trayBinName: 'airbridge-tray',
    ext: '.tar.xz',
  },
  'macos-x64': {
    os: 'darwin',
    binName: 'AirBridge-macos-x64',
    trayBinName: 'airbridge-tray',
    ext: '.tar.xz',
  },
  'linux-arm64': {
    os: 'linux',
    binName: 'AirBridge-linux-arm64',
    trayBinName: 'airbridge-tray',
    ext: '.tar.xz',
  },
  'linux-x64': {
    os: 'linux',
    binName: 'AirBridge-linux-x64',
    trayBinName: 'airbridge-tray',
    ext: '.tar.xz',
  },
  'windows-x64': {
    os: 'win32',
    binName: 'AirBridge-windows-x64.exe',
    trayBinName: 'airbridge-tray.exe',
    ext: '.zip',
  },
};

function parseArgs(argv) {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'),
  );
  const options = {
    target: '',
    nodeBin: process.execPath,
    outDir: path.join(ROOT_DIR, 'dist', 'standalone'),
    version: pkg.version,
    esbuildBin: '',
    postjectBin: '',
    trayBin: '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target' && i + 1 < argv.length) {
      options.target = argv[++i];
    } else if (arg === '--node-bin' && i + 1 < argv.length) {
      options.nodeBin = path.resolve(argv[++i]);
    } else if (arg === '--out-dir' && i + 1 < argv.length) {
      options.outDir = path.resolve(argv[++i]);
    } else if (arg === '--version' && i + 1 < argv.length) {
      options.version = argv[++i].trim().replace(/^v/, '');
    } else if (arg === '--esbuild' && i + 1 < argv.length) {
      options.esbuildBin = path.resolve(argv[++i]);
    } else if (arg === '--postject' && i + 1 < argv.length) {
      options.postjectBin = path.resolve(argv[++i]);
    } else if (arg === '--tray-bin' && i + 1 < argv.length) {
      options.trayBin = path.resolve(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/build-standalone.mjs --target <macos-arm64|macos-x64|linux-arm64|linux-x64|windows-x64> [--node-bin <path>] [--out-dir <dir>] [--version <X.Y.Z>] [--esbuild <path>] [--postject <path>] [--tray-bin <path>]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!TARGETS[options.target]) {
    throw new Error(
      `Invalid --target "${options.target}". Expected one of: ${Object.keys(TARGETS).join(', ')}`,
    );
  }
  return options;
}

function resolveTool(explicitPath, name) {
  if (explicitPath) return explicitPath;
  const binSuffix = process.platform === 'win32' ? '.cmd' : '';
  const localBin = path.join(
    ROOT_DIR,
    'node_modules',
    '.bin',
    `${name}${binSuffix}`,
  );
  if (fs.existsSync(localBin)) return localBin;
  return `${name}${binSuffix}`;
}

function collectPublicAssets(publicDir) {
  const assets = {};
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(publicDir, full).split(path.sep).join('/');
        assets[`public/${rel}`] = full;
      }
    }
  }
  walk(publicDir);
  return assets;
}

function runTool(cmd, args, options = {}) {
  const isWinEsbuild =
    process.platform === 'win32' && /[\\/]bin[\\/]esbuild$/i.test(cmd);
  if (/\.m?js$/i.test(cmd) || isWinEsbuild) {
    execFileSync(process.execPath, [cmd, ...args], {
      stdio: 'inherit',
      ...options,
    });
    return;
  }
  execFileSync(cmd, args, {
    stdio: 'inherit',
    ...options,
  });
}

function hasCommand(cmd) {
  try {
    execFileSync(cmd, ['--help'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const spec = TARGETS[options.target];
  const publicDir = path.join(ROOT_DIR, 'server', 'public');
  if (!fs.existsSync(path.join(publicDir, 'index.html'))) {
    throw new Error(
      'Missing server/public/index.html. Run "npm run build" first.',
    );
  }

  const workDir = path.join(options.outDir, `work-${options.target}`);
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(options.outDir, { recursive: true });

  const bundlePath = path.join(workDir, 'bundle.cjs');
  const blobPath = path.join(workDir, 'sea-prep.blob');
  const seaConfigPath = path.join(workDir, 'sea-config.json');
  const binPath = path.join(workDir, spec.binName);
  const { version, target } = options;
  const archiveName = `AirBridge-v${version}-${target}${spec.ext}`;
  const archivePath = path.join(options.outDir, archiveName);

  const esbuildBin = resolveTool(options.esbuildBin, 'esbuild');
  const postjectBin = resolveTool(options.postjectBin, 'postject');

  console.log(
    `[1/5] Bundling server and CLI with esbuild (version ${options.version})`,
  );
  runTool(esbuildBin, [
    path.join(ROOT_DIR, 'scripts', 'standalone-entry.cjs'),
    '--bundle',
    '--platform=node',
    '--format=cjs',
    '--target=node20',
    '--minify',
    '--external:node:sea',
    `--define:process.env.AIRBRIDGE_BUILD_VERSION=${JSON.stringify(options.version)}`,
    `--outfile=${bundlePath}`,
  ]);

  console.log('[2/5] Building tray helper and generating Node SEA blob');
  const trayHelperPath =
    options.trayBin ||
    buildTrayHelper({
      target: options.target,
      outPath: path.join(workDir, spec.trayBinName),
    });
  const assets = collectPublicAssets(publicDir);
  assets[`tray/${spec.trayBinName}`] = trayHelperPath;
  const assetKeys = Object.keys(assets).sort();
  const manifestPath = path.join(workDir, 'asset-manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(assetKeys));
  assets['asset-manifest.json'] = manifestPath;
  console.log(
    `Embedding ${assetKeys.length - 1} frontend assets + native tray helper (${spec.trayBinName})`,
  );
  fs.writeFileSync(
    seaConfigPath,
    JSON.stringify(
      {
        main: bundlePath,
        output: blobPath,
        disableExperimentalSEAWarning: true,
        useSnapshot: false,
        useCodeCache: false,
        assets,
      },
      null,
      2,
    ),
  );
  execFileSync(options.nodeBin, ['--experimental-sea-config', seaConfigPath], {
    stdio: 'inherit',
  });

  console.log(`[3/5] Injecting SEA blob into ${spec.binName}`);
  fs.copyFileSync(options.nodeBin, binPath);
  if (spec.os !== 'win32') {
    fs.chmodSync(binPath, 0o755);
  }
  if (spec.os === 'darwin') {
    execFileSync('codesign', ['--remove-signature', binPath], {
      stdio: 'inherit',
    });
  }

  const postjectArgs = [
    binPath,
    'NODE_SEA_BLOB',
    blobPath,
    '--sentinel-fuse',
    'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
  ];
  if (spec.os === 'darwin') {
    postjectArgs.push('--macho-segment-name', 'NODE_SEA');
  }
  runTool(postjectBin, postjectArgs);

  if (spec.os === 'darwin') {
    execFileSync('codesign', ['--sign', '-', '--force', binPath], {
      stdio: 'inherit',
    });
  }

  console.log(`[4/5] Compressing archive ${archiveName}`);
  if (fs.existsSync(archivePath)) {
    fs.unlinkSync(archivePath);
  }
  if (spec.ext === '.tar.xz') {
    execFileSync('tar', ['-cJf', archivePath, '-C', workDir, spec.binName], {
      stdio: 'inherit',
      env: { ...process.env, XZ_OPT: '-9' },
    });
  } else if (hasCommand('7z')) {
    execFileSync('7z', ['a', '-tzip', '-mx=9', archivePath, binPath], {
      stdio: 'inherit',
    });
  } else {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Compress-Archive -LiteralPath $env:AB_BIN -DestinationPath $env:AB_OUT -CompressionLevel Optimal -Force',
      ],
      {
        stdio: 'inherit',
        env: { ...process.env, AB_BIN: binPath, AB_OUT: archivePath },
      },
    );
  }

  const archiveBytes = fs.readFileSync(archivePath);
  const archiveSize = archiveBytes.length;
  const binSize = fs.statSync(binPath).size;
  const digest = crypto.createHash('sha256').update(archiveBytes).digest('hex');

  const sumsPath = path.join(
    options.outDir,
    `SHA256SUMS-${options.target}.txt`,
  );
  fs.writeFileSync(sumsPath, `${digest}  ${archiveName}\n`);

  console.log(
    `[5/5] Done: ${archiveName} (${(archiveSize / 1048576).toFixed(1)} MB compressed, ${(binSize / 1048576).toFixed(1)} MB binary)`,
  );
  console.log(`SHA-256: ${digest}`);
}

main();
