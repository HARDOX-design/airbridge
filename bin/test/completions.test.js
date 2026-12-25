'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const {
  CLI_SPEC,
  SUPPORTED_COMPLETION_SHELLS,
  parseArgs,
  getHelpText,
} = require('../lib/args');
const {
  generateBashCompletion,
  generateZshCompletion,
  generateFishCompletion,
  generateCompletionScript,
} = require('../lib/completions');
const { runCli } = require('../airbridge');

function createCaptureIo(extra = {}) {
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
    ...extra,
  };
}

describe('CLI completions argument parsing', () => {
  it('parses bash, zsh, and fish shells (case-insensitively)', () => {
    for (const shell of ['bash', 'zsh', 'fish']) {
      const parsed = parseArgs(['completions', shell], {});
      assert.equal(parsed.command, 'completions');
      assert.equal(parsed.completionShell, shell);
    }

    const upper = parseArgs(['completions', 'ZSH'], {});
    assert.equal(upper.command, 'completions');
    assert.equal(upper.completionShell, 'zsh');
  });

  it('allows --help and --version with completions without requiring a shell', () => {
    const helpParsed = parseArgs(['completions', '--help'], {});
    assert.equal(helpParsed.command, 'completions');
    assert.equal(helpParsed.help, true);

    const versionParsed = parseArgs(['completions', '--version'], {});
    assert.equal(versionParsed.command, 'completions');
    assert.equal(versionParsed.version, true);
  });

  it('throws on missing, unsupported, or extra arguments', () => {
    assert.throws(
      () => parseArgs(['completions'], {}),
      /Missing shell name for completions.*bash, zsh, fish/,
    );
    assert.throws(
      () => parseArgs(['completions', 'powershell'], {}),
      /Unsupported shell "powershell" for completions.*bash, zsh, fish/,
    );
    assert.throws(
      () => parseArgs(['completions', 'bash', 'extra'], {}),
      /Unexpected argument "extra" for completions/,
    );
  });

  it('documents completions subcommand in help text', () => {
    assert.match(getHelpText(), /airbridge completions <bash\|zsh\|fish>/);
  });
});

describe('CLI completions execution (runCli)', () => {
  it('writes generated scripts to stdout and exits 0 offline for all supported shells', async () => {
    const failFetch = () => {
      throw new Error('completions must not perform network calls');
    };

    for (const shell of SUPPORTED_COMPLETION_SHELLS) {
      const io = createCaptureIo({
        fetchImpl: failFetch,
        env: { PORT: '1' },
      });
      const code = await runCli(['completions', shell], io);
      assert.equal(code, 0);
      assert.equal(io.getErr(), '');
      assert.equal(io.getOut(), generateCompletionScript(shell));
      assert.ok(io.getOut().length > 100);
    }
  });

  it('returns exit code 1 with allowed shells on stderr when shell is missing or unsupported', async () => {
    const missingIo = createCaptureIo();
    const missingCode = await runCli(['completions'], missingIo);
    assert.equal(missingCode, 1);
    assert.equal(missingIo.getOut(), '');
    assert.match(missingIo.getErr(), /bash, zsh, fish/);

    const invalidIo = createCaptureIo();
    const invalidCode = await runCli(['completions', 'tcsh'], invalidIo);
    assert.equal(invalidCode, 1);
    assert.equal(invalidIo.getOut(), '');
    assert.match(invalidIo.getErr(), /Unsupported shell "tcsh"/);
    assert.match(invalidIo.getErr(), /bash, zsh, fish/);
  });

  it('throws from generateCompletionScript when called directly with an invalid shell', () => {
    assert.throws(
      () => generateCompletionScript('nushell'),
      /Unsupported shell "nushell".*bash, zsh, fish/,
    );
    assert.throws(
      () => generateCompletionScript(''),
      /Unsupported shell "".*bash, zsh, fish/,
    );
  });
});

describe('CLI_SPEC parity with generated completion scripts', () => {
  const bashScript = generateBashCompletion(CLI_SPEC);
  const zshScript = generateZshCompletion(CLI_SPEC);
  const fishScript = generateFishCompletion(CLI_SPEC);

  const allCommandNames = CLI_SPEC.commands.flatMap((cmd) => [
    cmd.name,
    ...(cmd.aliases || []),
  ]);
  const allOptionFlags = CLI_SPEC.options.flatMap((opt) => opt.flags);

  it('includes every command and alias from CLI_SPEC in Bash, Zsh, and Fish scripts', () => {
    for (const cmdName of allCommandNames) {
      assert.ok(
        bashScript.includes(cmdName),
        `Bash completion missing command: ${cmdName}`,
      );
      assert.ok(
        zshScript.includes(`'${cmdName}:`),
        `Zsh completion missing command: ${cmdName}`,
      );
      assert.ok(
        fishScript.includes(`-a '${cmdName}'`),
        `Fish completion missing command: ${cmdName}`,
      );
    }
  });

  it('includes every short and long flag from CLI_SPEC in Bash, Zsh, and Fish scripts', () => {
    for (const flag of allOptionFlags) {
      assert.ok(
        bashScript.includes(flag),
        `Bash completion missing flag: ${flag}`,
      );
      assert.ok(
        zshScript.includes(flag),
        `Zsh completion missing flag: ${flag}`,
      );

      if (flag.startsWith('--')) {
        const longName = flag.slice(2);
        assert.ok(
          fishScript.includes(`-l ${longName}`),
          `Fish completion missing long flag: ${flag}`,
        );
      } else {
        const shortName = flag.slice(1);
        assert.ok(
          fishScript.includes(`-s ${shortName}`),
          `Fish completion missing short flag: ${flag}`,
        );
      }
    }
  });

  it('matches every documented command and option flag in getHelpText()', () => {
    const helpText = getHelpText();
    const lines = helpText.split('\n');

    const usageStart = lines.indexOf('Usage:');
    const optionsStart = lines.indexOf('Options:');
    const envStart = lines.indexOf('Environment:');
    assert.ok(usageStart >= 0 && optionsStart > usageStart);
    assert.ok(envStart > optionsStart);

    const helpCommands = new Set();
    for (const line of lines.slice(usageStart + 1, optionsStart)) {
      const match = line.match(/^\s{2}airbridge\s+([^\s]+)/);
      if (!match) continue;
      const token = match[1];
      if (token.startsWith('-') || token.startsWith('[')) {
        const bracketMatch = token.match(/^\[([a-z0-9|-]+)\]$/);
        if (bracketMatch) {
          for (const part of bracketMatch[1].split('|')) {
            helpCommands.add(part);
          }
        }
        continue;
      }
      for (const part of token.split('|')) {
        helpCommands.add(part);
      }
    }

    assert.deepEqual([...helpCommands].sort(), [...allCommandNames].sort());

    const helpFlags = new Set();
    for (const line of lines.slice(optionsStart + 1, envStart)) {
      const match = line.match(
        /^\s{2}(-{1,2}[a-z0-9-]+(?:,\s*-{1,2}[a-z0-9-]+)*)/i,
      );
      if (!match) continue;
      for (const flag of match[1].split(',').map((item) => item.trim())) {
        helpFlags.add(flag);
      }
    }

    assert.deepEqual([...helpFlags].sort(), [...allOptionFlags].sort());

    const rememberOpt = CLI_SPEC.options.find((opt) =>
      opt.flags.includes('--remember'),
    );
    assert.ok(rememberOpt, 'CLI_SPEC.options missing --remember');
    assert.equal(rememberOpt.valueType, 'boolean');
  });

  it('includes enum presets and subcommand actions in all three shells', () => {
    const enumGroups = [
      ['15m', '1h', '24h', '3d', '7d'],
      ['darwin', 'win32', 'linux'],
      ['list', 'add', 'remove', 'default'],
      ['install', 'uninstall', 'port'],
      ['on', 'off', 'status'],
      ['bash', 'zsh', 'fish'],
    ];

    for (const values of enumGroups) {
      const joined = values.join(' ');
      assert.ok(
        bashScript.includes(joined),
        `Bash completion missing enum values: ${joined}`,
      );
      assert.ok(
        zshScript.includes(joined),
        `Zsh completion missing enum values: ${joined}`,
      );
      assert.ok(
        fishScript.includes(joined),
        `Fish completion missing enum values: ${joined}`,
      );
    }
  });

  it('wires file and directory completion hooks for send, implicit sends, --out, and --exclude-file', () => {
    assert.match(bashScript, /compgen -d/);
    assert.match(bashScript, /compgen -f/);
    assert.match(
      bashScript,
      /complete -o bashdefault -o default -F _airbridge_completions airbridge/,
    );

    assert.match(zshScript, /^#compdef airbridge/m);
    assert.match(zshScript, /_files -\//);
    assert.match(zshScript, /_files/);
    assert.match(zshScript, /\*--exclude=/);
    assert.match(zshScript, /\*--exclude-file=/);
    assert.match(zshScript, /\*--device=/);

    assert.match(fishScript, /__fish_complete_directories/);
    assert.match(fishScript, /-l exclude-file -r -F/);
    assert.match(fishScript, /__fish_seen_subcommand_from send' -F/);
    assert.ok(
      fishScript.includes(
        `complete -c airbridge -n 'not __fish_seen_subcommand_from ${allCommandNames.join(' ')}' -F`,
      ),
      'Fish completion missing implicit-send -F rule',
    );
    assert.doesNotMatch(fishScript, /-l remember -r\b/);
  });

  it('generates valid Bash syntax and resolves completions when bash is available', (t) => {
    const check = spawnSync('bash', ['-n'], {
      input: bashScript,
      encoding: 'utf8',
    });
    if (check.error && check.error.code === 'ENOENT') {
      t.skip('bash not installed in environment');
      return;
    }
    assert.equal(
      check.status,
      0,
      `bash -n failed:\n${check.stderr || check.stdout}`,
    );

    const probe = spawnSync(
      'bash',
      [
        '-c',
        [
          bashScript,
          'COMP_WORDS=(airbridge comp)',
          'COMP_CWORD=1',
          '_airbridge_completions',
          'printf "CMD:%s\\n" "${COMPREPLY[*]}"',
          'COMP_WORDS=(airbridge completions "")',
          'COMP_CWORD=2',
          '_airbridge_completions',
          'printf "SHELLS:%s\\n" "${COMPREPLY[*]}"',
          'COMP_WORDS=(airbridge send --qr-expire "")',
          'COMP_CWORD=3',
          '_airbridge_completions',
          'printf "EXPIRE:%s\\n" "${COMPREPLY[*]}"',
          'COMP_WORDS=(airbridge autostart "")',
          'COMP_CWORD=2',
          '_airbridge_completions',
          'printf "AUTO:%s\\n" "${COMPREPLY[*]}"',
          'COMP_WORDS=(airbridge service "")',
          'COMP_CWORD=2',
          '_airbridge_completions',
          'printf "SERVICE:%s\\n" "${COMPREPLY[*]}"',
          'COMP_WORDS=(airbridge hosts "")',
          'COMP_CWORD=2',
          '_airbridge_completions',
          'printf "HOSTS:%s\\n" "${COMPREPLY[*]}"',
          'COMP_WORDS=(airbridge disc)',
          'COMP_CWORD=1',
          '_airbridge_completions',
          'printf "DISC:%s\\n" "${COMPREPLY[*]}"',
          'COMP_WORDS=(airbridge --remember hosts "")',
          'COMP_CWORD=3',
          '_airbridge_completions',
          'printf "REMEMBER_HOSTS:%s\\n" "${COMPREPLY[*]}"',
        ].join('\n'),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(probe.status, 0, probe.stderr);
    assert.match(probe.stdout, /CMD:completions/);
    assert.match(probe.stdout, /SHELLS:bash zsh fish/);
    assert.match(probe.stdout, /EXPIRE:15m 1h 24h 3d 7d/);
    assert.match(probe.stdout, /AUTO:on off status/);
    assert.match(probe.stdout, /SERVICE:install uninstall port/);
    assert.match(probe.stdout, /HOSTS:list add remove default/);
    assert.match(probe.stdout, /DISC:discover/);
    assert.match(probe.stdout, /REMEMBER_HOSTS:list add remove default/);
  });
});
