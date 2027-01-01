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
const DEFAULT_DIRECT_TIMEOUT_MS = 10000;
const MIN_DIRECT_TIMEOUT_MS = 100;
const MAX_DIRECT_TIMEOUT_MS = 55000;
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
  commandGroups: Object.freeze([
    'Transfer',
    'Clipboard',
    'Discovery & Hosts',
    'Server & Service',
    'System & Shell',
  ]),
  optionGroups: Object.freeze([
    'Connection & TLS',
    'Transfer & Speed',
    'Download & Watch',
    'Upload & QR Share',
    'Encryption (E2EE)',
    'Discovery & Hosts',
    'Clipboard',
    'System & Output',
  ]),
  commands: Object.freeze([
    Object.freeze({
      name: 'send',
      aliases: Object.freeze([]),
      group: 'Transfer',
      description: 'Send files, folders, or stdin to AirBridge',
      positionalType: 'files',
      minPositionals: 0,
      maxPositionals: null,
      usage: Object.freeze([
        'airbridge [send] [options] <file-or-folder...>',
        'airbridge send [options] -',
      ]),
      examples: Object.freeze([
        'airbridge send ./report.pdf ./photos',
        'airbridge send --qr --qr-pin 1234 ./archive.zip',
        'echo "hello" | airbridge send --name note.txt -',
      ]),
      notes: Object.freeze([
        'Piped stdin uploads require an explicit "send" subcommand or "-" target (e.g. "cmd | airbridge send --qr" or "cmd | airbridge - --qr").',
      ]),
    }),
    Object.freeze({
      name: 'ls',
      aliases: Object.freeze([]),
      group: 'Transfer',
      description: 'List shared files and folders',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      usage: Object.freeze(['airbridge ls [options]']),
      examples: Object.freeze([
        'airbridge ls',
        'airbridge ls --host-alias studio --json',
      ]),
    }),
    Object.freeze({
      name: 'get',
      aliases: Object.freeze(['pull']),
      group: 'Transfer',
      description: 'Download shared files or folders',
      positionalType: 'remote',
      minPositionals: 0,
      maxPositionals: null,
      usage: Object.freeze([
        'airbridge get|pull [options] <remote-path|share-url...>',
        'airbridge get|pull --all [--zip] [--out <dir>] [options]',
      ]),
      examples: Object.freeze([
        'airbridge get report.pdf --out ./downloads',
        'airbridge pull --all --zip --out ./backup',
        'airbridge get --stdout notes.txt',
      ]),
    }),
    Object.freeze({
      name: 'watch',
      aliases: Object.freeze(['receive']),
      group: 'Transfer',
      description: 'Watch for incoming shared files and download them',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      usage: Object.freeze(['airbridge watch|receive [--out <dir>] [options]']),
      examples: Object.freeze([
        'airbridge watch --out ./incoming',
        'airbridge receive --rename --notify',
      ]),
    }),
    Object.freeze({
      name: 'wait',
      aliases: Object.freeze([]),
      group: 'Transfer',
      description: 'Wait for a share link download receipt',
      positionalType: 'string',
      minPositionals: 1,
      maxPositionals: 1,
      usage: Object.freeze([
        'airbridge wait [options] <share-link-id-or-token>',
      ]),
      examples: Object.freeze([
        'airbridge wait <share-link-id> --wait-timeout 5m',
        'airbridge wait <share-link-id> --ephemeral --wait-timeout 5m --json',
      ]),
    }),
    Object.freeze({
      name: 'dropbox',
      aliases: Object.freeze([]),
      group: 'Transfer',
      description:
        'Create a Guest Dropbox receive link and print a LAN QR code',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      usage: Object.freeze(['airbridge dropbox [options]']),
      examples: Object.freeze([
        'airbridge dropbox',
        'airbridge dropbox --name "Phone Uploads" --qr-pin 4821 --qr-expire 15m --qr-single-use',
        'airbridge dropbox --qr-pin 1234 --qr-expire 15m --qr-single-use --json',
      ]),
    }),
    Object.freeze({
      name: 'peers',
      aliases: Object.freeze(['devices']),
      group: 'Discovery & Hosts',
      description: 'List connected peer devices',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      usage: Object.freeze(['airbridge peers|devices [options]']),
      examples: Object.freeze([
        'airbridge peers',
        'airbridge devices --host-alias studio --json',
      ]),
      notes: Object.freeze([
        '"airbridge peers" opens a short-lived WebSocket connection to read connected device IDs.',
        'This briefly appears as a room join and requires Node.js 22+ or the "ws" package installed in your CLI environment.',
      ]),
    }),
    Object.freeze({
      name: 'discover',
      aliases: Object.freeze(['scan']),
      group: 'Discovery & Hosts',
      description: 'Discover AirBridge servers on the local network',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      usage: Object.freeze([
        'airbridge discover|scan [--timeout <ms>] [--remember] [--remember-as <alias>] [--json]',
      ]),
      examples: Object.freeze([
        'airbridge discover',
        'airbridge scan --timeout 4000 --remember',
      ]),
    }),
    Object.freeze({
      name: 'hosts',
      aliases: Object.freeze([]),
      group: 'Discovery & Hosts',
      description: 'Manage saved AirBridge host profiles',
      positionalType: 'enum',
      values: Object.freeze(['list', 'add', 'remove', 'default']),
      minPositionals: 0,
      maxPositionals: 3,
      usage: Object.freeze([
        'airbridge hosts list [--json]',
        'airbridge hosts add <alias> <url|--url <url>> [--pin <pin>] [--hostname <name>] [--fingerprint <sha256>] [--ca-cert <path>] [--clear-fingerprint] [--clear-ca-cert] [--default] [--json]',
        'airbridge hosts remove <alias> [--json]',
        'airbridge hosts default [<alias>|--clear] [--json]',
      ]),
      subactions: Object.freeze([
        Object.freeze({
          name: 'list',
          usage: 'airbridge hosts list [--json]',
          description: 'List saved host profiles',
        }),
        Object.freeze({
          name: 'add',
          usage:
            'airbridge hosts add <alias> <url|--url <url>> [--pin <pin>] [--hostname <name>] [--fingerprint <sha256>] [--ca-cert <path>] [--clear-fingerprint] [--clear-ca-cert] [--default] [--json]',
          description: 'Save or update a host profile',
        }),
        Object.freeze({
          name: 'remove',
          usage: 'airbridge hosts remove <alias> [--json]',
          description: 'Remove a saved host profile',
        }),
        Object.freeze({
          name: 'default',
          usage: 'airbridge hosts default [<alias>|--clear] [--json]',
          description: 'Show, set, or clear the default host profile',
        }),
      ]),
      examples: Object.freeze([
        'airbridge hosts list',
        'airbridge hosts add studio http://192.168.1.20:5050 --default',
        'airbridge hosts add office --url https://192.168.1.30:5443 --fingerprint <sha256> --pin 1234',
        'airbridge hosts add office --url https://192.168.1.30:5443 --ca-cert ./airbridge-ca.pem --clear-fingerprint',
        'airbridge hosts add office --url https://192.168.1.30:5443 --clear-ca-cert',
        'airbridge hosts remove studio',
        'airbridge hosts default --clear',
      ]),
    }),
    Object.freeze({
      name: 'clipboard',
      aliases: Object.freeze([]),
      group: 'Clipboard',
      description: 'Push or read synced clipboard text',
      positionalType: 'string',
      minPositionals: 0,
      maxPositionals: 1,
      usage: Object.freeze([
        'airbridge -t <text|-> [options]',
        'airbridge clipboard <text|-> [options]',
        'airbridge clipboard [--get] [options]',
      ]),
      examples: Object.freeze([
        'airbridge clipboard "hello team"',
        'echo "snippet" | airbridge -t -',
        'airbridge clipboard --get',
      ]),
    }),
    Object.freeze({
      name: 'paste',
      aliases: Object.freeze([]),
      group: 'Clipboard',
      description: 'Read latest synced clipboard text',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      usage: Object.freeze(['airbridge paste [options]']),
      examples: Object.freeze([
        'airbridge paste',
        'airbridge paste --host-alias studio --json',
      ]),
    }),
    Object.freeze({
      name: 'start',
      aliases: Object.freeze([]),
      group: 'Server & Service',
      description: 'Start the local AirBridge server',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      usage: Object.freeze(['airbridge start [options]']),
      examples: Object.freeze([
        'airbridge start',
        'airbridge start --port 6060 --json',
      ]),
    }),
    Object.freeze({
      name: 'stop',
      aliases: Object.freeze([]),
      group: 'Server & Service',
      description: 'Stop the local AirBridge server',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      usage: Object.freeze(['airbridge stop [options]']),
      examples: Object.freeze(['airbridge stop', 'airbridge stop --port 6060']),
    }),
    Object.freeze({
      name: 'restart',
      aliases: Object.freeze([]),
      group: 'Server & Service',
      description: 'Restart the local AirBridge server',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      usage: Object.freeze(['airbridge restart [options]']),
      examples: Object.freeze([
        'airbridge restart',
        'airbridge restart --port 6060 --json',
      ]),
    }),
    Object.freeze({
      name: 'status',
      aliases: Object.freeze([]),
      group: 'Server & Service',
      description:
        'Show local or remote AirBridge server status (--host-alias, --url, --host)',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      usage: Object.freeze(['airbridge status [options]']),
      examples: Object.freeze([
        'airbridge status',
        'airbridge status --host-alias studio',
        'airbridge status --url https://192.168.1.20:5443 --ca-cert ./ca.pem',
      ]),
    }),
    Object.freeze({
      name: 'service',
      aliases: Object.freeze([]),
      group: 'Server & Service',
      description: 'Install, uninstall, or inspect the background service',
      positionalType: 'enum',
      values: Object.freeze(['install', 'uninstall', 'port']),
      minPositionals: 1,
      maxPositionals: 1,
      usage: Object.freeze([
        'airbridge service <install|uninstall|port> [--no-context-menu] [--platform <darwin|win32|linux>] [--json]',
      ]),
      subactions: Object.freeze([
        Object.freeze({
          name: 'install',
          usage:
            'airbridge service install [-p <port>] [--no-context-menu] [--platform <os>] [--json]',
          description:
            'Install background service, autostart, and OS context menu',
        }),
        Object.freeze({
          name: 'uninstall',
          usage:
            'airbridge service uninstall [-p <port>] [--no-context-menu] [--platform <os>] [--json]',
          description: 'Stop and remove background service and OS integrations',
        }),
        Object.freeze({
          name: 'port',
          usage:
            'airbridge service port [-p <port>] [--platform <os>] [--json]',
          description: 'Print the configured AirBridge HTTP port',
        }),
      ]),
      examples: Object.freeze([
        'airbridge service install',
        'airbridge service uninstall --no-context-menu',
        'airbridge service port --json',
      ]),
    }),
    Object.freeze({
      name: 'autostart',
      aliases: Object.freeze([]),
      group: 'Server & Service',
      description: 'Manage launch at startup',
      positionalType: 'enum',
      values: Object.freeze(['on', 'off', 'status']),
      minPositionals: 0,
      maxPositionals: 1,
      usage: Object.freeze([
        'airbridge autostart <on|off|status> [--platform <darwin|win32|linux>]',
      ]),
      subactions: Object.freeze([
        Object.freeze({
          name: 'on',
          usage: 'airbridge autostart on [--platform <os>] [--json]',
          description: 'Enable launching AirBridge at system startup',
        }),
        Object.freeze({
          name: 'off',
          usage: 'airbridge autostart off [--platform <os>] [--json]',
          description: 'Disable launching AirBridge at system startup',
        }),
        Object.freeze({
          name: 'status',
          usage: 'airbridge autostart status [--platform <os>] [--json]',
          description: 'Show current launch-at-startup status',
        }),
      ]),
      examples: Object.freeze([
        'airbridge autostart on',
        'airbridge autostart status --json',
      ]),
    }),
    Object.freeze({
      name: 'context-menu',
      aliases: Object.freeze([]),
      group: 'System & Shell',
      description: 'Manage OS file manager context menu integration',
      positionalType: 'enum',
      values: Object.freeze(['on', 'off', 'status']),
      minPositionals: 0,
      maxPositionals: 1,
      usage: Object.freeze([
        'airbridge context-menu <on|off|status> [--platform <darwin|win32|linux>]',
      ]),
      subactions: Object.freeze([
        Object.freeze({
          name: 'on',
          usage: 'airbridge context-menu on [--platform <os>] [--json]',
          description: 'Enable OS file manager context menu integration',
        }),
        Object.freeze({
          name: 'off',
          usage: 'airbridge context-menu off [--platform <os>] [--json]',
          description: 'Disable OS file manager context menu integration',
        }),
        Object.freeze({
          name: 'status',
          usage: 'airbridge context-menu status [--platform <os>] [--json]',
          description: 'Show OS file manager context menu status',
        }),
      ]),
      examples: Object.freeze([
        'airbridge context-menu on',
        'airbridge context-menu status --json',
      ]),
    }),
    Object.freeze({
      name: 'install-context-menu',
      aliases: Object.freeze([]),
      group: 'System & Shell',
      description: 'Install OS file manager context menu integration',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      usage: Object.freeze([
        'airbridge install-context-menu [--platform <darwin|win32|linux>]',
      ]),
      examples: Object.freeze(['airbridge install-context-menu']),
    }),
    Object.freeze({
      name: 'uninstall-context-menu',
      aliases: Object.freeze([]),
      group: 'System & Shell',
      description: 'Remove OS file manager context menu integration',
      positionalType: 'none',
      minPositionals: 0,
      maxPositionals: 0,
      usage: Object.freeze([
        'airbridge uninstall-context-menu [--platform <darwin|win32|linux>]',
      ]),
      examples: Object.freeze(['airbridge uninstall-context-menu']),
    }),
    Object.freeze({
      name: 'completions',
      aliases: Object.freeze([]),
      group: 'System & Shell',
      description: 'Generate shell completion script (bash, zsh, fish)',
      positionalType: 'enum',
      values: SUPPORTED_COMPLETION_SHELLS,
      minPositionals: 1,
      maxPositionals: 1,
      usage: Object.freeze(['airbridge completions <bash|zsh|fish>']),
      subactions: Object.freeze([
        Object.freeze({
          name: 'bash',
          usage: 'airbridge completions bash',
          description: 'Print Bash completion script',
        }),
        Object.freeze({
          name: 'zsh',
          usage: 'airbridge completions zsh',
          description: 'Print Zsh completion script',
        }),
        Object.freeze({
          name: 'fish',
          usage: 'airbridge completions fish',
          description: 'Print Fish completion script',
        }),
      ]),
      examples: Object.freeze([
        'eval "$(airbridge completions bash)"',
        'airbridge completions zsh > ~/.zsh/completions/_airbridge',
        'airbridge completions fish > ~/.config/fish/completions/airbridge.fish',
      ]),
    }),
  ]),
  options: Object.freeze([
    Object.freeze({
      flags: Object.freeze(['-t', '--text']),
      valueType: 'string',
      valueHint: '<text|->',
      repeatable: false,
      group: 'Clipboard',
      commands: Object.freeze(['clipboard']),
      description: 'Push text (or "-" for stdin) to the live clipboard',
    }),
    Object.freeze({
      flags: Object.freeze(['--get']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Clipboard',
      commands: Object.freeze(['clipboard']),
      description: 'Read latest synced clipboard text (with "clipboard")',
    }),
    Object.freeze({
      flags: Object.freeze(['-o', '--out']),
      valueType: 'dir',
      valueHint: '<dir|->',
      repeatable: false,
      group: 'Download & Watch',
      commands: Object.freeze(['get', 'watch']),
      description:
        'Output directory for "get"/"watch" (use "-" with "get" for stdout)',
    }),
    Object.freeze({
      flags: Object.freeze(['--stdout']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Download & Watch',
      commands: Object.freeze(['get']),
      description: 'Write downloaded bytes directly to stdout (same as -o -)',
    }),
    Object.freeze({
      flags: Object.freeze(['--zip']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Download & Watch',
      commands: Object.freeze(['get']),
      description: 'Download folder or --all as a ZIP archive',
    }),
    Object.freeze({
      flags: Object.freeze(['--all']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Download & Watch',
      commands: Object.freeze(['get']),
      description: 'Download all shared files/folders (with "get")',
    }),
    Object.freeze({
      flags: Object.freeze(['--overwrite']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Download & Watch',
      commands: Object.freeze(['get', 'watch']),
      description: 'Overwrite existing local files when downloading',
    }),
    Object.freeze({
      flags: Object.freeze(['--rename']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Download & Watch',
      commands: Object.freeze(['get', 'watch']),
      description:
        'Save colliding downloads as "name (1).ext" instead of failing',
    }),
    Object.freeze({
      flags: Object.freeze(['--resume']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Transfer & Speed',
      commands: Object.freeze(['send', 'get']),
      description:
        'Resume partially uploaded large files or partially downloaded files when possible',
    }),
    Object.freeze({
      flags: Object.freeze(['--concurrency']),
      valueType: 'number',
      valueHint: '<n>',
      repeatable: false,
      group: 'Transfer & Speed',
      commands: Object.freeze(['send', 'get', 'watch']),
      description: `Max parallel downloads or chunk uploads for "get", "send", and "watch" (default: ${DEFAULT_CONCURRENCY})`,
    }),
    Object.freeze({
      flags: Object.freeze(['--throttle']),
      valueType: 'string',
      valueHint: '<rate>',
      repeatable: false,
      group: 'Transfer & Speed',
      commands: Object.freeze(['send', 'get']),
      description:
        'Cap transfer speed for "send"/"get" (e.g. 500k, 2m, 1g; 0 = unlimited)',
    }),
    Object.freeze({
      flags: Object.freeze(['--no-archive-stream']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Download & Watch',
      commands: Object.freeze(['get']),
      description: 'Disable streaming ZIP extraction for folder/--all pulls',
    }),
    Object.freeze({
      flags: Object.freeze(['--encrypt']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Encryption (E2EE)',
      commands: Object.freeze(['send']),
      description:
        'Encrypt uploaded files or stdin with ABENC2 (AES-256-GCM) before sending',
    }),
    Object.freeze({
      flags: Object.freeze(['--decrypt']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Encryption (E2EE)',
      commands: Object.freeze(['get', 'watch']),
      description:
        'Decrypt downloaded ABENC1/ABENC2 payloads (auto-enabled for .abenc files)',
    }),
    Object.freeze({
      flags: Object.freeze(['--keep-encrypted']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Encryption (E2EE)',
      commands: Object.freeze(['get', 'watch']),
      description:
        'Keep downloaded .abenc files encrypted without decrypting them (for "get"/"watch")',
    }),
    Object.freeze({
      flags: Object.freeze(['--passphrase']),
      valueType: 'string',
      valueHint: '<passphrase>',
      repeatable: false,
      group: 'Encryption (E2EE)',
      commands: Object.freeze(['send', 'get', 'watch']),
      description:
        'Passphrase for encrypting/decrypting .abenc files (prefer --passphrase-env or --passphrase-file)',
    }),
    Object.freeze({
      flags: Object.freeze(['--passphrase-env']),
      valueType: 'string',
      valueHint: '<var>',
      repeatable: false,
      group: 'Encryption (E2EE)',
      commands: Object.freeze(['send', 'get', 'watch']),
      description:
        'Environment variable name containing the .abenc encryption/decryption passphrase',
    }),
    Object.freeze({
      flags: Object.freeze(['--passphrase-file']),
      valueType: 'file',
      valueHint: '<path>',
      repeatable: false,
      group: 'Encryption (E2EE)',
      commands: Object.freeze(['send', 'get', 'watch']),
      description: 'Read .abenc encryption/decryption passphrase from a file',
    }),
    Object.freeze({
      flags: Object.freeze(['--to', '--target', '--device']),
      valueType: 'string',
      valueHint: '<ids>',
      repeatable: true,
      group: 'Upload & QR Share',
      commands: Object.freeze(['send']),
      description:
        'Restrict upload to comma-separated device ID(s) (repeatable)',
    }),
    Object.freeze({
      flags: Object.freeze(['--vault']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Upload & QR Share',
      commands: Object.freeze(['send']),
      description:
        'Skip automatic Direct Pipe negotiation and upload directly to Vault',
    }),
    Object.freeze({
      flags: Object.freeze(['--direct-only']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Upload & QR Share',
      commands: Object.freeze(['send']),
      description:
        'Require Direct Pipe zero-disk streaming for a single --to peer (disable Vault fallback)',
    }),
    Object.freeze({
      flags: Object.freeze(['--direct-timeout']),
      valueType: 'number',
      valueHint: '<ms>',
      repeatable: false,
      group: 'Upload & QR Share',
      commands: Object.freeze(['send']),
      description: `Direct Pipe negotiation timeout in milliseconds before Vault fallback or failure (default: ${DEFAULT_DIRECT_TIMEOUT_MS})`,
    }),
    Object.freeze({
      flags: Object.freeze(['--name']),
      valueType: 'string',
      valueHint: '<filename>',
      repeatable: false,
      group: 'Upload & QR Share',
      commands: Object.freeze(['send', 'dropbox']),
      description:
        'Filename for piped stdin uploads or optional label for "dropbox"',
    }),
    Object.freeze({
      flags: Object.freeze(['--exclude']),
      valueType: 'string',
      valueHint: '<pattern>',
      repeatable: true,
      group: 'Upload & QR Share',
      commands: Object.freeze(['send']),
      description: 'Exclude files/folders matching glob pattern (repeatable)',
    }),
    Object.freeze({
      flags: Object.freeze(['--exclude-file']),
      valueType: 'file',
      valueHint: '<path>',
      repeatable: true,
      group: 'Upload & QR Share',
      commands: Object.freeze(['send']),
      description: 'Read exclude glob patterns from file (repeatable)',
    }),
    Object.freeze({
      flags: Object.freeze(['--git']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Upload & QR Share',
      commands: Object.freeze(['send']),
      description: 'Apply nested .gitignore rules when sending folders',
    }),
    Object.freeze({
      flags: Object.freeze(['--follow-symlinks']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Upload & QR Share',
      commands: Object.freeze(['send']),
      description:
        'Follow symlinks whose targets stay within the sent root folder',
    }),
    Object.freeze({
      flags: Object.freeze(['--qr']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Upload & QR Share',
      commands: Object.freeze(['send']),
      description: 'Create a share link and print a LAN QR code after sending',
    }),
    Object.freeze({
      flags: Object.freeze(['--qr-pin']),
      valueType: 'string',
      valueHint: '<4-digit-pin>',
      repeatable: false,
      group: 'Upload & QR Share',
      commands: Object.freeze(['send', 'dropbox']),
      description:
        'Protect the --qr or "dropbox" share link with a 4-digit PIN',
    }),
    Object.freeze({
      flags: Object.freeze(['--qr-expire']),
      valueType: 'enum',
      valueHint: `<${QR_EXPIRE_PRESETS.join('|')}>`,
      values: QR_EXPIRE_PRESETS,
      repeatable: false,
      group: 'Upload & QR Share',
      commands: Object.freeze(['send', 'dropbox']),
      description:
        'Expiry preset for --qr or "dropbox" share link (default: 1h)',
    }),
    Object.freeze({
      flags: Object.freeze(['--qr-max-downloads']),
      valueType: 'number',
      valueHint: `<1-${MAX_QR_DOWNLOADS}>`,
      repeatable: false,
      group: 'Upload & QR Share',
      commands: Object.freeze(['send', 'wait', 'dropbox']),
      description: `Cap total downloads/uploads for --qr/"dropbox" or expected download count for "wait" (1-${MAX_QR_DOWNLOADS})`,
    }),
    Object.freeze({
      flags: Object.freeze(['--qr-single-use']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Upload & QR Share',
      commands: Object.freeze(['send', 'dropbox']),
      description: 'Limit the --qr or "dropbox" share link to a single use',
    }),
    Object.freeze({
      flags: Object.freeze(['--wait']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Upload & QR Share',
      commands: Object.freeze(['send']),
      description: 'Wait for --qr recipient download completion before exiting',
    }),
    Object.freeze({
      flags: Object.freeze(['--wait-timeout']),
      valueType: 'string',
      valueHint: '<duration>',
      repeatable: false,
      group: 'Upload & QR Share',
      commands: Object.freeze(['send', 'wait']),
      description:
        'Maximum wait duration for --wait or "wait" (e.g., 30s, 5m, 1h)',
    }),
    Object.freeze({
      flags: Object.freeze(['--ephemeral']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Upload & QR Share',
      commands: Object.freeze(['send', 'wait']),
      description:
        'Auto-delete uploaded vault files after --qr link exhaustion, expiry, timeout, or revocation',
    }),
    Object.freeze({
      flags: Object.freeze(['--no-progress']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Transfer & Speed',
      commands: Object.freeze(['send', 'get']),
      description: 'Disable live progress bars on stderr',
    }),
    Object.freeze({
      flags: Object.freeze(['--no-verify']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Transfer & Speed',
      commands: Object.freeze(['send', 'get', 'watch']),
      description:
        'Skip SHA-256 content verification for "send", "get", and "watch"',
    }),
    Object.freeze({
      flags: Object.freeze(['--timeout']),
      valueType: 'number',
      valueHint: '<ms>',
      repeatable: false,
      group: 'Discovery & Hosts',
      commands: Object.freeze(['discover']),
      description: `Discovery window in milliseconds for "discover" (default: ${DEFAULT_DISCOVER_TIMEOUT_MS})`,
    }),
    Object.freeze({
      flags: Object.freeze(['--host-alias']),
      valueType: 'string',
      valueHint: '<name>',
      repeatable: false,
      group: 'Discovery & Hosts',
      commands: Object.freeze([
        'send',
        'ls',
        'get',
        'watch',
        'wait',
        'dropbox',
        'peers',
        'clipboard',
        'paste',
        'start',
        'stop',
        'restart',
        'status',
      ]),
      description: 'Target a saved host profile from hosts.json',
    }),
    Object.freeze({
      flags: Object.freeze(['--remember']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Discovery & Hosts',
      commands: Object.freeze([
        'send',
        'ls',
        'get',
        'watch',
        'dropbox',
        'peers',
        'discover',
        'clipboard',
        'paste',
      ]),
      description:
        'Save the remote host profile after a successful command (or --remember=<alias>)',
    }),
    Object.freeze({
      flags: Object.freeze(['--remember-as']),
      valueType: 'string',
      valueHint: '<alias>',
      repeatable: false,
      group: 'Discovery & Hosts',
      commands: Object.freeze([
        'send',
        'ls',
        'get',
        'watch',
        'dropbox',
        'peers',
        'discover',
        'clipboard',
        'paste',
      ]),
      description:
        'Save the remote host profile under an explicit alias after a successful command',
    }),
    Object.freeze({
      flags: Object.freeze(['--hostname']),
      valueType: 'string',
      valueHint: '<name>',
      repeatable: false,
      group: 'Discovery & Hosts',
      commands: Object.freeze(['hosts']),
      description: 'Optional mDNS/LAN hostname when saving a host profile',
    }),
    Object.freeze({
      flags: Object.freeze(['--default']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Discovery & Hosts',
      commands: Object.freeze(['hosts']),
      description: 'Mark a saved host as the default target (with "hosts add")',
    }),
    Object.freeze({
      flags: Object.freeze(['--clear']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Discovery & Hosts',
      commands: Object.freeze(['hosts']),
      description: 'Clear the default saved host (with "hosts default")',
    }),
    Object.freeze({
      flags: Object.freeze(['--host']),
      valueType: 'string',
      valueHint: '<host>',
      repeatable: false,
      group: 'Connection & TLS',
      commands: Object.freeze([
        'send',
        'ls',
        'get',
        'watch',
        'wait',
        'dropbox',
        'peers',
        'hosts',
        'clipboard',
        'paste',
        'start',
        'stop',
        'restart',
        'status',
      ]),
      description:
        'AirBridge server host (default: AIRBRIDGE_HOST or 127.0.0.1)',
    }),
    Object.freeze({
      flags: Object.freeze(['-p', '--port']),
      valueType: 'number',
      valueHint: '<port>',
      repeatable: false,
      group: 'Connection & TLS',
      commands: Object.freeze([
        'send',
        'ls',
        'get',
        'watch',
        'wait',
        'dropbox',
        'peers',
        'hosts',
        'clipboard',
        'paste',
        'start',
        'stop',
        'restart',
        'status',
        'service',
      ]),
      description:
        'AirBridge server port (default: AIRBRIDGE_PORT, PORT, or 5050)',
    }),
    Object.freeze({
      flags: Object.freeze(['--url']),
      valueType: 'string',
      valueHint: '<url>',
      repeatable: false,
      group: 'Connection & TLS',
      commands: Object.freeze([
        'send',
        'ls',
        'get',
        'watch',
        'wait',
        'dropbox',
        'peers',
        'hosts',
        'clipboard',
        'paste',
        'start',
        'stop',
        'restart',
        'status',
      ]),
      description: 'Full AirBridge server base URL (overrides --host/--port)',
    }),
    Object.freeze({
      flags: Object.freeze(['--pin']),
      valueType: 'string',
      valueHint: '<pin>',
      repeatable: false,
      group: 'Connection & TLS',
      commands: Object.freeze([
        'send',
        'ls',
        'get',
        'watch',
        'wait',
        'dropbox',
        'peers',
        'discover',
        'hosts',
        'clipboard',
        'paste',
      ]),
      description:
        'Office Security Room PIN (prefer AIRBRIDGE_PIN env for safety)',
    }),
    Object.freeze({
      flags: Object.freeze(['--ca-cert']),
      valueType: 'file',
      valueHint: '<path>',
      repeatable: false,
      group: 'Connection & TLS',
      commands: Object.freeze([
        'send',
        'ls',
        'get',
        'watch',
        'wait',
        'dropbox',
        'peers',
        'hosts',
        'clipboard',
        'paste',
        'start',
        'stop',
        'restart',
        'status',
      ]),
      description: 'Custom CA or server PEM certificate file for HTTPS hosts',
    }),
    Object.freeze({
      flags: Object.freeze(['--fingerprint']),
      valueType: 'string',
      valueHint: '<sha256>',
      repeatable: false,
      group: 'Connection & TLS',
      commands: Object.freeze([
        'send',
        'ls',
        'get',
        'watch',
        'wait',
        'dropbox',
        'peers',
        'hosts',
        'clipboard',
        'paste',
        'start',
        'stop',
        'restart',
        'status',
      ]),
      description:
        'Expected SHA-256 TLS certificate fingerprint for HTTPS hosts',
    }),
    Object.freeze({
      flags: Object.freeze(['--clear-fingerprint']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Connection & TLS',
      commands: Object.freeze(['hosts']),
      description:
        'Clear a saved TLS certificate fingerprint (with "hosts add")',
    }),
    Object.freeze({
      flags: Object.freeze(['--clear-ca-cert']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Connection & TLS',
      commands: Object.freeze(['hosts']),
      description:
        'Clear a saved custom CA certificate path (with "hosts add")',
    }),
    Object.freeze({
      flags: Object.freeze(['--insecure']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Connection & TLS',
      commands: Object.freeze([
        'send',
        'ls',
        'get',
        'watch',
        'wait',
        'dropbox',
        'peers',
        'hosts',
        'clipboard',
        'paste',
        'start',
        'stop',
        'restart',
        'status',
      ]),
      description: 'Skip TLS certificate verification for HTTPS hosts (unsafe)',
    }),
    Object.freeze({
      flags: Object.freeze(['--sender']),
      valueType: 'string',
      valueHint: '<name>',
      repeatable: false,
      group: 'System & Output',
      commands: Object.freeze(['send', 'get', 'watch', 'clipboard']),
      description: 'Sender display name (default: machine hostname)',
    }),
    Object.freeze({
      flags: Object.freeze(['--notify']),
      valueType: 'boolean',
      repeatable: false,
      group: 'System & Output',
      commands: Object.freeze(['send', 'get', 'watch', 'clipboard']),
      description: 'Show a native desktop notification when done',
    }),
    Object.freeze({
      flags: Object.freeze(['--no-autostart']),
      valueType: 'boolean',
      repeatable: false,
      group: 'Connection & TLS',
      commands: Object.freeze([
        'send',
        'ls',
        'get',
        'watch',
        'wait',
        'dropbox',
        'peers',
        'clipboard',
        'paste',
      ]),
      description: 'Do not auto-start the local AirBridge server',
    }),
    Object.freeze({
      flags: Object.freeze(['--no-context-menu']),
      valueType: 'boolean',
      repeatable: false,
      group: 'System & Output',
      commands: Object.freeze(['service']),
      description:
        'Skip installing or removing OS context menu integration (with "service")',
    }),
    Object.freeze({
      flags: Object.freeze(['--json']),
      valueType: 'boolean',
      repeatable: false,
      group: 'System & Output',
      commands: Object.freeze([
        'send',
        'ls',
        'get',
        'watch',
        'wait',
        'dropbox',
        'peers',
        'discover',
        'hosts',
        'clipboard',
        'paste',
        'start',
        'stop',
        'restart',
        'status',
        'service',
        'autostart',
        'context-menu',
        'install-context-menu',
        'uninstall-context-menu',
      ]),
      description: 'Print JSON output',
    }),
    Object.freeze({
      flags: Object.freeze(['--platform']),
      valueType: 'enum',
      valueHint: '<os>',
      values: Object.freeze(['darwin', 'win32', 'linux']),
      repeatable: false,
      group: 'System & Output',
      commands: Object.freeze([
        'service',
        'autostart',
        'context-menu',
        'install-context-menu',
        'uninstall-context-menu',
      ]),
      description:
        'Override platform for "service", "autostart", and "context-menu" commands (darwin|win32|linux)',
    }),
    Object.freeze({
      flags: Object.freeze(['-h', '--help']),
      valueType: 'boolean',
      repeatable: false,
      group: 'System & Output',
      commands: Object.freeze(['*']),
      description: 'Show help for the CLI or a specific subcommand',
    }),
    Object.freeze({
      flags: Object.freeze(['-v', '--version']),
      valueType: 'boolean',
      repeatable: false,
      group: 'System & Output',
      commands: Object.freeze(['*']),
      description: 'Show CLI version',
    }),
  ]),
  environment: Object.freeze([
    Object.freeze({
      name: 'AIRBRIDGE_URL',
      description: 'Full remote AirBridge server base URL',
      commands: Object.freeze([
        'send',
        'ls',
        'get',
        'watch',
        'wait',
        'dropbox',
        'peers',
        'hosts',
        'clipboard',
        'paste',
        'status',
      ]),
    }),
    Object.freeze({
      name: 'AIRBRIDGE_HOST',
      description: 'AirBridge server hostname or IP address',
      commands: Object.freeze([
        'send',
        'ls',
        'get',
        'watch',
        'wait',
        'dropbox',
        'peers',
        'hosts',
        'clipboard',
        'paste',
        'start',
        'stop',
        'restart',
        'status',
      ]),
    }),
    Object.freeze({
      name: 'AIRBRIDGE_PORT',
      description: 'AirBridge server HTTP port (falls back to PORT)',
      commands: Object.freeze([
        'send',
        'ls',
        'get',
        'watch',
        'wait',
        'dropbox',
        'peers',
        'hosts',
        'clipboard',
        'paste',
        'start',
        'stop',
        'restart',
        'status',
        'service',
      ]),
    }),
    Object.freeze({
      name: 'AIRBRIDGE_PIN',
      description:
        'Office Security Room PIN (avoids exposing PIN in process lists)',
      commands: Object.freeze([
        'send',
        'ls',
        'get',
        'watch',
        'wait',
        'dropbox',
        'peers',
        'hosts',
        'clipboard',
        'paste',
      ]),
    }),
    Object.freeze({
      name: 'AIRBRIDGE_HOST_ALIAS',
      description: 'Saved host profile alias from hosts.json',
      commands: Object.freeze([
        'send',
        'ls',
        'get',
        'watch',
        'wait',
        'dropbox',
        'peers',
        'clipboard',
        'paste',
        'status',
      ]),
    }),
    Object.freeze({
      name: 'AIRBRIDGE_CA_CERT',
      description:
        'Path to custom CA or server PEM certificate file for HTTPS hosts',
      commands: Object.freeze([
        'send',
        'ls',
        'get',
        'watch',
        'wait',
        'dropbox',
        'peers',
        'hosts',
        'clipboard',
        'paste',
        'status',
      ]),
    }),
    Object.freeze({
      name: 'AIRBRIDGE_TLS_FINGERPRINT',
      description:
        'Expected SHA-256 TLS certificate fingerprint for HTTPS hosts',
      commands: Object.freeze([
        'send',
        'ls',
        'get',
        'watch',
        'wait',
        'dropbox',
        'peers',
        'hosts',
        'clipboard',
        'paste',
        'status',
      ]),
    }),
  ]),
  notes: Object.freeze([
    'Run "airbridge <command> --help" for focused usage, options, and examples.',
    'Piped stdin uploads require an explicit "send" subcommand or "-" target (e.g. "cmd | airbridge send --qr" or "cmd | airbridge - --qr").',
    '"airbridge peers" opens a short-lived WebSocket connection to read connected device IDs.',
    'This briefly appears as a room join and requires Node.js 22+ or the "ws" package installed in your CLI environment.',
  ]),
});

const COMMAND_BY_NAME = new Map();
const COMMAND_ALIASES = new Map();
for (const cmd of CLI_SPEC.commands) {
  COMMAND_BY_NAME.set(cmd.name, cmd);
  COMMAND_ALIASES.set(cmd.name, cmd.name);
  for (const alias of cmd.aliases) {
    COMMAND_ALIASES.set(alias, cmd.name);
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
  if (commandName === 'dropbox') {
    return `Unexpected positional argument(s) for "dropbox": ${joined}. "dropbox" does not accept positional arguments (use --name <label> to set an optional dropbox label).`;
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

function formatUnsupportedFlagError(flag, commandName, optionSpec) {
  if (commandName === 'watch' && flag === '--throttle') {
    return 'Cannot use --throttle with "watch". Use "airbridge get --throttle <rate>" for rate-limited downloads.';
  }
  const supported = Array.isArray(optionSpec.commands)
    ? optionSpec.commands.filter((cmd) => cmd !== '*')
    : [];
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

  if (activeCommand === 'wait') {
    if (parsed.paths.length === 0 || !String(parsed.paths[0]).trim()) {
      throw new Error(
        'Missing share link ID or token for "wait". Usage: airbridge wait [options] <share-link-id-or-token>.',
      );
    }
    if (parsed.paths.length > 1) {
      throw new Error(
        `Unexpected positional argument(s) for "wait": ${parsed.paths.slice(1).join(', ')}. Usage: airbridge wait [options] <share-link-id-or-token>.`,
      );
    }
    return;
  }

  const commandSpec = COMMAND_BY_NAME.get(activeCommand);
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

  const commandSpec = COMMAND_BY_NAME.get(activeCommand);
  if (commandSpec) {
    const seenFlags = new Set();
    for (const flag of explicitFlags) {
      if (seenFlags.has(flag)) continue;
      seenFlags.add(flag);
      const optionSpec = FLAG_TO_OPTION.get(flag);
      if (!optionSpec) continue;
      const allowedCommands = Array.isArray(optionSpec.commands)
        ? optionSpec.commands
        : [];
      if (
        !allowedCommands.includes('*') &&
        !allowedCommands.includes(activeCommand)
      ) {
        throw new Error(
          formatUnsupportedFlagError(flag, activeCommand, optionSpec),
        );
      }
    }
  }

  if (parsed.command === 'watch' && parsed.stdout) {
    throw new Error(
      'Cannot use -o - / --out - (stdout) with "watch". Use --out <dir> to set the download directory, or "airbridge get --stdout <file>" to stream a file to stdout.',
    );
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

  if (parsed.command === 'send' || parsed.command === 'dropbox') {
    if (
      parsed.qrSingleUse &&
      parsed.qrMaxDownloads !== null &&
      parsed.qrMaxDownloads !== 1
    ) {
      throw new Error(
        `Cannot combine --qr-single-use with --qr-max-downloads ${parsed.qrMaxDownloads} (use --qr-single-use alone or --qr-max-downloads 1).`,
      );
    }
  }

  if (parsed.command === 'send') {
    if (parsed.wait && !parsed.qr) {
      throw new Error('--wait requires --qr.');
    }

    if (parsed.wait && parsed.json) {
      throw new Error(
        'Cannot combine --wait with --json on "send" (JSON output cannot emit the share URL before waiting completes). Run "airbridge send --qr --json" to create the share link, then "airbridge wait <id> --json" to wait for download completion.',
      );
    }

    if (parsed.waitTimeoutMs !== null && !parsed.qr) {
      throw new Error('--wait-timeout requires --qr.');
    }

    if (parsed.waitTimeoutMs !== null && !parsed.wait) {
      throw new Error('--wait-timeout requires --wait.');
    }

    if (parsed.ephemeral && !parsed.qr) {
      throw new Error('--ephemeral requires --qr.');
    }

    if (
      parsed.ephemeral &&
      !parsed.qrSingleUse &&
      parsed.qrMaxDownloads === null
    ) {
      parsed.qrSingleUse = true;
    }

    if (parsed.vault && parsed.directOnly) {
      throw new Error('Cannot combine --vault with --direct-only.');
    }

    if (parsed.directOnly) {
      if (parsed.qr) {
        throw new Error('Cannot combine --direct-only with --qr.');
      }
      if (parsed.wait) {
        throw new Error('Cannot combine --direct-only with --wait.');
      }
      if (parsed.ephemeral) {
        throw new Error('Cannot combine --direct-only with --ephemeral.');
      }
      if (parsed.resume) {
        throw new Error('Cannot combine --direct-only with --resume.');
      }
      if (!Array.isArray(parsed.recipients) || parsed.recipients.length === 0) {
        throw new Error(
          '--direct-only requires a single --to <deviceId> recipient.',
        );
      }
      if (parsed.recipients.length > 1) {
        throw new Error(
          'Cannot combine --direct-only with multiple --to recipients.',
        );
      }
    }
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

  if (parsed.cliFlags.fingerprint !== null && parsed.clearFingerprint) {
    throw new Error('Cannot combine --fingerprint with --clear-fingerprint.');
  }

  if (parsed.cliFlags.caCert !== null && parsed.clearCaCert) {
    throw new Error('Cannot combine --ca-cert with --clear-ca-cert.');
  }

  if (
    parsed.command === 'hosts' &&
    (parsed.hostsAction || 'list') !== 'add' &&
    (parsed.clearFingerprint || parsed.clearCaCert)
  ) {
    const flag = parsed.clearFingerprint
      ? '--clear-fingerprint'
      : '--clear-ca-cert';
    throw new Error(`${flag} is only supported with "hosts add".`);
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

function parseWaitTimeoutDuration(value, flagName) {
  const trimmed = String(value).trim();
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid duration for ${flagName}: ${value} (expected e.g. 500ms, 5s, 2m, 1h)`,
    );
  }
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multipliers = {
    ms: 1,
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
  };
  const ms = Math.round(amount * multipliers[unit]);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error(
      `Invalid duration for ${flagName}: ${value} (must be greater than 0)`,
    );
  }
  return { raw: trimmed, ms };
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

function parseDirectTimeoutMs(value, flagName) {
  const trimmed = String(value).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid timeout for ${flagName}: ${value} (expected integer ${MIN_DIRECT_TIMEOUT_MS}-${MAX_DIRECT_TIMEOUT_MS} ms)`,
    );
  }
  const num = Number(trimmed);
  if (
    !Number.isInteger(num) ||
    num < MIN_DIRECT_TIMEOUT_MS ||
    num > MAX_DIRECT_TIMEOUT_MS
  ) {
    throw new Error(
      `Invalid timeout for ${flagName}: ${value} (expected integer ${MIN_DIRECT_TIMEOUT_MS}-${MAX_DIRECT_TIMEOUT_MS} ms)`,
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
    '--wait-timeout',
    {
      apply(value, { parsed, flagName }) {
        const duration = parseWaitTimeoutDuration(value, flagName);
        parsed.waitTimeout = duration.raw;
        parsed.waitTimeoutMs = duration.ms;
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
    '--direct-timeout',
    {
      apply(value, { parsed, flagName }) {
        parsed.directTimeoutMs = parseDirectTimeoutMs(value, flagName);
      },
    },
  ],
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

const HELP_OPTION_COL_WIDTH = 30;

function formatOptionLine(opt) {
  const flagsPart = opt.flags.join(', ');
  const label = opt.valueHint ? `${flagsPart} ${opt.valueHint}` : flagsPart;
  const prefix = `  ${label}`;
  if (prefix.length >= HELP_OPTION_COL_WIDTH) {
    return [prefix, `${' '.repeat(HELP_OPTION_COL_WIDTH)}${opt.description}`];
  }
  return [`${prefix.padEnd(HELP_OPTION_COL_WIDTH)}${opt.description}`];
}

function formatEnvLine(envEntry) {
  const prefix = `  ${envEntry.name}`;
  return `${prefix.padEnd(HELP_OPTION_COL_WIDTH)}${envEntry.description}`;
}

function normalizeHelpAction(action) {
  if (typeof action !== 'string') return null;
  const normalized = action.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === 'enable' || normalized === 'install') return 'on';
  if (normalized === 'disable' || normalized === 'uninstall') return 'off';
  if (normalized === 'ls') return 'list';
  if (normalized === 'rm' || normalized === 'delete') return 'remove';
  return normalized;
}

function resolveCommandSpec(commandName) {
  if (typeof commandName !== 'string') return null;
  const trimmed = commandName.trim().toLowerCase();
  if (!trimmed) return null;
  const canonical = COMMAND_ALIASES.get(trimmed);
  if (!canonical) return null;
  return COMMAND_BY_NAME.get(canonical) || null;
}

function getOptionsForCommand(commandName) {
  return CLI_SPEC.options.filter((opt) => {
    if (!Array.isArray(opt.commands)) return false;
    return opt.commands.includes('*') || opt.commands.includes(commandName);
  });
}

function renderGroupedOptions(options) {
  const lines = [];
  const grouped = new Map();
  for (const group of CLI_SPEC.optionGroups) {
    grouped.set(group, []);
  }
  for (const opt of options) {
    const groupName = opt.group || 'General';
    if (!grouped.has(groupName)) {
      grouped.set(groupName, []);
    }
    grouped.get(groupName).push(opt);
  }

  let first = true;
  for (const [groupName, groupOpts] of grouped.entries()) {
    if (groupOpts.length === 0) continue;
    if (!first) lines.push('');
    first = false;
    lines.push(` ${groupName}:`);
    for (const opt of groupOpts) {
      lines.push(...formatOptionLine(opt));
    }
  }
  return lines;
}

function renderGlobalHelp() {
  const lines = ['Usage:'];
  const groupedCommands = new Map();
  for (const group of CLI_SPEC.commandGroups) {
    groupedCommands.set(group, []);
  }
  for (const cmd of CLI_SPEC.commands) {
    const groupName = cmd.group || 'Commands';
    if (!groupedCommands.has(groupName)) {
      groupedCommands.set(groupName, []);
    }
    groupedCommands.get(groupName).push(cmd);
  }

  let firstGroup = true;
  for (const [groupName, cmds] of groupedCommands.entries()) {
    if (cmds.length === 0) continue;
    if (!firstGroup) lines.push('');
    firstGroup = false;
    lines.push(` ${groupName}:`);
    for (const cmd of cmds) {
      for (const usageLine of cmd.usage || []) {
        lines.push(`  ${usageLine}`);
      }
    }
  }

  lines.push('', 'Options:');
  lines.push(...renderGroupedOptions(CLI_SPEC.options));

  lines.push('', 'Environment:');
  for (const envEntry of CLI_SPEC.environment) {
    lines.push(formatEnvLine(envEntry));
  }

  lines.push('', 'Notes:');
  for (const note of CLI_SPEC.notes) {
    lines.push(`  ${note}`);
  }

  return lines.join('\n');
}

function renderCommandHelp(cmd, rawAction = null) {
  const lines = [];
  const aliasSuffix =
    Array.isArray(cmd.aliases) && cmd.aliases.length > 0
      ? ` (aliases: ${cmd.aliases.join(', ')})`
      : '';
  lines.push(
    `${CLI_SPEC.program} ${cmd.name}${aliasSuffix} - ${cmd.description}`,
  );

  const matchedSubaction =
    Array.isArray(cmd.subactions) && rawAction
      ? cmd.subactions.find(
          (sub) =>
            sub.name === rawAction ||
            sub.name === normalizeHelpAction(rawAction),
        )
      : null;

  lines.push('', 'Usage:');
  if (matchedSubaction) {
    lines.push(`  ${matchedSubaction.usage}`);
  } else {
    for (const usageLine of cmd.usage || []) {
      lines.push(`  ${usageLine}`);
    }
  }

  if (Array.isArray(cmd.subactions) && cmd.subactions.length > 0) {
    lines.push('', 'Actions:');
    const subactionsToShow = matchedSubaction
      ? [matchedSubaction]
      : cmd.subactions;
    for (const sub of subactionsToShow) {
      lines.push(`  ${sub.name} - ${sub.description}`);
      lines.push(`    ${sub.usage}`);
    }
  }

  const commandOptions = getOptionsForCommand(cmd.name);
  if (commandOptions.length > 0) {
    lines.push('', 'Options:');
    if (commandOptions.length > 10) {
      lines.push(...renderGroupedOptions(commandOptions));
    } else {
      for (const opt of commandOptions) {
        lines.push(...formatOptionLine(opt));
      }
    }
  }

  const envEntries = CLI_SPEC.environment.filter(
    (entry) =>
      Array.isArray(entry.commands) && entry.commands.includes(cmd.name),
  );
  if (envEntries.length > 0) {
    lines.push('', 'Environment:');
    for (const envEntry of envEntries) {
      lines.push(formatEnvLine(envEntry));
    }
  }

  if (Array.isArray(cmd.examples) && cmd.examples.length > 0) {
    lines.push('', 'Examples:');
    for (const example of cmd.examples) {
      lines.push(`  ${example}`);
    }
  }

  if (Array.isArray(cmd.notes) && cmd.notes.length > 0) {
    lines.push('', 'Notes:');
    for (const note of cmd.notes) {
      lines.push(`  ${note}`);
    }
  }

  return lines.join('\n');
}

function getHelpText(commandOrOptions = null, options = {}) {
  let command = null;
  let action = null;

  if (commandOrOptions && typeof commandOrOptions === 'object') {
    command = commandOrOptions.command || null;
    action = commandOrOptions.action || null;
  } else {
    command = commandOrOptions;
    action =
      options && typeof options === 'object' ? options.action || null : null;
  }

  const cmdSpec = resolveCommandSpec(command);
  if (cmdSpec) {
    return renderCommandHelp(cmdSpec, action);
  }
  return renderGlobalHelp();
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
    clearFingerprint: false,
    clearCaCert: false,
    insecure: false,
  };

  const defaultPort = envPort ?? legacyPort ?? DEFAULT_PORT;

  const parsed = {
    command: null,
    invokedCommand: null,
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
    noVerify: false,
    name: null,
    exclude: [],
    excludeFiles: [],
    git: false,
    followSymlinks: false,
    qr: false,
    qrPin: null,
    qrExpire: '1h',
    qrMaxDownloads: null,
    qrSingleUse: false,
    wait: false,
    waitTimeout: null,
    waitTimeoutMs: null,
    ephemeral: false,
    recipients: [],
    vault: false,
    directOnly: false,
    directTimeoutMs: null,
    host: envHost || DEFAULT_HOST,
    port: defaultPort,
    portExplicit: envPort !== null || hasLegacyPort,
    url: envUrl,
    pin: envPin,
    caCert: envCaCert,
    fingerprint: envFingerprint,
    clearFingerprint: false,
    clearCaCert: false,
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

    if (arg === '--no-verify') {
      parsed.noVerify = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--git') {
      parsed.git = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--follow-symlinks') {
      parsed.followSymlinks = true;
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

    if (arg === '--wait') {
      parsed.wait = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--ephemeral') {
      parsed.ephemeral = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--vault') {
      parsed.vault = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--direct-only') {
      parsed.directOnly = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--insecure') {
      cliFlags.insecure = true;
      parsed.insecure = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--clear-fingerprint') {
      cliFlags.clearFingerprint = true;
      parsed.clearFingerprint = true;
      explicitFlags.push(arg);
      continue;
    }

    if (arg === '--clear-ca-cert') {
      cliFlags.clearCaCert = true;
      parsed.clearCaCert = true;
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
      parsed.invokedCommand = normalizedCommand;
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
