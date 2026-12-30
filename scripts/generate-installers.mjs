#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');
const COMMON_LIB_RELPATH = 'scripts/lib/installer-common.sh';

const TARGETS = [
  {
    relPath: 'install.sh',
    config: [
      'INSTALLER_DEFAULT_CHANNEL="stable"',
      'INSTALLER_ALLOW_CHANNEL_FLAG=1',
      'INSTALLER_UNSUPPORTED_OS_HINT="on Windows, download the ZIP from GitHub Releases or run server-go/install.ps1 for Go beta"',
      'INSTALLER_MISSING_GO_RELEASE_LABEL="Go beta release"',
      'INSTALLER_MISSING_GO_RELEASE_HINT="pass --channel go-beta --tag <tag> to install a specific beta release"',
      'INSTALLER_FETCH_WITH_CHANNEL=1',
      'INSTALLER_LOCAL_ICON_RELPATH="AirBridge.app/Contents/Resources/AirBridge.icns"',
      'INSTALLER_UNINSTALL_SCRIPT_PATH="install.sh"',
    ],
  },
  {
    relPath: 'server-go/install.sh',
    config: [
      'INSTALLER_DEFAULT_CHANNEL="go-beta"',
      'INSTALLER_ALLOW_CHANNEL_FLAG=0',
      'INSTALLER_UNSUPPORTED_OS_HINT="on Windows, run install.ps1"',
      'INSTALLER_MISSING_GO_RELEASE_LABEL="Go release"',
      'INSTALLER_MISSING_GO_RELEASE_HINT="pass --tag <tag> to install a specific release"',
      'INSTALLER_FETCH_WITH_CHANNEL=0',
      'INSTALLER_LOCAL_ICON_RELPATH="../AirBridge.app/Contents/Resources/AirBridge.icns"',
      'INSTALLER_UNINSTALL_SCRIPT_PATH="server-go/install.sh"',
    ],
  },
];

function parseArgs(argv) {
  const options = {
    check: false,
    root: DEFAULT_ROOT,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') {
      options.check = true;
    } else if (arg === '--root') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --root');
      }
      options.root = path.resolve(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/generate-installers.mjs [--check] [--root <dir>]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return options;
}

function stripLeadingShebangAndHeader(source) {
  const normalized = source.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  let start = 0;

  if (lines[start]?.startsWith('#!')) {
    start += 1;
  }
  while (
    start < lines.length &&
    (lines[start].startsWith('#') || lines[start].trim() === '')
  ) {
    start += 1;
  }

  return `${lines.slice(start).join('\n').trimEnd()}\n`;
}

export function renderInstallerScript(target, commonBody) {
  const header = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '# GENERATED FILE - DO NOT EDIT DIRECTLY.',
    `# Edit ${COMMON_LIB_RELPATH} and regenerate with:`,
    '#   node scripts/generate-installers.mjs',
    '',
    ...target.config,
    '',
  ].join('\n');

  return `${header}${commonBody}\nrun_installer_main "$@"\n`;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const commonPath = path.join(options.root, COMMON_LIB_RELPATH);

  if (!fs.existsSync(commonPath)) {
    throw new Error(`Shared installer library not found: ${commonPath}`);
  }

  const commonBody = stripLeadingShebangAndHeader(
    fs.readFileSync(commonPath, 'utf8'),
  );

  const outOfDate = [];
  for (const target of TARGETS) {
    const targetPath = path.join(options.root, target.relPath);
    const expected = renderInstallerScript(target, commonBody);

    if (options.check) {
      if (!fs.existsSync(targetPath)) {
        outOfDate.push(`${target.relPath} (missing)`);
        continue;
      }
      const actual = fs.readFileSync(targetPath, 'utf8');
      if (actual !== expected) {
        outOfDate.push(target.relPath);
      }
    } else {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, expected, { encoding: 'utf8', mode: 0o755 });
      fs.chmodSync(targetPath, 0o755);
    }
  }

  if (options.check) {
    if (outOfDate.length > 0) {
      console.error(
        `Generated installer scripts are out of date: ${outOfDate.join(', ')}`,
      );
      console.error(
        'Run `node scripts/generate-installers.mjs` to regenerate them.',
      );
      process.exit(1);
    }
    console.log(
      `Installer check passed: ${TARGETS.map((t) => t.relPath).join(', ')} are up to date.`,
    );
  } else {
    console.log(
      `Generated installer scripts: ${TARGETS.map((t) => t.relPath).join(', ')}`,
    );
  }
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  try {
    main();
  } catch (error) {
    console.error(`Installer generator error: ${error.message}`);
    process.exit(1);
  }
}
