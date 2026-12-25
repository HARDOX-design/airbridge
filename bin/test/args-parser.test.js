'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const argsModule = require('../lib/args');
const { parseArgs } = argsModule;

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
        '--timeout',
        '4500',
        '--hostname',
        '  my-host.local  ',
        '--sender',
        'Alice',
        '--platform',
        'linux',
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
        '--timeout=4500',
        '--hostname=  my-host.local  ',
        '--sender=Alice',
        '--platform=linux',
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
    assert.equal(spaceArgs.timeout, 4500);
    assert.equal(spaceArgs.hostname, 'my-host.local');
    assert.equal(spaceArgs.sender, 'Alice');
    assert.equal(spaceArgs.platform, 'linux');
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
    const rejectBlankFlags = [
      '--passphrase-env',
      '--passphrase-file',
      '--name',
      '--exclude-file',
      '--ca-cert',
      '--host-alias',
      '--remember-as',
      '--hostname',
    ];
    for (const flag of rejectBlankFlags) {
      assert.throws(() => parseArgs(['send', flag, '   ', '-'], {}), {
        message: `Missing value for ${flag}`,
      });
      assert.throws(() => parseArgs(['send', `${flag}=   `, '-'], {}), {
        message: `Missing value for ${flag}`,
      });
      assert.throws(() => parseArgs(['send', `${flag}=`, '-'], {}), {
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
});
