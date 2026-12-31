'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const argsModule = require('../lib/args');
const { CLI_SPEC, parseArgs } = argsModule;
const { runCli } = require('../airbridge');

const VALID_SHA256 = 'a'.repeat(64);
const EXPECTED_SHA256 = `${'AA:'.repeat(31)}AA`;

describe('bin/lib/args.js consolidated option parsing and action validation', () => {
  it('preserves public module exports', () => {
    assert.deepEqual(Object.keys(argsModule).sort(), [
      'CLI_SPEC',
      'SUPPORTED_COMPLETION_SHELLS',
      'getHelpText',
      'parseArgs',
    ]);
  });

  it('parses space-separated and equals-syntax forms identically for standard value options', () => {
    const spaceArgs = parseArgs(
      [
        'send',
        '--passphrase',
        '  secret pass  ',
        '--qr-pin',
        '1234',
        '--qr-expire',
        '24h',
        '--qr-max-downloads',
        '5',
        '--name',
        '  report.txt  ',
        '--exclude',
        '*.tmp',
        '--exclude-file',
        '  /tmp/.ignore  ',
        '--concurrency',
        '8',
        '--throttle',
        '2m',
        '--to',
        'dev-a,dev-b',
        '--target',
        'dev-c',
        '--device',
        'dev-d',
        '--host',
        '192.168.1.10',
        '--port',
        '8080',
        '--pin',
        '9999',
        '--ca-cert',
        '  /tmp/ca.pem  ',
        '--fingerprint',
        VALID_SHA256,
        '--host-alias',
        '  office  ',
        '--remember-as',
        '  studio  ',
        '--sender',
        'Alice',
        '-',
      ],
      {},
    );

    const equalsArgs = parseArgs(
      [
        'send',
        '--passphrase=  secret pass  ',
        '--qr-pin=1234',
        '--qr-expire=24h',
        '--qr-max-downloads=5',
        '--name=  report.txt  ',
        '--exclude=*.tmp',
        '--exclude-file=  /tmp/.ignore  ',
        '--concurrency=8',
        '--throttle=2m',
        '--to=dev-a,dev-b',
        '--target=dev-c',
        '--device=dev-d',
        '--host=192.168.1.10',
        '--port=8080',
        '--pin=9999',
        '--ca-cert=  /tmp/ca.pem  ',
        `--fingerprint=${VALID_SHA256}`,
        '--host-alias=  office  ',
        '--remember-as=  studio  ',
        '--sender=Alice',
        '-',
      ],
      {},
    );

    assert.deepEqual(equalsArgs, spaceArgs);
    assert.equal(spaceArgs.passphrase, '  secret pass  ');
    assert.equal(spaceArgs.qr, true);
    assert.equal(spaceArgs.qrPin, '1234');
    assert.equal(spaceArgs.qrExpire, '24h');
    assert.equal(spaceArgs.qrMaxDownloads, 5);
    assert.equal(spaceArgs.name, 'report.txt');
    assert.deepEqual(spaceArgs.exclude, ['*.tmp']);
    assert.deepEqual(spaceArgs.excludeFiles, ['  /tmp/.ignore  ']);
    assert.equal(spaceArgs.concurrency, 8);
    assert.equal(spaceArgs.throttleBytesPerSec, 2 * 1024 * 1024);
    assert.deepEqual(spaceArgs.recipients, [
      'dev-a',
      'dev-b',
      'dev-c',
      'dev-d',
    ]);
    assert.equal(spaceArgs.host, '192.168.1.10');
    assert.equal(spaceArgs.port, 8080);
    assert.equal(spaceArgs.portExplicit, true);
    assert.equal(spaceArgs.pin, '9999');
    assert.equal(spaceArgs.caCert, '/tmp/ca.pem');
    assert.equal(spaceArgs.fingerprint, EXPECTED_SHA256);
    assert.equal(spaceArgs.hostAlias, 'office');
    assert.equal(spaceArgs.hostAliasExplicit, true);
    assert.equal(spaceArgs.remember, 'studio');
    assert.equal(spaceArgs.sender, 'Alice');

    const timeoutSpace = parseArgs(['discover', '--timeout', '4500'], {});
    const timeoutEquals = parseArgs(['discover', '--timeout=4500'], {});
    assert.deepEqual(timeoutEquals, timeoutSpace);
    assert.equal(timeoutSpace.timeout, 4500);

    const hostnameSpace = parseArgs(
      [
        'hosts',
        'add',
        'studio',
        '--url',
        'http://192.168.1.20:5050',
        '--hostname',
        '  my-host.local  ',
      ],
      {},
    );
    const hostnameEquals = parseArgs(
      [
        'hosts',
        'add',
        'studio',
        '--url=http://192.168.1.20:5050',
        '--hostname=  my-host.local  ',
      ],
      {},
    );
    assert.deepEqual(hostnameEquals, hostnameSpace);
    assert.equal(hostnameSpace.hostname, 'my-host.local');

    const platformSpace = parseArgs(
      ['service', 'port', '--platform', 'linux'],
      {},
    );
    const platformEquals = parseArgs(
      ['service', 'port', '--platform=linux'],
      {},
    );
    assert.deepEqual(platformEquals, platformSpace);
    assert.equal(platformSpace.platform, 'linux');
  });

  it('parses --passphrase-env, --passphrase-file, --url, and --out in both forms', () => {
    const envSpace = parseArgs(
      ['get', '--passphrase-env', '  MY_PASS  ', 'file.abenc'],
      {},
    );
    const envEquals = parseArgs(
      ['get', '--passphrase-env=  MY_PASS  ', 'file.abenc'],
      {},
    );
    assert.equal(envSpace.passphraseEnv, 'MY_PASS');
    assert.deepEqual(envEquals, envSpace);

    const fileSpace = parseArgs(
      ['get', '--passphrase-file', '  /tmp/pass.txt  ', 'file.abenc'],
      {},
    );
    const fileEquals = parseArgs(
      ['get', '--passphrase-file=  /tmp/pass.txt  ', 'file.abenc'],
      {},
    );
    assert.equal(fileSpace.passphraseFile, '  /tmp/pass.txt  ');
    assert.deepEqual(fileEquals, fileSpace);

    const urlSpace = parseArgs(
      ['ls', '--url', 'https://files.example.com:8443'],
      {},
    );
    const urlEquals = parseArgs(
      ['ls', '--url=https://files.example.com:8443'],
      {},
    );
    assert.equal(urlSpace.baseUrl, 'https://files.example.com:8443');
    assert.equal(urlSpace.port, 8443);
    assert.equal(urlSpace.portExplicit, true);
    assert.deepEqual(urlEquals, urlSpace);

    const outSpace = parseArgs(['get', '--out', '/tmp/downloads', 'a.txt'], {});
    const outEquals = parseArgs(['get', '--out=/tmp/downloads', 'a.txt'], {});
    const outShort = parseArgs(['get', '-o', '/tmp/downloads', 'a.txt'], {});
    assert.equal(outSpace.out, '/tmp/downloads');
    assert.deepEqual(outEquals, outSpace);
    assert.deepEqual(outShort, outSpace);

    const outStdoutShort = parseArgs(['get', '-o', '-', 'a.txt'], {});
    const outStdoutEquals = parseArgs(['get', '--out=-', 'a.txt'], {});
    assert.equal(outStdoutShort.stdout, true);
    assert.equal(outStdoutShort.out, null);
    assert.deepEqual(outStdoutEquals, outStdoutShort);
  });

  it('preserves per-flag empty and whitespace-only value rules', () => {
    // --passphrase does not trim; whitespace-only is allowed, empty string is rejected
    const wsPass = parseArgs(['get', '--passphrase', '   ', 'a.abenc'], {});
    assert.equal(wsPass.passphrase, '   ');
    const wsPassEq = parseArgs(['get', '--passphrase=   ', 'a.abenc'], {});
    assert.equal(wsPassEq.passphrase, '   ');

    assert.throws(() => parseArgs(['get', '--passphrase', '', 'a.abenc'], {}), {
      message: 'Missing value for --passphrase',
    });
    assert.throws(() => parseArgs(['get', '--passphrase=', 'a.abenc'], {}), {
      message: 'Missing value for --passphrase',
    });

    // Blank values rejected for trimmed and non-blank-raw options
    const rejectBlankCases = [
      { flag: '--passphrase-env', prefix: ['send'], suffix: ['-'] },
      { flag: '--passphrase-file', prefix: ['send'], suffix: ['-'] },
      { flag: '--name', prefix: ['send'], suffix: ['-'] },
      { flag: '--exclude-file', prefix: ['send'], suffix: ['-'] },
      { flag: '--ca-cert', prefix: ['send'], suffix: ['-'] },
      { flag: '--host-alias', prefix: ['send'], suffix: ['-'] },
      { flag: '--remember-as', prefix: ['send'], suffix: ['-'] },
      { flag: '--hostname', prefix: ['hosts', 'add', 'studio'], suffix: [] },
    ];
    for (const { flag, prefix, suffix } of rejectBlankCases) {
      assert.throws(() => parseArgs([...prefix, flag, '   ', ...suffix], {}), {
        message: `Missing value for ${flag}`,
      });
      assert.throws(
        () => parseArgs([...prefix, `${flag}=   `, ...suffix], {}),
        {
          message: `Missing value for ${flag}`,
        },
      );
      assert.throws(() => parseArgs([...prefix, `${flag}=`, ...suffix], {}), {
        message: `Missing value for ${flag}`,
      });
    }

    // --out= rejects empty string
    assert.throws(() => parseArgs(['get', '--out=', 'a.txt'], {}), {
      message: 'Missing value for --out',
    });
  });

  it('preserves exact alias names in errors and rejects equals syntax on short flags -o and -p', () => {
    assert.throws(() => parseArgs(['get', '-o'], {}), {
      message: 'Missing value for -o',
    });
    assert.throws(() => parseArgs(['get', '--out'], {}), {
      message: 'Missing value for --out',
    });
    assert.throws(() => parseArgs(['get', '-o=/tmp/out', 'a.txt'], {}), {
      message: 'Unknown option: -o=/tmp/out',
    });

    assert.throws(() => parseArgs(['ls', '-p'], {}), {
      message: 'Missing value for -p',
    });
    assert.throws(() => parseArgs(['ls', '--port'], {}), {
      message: 'Missing value for --port',
    });
    assert.throws(() => parseArgs(['ls', '-p', 'notaport'], {}), {
      message: 'Invalid port for -p: notaport',
    });
    assert.throws(() => parseArgs(['ls', '--port', 'notaport'], {}), {
      message: 'Invalid port for --port: notaport',
    });
    assert.throws(() => parseArgs(['ls', '--port=notaport'], {}), {
      message: 'Invalid port for --port: notaport',
    });
    assert.throws(() => parseArgs(['ls', '-p=8080'], {}), {
      message: 'Unknown option: -p=8080',
    });

    for (const alias of ['--to', '--target', '--device']) {
      assert.throws(() => parseArgs(['send', alias], {}), {
        message: `Missing value for ${alias}`,
      });
    }
  });

  it('preserves special lookahead behavior for -t/--text and --remember', () => {
    const bareText = parseArgs(['-t'], {});
    assert.equal(bareText.command, 'clipboard');
    assert.equal(bareText.readStdin, true);

    const textEq = parseArgs(['--text=hello world'], {});
    assert.equal(textEq.command, 'clipboard');
    assert.equal(textEq.text, 'hello world');

    const rememberBare = parseArgs(['ls', '--remember'], {});
    assert.equal(rememberBare.remember, true);

    const rememberLookahead = parseArgs(['ls', '--remember', 'desk'], {});
    assert.equal(rememberLookahead.remember, 'desk');

    const rememberEq = parseArgs(['ls', '--remember=desk'], {});
    assert.equal(rememberEq.remember, 'desk');

    assert.throws(() => parseArgs(['ls', '--remember='], {}), {
      message: 'Missing value for --remember',
    });
  });

  it('validates all 7 toggle actions and error messages for context-menu and autostart', () => {
    const validActions = [
      'on',
      'enable',
      'install',
      'off',
      'disable',
      'uninstall',
      'status',
    ];

    for (const action of validActions) {
      const upperPadded = `  ${action.toUpperCase()}  `;
      const cm = parseArgs(['context-menu', upperPadded], {});
      assert.equal(cm.command, 'context-menu');
      assert.equal(cm.contextMenuAction, action);

      const auto = parseArgs(['autostart', upperPadded], {});
      assert.equal(auto.command, 'autostart');
      assert.equal(auto.autostartAction, action);
    }

    assert.throws(() => parseArgs(['context-menu', 'bogus'], {}), {
      message:
        'Invalid context-menu action "bogus". Expected one of: on, off, status.',
    });

    assert.throws(() => parseArgs(['autostart', 'bogus'], {}), {
      message:
        'Invalid autostart action "bogus". Expected one of: on, off, status.',
    });
  });

  it('declares positional bounds and allowed commands for every option and command in CLI_SPEC', () => {
    const knownCommands = new Set(CLI_SPEC.commands.map((cmd) => cmd.name));
    for (const cmd of CLI_SPEC.commands) {
      assert.equal(typeof cmd.minPositionals, 'number');
      assert.ok(
        cmd.maxPositionals === null || typeof cmd.maxPositionals === 'number',
      );
    }

    for (const opt of CLI_SPEC.options) {
      assert.equal(typeof opt.group, 'string');
      assert.ok(opt.group.length > 0);
      assert.ok(Array.isArray(opt.commands) && opt.commands.length > 0);
      for (const cmdName of opt.commands) {
        assert.ok(
          cmdName === '*' || knownCommands.has(cmdName),
          `Unknown command "${cmdName}" on option "${opt.flags.join(', ')}"`,
        );
      }
    }
  });

  it('rejects unexpected positional arguments across all zero-argument commands with recovery hints', () => {
    for (const cmd of ['status', 'start', 'stop', 'restart']) {
      assert.throws(
        () => parseArgs([cmd, 'studio'], {}),
        (err) => {
          assert.match(err.message, new RegExp(`"${cmd}"`));
          assert.match(err.message, /studio/);
          assert.match(err.message, /--host-alias studio/);
          assert.match(err.message, /--url/);
          return true;
        },
      );
    }

    assert.throws(
      () => parseArgs(['ls', 'subfolder'], {}),
      /Unexpected positional argument.*ls.*subfolder/i,
    );
    assert.throws(
      () => parseArgs(['peers', 'extra'], {}),
      /Unexpected positional argument.*peers.*extra/i,
    );
    assert.throws(
      () => parseArgs(['devices', 'extra'], {}),
      /Unexpected positional argument.*peers.*extra/i,
    );
    assert.throws(
      () => parseArgs(['discover', 'extra'], {}),
      /Unexpected positional argument.*discover.*--timeout/i,
    );
    assert.throws(
      () => parseArgs(['scan', 'extra'], {}),
      /Unexpected positional argument.*discover.*--timeout/i,
    );
    assert.throws(
      () => parseArgs(['watch', 'extra'], {}),
      /Unexpected positional argument.*watch.*--out/i,
    );
    assert.throws(
      () => parseArgs(['paste', 'extra'], {}),
      /Unexpected positional argument.*paste.*extra/i,
    );
    assert.throws(
      () => parseArgs(['install-context-menu', 'extra'], {}),
      /Unexpected positional argument.*install-context-menu.*--platform/i,
    );
    assert.throws(
      () => parseArgs(['uninstall-context-menu', 'extra'], {}),
      /Unexpected positional argument.*uninstall-context-menu.*--platform/i,
    );
  });

  it('rejects extra positional arguments on bounded-arity commands including clipboard and hosts', () => {
    assert.throws(
      () => parseArgs(['clipboard', 'hello', 'world'], {}),
      (err) => {
        assert.match(err.message, /clipboard/);
        assert.match(err.message, /world/);
        assert.match(err.message, /quotes/i);
        assert.match(err.message, /stdin/i);
        return true;
      },
    );
    assert.throws(
      () => parseArgs(['-t', 'hello', 'world'], {}),
      /clipboard.*quotes.*stdin/i,
    );
    assert.throws(
      () => parseArgs(['service', 'install', 'extra'], {}),
      /Unexpected argument "extra" for service/,
    );
    assert.throws(
      () => parseArgs(['completions', 'bash', 'extra'], {}),
      /Unexpected argument "extra" for completions/,
    );
    assert.throws(
      () => parseArgs(['autostart', 'on', 'extra'], {}),
      /Unexpected argument "extra" for autostart/,
    );
    assert.throws(
      () => parseArgs(['context-menu', 'status', 'extra'], {}),
      /Unexpected argument "extra" for context-menu/,
    );
    assert.throws(
      () => parseArgs(['hosts', 'list', 'extra'], {}),
      /Unexpected positional argument.*hosts list.*extra/i,
    );
    assert.throws(
      () => parseArgs(['hosts', 'remove', 'studio', 'extra'], {}),
      /Unexpected positional argument.*hosts remove.*extra/i,
    );
    assert.throws(
      () => parseArgs(['hosts', 'default', 'studio', 'extra'], {}),
      /Unexpected positional argument.*hosts default.*extra/i,
    );
    assert.throws(
      () =>
        parseArgs(
          ['hosts', 'add', 'studio', 'http://192.168.1.20:5050', 'extra'],
          {},
        ),
      /Unexpected positional argument.*hosts add.*extra/i,
    );

    // Valid hosts add with 2 positionals (alias + url) still works
    const hostsAdd = parseArgs(
      ['hosts', 'add', 'studio', 'http://192.168.1.20:5050'],
      {},
    );
    assert.equal(hostsAdd.command, 'hosts');
    assert.equal(hostsAdd.hostsAction, 'add');
    assert.deepEqual(hostsAdd.paths, ['studio', 'http://192.168.1.20:5050']);
  });

  it('rejects unsupported explicit flags and names the active command and supporting commands', () => {
    assert.throws(
      () => parseArgs(['get', '--exclude', '*.tmp', '--all'], {}),
      /Cannot use --exclude with "get".*only supported with "send"/,
    );
    assert.throws(
      () => parseArgs(['get', '--exclude-file', '.ignore', '--all'], {}),
      /Cannot use --exclude-file with "get".*only supported with "send"/,
    );
    assert.throws(
      () => parseArgs(['send', '--zip', 'file.txt'], {}),
      /Cannot use --zip with "send".*only supported with "get"/,
    );
    assert.throws(
      () => parseArgs(['--zip', 'file.txt'], {}),
      /Cannot use --zip with "send".*only supported with "get"/,
    );
    assert.throws(
      () => parseArgs(['ls', '--overwrite'], {}),
      /Cannot use --overwrite with "ls".*only supported with: get, watch/,
    );
    assert.throws(
      () =>
        parseArgs(
          ['completions', 'bash', '--url', 'http://127.0.0.1:5050'],
          {},
        ),
      /Cannot use --url with "completions"/,
    );
    assert.throws(
      () => parseArgs(['completions', 'bash', '--json'], {}),
      /Cannot use --json with "completions"/,
    );
    assert.throws(
      () => parseArgs(['autostart', 'status', '--port', '5055'], {}),
      /Cannot use --port with "autostart"/,
    );
    assert.throws(
      () => parseArgs(['status', '--remember', 'studio'], {}),
      /Cannot use --remember with "status"/,
    );
    assert.throws(
      () => parseArgs(['paste', '--sender', 'Alice'], {}),
      /Cannot use --sender with "paste"/,
    );
    assert.throws(
      () => parseArgs(['discover', '--url', 'http://127.0.0.1:5050'], {}),
      /Cannot use --url with "discover"/,
    );
    assert.throws(
      () => parseArgs(['watch', '--stdout'], {}),
      /Cannot use --stdout with "watch".*only supported with "get"/,
    );
    assert.throws(
      () => parseArgs(['watch', '-o', '-'], {}),
      /Cannot use -o - \/ --out - \(stdout\) with "watch"/,
    );
    assert.throws(
      () => parseArgs(['watch', '--out', '-'], {}),
      /Cannot use -o - \/ --out - \(stdout\) with "watch"/,
    );
    assert.throws(
      () => parseArgs(['watch', '--out=-'], {}),
      /Cannot use -o - \/ --out - \(stdout\) with "watch"/,
    );
  });

  it('does not treat environment variables as explicit flags on local-only commands', () => {
    const env = {
      AIRBRIDGE_HOST: '192.168.1.20',
      AIRBRIDGE_PORT: '6060',
      AIRBRIDGE_URL: 'https://studio.local:5443',
      AIRBRIDGE_PIN: '1234',
      AIRBRIDGE_HOST_ALIAS: 'studio',
      AIRBRIDGE_CA_CERT: '/tmp/ca.pem',
      AIRBRIDGE_TLS_FINGERPRINT: VALID_SHA256,
    };

    const comp = parseArgs(['completions', 'bash'], env);
    assert.equal(comp.command, 'completions');
    assert.equal(comp.completionShell, 'bash');

    const auto = parseArgs(['autostart', 'status'], env);
    assert.equal(auto.command, 'autostart');
    assert.equal(auto.autostartAction, 'status');

    const cm = parseArgs(['context-menu', 'status'], env);
    assert.equal(cm.command, 'context-menu');
    assert.equal(cm.contextMenuAction, 'status');

    const discover = parseArgs(['discover'], env);
    assert.equal(discover.command, 'discover');
  });

  it('bypasses positional and flag validation when --help or --version is present', () => {
    const helpStop = parseArgs(['stop', 'studio', '--help'], {});
    assert.equal(helpStop.command, 'stop');
    assert.equal(helpStop.help, true);

    const helpGet = parseArgs(['get', '--exclude', '*.tmp', '--help'], {});
    assert.equal(helpGet.command, 'get');
    assert.equal(helpGet.help, true);

    const versionSend = parseArgs(['send', '--zip', '--version'], {});
    assert.equal(versionSend.command, 'send');
    assert.equal(versionSend.version, true);

    const helpClip = parseArgs(['clipboard', 'hello', 'world', '-h'], {});
    assert.equal(helpClip.command, 'clipboard');
    assert.equal(helpClip.help, true);
  });

  it('preserves implicit default command inference for send and clipboard', () => {
    const implicitSend = parseArgs(['report.pdf', './slides'], {});
    assert.equal(implicitSend.command, 'send');
    assert.deepEqual(implicitSend.paths, ['report.pdf', './slides']);

    const implicitClipboard = parseArgs(['-t', 'hello world'], {});
    assert.equal(implicitClipboard.command, 'clipboard');
    assert.equal(implicitClipboard.text, 'hello world');
  });

  it('rejects invalid commands in runCli before contacting any server', async () => {
    let networkTouched = false;
    const failNetwork = () => {
      networkTouched = true;
      throw new Error('Network should not be contacted on invalid CLI args');
    };

    const cases = [
      { args: ['clipboard', 'hello', 'world'], pattern: /quotes.*stdin/i },
      { args: ['stop', 'studio'], pattern: /--host-alias studio/ },
      { args: ['restart', 'studio'], pattern: /--host-alias studio/ },
      { args: ['status', 'studio'], pattern: /--host-alias studio/ },
      {
        args: ['ls', 'subfolder'],
        pattern: /Unexpected positional argument.*ls/i,
      },
      {
        args: ['get', '--exclude', '*.tmp', '--all'],
        pattern: /Cannot use --exclude with "get"/,
      },
      {
        args: ['get', '--git', '--all'],
        pattern: /Cannot use --git with "get"/,
      },
      {
        args: ['ls', '--follow-symlinks'],
        pattern: /Cannot use --follow-symlinks with "ls"/,
      },
      {
        args: ['send', '--zip', 'file.txt'],
        pattern: /Cannot use --zip with "send"/,
      },
      {
        args: ['watch', '-o', '-'],
        pattern: /Cannot use -o - \/ --out - \(stdout\) with "watch"/,
      },
      {
        args: ['watch', '--out=-'],
        pattern: /Cannot use -o - \/ --out - \(stdout\) with "watch"/,
      },
      {
        args: ['send', '--qr', '--wait', '--json', 'file.txt'],
        pattern: /Cannot combine --wait with --json.*airbridge wait/i,
      },
      {
        args: ['wait'],
        pattern: /Missing share link ID or token for "wait"/i,
      },
      {
        args: ['wait', 'id-1', 'extra-arg'],
        pattern: /Unexpected positional argument.*wait.*extra-arg/i,
      },
    ];

    for (const { args, pattern } of cases) {
      let out = '';
      let err = '';
      const code = await runCli(args, {
        stdout: {
          write: (s) => {
            out += String(s);
          },
        },
        stderr: {
          write: (s) => {
            err += String(s);
          },
        },
        fetchImpl: failNetwork,
        probeImpl: failNetwork,
        env: {},
      });
      assert.equal(code, 1, `Expected exit 1 for: airbridge ${args.join(' ')}`);
      assert.equal(out, '');
      assert.match(err, pattern);
      assert.equal(networkTouched, false);
    }
  });

  it('parses wait subcommand flags and rejects send --qr --wait --json', () => {
    assert.throws(
      () => parseArgs(['send', '--qr', '--wait', '--json', 'report.pdf'], {}),
      /Cannot combine --wait with --json.*airbridge send --qr --json.*airbridge wait/i,
    );
    assert.throws(
      () => parseArgs(['--qr', '--wait', '--json', 'report.pdf'], {}),
      /Cannot combine --wait with --json.*airbridge wait/i,
    );

    const parsedWait = parseArgs(
      [
        'wait',
        'link-123',
        '--wait-timeout',
        '5m',
        '--ephemeral',
        '--qr-max-downloads',
        '2',
        '--json',
        '--url',
        'http://127.0.0.1:5050',
        '--pin',
        '1234',
        '--no-autostart',
      ],
      {},
    );
    assert.equal(parsedWait.command, 'wait');
    assert.deepEqual(parsedWait.paths, ['link-123']);
    assert.equal(parsedWait.waitTimeout, '5m');
    assert.equal(parsedWait.waitTimeoutMs, 5 * 60 * 1000);
    assert.equal(parsedWait.ephemeral, true);
    assert.equal(parsedWait.qrMaxDownloads, 2);
    assert.equal(parsedWait.json, true);
    assert.equal(parsedWait.baseUrl, 'http://127.0.0.1:5050');
    assert.equal(parsedWait.pin, '1234');
    assert.equal(parsedWait.autoStart, false);

    assert.throws(
      () => parseArgs(['wait'], {}),
      /Missing share link ID or token for "wait"/i,
    );
    assert.throws(
      () => parseArgs(['wait', 'id-1', 'id-2'], {}),
      /Unexpected positional argument.*wait/i,
    );
    assert.throws(
      () => parseArgs(['wait', '--qr', 'id-1'], {}),
      /Cannot use --qr with "wait"/i,
    );
    assert.throws(
      () => parseArgs(['wait', '--zip', 'id-1'], {}),
      /Cannot use --zip with "wait"/i,
    );
  });

  it('parses --no-verify for send, get, and watch, documents it in help, and rejects it on unsupported commands', () => {
    const verifySpec = CLI_SPEC.options.find(
      (opt) => Array.isArray(opt.flags) && opt.flags.includes('--no-verify'),
    );
    assert.ok(verifySpec, '--no-verify should exist in CLI_SPEC.options');
    assert.deepEqual([...verifySpec.commands].sort(), ['get', 'send', 'watch']);

    assert.equal(parseArgs(['send', 'file.txt'], {}).noVerify, false);
    assert.equal(
      parseArgs(['send', '--no-verify', 'file.txt'], {}).noVerify,
      true,
    );
    assert.equal(parseArgs(['get', 'file.txt'], {}).noVerify, false);
    assert.equal(
      parseArgs(['get', '--no-verify', 'file.txt'], {}).noVerify,
      true,
    );
    assert.equal(parseArgs(['watch'], {}).noVerify, false);
    assert.equal(parseArgs(['watch', '--no-verify'], {}).noVerify, true);

    assert.match(argsModule.getHelpText(), /--no-verify/);
    assert.match(argsModule.getHelpText('send'), /--no-verify/);
    assert.match(argsModule.getHelpText('get'), /--no-verify/);
    assert.match(argsModule.getHelpText('watch'), /--no-verify/);

    assert.throws(
      () => parseArgs(['ls', '--no-verify'], {}),
      /Cannot use --no-verify with "ls"/,
    );
    assert.throws(
      () => parseArgs(['status', '--no-verify'], {}),
      /Cannot use --no-verify with "status"/,
    );
    assert.throws(
      () => parseArgs(['clipboard', '--no-verify', 'hello'], {}),
      /Cannot use --no-verify with "clipboard"/,
    );
  });
});
