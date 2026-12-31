'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-gitignore-test-'),
);

process.env.DISABLE_HTTPS = '1';
process.env.AIRBRIDGE_NO_AUTO_OPEN = '1';
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');

const { walkUploadItems, uploadPathsStreaming } = require('../lib/upload');
const { runCli } = require('../airbridge');

after(() => {
  fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
});

function createCaptureStream() {
  let text = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      text += chunk.toString('utf8');
      cb();
    },
  });
  stream.isTTY = false;
  stream.getText = () => text;
  return stream;
}

function makeMockUploadResponse(form) {
  const pathsJson = form.get('paths');
  const paths = pathsJson ? JSON.parse(pathsJson) : [];
  const files = form.getAll('files');
  return new Response(
    JSON.stringify({
      success: true,
      files: paths.map((relativePath, idx) => ({
        name: files[idx] ? files[idx].name : path.posix.basename(relativePath),
        relativePath,
        size: files[idx] ? files[idx].size : 0,
      })),
    }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    },
  );
}

function initGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
}

function makeIsolatedGitEnv(globalExcludesPath = null) {
  const cfgDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'git-cfg-'));
  const globalConfigPath = path.join(cfgDir, 'gitconfig');
  const lines = [];
  if (globalExcludesPath) {
    lines.push('[core]');
    lines.push(`\texcludesFile = ${globalExcludesPath.replace(/\\/g, '/')}`);
  }
  fs.writeFileSync(globalConfigPath, `${lines.join('\n')}\n`);
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: globalConfigPath,
    GIT_CONFIG_NOSYSTEM: '1',
  };
}

describe('git check-ignore delegation and native fallback', () => {
  it('excludes subfolder files matching root .gitignore, .git/info/exclude, global core.excludesFile, special characters, and prunes ignored directories before recursing', async () => {
    const repoDir = path.join(TEST_ROOT_DIR, 'repo-subfolder');
    initGitRepo(repoDir);

    const globalExcludes = path.join(TEST_ROOT_DIR, 'global-excludes');
    fs.writeFileSync(globalExcludes, '*.global-ignore\n');
    const gitEnv = makeIsolatedGitEnv(globalExcludes);

    // Root .gitignore
    fs.writeFileSync(
      path.join(repoDir, '.gitignore'),
      [
        '*.log',
        '!keep.log',
        'node_modules/',
        'dist/',
        'spaced ignored dir/',
        '-leading-dash.tmp',
      ].join('\n') + '\n',
    );
    // .git/info/exclude
    fs.writeFileSync(
      path.join(repoDir, '.git', 'info', 'exclude'),
      '*.local-secret\n',
    );

    const clientDir = path.join(repoDir, 'apps', 'client');
    fs.mkdirSync(path.join(clientDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(clientDir, 'node_modules', 'pkg'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(clientDir, 'dist', 'assets'), { recursive: true });
    fs.mkdirSync(path.join(clientDir, 'spaced ignored dir'), {
      recursive: true,
    });

    // Nested .gitignore inside apps/client
    fs.writeFileSync(path.join(clientDir, '.gitignore'), '*.nested-drop\n');

    // Kept files (including spaces & brackets)
    fs.writeFileSync(path.join(clientDir, 'src', 'app.js'), 'console.log(1);');
    fs.writeFileSync(
      path.join(clientDir, 'src', 'my report [1].txt'),
      'kept with spaces',
    );
    fs.writeFileSync(path.join(clientDir, 'keep.log'), 'negated');

    // Ignored by root .gitignore
    fs.writeFileSync(path.join(clientDir, 'debug.log'), 'ignored');
    fs.writeFileSync(
      path.join(clientDir, 'my spaced file.log'),
      'ignored with space',
    );
    fs.writeFileSync(path.join(clientDir, '-leading-dash.tmp'), 'ignored dash');
    // Ignored directories (must be pruned before readdir)
    fs.writeFileSync(
      path.join(clientDir, 'node_modules', 'pkg', 'index.js'),
      'huge dep',
    );
    fs.writeFileSync(
      path.join(clientDir, 'dist', 'assets', 'bundle.js'),
      'build output',
    );
    fs.writeFileSync(
      path.join(clientDir, 'spaced ignored dir', 'hidden.txt'),
      'ignored dir',
    );
    // Ignored by nested .gitignore
    fs.writeFileSync(path.join(clientDir, 'src', 'a.nested-drop'), 'nested');
    // Ignored by .git/info/exclude
    fs.writeFileSync(path.join(clientDir, 'token.local-secret'), 'secret');
    // Ignored by global core.excludesFile
    fs.writeFileSync(path.join(clientDir, 'scratch.global-ignore'), 'global');
    // Excluded independently by --exclude
    fs.writeFileSync(path.join(clientDir, 'src', 'manual.bak'), 'bak');

    const visitedDirs = [];
    const originalReaddir = fs.promises.readdir;
    fs.promises.readdir = async (dirPath, opts) => {
      visitedDirs.push(path.resolve(String(dirPath)));
      return originalReaddir.call(fs.promises, dirPath, opts);
    };

    try {
      const state = {};
      const discovered = [];
      for await (const item of walkUploadItems([clientDir], repoDir, {
        git: true,
        env: gitEnv,
        excludePatterns: ['*.bak'],
        state,
      })) {
        discovered.push(item.relativePath);
      }

      assert.deepEqual(discovered.sort(), [
        'client/keep.log',
        'client/src/app.js',
        'client/src/my report [1].txt',
      ]);
      // Ignored directories must never be traversed
      assert.equal(
        visitedDirs.some(
          (d) =>
            d.includes(`${path.sep}node_modules`) ||
            d.includes(`${path.sep}dist`) ||
            d.includes(`${path.sep}spaced ignored dir`),
        ),
        false,
        `Expected ignored directories to be pruned before readdir, but visited: ${visitedDirs.join(', ')}`,
      );
      // 3 ignored files in root + 3 pruned dirs + 1 nested + 1 info/exclude + 1 global + 1 --exclude = 10
      assert.equal(state.excludedCount, 10);
    } finally {
      fs.promises.readdir = originalReaddir;
    }
  });

  it('evaluates direct file targets and groups targets across multiple Git repositories', async () => {
    const repoA = path.join(TEST_ROOT_DIR, 'repo-multi-a');
    const repoB = path.join(TEST_ROOT_DIR, 'repo-multi-b');
    initGitRepo(repoA);
    initGitRepo(repoB);
    const gitEnv = makeIsolatedGitEnv();

    fs.writeFileSync(path.join(repoA, '.gitignore'), '*.log\nignored-dir/\n');
    fs.mkdirSync(path.join(repoA, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoA, 'ignored-dir'), { recursive: true });
    const fileAIgnored = path.join(repoA, 'src', 'output.log');
    const fileAKept = path.join(repoA, 'src', 'main.js');
    const dirAIgnored = path.join(repoA, 'ignored-dir');
    fs.writeFileSync(fileAIgnored, 'ignored log');
    fs.writeFileSync(fileAKept, 'main');
    fs.writeFileSync(path.join(dirAIgnored, 'inside.txt'), 'skip');

    fs.writeFileSync(path.join(repoB, '.gitignore'), '*.tmp\n');
    const fileBIgnored = path.join(repoB, 'cache.tmp');
    const fileBKept = path.join(repoB, 'notes.txt');
    fs.writeFileSync(fileBIgnored, 'tmp');
    fs.writeFileSync(fileBKept, 'notes');

    const state = {};
    const discovered = [];
    for await (const item of walkUploadItems(
      [fileAIgnored, fileAKept, dirAIgnored, fileBIgnored, fileBKept],
      TEST_ROOT_DIR,
      {
        git: true,
        env: gitEnv,
        state,
      },
    )) {
      discovered.push(item.relativePath);
    }

    assert.deepEqual(discovered.sort(), ['main.js', 'notes.txt']);
    assert.equal(state.excludedCount, 3);
  });

  it('falls back to native ancestor .gitignore resolution when git is missing from PATH for both subfolders and direct files', async () => {
    const repoDir = path.join(TEST_ROOT_DIR, 'repo-missing-git');
    initGitRepo(repoDir);

    fs.writeFileSync(path.join(repoDir, '.gitignore'), '*.log\ndist/\n');
    fs.writeFileSync(
      path.join(repoDir, '.git', 'info', 'exclude'),
      '*.secret\n',
    );
    const subDir = path.join(repoDir, 'packages', 'web');
    fs.mkdirSync(path.join(subDir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(subDir, 'index.js'), 'ok');
    fs.writeFileSync(path.join(subDir, 'app.log'), 'ignored');
    fs.writeFileSync(path.join(subDir, 'key.secret'), 'ignored secret');
    fs.writeFileSync(path.join(subDir, 'dist', 'out.js'), 'ignored dir');

    const directIgnored = path.join(repoDir, 'packages', 'output.log');
    const directKept = path.join(repoDir, 'packages', 'readme.txt');
    fs.writeFileSync(directIgnored, 'ignored direct');
    fs.writeFileSync(directKept, 'kept direct');

    // Simulate missing git binary via nonexistent gitBin
    const res = await uploadPathsStreaming({
      baseUrl: 'http://127.0.0.1:5050',
      inputPaths: [subDir, directIgnored, directKept],
      cwd: repoDir,
      git: true,
      gitBin: path.join(TEST_ROOT_DIR, 'nonexistent-git-binary'),
      fetchImpl: async (_url, init) => makeMockUploadResponse(init.body),
    });

    assert.deepEqual(res.files.map((f) => f.relativePath).sort(), [
      'readme.txt',
      'web/index.js',
    ]);
    assert.equal(res.excludedCount, 4);
  });

  it('kills active git check-ignore child processes cleanly when aborted mid-walk without leaving orphans', async () => {
    if (process.platform === 'win32') {
      return;
    }

    const repoDir = path.join(TEST_ROOT_DIR, 'repo-abort-git');
    initGitRepo(repoDir);
    const subDir = path.join(repoDir, 'sub');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'a.txt'), 'hello');

    const pidFile = path.join(TEST_ROOT_DIR, 'fake-git-check-ignore.pid');
    const fakeGitScript = path.join(TEST_ROOT_DIR, 'fake-git.js');
    fs.writeFileSync(
      fakeGitScript,
      [
        `#!${process.execPath}`,
        "'use strict';",
        "const fs = require('node:fs');",
        'const args = process.argv.slice(2);',
        "if (args[0] === 'rev-parse') {",
        `  process.stdout.write(${JSON.stringify(`${repoDir}\n`)});`,
        '  process.exit(0);',
        '}',
        "if (args[0] === 'check-ignore') {",
        `  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        '  setInterval(() => {}, 1000);',
        '}',
      ].join('\n'),
      { mode: 0o755 },
    );

    const abortController = new AbortController();
    const walkPromise = (async () => {
      const items = [];
      for await (const item of walkUploadItems([subDir], repoDir, {
        git: true,
        gitBin: fakeGitScript,
        signal: abortController.signal,
      })) {
        items.push(item);
      }
      return items;
    })();

    // Wait until fake git check-ignore child writes its PID
    const deadline = Date.now() + 5000;
    let childPid = null;
    while (Date.now() < deadline) {
      if (fs.existsSync(pidFile)) {
        const raw = fs.readFileSync(pidFile, 'utf8').trim();
        if (/^\d+$/.test(raw)) {
          childPid = Number(raw);
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(
      childPid && childPid > 0,
      'Expected fake git check-ignore process to start and record its PID',
    );

    abortController.abort();

    await assert.rejects(
      () => walkPromise,
      (err) => err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'),
    );

    // Verify child process is terminated and not orphaned
    let stillAlive = false;
    try {
      process.kill(childPid, 0);
      stillAlive = true;
    } catch (err) {
      assert.equal(err.code, 'ESRCH');
    }
    assert.equal(
      stillAlive,
      false,
      `Expected git check-ignore child PID ${childPid} to be killed on abort`,
    );
  });

  it('records structured skippedSymlinkDetails and displays excludedCount and capped symlink reasons in CLI text and JSON output', async () => {
    const workDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'cli-symlink-details-'),
    );
    const outsideFile = path.join(workDir, 'outside.txt');
    fs.writeFileSync(outsideFile, 'outside');

    const repoDir = path.join(workDir, 'repo');
    initGitRepo(repoDir);
    const gitEnv = makeIsolatedGitEnv();

    fs.writeFileSync(path.join(repoDir, '.gitignore'), '*.log\n');
    const folder = path.join(repoDir, 'bundle');
    fs.mkdirSync(path.join(folder, 'real-dir'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'keep.txt'), 'kept');
    fs.writeFileSync(path.join(folder, 'drop1.log'), 'ignored 1');
    fs.writeFileSync(path.join(folder, 'drop2.log'), 'ignored 2');

    // Create 6 symlinks covering broken, outside_root, and cycle (and >5 cap in default mode)
    fs.symlinkSync(
      path.join(folder, 'does-not-exist.txt'),
      path.join(folder, 'a-broken.txt'),
    );
    fs.symlinkSync(outsideFile, path.join(folder, 'b-outside.txt'));
    fs.symlinkSync(folder, path.join(folder, 'real-dir', 'c-cycle-root'));
    fs.symlinkSync(
      path.join(folder, 'd-self-loop'),
      path.join(folder, 'd-self-loop'),
    );
    fs.symlinkSync(
      path.join(folder, 'keep.txt'),
      path.join(folder, 'e-safe-1.txt'),
    );
    fs.symlinkSync(
      path.join(folder, 'keep.txt'),
      path.join(folder, 'f-safe-2.txt'),
    );

    const { server } = require('../../server/index');
    const httpServer = await new Promise((resolve) => {
      const s = server.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

    try {
      // 1. --git + --follow-symlinks --json output
      const jsonOut = createCaptureStream();
      const jsonErr = createCaptureStream();
      const jsonCode = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--no-progress',
          '--git',
          '--follow-symlinks',
          '--json',
          folder,
        ],
        {
          stdout: jsonOut,
          stderr: jsonErr,
          cwd: repoDir,
          env: gitEnv,
        },
      );
      assert.equal(jsonCode, 0, jsonErr.getText());
      const payload = JSON.parse(jsonOut.getText());
      assert.equal(payload.excludedCount, 2);
      assert.deepEqual(payload.skippedSymlinks.slice().sort(), [
        'bundle/a-broken.txt',
        'bundle/b-outside.txt',
        'bundle/d-self-loop',
        'bundle/real-dir/c-cycle-root',
      ]);
      const detailMap = new Map(
        payload.skippedSymlinkDetails.map((d) => [d.path, d.reason]),
      );
      assert.equal(detailMap.get('bundle/a-broken.txt'), 'broken');
      assert.equal(detailMap.get('bundle/b-outside.txt'), 'outside_root');
      assert.equal(detailMap.get('bundle/d-self-loop'), 'cycle');
      assert.equal(detailMap.get('bundle/real-dir/c-cycle-root'), 'cycle');

      // 2. --git + --follow-symlinks human-readable output shows excludedCount and symlink reasons
      const followTextOut = createCaptureStream();
      const followTextErr = createCaptureStream();
      const followCode = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--no-progress',
          '--git',
          '--follow-symlinks',
          folder,
        ],
        {
          stdout: followTextOut,
          stderr: followTextErr,
          cwd: repoDir,
          env: gitEnv,
        },
      );
      assert.equal(followCode, 0, followTextErr.getText());
      const followText = followTextOut.getText();
      assert.match(followText, /Excluded 2 item\(s\)/);
      assert.match(followText, /Skipped 4 unsafe or broken symlink\(s\)\./);
      assert.match(
        followText,
        /bundle\/a-broken\.txt \(broken symlink target\)/,
      );
      assert.match(
        followText,
        /bundle\/b-outside\.txt \(target points outside shared root\)/,
      );
      assert.match(
        followText,
        /bundle\/real-dir\/c-cycle-root \(symlink cycle detected\)/,
      );

      // 3. Default (no --follow-symlinks) with 6 symlinks caps printed list at 5 + overflow count
      const defaultTextOut = createCaptureStream();
      const defaultTextErr = createCaptureStream();
      const defaultCode = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--no-progress',
          '--git',
          folder,
        ],
        {
          stdout: defaultTextOut,
          stderr: defaultTextErr,
          cwd: repoDir,
          env: gitEnv,
        },
      );
      assert.equal(defaultCode, 0, defaultTextErr.getText());
      const defaultText = defaultTextOut.getText();
      assert.match(defaultText, /Excluded 2 item\(s\)/);
      assert.match(defaultText, /Skipped 6 symlink\(s\)/);
      assert.match(defaultText, /\(symlink following disabled\)/);
      assert.match(defaultText, /\.\.\. and 1 more skipped symlink\(s\)\./);
    } finally {
      if (typeof httpServer.closeAllConnections === 'function') {
        httpServer.closeAllConnections();
      }
      await new Promise((resolve) => httpServer.close(resolve));
    }
  });
});
