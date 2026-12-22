#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const EXCLUDED_NAMES = new Set([
  'install-host-macos.command',
  '.DS_Store',
  '.AppleDouble',
  '.LSOverride',
]);

function parseArgs(argv) {
  const options = {
    root: DEFAULT_ROOT,
    outDir: null,
    version: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--version') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --version');
      }
      options.version = argv[++i];
    } else if (arg === '--out-dir') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --out-dir');
      }
      options.outDir = path.resolve(argv[++i]);
    } else if (arg === '--root') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --root');
      }
      options.root = path.resolve(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/package-extension.mjs [--version X.Y.Z] [--out-dir <dir>] [--root <dir>]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!options.outDir) {
    options.outDir = path.join(options.root, 'dist');
  }

  return options;
}

function resolveVersion(options) {
  if (options.version) {
    return options.version.replace(/^v/, '');
  }
  if (
    process.env.GITHUB_REF_NAME &&
    process.env.GITHUB_REF_NAME.startsWith('v')
  ) {
    return process.env.GITHUB_REF_NAME.slice(1);
  }
  const manifestPath = path.join(options.root, 'extension', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (typeof manifest.version !== 'string' || manifest.version.trim() === '') {
    throw new Error('Missing version in extension/manifest.json');
  }
  return manifest.version.trim();
}

function copyExtensionFiles(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs
    .readdirSync(srcDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (EXCLUDED_NAMES.has(entry.name) || entry.name.startsWith('._')) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyExtensionFiles(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const version = resolveVersion(options);

  const extensionDir = path.join(options.root, 'extension');
  const dashboardJs = path.join(extensionDir, 'assets', 'dashboard.js');
  const dashboardCss = path.join(extensionDir, 'assets', 'dashboard.css');
  const templatePath = path.join(
    options.root,
    'scripts',
    'INSTALL.txt.template',
  );

  for (const requiredFile of [dashboardJs, dashboardCss, templatePath]) {
    if (!fs.existsSync(requiredFile)) {
      throw new Error(
        `Required file not found: ${path.relative(options.root, requiredFile)}. Run "npm run build:extension" first.`,
      );
    }
  }

  const folderName = `AirBridge-Extension-v${version}`;
  const archiveName = `${folderName}.zip`;
  const zipPath = path.join(options.outDir, archiveName);
  const checksumsPath = path.join(options.outDir, 'SHA256SUMS.txt');

  fs.mkdirSync(options.outDir, { recursive: true });
  fs.rmSync(zipPath, { force: true });

  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-ext-'));
  try {
    const stagedFolder = path.join(stagingRoot, folderName);
    copyExtensionFiles(extensionDir, stagedFolder);

    const template = fs.readFileSync(templatePath, 'utf8');
    const installText = template.replaceAll('{{VERSION}}', version);
    fs.writeFileSync(
      path.join(stagedFolder, 'INSTALL.txt'),
      installText,
      'utf8',
    );

    execFileSync('zip', ['-r', '-q', zipPath, folderName], {
      cwd: stagingRoot,
      stdio: 'inherit',
    });
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }

  const zipBytes = fs.readFileSync(zipPath);
  const sha256 = crypto.createHash('sha256').update(zipBytes).digest('hex');
  fs.writeFileSync(checksumsPath, `${sha256}  ${archiveName}\n`, 'utf8');

  console.log(`Packaged ${archiveName} (${zipBytes.length} bytes)`);
  console.log(`  Archive:   ${zipPath}`);
  console.log(`  Checksums: ${checksumsPath}`);
  console.log(`  SHA-256:   ${sha256}`);
}

try {
  main();
} catch (error) {
  console.error(`Extension packaging failed: ${error.message}`);
  process.exit(1);
}
