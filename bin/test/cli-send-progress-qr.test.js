'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-send-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { parseArgs, getHelpText } = require('../lib/args');
const {
  createProgressReporter,
  formatBytes,
  formatDuration,
  formatSpeed,
} = require('../lib/progress');
const {
  validateExcludePatterns,
  compileExcludeMatcher,
  loadExcludePatternsFromFile,
  compileGitignoreLayer,
  isGitignored,
} = require('../../server/lib/excludePatterns');
const {
  walkUploadItems,
  uploadItems,
  uploadPathsStreaming,
  sanitizeStdinFilename,
} = require('../lib/upload');
const { stageLocalPaths } = require('../lib/stage');
const {
  resolveQrCodeTerminal,
  renderQrString,
  deriveShareTargets,
  createShareLinkForUpload,
} = require('../lib/qr');
const { runCli } = require('../airbridge');
const { server, stateStore } = require('../../server/index');
const { clearShareLinks } = require('../../server/security/shareLinks');

after(async () => {
  try {
    clearShareLinks();
  } catch {}
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function createCaptureStream(options = {}) {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  stream.isTTY = Boolean(options.isTTY);
  stream.columns = options.columns || 100;
  stream.getBuffer = () => Buffer.concat(chunks);
  stream.getText = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

describe('CLI send flags, progress reporter, exclude matcher, and QR unit tests', () => {
  it('parses --no-progress, --name, repeatable --exclude/--exclude-file, --qr, --qr-pin, and --qr-expire', () => {
    const parsed = parseArgs([
      'send',
      '--no-progress',
      '--exclude',
      'node_modules',
      '--exclude=*.tmp',
      '--exclude-file',
      '.airbridgeignore',
      '--exclude-file=extra.ignore',
      '--qr',
      '--qr-pin',
      '4242',
      '--qr-expire',
      '15m',
      './monorepo',
    ]);
    assert.equal(parsed.command, 'send');
    assert.equal(parsed.progress, false);
    assert.deepEqual(parsed.exclude, ['node_modules', '*.tmp']);
    assert.deepEqual(parsed.excludeFiles, ['.airbridgeignore', 'extra.ignore']);
    assert.equal(parsed.qr, true);
    assert.equal(parsed.qrPin, '4242');
    assert.equal(parsed.qrExpire, '15m');
    assert.deepEqual(parsed.paths, ['./monorepo']);

    const stdinParsed = parseArgs(['--name', 'dump.sql', '-']);
    assert.equal(stdinParsed.command, 'send');
    assert.equal(stdinParsed.name, 'dump.sql');
    assert.deepEqual(stdinParsed.paths, ['-']);

    assert.throws(
      () => parseArgs(['send', '--qr-pin', '12', 'file.txt']),
      /4 digits/i,
    );
    assert.throws(
      () => parseArgs(['send', '--qr-expire', '99h', 'file.txt']),
      /15m, 1h, 24h, 3d, 7d/i,
    );

    const parsed3d = parseArgs(['send', '--qr-expire', '3d', 'file.txt']);
    assert.equal(parsed3d.qr, true);
    assert.equal(parsed3d.qrExpire, '3d');
    assert.equal(parsed3d.qrMaxDownloads, null);
    assert.equal(parsed3d.qrSingleUse, false);

    const parsed7dCap = parseArgs([
      'send',
      '--qr-expire=7d',
      '--qr-max-downloads',
      '5',
      'file.txt',
    ]);
    assert.equal(parsed7dCap.qr, true);
    assert.equal(parsed7dCap.qrExpire, '7d');
    assert.equal(parsed7dCap.qrMaxDownloads, 5);
    assert.equal(parsed7dCap.qrSingleUse, false);

    const parsedCapMax = parseArgs([
      'send',
      '--qr-max-downloads=1000',
      'file.txt',
    ]);
    assert.equal(parsedCapMax.qr, true);
    assert.equal(parsedCapMax.qrMaxDownloads, 1000);

    const parsedSingleUse = parseArgs(['send', '--qr-single-use', 'file.txt']);
    assert.equal(parsedSingleUse.qr, true);
    assert.equal(parsedSingleUse.qrSingleUse, true);
    assert.equal(parsedSingleUse.qrMaxDownloads, null);

    const parsedSingleUseWithOne = parseArgs([
      'send',
      '--qr-single-use',
      '--qr-max-downloads',
      '1',
      'file.txt',
    ]);
    assert.equal(parsedSingleUseWithOne.qr, true);
    assert.equal(parsedSingleUseWithOne.qrSingleUse, true);
    assert.equal(parsedSingleUseWithOne.qrMaxDownloads, 1);

    for (const badVal of ['0', '-1', '1.5', '1001', 'abc', '']) {
      assert.throws(
        () => parseArgs(['send', '--qr-max-downloads', badVal, 'file.txt']),
        /Invalid download limit for --qr-max-downloads.*1-1000/i,
      );
      assert.throws(
        () => parseArgs(['send', `--qr-max-downloads=${badVal}`, 'file.txt']),
        /Invalid download limit for --qr-max-downloads.*1-1000/i,
      );
    }
    assert.throws(
      () => parseArgs(['send', '--qr-max-downloads']),
      /Missing value for --qr-max-downloads/i,
    );
    assert.throws(
      () =>
        parseArgs([
          'send',
          '--qr-single-use',
          '--qr-max-downloads',
          '5',
          'file.txt',
        ]),
      /Cannot combine --qr-single-use with --qr-max-downloads 5/i,
    );
    assert.throws(
      () =>
        parseArgs([
          'send',
          '--qr-max-downloads',
          '3',
          '--qr-single-use',
          'file.txt',
        ]),
      /Cannot combine --qr-single-use with --qr-max-downloads 3/i,
    );

    const help = getHelpText();
    assert.match(help, /airbridge send \[options\] -/);
    assert.match(help, /Piped stdin uploads require/);
    assert.match(help, /--no-progress/);
    assert.match(help, /--exclude <pattern>/);
    assert.match(help, /--exclude-file <path>/);
    assert.match(help, /--name <filename>/);
    assert.match(help, /--qr-pin/);
    assert.match(help, /--qr-expire <15m\|1h\|24h\|3d\|7d>/);
    assert.match(help, /--qr-max-downloads <1-1000>/);
    assert.match(help, /--qr-single-use/);
  });

  it('forwards maxDownloads and singleUse in createShareLinkForUpload and returns them', async () => {
    const sentBodies = [];
    const mockFetch = async (url, init = {}) => {
      if (url.endsWith('/api/share-links')) {
        const parsedBody = JSON.parse(init.body);
        sentBodies.push(parsedBody);
        const maxDownloads =
          typeof parsedBody.maxDownloads === 'number'
            ? parsedBody.maxDownloads
            : parsedBody.singleUse
              ? 1
              : null;
        return new Response(
          JSON.stringify({
            id: 'lnk_1',
            token: 'tok_abc',
            sharePath: '/s/tok_abc',
            expiresIn: parsedBody.expiresIn,
            expiresAt: '2026-12-31T00:00:00.000Z',
            requirePin: Boolean(parsedBody.requirePin),
            pin: parsedBody.pin || null,
            maxDownloads,
            singleUse: maxDownloads === 1,
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ url: 'http://192.168.1.50:5050' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const capped = await createShareLinkForUpload({
      baseUrl: 'http://127.0.0.1:5050',
      uploadedFiles: [{ name: 'report.pdf' }],
      qrExpire: '7d',
      qrMaxDownloads: 5,
      fetchImpl: mockFetch,
      qrModule: null,
    });
    assert.equal(sentBodies[0].expiresIn, '7d');
    assert.equal(sentBodies[0].maxDownloads, 5);
    assert.equal(Object.hasOwn(sentBodies[0], 'singleUse'), false);
    assert.equal(capped.expiresIn, '7d');
    assert.equal(capped.maxDownloads, 5);
    assert.equal(capped.singleUse, false);

    const single = await createShareLinkForUpload({
      baseUrl: 'http://127.0.0.1:5050',
      uploadedFiles: [{ name: 'secret.txt' }],
      qrExpire: '3d',
      qrSingleUse: true,
      fetchImpl: mockFetch,
      qrModule: null,
    });
    assert.equal(sentBodies[1].expiresIn, '3d');
    assert.equal(sentBodies[1].singleUse, true);
    assert.equal(Object.hasOwn(sentBodies[1], 'maxDownloads'), false);
    assert.equal(single.expiresIn, '3d');
    assert.equal(single.maxDownloads, 1);
    assert.equal(single.singleUse, true);

    const uncapped = await createShareLinkForUpload({
      baseUrl: 'http://127.0.0.1:5050',
      uploadedFiles: [{ name: 'open.txt' }],
      fetchImpl: mockFetch,
      qrModule: null,
    });
    assert.equal(Object.hasOwn(sentBodies[2], 'maxDownloads'), false);
    assert.equal(Object.hasOwn(sentBodies[2], 'singleUse'), false);
    assert.equal(uncapped.maxDownloads, null);
    assert.equal(uncapped.singleUse, false);
  });

  it('rejects --name combined with file or folder paths and fails fast on ambiguous piped/flag invocations', async () => {
    // parseArgs rejects --name with local paths
    assert.throws(
      () => parseArgs(['send', '--name', 'out.txt', './file.txt']),
      /--name is only valid for stdin uploads/i,
    );
    assert.throws(
      () => parseArgs(['--name', 'out.txt', './file.txt']),
      /--name is only valid for stdin uploads/i,
    );

    // Explicit stdin with --name remains valid
    const implicitNamed = parseArgs(['--name', 'piped.txt']);
    assert.equal(implicitNamed.command, 'send');
    assert.equal(implicitNamed.name, 'piped.txt');
    assert.deepEqual(implicitNamed.paths, []);

    // runCli rejects send --name out.txt ./file.txt with exit code 1
    const nameOut = createCaptureStream();
    const nameErr = createCaptureStream();
    const nameCode = await runCli(['send', '--name', 'out.txt', './file.txt'], {
      stdout: nameOut,
      stderr: nameErr,
    });
    assert.equal(nameCode, 1);
    assert.match(nameErr.getText(), /--name is only valid for stdin uploads/i);
    assert.equal(nameOut.getText(), '');

    // Ambiguous piped invocations (--qr, --json) fail fast with exit code 1 without reading stdin
    for (const args of [['--qr'], ['--json']]) {
      let readCalled = false;
      const nonTtyStdin = new Readable({
        read() {
          readCalled = true;
        },
      });
      nonTtyStdin.isTTY = false;

      const out = createCaptureStream();
      const err = createCaptureStream();
      const code = await runCli(args, {
        stdin: nonTtyStdin,
        stdout: out,
        stderr: err,
      });
      assert.equal(code, 1, `Expected exit 1 for ${args.join(' ')}`);
      assert.equal(readCalled, false, 'Must not block reading stdin');
      assert.match(err.getText(), /airbridge send/i);
      assert.match(err.getText(), /airbridge -/i);
      assert.equal(out.getText(), '');
    }

    // Send-only flags without target fail fast even on TTY stdin
    for (const args of [['--qr'], ['--to', 'dev1'], ['--exclude', '*.tmp']]) {
      const ttyStdin = new Readable({ read() {} });
      ttyStdin.isTTY = true;
      const out = createCaptureStream();
      const err = createCaptureStream();
      const code = await runCli(args, {
        stdin: ttyStdin,
        stdout: out,
        stderr: err,
      });
      assert.equal(code, 1, `Expected exit 1 for TTY ${args.join(' ')}`);
      assert.match(err.getText(), /airbridge send/i);
      assert.match(err.getText(), /airbridge -/i);
    }

    // Bare "airbridge" on non-TTY stdin prints help and exits 0 without blocking on stdin
    let bareReadCalled = false;
    const bareNonTtyStdin = new Readable({
      read() {
        bareReadCalled = true;
      },
    });
    bareNonTtyStdin.isTTY = false;
    const bareOut = createCaptureStream();
    const bareErr = createCaptureStream();
    const bareCode = await runCli([], {
      stdin: bareNonTtyStdin,
      stdout: bareOut,
      stderr: bareErr,
    });
    assert.equal(bareCode, 0);
    assert.equal(bareReadCalled, false);
    assert.match(bareOut.getText(), /Usage:/);
    assert.equal(bareErr.getText(), '');
  });

  it('tracks exact excluded and skipped-hidden counts in walkUploadItems and rejects empty discovery in uploadPathsStreaming', async () => {
    const emptyTestDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'empty-filter-'),
    );
    const unexpectedFetch = async () => {
      throw new Error('Unexpected fetch call during empty discovery');
    };

    const onlyEmpty = path.join(emptyTestDir, 'empty-dir');
    fs.mkdirSync(onlyEmpty, { recursive: true });
    const emptyItems = [];
    const emptyState = {};
    for await (const item of walkUploadItems([onlyEmpty], emptyTestDir, {
      state: emptyState,
    })) {
      emptyItems.push(item);
    }
    assert.deepEqual(emptyItems, []);
    assert.equal(emptyState.excludedCount, 0);
    assert.deepEqual(emptyState.skippedHidden, []);
    await assert.rejects(() =>
      uploadPathsStreaming({
        baseUrl: 'http://127.0.0.1:0',
        inputPaths: [onlyEmpty],
        cwd: emptyTestDir,
        fetchImpl: unexpectedFetch,
      }),
    );

    const excludedAndHidden = path.join(emptyTestDir, 'filtered-dir');
    fs.mkdirSync(excludedAndHidden, { recursive: true });
    fs.writeFileSync(path.join(excludedAndHidden, 'a.log'), '1');
    fs.writeFileSync(path.join(excludedAndHidden, 'b.log'), '2');
    fs.writeFileSync(path.join(excludedAndHidden, '.secret'), 'hidden');

    const filteredItems = [];
    const filteredState = {};
    for await (const item of walkUploadItems(
      [excludedAndHidden],
      emptyTestDir,
      {
        excludePatterns: ['*.log'],
        state: filteredState,
      },
    )) {
      filteredItems.push(item);
    }
    assert.deepEqual(filteredItems, []);
    assert.equal(filteredState.excludedCount, 2);
    assert.deepEqual(filteredState.skippedHidden, ['filtered-dir/.secret']);
    await assert.rejects(() =>
      uploadPathsStreaming({
        baseUrl: 'http://127.0.0.1:0',
        inputPaths: [excludedAndHidden],
        cwd: emptyTestDir,
        excludePatterns: ['*.log'],
        fetchImpl: unexpectedFetch,
      }),
    );

    const onlyHidden = path.join(emptyTestDir, 'hidden-only-dir');
    fs.mkdirSync(onlyHidden, { recursive: true });
    fs.writeFileSync(path.join(onlyHidden, '.env'), 'secret');
    const hiddenItems = [];
    const hiddenState = {};
    for await (const item of walkUploadItems([onlyHidden], emptyTestDir, {
      state: hiddenState,
    })) {
      hiddenItems.push(item);
    }
    assert.deepEqual(hiddenItems, []);
    assert.equal(hiddenState.excludedCount, 0);
    assert.deepEqual(hiddenState.skippedHidden, ['hidden-only-dir/.env']);
    await assert.rejects(() =>
      uploadPathsStreaming({
        baseUrl: 'http://127.0.0.1:0',
        inputPaths: [onlyHidden],
        cwd: emptyTestDir,
        fetchImpl: unexpectedFetch,
      }),
    );
  });

  it('renders throttled in-place progress bars on TTY stderr and stays silent when disabled or non-TTY', () => {
    let clock = 1000;
    const ttyStderr = createCaptureStream({ isTTY: true, columns: 120 });
    const reporter = createProgressReporter({
      stderr: ttyStderr,
      enabled: true,
      throttleMs: 100,
      now: () => clock,
    });
    assert.equal(reporter.active, true);

    reporter.start({
      phase: 'Uploading',
      totalBytes: 1000,
      totalFiles: 2,
      label: 'a.bin',
    });
    clock = 1050;
    reporter.addBytes(250, 'a.bin'); // throttled (< 100ms)
    clock = 1500;
    reporter.addBytes(250, 'a.bin'); // rendered (>= 100ms)
    reporter.incrementFiles('a.bin');
    reporter.finish();

    const ttyText = ttyStderr.getText();
    assert.match(ttyText, /Uploading/);
    assert.match(ttyText, /50%/);
    assert.match(ttyText, /ETA/);
    assert.ok(ttyText.endsWith('\r\x1b[K'));

    // Non-TTY stays completely silent
    const nonTtyStderr = createCaptureStream({ isTTY: false });
    const silentNonTty = createProgressReporter({
      stderr: nonTtyStderr,
      enabled: true,
    });
    assert.equal(silentNonTty.active, false);
    silentNonTty.start({ phase: 'Uploading', totalBytes: 500 });
    silentNonTty.addBytes(500);
    silentNonTty.finish();
    assert.equal(nonTtyStderr.getText(), '');

    // Disabled (--no-progress / --json / --stdout) stays completely silent even on TTY
    const disabledStderr = createCaptureStream({ isTTY: true });
    const silentDisabled = createProgressReporter({
      stderr: disabledStderr,
      enabled: false,
    });
    assert.equal(silentDisabled.active, false);
    silentDisabled.start({ phase: 'Downloading', totalBytes: 500 });
    silentDisabled.addBytes(500);
    silentDisabled.finish();
    assert.equal(disabledStderr.getText(), '');

    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatDuration(125), '2m 5s');
    assert.equal(formatSpeed(2048), '2.0 KB/s');
  });

  it('supports ref-counted pause() and resume(), suppresses renders while paused, and does not render after finish() or when inactive', () => {
    let clock = 1000;
    const writes = [];
    const ttyStderr = new Writable({
      write(chunk, _encoding, callback) {
        writes.push(Buffer.from(chunk).toString('utf8'));
        callback();
      },
    });
    ttyStderr.isTTY = true;
    ttyStderr.columns = 120;

    const reporter = createProgressReporter({
      stderr: ttyStderr,
      enabled: true,
      throttleMs: 50,
      now: () => clock,
    });

    reporter.start({
      phase: 'Downloading',
      totalBytes: 1000,
      totalFiles: 2,
      label: 'a.bin',
    });
    assert.equal(writes.length, 1);
    assert.match(writes[0], /Downloading.*0%/);

    // First pause clears the active progress line
    reporter.pause();
    assert.equal(writes.length, 2);
    assert.equal(writes[1], '\r\x1b[K');

    // Nested pause does not write a duplicate clear
    reporter.pause();
    assert.equal(writes.length, 2);

    // Updates while paused accumulate silently without writing to stderr
    clock = 2000;
    reporter.addBytes(500, 'b.bin');
    reporter.addPreexistingBytes(100);
    reporter.addTotalBytes(200);
    reporter.incrementFiles('b.bin');
    reporter.update({ phase: 'Decrypting' }, true);
    reporter.render(true);
    assert.equal(writes.length, 2, 'No writes should occur while paused');

    // First resume decrements pauseCount from 2 -> 1; still paused
    reporter.resume();
    assert.equal(writes.length, 2, 'Still paused while pauseCount > 0');

    // Final resume drops pauseCount to 0 and immediately re-renders updated counters
    reporter.resume();
    assert.equal(writes.length, 3);
    assert.match(writes[2], /Decrypting/);
    assert.match(writes[2], /50%/);
    assert.match(writes[2], /\(1\/2\)/);
    assert.match(writes[2], /b\.bin/);

    // Extra resume calls are safe no-ops
    reporter.resume();
    assert.equal(writes.length, 3);

    // resume() must not render if finish() already ran
    reporter.pause();
    assert.equal(writes.length, 4);
    assert.equal(writes[3], '\r\x1b[K');
    reporter.finish();
    assert.equal(writes.length, 4);
    reporter.resume();
    assert.equal(
      writes.length,
      4,
      'resume() must not render after finish() has run',
    );

    // Inactive reporter stays silent across pause() and resume()
    const inactiveStderr = createCaptureStream({ isTTY: false });
    const inactive = createProgressReporter({
      stderr: inactiveStderr,
      enabled: true,
    });
    inactive.start({ phase: 'Downloading', totalBytes: 100 });
    inactive.pause();
    inactive.addBytes(50);
    inactive.resume();
    inactive.finish();
    assert.equal(inactiveStderr.getText(), '');
  });

  it('validates and matches exclude patterns in linear time without ReDoS', async () => {
    const matcher = compileExcludeMatcher([
      'node_modules',
      '*.tmp',
      'dist/**',
      'docs/*.md',
      'cache/',
    ]);

    assert.equal(
      matcher.isExcluded('monorepo/node_modules', 'node_modules', true),
      true,
    );
    assert.equal(
      matcher.isExcluded('monorepo/sub/file.tmp', 'file.tmp', false),
      true,
    );
    assert.equal(
      matcher.isExcluded(
        'monorepo/dist/app.js',
        'app.js',
        false,
        'dist/app.js',
      ),
      true,
    );
    assert.equal(
      matcher.isExcluded(
        'monorepo/docs/guide.md',
        'guide.md',
        false,
        'docs/guide.md',
      ),
      true,
    );
    assert.equal(matcher.isExcluded('monorepo/cache', 'cache', true), true);
    assert.equal(matcher.isExcluded('monorepo/cache', 'cache', false), false);
    assert.equal(
      matcher.isExcluded(
        'monorepo/src/index.js',
        'index.js',
        false,
        'src/index.js',
      ),
      false,
    );

    // Pathological wildcard input completes instantaneously
    const evilMatcher = compileExcludeMatcher(['*a*a*a*a*a*a*a*a*a*a*b']);
    const t0 = Date.now();
    assert.equal(
      evilMatcher.isExcluded('a'.repeat(120), 'a'.repeat(120), false),
      false,
    );
    assert.ok(Date.now() - t0 < 200);

    // Validation checks
    assert.equal(validateExcludePatterns(['../evil']).ok, false);
    assert.equal(validateExcludePatterns(['bad\x00pat']).ok, false);
    assert.equal(validateExcludePatterns(['a'.repeat(300)]).ok, false);

    // --exclude-file parsing
    const ignoreFile = path.join(TEST_ROOT_DIR, 'test.ignore');
    fs.writeFileSync(ignoreFile, '# comment line\n\n  node_modules  \n*.log\n');
    const loaded = await loadExcludePatternsFromFile(ignoreFile);
    assert.deepEqual(loaded, ['node_modules', '*.log']);

    // Stdin filename validation
    assert.equal(sanitizeStdinFilename('dump.sql'), 'dump.sql');
    assert.match(sanitizeStdinFilename(null), /^stdin-\d{8}-\d{6}\.bin$/);
    assert.throws(() => sanitizeStdinFilename('../escape.txt'), /Invalid/);
    assert.throws(() => sanitizeStdinFilename('.hidden'), /Hidden/);
  });

  it('resolves qrcode-terminal optionally and falls back cleanly when unavailable', () => {
    const resolved = resolveQrCodeTerminal();
    assert.ok(resolved && typeof resolved.generate === 'function');

    const qrText = renderQrString('http://192.168.1.20:5050/s/testtoken');
    assert.equal(typeof qrText, 'string');
    assert.ok(qrText.length > 20);

    const missingQr = renderQrString('http://192.168.1.20:5050/s/testtoken', {
      qrModule: null,
    });
    assert.equal(missingQr, null);

    assert.deepEqual(
      deriveShareTargets([
        { folder: 'monorepo', relativePath: 'monorepo/a.js', name: 'a.js' },
        { folder: 'monorepo', relativePath: 'monorepo/b.js', name: 'b.js' },
        { folder: null, relativePath: 'notes.txt', name: 'notes.txt' },
      ]),
      ['monorepo', 'notes.txt'],
    );
  });
});

describe('CLI end-to-end parallel uploads, abort cleanup, exclude staging, stdin piping, download progress, and QR handoff', () => {
  it('supports parallel chunked upload, SIGINT abort cleanup, older-server fallback, loopback exclude staging, stdin piping, download progress, and --qr', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'work-'));

    try {
      // 1. Parallel chunked upload over HTTP (with TTY stderr progress)
      const largeFilePath = path.join(workDir, 'big-video.bin');
      const largeBuf = crypto.randomBytes(640 * 1024); // 640 KiB
      fs.writeFileSync(largeFilePath, largeBuf);

      const parallelCalls = [];
      const trackingFetch = async (url, init) => {
        parallelCalls.push(String(url));
        return fetch(url, init);
      };

      const stdout1 = createCaptureStream();
      const stderr1 = createCaptureStream({ isTTY: true, columns: 120 });
      const code1 = await runCli(
        ['send', '--url', baseUrl, '--no-autostart', largeFilePath],
        {
          stdout: stdout1,
          stderr: stderr1,
          cwd: workDir,
          disableLocalStage: true,
          parallelThresholdBytes: 256 * 1024,
          chunkSizeBytes: 128 * 1024,
          fetchImpl: trackingFetch,
          progressOptions: { throttleMs: 0 },
        },
      );
      assert.equal(code1, 0, stderr1.getText());
      const parallelChunkHits = parallelCalls.filter((u) =>
        u.endsWith('/api/upload-parallel'),
      );
      assert.equal(parallelChunkHits.length, 5); // 640 KiB / 128 KiB = 5 chunks
      assert.match(stderr1.getText(), /Uploading/);
      assert.match(stderr1.getText(), /100%/);
      assert.deepEqual(
        fs.readFileSync(path.join(uploadsDir, 'big-video.bin')),
        largeBuf,
      );

      // 2. SIGINT / AbortSignal cancels parallel upload and invokes POST /api/upload-parallel/abort
      const abortController = new AbortController();
      let chunkRequestCount = 0;
      let abortEndpointCalled = false;
      const abortingFetch = async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith('/api/upload-parallel/abort')) {
          abortEndpointCalled = true;
          return fetch(url, init);
        }
        if (urlStr.endsWith('/api/upload-parallel')) {
          chunkRequestCount += 1;
          if (chunkRequestCount === 1) {
            const res = await fetch(url, init);
            abortController.abort();
            return res;
          }
        }
        return fetch(url, init);
      };

      const stdoutAbort = createCaptureStream();
      const stderrAbort = createCaptureStream({ isTTY: true });
      const codeAbort = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--concurrency',
          '1',
          largeFilePath,
        ],
        {
          stdout: stdoutAbort,
          stderr: stderrAbort,
          cwd: workDir,
          disableLocalStage: true,
          parallelThresholdBytes: 256 * 1024,
          chunkSizeBytes: 128 * 1024,
          fetchImpl: abortingFetch,
          signal: abortController.signal,
        },
      );
      assert.equal(codeAbort, 1);
      assert.equal(abortEndpointCalled, true);
      assert.match(stderrAbort.getText(), /cancelled/i);

      // 3. Fallback to POST /api/upload when older server returns 404 on /api/upload-parallel
      const fallbackFile = path.join(workDir, 'fallback.bin');
      fs.writeFileSync(fallbackFile, Buffer.alloc(300 * 1024, 0x41));
      let fallbackHitUpload = false;
      const olderParallelFetch = async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith('/api/upload-parallel')) {
          return new Response(JSON.stringify({ error: 'Not found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (urlStr.endsWith('/api/upload')) {
          fallbackHitUpload = true;
        }
        return fetch(url, init);
      };
      const fallbackItems = [];
      for await (const item of walkUploadItems([fallbackFile], workDir)) {
        fallbackItems.push(item);
      }
      const fallbackRes = await uploadItems({
        baseUrl,
        items: fallbackItems,
        parallelThresholdBytes: 128 * 1024,
        chunkSizeBytes: 64 * 1024,
        fetchImpl: olderParallelFetch,
      });
      assert.equal(fallbackHitUpload, true);
      assert.equal(fallbackRes.files.length, 1);
      assert.equal(
        fs.readFileSync(path.join(uploadsDir, 'fallback.bin')).length,
        300 * 1024,
      );

      // 4. Loopback staging with --exclude and --exclude-file (zero HTTP multipart copy)
      const projectDir = path.join(workDir, 'myproject');
      fs.mkdirSync(path.join(projectDir, 'node_modules', 'dep'), {
        recursive: true,
      });
      fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(projectDir, 'node_modules', 'dep', 'lib.js'),
        'dep',
      );
      fs.writeFileSync(path.join(projectDir, 'src', 'main.js'), 'main');
      fs.writeFileSync(path.join(projectDir, 'src', 'scratch.tmp'), 'tmp');
      fs.writeFileSync(path.join(projectDir, 'debug.log'), 'log');

      const excludeFilePath = path.join(workDir, 'excludes.txt');
      fs.writeFileSync(excludeFilePath, '# ignore logs\n*.log\n');

      const stageCalls = [];
      const stageTrackingFetch = async (url, init) => {
        stageCalls.push(String(url));
        return fetch(url, init);
      };
      const stdoutStage = createCaptureStream();
      const stderrStage = createCaptureStream();
      const codeStage = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--exclude',
          'node_modules',
          '--exclude',
          '*.tmp',
          '--exclude-file',
          excludeFilePath,
          '--json',
          projectDir,
        ],
        {
          stdout: stdoutStage,
          stderr: stderrStage,
          cwd: workDir,
          fetchImpl: stageTrackingFetch,
        },
      );
      assert.equal(codeStage, 0, stderrStage.getText());
      assert.ok(stageCalls.some((u) => u.endsWith('/api/host/stage')));
      assert.equal(
        stageCalls.some((u) => u.endsWith('/api/upload')),
        false,
      );
      const stageJson = JSON.parse(stdoutStage.getText());
      assert.equal(stageJson.staged, true);
      assert.equal(stageJson.excludePatternsApplied, true);
      assert.deepEqual(
        stageJson.files.map((f) => f.relativePath),
        ['myproject/src/main.js'],
      );

      // 5. Backward-compatible fallback when older server does not recognize excludePatterns on /api/host/stage
      const olderStageFetch = async (url, init) => {
        if (String(url).endsWith('/api/host/stage')) {
          return new Response(
            JSON.stringify({ error: 'Unknown field: excludePatterns' }),
            {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            },
          );
        }
        return fetch(url, init);
      };
      await assert.rejects(
        () =>
          stageLocalPaths({
            baseUrl,
            paths: [projectDir],
            hostToken: 'a'.repeat(64),
            excludePatterns: ['node_modules'],
            fetchImpl: olderStageFetch,
          }),
        (err) => err && err.excludeUnsupported === true,
      );

      const stdoutOlderStage = createCaptureStream();
      const stderrOlderStage = createCaptureStream();
      const codeOlderStage = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--exclude',
          'node_modules',
          '--exclude',
          '*.tmp',
          '--exclude',
          '*.log',
          '--json',
          projectDir,
        ],
        {
          stdout: stdoutOlderStage,
          stderr: stderrOlderStage,
          cwd: workDir,
          fetchImpl: olderStageFetch,
        },
      );
      assert.equal(codeOlderStage, 0, stderrOlderStage.getText());
      const olderStageJson = JSON.parse(stdoutOlderStage.getText());
      assert.notEqual(olderStageJson.staged, true);
      assert.equal(olderStageJson.files.length, 1);
      assert.equal(olderStageJson.files[0].originalName, 'main.js');
      assert.match(
        olderStageJson.files[0].relativePath,
        /^myproject\/src\/main(?: \(2\))?\.js$/,
      );

      // 6. Stdin piping: small explicit '-' and large (> threshold) implicit non-TTY stdin
      const smallStdin = Readable.from([Buffer.from('SELECT 1;\n')]);
      smallStdin.isTTY = false;
      const stdoutStdin1 = createCaptureStream();
      const stderrStdin1 = createCaptureStream({ isTTY: true, columns: 120 });
      const codeStdin1 = await runCli(
        ['send', '--url', baseUrl, '--no-autostart', '--name', 'dump.sql', '-'],
        {
          stdin: smallStdin,
          stdout: stdoutStdin1,
          stderr: stderrStdin1,
          cwd: workDir,
          progressOptions: { throttleMs: 0 },
        },
      );
      assert.equal(codeStdin1, 0, stderrStdin1.getText());
      assert.equal(
        fs.readFileSync(path.join(uploadsDir, 'dump.sql'), 'utf8'),
        'SELECT 1;\n',
      );
      assert.match(stderrStdin1.getText(), /dump\.sql/);

      // Large stdin (> parallel threshold) uses parallel chunked upload via temp spool
      const largeStdinBuf = crypto.randomBytes(320 * 1024);
      const largeStdin = Readable.from([
        largeStdinBuf.subarray(0, 160 * 1024),
        largeStdinBuf.subarray(160 * 1024),
      ]);
      largeStdin.isTTY = false;
      const stdinParallelCalls = [];
      const stdoutStdin2 = createCaptureStream();
      const stderrStdin2 = createCaptureStream();
      const codeStdin2 = await runCli(
        ['send', '--url', baseUrl, '--no-autostart', '--name', 'piped-big.bin'],
        {
          stdin: largeStdin,
          stdout: stdoutStdin2,
          stderr: stderrStdin2,
          cwd: workDir,
          parallelThresholdBytes: 128 * 1024,
          chunkSizeBytes: 128 * 1024,
          fetchImpl: async (url, init) => {
            stdinParallelCalls.push(String(url));
            return fetch(url, init);
          },
        },
      );
      assert.equal(codeStdin2, 0, stderrStdin2.getText());
      assert.ok(
        stdinParallelCalls.some((u) => u.endsWith('/api/upload-parallel')),
      );
      assert.deepEqual(
        fs.readFileSync(path.join(uploadsDir, 'piped-big.bin')),
        largeStdinBuf,
      );

      // Explicit '-' with --qr and explicit 'send' with --qr both upload piped stdin and exit 0
      const dashQrStdin = Readable.from([Buffer.from('hello dash qr')]);
      dashQrStdin.isTTY = false;
      const stdoutDashQr = createCaptureStream();
      const stderrDashQr = createCaptureStream();
      const codeDashQr = await runCli(
        ['-', '--url', baseUrl, '--no-autostart', '--qr', '--name', 'dash.txt'],
        {
          stdin: dashQrStdin,
          stdout: stdoutDashQr,
          stderr: stderrDashQr,
          cwd: workDir,
          qrModule: null,
        },
      );
      assert.equal(codeDashQr, 0, stderrDashQr.getText());
      assert.equal(
        fs.readFileSync(path.join(uploadsDir, 'dash.txt'), 'utf8'),
        'hello dash qr',
      );
      assert.match(stdoutDashQr.getText(), /Share link:/);

      const sendQrStdin = Readable.from([Buffer.from('hello send qr')]);
      sendQrStdin.isTTY = false;
      const stdoutSendQr = createCaptureStream();
      const stderrSendQr = createCaptureStream();
      const codeSendQr = await runCli(
        ['send', '--url', baseUrl, '--no-autostart', '--qr'],
        {
          stdin: sendQrStdin,
          stdout: stdoutSendQr,
          stderr: stderrSendQr,
          cwd: workDir,
          qrModule: null,
        },
      );
      assert.equal(codeSendQr, 0, stderrSendQr.getText());
      assert.match(stdoutSendQr.getText(), /Share link:/);

      // 7. Download progress on TTY stderr (single file, ZIP archive stream, manifest fallback) & silence with --no-progress / --stdout / --json
      const dlDir = path.join(workDir, 'downloads');
      const stderrGetFile = createCaptureStream({ isTTY: true, columns: 120 });
      const stdoutGetFile = createCaptureStream();
      const codeGetFile = await runCli(
        [
          'get',
          'big-video.bin',
          '--url',
          baseUrl,
          '--no-autostart',
          '--out',
          dlDir,
        ],
        {
          stdout: stdoutGetFile,
          stderr: stderrGetFile,
          cwd: workDir,
          progressOptions: { throttleMs: 0 },
        },
      );
      assert.equal(codeGetFile, 0, stderrGetFile.getText());
      assert.match(stderrGetFile.getText(), /Downloading/);
      assert.match(stderrGetFile.getText(), /100%/);

      // Folder download via archive stream reports progress
      const stderrGetFolder = createCaptureStream({
        isTTY: true,
        columns: 120,
      });
      const stdoutGetFolder = createCaptureStream();
      const codeGetFolder = await runCli(
        [
          'get',
          'myproject',
          '--url',
          baseUrl,
          '--no-autostart',
          '--out',
          path.join(dlDir, 'zip-stream'),
        ],
        {
          stdout: stdoutGetFolder,
          stderr: stderrGetFolder,
          cwd: workDir,
          progressOptions: { throttleMs: 0 },
        },
      );
      assert.equal(codeGetFolder, 0, stderrGetFolder.getText());
      assert.match(stderrGetFolder.getText(), /Downloading/);

      // --no-progress, --stdout, and --json keep stderr progress completely silent
      const stderrNoProg = createCaptureStream({ isTTY: true });
      const stdoutNoProg = createCaptureStream();
      const codeNoProg = await runCli(
        [
          'get',
          'dump.sql',
          '--url',
          baseUrl,
          '--no-autostart',
          '--no-progress',
          '--out',
          path.join(dlDir, 'noprogress'),
        ],
        {
          stdout: stdoutNoProg,
          stderr: stderrNoProg,
          cwd: workDir,
          progressOptions: { throttleMs: 0 },
        },
      );
      assert.equal(codeNoProg, 0);
      assert.equal(stderrNoProg.getText(), '');

      const stderrStdoutMode = createCaptureStream({ isTTY: true });
      const stdoutStreamMode = createCaptureStream();
      const codeStdoutMode = await runCli(
        ['get', 'dump.sql', '--url', baseUrl, '--no-autostart', '--stdout'],
        {
          stdout: stdoutStreamMode,
          stderr: stderrStdoutMode,
          cwd: workDir,
          progressOptions: { throttleMs: 0 },
        },
      );
      assert.equal(codeStdoutMode, 0);
      assert.equal(stdoutStreamMode.getText(), 'SELECT 1;\n');
      assert.equal(stderrStdoutMode.getText(), '');

      // 8. --qr, --qr-pin, --qr-expire end-to-end (human mode, missing qrcode-terminal fallback, and --json hygiene)
      const qrFile = path.join(workDir, 'handoff.txt');
      fs.writeFileSync(qrFile, 'scan me');

      const stdoutQr = createCaptureStream();
      const stderrQr = createCaptureStream({ isTTY: true });
      const codeQr = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--qr',
          '--qr-pin',
          '7391',
          '--qr-expire',
          '15m',
          qrFile,
        ],
        {
          stdout: stdoutQr,
          stderr: stderrQr,
          cwd: workDir,
        },
      );
      assert.equal(codeQr, 0, stderrQr.getText());
      const qrOut = stdoutQr.getText();
      assert.match(
        qrOut,
        /Share link:\s+https?:\/\/[^/\s]+:\d+\/s\/[A-Za-z0-9_-]+/,
      );
      assert.match(qrOut, /Expires in:\s+15m/);
      assert.doesNotMatch(qrOut, /Downloads:/);
      assert.match(qrOut, /Share PIN:\s+7391/);
      assert.ok(qrOut.includes('\u2588') || qrOut.includes('\u2580'));

      // 3d expiry with --qr-max-downloads 5 in human-readable mode
      const stdoutQrCap = createCaptureStream();
      const stderrQrCap = createCaptureStream();
      const codeQrCap = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--qr-expire',
          '3d',
          '--qr-max-downloads',
          '5',
          qrFile,
        ],
        {
          stdout: stdoutQrCap,
          stderr: stderrQrCap,
          cwd: workDir,
          qrModule: null,
        },
      );
      assert.equal(codeQrCap, 0, stderrQrCap.getText());
      const qrCapOut = stdoutQrCap.getText();
      assert.match(qrCapOut, /Share link:\s+https?:\/\/[^/\s]+:\d+\/s\//);
      assert.match(qrCapOut, /Expires in:\s+3d/);
      assert.match(qrCapOut, /Downloads:\s+max 5/);

      // 7d expiry with --qr-single-use in human-readable mode
      const stdoutQrSingle = createCaptureStream();
      const stderrQrSingle = createCaptureStream();
      const codeQrSingle = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--qr-expire',
          '7d',
          '--qr-single-use',
          qrFile,
        ],
        {
          stdout: stdoutQrSingle,
          stderr: stderrQrSingle,
          cwd: workDir,
          qrModule: null,
        },
      );
      assert.equal(codeQrSingle, 0, stderrQrSingle.getText());
      const qrSingleOut = stdoutQrSingle.getText();
      assert.match(qrSingleOut, /Share link:\s+https?:\/\/[^/\s]+:\d+\/s\//);
      assert.match(qrSingleOut, /Expires in:\s+7d/);
      assert.match(qrSingleOut, /Downloads:\s+1 \(single-use\)/);

      // Plain URL fallback when qrcode-terminal is unavailable
      const stdoutQrFallback = createCaptureStream();
      const stderrQrFallback = createCaptureStream();
      const codeQrFallback = await runCli(
        ['send', '--url', baseUrl, '--no-autostart', '--qr', qrFile],
        {
          stdout: stdoutQrFallback,
          stderr: stderrQrFallback,
          cwd: workDir,
          qrModule: null,
        },
      );
      assert.equal(codeQrFallback, 0, stderrQrFallback.getText());
      const qrFallbackOut = stdoutQrFallback.getText();
      assert.match(qrFallbackOut, /Share link:\s+https?:\/\/[^/\s]+:\d+\/s\//);
      assert.equal(qrFallbackOut.includes('\u2588'), false);

      // --json mode never writes progress bars or QR art to stdout
      const stdoutQrJson = createCaptureStream();
      const stderrQrJson = createCaptureStream({ isTTY: true });
      const codeQrJson = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--qr',
          '--qr-pin',
          '1234',
          '--json',
          qrFile,
        ],
        {
          stdout: stdoutQrJson,
          stderr: stderrQrJson,
          cwd: workDir,
        },
      );
      assert.equal(codeQrJson, 0, stderrQrJson.getText());
      assert.equal(stderrQrJson.getText(), '');
      const qrJsonParsed = JSON.parse(stdoutQrJson.getText());
      assert.ok(qrJsonParsed.shareLink);
      assert.match(qrJsonParsed.shareLink.url, /^https?:\/\/[^/\s]+:\d+\/s\//);
      assert.equal(qrJsonParsed.shareLink.requirePin, true);
      assert.equal(qrJsonParsed.shareLink.pin, '1234');
      assert.equal(qrJsonParsed.shareLink.maxDownloads, null);
      assert.equal(qrJsonParsed.shareLink.singleUse, false);
      assert.equal(stdoutQrJson.getText().includes('\u2588'), false);

      // --json mode with 7d expiry and --qr-max-downloads 5
      const stdoutQrCapJson = createCaptureStream();
      const stderrQrCapJson = createCaptureStream();
      const codeQrCapJson = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--qr-expire',
          '7d',
          '--qr-max-downloads',
          '5',
          '--json',
          qrFile,
        ],
        {
          stdout: stdoutQrCapJson,
          stderr: stderrQrCapJson,
          cwd: workDir,
        },
      );
      assert.equal(codeQrCapJson, 0, stderrQrCapJson.getText());
      const qrCapJsonParsed = JSON.parse(stdoutQrCapJson.getText());
      assert.equal(qrCapJsonParsed.shareLink.expiresIn, '7d');
      assert.equal(qrCapJsonParsed.shareLink.maxDownloads, 5);
      assert.equal(qrCapJsonParsed.shareLink.singleUse, false);

      // --json mode with --qr-single-use
      const stdoutQrSingleJson = createCaptureStream();
      const stderrQrSingleJson = createCaptureStream();
      const codeQrSingleJson = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--qr-single-use',
          '--json',
          qrFile,
        ],
        {
          stdout: stdoutQrSingleJson,
          stderr: stderrQrSingleJson,
          cwd: workDir,
        },
      );
      assert.equal(codeQrSingleJson, 0, stderrQrSingleJson.getText());
      const qrSingleJsonParsed = JSON.parse(stdoutQrSingleJson.getText());
      assert.equal(qrSingleJsonParsed.shareLink.maxDownloads, 1);
      assert.equal(qrSingleJsonParsed.shareLink.singleUse, true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('CLI connection target and transfer abort helpers', () => {
  it('handles pre-aborted io.signal in get and send without leaking SIGINT or abort listeners', async () => {
    const workDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'cli-abort-cleanup-'),
    );
    const sampleFile = path.join(workDir, 'sample.txt');
    fs.writeFileSync(sampleFile, 'hello abort');

    const readyProbe = async () => ({
      status: 'ready',
      info: { hostname: 'test-host' },
    });

    const createTrackedPreAbortedSignal = () => {
      const controller = new AbortController();
      controller.abort();
      let addCount = 0;
      let removeCount = 0;
      const origAdd = controller.signal.addEventListener.bind(
        controller.signal,
      );
      const origRemove = controller.signal.removeEventListener.bind(
        controller.signal,
      );
      controller.signal.addEventListener = (...args) => {
        addCount += 1;
        return origAdd(...args);
      };
      controller.signal.removeEventListener = (...args) => {
        removeCount += 1;
        return origRemove(...args);
      };
      return {
        signal: controller.signal,
        getAddCount: () => addCount,
        getRemoveCount: () => removeCount,
      };
    };

    // 1. Pre-aborted signal in `get`
    const getSignalTracker = createTrackedPreAbortedSignal();
    const getSigIntBefore = process.listenerCount('SIGINT');
    let getObservedSignal = null;
    const getStdout = createCaptureStream();
    const getStderr = createCaptureStream();
    const getCode = await runCli(
      ['get', '--url', 'http://127.0.0.1:5050', '--no-autostart', 'sample.txt'],
      {
        stdout: getStdout,
        stderr: getStderr,
        cwd: workDir,
        probeImpl: readyProbe,
        signal: getSignalTracker.signal,
        fetchImpl: async (_url, init) => {
          getObservedSignal = init && init.signal;
          if (init && init.signal && init.signal.aborted) {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            throw err;
          }
          return new Response(JSON.stringify({ files: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      },
    );
    assert.equal(getCode, 1);
    assert.equal(process.listenerCount('SIGINT'), getSigIntBefore);
    assert.equal(getSignalTracker.getAddCount(), 0);
    assert.equal(getSignalTracker.getRemoveCount(), 0);
    if (getObservedSignal) {
      assert.equal(getObservedSignal.aborted, true);
    }

    // 2. Pre-aborted signal in `send`
    const sendSignalTracker = createTrackedPreAbortedSignal();
    const sendSigIntBefore = process.listenerCount('SIGINT');
    const sendStdout = createCaptureStream();
    const sendStderr = createCaptureStream();
    const sendCode = await runCli(
      ['send', '--url', 'http://127.0.0.1:5050', '--no-autostart', sampleFile],
      {
        stdout: sendStdout,
        stderr: sendStderr,
        cwd: workDir,
        disableLocalStage: true,
        probeImpl: readyProbe,
        signal: sendSignalTracker.signal,
        fetchImpl: async (_url, init) => {
          if (init && init.signal && init.signal.aborted) {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            throw err;
          }
          return new Response(JSON.stringify({ files: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      },
    );
    assert.equal(sendCode, 1);
    assert.equal(process.listenerCount('SIGINT'), sendSigIntBefore);
    assert.equal(sendSignalTracker.getAddCount(), 0);
    assert.equal(sendSignalTracker.getRemoveCount(), 0);
  });

  it('removes SIGINT and external abort listeners after get and send complete or fail', async () => {
    const workDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'cli-sigint-cleanup-'),
    );
    const sampleFile = path.join(workDir, 'hello.txt');
    fs.writeFileSync(sampleFile, 'hello world');

    const readyProbe = async () => ({
      status: 'ready',
      info: { hostname: 'test-host' },
    });

    const controller = new AbortController();
    let activeAbortListeners = 0;
    const origAdd = controller.signal.addEventListener.bind(controller.signal);
    const origRemove = controller.signal.removeEventListener.bind(
      controller.signal,
    );
    controller.signal.addEventListener = (...args) => {
      activeAbortListeners += 1;
      return origAdd(...args);
    };
    controller.signal.removeEventListener = (...args) => {
      activeAbortListeners -= 1;
      return origRemove(...args);
    };

    const sigIntBefore = process.listenerCount('SIGINT');
    const getCode = await runCli(
      ['get', '--url', 'http://127.0.0.1:5050', '--no-autostart', '--all'],
      {
        stdout: createCaptureStream(),
        stderr: createCaptureStream(),
        cwd: workDir,
        probeImpl: readyProbe,
        signal: controller.signal,
        fetchImpl: async () =>
          new Response(JSON.stringify({ files: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      },
    );
    assert.equal(getCode, 0);
    assert.equal(process.listenerCount('SIGINT'), sigIntBefore);
    assert.equal(activeAbortListeners, 0);

    const sendCode = await runCli(
      ['send', '--url', 'http://127.0.0.1:5050', '--no-autostart', sampleFile],
      {
        stdout: createCaptureStream(),
        stderr: createCaptureStream(),
        cwd: workDir,
        disableLocalStage: true,
        probeImpl: readyProbe,
        signal: controller.signal,
        fetchImpl: async () => {
          throw new Error('simulated upload failure');
        },
      },
    );
    assert.equal(sendCode, 1);
    assert.equal(process.listenerCount('SIGINT'), sigIntBefore);
    assert.equal(activeAbortListeners, 0);
  });

  it('validates clipboard push and send inputs before ensuring the server is running', async () => {
    let probeCalls = 0;
    const countingProbe = async () => {
      probeCalls += 1;
      return { status: 'ready', info: { hostname: 'test-host' } };
    };

    // clipboard push with empty text fails before probing/starting the server
    const clipStderr = createCaptureStream();
    const clipCode = await runCli(
      ['clipboard', '--url', 'http://127.0.0.1:5050', '-t', ''],
      {
        stdout: createCaptureStream(),
        stderr: clipStderr,
        stdin: Object.assign(Readable.from([]), { isTTY: true }),
        probeImpl: countingProbe,
      },
    );
    assert.equal(clipCode, 1);
    assert.match(clipStderr.getText(), /Clipboard text is required/i);
    assert.equal(probeCalls, 0);

    // send with no paths on TTY fails before probing/starting the server
    const sendStderr = createCaptureStream();
    const sendCode = await runCli(['send', '--url', 'http://127.0.0.1:5050'], {
      stdout: createCaptureStream(),
      stderr: sendStderr,
      stdin: Object.assign(Readable.from([]), { isTTY: true }),
      probeImpl: countingProbe,
    });
    assert.equal(sendCode, 1);
    assert.match(sendStderr.getText(), /At least one file or folder path/i);
    assert.equal(probeCalls, 0);
  });

  it('parses --git and --follow-symlinks flags and evaluates layered .gitignore rules', () => {
    const defaultSend = parseArgs(['send', './folder']);
    assert.equal(defaultSend.git, false);
    assert.equal(defaultSend.followSymlinks, false);

    const enabledSend = parseArgs([
      'send',
      '--git',
      '--follow-symlinks',
      './folder',
    ]);
    assert.equal(enabledSend.git, true);
    assert.equal(enabledSend.followSymlinks, true);

    const rootLayer = compileGitignoreLayer(
      [
        '# comment',
        '*.log',
        '!keep.log',
        '/anchored.txt',
        'dist/',
        'cache/**',
        '\\#literal.txt',
      ].join('\n'),
      '',
    );
    const subLayer = compileGitignoreLayer('!sub.log\n*.bak\n', 'sub');
    const layers = [rootLayer, subLayer];

    assert.equal(isGitignored(layers, 'app.log', false), true);
    assert.equal(isGitignored(layers, 'keep.log', false), false);
    assert.equal(isGitignored(layers, 'anchored.txt', false), true);
    assert.equal(isGitignored(layers, 'sub/anchored.txt', false), false);
    assert.equal(isGitignored(layers, 'dist', true), true);
    assert.equal(isGitignored(layers, 'dist', false), false);
    assert.equal(isGitignored(layers, 'cache', true), false);
    assert.equal(isGitignored(layers, 'cache/entry.bin', false), true);
    assert.equal(isGitignored(layers, '#literal.txt', false), true);
    assert.equal(isGitignored(layers, 'sub/sub.log', false), false);
    assert.equal(isGitignored(layers, 'sub/old.bak', false), true);
    assert.equal(isGitignored(layers, 'root.bak', false), false);
  });

  it('reports skippedSymlinks in CLI text and JSON output and bypasses host staging for --git and --follow-symlinks', async () => {
    const workDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'cli-git-symlink-e2e-'),
    );
    const outsideFile = path.join(workDir, 'outside.txt');
    fs.writeFileSync(outsideFile, 'outside');

    const folder = path.join(workDir, 'workspace');
    fs.mkdirSync(path.join(folder, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(folder, '.gitignore'), '*.log\n!keep.log\n');
    fs.writeFileSync(path.join(folder, 'index.txt'), 'hello');
    fs.writeFileSync(path.join(folder, 'drop.log'), 'ignored');
    fs.writeFileSync(path.join(folder, 'keep.log'), 'kept');
    fs.symlinkSync(
      path.join(folder, 'index.txt'),
      path.join(folder, 'safe-link.txt'),
    );
    fs.symlinkSync(outsideFile, path.join(folder, 'escape-link.txt'));

    const httpServer = await new Promise((resolve) => {
      const s = server.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = httpServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. --git + --follow-symlinks JSON output uploads safe-link.txt & keep.log, excludes drop.log, skips escape-link.txt
      const jsonOut = createCaptureStream();
      const jsonErr = createCaptureStream();
      const seenUrls = [];
      const jsonCode = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--git',
          '--follow-symlinks',
          '--json',
          folder,
        ],
        {
          stdout: jsonOut,
          stderr: jsonErr,
          cwd: workDir,
          fetchImpl: async (url, init) => {
            seenUrls.push(String(url));
            return fetch(url, init);
          },
        },
      );
      assert.equal(jsonCode, 0, jsonErr.getText());
      assert.equal(
        seenUrls.some((u) => u.includes('/api/host/stage')),
        false,
        '--git / --follow-symlinks should bypass /api/host/stage',
      );
      const payload = JSON.parse(jsonOut.getText());
      assert.deepEqual(payload.files.map((f) => f.relativePath).sort(), [
        'workspace/index.txt',
        'workspace/keep.log',
        'workspace/safe-link.txt',
      ]);
      assert.deepEqual(payload.skippedHidden, ['workspace/.gitignore']);
      assert.deepEqual(payload.skippedSymlinks, ['workspace/escape-link.txt']);

      // 2. Default send reports skippedSymlinks in text output
      const textOut = createCaptureStream();
      const textErr = createCaptureStream();
      const textCode = await runCli(
        ['send', '--url', baseUrl, '--no-autostart', '--no-progress', folder],
        {
          stdout: textOut,
          stderr: textErr,
          cwd: workDir,
          disableLocalStage: true,
        },
      );
      assert.equal(textCode, 0, textErr.getText());
      assert.match(textOut.getText(), /Skipped 2 symlink\(s\)/);
      assert.match(textOut.getText(), /--follow-symlinks/);

      // 3. --follow-symlinks text output reports unsafe/broken symlinks clearly
      const followTextOut = createCaptureStream();
      const followTextErr = createCaptureStream();
      const followTextCode = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--no-progress',
          '--follow-symlinks',
          folder,
        ],
        {
          stdout: followTextOut,
          stderr: followTextErr,
          cwd: workDir,
        },
      );
      assert.equal(followTextCode, 0, followTextErr.getText());
      assert.match(
        followTextOut.getText(),
        /Skipped 1 unsafe or broken symlink\(s\)\./,
      );
      assert.match(
        followTextOut.getText(),
        /workspace\/escape-link\.txt \(outside root\)/,
      );
      assert.deepEqual(payload.skippedSymlinkDetails, [
        { path: 'workspace/escape-link.txt', reason: 'outside_root' },
      ]);
      assert.equal(payload.excludedCount, 1);

      // 4. Nested repository folder with --git prints excludedCount in human-readable output
      const repoDir = path.join(workDir, 'nested-repo');
      const subPkg = path.join(repoDir, 'packages', 'web');
      fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
      fs.mkdirSync(path.join(subPkg, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, '.gitignore'), 'dist/\n*.log\n');
      fs.writeFileSync(path.join(subPkg, 'index.js'), 'export default 1;\n');
      fs.writeFileSync(path.join(subPkg, 'debug.log'), 'ignored log');
      fs.writeFileSync(path.join(subPkg, 'dist', 'bundle.js'), 'ignored dist');

      const gitTextOut = createCaptureStream();
      const gitTextErr = createCaptureStream();
      const gitTextCode = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--no-progress',
          '--git',
          subPkg,
        ],
        {
          stdout: gitTextOut,
          stderr: gitTextErr,
          cwd: repoDir,
        },
      );
      assert.equal(gitTextCode, 0, gitTextErr.getText());
      assert.match(gitTextOut.getText(), /Uploaded 1 file\(s\)/);
      assert.match(gitTextOut.getText(), /web\/index\.js/);
      assert.match(
        gitTextOut.getText(),
        /Excluded 2 item\(s\) by \.gitignore rules\./,
      );

      // 5. More than 5 skipped symlinks displays first 5 with reasons and remaining count
      const manyLinksDir = path.join(workDir, 'many-links');
      fs.mkdirSync(path.join(manyLinksDir, 'loop-dir'), { recursive: true });
      fs.writeFileSync(path.join(manyLinksDir, 'real.txt'), 'ok');
      fs.symlinkSync(
        path.join(manyLinksDir, 'missing-1.txt'),
        path.join(manyLinksDir, 'a-broken-1.txt'),
      );
      fs.symlinkSync(
        path.join(manyLinksDir, 'missing-2.txt'),
        path.join(manyLinksDir, 'b-broken-2.txt'),
      );
      fs.symlinkSync(outsideFile, path.join(manyLinksDir, 'c-outside-1.txt'));
      fs.symlinkSync(outsideFile, path.join(manyLinksDir, 'd-outside-2.txt'));
      fs.symlinkSync(outsideFile, path.join(manyLinksDir, 'e-outside-3.txt'));
      fs.symlinkSync(
        manyLinksDir,
        path.join(manyLinksDir, 'loop-dir', 'f-cycle'),
      );

      const capOut = createCaptureStream();
      const capErr = createCaptureStream();
      const capCode = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--no-progress',
          '--follow-symlinks',
          manyLinksDir,
        ],
        {
          stdout: capOut,
          stderr: capErr,
          cwd: workDir,
        },
      );
      assert.equal(capCode, 0, capErr.getText());
      const capText = capOut.getText();
      assert.match(capText, /Skipped 6 unsafe or broken symlink\(s\)\./);
      assert.match(capText, /\(broken target\)/);
      assert.match(capText, /\(outside root\)/);
      assert.match(capText, /\.\.\. and 1 more/);

      const capJsonOut = createCaptureStream();
      const capJsonErr = createCaptureStream();
      const capJsonCode = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--follow-symlinks',
          '--json',
          manyLinksDir,
        ],
        {
          stdout: capJsonOut,
          stderr: capJsonErr,
          cwd: workDir,
        },
      );
      assert.equal(capJsonCode, 0, capJsonErr.getText());
      const capJson = JSON.parse(capJsonOut.getText());
      assert.equal(capJson.skippedSymlinks.length, 6);
      assert.equal(capJson.skippedSymlinkDetails.length, 6);
      assert.ok(
        capJson.skippedSymlinkDetails.some((d) => d.reason === 'cycle'),
      );
      assert.ok(
        capJson.skippedSymlinkDetails.some((d) => d.reason === 'broken'),
      );
      assert.ok(
        capJson.skippedSymlinkDetails.some((d) => d.reason === 'outside_root'),
      );
    } finally {
      if (typeof httpServer.closeAllConnections === 'function') {
        httpServer.closeAllConnections();
      }
      await new Promise((resolve) => httpServer.close(resolve));
    }
  });
});

describe('CLI send --qr --wait and --ephemeral flows', () => {
  it('parses and validates --wait, --wait-timeout, and --ephemeral flags', () => {
    const parsedWait = parseArgs([
      'send',
      '--qr',
      '--qr-single-use',
      '--wait',
      '--wait-timeout',
      '5s',
      '--ephemeral',
      'file.txt',
    ]);
    assert.equal(parsedWait.qr, true);
    assert.equal(parsedWait.qrSingleUse, true);
    assert.equal(parsedWait.wait, true);
    assert.equal(parsedWait.waitTimeout, '5s');
    assert.equal(parsedWait.waitTimeoutMs, 5000);
    assert.equal(parsedWait.ephemeral, true);

    // --ephemeral defaults to single-use when no cap is given
    const parsedEphDefault = parseArgs([
      'send',
      '--qr',
      '--ephemeral',
      'file.txt',
    ]);
    assert.equal(parsedEphDefault.ephemeral, true);
    assert.equal(parsedEphDefault.qrSingleUse, true);
    assert.equal(parsedEphDefault.qrMaxDownloads, null);

    // --ephemeral with --qr-max-downloads preserves the explicit cap
    const parsedEphCap = parseArgs([
      'send',
      '--qr',
      '--qr-max-downloads',
      '2',
      '--ephemeral',
      'file.txt',
    ]);
    assert.equal(parsedEphCap.ephemeral, true);
    assert.equal(parsedEphCap.qrMaxDownloads, 2);
    assert.equal(parsedEphCap.qrSingleUse, false);

    // Rejects --wait, --wait-timeout, and --ephemeral without --qr
    assert.throws(
      () => parseArgs(['send', '--wait', 'file.txt']),
      /--wait requires --qr/i,
    );
    assert.throws(
      () => parseArgs(['send', '--ephemeral', 'file.txt']),
      /--ephemeral requires --qr/i,
    );
    assert.throws(
      () => parseArgs(['send', '--qr', '--wait-timeout', '5s', 'file.txt']),
      /--wait-timeout requires --wait/i,
    );
    assert.throws(
      () =>
        parseArgs([
          'send',
          '--qr',
          '--wait',
          '--wait-timeout',
          'bogus',
          'file.txt',
        ]),
      /Invalid duration for --wait-timeout/i,
    );
  });

  it('blocks with --wait until download finishes, supports --wait-timeout, SIGINT revocation, --json receipt, and polling fallback', async () => {
    const EventEmitter = require('node:events');
    const { clearShareLinks } = require('../../server/security/shareLinks');

    clearShareLinks();

    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    fs.mkdirSync(uploadsDir, { recursive: true });
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'cli-wait-work-'));
    const sampleFile = path.join(workDir, 'report.txt');
    fs.writeFileSync(sampleFile, 'ephemeral-report-data');

    const waitUntil = async (fn, timeoutMs = 2500) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (fn()) return true;
        await new Promise((r) => setTimeout(r, 20));
      }
      return fn();
    };

    try {
      // 1. Single-use --wait --ephemeral blocks until download finishes, exits 0, and purges file
      const stdout1 = createCaptureStream();
      const stderr1 = createCaptureStream();
      const cliPromise1 = runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--qr',
          '--qr-single-use',
          '--wait',
          '--ephemeral',
          sampleFile,
        ],
        { stdout: stdout1, stderr: stderr1, cwd: workDir, qrModule: null },
      );

      assert.equal(
        await waitUntil(() => /Share link:/.test(stdout1.getText())),
        true,
      );
      const match1 = /\/s\/([^\s]+)/.exec(stdout1.getText());
      assert.ok(match1, 'Expected share token in stdout');
      const token1 = match1[1];

      const dl1 = await fetch(
        `${baseUrl}/api/share/${encodeURIComponent(token1)}/download`,
      );
      assert.equal(dl1.status, 200);
      assert.equal(await dl1.text(), 'ephemeral-report-data');

      const code1 = await cliPromise1;
      assert.equal(code1, 0, stderr1.getText());
      assert.match(stdout1.getText(), /Transfer confirmed \(1\/1 completed\)/i);
      assert.equal(
        await waitUntil(
          () => !fs.existsSync(path.join(uploadsDir, 'report.txt')),
        ),
        true,
        'Ephemeral file must be purged after single-use download',
      );

      // 2. --wait-timeout exits 124 when no recipient downloads
      const stdout2 = createCaptureStream();
      const stderr2 = createCaptureStream();
      const code2 = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--qr',
          '--wait',
          '--wait-timeout',
          '150ms',
          sampleFile,
        ],
        { stdout: stdout2, stderr: stderr2, cwd: workDir, qrModule: null },
      );
      assert.equal(code2, 124);
      assert.match(
        stderr2.getText(),
        /Timed out waiting for recipient download/i,
      );

      // 3. SIGINT during --wait --ephemeral revokes link, purges file, and exits 130
      const abortFile = path.join(workDir, 'abort-me.txt');
      fs.writeFileSync(abortFile, 'abort-payload');
      const signalTarget = new EventEmitter();
      const stdout3 = createCaptureStream();
      const stderr3 = createCaptureStream();
      const cliPromise3 = runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--qr',
          '--qr-single-use',
          '--wait',
          '--ephemeral',
          abortFile,
        ],
        {
          stdout: stdout3,
          stderr: stderr3,
          cwd: workDir,
          qrModule: null,
          signalTarget,
        },
      );

      assert.equal(
        await waitUntil(() =>
          /Waiting for recipient download/.test(stdout3.getText()),
        ),
        true,
      );
      signalTarget.emit('SIGINT');
      const code3 = await cliPromise3;
      assert.equal(code3, 130);
      assert.match(stderr3.getText(), /Aborted waiting for download/i);
      assert.equal(
        await waitUntil(
          () => !fs.existsSync(path.join(uploadsDir, 'abort-me.txt')),
        ),
        true,
        'Ephemeral file must be purged when aborted via SIGINT',
      );

      // 4. Rejects send --qr --wait --json immediately before uploading files
      const rejectFile = path.join(workDir, 'never-uploaded.txt');
      fs.writeFileSync(rejectFile, 'should-not-upload');
      const stdoutReject = createCaptureStream();
      const stderrReject = createCaptureStream();
      const codeReject = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--qr',
          '--wait',
          '--json',
          rejectFile,
        ],
        {
          stdout: stdoutReject,
          stderr: stderrReject,
          cwd: workDir,
          qrModule: null,
        },
      );
      assert.equal(codeReject, 1);
      assert.equal(stdoutReject.getText(), '');
      assert.match(
        stderrReject.getText(),
        /Cannot combine --wait with --json.*airbridge wait/i,
      );
      assert.equal(
        fs.existsSync(path.join(uploadsDir, 'never-uploaded.txt')),
        false,
        'Rejected send --qr --wait --json must not upload files',
      );

      // 5. Two-step send --qr --json + wait <id> --json with SSE drop falls back to polling GET /api/share-links/:id and emits one valid JSON object per command
      const pollFile = path.join(workDir, 'poll-receipt.txt');
      fs.writeFileSync(pollFile, 'poll-payload');
      const stdoutSend = createCaptureStream();
      const stderrSend = createCaptureStream();
      const codeSend = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--qr',
          '--qr-single-use',
          '--json',
          pollFile,
        ],
        {
          stdout: stdoutSend,
          stderr: stderrSend,
          cwd: workDir,
          qrModule: null,
        },
      );
      assert.equal(codeSend, 0, stderrSend.getText());
      const sendJson = JSON.parse(stdoutSend.getText());
      assert.ok(sendJson.shareLink && sendJson.shareLink.id);
      assert.ok(sendJson.shareLink.token);

      const stdout4 = createCaptureStream();
      const stderr4 = createCaptureStream();
      let pollStarted = false;
      const droppingSseFetch = async (input, init) => {
        const urlStr = String(input);
        if (urlStr.includes('/events')) {
          throw new Error('simulated SSE disconnect');
        }
        if (urlStr.includes(`/api/share-links/${sendJson.shareLink.id}`)) {
          pollStarted = true;
        }
        return fetch(input, init);
      };

      const cliPromise4 = runCli(
        [
          'wait',
          sendJson.shareLink.id,
          '--url',
          baseUrl,
          '--no-autostart',
          '--json',
        ],
        {
          stdout: stdout4,
          stderr: stderr4,
          cwd: workDir,
          fetchImpl: droppingSseFetch,
          waitPollIntervalMs: 30,
        },
      );

      assert.equal(await waitUntil(() => pollStarted), true);
      const dl4 = await fetch(
        `${baseUrl}/api/share/${encodeURIComponent(sendJson.shareLink.token)}/download`,
      );
      assert.equal(dl4.status, 200);
      assert.equal(await dl4.text(), 'poll-payload');

      const code4 = await cliPromise4;
      assert.equal(code4, 0, stderr4.getText());
      const jsonOut = JSON.parse(stdout4.getText());
      assert.equal(jsonOut.status, 'completed');
      assert.equal(jsonOut.completedDownloads, 1);
      assert.equal(jsonOut.targetDownloads, 1);
      assert.equal(jsonOut.shareLink.id, sendJson.shareLink.id);

      // 6. wait <token> --json resolves by token and completes on download
      const tokenFile = path.join(workDir, 'wait-by-token.txt');
      fs.writeFileSync(tokenFile, 'token-payload');
      const stdoutSendTok = createCaptureStream();
      const stderrSendTok = createCaptureStream();
      assert.equal(
        await runCli(
          [
            'send',
            '--url',
            baseUrl,
            '--no-autostart',
            '--qr',
            '--qr-single-use',
            '--json',
            tokenFile,
          ],
          {
            stdout: stdoutSendTok,
            stderr: stderrSendTok,
            cwd: workDir,
            qrModule: null,
          },
        ),
        0,
      );
      const tokJson = JSON.parse(stdoutSendTok.getText());
      const stdoutWaitTok = createCaptureStream();
      const stderrWaitTok = createCaptureStream();
      const waitTokPromise = runCli(
        [
          'wait',
          tokJson.shareLink.token,
          '--url',
          baseUrl,
          '--no-autostart',
          '--json',
        ],
        {
          stdout: stdoutWaitTok,
          stderr: stderrWaitTok,
          cwd: workDir,
          waitPollIntervalMs: 30,
        },
      );
      await new Promise((r) => setTimeout(r, 40));
      const dlTok = await fetch(
        `${baseUrl}/api/share/${encodeURIComponent(tokJson.shareLink.token)}/download`,
      );
      assert.equal(dlTok.status, 200);
      assert.equal(await dlTok.text(), 'token-payload');
      assert.equal(await waitTokPromise, 0, stderrWaitTok.getText());
      const waitTokOut = JSON.parse(stdoutWaitTok.getText());
      assert.equal(waitTokOut.status, 'completed');
      assert.equal(waitTokOut.shareLink.id, tokJson.shareLink.id);

      // 7. Ephemeral timeout on send --qr --ephemeral --wait revokes link, purges file, reports revocation, exits 124
      const ephTimeoutFile = path.join(workDir, 'ephemeral-timeout.txt');
      fs.writeFileSync(ephTimeoutFile, 'timeout-purge-data');
      const stdoutEphTo = createCaptureStream();
      const stderrEphTo = createCaptureStream();
      const codeEphTo = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--qr',
          '--ephemeral',
          '--wait',
          '--wait-timeout',
          '150ms',
          ephTimeoutFile,
        ],
        {
          stdout: stdoutEphTo,
          stderr: stderrEphTo,
          cwd: workDir,
          qrModule: null,
        },
      );
      assert.equal(codeEphTo, 124);
      assert.match(
        stderrEphTo.getText(),
        /Timed out waiting for recipient download.*Share link revoked and ephemeral file\(s\) purged/i,
      );
      assert.equal(
        await waitUntil(
          () => !fs.existsSync(path.join(uploadsDir, 'ephemeral-timeout.txt')),
        ),
        true,
        'Ephemeral file must be purged when send --wait times out',
      );

      // 8. Ephemeral timeout on wait <id> --ephemeral --wait-timeout --json revokes link, purges file, sets revoked: true, exits 124
      const ephWaitFile = path.join(workDir, 'ephemeral-wait-timeout.txt');
      fs.writeFileSync(ephWaitFile, 'wait-timeout-purge');
      const stdoutSendEph = createCaptureStream();
      const stderrSendEph = createCaptureStream();
      assert.equal(
        await runCli(
          [
            'send',
            '--url',
            baseUrl,
            '--no-autostart',
            '--qr',
            '--ephemeral',
            '--json',
            ephWaitFile,
          ],
          {
            stdout: stdoutSendEph,
            stderr: stderrSendEph,
            cwd: workDir,
            qrModule: null,
          },
        ),
        0,
      );
      const sendEphJson = JSON.parse(stdoutSendEph.getText());
      const stdoutWaitEph = createCaptureStream();
      const stderrWaitEph = createCaptureStream();
      const codeWaitEph = await runCli(
        [
          'wait',
          sendEphJson.shareLink.id,
          '--url',
          baseUrl,
          '--no-autostart',
          '--ephemeral',
          '--wait-timeout',
          '150ms',
          '--json',
        ],
        { stdout: stdoutWaitEph, stderr: stderrWaitEph, cwd: workDir },
      );
      assert.equal(codeWaitEph, 124);
      const waitEphJson = JSON.parse(stdoutWaitEph.getText());
      assert.equal(waitEphJson.status, 'timeout');
      assert.equal(waitEphJson.ephemeral, true);
      assert.equal(waitEphJson.revoked, true);
      assert.equal(
        await waitUntil(
          () =>
            !fs.existsSync(path.join(uploadsDir, 'ephemeral-wait-timeout.txt')),
        ),
        true,
        'Ephemeral file must be purged when wait times out',
      );

      // 9. When ephemeral revocation fails on timeout, human mode warns link may still be active and JSON sets revoked: false (exit 124)
      const ephFailFile = path.join(workDir, 'ephemeral-revoke-fail.txt');
      fs.writeFileSync(ephFailFile, 'revoke-fail-data');
      const failingRevokeFetch = async (input, init) => {
        if (
          String(input).includes('/api/share-links/') &&
          init?.method === 'DELETE'
        ) {
          return new Response(
            JSON.stringify({ error: 'simulated revoke failure' }),
            {
              status: 500,
              headers: { 'Content-Type': 'application/json' },
            },
          );
        }
        return fetch(input, init);
      };
      const stdoutRevFail = createCaptureStream();
      const stderrRevFail = createCaptureStream();
      const codeRevFail = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--qr',
          '--ephemeral',
          '--wait',
          '--wait-timeout',
          '120ms',
          ephFailFile,
        ],
        {
          stdout: stdoutRevFail,
          stderr: stderrRevFail,
          cwd: workDir,
          qrModule: null,
          fetchImpl: failingRevokeFetch,
        },
      );
      assert.equal(codeRevFail, 124);
      assert.match(
        stderrRevFail.getText(),
        /failed to revoke ephemeral share link.*still be active/i,
      );

      const stdoutSendRevFailJson = createCaptureStream();
      assert.equal(
        await runCli(
          [
            'send',
            '--url',
            baseUrl,
            '--no-autostart',
            '--qr',
            '--ephemeral',
            '--json',
            ephFailFile,
          ],
          {
            stdout: stdoutSendRevFailJson,
            stderr: createCaptureStream(),
            cwd: workDir,
            qrModule: null,
          },
        ),
        0,
      );
      const revFailLink = JSON.parse(stdoutSendRevFailJson.getText()).shareLink;
      const stdoutWaitRevFail = createCaptureStream();
      const codeWaitRevFail = await runCli(
        [
          'wait',
          revFailLink.id,
          '--url',
          baseUrl,
          '--no-autostart',
          '--ephemeral',
          '--wait-timeout',
          '400ms',
          '--json',
        ],
        {
          stdout: stdoutWaitRevFail,
          stderr: createCaptureStream(),
          cwd: workDir,
          fetchImpl: failingRevokeFetch,
        },
      );
      assert.equal(codeWaitRevFail, 124);
      const waitRevFailJson = JSON.parse(stdoutWaitRevFail.getText());
      assert.equal(waitRevFailJson.status, 'timeout');
      assert.equal(waitRevFailJson.ephemeral, true);
      assert.equal(waitRevFailJson.revoked, false);
    } finally {
      clearShareLinks();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('terminates polling fallback on HTTP 401, 403, repeated 5xx, and network errors with bounded backoff', async () => {
    const { waitForShareReceipts } = require('../lib/shareWait');
    const baseUrl = 'http://127.0.0.1:5050';
    const shareLink = { id: 'link-err-1', token: 'tok-err-1' };

    // 1. HTTP 401 terminates immediately on first poll
    let polls401 = 0;
    const receipt401 = await waitForShareReceipts({
      baseUrl,
      shareLink,
      pollIntervalMs: 10,
      fetchImpl: async (input) => {
        if (String(input).includes('/events')) {
          throw new Error('sse disconnected');
        }
        polls401 += 1;
        return new Response(JSON.stringify({ error: 'PIN required' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    assert.equal(polls401, 1);
    assert.equal(receipt401.status, 'error');
    assert.equal(receipt401.statusCode, 401);
    assert.match(receipt401.error, /PIN required/i);

    // 2. HTTP 403 terminates immediately on first poll
    let polls403 = 0;
    const receipt403 = await waitForShareReceipts({
      baseUrl,
      shareLink,
      pollIntervalMs: 10,
      fetchImpl: async (input) => {
        if (String(input).includes('/events')) {
          throw new Error('sse disconnected');
        }
        polls403 += 1;
        return new Response(JSON.stringify({ error: 'Forbidden' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    assert.equal(polls403, 1);
    assert.equal(receipt403.status, 'error');
    assert.equal(receipt403.statusCode, 403);
    assert.match(receipt403.error, /Forbidden/i);

    // 3. Repeated HTTP 5xx uses bounded exponential backoff and terminates after maxPollErrors
    let polls5xx = 0;
    const timestamps5xx = [];
    const receipt5xx = await waitForShareReceipts({
      baseUrl,
      shareLink,
      pollIntervalMs: 15,
      maxPollErrors: 3,
      maxPollBackoffMs: 60,
      fetchImpl: async (input) => {
        if (String(input).includes('/events')) {
          throw new Error('sse disconnected');
        }
        polls5xx += 1;
        timestamps5xx.push(Date.now());
        return new Response(JSON.stringify({ error: 'Service unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    assert.equal(polls5xx, 3);
    assert.equal(receipt5xx.status, 'error');
    assert.equal(receipt5xx.statusCode, 503);
    assert.match(receipt5xx.error, /3 consecutive errors/i);
    assert.ok(
      timestamps5xx[2] - timestamps5xx[0] >= 35,
      'Expected exponential backoff delay across consecutive 5xx responses',
    );

    // 4. Repeated network exceptions terminate after maxPollErrors
    let pollsNet = 0;
    const receiptNet = await waitForShareReceipts({
      baseUrl,
      shareLink,
      pollIntervalMs: 10,
      maxPollErrors: 3,
      maxPollBackoffMs: 40,
      fetchImpl: async (input) => {
        if (String(input).includes('/events')) {
          throw new Error('sse disconnected');
        }
        pollsNet += 1;
        throw new Error('ECONNREFUSED');
      },
    });
    assert.equal(pollsNet, 3);
    assert.equal(receiptNet.status, 'error');
    assert.match(
      receiptNet.error,
      /3 consecutive network errors.*ECONNREFUSED/i,
    );

    // 5. Transient 5xx errors followed by 200 reset failure count and complete cleanly
    let pollsRecover = 0;
    const receiptRecover = await waitForShareReceipts({
      baseUrl,
      shareLink,
      pollIntervalMs: 10,
      maxPollErrors: 3,
      maxPollBackoffMs: 40,
      fetchImpl: async (input) => {
        if (String(input).includes('/events')) {
          throw new Error('sse disconnected');
        }
        pollsRecover += 1;
        if (pollsRecover <= 2) {
          return new Response(JSON.stringify({ error: 'temporary' }), {
            status: 502,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            downloadCount: 1,
            completedDownloads: 1,
            activeDownloads: 0,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    assert.equal(pollsRecover, 3);
    assert.equal(receiptRecover.status, 'completed');
    assert.equal(receiptRecover.completedDownloads, 1);

    // 6. runCli wait exits 1 on polling 401/403/5xx in both human and --json modes
    const makeWaitErrorFetch = (pollStatus, pollError) => {
      let pollCalls = 0;
      return async (input) => {
        const urlStr = String(input);
        if (urlStr.endsWith('/api/info')) {
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (urlStr.includes('/events')) {
          throw new Error('sse disconnected');
        }
        if (urlStr.endsWith('/api/share-links/link-cli-err')) {
          pollCalls += 1;
          if (pollCalls === 1) {
            return new Response(
              JSON.stringify({
                id: 'link-cli-err',
                token: 'tok-cli-err',
                maxDownloads: 1,
                singleUse: true,
                ephemeral: false,
                downloadCount: 0,
                completedDownloads: 0,
                activeDownloads: 0,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return new Response(JSON.stringify({ error: pollError }), {
            status: pollStatus,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        throw new Error(`Unexpected URL: ${urlStr}`);
      };
    };

    const okProbeImpl = async () => ({
      status: 'ready',
      info: { hostname: 'test-host' },
    });

    const stdoutCli401 = createCaptureStream();
    const stderrCli401 = createCaptureStream();
    const codeCli401 = await runCli(
      ['wait', 'link-cli-err', '--url', baseUrl, '--no-autostart'],
      {
        stdout: stdoutCli401,
        stderr: stderrCli401,
        probeImpl: okProbeImpl,
        fetchImpl: makeWaitErrorFetch(401, 'Room PIN required'),
        waitPollIntervalMs: 10,
      },
    );
    assert.equal(codeCli401, 1);
    assert.match(
      stderrCli401.getText(),
      /Failed while waiting for recipient download: Room PIN required/i,
    );

    const stdoutCli5xxJson = createCaptureStream();
    const stderrCli5xxJson = createCaptureStream();
    const codeCli5xxJson = await runCli(
      ['wait', 'link-cli-err', '--url', baseUrl, '--no-autostart', '--json'],
      {
        stdout: stdoutCli5xxJson,
        stderr: stderrCli5xxJson,
        probeImpl: okProbeImpl,
        fetchImpl: makeWaitErrorFetch(503, 'Backend unavailable'),
        waitPollIntervalMs: 10,
        waitMaxPollErrors: 2,
        waitMaxPollBackoffMs: 20,
      },
    );
    assert.equal(codeCli5xxJson, 1);
    const cli5xxOut = JSON.parse(stdoutCli5xxJson.getText());
    assert.equal(cli5xxOut.status, 'error');
    assert.equal(cli5xxOut.statusCode, 503);
    assert.match(cli5xxOut.error, /2 consecutive errors.*Backend unavailable/i);
  });
});
