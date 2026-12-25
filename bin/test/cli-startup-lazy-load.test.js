'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const BIN_DIR = path.resolve(__dirname, '..');
const DISALLOWED_MODULES = [
  path.join(BIN_DIR, 'lib', 'serverControl.js'),
  path.join(BIN_DIR, 'lib', 'receive.js'),
  path.join(BIN_DIR, 'lib', 'serializableSha256.js'),
];

function runCliSubprocessAndCollectLoadedModules(cliArgs) {
  const probeScript = [
    "'use strict';",
    "const { Writable } = require('node:stream');",
    "const { runCli } = require('./airbridge.js');",
    'function makeCapture() {',
    '  const chunks = [];',
    '  const s = new Writable({ write(c, _e, cb) { chunks.push(Buffer.from(c)); cb(); } });',
    "  s.text = () => Buffer.concat(chunks).toString('utf8');",
    '  return s;',
    '}',
    'const argv = JSON.parse(process.argv[1]);',
    'const stdout = makeCapture();',
    'const stderr = makeCapture();',
    'runCli(argv, { stdout, stderr }).then((exitCode) => {',
    '  process.stdout.write(JSON.stringify({',
    '    exitCode,',
    '    stdout: stdout.text(),',
    '    stderr: stderr.text(),',
    '    loadedModules: Object.keys(require.cache),',
    '  }));',
    '});',
  ].join('\n');

  const raw = execFileSync(
    process.execPath,
    ['-e', probeScript, JSON.stringify(cliArgs)],
    {
      cwd: BIN_DIR,
      encoding: 'utf8',
    },
  );
  return JSON.parse(raw);
}

describe('CLI fast-command lazy module loading', () => {
  const cases = [
    {
      label: '--version',
      args: ['--version'],
      assertOutput(stdout) {
        assert.match(stdout, /^airbridge v\d+\.\d+\.\d+/);
      },
    },
    {
      label: '--help',
      args: ['--help'],
      assertOutput(stdout) {
        assert.match(stdout, /Usage:/i);
      },
    },
    {
      label: 'completions bash',
      args: ['completions', 'bash'],
      assertOutput(stdout) {
        assert.match(stdout, /_airbridge/);
      },
    },
    {
      label: 'service port',
      args: ['service', 'port'],
      assertOutput(stdout) {
        assert.match(stdout, /^\d+\n$/);
      },
    },
  ];

  for (const testCase of cases) {
    it(`${testCase.label} does not load heavy subcommand or Wasm modules`, () => {
      const result = runCliSubprocessAndCollectLoadedModules(testCase.args);
      assert.equal(result.exitCode, 0);
      assert.equal(result.stderr, '');
      testCase.assertOutput(result.stdout);

      const loadedSet = new Set(result.loadedModules);
      for (const disallowedPath of DISALLOWED_MODULES) {
        assert.equal(
          loadedSet.has(disallowedPath),
          false,
          `Expected ${testCase.label} not to load ${path.relative(BIN_DIR, disallowedPath)}`,
        );
      }
    });
  }
});
