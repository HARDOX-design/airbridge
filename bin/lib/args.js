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
const VALID_TOGGLE_ACTIONS = new Set([
  'on',
  'enable',
  'install',
  'off',
  'disable',
  'uninstall',
  'status',
]);

const CLI_SPEC = Object.freeze({
  program: 'airbridge',
  shells: SUPPORTED_COMPLETION_SHELLS,
  commands: Object.freeze([
    Object.freeze({
      name: 'send',
      aliases: Object.freeze([]),
      description: 'Send files, folders, or stdin to AirBridge',
      positionalType: 'files',
      minPositionals: 0,
      maxPositionals: null,
      allowedOptionGroups: Object.freeze([
        'global',
        'json',
        'connectionAddress',
        'port',
        'hostAlias',
        'pin',
        'tls',
        'autostart',
        'remember',
        'notify',
        'sender',
        'progress',
        'concurrency',
        'throttle',
        'resume',
        'passphrase',
        'send',
        'qr',
      ]),
    }),
    Object.freeze({
      name: 'ls',
      aliases: Object.freeze([]),
      description: 'List shared files and folders',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      allowedOptionGroups: Object.freeze([
        'global',
        'json',
        'connectionAddress',
        'port',
        'hostAlias',
        'pin',
        'tls',
        'autostart',
        'remember',
      ]),
    }),
    Object.freeze({
      name: 'get',
      aliases: Object.freeze(['pull']),
      description: 'Download shared files or folders',
      positionalType: 'remote',
      minPositionals: 0,
      maxPositionals: null,
      allowedOptionGroups: Object.freeze([
        'global',
        'json',
        'connectionAddress',
        'port',
        'hostAlias',
        'pin',
        'tls',
        'autostart',
        'remember',
        'notify',
        'sender',
        'progress',
        'concurrency',
        'throttle',
        'resume',
        'passphrase',
        'receive',
        'getOnly',
      ]),
    }),
    Object.freeze({
      name: 'watch',
      aliases: Object.freeze(['receive']),
      description: 'Watch for incoming shared files and download them',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      allowedOptionGroups: Object.freeze([
        'global',
        'json',
        'connectionAddress',
        'port',
        'hostAlias',
        'pin',
        'tls',
        'autostart',
        'remember',
        'notify',
        'sender',
        'concurrency',
        'passphrase',
        'receive',
      ]),
    }),
    Object.freeze({
      name: 'peers',
      aliases: Object.freeze(['devices']),
      description: 'List connected peer devices',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      allowedOptionGroups: Object.freeze([
        'global',
        'json',
        'connectionAddress',
        'port',
        'hostAlias',
        'pin',
        'tls',
        'autostart',
        'remember',
      ]),
    }),
    Object.freeze({
      name: 'discover',
      aliases: Object.freeze(['scan']),
      description: 'Discover AirBridge servers on the local network',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      allowedOptionGroups: Object.freeze([
        'global',
        'json',
        'discover',
        'remember',
        'pin',
      ]),
    }),
    Object.freeze({
      name: 'hosts',
      aliases: Object.freeze([]),
      description: 'Manage saved AirBridge host profiles',
      positionalType: 'enum',
      values: Object.freeze(['list', 'add', 'remove', 'default']),
      minPositionals: 0,
      maxPositionals: 3,
      allowedOptionGroups: Object.freeze([
        'global',
        'json',
        'connectionAddress',
        'port',
        'pin',
        'tls',
        'hosts',
      ]),
    }),
    Object.freeze({
      name: 'clipboard',
      aliases: Object.freeze([]),
      description: 'Push or read synced clipboard text',
      positionalType: 'string',
      minPositionals: 0,
      maxPositionals: 1,
      allowedOptionGroups: Object.freeze([
        'global',
        'json',
        'connectionAddress',
        'port',
        'hostAlias',
        'pin',
        'tls',
        'autostart',
        'remember',
        'notify',
        'sender',
        'clipboard',
      ]),
    }),
    Object.freeze({
      name: 'paste',
      aliases: Object.freeze([]),
      description: 'Read latest synced clipboard text',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      allowedOptionGroups: Object.freeze([
        'global',
        'json',
        'connectionAddress',
        'port',
        'hostAlias',
        'pin',
        'tls',
        'autostart',
        'remember',
      ]),
    }),
    Object.freeze({
      name: 'start',
      aliases: Object.freeze([]),
      description: 'Start the local AirBridge server',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      allowedOptionGroups: Object.freeze([
        'global',
        'json',
        'connectionAddress',
        'port',
        'hostAlias',
        'pin',
        'tls',
      ]),
    }),
    Object.freeze({
      name: 'stop',
      aliases: Object.freeze([]),
      description: 'Stop the local AirBridge server',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      allowedOptionGroups: Object.freeze([
        'global',
        'json',
        'connectionAddress',
        'port',
        'hostAlias',
        'pin',
        'tls',
      ]),
    }),
    Object.freeze({
      name: 'restart',
      aliases: Object.freeze([]),
      description: 'Restart the local AirBridge server',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      allowedOptionGroups: Object.freeze([
        'global',
        'json',
        'connectionAddress',
        'port',
        'hostAlias',
        'pin',
        'tls',
      ]),
    }),
    Object.freeze({
      name: 'status',
      aliases: Object.freeze([]),
      description: 'Show local AirBridge server status',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      allowedOptionGroups: Object.freeze([
        'global',
        'json',
        'connectionAddress',
        'port',
        'hostAlias',
        'pin',
        'tls',
      ]),
    }),
    Object.freeze({
      name: 'service',
      aliases: Object.freeze([]),
      description: 'Install, uninstall, or inspect the background service',
      positionalType: 'enum',
      values: Object.freeze(['install', 'uninstall', 'port']),
      minPositionals: 1,
      maxPositionals: 1,
      allowedOptionGroups: Object.freeze([
        'global',
        'json',
        'port',
        'service',
        'platform',
      ]),
    }),
    Object.freeze({
      name: 'autostart',
      aliases: Object.freeze([]),
      description: 'Manage launch at startup',
      positionalType: 'enum',
      values: Object.freeze(['on', 'off', 'status']),
      minPositionals: 0,
      maxPositionals: 1,
      allowedOptionGroups: Object.freeze(['global', 'json', 'platform']),
    }),
    Object.freeze({
      name: 'context-menu',
      aliases: Object.freeze([]),
      description: 'Manage OS file manager context menu integration',
      positionalType: 'enum',
      values: Object.freeze(['on', 'off', 'status']),
      minPositionals: 0,
      maxPositionals: 1,
      allowedOptionGroups: Object.freeze(['global', 'json', 'platform']),
    }),
    Object.freeze({
      name: 'install-context-menu',
      aliases: Object.freeze([]),
      description: 'Install OS file manager context menu integration',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      allowedOptionGroups: Object.freeze(['global', 'json', 'platform']),
    }),
    Object.freeze({
      name: 'uninstall-context-menu',
      aliases: Object.freeze([]),
      description: 'Remove OS file manager context menu integration',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      allowedOptionGroups: Object.freeze(['global', 'json', 'platform']),
    }),
    Object.freeze({
      name: 'completions',
      aliases: Object.freeze([]),
      description: 'Generate shell completion script (bash, zsh, fish)',
      positionalType: 'enum',
      values: SUPPORTED_COMPLETION_SHELLS,
      minPositionals: 1,
      maxPositionals: 1,
      allowedOptionGroups: Object.freeze(['global']),
    }),
  ]),
  options: Object.freeze([
    Object.freeze({
      flags: Object.freeze(['-t', '--text']),
      group: 'clipboard',
      valueType: 'string',
      valueHint: '<text|->',
      repeatable: false,
      description: 'Push text (or "-" for stdin) to the live clipboard',
    }),
    Object.freeze({
      flags: Object.freeze(['--get']),
      group: 'clipboard',
      valueType: 'boolean',
      repeatable: false,
      description: 'Read latest synced clipboard text (with "clipboard")',
    }),
    Object.freeze({
      flags: Object.freeze(['-o', '--out']),
      group: 'receive',
      valueType: 'dir',
      valueHint: '<dir|->',
      repeatable: false,
      description:
        'Output directory for "get"/"watch" (use "-" with "get" for stdout)',
    }),
    Object.freeze({
      flags: Object.freeze(['--stdout']),
      group: 'getOnly',
      valueType: 'boolean',
      repeatable: false,
      description: 'Write downloaded bytes directly to stdout (same as -o -)',
    }),
    Object.freeze({
      flags: Object.freeze(['--zip']),
      group: 'getOnly',
      valueType: 'boolean',
      repeatable: false,
      description: 'Download folder or --all as a ZIP archive',
    }),
    Object.freeze({
      flags: Object.freeze(['--all']),
      group: 'getOnly',
      valueType: 'boolean',
      repeatable: false,
      description: 'Download all shared files/folders (with "get")',
    }),
    Object.freeze({
      flags: Object.freeze(['--overwrite']),
      group: 'receive',
      valueType: 'boolean',
      repeatable: false,
      description: 'Overwrite existing local files when downloading',
    }),
    Object.freeze({
      flags: Object.freeze(['--rename']),
      group: 'receive',
      valueType: 'boolean',
      repeatable: false,
      description:
        'Save colliding downloads as "name (1).ext" instead of failing',
    }),
    Object.freeze({
      flags: Object.freeze(['--resume']),
      group: 'resume',
      valueType: 'boolean',
      repeatable: false,
      description:
        'Resume partially uploaded large files or partially downloaded files when possible',
    }),
    Object.freeze({
      flags: Object.freeze(['--concurrency']),
      group: 'concurrency',
      valueType: 'number',
      valueHint: '<n>',
      repeatable: false,
      description: `Max parallel downloads for multi-file pulls (default: ${DEFAULT_CONCURRENCY})`,
    }),
    Object.freeze({
      flags: Object.freeze(['--throttle']),
      group: 'throttle',
      valueType: 'string',
      valueHint: '<rate>',
      repeatable: false,
      description:
        'Cap transfer speed for "send"/"get" (e.g. 500k, 2m, 1g; 0 = unlimited)',
    }),
    Object.freeze({
      flags: Object.freeze(['--no-archive-stream']),
      group: 'getOnly',
      valueType: 'boolean',
      repeatable: false,
      description: 'Disable streaming ZIP extraction for folder/--all pulls',
    }),
    Object.freeze({
      flags: Object.freeze(['--encrypt']),
      group: 'send',
      valueType: 'boolean',
      repeatable: false,
      description:
        'Encrypt uploaded files or stdin with ABENC2 (AES-256-GCM) before sending',
    }),
    Object.freeze({
      flags: Object.freeze(['--decrypt']),
      group: 'receive',
      valueType: 'boolean',
      repeatable: false,
      description:
        'Decrypt downloaded ABENC1/ABENC2 payloads (auto-enabled for .abenc files)',
    }),
    Object.freeze({
      flags: Object.freeze(['--keep-encrypted']),
      group: 'receive',
      valueType: 'boolean',
      repeatable: false,
      description:
        'Keep downloaded .abenc files encrypted without decrypting them (for "get"/"watch")',
    }),
    Object.freeze({
      flags: Object.freeze(['--passphrase']),
      group: 'passphrase',
      valueType: 'string',
      valueHint: '<passphrase>',
      repeatable: false,
      description:
        'Passphrase for encrypting/decrypting .abenc files (prefer --passphrase-env or --passphrase-file)',
    }),
    Object.freeze({
      flags: Object.freeze(['--passphrase-env']),
      group: 'passphrase',
      valueType: 'string',
      valueHint: '<var>',
      repeatable: false,
      description:
        'Environment variable name containing the .abenc encryption/decryption passphrase',
    }),
    Object.freeze({
      flags: Object.freeze(['--passphrase-file']),
      group: 'passphrase',
      valueType: 'file',
      valueHint: '<path>',
      repeatable: false,
      description: 'Read .abenc encryption/decryption passphrase from a file',
    }),
    Object.freeze({
      flags: Object.freeze(['--to', '--target', '--device']),
      group: 'send',
      valueType: 'string',
      valueHint: '<ids>',
      repeatable: true,
      description:
        'Restrict upload to comma-separated device ID(s) (repeatable)',
    }),
    Object.freeze({
      flags: Object.freeze(['--name']),
      group: 'send',
      valueType: 'string',
      valueHint: '<filename>',
      repeatable: false,
      description: 'Filename for piped stdin uploads (use "-" or pipe stdin)',
    }),
    Object.freeze({
      flags: Object.freeze(['--exclude']),
      group: 'send',
      valueType: 'string',
      valueHint: '<pattern>',
      repeatable: true,
      description: 'Exclude files/folders matching glob pattern (repeatable)',
    }),
    Object.freeze({
      flags: Object.freeze(['--exclude-file']),
      group: 'send',
      valueType: 'file',
      valueHint: '<path>',
      repeatable: true,
      description: 'Read exclude glob patterns from file (repeatable)',
    }),
    Object.freeze({
      flags: Object.freeze(['--qr']),
      group: 'qr',
      valueType: 'boolean',
      repeatable: false,
      description: 'Create a share link and print a LAN QR code after sending',
    }),
    Object.freeze({
      flags: Object.freeze(['--qr-pin']),
      group: 'qr',
      valueType: 'string',
      valueHint: '<4-digit-pin>',
      repeatable: false,
      description: 'Protect the --qr share link with a 4-digit PIN',
    }),
    Object.freeze({
      flags: Object.freeze(['--qr-expire']),
      group: 'qr',
      valueType: 'enum',
      valueHint: `<${QR_EXPIRE_PRESETS.join('|')}>`,
      values: QR_EXPIRE_PRESETS,
      repeatable: false,
      description: 'Expiry preset for --qr share link (default: 1h)',
    }),
    Object.freeze({
      flags: Object.freeze(['--qr-max-downloads']),
      group: 'qr',
      valueType: 'number',
      valueHint: `<1-${MAX_QR_DOWNLOADS}>`,
      repeatable: false,
      description: `Cap total downloads for the --qr share link (1-${MAX_QR_DOWNLOADS})`,
    }),
    Object.freeze({
      flags: Object.freeze(['--qr-single-use']),
      group: 'qr',
      valueType: 'boolean',
      repeatable: false,
      description: 'Limit the --qr share link to a single download',
    }),
    Object.freeze({
      flags: Object.freeze(['--no-progress']),
      group: 'progress',
      valueType: 'boolean',
      repeatable: false,
      description: 'Disable live progress bars on stderr',
    }),
    Object.freeze({
      flags: Object.freeze(['--timeout']),
      group: 'discover',
      valueType: 'number',
      valueHint: '<ms>',
      repeatable: false,
      description: `Discovery window in milliseconds for "discover" (default: ${DEFAULT_DISCOVER_TIMEOUT_MS})`,
    }),
    Object.freeze({
      flags: Object.freeze(['--host-alias']),
      group: 'hostAlias',
      valueType: 'string',
      valueHint: '<name>',
      repeatable: false,
      description: 'Target a saved host profile from hosts.json',
    }),
    Object.freeze({
      flags: Object.freeze(['--remember']),
      group: 'remember',
      valueType: 'boolean',
      repeatable: false,
      description:
        'Save the remote host profile after a successful command (or --remember=<alias>)',
    }),
    Object.freeze({
      flags: Object.freeze(['--remember-as']),
      group: 'remember',
      valueType: 'string',
      valueHint: '<alias>',
      repeatable: false,
      description:
        'Save the remote host profile under an explicit alias after a successful command',
    }),
    Object.freeze({
      flags: Object.freeze(['--hostname']),
      group: 'hosts',
      valueType: 'string',
      valueHint: '<name>',
      repeatable: false,
      description: 'Optional mDNS/LAN hostname when saving a host profile',
    }),
    Object.freeze({
      flags: Object.freeze(['--default']),
      group: 'hosts',
      valueType: 'boolean',
      repeatable: false,
      description: 'Mark a saved host as the default target (with "hosts add")',
    }),
    Object.freeze({
      flags: Object.freeze(['--clear']),
      group: 'hosts',
      valueType: 'boolean',
      repeatable: false,
      description: 'Clear the default saved host (with "hosts default")',
    }),
    Object.freeze({
      flags: Object.freeze(['--host']),
      group: 'connectionAddress',
      valueType: 'string',
      valueHint: '<host>',
      repeatable: false,
      description: 'AirBridge server host (default: 127.0.0.1)',
    }),
    Object.freeze({
      flags: Object.freeze(['-p', '--port']),
      group: 'port',
      valueType: 'number',
      valueHint: '<port>',
      repeatable: false,
      description: 'AirBridge server port (default: PORT env or 5050)',
    }),
    Object.freeze({
      flags: Object.freeze(['--url']),
      group: 'connectionAddress',
      valueType: 'string',
      valueHint: '<url>',
      repeatable: false,
      description: 'Full AirBridge server base URL (overrides --host/--port)',
    }),
    Object.freeze({
      flags: Object.freeze(['--pin']),
      group: 'pin',
      valueType: 'string',
      valueHint: '<pin>',
      repeatable: false,
      description: 'Office Security Room PIN for remote hosts',
    }),
    Object.freeze({
      flags: Object.freeze(['--ca-cert']),
      group: 'tls',
      valueType: 'file',
      valueHint: '<path>',
      repeatable: false,
      description: 'Custom CA or server PEM certificate file for HTTPS hosts',
    }),
    Object.freeze({
      flags: Object.freeze(['--fingerprint']),
      group: 'tls',
      valueType: 'string',
      valueHint: '<sha256>',
      repeatable: false,
      description:
        'Expected SHA-256 TLS certificate fingerprint for HTTPS hosts',
    }),
    Object.freeze({
      flags: Object.freeze(['--insecure']),
      group: 'tls',
      valueType: 'boolean',
      repeatable: false,
      description: 'Skip TLS certificate verification for HTTPS hosts (unsafe)',
    }),
    Object.freeze({
      flags: Object.freeze(['--sender']),
      group: 'sender',
      valueType: 'string',
      valueHint: '<name>',
      repeatable: false,
      description: 'Sender display name (default: machine hostname)',
    }),
    Object.freeze({
      flags: Object.freeze(['--notify']),
      group: 'notify',
      valueType: 'boolean',
      repeatable: false,
      description: 'Show a native desktop notification when done',
    }),
    Object.freeze({
      flags: Object.freeze(['--no-autostart']),
      group: 'autostart',
      valueType: 'boolean',
      repeatable: false,
      description: 'Do not auto-start the local AirBridge server',
    }),
    Object.freeze({
      flags: Object.freeze(['--no-context-menu']),
      group: 'service',
      valueType: 'boolean',
      repeatable: false,
      description:
        'Skip installing or removing OS context menu integration (with "service")',
    }),
    Object.freeze({
      flags: Object.freeze(['--json']),
      group: 'json',
      valueType: 'boolean',
      repeatable: false,
      description: 'Print JSON output',
    }),
    Object.freeze({
      flags: Object.freeze(['--platform']),
      group: 'platform',
      valueType: 'enum',
      valueHint: '<os>',
      values: Object.freeze(['darwin', 'win32', 'linux']),
      repeatable: false,
      description:
        'Override platform for context-menu commands (darwin|win32|linux)',
    }),
    Object.freeze({
      flags: Object.freeze(['-h', '--help']),
      group: 'global',
      valueType: 'boolean',
      repeatable: false,
      description: 'Show this help message',
    }),
    Object.freeze({
      flags: Object.freeze(['-v', '--version']),
      group: 'global',
      valueType: 'boolean',
      repeatable: false,
      description: 'Show CLI version',
    }),
  ]),
});

const COMMAND_ALIASES = new Map();
const COMMAND_SPECS = new Map();
const COMMANDS_BY_OPTION_GROUP = new Map();
for (const cmd of CLI_SPEC.commands) {
  COMMAND_ALIASES.set(cmd.name, cmd.name);
  COMMAND_SPECS.set(cmd.name, cmd);
  for (const alias of cmd.aliases) {
    COMMAND_ALIASES.set(alias, cmd.name);
  }
  for (const group of cmd.allowedOptionGroups) {
    if (!COMMANDS_BY_OPTION_GROUP.has(group)) {
      COMMANDS_BY_OPTION_GROUP.set(group, []);
    }
    COMMANDS_BY_OPTION_GROUP.get(group).push(cmd.name);
  }
}

const FLAG_TO_OPTION = new Map();
for (const opt of CLI_SPEC.options) {
  for (const flag of opt.flags) {
    FLAG_TO_OPTION.set(flag, opt);
  }
}

const COMMANDS = new Set(COMMAND_ALIASES.keys());
const NO_POSITIONAL_REMEMBER_COMMANDS = new Set(
  CLI_SPEC.commands
    .filter((cmd) => cmd.positionalType === 'none')
    .map((cmd) => cmd.name),
);
NO_POSITIONAL_REMEMBER_COMMANDS.add('discover');

const SERVER_LIFECYCLE_COMMANDS = new Set([
  'status',
  'start',
  'stop',
  'restart',
]);

function formatUnexpectedPositionalsError(commandName, extras) {
  const joined = extras.join(', ');
  if (SERVER_LIFECYCLE_COMMANDS.has(commandName)) {
    return `Unexpected positional argument(s) for "${commandName}": ${joined}. To target a remote host, use --host-alias ${extras[0]} or --url <url>.`;
  }
  if (commandName === 'clipboard') {
    return `Unexpected positional argument(s) for "clipboard": ${joined}. Wrap multi-word text in quotes (e.g. airbridge clipboard "hello world") or pipe stdin with "-".`;
  }
  if (commandName === 'watch') {
    return `Unexpected positional argument(s) for "watch": ${joined}. Use --out <dir> to set the download directory.`;
  }
  if (commandName === 'ls') {
    return `Unexpected positional argument(s) for "ls": ${joined}. "ls" lists the root shared vault and does not accept path arguments.`;
  }
  if (commandName === 'peers') {
    return `Unexpected positional argument(s) for "peers": ${joined}. "peers" does not accept positional arguments.`;
  }
  if (commandName === 'discover') {
    return `Unexpected positional argument(s) for "discover": ${joined}. Use --timeout <ms> or --remember [alias] instead.`;
  }
  if (commandName === 'paste') {
    return `Unexpected positional argument(s) for "paste": ${joined}. "paste" reads the latest synced clipboard text and does not accept positional arguments.`;
  }
  if (
    commandName === 'install-context-menu' ||
    commandName === 'uninstall-context-menu'
  ) {
    return `Unexpected positional argument(s) for "${commandName}": ${joined}. Use --platform <darwin|win32|linux> to override the target platform.`;
  }
  if (commandName === 'service') {
    return `Unexpected argument "${extras[0]}" for service. Usage: airbridge service <install|uninstall|port>.`;
  }
  if (commandName === 'completions') {
    return `Unexpected argument "${extras[0]}" for completions. Usage: airbridge completions <bash|zsh|fish>.`;
  }
  if (commandName === 'autostart') {
    return `Unexpected argument "${extras[0]}" for autostart. Usage: airbridge autostart <on|off|status>.`;
  }
  if (commandName === 'context-menu') {
    return `Unexpected argument "${extras[0]}" for context-menu. Usage: airbridge context-menu <on|off|status>.`;
  }
  return `Unexpected positional argument(s) for "${commandName}": ${joined}.`;
}

function formatUnsupportedFlagError(flag, commandName, group) {
  if (commandName === 'watch' && flag === '--throttle') {
    return 'Cannot use --throttle with "watch". Use "airbridge get --throttle <rate>" for rate-limited downloads.';
  }
  const supported = COMMANDS_BY_OPTION_GROUP.get(group) || [];
  if (supported.length === 1) {
    return `Cannot use ${flag} with "${commandName}". ${flag} is only supported with "${supported[0]}".`;
  }
  if (supported.length > 1) {
    return `Cannot use ${flag} with "${commandName}". ${flag} is only supported with: ${supported.join(', ')}.`;
  }
  return `Cannot use ${flag} with "${commandName}".`;
}

function validateCommandPositionals(parsed, activeCommand) {
  if (activeCommand === 'service') {
    if (!parsed.serviceAction) {
      throw new Error(
        'Missing action for service. Expected one of: install, uninstall, port.',
      );
    }
    if (parsed.paths.length > 0) {
      throw new Error(
        formatUnexpectedPositionalsError('service', parsed.paths),
      );
    }
    return;
  }

  if (activeCommand === 'completions') {
    if (!parsed.completionShell) {
      throw new Error(
        `Missing shell name for completions. Expected one of: ${SUPPORTED_COMPLETION_SHELLS.join(', ')}.`,
      );
    }
    if (parsed.paths.length > 0) {
      throw new Error(
        formatUnexpectedPositionalsError('completions', parsed.paths),
      );
    }
    return;
  }

  if (activeCommand === 'autostart' || activeCommand === 'context-menu') {
    if (parsed.paths.length > 0) {
      throw new Error(
        formatUnexpectedPositionalsError(activeCommand, parsed.paths),
      );
    }
    return;
  }

  if (activeCommand === 'hosts') {
    const action = parsed.hostsAction || 'list';
    if (action === 'list' && parsed.paths.length > 0) {
      throw new Error(
        `Unexpected positional argument(s) for "hosts list": ${parsed.paths.join(', ')}. Usage: airbridge hosts list.`,
      );
    }
    if (action === 'add' && parsed.paths.length > 2) {
      throw new Error(
        `Unexpected positional argument(s) for "hosts add": ${parsed.paths.slice(2).join(', ')}. Usage: airbridge hosts add <alias> --url <url>.`,
      );
    }
    if (action === 'remove' && parsed.paths.length > 1) {
      throw new Error(
        `Unexpected positional argument(s) for "hosts remove": ${parsed.paths.slice(1).join(', ')}. Usage: airbridge hosts remove <alias>.`,
      );
    }
    if (action === 'default' && parsed.paths.length > 1) {
      throw new Error(
        `Unexpected positional argument(s) for "hosts default": ${parsed.paths.slice(1).join(', ')}. Usage: airbridge hosts default [alias|none].`,
      );
    }
    return;
  }

  if (activeCommand === 'clipboard') {
    if (parsed.paths.length > 0) {
      throw new Error(
        formatUnexpectedPositionalsError('clipboard', parsed.paths),
      );
    }
    return;
  }

  const commandSpec = COMMAND_SPECS.get(activeCommand);
  if (
    commandSpec &&
    commandSpec.maxPositionals === 0 &&
    parsed.paths.length > 0
  ) {
    throw new Error(
      formatUnexpectedPositionalsError(activeCommand, parsed.paths),
    );
  }
}

function validateParsedCommand(parsed, { invokedCommand, explicitFlags }) {
  const activeCommand = invokedCommand === 'paste' ? 'paste' : parsed.command;

  if (
    parsed.command === 'clipboard' &&
    parsed.get &&
    (parsed.text !== null ||
      parsed.readStdin ||
      (activeCommand !== 'paste' && parsed.paths.length > 0))
  ) {
    throw new Error(
      'Cannot combine clipboard read mode (--get/paste) with clipboard text input.',
    );
  }

  validateCommandPositionals(parsed, activeCommand);

  const commandSpec = COMMAND_SPECS.get(activeCommand);
  if (commandSpec) {
    const allowedGroups = new Set(commandSpec.allowedOptionGroups);
    const seenFlags = new Set();
    for (const flag of explicitFlags) {
      if (seenFlags.has(flag)) continue;
      seenFlags.add(flag);
      const optionSpec = FLAG_TO_OPTION.get(flag);
      if (!optionSpec) continue;
      if (!allowedGroups.has(optionSpec.group)) {
        throw new Error(
          formatUnsupportedFlagError(flag, activeCommand, optionSpec.group),
        );
      }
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

  if (
    parsed.command === 'send' &&
    parsed.resume &&
    Array.isArray(parsed.paths) &&
    parsed.paths.includes('-')
  ) {
    throw new Error(
      'Cannot use --resume with piped stdin uploads (stdin has no stable file identity or seekable byte offsets). Save stdin to a regular file first, or omit --resume.',
    );
  }

  if (parsed.command === 'send' && parsed.resume && parsed.encrypt) {
    throw new Error(
      'Cannot combine --resume with --encrypt (each ABENC2 encryption session uses a fresh random salt and nonce prefix). Omit --resume to upload a fresh encrypted payload.',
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
      'Cannot combine --resume with decryption (resumable decryption of encrypted payloads is not currently supported). Omit --resume, or pass --keep-encrypted to resume raw ciphertext.',
    );
  }
}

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

function parseToggleAction(arg, commandName) {
  const normalized = String(arg).trim().toLowerCase();
  if (!VALID_TOGGLE_ACTIONS.has(normalized)) {
    throw new Error(
      `Invalid ${commandName} action "${arg}". Expected one of: on, off, status.`,
    );
  }
  return normalized;
}

function requireTrimmedValue(value, flagName) {
  const trimmed = String(value).trim();
  if (!trimmed) {
    throw new Error(`Missing value for ${flagName}`);
  }
  return trimmed;
}

function requireNonBlankRawValue(value, flagName) {
  if (!value || !String(value).trim()) {
    throw new Error(`Missing value for ${flagName}`);
  }
  return value;
}

function applyOutOption(value, { parsed, flagName, fromEquals }) {
  if (fromEquals && value.length === 0) {
    throw new Error(`Missing value for ${flagName}`);
  }
  if (value === '-') {
    parsed.stdout = true;
    parsed.out = null;
  } else {
    parsed.out = value;
  }
}

function applyRecipientOption(value, { parsed }) {
  appendRecipients(parsed.recipients, value);
}

function applyPortOption(value, { parsed, cliFlags, flagName }) {
  cliFlags.port = parsePort(value, flagName);
  parsed.port = cliFlags.port;
  parsed.portExplicit = true;
}

const VALUE_OPTION_HANDLERS = new Map([
  [
    '--passphrase',
    {
      apply(value, { parsed, flagName }) {
        if (!value) {
          throw new Error(`Missing value for ${flagName}`);
        }
        parsed.passphrase = value;
      },
    },
  ],
  [
    '--passphrase-env',
    {
      apply(value, { parsed, flagName }) {
        parsed.passphraseEnv = requireTrimmedValue(value, flagName);
      },
    },
  ],
  [
    '--passphrase-file',
    {
      apply(value, { parsed, flagName }) {
        parsed.passphraseFile = requireNonBlankRawValue(value, flagName);
      },
    },
  ],
  [
    '--qr-pin',
    {
      apply(value, { parsed, flagName }) {
        parsed.qrPin = parseQrPin(value, flagName);
        parsed.qr = true;
      },
    },
  ],
  [
    '--qr-expire',
    {
      apply(value, { parsed, flagName }) {
        parsed.qrExpire = parseQrExpire(value, flagName);
        parsed.qr = true;
      },
    },
  ],
  [
    '--qr-max-downloads',
    {
      apply(value, { parsed, flagName }) {
        parsed.qrMaxDownloads = parseQrMaxDownloads(value, flagName);
        parsed.qr = true;
      },
    },
  ],
  [
    '--name',
    {
      apply(value, { parsed, flagName }) {
        parsed.name = requireTrimmedValue(value, flagName);
      },
    },
  ],
  [
    '--exclude',
    {
      apply(value, { parsed }) {
        parsed.exclude.push(value);
      },
    },
  ],
  [
    '--exclude-file',
    {
      apply(value, { parsed, flagName }) {
        parsed.excludeFiles.push(requireNonBlankRawValue(value, flagName));
      },
    },
  ],
  [
    '--concurrency',
    {
      apply(value, { parsed, flagName }) {
        parsed.concurrency = parseConcurrency(value, flagName);
      },
    },
  ],
  [
    '--throttle',
    {
      apply(value, { parsed, flagName }) {
        parsed.throttleBytesPerSec = parseBandwidthRate(value, flagName);
      },
    },
  ],
  ['-o', { allowEquals: false, apply: applyOutOption }],
  ['--out', { apply: applyOutOption }],
  ['--to', { apply: applyRecipientOption }],
  ['--target', { apply: applyRecipientOption }],
  ['--device', { apply: applyRecipientOption }],
  [
    '--host',
    {
      apply(value, { parsed, cliFlags }) {
        cliFlags.host = value;
        parsed.host = cliFlags.host;
      },
    },
  ],
  ['-p', { allowEquals: false, apply: applyPortOption }],
  ['--port', { apply: applyPortOption }],
  [
    '--url',
    {
      apply(value, { parsed, cliFlags }) {
        cliFlags.url = value;
        parsed.url = cliFlags.url;
        parsed.portExplicit = true;
      },
    },
  ],
  [
    '--pin',
    {
      apply(value, { parsed, cliFlags }) {
        cliFlags.pin = value;
        parsed.pin = cliFlags.pin;
      },
    },
  ],
  [
    '--ca-cert',
    {
      apply(value, { parsed, cliFlags, flagName }) {
        const caVal = requireTrimmedValue(value, flagName);
        cliFlags.caCert = caVal;
        parsed.caCert = caVal;
      },
    },
  ],
  [
    '--fingerprint',
    {
      apply(value, { parsed, cliFlags, flagName }) {
        const fpVal = normalizeSha256Fingerprint(value, flagName);
        cliFlags.fingerprint = fpVal;
        parsed.fingerprint = fpVal;
      },
    },
  ],
  [
    '--host-alias',
    {
      apply(value, { parsed, cliFlags, flagName }) {
        const aliasVal = requireTrimmedValue(value, flagName);
        cliFlags.hostAlias = aliasVal;
        parsed.hostAlias = aliasVal;
        parsed.hostAliasExplicit = true;
      },
    },
  ],
  [
    '--remember-as',
    {
      apply(value, { parsed, flagName }) {
        parsed.remember = normalizeHostAlias(
          requireTrimmedValue(value, flagName),
        );
      },
    },
  ],
  [
    '--timeout',
    {
      apply(value, { parsed, flagName }) {
        parsed.timeout = parseTimeoutMs(value, flagName);
      },
    },
  ],
  [
    '--hostname',
    {
      apply(value, { parsed, flagName }) {
        parsed.hostname = requireTrimmedValue(value, flagName);
      },
    },
  ],
  [
    '--sender',
    {
      apply(value, { parsed }) {
        parsed.sender = value;
      },
    },
  ],
  [
    '--platform',
    {
      apply(value, { parsed }) {
        parsed.platform = value;
      },
    },
  ],
]);

function tryParseValueOption(argv, index, parsed, cliFlags) {
  const arg = argv[index];
  const eqIdx = arg.indexOf('=');

  if (eqIdx !== -1) {
    const flagName = arg.slice(0, eqIdx);
    const descriptor = VALUE_OPTION_HANDLERS.get(flagName);
    if (!descriptor || descriptor.allowEquals === false) {
      return { matched: false, nextIndex: index };
    }
    descriptor.apply(arg.slice(eqIdx + 1), {
      parsed,
      cliFlags,
      flagName,
      fromEquals: true,
    });
    return { matched: true, nextIndex: index, flagName };
  }

  const descriptor = VALUE_OPTION_HANDLERS.get(arg);
  if (!descriptor) {
    return { matched: false, nextIndex: index };
  }
  if (index + 1 >= argv.length) {
    throw new Error(`Missing value for ${arg}`);
  }
  descriptor.apply(argv[index + 1], {
    parsed,
    cliFlags,
    flagName: arg,
    fromEquals: false,
  });
  return { matched: true, nextIndex: index + 1, flagName: arg };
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
    '  --resume                    Resume partially uploaded large files or partially downloaded files when possible',
    `  --concurrency <n>           Max parallel downloads for multi-file pulls (default: ${DEFAULT_CONCURRENCY})`,
    '  --throttle <rate>           Cap transfer speed for "send"/"get" (e.g. 500k, 2m, 1g; 0 = unlimited)',
    '  --no-archive-stream         Disable streaming ZIP extraction for folder/--all pulls',
    '  --encrypt                   Encrypt uploaded files or stdin with ABENC2 (AES-256-GCM) before sending',
    '  --decrypt                   Decrypt downloaded ABENC1/ABENC2 payloads (auto-enabled for .abenc files)',
    '  --keep-encrypted            Keep downloaded .abenc files encrypted without decrypting them (for "get"/"watch")',
    '  --passphrase <passphrase>   Passphrase for encrypting/decrypting .abenc files (prefer --passphrase-env/--passphrase-file)',
    '  --passphrase-env <var>      Environment variable name containing the .abenc encryption/decryption passphrase',
    '  --passphrase-file <path>    Read .abenc encryption/decryption passphrase from a file',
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
    encrypt: false,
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
  let invokedCommand = null;
  const explicitFlags = [];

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
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '-v' || arg === '--version') {
      parsed.version = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--notify') {
      parsed.notify = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--no-autostart') {
      parsed.autoStart = false;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--no-context-menu') {
      parsed.contextMenu = false;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--json') {
      parsed.json = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--get') {
      parsed.get = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--stdout') {
      parsed.stdout = true;
      parsed.out = null;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--zip') {
      parsed.zip = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--all') {
      parsed.all = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--overwrite') {
      parsed.overwrite = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--rename') {
      parsed.rename = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--resume') {
      parsed.resume = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--no-archive-stream') {
      parsed.archiveStream = false;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--encrypt') {
      parsed.encrypt = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--decrypt') {
      parsed.decrypt = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--keep-encrypted') {
      parsed.keepEncrypted = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--no-progress') {
      parsed.progress = false;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--qr') {
      parsed.qr = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--qr-single-use') {
      parsed.qrSingleUse = true;
      parsed.qr = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--insecure') {
      cliFlags.insecure = true;
      parsed.insecure = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--default') {
      parsed.setDefault = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--clear') {
      parsed.clearDefault = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '-t' || arg === '--text') {
      explicitFlags.push(arg);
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
      explicitFlags.push('--text');
      const val = arg.slice('--text='.length);
      if (val === '-') {
        parsed.readStdin = true;
      } else {
        parsed.text = val;
      }
      parsed.command = parsed.command || 'clipboard';
      continue;
    }

    if (arg === '--remember') {
      explicitFlags.push('--remember');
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
      explicitFlags.push('--remember');
      const aliasVal = arg.slice('--remember='.length).trim();
      if (!aliasVal) {
        throw new Error('Missing value for --remember');
      }
      parsed.remember = normalizeHostAlias(aliasVal);
      continue;
    }

    const valueOption = tryParseValueOption(argv, i, parsed, cliFlags);
    if (valueOption.matched) {
      explicitFlags.push(valueOption.flagName);
      i = valueOption.nextIndex;
      continue;
    }

    if (arg.startsWith('-') && arg !== '-') {
      throw new Error(`Unknown option: ${arg}`);
    }

    if (!parsed.command && parsed.paths.length === 0 && COMMANDS.has(arg)) {
      const normalizedCommand = COMMAND_ALIASES.get(arg);
      invokedCommand = normalizedCommand;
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
      parsed.contextMenuAction = parseToggleAction(arg, 'context-menu');
      continue;
    }

    if (parsed.command === 'autostart' && parsed.autostartAction === null) {
      parsed.autostartAction = parseToggleAction(arg, 'autostart');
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
      if (!Object.hasOwn(actionMap, normalized)) {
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

  if (
    parsed.command === 'clipboard' &&
    !parsed.get &&
    parsed.text === null &&
    !parsed.readStdin &&
    parsed.paths.length === 0
  ) {
    parsed.get = true;
  }

  if (parsed.command && !parsed.help && !parsed.version) {
    validateParsedCommand(parsed, { invokedCommand, explicitFlags });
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
