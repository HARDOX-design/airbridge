#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function parseArgs(argv) {
  const options = {
    root: DEFAULT_ROOT,
    tag: null,
    version: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tag') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --tag');
      }
      options.tag = argv[++i];
    } else if (arg === '--version') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --version');
      }
      options.version = argv[++i];
    } else if (arg === '--root') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --root');
      }
      options.root = path.resolve(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/check-version-parity.mjs [--tag vX.Y.Z | --version X.Y.Z] [--root <dir>]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (options.tag && options.version) {
    throw new Error('Specify either --tag or --version, not both');
  }

  return options;
}

function resolveExpectedVersion(options) {
  const rawTag =
    options.tag ??
    (options.version ? null : process.env.GITHUB_REF_NAME || null);
  if (rawTag !== null) {
    if (!rawTag.startsWith('v')) {
      throw new Error(
        `Release tag "${rawTag}" must start with "v" (for example, v1.1.0)`,
      );
    }
    const stripped = rawTag.slice(1);
    if (!VERSION_PATTERN.test(stripped)) {
      throw new Error(
        `Release tag "${rawTag}" does not contain a valid version`,
      );
    }
    return { expected: stripped, source: `tag (${rawTag})` };
  }

  if (options.version !== null) {
    if (!VERSION_PATTERN.test(options.version)) {
      throw new Error(
        `Expected version "${options.version}" is not a valid version`,
      );
    }
    return { expected: options.version, source: '--version' };
  }

  return { expected: null, source: null };
}

function readJsonVersion(rootDir, relativePath) {
  const fullPath = path.join(rootDir, relativePath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Missing manifest: ${relativePath}`);
  }
  const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  if (typeof parsed.version !== 'string' || parsed.version.trim() === '') {
    throw new Error(`Missing or invalid "version" field in ${relativePath}`);
  }
  return parsed.version.trim();
}

function readPlistVersion(rootDir, relativePath) {
  const fullPath = path.join(rootDir, relativePath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Missing manifest: ${relativePath}`);
  }
  const content = fs.readFileSync(fullPath, 'utf8');
  const match = content.match(
    /<key>\s*CFBundleShortVersionString\s*<\/key>\s*<string>\s*([^<]+?)\s*<\/string>/,
  );
  if (!match || !match[1]) {
    throw new Error(`Missing CFBundleShortVersionString in ${relativePath}`);
  }
  return match[1].trim();
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const { expected, source } = resolveExpectedVersion(options);

  const manifests = [
    {
      path: 'package.json',
      read: () => readJsonVersion(options.root, 'package.json'),
    },
    {
      path: 'server/package.json',
      read: () => readJsonVersion(options.root, 'server/package.json'),
    },
    {
      path: 'frontend/package.json',
      read: () => readJsonVersion(options.root, 'frontend/package.json'),
    },
    {
      path: 'extension/manifest.json',
      read: () => readJsonVersion(options.root, 'extension/manifest.json'),
    },
    {
      path: 'AirBridge.app/Contents/Info.plist',
      read: () =>
        readPlistVersion(options.root, 'AirBridge.app/Contents/Info.plist'),
    },
  ];

  const results = manifests.map((manifest) => ({
    path: manifest.path,
    version: manifest.read(),
  }));

  const targetVersion = expected ?? results[0].version;
  const targetLabel = expected
    ? `${targetVersion} from ${source}`
    : `${targetVersion} (package.json)`;

  const mismatches = results.filter((entry) => entry.version !== targetVersion);

  console.log(`Checking manifest version parity against ${targetLabel}:`);
  for (const entry of results) {
    const status = entry.version === targetVersion ? 'OK' : 'MISMATCH';
    console.log(`  [${status}] ${entry.path}: ${entry.version}`);
  }

  if (mismatches.length > 0) {
    console.error('\nVersion parity check failed. Mismatched manifests:');
    for (const entry of mismatches) {
      console.error(
        `  - ${entry.path}: found "${entry.version}", expected "${targetVersion}"`,
      );
    }
    process.exit(1);
  }

  console.log(
    `\nAll ${results.length} manifests match version ${targetVersion}.`,
  );
}

try {
  main();
} catch (error) {
  console.error(`Version parity check error: ${error.message}`);
  process.exit(1);
}
