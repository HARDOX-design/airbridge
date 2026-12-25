'use strict';

const { describe, it, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const { pathToFileURL } = require('node:url');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-e2ee-share-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { parseArgs } = require('../lib/args');
const {
  ABENC_MAGIC,
  SALT_BYTES,
  IV_BYTES,
  HEADER_BYTES,
  PBKDF2_ITERATIONS,
  isEncryptedPayloadFilename,
  stripEncryptedExtension,
  decryptBufferAesGcm,
  decryptFileAesGcm,
  resolvePassphrase,
} = require('../lib/e2ee');
const {
  parseShareLinkUrl,
  decryptExtractedFilesIfNeeded,
  downloadTargets,
} = require('../lib/receive');
const { runCli } = require('../airbridge');

const { app, stateStore, BOOT_HOST_SECRET } = require('../../server/index');
const {
  clearShareLinks,
  listShareLinks,
} = require('../../server/security/shareLinks');
const {
  resetShareLinkRateLimiters,
} = require('../../server/routes/shareLinks');
const { resetPinAttempts } = require('../../server/security/deviceRegistry');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function createCaptureStream() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  stream.getBuffer = () => Buffer.concat(chunks);
  stream.getText = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

/**
 * Encrypts a payload using WebCrypto (identical to frontend/src/utils/e2ee.ts),
 * importing frontend/src/utils/e2ee.ts directly on Node 22+ where native TS stripping is available.
 */
async function encryptWithFrontendWebCrypto(
  fileBytes,
  fileName,
  mimeType,
  passphrase,
) {
  const bytes = Buffer.isBuffer(fileBytes) ? fileBytes : Buffer.from(fileBytes);

  if (process.features && process.features.typescript) {
    const e2eeUrl = pathToFileURL(
      path.resolve(__dirname, '../../frontend/src/utils/e2ee.ts'),
    ).href;
    const frontendE2ee = await import(e2eeUrl);
    const inputFile = new File([bytes], fileName, {
      type: mimeType || 'application/octet-stream',
    });
    const encryptedFile = await frontendE2ee.encryptFileAesGcm(
      inputFile,
      passphrase,
    );
    return {
      encryptedName: encryptedFile.name,
      encryptedBytes: Buffer.from(await encryptedFile.arrayBuffer()),
      usedFrontendModule: true,
    };
  }

  // Fallback for Node 20 CI (exact same WebCrypto PBKDF2-SHA256 + AES-256-GCM framing)
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const header = new Uint8Array(HEADER_BYTES);
  header.set(ABENC_MAGIC, 0);
  header.set(salt, ABENC_MAGIC.length);
  header.set(iv, ABENC_MAGIC.length + SALT_BYTES);

  const encoder = new TextEncoder();
  const baseKey = await globalThis.crypto.subtle.importKey(
    'raw',
    encoder.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  const key = await globalThis.crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );

  const metaBytes = encoder.encode(
    JSON.stringify({
      name: fileName || 'file',
      mimeType: mimeType || 'application/octet-stream',
    }),
  );
  const plaintextFrame = new Uint8Array(4 + metaBytes.length + bytes.length);
  new DataView(plaintextFrame.buffer).setUint32(0, metaBytes.length, false);
  plaintextFrame.set(metaBytes, 4);
  plaintextFrame.set(bytes, 4 + metaBytes.length);

  const ciphertext = new Uint8Array(
    await globalThis.crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: header,
        tagLength: 128,
      },
      key,
      plaintextFrame,
    ),
  );

  const encryptedName = isEncryptedPayloadFilename(fileName)
    ? fileName
    : `${fileName || 'file'}.abenc`;
  return {
    encryptedName,
    encryptedBytes: Buffer.concat([
      Buffer.from(header),
      Buffer.from(ciphertext),
    ]),
    usedFrontendModule: false,
  };
}

/**
 * Helper to craft an ABENC1 payload with arbitrary raw metadata name (e.g. path traversal)
 * to verify resolveSafeOutputPath defense-in-depth.
 */
function craftRawAbenc1Payload({
  rawMetaName,
  mimeType = 'text/plain',
  bodyBytes,
  passphrase,
}) {
  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const header = Buffer.concat([ABENC_MAGIC, salt, iv]);
  const key = crypto.pbkdf2Sync(
    Buffer.from(passphrase, 'utf8'),
    salt,
    PBKDF2_ITERATIONS,
    32,
    'sha256',
  );
  const metaBuf = Buffer.from(
    JSON.stringify({ name: rawMetaName, mimeType }),
    'utf8',
  );
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(metaBuf.length, 0);
  const plaintext = Buffer.concat([lenBuf, metaBuf, Buffer.from(bodyBytes)]);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(header);
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([header, enc, tag]);
}

async function withLiveServer(fn) {
  const srv = http.createServer(app);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  try {
    await fn(baseUrl);
  } finally {
    if (typeof srv.closeAllConnections === 'function') {
      srv.closeAllConnections();
    }
    await new Promise((resolve) => srv.close(resolve));
  }
}

async function createHostShareLink(baseUrl, body) {
  const res = await fetch(`${baseUrl}/api/share-links`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-airbridge-host-token': BOOT_HOST_SECRET,
    },
    body: JSON.stringify(body),
  });
  const payload = await res.json();
  assert.equal(
    res.status,
    201,
    `Expected 201 creating share link, got ${res.status}: ${JSON.stringify(payload)}`,
  );
  const created = listShareLinks({ isHost: true }).find(
    (link) => link.id === payload.id,
  );
  assert.ok(created, 'Expected created share link to exist in store');
  return { id: created.id, token: created.token };
}

describe('ABENC1 E2EE decryption compatibility & security', () => {
  it('decrypts payloads generated by frontend/src/utils/e2ee.ts with identical name, mimeType, and bytes', async () => {
    const samples = [
      {
        name: 'quarterly-report.csv',
        mimeType: 'text/csv',
        bytes: Buffer.from('col1,col2\nalpha,42\nbeta,99\n', 'utf8'),
        passphrase: 'correct horse battery staple!',
      },
      {
        name: 'binary-sample-日本語.bin',
        mimeType: 'application/octet-stream',
        bytes: crypto.randomBytes(150 * 1024 + 13),
        passphrase: 'p@ss with spaces & unicode 🔑',
      },
      {
        name: 'empty.txt',
        mimeType: 'text/plain',
        bytes: Buffer.alloc(0),
        passphrase: 'empty-file-passphrase',
      },
    ];

    for (const sample of samples) {
      const { encryptedName, encryptedBytes } =
        await encryptWithFrontendWebCrypto(
          sample.bytes,
          sample.name,
          sample.mimeType,
          sample.passphrase,
        );
      assert.equal(isEncryptedPayloadFilename(encryptedName), true);
      assert.equal(stripEncryptedExtension(encryptedName), sample.name);

      // Buffer decryption
      const decryptedBuf = await decryptBufferAesGcm(
        encryptedBytes,
        sample.passphrase,
        encryptedName,
      );
      assert.equal(decryptedBuf.name, sample.name);
      assert.equal(decryptedBuf.mimeType, sample.mimeType);
      assert.deepEqual(decryptedBuf.bytes, sample.bytes);

      // Streaming file decryption
      const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'e2ee-file-'));
      const encPath = path.join(workDir, encryptedName);
      const outPath = path.join(workDir, 'decrypted.tmp');
      fs.writeFileSync(encPath, encryptedBytes);

      const decryptedFile = await decryptFileAesGcm({
        inputPath: encPath,
        tempOutputPath: outPath,
        passphrase: sample.passphrase,
        fallbackName: encryptedName,
      });
      assert.equal(decryptedFile.name, sample.name);
      assert.equal(decryptedFile.mimeType, sample.mimeType);
      assert.equal(decryptedFile.bytesWritten, sample.bytes.length);
      assert.deepEqual(fs.readFileSync(outPath), sample.bytes);
    }
  });

  it('rejects wrong passphrase, tampered ciphertext, tampered header AAD, tampered tag, and leaves no temp file', async () => {
    const payload = Buffer.from('sensitive plaintext bytes', 'utf8');
    const { encryptedBytes } = await encryptWithFrontendWebCrypto(
      payload,
      'secret.txt',
      'text/plain',
      'my-secret-pass',
    );

    // Wrong passphrase
    await assert.rejects(
      () => decryptBufferAesGcm(encryptedBytes, 'wrong-pass'),
      /Incorrect passphrase or tampered encrypted file/,
    );

    // Tampered ciphertext byte
    const tamperedCipher = Buffer.from(encryptedBytes);
    tamperedCipher[encryptedBytes.length - 17] ^= 0xff;
    await assert.rejects(
      () => decryptBufferAesGcm(tamperedCipher, 'my-secret-pass'),
      /Incorrect passphrase or tampered encrypted file/,
    );

    // Tampered header AAD (salt byte)
    const tamperedHeader = Buffer.from(encryptedBytes);
    tamperedHeader[ABENC_MAGIC.length] ^= 0x01;
    await assert.rejects(
      () => decryptBufferAesGcm(tamperedHeader, 'my-secret-pass'),
      /Incorrect passphrase or tampered encrypted file/,
    );

    // Tampered trailing GCM tag
    const tamperedTag = Buffer.from(encryptedBytes);
    tamperedTag[tamperedTag.length - 1] ^= 0x80;
    await assert.rejects(
      () => decryptBufferAesGcm(tamperedTag, 'my-secret-pass'),
      /Incorrect passphrase or tampered encrypted file/,
    );

    // Bad magic header
    const badMagic = Buffer.from(encryptedBytes);
    badMagic[0] = 0x00;
    await assert.rejects(
      () => decryptBufferAesGcm(badMagic, 'my-secret-pass'),
      /Unsupported encrypted file format/,
    );

    // Truncated payload
    await assert.rejects(
      () =>
        decryptBufferAesGcm(encryptedBytes.subarray(0, 20), 'my-secret-pass'),
      /Invalid or truncated encrypted payload/,
    );

    // File decryption leaves zero temp output file on auth failure
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'e2ee-cleanup-'));
    const encPath = path.join(workDir, 'secret.txt.abenc');
    const tempOut = path.join(workDir, 'should-not-exist.tmp');
    fs.writeFileSync(encPath, tamperedCipher);
    await assert.rejects(
      () =>
        decryptFileAesGcm({
          inputPath: encPath,
          tempOutputPath: tempOut,
          passphrase: 'my-secret-pass',
        }),
      /Incorrect passphrase or tampered encrypted file/,
    );
    assert.equal(fs.existsSync(tempOut), false);
  });

  it('resolves passphrases from --passphrase-env and --passphrase-file and fails clearly in non-TTY mode', async () => {
    const fromEnv = await resolvePassphrase({
      passphraseEnv: 'MY_TEST_PASS',
      env: { MY_TEST_PASS: '  padded secret  ' },
    });
    assert.equal(fromEnv, '  padded secret  ');

    await assert.rejects(
      () => resolvePassphrase({ passphraseEnv: 'MISSING_VAR', env: {} }),
      /MISSING_VAR.*not set or empty/,
    );

    const passDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'passfile-'));
    const passFile = path.join(passDir, 'secret.key');
    fs.writeFileSync(passFile, 'file-secret-value\n', 'utf8');
    const fromFile = await resolvePassphrase({
      passphraseFile: 'secret.key',
      cwd: passDir,
    });
    assert.equal(fromFile, 'file-secret-value');

    await assert.rejects(
      () =>
        resolvePassphrase({
          stdin: { isTTY: false },
          stderr: createCaptureStream(),
        }),
      /non-interactive mode/,
    );
  });
});

describe('CLI receive decryption flags & share-link URL parsing', () => {
  it('parses --decrypt, --keep-encrypted, --passphrase, --passphrase-env, and --passphrase-file', () => {
    const a = parseArgs(
      ['get', 'file.abenc', '--decrypt', '--passphrase', 's3cr3t'],
      {},
    );
    assert.equal(a.command, 'get');
    assert.equal(a.decrypt, true);
    assert.equal(a.keepEncrypted, false);
    assert.equal(a.passphrase, 's3cr3t');

    const b = parseArgs(
      ['get', 'file.abenc', '--keep-encrypted', '--resume'],
      {},
    );
    assert.equal(b.keepEncrypted, true);
    assert.equal(b.resume, true);

    const c = parseArgs(['get', 'file.abenc', '--passphrase-env=AB_PASS'], {});
    assert.equal(c.passphraseEnv, 'AB_PASS');

    const d = parseArgs(
      ['get', 'file.abenc', '--passphrase-file', './key.txt'],
      {},
    );
    assert.equal(d.passphraseFile, './key.txt');
  });

  it('rejects conflicting decryption flag combinations and --resume with decryption', () => {
    assert.throws(
      () => parseArgs(['get', 'a.abenc', '--decrypt', '--keep-encrypted'], {}),
      /Cannot combine --decrypt with --keep-encrypted/,
    );

    assert.throws(
      () =>
        parseArgs(
          ['get', 'a.abenc', '--passphrase', 'x', '--passphrase-env', 'Y'],
          {},
        ),
      /Specify at most one of --passphrase, --passphrase-env, or --passphrase-file/,
    );

    assert.throws(
      () => parseArgs(['get', 'a.abenc', '--resume', '--decrypt'], {}),
      /Cannot combine --resume with decryption/,
    );

    assert.throws(
      () =>
        parseArgs(
          ['get', 'a.abenc', '--resume', '--passphrase-env', 'AB_PASS'],
          {},
        ),
      /Cannot combine --resume with decryption/,
    );
  });

  it('parses valid /s/<token> share URLs and ignores vault paths or non-share URLs', () => {
    const parsed = parseShareLinkUrl('http://192.168.1.50:5050/s/tok_abc123');
    assert.deepEqual(parsed, {
      baseUrl: 'http://192.168.1.50:5050',
      host: '192.168.1.50',
      port: 5050,
      token: 'tok_abc123',
      url: 'http://192.168.1.50:5050/s/tok_abc123',
    });

    const httpsParsed = parseShareLinkUrl(
      'https://mybox.local/s/tok_xyz789/?utm=1',
    );
    assert.equal(httpsParsed.baseUrl, 'https://mybox.local');
    assert.equal(httpsParsed.port, 443);
    assert.equal(httpsParsed.token, 'tok_xyz789');

    assert.equal(parseShareLinkUrl('report.pdf'), null);
    assert.equal(parseShareLinkUrl('folder/file.txt'), null);
    assert.equal(parseShareLinkUrl('http://192.168.1.50:5050/api/files'), null);
    assert.equal(parseShareLinkUrl('http://192.168.1.50:5050/s/..'), null);
  });
});

describe('Live server E2E: share-link pulling and ABENC1 auto-decryption', () => {
  beforeEach(() => {
    clearShareLinks();
    resetShareLinkRateLimiters();
    resetPinAttempts('127.0.0.1');
    fs.rmSync(UPLOADS_DIR, { recursive: true, force: true });
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    const state = stateStore.getState();
    state.officeSecurity.enabled = false;
    state.officeSecurity.pin = '';
    state.officeSecurity.requireApproval = false;
    state.roomSettings.allowUploads = true;
    state.roomSettings.requireReceiveReview = false;
    state.targetedFiles = {};
    stateStore.targetedFiles.clear();
  });

  it('pulls a single file, a folder, and a multi-file bundle from /s/<token> without a saved host profile or auto-start', async () => {
    await withLiveServer(async (baseUrl) => {
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'hello.txt'),
        'Hello from share link!',
      );
      fs.mkdirSync(path.join(UPLOADS_DIR, 'project/sub'), { recursive: true });
      fs.writeFileSync(path.join(UPLOADS_DIR, 'project/readme.md'), '# Readme');
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'project/sub/data.json'),
        '{"ok":true}',
      );
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'extra.txt'),
        'Bundle second file',
      );

      const singleLink = await createHostShareLink(baseUrl, {
        path: 'hello.txt',
        expiresIn: '1h',
        requirePin: false,
        autoAccept: true,
      });
      const folderLink = await createHostShareLink(baseUrl, {
        path: 'project',
        expiresIn: '1h',
        requirePin: false,
        autoAccept: true,
      });
      const bundleLink = await createHostShareLink(baseUrl, {
        paths: ['hello.txt', 'extra.txt'],
        expiresIn: '1h',
        requirePin: false,
        autoAccept: true,
      });

      const emptyProfilesPath = path.join(
        TEST_ROOT_DIR,
        'nonexistent-hosts.json',
      );
      const failProbe = () => {
        throw new Error(
          'Must not probe or auto-start local server for share links',
        );
      };

      // 1. Single file
      const outSingle = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'out-single-'));
      const stdout1 = createCaptureStream();
      const stderr1 = createCaptureStream();
      const code1 = await runCli(
        [
          'get',
          `${baseUrl}/s/${singleLink.token}`,
          '--out',
          outSingle,
          '--json',
        ],
        {
          stdout: stdout1,
          stderr: stderr1,
          hostsConfigPath: emptyProfilesPath,
          probeImpl: failProbe,
          env: {},
        },
      );
      assert.equal(code1, 0, stderr1.getText());
      assert.equal(
        fs.readFileSync(path.join(outSingle, 'hello.txt'), 'utf8'),
        'Hello from share link!',
      );
      const json1 = JSON.parse(stdout1.getText());
      assert.equal(json1.serverStarted, false);
      assert.equal(json1.files.length, 1);

      // 2. Folder (auto-extracted)
      const outFolder = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'out-folder-'));
      const stdout2 = createCaptureStream();
      const stderr2 = createCaptureStream();
      const code2 = await runCli(
        ['get', `${baseUrl}/s/${folderLink.token}`, '--out', outFolder],
        {
          stdout: stdout2,
          stderr: stderr2,
          hostsConfigPath: emptyProfilesPath,
          probeImpl: failProbe,
          env: {},
        },
      );
      assert.equal(code2, 0, stderr2.getText());
      assert.equal(
        fs.readFileSync(path.join(outFolder, 'project/readme.md'), 'utf8'),
        '# Readme',
      );
      assert.equal(
        fs.readFileSync(path.join(outFolder, 'project/sub/data.json'), 'utf8'),
        '{"ok":true}',
      );

      // 3. Multi-file bundle (auto-extracted)
      const outBundle = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'out-bundle-'));
      const stdout3 = createCaptureStream();
      const stderr3 = createCaptureStream();
      const code3 = await runCli(
        ['get', `${baseUrl}/s/${bundleLink.token}`, '--out', outBundle],
        {
          stdout: stdout3,
          stderr: stderr3,
          hostsConfigPath: emptyProfilesPath,
          probeImpl: failProbe,
          env: {},
        },
      );
      assert.equal(code3, 0, stderr3.getText());
      assert.equal(
        fs.readFileSync(path.join(outBundle, 'hello.txt'), 'utf8'),
        'Hello from share link!',
      );
      assert.equal(
        fs.readFileSync(path.join(outBundle, 'extra.txt'), 'utf8'),
        'Bundle second file',
      );
    });
  });

  it('supports PIN-protected share links via --pin and promptPin without leaking PIN or access token', async () => {
    await withLiveServer(async (baseUrl) => {
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'pin-doc.txt'),
        'PIN protected content',
      );
      const pinLink = await createHostShareLink(baseUrl, {
        path: 'pin-doc.txt',
        expiresIn: '1h',
        requirePin: true,
        pin: '4321',
        autoAccept: true,
      });

      const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'out-pin-'));
      const stdout = createCaptureStream();
      const stderr = createCaptureStream();
      const code = await runCli(
        ['get', `${baseUrl}/s/${pinLink.token}`, '--out', outDir, '--json'],
        {
          stdout,
          stderr,
          promptPin: async () => '4321',
          env: {},
        },
      );
      assert.equal(code, 0, stderr.getText());
      assert.equal(
        fs.readFileSync(path.join(outDir, 'pin-doc.txt'), 'utf8'),
        'PIN protected content',
      );
      // Verify neither PIN nor accessToken leaked to stdout or stderr
      assert.equal(stdout.getText().includes('4321'), false);
      assert.equal(stderr.getText().includes('4321'), false);
      assert.equal(stdout.getText().includes('accessToken'), false);
    });
  });

  it('supports approval-gated share links (polls until host approves, and fails clearly when declined)', async () => {
    await withLiveServer(async (baseUrl) => {
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'gated.txt'),
        'Approved secret payload',
      );
      const gatedLink = await createHostShareLink(baseUrl, {
        path: 'gated.txt',
        expiresIn: '1h',
        requirePin: false,
        autoAccept: false,
      });

      const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'out-approval-'));
      const stdout = createCaptureStream();
      const stderr = createCaptureStream();

      // Start CLI download in background, then approve as host
      const cliPromise = runCli(
        ['get', `${baseUrl}/s/${gatedLink.token}`, '--out', outDir, '--json'],
        {
          stdout,
          stderr,
          approvalPollIntervalMs: 25,
          approvalTimeoutMs: 10000,
          env: {},
        },
      );

      // Wait for pending request to appear on host
      let requestId = null;
      for (let i = 0; i < 40 && !requestId; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        const listRes = await fetch(`${baseUrl}/api/share-links`, {
          headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
        });
        const listData = await listRes.json();
        const found = (listData.links || []).find((l) => l.id === gatedLink.id);
        if (
          found &&
          Array.isArray(found.pendingRequests) &&
          found.pendingRequests.length > 0
        ) {
          requestId = found.pendingRequests[0].id;
        }
      }
      assert.ok(requestId, 'Expected pending approval request on host');

      const approveRes = await fetch(
        `${baseUrl}/api/share-links/${gatedLink.id}/requests/${requestId}/decision`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ decision: 'accept' }),
        },
      );
      assert.equal(approveRes.status, 200);

      const code = await cliPromise;
      assert.equal(code, 0, stderr.getText());
      assert.equal(
        fs.readFileSync(path.join(outDir, 'gated.txt'), 'utf8'),
        'Approved secret payload',
      );
      // Verify approvalToken never leaked to output
      assert.equal(stdout.getText().includes('approvalToken'), false);

      // Now test host decline
      const outDecline = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'out-decline-'),
      );
      const stdoutDec = createCaptureStream();
      const stderrDec = createCaptureStream();
      const declinePromise = runCli(
        ['get', `${baseUrl}/s/${gatedLink.token}`, '--out', outDecline],
        {
          stdout: stdoutDec,
          stderr: stderrDec,
          approvalPollIntervalMs: 25,
          approvalTimeoutMs: 10000,
          env: {},
        },
      );

      let declineReqId = null;
      for (let i = 0; i < 40 && !declineReqId; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        const listRes = await fetch(`${baseUrl}/api/share-links`, {
          headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
        });
        const listData = await listRes.json();
        const found = (listData.links || []).find((l) => l.id === gatedLink.id);
        const pending = (found?.pendingRequests || []).find(
          (r) => r.id !== requestId,
        );
        if (pending) {
          declineReqId = pending.id;
        }
      }
      assert.ok(
        declineReqId,
        'Expected second pending request for decline test',
      );

      await fetch(
        `${baseUrl}/api/share-links/${gatedLink.id}/requests/${declineReqId}/decision`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ decision: 'decline' }),
        },
      );

      const declineCode = await declinePromise;
      assert.equal(declineCode, 1);
      assert.match(stderrDec.getText(), /declined/i);
    });
  });

  it('fails clearly when pulling a receive-only (mode === "receive") share link', async () => {
    await withLiveServer(async (baseUrl) => {
      const receiveLink = await createHostShareLink(baseUrl, {
        mode: 'receive',
        expiresIn: '1h',
        requirePin: false,
        autoAccept: true,
      });

      const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'out-recv-'));
      const stdout = createCaptureStream();
      const stderr = createCaptureStream();
      const code = await runCli(
        ['get', `${baseUrl}/s/${receiveLink.token}`, '--out', outDir],
        { stdout, stderr, env: {} },
      );
      assert.equal(code, 1);
      assert.match(stderr.getText(), /receiving uploads only|mode: receive/i);
    });
  });

  it('auto-decrypts .abenc files from both vault paths and share links, supports --stdout and --keep-encrypted, and rejects path traversal metadata', async () => {
    await withLiveServer(async (baseUrl) => {
      const passphrase = 'super-secret-passphrase-123';
      const originalBytes = Buffer.from(
        'Top secret quarterly numbers: 42,000\n',
        'utf8',
      );
      const { encryptedName, encryptedBytes } =
        await encryptWithFrontendWebCrypto(
          originalBytes,
          'report.txt',
          'text/plain',
          passphrase,
        );
      fs.writeFileSync(path.join(UPLOADS_DIR, encryptedName), encryptedBytes);

      // 1. Vault path auto-decrypt via --passphrase-env
      const outVault = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'out-vault-dec-'),
      );
      const stdout1 = createCaptureStream();
      const stderr1 = createCaptureStream();
      const code1 = await runCli(
        [
          'get',
          encryptedName,
          '--url',
          baseUrl,
          '--out',
          outVault,
          '--passphrase-env',
          'AB_SECRET',
          '--json',
        ],
        {
          stdout: stdout1,
          stderr: stderr1,
          env: { AB_SECRET: passphrase },
        },
      );
      assert.equal(code1, 0, stderr1.getText());
      assert.deepEqual(
        fs.readFileSync(path.join(outVault, 'report.txt')),
        originalBytes,
      );
      assert.equal(fs.existsSync(path.join(outVault, encryptedName)), false);
      // Passphrase must never appear in stdout/stderr
      assert.equal(stdout1.getText().includes(passphrase), false);
      assert.equal(stderr1.getText().includes(passphrase), false);

      // 2. Vault path --stdout decrypts cleanly
      const stdout2 = createCaptureStream();
      const stderr2 = createCaptureStream();
      const code2 = await runCli(
        [
          'get',
          encryptedName,
          '--url',
          baseUrl,
          '--stdout',
          '--passphrase-env',
          'AB_SECRET',
        ],
        {
          stdout: stdout2,
          stderr: stderr2,
          env: { AB_SECRET: passphrase },
        },
      );
      assert.equal(code2, 0, stderr2.getText());
      assert.deepEqual(stdout2.getBuffer(), originalBytes);

      // 3. Vault path --keep-encrypted preserves raw ciphertext
      const outKeep = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'out-keep-'));
      const stdout3 = createCaptureStream();
      const stderr3 = createCaptureStream();
      const code3 = await runCli(
        [
          'get',
          encryptedName,
          '--url',
          baseUrl,
          '--out',
          outKeep,
          '--keep-encrypted',
        ],
        { stdout: stdout3, stderr: stderr3, env: {} },
      );
      assert.equal(code3, 0, stderr3.getText());
      assert.deepEqual(
        fs.readFileSync(path.join(outKeep, encryptedName)),
        encryptedBytes,
      );

      // 4. Share link auto-decrypt
      const encShareLink = await createHostShareLink(baseUrl, {
        path: encryptedName,
        expiresIn: '1h',
        requirePin: false,
        autoAccept: true,
      });
      const outShareDec = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'out-share-dec-'),
      );
      const stdout4 = createCaptureStream();
      const stderr4 = createCaptureStream();
      const code4 = await runCli(
        ['get', `${baseUrl}/s/${encShareLink.token}`, '--out', outShareDec],
        {
          stdout: stdout4,
          stderr: stderr4,
          promptPassphrase: async () => passphrase,
          env: {},
        },
      );
      assert.equal(code4, 0, stderr4.getText());
      assert.deepEqual(
        fs.readFileSync(path.join(outShareDec, 'report.txt')),
        originalBytes,
      );

      // 5. Wrong passphrase exits non-zero and leaves NO partial or temp files
      const outWrong = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'out-wrong-'));
      const stdout5 = createCaptureStream();
      const stderr5 = createCaptureStream();
      const code5 = await runCli(
        [
          'get',
          `${baseUrl}/s/${encShareLink.token}`,
          '--out',
          outWrong,
          '--passphrase',
          'wrong-password',
        ],
        { stdout: stdout5, stderr: stderr5, env: {} },
      );
      assert.equal(code5, 1);
      assert.match(
        stderr5.getText(),
        /Incorrect passphrase or tampered encrypted file/,
      );
      assert.deepEqual(fs.readdirSync(outWrong), []);

      // 6. Path traversal inside encrypted metadata is rejected by resolveSafeOutputPath
      const evilPayload = craftRawAbenc1Payload({
        rawMetaName: '../../escaped-evil.txt',
        bodyBytes: Buffer.from('should never be written'),
        passphrase,
      });
      fs.writeFileSync(path.join(UPLOADS_DIR, 'evil.abenc'), evilPayload);
      const outEvil = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'out-evil-'));
      const stdout6 = createCaptureStream();
      const stderr6 = createCaptureStream();
      const code6 = await runCli(
        [
          'get',
          'evil.abenc',
          '--url',
          baseUrl,
          '--out',
          outEvil,
          '--passphrase-env',
          'AB_SECRET',
        ],
        {
          stdout: stdout6,
          stderr: stderr6,
          env: { AB_SECRET: passphrase },
        },
      );
      assert.equal(code6, 1);
      assert.match(stderr6.getText(), /Unsafe path traversal segment rejected/);
      assert.deepEqual(fs.readdirSync(outEvil), []);
      assert.equal(
        fs.existsSync(path.resolve(outEvil, '../../escaped-evil.txt')),
        false,
      );

      // 7. --resume is rejected when auto-decrypting an .abenc file without --keep-encrypted
      await assert.rejects(
        () =>
          downloadTargets({
            baseUrl,
            targets: [encryptedName],
            outDir: outWrong,
            resume: true,
            passphrase: null,
          }),
        /Cannot combine --resume with decryption/,
      );
    });
  });

  describe('Post-extraction parallel decryption', () => {
    it('runs multiple decryptions concurrently, caps at os.availableParallelism(), resolves passphrase once, and preserves input order', async () => {
      const outDir = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'out-parallel-unit-'),
      );
      const entries = [
        {
          remotePath: 'plain-0.txt',
          localPath: path.join(outDir, 'plain-0.txt'),
          size: 5,
        },
        {
          remotePath: 'a.txt.abenc',
          localPath: path.join(outDir, 'a.txt.abenc'),
          size: 100,
        },
        {
          remotePath: 'b.txt.abenc',
          localPath: path.join(outDir, 'b.txt.abenc'),
          size: 100,
        },
        {
          remotePath: 'plain-1.txt',
          localPath: path.join(outDir, 'plain-1.txt'),
          size: 7,
        },
        {
          remotePath: 'c.txt.abenc',
          localPath: path.join(outDir, 'c.txt.abenc'),
          size: 100,
        },
        {
          remotePath: 'd.txt.abenc',
          localPath: path.join(outDir, 'd.txt.abenc'),
          size: 100,
        },
        {
          remotePath: 'e.txt.abenc',
          localPath: path.join(outDir, 'e.txt.abenc'),
          size: 100,
        },
        {
          remotePath: 'f.txt.abenc',
          localPath: path.join(outDir, 'f.txt.abenc'),
          size: 100,
        },
      ];

      let passphraseCalls = 0;
      let inFlight = 0;
      let maxInFlight = 0;
      const expectedCap = Math.max(1, os.availableParallelism());

      const result = await decryptExtractedFilesIfNeeded(entries, {
        outDir,
        concurrency: expectedCap + 8,
        getPassphrase: async () => {
          passphraseCalls += 1;
          return 'batch-passphrase';
        },
        decryptFile: async (opts) => {
          inFlight += 1;
          if (inFlight > maxInFlight) {
            maxInFlight = inFlight;
          }
          // Vary completion times so out-of-order finishes test index ordering
          const delayMs = opts.fallbackName.startsWith('a.') ? 40 : 15;
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          inFlight -= 1;
          const plainName = stripEncryptedExtension(opts.fallbackName);
          return {
            remotePath: plainName,
            localPath: path.join(opts.targetDir, plainName),
            size: plainName.length,
            decrypted: true,
          };
        },
      });

      assert.equal(passphraseCalls, 1);
      if (expectedCap >= 2) {
        assert.ok(
          maxInFlight >= 2,
          `Expected concurrent decryption (maxInFlight >= 2), got ${maxInFlight}`,
        );
      }
      assert.ok(
        maxInFlight <= expectedCap,
        `Expected maxInFlight (${maxInFlight}) <= os.availableParallelism() (${expectedCap})`,
      );

      assert.equal(result.length, entries.length);
      assert.deepEqual(result[0], entries[0]);
      assert.deepEqual(result[1], {
        remotePath: 'a.txt',
        localPath: path.join(outDir, 'a.txt'),
        size: 5,
        decrypted: true,
      });
      assert.deepEqual(result[2], {
        remotePath: 'b.txt',
        localPath: path.join(outDir, 'b.txt'),
        size: 5,
        decrypted: true,
      });
      assert.deepEqual(result[3], entries[3]);
      assert.equal(result[4].remotePath, 'c.txt');
      assert.equal(result[5].remotePath, 'd.txt');
      assert.equal(result[6].remotePath, 'e.txt');
      assert.equal(result[7].remotePath, 'f.txt');
    });

    it('skips getPassphrase when no entries require decryption or when keepEncrypted is true', async () => {
      const outDir = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'out-parallel-noop-'),
      );
      let passphraseCalls = 0;
      const getPassphrase = async () => {
        passphraseCalls += 1;
        return 'should-not-be-called';
      };

      const plainEntries = [
        { remotePath: 'a.txt', localPath: path.join(outDir, 'a.txt'), size: 3 },
        { remotePath: 'b.txt', localPath: path.join(outDir, 'b.txt'), size: 4 },
      ];
      const plainOut = await decryptExtractedFilesIfNeeded(plainEntries, {
        outDir,
        concurrency: 4,
        getPassphrase,
      });
      assert.deepEqual(plainOut, plainEntries);
      assert.equal(passphraseCalls, 0);

      const encEntries = [
        {
          remotePath: 'secret.txt.abenc',
          localPath: path.join(outDir, 'secret.txt.abenc'),
          size: 42,
        },
      ];
      const keepOut = await decryptExtractedFilesIfNeeded(encEntries, {
        outDir,
        keepEncrypted: true,
        concurrency: 4,
        getPassphrase,
      });
      assert.deepEqual(keepOut, encEntries);
      assert.equal(passphraseCalls, 0);
    });

    it('stops dispatching new work on wrong passphrase or AbortSignal and leaves no orphaned .dec temp files', async () => {
      const passphrase = 'correct-batch-password';

      // 1. Wrong passphrase with real ABENC1 files leaves zero .dec temp files
      const outWrong = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'out-parallel-wrong-'),
      );
      const wrongEntries = [];
      for (let i = 0; i < 6; i += 1) {
        const encName = `file-${i}.txt.abenc`;
        const encPath = path.join(outWrong, encName);
        fs.writeFileSync(
          encPath,
          craftRawAbenc1Payload({
            rawMetaName: `file-${i}.txt`,
            bodyBytes: Buffer.from(`payload-${i}`),
            passphrase,
          }),
        );
        wrongEntries.push({
          remotePath: encName,
          localPath: encPath,
          size: fs.statSync(encPath).size,
        });
      }

      let wrongPassCalls = 0;
      await assert.rejects(
        () =>
          decryptExtractedFilesIfNeeded(wrongEntries, {
            outDir: outWrong,
            concurrency: 2,
            getPassphrase: async () => {
              wrongPassCalls += 1;
              return 'wrong-password';
            },
          }),
        /Incorrect passphrase or tampered encrypted file/,
      );
      assert.equal(wrongPassCalls, 1);
      const remainingWrongFiles = fs.readdirSync(outWrong);
      assert.equal(
        remainingWrongFiles.some((f) => f.includes('.dec.')),
        false,
        `Found orphaned .dec temp files: ${remainingWrongFiles.join(', ')}`,
      );

      // 2. AbortSignal mid-batch stops remaining work immediately and leaves no .dec temp files
      const outAbort = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'out-parallel-abort-'),
      );
      const abortEntries = Array.from({ length: 8 }, (_, i) => ({
        remotePath: `item-${i}.txt.abenc`,
        localPath: path.join(outAbort, `item-${i}.txt.abenc`),
        size: 64,
      }));
      const controller = new AbortController();
      let startedCount = 0;
      await assert.rejects(
        () =>
          decryptExtractedFilesIfNeeded(abortEntries, {
            outDir: outAbort,
            concurrency: 2,
            signal: controller.signal,
            getPassphrase: async () => passphrase,
            decryptFile: async (opts) => {
              startedCount += 1;
              if (startedCount === 1) {
                controller.abort();
                const abortErr = new Error('Decryption cancelled.');
                abortErr.name = 'AbortError';
                abortErr.code = 'ABORT_ERR';
                throw abortErr;
              }
              await new Promise((resolve) => setTimeout(resolve, 10));
              if (opts.signal && opts.signal.aborted) {
                const abortErr = new Error('Decryption cancelled.');
                abortErr.name = 'AbortError';
                abortErr.code = 'ABORT_ERR';
                throw abortErr;
              }
              return {
                remotePath: stripEncryptedExtension(opts.fallbackName),
                localPath: path.join(
                  opts.targetDir,
                  stripEncryptedExtension(opts.fallbackName),
                ),
                size: 1,
                decrypted: true,
              };
            },
          }),
        /Decryption cancelled/,
      );
      assert.ok(
        startedCount <= 2,
        `Expected abortOnError to stop dispatching after initial workers, started ${startedCount}`,
      );
      assert.equal(
        fs.readdirSync(outAbort).some((f) => f.includes('.dec.')),
        false,
      );
    });

    it('decrypts multi-file encrypted share-link bundles, folders, and --all archives via downloadTargets', async () => {
      const passphrase = 'e2e-parallel-bundle-passphrase';
      const folderName = 'enc-bundle';
      const folderPath = path.join(UPLOADS_DIR, folderName);
      fs.mkdirSync(folderPath, { recursive: true });

      const expectedBodies = new Map();
      for (let i = 0; i < 4; i += 1) {
        const plainName = `doc-${i}.txt`;
        const body = Buffer.from(`secret-content-${i}-${'x'.repeat(128)}`);
        expectedBodies.set(plainName, body);
        const encBuf = craftRawAbenc1Payload({
          rawMetaName: plainName,
          bodyBytes: body,
          passphrase,
        });
        fs.writeFileSync(path.join(folderPath, `${plainName}.abenc`), encBuf);
      }
      fs.writeFileSync(path.join(folderPath, 'readme.txt'), 'plain-readme');

      await withLiveServer(async (baseUrl) => {
        // 1. Encrypted folder via downloadTargetFolder
        const outFolder = fs.mkdtempSync(
          path.join(TEST_ROOT_DIR, 'out-enc-folder-'),
        );
        let folderPromptCount = 0;
        const folderRes = await downloadTargets({
          baseUrl,
          targets: [folderName],
          outDir: outFolder,
          concurrency: 4,
          promptPassphrase: async () => {
            folderPromptCount += 1;
            return passphrase;
          },
          env: {},
        });
        assert.equal(folderPromptCount, 1);
        assert.equal(folderRes.files.length, 5);
        for (const [plainName, body] of expectedBodies) {
          assert.deepEqual(
            fs.readFileSync(path.join(outFolder, folderName, plainName)),
            body,
          );
        }
        assert.equal(
          fs.readFileSync(
            path.join(outFolder, folderName, 'readme.txt'),
            'utf8',
          ),
          'plain-readme',
        );

        // 2. Multi-file encrypted share-link bundle via downloadShareLink
        const bundleLink = await createHostShareLink(baseUrl, {
          path: folderName,
          expiresIn: '1h',
          requirePin: false,
          autoAccept: true,
        });
        const outShare = fs.mkdtempSync(
          path.join(TEST_ROOT_DIR, 'out-enc-share-'),
        );
        let sharePromptCount = 0;
        const shareRes = await downloadTargets({
          baseUrl,
          targets: [`${baseUrl}/s/${bundleLink.token}`],
          outDir: outShare,
          concurrency: 4,
          promptPassphrase: async () => {
            sharePromptCount += 1;
            return passphrase;
          },
          env: {},
        });
        assert.equal(sharePromptCount, 1);
        assert.equal(shareRes.files.length, 5);
        for (const [plainName, body] of expectedBodies) {
          assert.deepEqual(
            fs.readFileSync(path.join(outShare, folderName, plainName)),
            body,
          );
        }
        assert.equal(
          fs.readFileSync(
            path.join(outShare, folderName, 'readme.txt'),
            'utf8',
          ),
          'plain-readme',
        );

        // 3. --all archive download via downloadTargets
        const outAll = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'out-enc-all-'));
        let allPromptCount = 0;
        const allRes = await downloadTargets({
          baseUrl,
          all: true,
          outDir: outAll,
          concurrency: 4,
          promptPassphrase: async () => {
            allPromptCount += 1;
            return passphrase;
          },
          env: {},
        });
        assert.equal(allPromptCount, 1);
        assert.ok(allRes.files.length >= 5);
        for (const [plainName, body] of expectedBodies) {
          assert.deepEqual(
            fs.readFileSync(path.join(outAll, folderName, plainName)),
            body,
          );
        }
        assert.equal(
          fs.readFileSync(path.join(outAll, folderName, 'readme.txt'), 'utf8'),
          'plain-readme',
        );
      });
    });
  });
});
