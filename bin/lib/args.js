'use strict';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 5050;
const DEFAULT_CONCURRENCY = 6;
const MAX_CONCURRENCY = 64;
const DEFAULT_DISCOVER_TIMEOUT_MS = 2000;
const MIN_DISCOVER_TIMEOUT_MS = 50;
const MAX_DISCOVER_TIMEOUT_MS = 60000;
const VALID_QR_EXPIRE_PRESETS = new Set(['15m', '1h', '24h']);
const REMEMBER_IMPLICIT_ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

const COMMAND_ALIASES = new Map([
  ['send', 'send'],
  ['ls', 'ls'],
  ['get', 'get'],
  ['pull', 'get'],
  ['peers', 'peers'],
  ['devices', 'peers'],
  ['discover', 'discover'],
  ['scan', 'discover'],
  ['hosts', 'hosts'],
  ['clipboard', 'clipboard'],
  ['paste', 'paste'],
  ['start', 'start'],
  ['stop', 'stop'],
  ['restart', 'restart'],
  ['status', 'status'],
  ['autostart', 'autostart'],
  ['context-menu', 'context-menu'],
  ['install-context-menu', 'install-context-menu'],
  ['uninstall-context-menu', 'uninstall-context-menu'],
]);

const COMMANDS = new Set(COMMAND_ALIASES.keys());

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
      `Invalid expiry for ${flagName}: ${value} (expected one of: 15m, 1h, 24h)`,
    );
  }
  return trimmed;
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
    '  airbridge ls [options]',
    '  airbridge get|pull [options] <remote-path...>',
    '  airbridge get|pull --all [--zip] [--out <dir>] [options]',
    '  airbridge peers|devices [options]',
    '  airbridge discover|scan [--timeout <ms>] [--json]',
    '  airbridge hosts <list|add|remove|default> [options]',
    '  airbridge -t <text|-> [options]',
    '  airbridge clipboard <text|-> [options]',
    '  airbridge clipboard [--get] [options]',
    '  airbridge paste [options]',
    '  airbridge start [options]',
    '  airbridge stop [options]',
    '  airbridge restart [options]',
    '  airbridge status [options]',
    '  airbridge autostart <on|off|status> [--platform <darwin|win32|linux>]',
    '  airbridge context-menu <on|off|status> [--platform <darwin|win32|linux>]',
    '  airbridge install-context-menu [--platform <darwin|win32|linux>]',
    '  airbridge uninstall-context-menu [--platform <darwin|win32|linux>]',
    '',
    'Options:',
    '  -t, --text <text|->         Push text (or "-" for stdin) to the live clipboard',
    '  --get                       Read latest synced clipboard text (with "clipboard")',
    '  -o, --out <dir|->           Output directory for "get" (use "-" to write to stdout)',
    '  --stdout                    Write downloaded bytes directly to stdout (same as -o -)',
    '  --zip                       Download folder or --all as a ZIP archive',
    '  --all                       Download all shared files/folders (with "get")',
    '  --overwrite                 Overwrite existing local files when downloading',
    '  --resume                    Resume partially downloaded files when possible',
    `  --concurrency <n>           Max parallel downloads for multi-file pulls (default: ${DEFAULT_CONCURRENCY})`,
    '  --no-archive-stream         Disable streaming ZIP extraction for folder/--all pulls',
    '  --to, --target, --device <ids>',
    '                              Restrict upload to comma-separated device ID(s) (repeatable)',
    '  --name <filename>           Filename for piped stdin uploads (use "-" or pipe stdin)',
    '  --exclude <pattern>         Exclude files/folders matching glob pattern (repeatable)',
    '  --exclude-file <path>       Read exclude glob patterns from file (repeatable)',
    '  --qr                        Create a share link and print a LAN QR code after sending',
    '  --qr-pin <4-digit-pin>      Protect the --qr share link with a 4-digit PIN',
    '  --qr-expire <15m|1h|24h>    Expiry preset for --qr share link (default: 1h)',
    '  --no-progress               Disable live progress bars on stderr',
    `  --timeout <ms>              Discovery window in milliseconds for "discover" (default: ${DEFAULT_DISCOVER_TIMEOUT_MS})`,
    '  --host-alias <name>         Target a saved host profile from hosts.json',
    '  --remember [alias]          Save the remote host profile after a successful command',
    '  --hostname <name>           Optional mDNS/LAN hostname when saving a host profile',
    '  --default                   Mark a saved host as the default target (with "hosts add")',
    '  --clear                     Clear the default saved host (with "hosts default")',
    '  --host <host>               AirBridge server host (default: AIRBRIDGE_HOST or 127.0.0.1)',
    '  -p, --port <port>           AirBridge server port (default: AIRBRIDGE_PORT, PORT, or 5050)',
    '  --url <url>                 Full AirBridge server base URL (overrides --host/--port)',
    '  --pin <pin>                 Office Security Room PIN (prefer AIRBRIDGE_PIN env for safety)',
    '  --sender <name>             Sender display name (default: machine hostname)',
    '  --notify                    Show a native desktop notification when done',
    '  --no-autostart              Do not auto-start the local AirBridge server',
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
    '',
    'Notes:',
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

  const envConfig = {
    url: envUrl,
    host: envHost,
    port: envPort,
    legacyPort,
    pin: envPin,
    hostAlias: envHostAlias,
  };

  const cliFlags = {
    url: null,
    host: null,
    port: null,
    pin: null,
    hostAlias: null,
  };

  const defaultPort = envPort ?? legacyPort ?? DEFAULT_PORT;

  const parsed = {
    command: null,
    contextMenuAction: null,
    autostartAction: null,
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
    resume: false,
    concurrency: DEFAULT_CONCURRENCY,
    archiveStream: true,
    progress: true,
    name: null,
    exclude: [],
    excludeFiles: [],
    qr: false,
    qrPin: null,
    qrExpire: '1h',
    recipients: [],
    host: envHost || DEFAULT_HOST,
    port: defaultPort,
    portExplicit: envPort !== null || hasLegacyPort,
    url: envUrl,
    pin: envPin,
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
    json: false,
    platform: null,
    help: false,
    version: false,
    cliFlags,
    envConfig,
  };

  let positionalOnly = false;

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

    if (arg === '--resume') {
      parsed.resume = true;
      continue;
    }

    if (arg === '--no-archive-stream') {
      parsed.archiveStream = false;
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
        next !== undefined &&
        !next.startsWith('-') &&
        REMEMBER_IMPLICIT_ALIAS_RE.test(next)
      ) {
        parsed.remember = argv[++i];
      } else {
        parsed.remember = true;
      }
      continue;
    }

    if (arg.startsWith('--remember=')) {
      const aliasVal = arg.slice('--remember='.length).trim();
      parsed.remember = aliasVal || true;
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
      if (normalizedCommand === 'paste') {
        parsed.command = 'clipboard';
        parsed.get = true;
      } else {
        parsed.command = normalizedCommand;
      }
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

  if (parsed.command === 'get' && parsed.stdout && parsed.json) {
    throw new Error('Cannot combine --stdout with --json.');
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
  parseArgs,
  getHelpText,
};
