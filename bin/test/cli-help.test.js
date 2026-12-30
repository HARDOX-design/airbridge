'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { CLI_SPEC, getHelpText } = require('../lib/args');
const {
  generateBashCompletion,
  generateZshCompletion,
  generateFishCompletion,
} = require('../lib/completions');
const { resolveWebSocketCtor } = require('../lib/wsPeers');
const { runCli } = require('../airbridge');

function createCaptureIo() {
  let out = '';
  let err = '';
  return {
    stdout: {
      write: (chunk) => {
        out += String(chunk);
      },
    },
    stderr: {
      write: (chunk) => {
        err += String(chunk);
      },
    },
    getOut: () => out,
    getErr: () => err,
  };
}

describe('CLI_SPEC-driven help rendering', () => {
  it('renders grouped global help instead of a flat list and includes subcommand help pointer', async () => {
    const globalHelp = getHelpText();

    for (const group of CLI_SPEC.commandGroups) {
      assert.ok(
        globalHelp.includes(` ${group}:`),
        `Global help missing command group heading: ${group}`,
      );
    }

    for (const group of CLI_SPEC.optionGroups) {
      assert.ok(
        globalHelp.includes(` ${group}:`),
        `Global help missing option group heading: ${group}`,
      );
    }

    assert.match(globalHelp, /airbridge <command> --help/);

    const helpIo = createCaptureIo();
    assert.equal(await runCli(['--help'], helpIo), 0);
    assert.equal(helpIo.getErr(), '');
    assert.equal(helpIo.getOut(), `${globalHelp}\n`);

    const emptyIo = createCaptureIo();
    assert.equal(await runCli([], emptyIo), 0);
    assert.equal(emptyIo.getErr(), '');
    assert.equal(emptyIo.getOut(), `${globalHelp}\n`);
  });

  it('renders focused subcommand help for every command and alias via --help and -h', async () => {
    const globalHelp = getHelpText();

    for (const cmd of CLI_SPEC.commands) {
      const namesToCheck = [cmd.name, ...(cmd.aliases || [])];
      for (const invoked of namesToCheck) {
        for (const helpFlag of ['--help', '-h']) {
          const io = createCaptureIo();
          const code = await runCli([invoked, helpFlag], io);
          assert.equal(
            code,
            0,
            `Expected exit 0 for "airbridge ${invoked} ${helpFlag}"`,
          );
          assert.equal(io.getErr(), '');

          const output = io.getOut();
          assert.notEqual(
            output,
            `${globalHelp}\n`,
            `"airbridge ${invoked} ${helpFlag}" must not print the global help dump`,
          );
          assert.match(
            output,
            new RegExp(`^airbridge ${cmd.name}\\b`),
            `"airbridge ${invoked} ${helpFlag}" should render help header for "${cmd.name}"`,
          );
          assert.ok(
            output.includes(cmd.description),
            `"airbridge ${invoked} ${helpFlag}" missing command description`,
          );
          assert.ok(
            output.includes('Usage:'),
            `"airbridge ${invoked} ${helpFlag}" missing Usage section`,
          );
          assert.ok(
            output.includes('Examples:'),
            `"airbridge ${invoked} ${helpFlag}" missing Examples section`,
          );
        }
      }
    }
  });

  it('resolves aliases pull, receive, devices, scan, and paste to their focused help', async () => {
    const aliasChecks = [
      {
        alias: 'pull',
        canonical: 'get',
        includeFlag: '--zip',
        excludeFlag: '--qr-pin',
      },
      {
        alias: 'receive',
        canonical: 'watch',
        includeFlag: '--keep-encrypted',
        excludeFlag: '--qr',
      },
      {
        alias: 'devices',
        canonical: 'peers',
        includeFlag: '--host-alias',
        excludeFlag: '--encrypt',
      },
      {
        alias: 'scan',
        canonical: 'discover',
        includeFlag: '--timeout',
        excludeFlag: '--encrypt',
      },
      {
        alias: 'paste',
        canonical: 'paste',
        includeFlag: '--host-alias',
        excludeFlag: '--qr',
      },
    ];

    for (const { alias, canonical, includeFlag, excludeFlag } of aliasChecks) {
      const direct = getHelpText(alias);
      assert.match(direct, new RegExp(`^airbridge ${canonical}\\b`));
      assert.ok(
        direct.includes(includeFlag),
        `${alias} help missing ${includeFlag}`,
      );
      assert.ok(
        !direct.includes(excludeFlag),
        `${alias} help should exclude ${excludeFlag}`,
      );

      const io = createCaptureIo();
      assert.equal(await runCli([alias, '--help'], io), 0);
      assert.equal(io.getOut(), `${direct}\n`);
    }
  });

  it('documents complete positional syntax for hosts and supports subaction-specific help', async () => {
    const hostsHelp = getHelpText('hosts');
    assert.match(hostsHelp, /airbridge hosts list \[--json\]/);
    assert.match(hostsHelp, /airbridge hosts add <alias> <url\|--url <url>>/);
    assert.match(hostsHelp, /airbridge hosts remove <alias>/);
    assert.match(hostsHelp, /airbridge hosts default \[<alias>\|--clear\]/);
    assert.ok(hostsHelp.includes('Actions:'));
    assert.ok(hostsHelp.includes('--default'));
    assert.ok(hostsHelp.includes('--clear'));
    assert.ok(hostsHelp.includes('--fingerprint'));
    assert.ok(hostsHelp.includes('--ca-cert'));
    assert.ok(hostsHelp.includes('--clear-fingerprint'));
    assert.ok(hostsHelp.includes('--clear-ca-cert'));
    assert.ok(!hostsHelp.includes('--qr-pin'));

    const addIo = createCaptureIo();
    assert.equal(await runCli(['hosts', 'add', '--help'], addIo), 0);
    assert.match(
      addIo.getOut(),
      /airbridge hosts add <alias> <url\|--url <url>>/,
    );
    assert.ok(addIo.getOut().includes('--fingerprint'));
    assert.ok(addIo.getOut().includes('--ca-cert'));
    assert.ok(addIo.getOut().includes('--clear-fingerprint'));
    assert.ok(addIo.getOut().includes('--clear-ca-cert'));
    assert.doesNotMatch(addIo.getOut(), /^\s+remove - /m);

    const serviceInstallIo = createCaptureIo();
    assert.equal(
      await runCli(['service', 'install', '--help'], serviceInstallIo),
      0,
    );
    assert.match(serviceInstallIo.getOut(), /airbridge service install/);
    assert.ok(serviceInstallIo.getOut().includes('--no-context-menu'));
    assert.ok(serviceInstallIo.getOut().includes('--platform'));

    const autostartIo = createCaptureIo();
    assert.equal(
      await runCli(['autostart', 'enable', '--help'], autostartIo),
      0,
    );
    assert.match(autostartIo.getOut(), /airbridge autostart on/);
  });

  it('keeps status, --concurrency, and --platform descriptions accurate and synchronized across help and completions', () => {
    const globalHelp = getHelpText();
    const statusHelp = getHelpText('status');
    const sendHelp = getHelpText('send');
    const serviceHelp = getHelpText('service');

    const statusSpec = CLI_SPEC.commands.find((c) => c.name === 'status');
    const concurrencySpec = CLI_SPEC.options.find((o) =>
      o.flags.includes('--concurrency'),
    );
    const platformSpec = CLI_SPEC.options.find((o) =>
      o.flags.includes('--platform'),
    );

    assert.match(statusSpec.description, /local or remote/i);
    assert.match(statusSpec.description, /--host-alias/);
    assert.match(statusSpec.description, /--url/);
    assert.match(statusSpec.description, /--host/);

    assert.match(concurrencySpec.description, /downloads/i);
    assert.match(concurrencySpec.description, /chunk uploads/i);
    assert.match(concurrencySpec.description, /"get"/);
    assert.match(concurrencySpec.description, /"send"/);
    assert.match(concurrencySpec.description, /"watch"/);

    assert.match(platformSpec.description, /"service"/);
    assert.match(platformSpec.description, /"autostart"/);
    assert.match(platformSpec.description, /"context-menu"/);

    assert.ok(statusHelp.includes(statusSpec.description));
    assert.ok(globalHelp.includes(concurrencySpec.description));
    assert.ok(sendHelp.includes(concurrencySpec.description));
    assert.ok(globalHelp.includes(platformSpec.description));
    assert.ok(serviceHelp.includes(platformSpec.description));

    const bashScript = generateBashCompletion(CLI_SPEC);
    const zshScript = generateZshCompletion(CLI_SPEC);
    const fishScript = generateFishCompletion(CLI_SPEC);

    // Bash has flag/command names; Zsh and Fish embed descriptions directly from CLI_SPEC
    assert.ok(bashScript.includes('status'));
    assert.ok(bashScript.includes('--concurrency'));
    assert.ok(bashScript.includes('--platform'));

    assert.ok(zshScript.includes('local or remote AirBridge server status'));
    assert.ok(zshScript.includes('Max parallel downloads or chunk uploads'));
    assert.ok(zshScript.includes('"service", "autostart", and "context-menu"'));

    assert.ok(fishScript.includes('local or remote AirBridge server status'));
    assert.ok(fishScript.includes('Max parallel downloads or chunk uploads'));
    assert.ok(
      fishScript.includes('"service", "autostart", and "context-menu"'),
    );
  });

  it('omits repo-local paths from all help outputs and resolveWebSocketCtor error messages', () => {
    const allOutputs = [
      getHelpText(),
      ...CLI_SPEC.commands.map((cmd) => getHelpText(cmd.name)),
    ];

    for (const text of allOutputs) {
      assert.doesNotMatch(text, /server\/node_modules\/ws/);
      assert.doesNotMatch(text, /cd server && npm install/);
    }

    assert.throws(
      () =>
        resolveWebSocketCtor({
          globalWebSocket: undefined,
          requireFn: () => {
            throw new Error('MODULE_NOT_FOUND');
          },
        }),
      (err) => {
        assert.match(err.message, /Node\.js 22\+/);
        assert.match(err.message, /ws/);
        assert.doesNotMatch(err.message, /server\/node_modules\/ws/);
        assert.doesNotMatch(err.message, /cd server && npm install/);
        return true;
      },
    );

    assert.throws(
      () =>
        resolveWebSocketCtor({
          preferWsPackage: true,
          globalWebSocket: class FakeWs {},
          requireFn: () => {
            throw new Error('MODULE_NOT_FOUND');
          },
        }),
      (err) => {
        assert.match(
          err.message,
          /Custom TLS options.*require the "ws" package/,
        );
        assert.doesNotMatch(err.message, /server\/node_modules\/ws/);
        assert.doesNotMatch(err.message, /cd server && npm install/);
        return true;
      },
    );
  });
});
