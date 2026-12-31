import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'detect-ci-changes.sh');
const ZERO_SHA = '0000000000000000000000000000000000000000';

const TRAY_PATTERNS = ['tools/tray-helper/*', '.github/workflows/ci.yml'];
const DOCKER_PATTERNS = [
  'Dockerfile',
  '.dockerignore',
  'docker-compose.yml',
  'package.json',
  '.github/workflows/ci.yml',
  'server/*',
  'frontend/*',
  'bin/lib/*',
];

function runGit(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  assert.equal(
    result.status,
    0,
    `git ${args.join(' ')} failed:\n${result.stdout}\n${result.stderr}`,
  );
  return result.stdout.trim();
}

function createTempRepo() {
  const repoDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'airbridge-detect-ci-changes-'),
  );
  runGit(repoDir, ['init', '-b', 'main']);
  commitFile(repoDir, 'README.md', 'initial\n', 'initial commit');
  return repoDir;
}

function commitFile(repoDir, relPath, content, message) {
  const fullPath = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
  runGit(repoDir, ['add', relPath]);
  runGit(repoDir, ['commit', '-m', message]);
  return runGit(repoDir, ['rev-parse', 'HEAD']);
}

function runDetector(repoDir, args, envOverrides = {}) {
  const outputFile = path.join(
    repoDir,
    `.github-output-${Math.random().toString(36).slice(2)}`,
  );
  fs.writeFileSync(outputFile, '', 'utf8');

  const env = {
    ...process.env,
    GITHUB_OUTPUT: outputFile,
    ...envOverrides,
  };
  if (envOverrides.GITHUB_OUTPUT === undefined) {
    env.GITHUB_OUTPUT = outputFile;
  } else if (envOverrides.GITHUB_OUTPUT === null) {
    delete env.GITHUB_OUTPUT;
  }

  const result = spawnSync(SCRIPT_PATH, args, {
    cwd: repoDir,
    encoding: 'utf8',
    env,
  });

  const output = fs.existsSync(outputFile)
    ? fs.readFileSync(outputFile, 'utf8').trim()
    : '';
  return { ...result, output };
}

test('push with --push-mode always-true emits true even without matching changes', () => {
  const repoDir = createTempRepo();
  try {
    const beforeSha = runGit(repoDir, ['rev-parse', 'HEAD']);
    commitFile(repoDir, 'docs/notes.md', 'doc update\n', 'update docs');

    const res = runDetector(
      repoDir,
      [
        '--output-key',
        'run_full',
        '--push-mode',
        'always-true',
        '--label',
        'container-relevant',
        '--',
        ...DOCKER_PATTERNS,
      ],
      {
        EVENT_NAME: 'push',
        BEFORE_SHA: beforeSha,
        BASE_SHA: '',
      },
    );

    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.output, 'run_full=true');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('push with --push-mode diff detects matching and non-matching diffs via BEFORE_SHA', () => {
  const repoDir = createTempRepo();
  try {
    const baseSha = runGit(repoDir, ['rev-parse', 'HEAD']);
    const docsSha = commitFile(
      repoDir,
      'docs/guide.md',
      'hello\n',
      'docs change',
    );

    const nonMatch = runDetector(
      repoDir,
      [
        '--output-key',
        'tray_changed',
        '--push-mode',
        'diff',
        '--label',
        'tray-relevant',
        '--',
        ...TRAY_PATTERNS,
      ],
      {
        EVENT_NAME: 'push',
        BEFORE_SHA: baseSha,
        BASE_SHA: '',
      },
    );
    assert.equal(nonMatch.status, 0, nonMatch.stderr);
    assert.equal(nonMatch.output, 'tray_changed=false');

    commitFile(
      repoDir,
      'tools/tray-helper/src/main.c',
      'int main(void) { return 0; }\n',
      'tray helper change',
    );

    const match = runDetector(
      repoDir,
      [
        '--output-key',
        'tray_changed',
        '--push-mode',
        'diff',
        '--label',
        'tray-relevant',
        '--',
        ...TRAY_PATTERNS,
      ],
      {
        EVENT_NAME: 'push',
        BEFORE_SHA: docsSha,
        BASE_SHA: '',
      },
    );
    assert.equal(match.status, 0, match.stderr);
    assert.equal(match.output, 'tray_changed=true');
    assert.match(
      match.stdout,
      /Matched tray-relevant path: tools\/tray-helper\/src\/main\.c/,
    );
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('pull_request matches exact files and nested directory globs and returns false for unrelated diffs', () => {
  const repoDir = createTempRepo();
  try {
    const initialSha = runGit(repoDir, ['rev-parse', 'HEAD']);
    const docsSha = commitFile(
      repoDir,
      'README.md',
      'updated readme\n',
      'readme update',
    );

    const noMatch = runDetector(
      repoDir,
      [
        '--output-key',
        'run_full',
        '--push-mode',
        'always-true',
        '--label',
        'container-relevant',
        '--',
        ...DOCKER_PATTERNS,
      ],
      {
        EVENT_NAME: 'pull_request',
        BASE_SHA: initialSha,
        BEFORE_SHA: '',
      },
    );
    assert.equal(noMatch.status, 0, noMatch.stderr);
    assert.equal(noMatch.output, 'run_full=false');

    const exactMatchSha = commitFile(
      repoDir,
      'Dockerfile',
      'FROM node:22-alpine\n',
      'add Dockerfile',
    );
    const exactMatch = runDetector(
      repoDir,
      [
        '--output-key',
        'run_full',
        '--push-mode',
        'always-true',
        '--label',
        'container-relevant',
        '--',
        ...DOCKER_PATTERNS,
      ],
      {
        EVENT_NAME: 'pull_request',
        BASE_SHA: docsSha,
        BEFORE_SHA: '',
      },
    );
    assert.equal(exactMatch.status, 0, exactMatch.stderr);
    assert.equal(exactMatch.output, 'run_full=true');
    assert.match(
      exactMatch.stdout,
      /Matched container-relevant path: Dockerfile/,
    );

    commitFile(
      repoDir,
      'server/routes/health.js',
      'export const ok = true;\n',
      'add server file',
    );
    const globMatch = runDetector(
      repoDir,
      [
        '--output-key',
        'run_full',
        '--push-mode',
        'always-true',
        '--label',
        'container-relevant',
        '--',
        ...DOCKER_PATTERNS,
      ],
      {
        EVENT_NAME: 'pull_request',
        BASE_SHA: exactMatchSha,
        BEFORE_SHA: '',
      },
    );
    assert.equal(globMatch.status, 0, globMatch.stderr);
    assert.equal(globMatch.output, 'run_full=true');
    assert.match(
      globMatch.stdout,
      /Matched container-relevant path: server\/routes\/health\.js/,
    );
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('falls back to true when base SHA is empty, zero SHA, or missing commit', () => {
  const repoDir = createTempRepo();
  try {
    commitFile(repoDir, 'docs/only.md', 'docs\n', 'docs only');

    const cases = [
      {
        name: 'empty BASE_SHA on pull_request',
        env: { EVENT_NAME: 'pull_request', BASE_SHA: '', BEFORE_SHA: '' },
      },
      {
        name: 'empty BEFORE_SHA on push diff',
        env: { EVENT_NAME: 'push', BASE_SHA: '', BEFORE_SHA: '' },
      },
      {
        name: 'zero BEFORE_SHA on push diff',
        env: { EVENT_NAME: 'push', BASE_SHA: '', BEFORE_SHA: ZERO_SHA },
      },
      {
        name: 'zero BASE_SHA on pull_request',
        env: { EVENT_NAME: 'pull_request', BASE_SHA: ZERO_SHA, BEFORE_SHA: '' },
      },
      {
        name: 'missing commit SHA',
        env: {
          EVENT_NAME: 'pull_request',
          BASE_SHA: '1111111111111111111111111111111111111111',
          BEFORE_SHA: '',
        },
      },
    ];

    for (const testCase of cases) {
      const res = runDetector(
        repoDir,
        [
          '--output-key',
          'tray_changed',
          '--push-mode',
          'diff',
          '--label',
          'tray-relevant',
          '--',
          ...TRAY_PATTERNS,
        ],
        testCase.env,
      );
      assert.equal(res.status, 0, `${testCase.name}: ${res.stderr}`);
      assert.equal(res.output, 'tray_changed=true', testCase.name);
      assert.match(res.stdout, /Base commit unavailable/, testCase.name);
    }
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('exits non-zero on invalid arguments or missing GITHUB_OUTPUT', () => {
  const repoDir = createTempRepo();
  try {
    const missingKey = runDetector(repoDir, [
      '--push-mode',
      'diff',
      '--',
      'Dockerfile',
    ]);
    assert.notEqual(missingKey.status, 0);

    const invalidMode = runDetector(repoDir, [
      '--output-key',
      'run_full',
      '--push-mode',
      'invalid',
      '--',
      'Dockerfile',
    ]);
    assert.notEqual(invalidMode.status, 0);

    const missingPatterns = runDetector(repoDir, [
      '--output-key',
      'run_full',
      '--push-mode',
      'diff',
      '--',
    ]);
    assert.notEqual(missingPatterns.status, 0);

    const missingOutput = runDetector(
      repoDir,
      ['--output-key', 'run_full', '--push-mode', 'diff', '--', 'Dockerfile'],
      { GITHUB_OUTPUT: null },
    );
    assert.notEqual(missingOutput.status, 0);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
