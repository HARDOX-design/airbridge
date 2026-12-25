'use strict';

const { parseBandwidthRate } = require('../../server/lib/bandwidthLimiter');
const { ALIAS_REGEX, normalizeHostAlias } = require('./hostProfiles');
const { normalizeSha256Fingerprint } = require('./tlsClient');

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 5050;
const DEFAULT_CONCURRENCY = 6;
const MAX_CONCURRENCY = 64;
const DEFAULT_DISCOVER_TIMEOUT_MS = 2000;
const MIN_DISCOVER_TIMEOUT_MS = 50;
const MAX_DISCOVER_TIMEOUT_MS = 60000;
const QR_EXPIRE_PRESETS = Object.freeze(['15m', '1h', '24h', '3d', '7d']);
const VALID_QR_EXPIRE_PRESETS = new Set(QR_EXPIRE_PRESETS);
const MAX_QR_DOWNLOADS = 1000;
const SUPPORTED_COMPLETION_SHELLS = Object.freeze(['bash', 'zsh', 'fish']);
const VALID_COMPLETION_SHELLS = new Set(SUPPORTED_COMPLETION_SHELLS);

const CLI_SPEC = Object.freeze({
  program: 'airbridge',
  shells: SUPPORTED_COMPLETION_SHELLS,
  commands: Object.freeze([
    Object.freeze({
      name: 'send',
      aliases: Object.freeze([]),
      description: 'Send files, folders, or stdin to AirBridge',
      positionalType: 'files',
    }),
    Object.freeze({
      name: 'ls',
      aliases: Object.freeze([]),
      description: 'List shared files and folders',
      positionalType: 'none',
    }),
    Object.freeze({
      name: 'get',
      aliases: Object.freeze(['pull']),
      description: 'Download shared files or folders',
      positionalType: 'remote',
    }),
    Object.freeze({
      name: 'watch',
      aliases: Object.freeze(['receive']),
      description: 'Watch for incoming shared files and download them',
      positionalType: 'none',
    }),
    Object.freeze({
      name: 'peers',
      aliases: Object.freeze(['devices']),
      description: 'List connected peer devices',
      positionalType: 'none',
    }),
    Object.freeze({
      name: 'discover',
      aliases: Object.freeze(['scan']),
      description: 'Discover AirBridge servers on the local network',
      positionalType: 'none',
    }),
    Object.freeze({
      name: 'hosts',
      aliases: Object.freeze([]),
      description: 'Manage saved AirBridge host profiles',
      positionalType: 'enum',
      values: Object.freeze(['list', 'add', 'remove', 'default']),
    }),
    Object.freeze({
      name: 'clipboard',
      aliases: Object.freeze([]),
      description: 'Push or read synced clipboard text',
      positionalType: 'string',
    }),
    Object.freeze({
      name: 'paste',
      aliases: Object.freeze([]),
      description: 'Read latest synced clipboard text',
      positionalType: 'none',
    }),
    Object.freeze({
      name: 'start',
      aliases: Object.freeze([]),
      description: 'Start the local AirBridge server',
      positionalType: 'none',
    }),
    Object.freeze({
      name: 'stop',
      aliases: Object.freeze([]),
      description: 'Stop the local AirBridge server',
      positionalType: 'none',
    }),
    Object.freeze({
      name: 'restart',
      aliases: Object.freeze([]),
      description: 'Restart the local AirBridge server',
      positionalType: 'none',
    }),
    Object.freeze({
      name: 'status',
      aliases: Object.freeze([]),
      description: 'Show local AirBridge server status',
      positionalType: 'none',
    }),
    Object.freeze({
      name: 'service',
      aliases: Object.freeze([]),
      description: 'Install, uninstall, or inspect the background service',
      positionalType: 'enum',
      values: Object.freeze(['install', 'uninstall', 'port']),
    }),
    Object.freeze({
      name: 'autostart',
      aliases: Object.freeze([]),
      description: 'Manage launch at startup',
      positionalType: 'enum',
      values: Object.freeze(['on', 'off', 'status']),
    }),
    Object.freeze({
      name: 'context-menu',
      aliases: Object.freeze([]),
      description: 'Manage OS file manager context menu integration',
      positionalType: 'enum',
      values: Object.freeze(['on', 'off', 'status']),
    }),
    Object.freeze({
      name: 'install-context-menu',
      aliases: Object.freeze([]),
      description: 'Install OS file manager context menu integration',
      positionalType: 'none',
    }),
    Object.freeze({
      name: 'uninstall-context-menu',
      aliases: Object.freeze([]),
      description: 'Remove OS file manager context menu integration',
      positionalType: 'none',
    }),
    Object.freeze({
      name: 'completions',
      aliases: Object.freeze([]),
      description: 'Generate shell completion script (bash, zsh, fish)',
      positionalType: 'enum',
      values: SUPPORTED_COMPLETION_SHELLS,
    }),
  ]),
  options: Object.freeze([
    Object.freeze({
      flags: Object.freeze(['-t', '--text']),
      valueType: 'string',
      valueHint: '<text|->',
      repeatable: false,
      description: 'Push text (or "-" for stdin) to the live clipboard',
    }),
    Object.freeze({
      flags: Object.freeze(['--get']),
      valueType: 'boolean',
      repeatable: false,
      description: 'Read latest synced clipboard text (with "clipboard")',
    }),
    Object.freeze({
      flags: Object.freeze(['-o', '--out']),
      valueType: 'dir',
      valueHint: '<dir|->',
      repeatable: false,
      description:
        'Output directory for "get"/"watch" (use "-" with "get" for stdout)',
    }),
    Object.freeze({
      flags: Object.freeze(['--stdout']),
      valueType: 'boolean',
      repeatable: false,
      description: 'Write downloaded bytes directly to stdout (same as -o -)',
    }),
    Object.freeze({
      flags: Object.freeze(['--zip']),
      valueType: 'boolean',
      repeatable: false,
      description: 'Download folder or --all as a ZIP archive',
    }),
    Object.freeze({
      flags: Object.freeze(['--all']),
      valueType: 'boolean',
      repeatable: false,
      description: 'Download all shared files/folders (with "get")',
    }),
    Object.freeze({
      flags: Object.freeze(['--overwrite']),
      valueType: 'boolean',
      repeatable: false,
      description: 'Overwrite existing local files when downloading',
    }),
    Object.freeze({
      flags: Object.freeze(['--rename']),
      valueType: 'boolean',
      repeatable: false,
      description:
        'Save colliding downloads as "name (1).ext" instead of failing',
    }),
    Object.freeze({
      flags: Object.freeze(['--resume']),
      valueType: 'boolean',
      repeatable: false,
      description: 'Resume partially downloaded files when possible',
    }),
    Object.freeze({
      flags: Object.freeze(['--concurrency']),
      valueType: 'number',
      valueHint: '<n>',
      repeatable: false,
      description: `Max parallel downloads for multi-file pulls (default: ${DEFAULT_CONCURRENCY})`,
    }),
    Object.freeze({
      flags: Object.freeze(['--throttle']),
      valueType: 'string',
      valueHint: '<rate>',
      repeatable: false,
      description: 'Cap transfer speed (e.g. 500k, 2m, 1g; 0 = unlimited)',
    }),
    Object.freeze({
      flags: Object.freeze(['--no-archive-stream']),
      valueType: 'boolean',
      repeatable: false,
      description: 'Disable streaming ZIP extraction for folder/--all pulls',
    }),
    Object.freeze({
      flags: Object.freeze(['--decrypt']),
      valueType: 'boolean',
      repeatable: false,
      description:
        'Decrypt downloaded ABENC1 payloads (auto-enabled for .abenc files)',
    }),
    Object.freeze({
      flags: Object.freeze(['--keep-encrypted']),
      valueType: 'boolean',
      repeatable: false,
      description:
        'Keep downloaded .abenc files encrypted without decrypting them',
    }),
    Object.freeze({
      flags: Object.freeze(['--passphrase']),
      valueType: 'string',
      valueHint: '<passphrase>',
      repeatable: false,
      description:
        'Passphrase for decrypting .abenc files (prefer --passphrase-env or --passphrase-file)',
    }),
    Object.freeze({
      flags: Object.freeze(['--passphrase-env']),
      valueType: 'string',
      valueHint: '<var>',
      repeatable: false,
      description:
        'Environment variable name containing the .abenc decryption passphrase',
    }),
    Object.freeze({
      flags: Object.freeze(['--passphrase-file']),
      valueType: 'file',
      valueHint: '<path>',
      repeatable: false,
      description: 'Read .abenc decryption passphrase from a file',
    }),
    Object.freeze({
      flags: Object.freeze(['--to', '--target', '--device']),
      valueType: 'string',
      valueHint: '<ids>',
      repeatable: true,
      description:
        'Restrict upload to comma-separated device ID(s) (repeatable)',
    }),
    Object.freeze({
      flags: Object.freeze(['--name']),
      valueType: 'string',
      valueHint: '<filename>',
      repeatable: false,
      description: 'Filename for piped stdin uploads (use "-" or pipe stdin)',
    }),
    Object.freeze({
      flags: Object.freeze(['--exclude']),
      valueType: 'string',
      valueHint: '<pattern>',
      repeatable: true,
      description: 'Exclude files/folders matching glob pattern (repeatable)',
    }),
    Object.freeze({
      flags: Object.freeze(['--exclude-file']),
      valueType: 'file',
      valueHint: '<path>',
      repeatable: true,
      description: 'Read exclude glob patterns from file (repeatable)',
    }),
    Object.freeze({
      flags: Object.freeze(['--qr']),
      valueType: 'boolean',
      repeatable: false,
      description: 'Create a share link and print a LAN QR code after sending',
    }),
    Object.freeze({
      flags: Object.freeze(['--qr-pin']),
      valueType: 'string',
      valueHint: '<4-digit-pin>',
      repeatable: false,
      description: 'Protect the --qr share link with a 4-digit PIN',
    }),
    Object.freeze({
      flags: Object.freeze(['--qr-expire']),
      valueType: 'enum',
      valueHint: `<${QR_EXPIRE_PRESETS.join('|')}>`,
      values: QR_EXPIRE_PRESETS,
      repeatable: false,
      description: 'Expiry preset for --qr share link (default: 1h)',
    }),
    Object.freeze({
      flags: Object.freeze(['--qr-max-downloads']),
      valueType: 'number',
      valueHint: `<1-${MAX_QR_DOWNLOADS}>`,
      repeatable: false,
      description: `Cap total downloads for the --qr share link (1-${MAX_QR_DOWNLOADS})`,
    }),
    Object.freeze({
      flags: Object.freeze(['--qr-single-use']),
      valueType: 'boolean',
      repeatable: false,
      description: 'Limit the --qr share link to a single download',
    }),
    Object.freeze({
      flags: Object.freeze(['--no-progress']),
      valueType: 'boolean',
      repeatable: false,
      description: 'Disable live progress bars on stderr',
    }),
    Object.freeze({
      flags: Object.freeze(['--timeout']),
      valueType: 'number',
      valueHint: '<ms>',
      repeatable: false,
      description: `Discovery window in milliseconds for "discover" (default: ${DEFAULT_DISCOVER_TIMEOUT_MS})`,
    }),
    Object.freeze({
      flags: Object.freeze(['--host-alias']),
      valueType: 'string',
      valueHint: '<name>',
      repeatable: false,
      description: 'Target a saved host profile from hosts.json',
    }),
    Object.freeze({
      flags: Object.freeze(['--remember']),
      valueType: 'boolean',
      repeatable: false,
      description:
        'Save the remote host profile after a successful command (or --remember=<alias>)',
    }),
    Object.freeze({
      flags: Object.freeze(['--remember-as']),
      valueType: 'string',
      valueHint: '<alias>',
      repeatable: false,
      description:
        'Save the remote host profile under an explicit alias after a successful command',
    }),
    Object.freeze({
      flags: Object.freeze(['--hostname']),
      valueType: 'string',
      valueHint: '<name>',
      repeatable: false,
      description: 'Optional mDNS/LAN hostname when saving a host profile',
    }),
    Object.freeze({
      flags: Object.freeze(['--default']),
      valueType: 'boolean',
      repeatable: false,
      description: 'Mark a saved host as the default target (with "hosts add")',
    }),
    Object.freeze({
      flags: Object.freeze(['--clear']),
      valueType: 'boolean',
      repeatable: false,
      description: 'Clear the default saved host (with "hosts default")',
    }),
    Object.freeze({
      flags: Object.freeze(['--host']),
      valueType: 'string',
      valueHint: '<host>',
      repeatable: false,
      description: 'AirBridge server host (default: 127.0.0.1)',
    }),
    Object.freeze({
      flags: Object.freeze(['-p', '--port']),
      valueType: 'number',
      valueHint: '<port>',
      repeatable: false,
      description: 'AirBridge server port (default: PORT env or 5050)',
    }),
    Object.freeze({
      flags: Object.freeze(['--url']),
      valueType: 'string',
      valueHint: '<url>',
      repeatable: false,
      description: 'Full AirBridge server base URL (overrides --host/--port)',
    }),
    Object.freeze({
      flags: Object.freeze(['--pin']),
      valueType: 'string',
      valueHint: '<pin>',
      repeatable: false,
      description: 'Office Security Room PIN for remote hosts',
    }),
    Object.freeze({
      flags: Object.freeze(['--ca-cert']),
      valueType: 'file',
      valueHint: '<path>',
      repeatable: false,
      description: 'Custom CA or server PEM certificate file for HTTPS hosts',
    }),
    Object.freeze({
      flags: Object.freeze(['--fingerprint']),
      valueType: 'string',
      valueHint: '<sha256>',
      repeatable: false,
      description:
        'Expected SHA-256 TLS certificate fingerprint for HTTPS hosts',
    }),
    Object.freeze({
      flags: Object.freeze(['--insecure']),
      valueType: 'boolean',
      repeatable: false,
      description: 'Skip TLS certificate verification for HTTPS hosts (unsafe)',
    }),
    Object.freeze({
      flags: Object.freeze(['--sender']),
      valueType: 'string',
      valueHint: '<name>',
      repeatable: false,
      description: 'Sender display name (default: machine hostname)',
    }),
    Object.freeze({
      flags: Object.freeze(['--notify']),
      valueType: 'boolean',
      repeatable: false,
      description: 'Show a native desktop notification when done',
    }),
    Object.freeze({
      flags: Object.freeze(['--no-autostart']),
      valueType: 'boolean',
      repeatable: false,
      description: 'Do not auto-start the local AirBridge server',
    }),
    Object.freeze({
      flags: Object.freeze(['--no-context-menu']),
      valueType: 'boolean',
      repeatable: false,
      description:
        'Skip installing or removing OS context menu integration (with "service")',
    }),
    Object.freeze({
      flags: Object.freeze(['--json']),
      valueType: 'boolean',
      repeatable: false,
      description: 'Print JSON output',
    }),
    Object.freeze({
      flags: Object.freeze(['--platform']),
      valueType: 'enum',
      valueHint: '<os>',
      values: Object.freeze(['darwin', 'win32', 'linux']),
      repeatable: false,
      description:
        'Override platform for context-menu commands (darwin|win32|linux)',
    }),
    Object.freeze({
      flags: Object.freeze(['-h', '--help']),
      valueType: 'boolean',
      repeatable: false,
      description: 'Show this help message',
    }),
    Object.freeze({
      flags: Object.freeze(['-v', '--version']),
      valueType: 'boolean',
      repeatable: false,
      description: 'Show CLI version',
    }),
  ]),
});

const COMMAND_ALIASES = new Map();
for (const cmd of CLI_SPEC.commands) {
  COMMAND_ALIASES.set(cmd.name, cmd.name);
  for (const alias of cmd.aliases) {
    COMMAND_ALIASES.set(alias, cmd.name);
  }
}

const COMMANDS = new Set(COMMAND_ALIASES.keys());
const NO_POSITIONAL_REMEMBER_COMMANDS = new Set(
  CLI_SPEC.commands
    .filter((cmd) => cmd.positionalType === 'none')
    .map((cmd) => cmd.name),
);
NO_POSITIONAL_REMEMBER_COMMANDS.add('discover');

function parsePort(value, flagName) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error(`Invalid port for ${flagName}: ${value}`);
  }
  return num;
}

function parseConcurrency(value, flagName) {
  const trimmed = String(value).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid concurrency for ${flagName}: ${value} (expected integer 1-${MAX_CONCURRENCY})`,
    );
  }
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 1 || num > MAX_CONCURRENCY) {
    throw new Error(
      `Invalid concurrency for ${flagName}: ${value} (expected integer 1-${MAX_CONCURRENCY})`,
    );
  }
  return num;
}

function appendRecipients(targetList, rawValue) {
  const parts = String(rawValue)
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  for (const part of parts) {
    if (!targetList.includes(part)) {
      targetList.push(part);
    }
  }
}

function parseQrPin(value, flagName) {
  const trimmed = String(value).trim();
  if (!/^\d{4}$/.test(trimmed)) {
    throw new Error(
      `Invalid PIN for ${flagName}: expected exactly 4 digits (e.g. 1234)`,
    );
  }
  return trimmed;
}

function parseQrExpire(value, flagName) {
  const trimmed = String(value).trim().toLowerCase();
  if (!VALID_QR_EXPIRE_PRESETS.has(trimmed)) {
    throw new Error(
      `Invalid expiry for ${flagName}: ${value} (expected one of: ${QR_EXPIRE_PRESETS.join(', ')})`,
    );
  }
  return trimmed;
}

function parseQrMaxDownloads(value, flagName) {
  const trimmed = String(value).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid download limit for ${flagName}: ${value} (expected integer 1-${MAX_QR_DOWNLOADS})`,
    );
  }
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 1 || num > MAX_QR_DOWNLOADS) {
    throw new Error(
      `Invalid download limit for ${flagName}: ${value} (expected integer 1-${MAX_QR_DOWNLOADS})`,
    );
  }
  return num;
}

function parseTimeoutMs(value, flagName) {
  const trimmed = String(value).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid timeout for ${flagName}: ${value} (expected integer ${MIN_DISCOVER_TIMEOUT_MS}-${MAX_DISCOVER_TIMEOUT_MS} ms)`,
    );
  }
  const num = Number(trimmed);
  if (
    !Number.isInteger(num) ||
    num < MIN_DISCOVER_TIMEOUT_MS ||
    num > MAX_DISCOVER_TIMEOUT_MS
  ) {
    throw new Error(
      `Invalid timeout for ${flagName}: ${value} (expected integer ${MIN_DISCOVER_TIMEOUT_MS}-${MAX_DISCOVER_TIMEOUT_MS} ms)`,
    );
  }
  return num;
}

function readEnvString(env, key) {
  if (!env || env[key] === undefined || env[key] === null) return null;
  const trimmed = String(env[key]).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function getHelpText() {
  return [
    'Usage:',
    '  airbridge [send] [options] <file-or-folder...>',
    '  airbridge send [options] -',
    '  airbridge ls [options]',
    '  airbridge get|pull [options] <remote-path|share-url...>',
    '  airbridge get|pull --all [--zip] [--out <dir>] [options]',
    '  airbridge watch|receive [--out <dir>] [options]',
    '  airbridge peers|devices [options]',
    '  airbridge discover|scan [--timeout <ms>] [--remember] [--remember-as <alias>] [--json]',
    '  airbridge hosts <list|add|remove|default> [options]',
    '  airbridge -t <text|-> [options]',
    '  airbridge clipboard <text|-> [options]',
    '  airbridge clipboard [--get] [options]',
    '  airbridge paste [options]',
    '  airbridge start [options]',
    '  airbridge stop [options]',
    '  airbridge restart [options]',
    '  airbridge status [options]',
    '  airbridge service <install|uninstall|port> [--no-context-menu] [--platform <darwin|win32|linux>] [--json]',
    '  airbridge autostart <on|off|status> [--platform <darwin|win32|linux>]',
    '  airbridge context-menu <on|off|status> [--platform <darwin|win32|linux>]',
    '  airbridge install-context-menu [--platform <darwin|win32|linux>]',
    '  airbridge uninstall-context-menu [--platform <darwin|win32|linux>]',
    '  airbridge completions <bash|zsh|fish>',
    '',
    'Options:',
    '  -t, --text <text|->         Push text (or "-" for stdin) to the live clipboard',
    '  --get                       Read latest synced clipboard text (with "clipboard")',
    '  -o, --out <dir|->           Output directory for "get"/"watch" (use "-" with "get" for stdout)',
    '  --stdout                    Write downloaded bytes directly to stdout (same as -o -)',
    '  --zip                       Download folder or --all as a ZIP archive',
    '  --all                       Download all shared files/folders (with "get")',
    '  --overwrite                 Overwrite existing local files when downloading',
    '  --rename                    Save colliding downloads as "name (1).ext" instead of failing',
    '  --resume                    Resume partially downloaded files when possible',
    `  --concurrency <n>           Max parallel downloads for multi-file pulls (default: ${DEFAULT_CONCURRENCY})`,
    '  --throttle <rate>           Cap transfer speed (e.g. 500k, 2m, 1g; 0 = unlimited)',
    '  --no-archive-stream         Disable streaming ZIP extraction for folder/--all pulls',
    '  --decrypt                   Decrypt downloaded ABENC1 payloads (auto-enabled for .abenc files)',
    '  --keep-encrypted            Keep downloaded .abenc files encrypted without decrypting them',
    '  --passphrase <passphrase>   Passphrase for decrypting .abenc files (prefer --passphrase-env/--passphrase-file)',
    '  --passphrase-env <var>      Environment variable name containing the .abenc decryption passphrase',
    '  --passphrase-file <path>    Read .abenc decryption passphrase from a file',
    '  --to, --target, --device <ids>',
    '                              Restrict upload to comma-separated device ID(s) (repeatable)',
    '  --name <filename>           Filename for piped stdin uploads only (use with "send" or "-")',
    '  --exclude <pattern>         Exclude files/folders matching glob pattern (repeatable)',
    '  --exclude-file <path>       Read exclude glob patterns from file (repeatable)',
    '  --qr                        Create a share link and print a LAN QR code after sending',
    '  --qr-pin <4-digit-pin>      Protect the --qr share link with a 4-digit PIN',
    '  --qr-expire <15m|1h|24h|3d|7d>',
    '                              Expiry preset for --qr share link (default: 1h)',
    `  --qr-max-downloads <1-${MAX_QR_DOWNLOADS}> Cap total downloads for the --qr share link (1-${MAX_QR_DOWNLOADS})`,
    '  --qr-single-use             Limit the --qr share link to a single download',
    '  --no-progress               Disable live progress bars on stderr',
    `  --timeout <ms>              Discovery window in milliseconds for "discover" (default: ${DEFAULT_DISCOVER_TIMEOUT_MS})`,
    '  --host-alias <name>         Target a saved host profile from hosts.json',
    '  --remember                  Save the remote host profile after a successful command (or --remember=<alias>)',
    '  --remember-as <alias>       Save the remote host profile under an explicit alias after success',
    '  --hostname <name>           Optional mDNS/LAN hostname when saving a host profile',
    '  --default                   Mark a saved host as the default target (with "hosts add")',
    '  --clear                     Clear the default saved host (with "hosts default")',
    '  --host <host>               AirBridge server host (default: AIRBRIDGE_HOST or 127.0.0.1)',
    '  -p, --port <port>           AirBridge server port (default: AIRBRIDGE_PORT, PORT, or 5050)',
    '  --url <url>                 Full AirBridge server base URL (overrides --host/--port)',
    '  --pin <pin>                 Office Security Room PIN (prefer AIRBRIDGE_PIN env for safety)',
    '  --ca-cert <path>            Custom CA or server PEM certificate file for HTTPS hosts',
    '  --fingerprint <sha256>      Expected SHA-256 TLS certificate fingerprint for HTTPS hosts',
    '  --insecure                  Skip TLS certificate verification for HTTPS hosts (unsafe)',
    '  --sender <name>             Sender display name (default: machine hostname)',
    '  --notify                    Show a native desktop notification when done',
    '  --no-autostart              Do not auto-start the local AirBridge server',
    '  --no-context-menu           Skip installing or removing OS context menu integration (with "service")',
    '  --json                      Print JSON output',
    '  --platform <os>             Override platform for context-menu commands (darwin|win32|linux)',
    '  -h, --help                  Show this help message',
    '  -v, --version               Show CLI version',
    '',
    'Environment:',
    '  AIRBRIDGE_URL               Full remote AirBridge server base URL',
    '  AIRBRIDGE_HOST              AirBridge server hostname or IP address',
    '  AIRBRIDGE_PORT              AirBridge server HTTP port (falls back to PORT)',
    '  AIRBRIDGE_PIN               Office Security Room PIN (avoids exposing PIN in process lists)',
    '  AIRBRIDGE_HOST_ALIAS        Saved host profile alias from hosts.json',
    '  AIRBRIDGE_CA_CERT           Path to custom CA or server PEM certificate file for HTTPS hosts',
    '  AIRBRIDGE_TLS_FINGERPRINT   Expected SHA-256 TLS certificate fingerprint for HTTPS hosts',
    '',
    'Notes:',
    '  Piped stdin uploads require an explicit "send" subcommand or "-" target (e.g. "cmd | airbridge send --qr" or "cmd | airbridge - --qr").',
    '  "airbridge peers" opens a short-lived WebSocket connection to read connected device IDs.',
    '  This briefly appears as a room join and requires Node.js 22+ or installed server/node_modules/ws.',
  ].join('\n');
}

function parseArgs(argv, env = process.env) {
  const envUrl = readEnvString(env, 'AIRBRIDGE_URL');
  const envHost = readEnvString(env, 'AIRBRIDGE_HOST');
  const rawAirbridgePort = readEnvString(env, 'AIRBRIDGE_PORT');
  const envPort = rawAirbridgePort
    ? parsePort(rawAirbridgePort, 'AIRBRIDGE_PORT')
    : null;
  const hasLegacyPort = Boolean(
    env && env.PORT && /^\d+$/.test(String(env.PORT).trim()),
  );
  const legacyPort = hasLegacyPort
    ? parsePort(String(env.PORT).trim(), 'PORT')
    : null;
  const envPin = readEnvString(env, 'AIRBRIDGE_PIN');
  const envHostAlias = readEnvString(env, 'AIRBRIDGE_HOST_ALIAS');
  const envCaCert = readEnvString(env, 'AIRBRIDGE_CA_CERT');
  const rawEnvFingerprint = readEnvString(env, 'AIRBRIDGE_TLS_FINGERPRINT');
  const envFingerprint = rawEnvFingerprint
    ? normalizeSha256Fingerprint(rawEnvFingerprint, 'AIRBRIDGE_TLS_FINGERPRINT')
    : null;

  const envConfig = {
    url: envUrl,
    host: envHost,
    port: envPort,
    legacyPort,
    pin: envPin,
    hostAlias: envHostAlias,
    caCert: envCaCert,
    fingerprint: envFingerprint,
  };

  const cliFlags = {
    url: null,
    host: null,
    port: null,
    pin: null,
    hostAlias: null,
    caCert: null,
    fingerprint: null,
    insecure: false,
  };

  const defaultPort = envPort ?? legacyPort ?? DEFAULT_PORT;

  const parsed = {
    command: null,
    serviceAction: null,
    contextMenuAction: null,
    autostartAction: null,
    completionShell: null,
    hostsAction: null,
    paths: [],
    text: null,
    readStdin: false,
    get: false,
    out: null,
    stdout: false,
    zip: false,
    all: false,
    overwrite: false,
    rename: false,
    resume: false,
    concurrency: DEFAULT_CONCURRENCY,
    throttleBytesPerSec: 0,
    archiveStream: true,
    decrypt: false,
    keepEncrypted: false,
    passphrase: null,
    passphraseEnv: null,
    passphraseFile: null,
    progress: true,
    name: null,
    exclude: [],
    excludeFiles: [],
    qr: false,
    qrPin: null,
    qrExpire: '1h',
    qrMaxDownloads: null,
    qrSingleUse: false,
    recipients: [],
    host: envHost || DEFAULT_HOST,
    port: defaultPort,
    portExplicit: envPort !== null || hasLegacyPort,
    url: envUrl,
    pin: envPin,
    caCert: envCaCert,
    fingerprint: envFingerprint,
    insecure: false,
    hostAlias: envHostAlias,
    hostAliasExplicit: false,
    remember: null,
    timeout: DEFAULT_DISCOVER_TIMEOUT_MS,
    hostname: null,
    setDefault: false,
    clearDefault: false,
    sender: null,
    notify: false,
    autoStart: true,
    contextMenu: true,
    json: false,
    platform: null,
    help: false,
    version: false,
    cliFlags,
    envConfig,
  };

  let positionalOnly = false;
  let allowSpaceRememberAlias = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    if (positionalOnly) {
      parsed.paths.push(arg);
      continue;
    }

    if (arg === '--') {
      positionalOnly = true;
      continue;
    }

    if (arg === '-h' || arg === '--help') {
      parsed.help = true;
      continue;
    }

    if (arg === '-v' || arg === '--version') {
      parsed.version = true;
      continue;
    }

    if (arg === '--notify') {
      parsed.notify = true;
      continue;
    }

    if (arg === '--no-autostart') {
      parsed.autoStart = false;
      continue;
    }

    if (arg === '--no-context-menu') {
      parsed.contextMenu = false;
      continue;
    }

    if (arg === '--json') {
      parsed.json = true;
      continue;
    }

    if (arg === '--get') {
      parsed.get = true;
      continue;
    }

    if (arg === '--stdout') {
      parsed.stdout = true;
      parsed.out = null;
      continue;
    }

    if (arg === '--zip') {
      parsed.zip = true;
      continue;
    }

    if (arg === '--all') {
      parsed.all = true;
      continue;
    }

    if (arg === '--overwrite') {
      parsed.overwrite = true;
      continue;
    }

    if (arg === '--rename') {
      parsed.rename = true;
      continue;
    }

    if (arg === '--resume') {
      parsed.resume = true;
      continue;
    }

    if (arg === '--no-archive-stream') {
      parsed.archiveStream = false;
      continue;
    }

    if (arg === '--decrypt') {
      parsed.decrypt = true;
      continue;
    }

    if (arg === '--keep-encrypted') {
      parsed.keepEncrypted = true;
      continue;
    }

    if (arg === '--passphrase') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --passphrase');
      }
      const passVal = argv[++i];
      if (!passVal) {
        throw new Error('Missing value for --passphrase');
      }
      parsed.passphrase = passVal;
      continue;
    }

    if (arg.startsWith('--passphrase=')) {
      const passVal = arg.slice('--passphrase='.length);
      if (!passVal) {
        throw new Error('Missing value for --passphrase');
      }
      parsed.passphrase = passVal;
      continue;
    }

    if (arg === '--passphrase-env') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --passphrase-env');
      }
      const envVarName = String(argv[++i]).trim();
      if (!envVarName) {
        throw new Error('Missing value for --passphrase-env');
      }
      parsed.passphraseEnv = envVarName;
      continue;
    }

    if (arg.startsWith('--passphrase-env=')) {
      const envVarName = arg.slice('--passphrase-env='.length).trim();
      if (!envVarName) {
        throw new Error('Missing value for --passphrase-env');
      }
      parsed.passphraseEnv = envVarName;
      continue;
    }

    if (arg === '--passphrase-file') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --passphrase-file');
      }
      const fileVal = argv[++i];
      if (!fileVal || !fileVal.trim()) {
        throw new Error('Missing value for --passphrase-file');
      }
      parsed.passphraseFile = fileVal;
      continue;
    }

    if (arg.startsWith('--passphrase-file=')) {
      const fileVal = arg.slice('--passphrase-file='.length);
      if (!fileVal.trim()) {
        throw new Error('Missing value for --passphrase-file');
      }
      parsed.passphraseFile = fileVal;
      continue;
    }

    if (arg === '--no-progress') {
      parsed.progress = false;
      continue;
    }

    if (arg === '--qr') {
      parsed.qr = true;
      continue;
    }

    if (arg === '--qr-pin') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --qr-pin');
      }
      parsed.qrPin = parseQrPin(argv[++i], '--qr-pin');
      parsed.qr = true;
      continue;
    }

    if (arg.startsWith('--qr-pin=')) {
      parsed.qrPin = parseQrPin(arg.slice('--qr-pin='.length), '--qr-pin');
      parsed.qr = true;
      continue;
    }

    if (arg === '--qr-expire') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --qr-expire');
      }
      parsed.qrExpire = parseQrExpire(argv[++i], '--qr-expire');
      parsed.qr = true;
      continue;
    }

    if (arg.startsWith('--qr-expire=')) {
      parsed.qrExpire = parseQrExpire(
        arg.slice('--qr-expire='.length),
        '--qr-expire',
      );
      parsed.qr = true;
      continue;
    }

    if (arg === '--qr-max-downloads') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --qr-max-downloads');
      }
      parsed.qrMaxDownloads = parseQrMaxDownloads(
        argv[++i],
        '--qr-max-downloads',
      );
      parsed.qr = true;
      continue;
    }

    if (arg.startsWith('--qr-max-downloads=')) {
      parsed.qrMaxDownloads = parseQrMaxDownloads(
        arg.slice('--qr-max-downloads='.length),
        '--qr-max-downloads',
      );
      parsed.qr = true;
      continue;
    }

    if (arg === '--qr-single-use') {
      parsed.qrSingleUse = true;
      parsed.qr = true;
      continue;
    }

    if (arg === '--name') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --name');
      }
      const nameVal = argv[++i];
      if (!nameVal || !nameVal.trim()) {
        throw new Error('Missing value for --name');
      }
      parsed.name = nameVal.trim();
      continue;
    }

    if (arg.startsWith('--name=')) {
      const nameVal = arg.slice('--name='.length).trim();
      if (!nameVal) {
        throw new Error('Missing value for --name');
      }
      parsed.name = nameVal;
      continue;
    }

    if (arg === '--exclude') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --exclude');
      }
      parsed.exclude.push(argv[++i]);
      continue;
    }

    if (arg.startsWith('--exclude=')) {
      parsed.exclude.push(arg.slice('--exclude='.length));
      continue;
    }

    if (arg === '--exclude-file') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --exclude-file');
      }
      const fileVal = argv[++i];
      if (!fileVal || !fileVal.trim()) {
        throw new Error('Missing value for --exclude-file');
      }
      parsed.excludeFiles.push(fileVal);
      continue;
    }

    if (arg.startsWith('--exclude-file=')) {
      const fileVal = arg.slice('--exclude-file='.length);
      if (!fileVal.trim()) {
        throw new Error('Missing value for --exclude-file');
      }
      parsed.excludeFiles.push(fileVal);
      continue;
    }

    if (arg === '--concurrency') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --concurrency');
      }
      parsed.concurrency = parseConcurrency(argv[++i], '--concurrency');
      continue;
    }

    if (arg.startsWith('--concurrency=')) {
      parsed.concurrency = parseConcurrency(
        arg.slice('--concurrency='.length),
        '--concurrency',
      );
      continue;
    }

    if (arg === '--throttle') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --throttle');
      }
      parsed.throttleBytesPerSec = parseBandwidthRate(argv[++i], '--throttle');
      continue;
    }

    if (arg.startsWith('--throttle=')) {
      parsed.throttleBytesPerSec = parseBandwidthRate(
        arg.slice('--throttle='.length),
        '--throttle',
      );
      continue;
    }

    if (arg === '-o' || arg === '--out') {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      const outVal = argv[++i];
      if (outVal === '-') {
        parsed.stdout = true;
        parsed.out = null;
      } else {
        parsed.out = outVal;
      }
      continue;
    }

    if (arg.startsWith('--out=')) {
      const outVal = arg.slice('--out='.length);
      if (outVal.length === 0) {
        throw new Error('Missing value for --out');
      }
      if (outVal === '-') {
        parsed.stdout = true;
        parsed.out = null;
      } else {
        parsed.out = outVal;
      }
      continue;
    }

    if (arg === '-t' || arg === '--text') {
      const next = argv[i + 1];
      if (next === undefined) {
        parsed.readStdin = true;
        parsed.command = parsed.command || 'clipboard';
        continue;
      }
      i += 1;
      if (next === '-') {
        parsed.readStdin = true;
      } else {
        parsed.text = next;
      }
      parsed.command = parsed.command || 'clipboard';
      continue;
    }

    if (arg.startsWith('--text=')) {
      const val = arg.slice('--text='.length);
      if (val === '-') {
        parsed.readStdin = true;
      } else {
        parsed.text = val;
      }
      parsed.command = parsed.command || 'clipboard';
      continue;
    }

    if (arg === '--to' || arg === '--target' || arg === '--device') {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      appendRecipients(parsed.recipients, argv[++i]);
      continue;
    }

    if (
      arg.startsWith('--to=') ||
      arg.startsWith('--target=') ||
      arg.startsWith('--device=')
    ) {
      appendRecipients(parsed.recipients, arg.slice(arg.indexOf('=') + 1));
      continue;
    }

    if (arg === '--host') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --host');
      }
      cliFlags.host = argv[++i];
      parsed.host = cliFlags.host;
      continue;
    }

    if (arg.startsWith('--host=')) {
      cliFlags.host = arg.slice('--host='.length);
      parsed.host = cliFlags.host;
      continue;
    }

    if (arg === '-p' || arg === '--port') {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      cliFlags.port = parsePort(argv[++i], arg);
      parsed.port = cliFlags.port;
      parsed.portExplicit = true;
      continue;
    }

    if (arg.startsWith('--port=')) {
      cliFlags.port = parsePort(arg.slice('--port='.length), '--port');
      parsed.port = cliFlags.port;
      parsed.portExplicit = true;
      continue;
    }

    if (arg === '--url') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --url');
      }
      cliFlags.url = argv[++i];
      parsed.url = cliFlags.url;
      parsed.portExplicit = true;
      continue;
    }

    if (arg.startsWith('--url=')) {
      cliFlags.url = arg.slice('--url='.length);
      parsed.url = cliFlags.url;
      parsed.portExplicit = true;
      continue;
    }

    if (arg === '--pin') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --pin');
      }
      cliFlags.pin = argv[++i];
      parsed.pin = cliFlags.pin;
      continue;
    }

    if (arg.startsWith('--pin=')) {
      cliFlags.pin = arg.slice('--pin='.length);
      parsed.pin = cliFlags.pin;
      continue;
    }

    if (arg === '--ca-cert') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --ca-cert');
      }
      const caVal = String(argv[++i]).trim();
      if (!caVal) {
        throw new Error('Missing value for --ca-cert');
      }
      cliFlags.caCert = caVal;
      parsed.caCert = caVal;
      continue;
    }

    if (arg.startsWith('--ca-cert=')) {
      const caVal = arg.slice('--ca-cert='.length).trim();
      if (!caVal) {
        throw new Error('Missing value for --ca-cert');
      }
      cliFlags.caCert = caVal;
      parsed.caCert = caVal;
      continue;
    }

    if (arg === '--fingerprint') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --fingerprint');
      }
      const fpVal = normalizeSha256Fingerprint(argv[++i], '--fingerprint');
      cliFlags.fingerprint = fpVal;
      parsed.fingerprint = fpVal;
      continue;
    }

    if (arg.startsWith('--fingerprint=')) {
      const fpVal = normalizeSha256Fingerprint(
        arg.slice('--fingerprint='.length),
        '--fingerprint',
      );
      cliFlags.fingerprint = fpVal;
      parsed.fingerprint = fpVal;
      continue;
    }

    if (arg === '--insecure') {
      cliFlags.insecure = true;
      parsed.insecure = true;
      continue;
    }

    if (arg === '--host-alias') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --host-alias');
      }
      const aliasVal = String(argv[++i]).trim();
      if (!aliasVal) {
        throw new Error('Missing value for --host-alias');
      }
      cliFlags.hostAlias = aliasVal;
      parsed.hostAlias = aliasVal;
      parsed.hostAliasExplicit = true;
      continue;
    }

    if (arg.startsWith('--host-alias=')) {
      const aliasVal = arg.slice('--host-alias='.length).trim();
      if (!aliasVal) {
        throw new Error('Missing value for --host-alias');
      }
      cliFlags.hostAlias = aliasVal;
      parsed.hostAlias = aliasVal;
      parsed.hostAliasExplicit = true;
      continue;
    }

    if (arg === '--remember') {
      const next = argv[i + 1];
      if (
        allowSpaceRememberAlias &&
        parsed.command !== null &&
        next !== undefined &&
        !next.startsWith('-') &&
        !COMMANDS.has(next) &&
        ALIAS_REGEX.test(next)
      ) {
        parsed.remember = normalizeHostAlias(argv[++i]);
      } else {
        parsed.remember = true;
      }
      continue;
    }

    if (arg.startsWith('--remember=')) {
      const aliasVal = arg.slice('--remember='.length).trim();
      if (!aliasVal) {
        throw new Error('Missing value for --remember');
      }
      parsed.remember = normalizeHostAlias(aliasVal);
      continue;
    }

    if (arg === '--remember-as') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --remember-as');
      }
      const aliasVal = String(argv[++i]).trim();
      if (!aliasVal) {
        throw new Error('Missing value for --remember-as');
      }
      parsed.remember = normalizeHostAlias(aliasVal);
      continue;
    }

    if (arg.startsWith('--remember-as=')) {
      const aliasVal = arg.slice('--remember-as='.length).trim();
      if (!aliasVal) {
        throw new Error('Missing value for --remember-as');
      }
      parsed.remember = normalizeHostAlias(aliasVal);
      continue;
    }

    if (arg === '--timeout') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --timeout');
      }
      parsed.timeout = parseTimeoutMs(argv[++i], '--timeout');
      continue;
    }

    if (arg.startsWith('--timeout=')) {
      parsed.timeout = parseTimeoutMs(
        arg.slice('--timeout='.length),
        '--timeout',
      );
      continue;
    }

    if (arg === '--hostname') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --hostname');
      }
      const hostnameVal = String(argv[++i]).trim();
      if (!hostnameVal) {
        throw new Error('Missing value for --hostname');
      }
      parsed.hostname = hostnameVal;
      continue;
    }

    if (arg.startsWith('--hostname=')) {
      const hostnameVal = arg.slice('--hostname='.length).trim();
      if (!hostnameVal) {
        throw new Error('Missing value for --hostname');
      }
      parsed.hostname = hostnameVal;
      continue;
    }

    if (arg === '--default') {
      parsed.setDefault = true;
      continue;
    }

    if (arg === '--clear') {
      parsed.clearDefault = true;
      continue;
    }

    if (arg === '--sender') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --sender');
      }
      parsed.sender = argv[++i];
      continue;
    }

    if (arg.startsWith('--sender=')) {
      parsed.sender = arg.slice('--sender='.length);
      continue;
    }

    if (arg === '--platform') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --platform');
      }
      parsed.platform = argv[++i];
      continue;
    }

    if (arg.startsWith('--platform=')) {
      parsed.platform = arg.slice('--platform='.length);
      continue;
    }

    if (arg.startsWith('-') && arg !== '-') {
      throw new Error(`Unknown option: ${arg}`);
    }

    if (!parsed.command && parsed.paths.length === 0 && COMMANDS.has(arg)) {
      const normalizedCommand = COMMAND_ALIASES.get(arg);
      allowSpaceRememberAlias =
        NO_POSITIONAL_REMEMBER_COMMANDS.has(normalizedCommand);
      if (normalizedCommand === 'paste') {
        parsed.command = 'clipboard';
        parsed.get = true;
      } else {
        parsed.command = normalizedCommand;
      }
      continue;
    }

    if (parsed.command === 'service' && parsed.serviceAction === null) {
      const normalized = String(arg).trim().toLowerCase();
      if (!['install', 'uninstall', 'port'].includes(normalized)) {
        throw new Error(
          `Invalid service action "${arg}". Expected one of: install, uninstall, port.`,
        );
      }
      parsed.serviceAction = normalized;
      continue;
    }

    if (
      parsed.command === 'context-menu' &&
      parsed.contextMenuAction === null
    ) {
      const normalized = String(arg).trim().toLowerCase();
      if (
        ![
          'on',
          'enable',
          'install',
          'off',
          'disable',
          'uninstall',
          'status',
        ].includes(normalized)
      ) {
        throw new Error(
          `Invalid context-menu action "${arg}". Expected one of: on, off, status.`,
        );
      }
      parsed.contextMenuAction = normalized;
      continue;
    }

    if (parsed.command === 'autostart' && parsed.autostartAction === null) {
      const normalized = String(arg).trim().toLowerCase();
      if (
        ![
          'on',
          'enable',
          'install',
          'off',
          'disable',
          'uninstall',
          'status',
        ].includes(normalized)
      ) {
        throw new Error(
          `Invalid autostart action "${arg}". Expected one of: on, off, status.`,
        );
      }
      parsed.autostartAction = normalized;
      continue;
    }

    if (parsed.command === 'completions' && parsed.completionShell === null) {
      const normalized = String(arg).trim().toLowerCase();
      if (!VALID_COMPLETION_SHELLS.has(normalized)) {
        throw new Error(
          `Unsupported shell "${arg}" for completions. Expected one of: ${SUPPORTED_COMPLETION_SHELLS.join(', ')}.`,
        );
      }
      parsed.completionShell = normalized;
      continue;
    }

    if (parsed.command === 'hosts' && parsed.hostsAction === null) {
      const normalized = String(arg).trim().toLowerCase();
      const actionMap = {
        list: 'list',
        ls: 'list',
        add: 'add',
        remove: 'remove',
        rm: 'remove',
        delete: 'remove',
        default: 'default',
      };
      if (!Object.prototype.hasOwnProperty.call(actionMap, normalized)) {
        throw new Error(
          `Invalid hosts action "${arg}". Expected one of: list, add, remove, default.`,
        );
      }
      parsed.hostsAction = actionMap[normalized];
      continue;
    }

    if (
      parsed.command === 'clipboard' &&
      !parsed.get &&
      parsed.text === null &&
      !parsed.readStdin
    ) {
      if (arg === '-') {
        parsed.readStdin = true;
      } else {
        parsed.text = arg;
      }
      continue;
    }

    parsed.paths.push(arg);
  }

  if (!parsed.command) {
    if (parsed.text !== null || parsed.readStdin) {
      parsed.command = 'clipboard';
    } else if (parsed.get && parsed.paths.length === 0) {
      parsed.command = 'clipboard';
    } else if (parsed.paths.length > 0 || parsed.name !== null) {
      parsed.command = 'send';
    }
  }

  if (parsed.command === 'service' && !parsed.help && !parsed.version) {
    if (!parsed.serviceAction) {
      throw new Error(
        'Missing action for service. Expected one of: install, uninstall, port.',
      );
    }
    if (parsed.paths.length > 0) {
      throw new Error(`Unexpected argument "${parsed.paths[0]}" for service.`);
    }
  }

  if (parsed.command === 'completions' && !parsed.help && !parsed.version) {
    if (!parsed.completionShell) {
      throw new Error(
        `Missing shell name for completions. Expected one of: ${SUPPORTED_COMPLETION_SHELLS.join(', ')}.`,
      );
    }
    if (parsed.paths.length > 0) {
      throw new Error(
        `Unexpected argument "${parsed.paths[0]}" for completions.`,
      );
    }
  }

  if (parsed.command === 'clipboard') {
    if (
      !parsed.get &&
      parsed.text === null &&
      !parsed.readStdin &&
      parsed.paths.length === 0
    ) {
      parsed.get = true;
    }
    if (
      parsed.get &&
      (parsed.text !== null || parsed.readStdin || parsed.paths.length > 0)
    ) {
      throw new Error(
        'Cannot combine clipboard read mode (--get/paste) with clipboard text input.',
      );
    }
  }

  if (
    parsed.command === 'send' &&
    parsed.name !== null &&
    parsed.paths.some((targetPath) => targetPath !== '-')
  ) {
    throw new Error(
      '--name is only valid for stdin uploads (use "airbridge send --name <filename> -" or pipe stdin without file paths).',
    );
  }

  if (
    parsed.qrSingleUse &&
    parsed.qrMaxDownloads !== null &&
    parsed.qrMaxDownloads !== 1
  ) {
    throw new Error(
      `Cannot combine --qr-single-use with --qr-max-downloads ${parsed.qrMaxDownloads} (use --qr-single-use alone or --qr-max-downloads 1).`,
    );
  }

  if (parsed.decrypt && parsed.keepEncrypted) {
    throw new Error('Cannot combine --decrypt with --keep-encrypted.');
  }

  const passphraseSourceCount =
    (parsed.passphrase !== null ? 1 : 0) +
    (parsed.passphraseEnv !== null ? 1 : 0) +
    (parsed.passphraseFile !== null ? 1 : 0);
  if (passphraseSourceCount > 1) {
    throw new Error(
      'Specify at most one of --passphrase, --passphrase-env, or --passphrase-file.',
    );
  }

  if (parsed.command === 'get' && parsed.stdout && parsed.json) {
    throw new Error('Cannot combine --stdout with --json.');
  }

  if (parsed.rename && parsed.overwrite) {
    throw new Error('Cannot combine --rename with --overwrite.');
  }

  if (parsed.rename && parsed.resume) {
    throw new Error('Cannot combine --rename with --resume.');
  }

  if (parsed.command === 'watch' && parsed.stdout) {
    throw new Error('Cannot use --stdout with "watch".');
  }

  if (parsed.command === 'watch' && parsed.paths.length > 0) {
    throw new Error(
      `Unexpected positional argument(s) for "watch": ${parsed.paths.join(', ')}. Use --out <dir> to set the download directory.`,
    );
  }

  if (parsed.command === 'get' && parsed.resume && parsed.zip) {
    throw new Error(
      'Cannot combine --resume with --zip (ZIP archives are streamed dynamically and do not support byte-range resumption). Omit --zip to resume individual files, or pass --overwrite without --resume to replace an existing archive.',
    );
  }

  if (
    parsed.command === 'get' &&
    parsed.resume &&
    !parsed.keepEncrypted &&
    (parsed.decrypt || passphraseSourceCount > 0)
  ) {
    throw new Error(
      'Cannot combine --resume with decryption (ABENC1 authentication requires the complete ciphertext and trailing GCM tag). Omit --resume, or pass --keep-encrypted to resume raw ciphertext.',
    );
  }

  // Explicit CLI --host or --port overrides AIRBRIDGE_URL from env unless --url was also passed on CLI.
  if (!cliFlags.url && (cliFlags.host !== null || cliFlags.port !== null)) {
    parsed.url = null;
  }

  if (parsed.url) {
    let urlObj;
    const sourceLabel = cliFlags.url ? '--url' : 'AIRBRIDGE_URL';
    try {
      urlObj = new URL(parsed.url);
    } catch {
      throw new Error(`Invalid URL for ${sourceLabel}: ${parsed.url}`);
    }
    if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
      throw new Error(
        `Unsupported protocol for ${sourceLabel}: ${urlObj.protocol}`,
      );
    }
    parsed.host = urlObj.hostname;
    parsed.port = urlObj.port
      ? parsePort(urlObj.port, sourceLabel)
      : urlObj.protocol === 'https:'
        ? 443
        : 80;
    parsed.baseUrl = urlObj.origin;
    parsed.portExplicit = true;
  } else {
    const formattedHost =
      parsed.host.includes(':') && !parsed.host.startsWith('[')
        ? `[${parsed.host}]`
        : parsed.host;
    parsed.baseUrl = `http://${formattedHost}:${parsed.port}`;
  }

  return parsed;
}

module.exports = {
  CLI_SPEC,
  SUPPORTED_COMPLETION_SHELLS,
  parseArgs,
  getHelpText,
};
