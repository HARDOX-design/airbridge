#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const DEFAULT_TARGETS = [
  'bin',
  'server',
  'extension',
  'native-host',
  'scripts',
];
const JS_EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);
const EXCLUDED_DIR_NAMES = new Set(['node_modules', '.git', 'dist']);
const EXCLUDED_RELATIVE_PREFIXES = [
  'extension/assets',
  'frontend/dist',
  'server/public',
];

function toPosix(filePath) {
  return filePath.split(path.sep).join('/');
}

function isExcluded(rootDir, fullPath) {
  const rel = toPosix(path.relative(rootDir, fullPath));
  if (!rel || rel.startsWith('..')) {
    return false;
  }
  const segments = rel.split('/');
  if (segments.some((segment) => EXCLUDED_DIR_NAMES.has(segment))) {
    return true;
  }
  return EXCLUDED_RELATIVE_PREFIXES.some(
    (prefix) => rel === prefix || rel.startsWith(`${prefix}/`),
  );
}

function parseArgs(argv) {
  const options = {
    root: DEFAULT_ROOT,
    targets: [],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --root');
      }
      options.root = path.resolve(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/check-syntax.mjs [--root <dir>] [paths...]',
      );
      process.exit(0);
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      options.targets.push(arg);
    }
  }

  return options;
}

function collectFiles(rootDir, targetPath, jsFiles, jsonFiles) {
  if (isExcluded(rootDir, targetPath)) {
    return;
  }
  if (!fs.existsSync(targetPath)) {
    throw new Error(`Target path does not exist: ${targetPath}`);
  }

  const stat = fs.statSync(targetPath);
  if (stat.isFile()) {
    const rel = toPosix(path.relative(rootDir, targetPath));
    const ext = path.extname(targetPath).toLowerCase();
    if (JS_EXTENSIONS.has(ext)) {
      jsFiles.add(targetPath);
    } else if (rel === 'extension/manifest.json' || ext === '.json') {
      jsonFiles.add(targetPath);
    }
    return;
  }

  if (!stat.isDirectory()) {
    return;
  }

  const entries = fs.readdirSync(targetPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const fullPath = path.join(targetPath, entry.name);
    if (isExcluded(rootDir, fullPath)) {
      continue;
    }
    if (entry.isDirectory()) {
      collectFiles(rootDir, fullPath, jsFiles, jsonFiles);
    } else if (entry.isFile()) {
      const rel = toPosix(path.relative(rootDir, fullPath));
      const ext = path.extname(entry.name).toLowerCase();
      if (JS_EXTENSIONS.has(ext)) {
        jsFiles.add(fullPath);
      } else if (rel === 'extension/manifest.json') {
        jsonFiles.add(fullPath);
      }
    }
  }
}

function checkJsSyntax(filePath) {
  execFileSync(process.execPath, ['--check', filePath], {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
}

function checkJsonSyntax(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  JSON.parse(raw);
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const useDefaults = options.targets.length === 0;
  const resolvedTargets = useDefaults
    ? DEFAULT_TARGETS.map((target) => path.join(options.root, target))
    : options.targets.map((target) =>
        path.isAbsolute(target)
          ? target
          : path.resolve(
              options.root === DEFAULT_ROOT ? process.cwd() : options.root,
              target,
            ),
      );

  const jsFiles = new Set();
  const jsonFiles = new Set();

  for (const targetPath of resolvedTargets) {
    collectFiles(options.root, targetPath, jsFiles, jsonFiles);
  }

  const sortedJs = [...jsFiles].sort();
  const sortedJson = [...jsonFiles].sort();
  const failures = [];

  for (const filePath of sortedJs) {
    try {
      checkJsSyntax(filePath);
    } catch (error) {
      const rel = toPosix(path.relative(options.root, filePath));
      const detail = (error.stderr || error.message || '').trim();
      failures.push({ file: rel, detail });
    }
  }

  for (const filePath of sortedJson) {
    try {
      checkJsonSyntax(filePath);
    } catch (error) {
      const rel = toPosix(path.relative(options.root, filePath));
      failures.push({ file: rel, detail: error.message });
    }
  }

  if (failures.length > 0) {
    console.error(`Syntax check failed (${failures.length} error(s)):`);
    for (const failure of failures) {
      console.error(`\n[FAIL] ${failure.file}\n${failure.detail}`);
    }
    process.exit(1);
  }

  console.log(
    `Syntax check passed: ${sortedJs.length} JS/CJS/MJS file(s) and ${sortedJson.length} JSON manifest(s).`,
  );
}

try {
  main();
} catch (error) {
  console.error(`Syntax check error: ${error.message}`);
  process.exit(1);
}
