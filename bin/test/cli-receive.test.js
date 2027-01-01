'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');
const zlib = require('node:zlib');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-receive-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.AIRBRIDGE_DOWNLOAD_GRANT_TTL_MS = '100';
process.env.AIRBRIDGE_DOWNLOAD_RESUME_LEASE_TTL_MS = '60000';

const { parseArgs, getHelpText } = require('../lib/args');
const { fetchClipboardHistory } = require('../lib/clipboard');
const { createProgressReporter } = require('../lib/progress');
const {
  DEFAULT_CONCURRENCY,
  getResumeSidecarPath,
  getSha256CheckpointPath,
  normalizeSafeRelativePath,
  resolveSafeOutputPath,
  encodeRemotePath,
  ensureDirCached,
  downloadUrlToFile,
  downloadTargets,
} = require('../lib/receive');
const { SerializableSha256 } = require('../lib/serializableSha256');
const { computeCrc32, extractZipStream } = require('../lib/zipExtract');
const { ZipArchive } = require('../../server/node_modules/archiver');
const {
  resolveWebSocketCtor,
  buildPeersWsUrl,
  fetchPeers,
} = require('../lib/wsPeers');
const { runCli } = require('../airbridge');
const {
  WebSocket: WsPackageWebSocket,
  WebSocketServer,
} = require('../../server/node_modules/ws');
const { server, stateStore } = require('../../server/index');
const { issueDeviceToken } = require('../../server/middleware/auth');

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

function createFakeResponse(status, body, headers = {}) {
  const normalizedHeaders = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const buf = Buffer.isBuffer(body)
    ? body
    : Buffer.from(
        typeof body === 'string' ? body : JSON.stringify(body),
        'utf8',
      );

  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return normalizedHeaders.get(String(name).toLowerCase()) || null;
      },
    },
    body: {
      async *[Symbol.asyncIterator]() {
        yield buf;
      },
    },
    async json() {
      return JSON.parse(buf.toString('utf8'));
    },
    async text() {
      return buf.toString('utf8');
    },
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

describe('CLI receive & peer discovery argument parsing', () => {
  it('parses ls, get/pull, peers/devices, and receive flags', () => {
    const ls = parseArgs(
      ['ls', '--url', 'http://192.168.1.50:5050', '--pin', '4242', '--json'],
      {},
    );
    assert.equal(ls.command, 'ls');
    assert.equal(ls.baseUrl, 'http://192.168.1.50:5050');
    assert.equal(ls.pin, '4242');
    assert.equal(ls.json, true);

    const getOut = parseArgs(
      ['get', 'report.csv', '-o', './downloads', '--overwrite'],
      {},
    );
    assert.equal(getOut.command, 'get');
    assert.deepEqual(getOut.paths, ['report.csv']);
    assert.equal(getOut.out, './downloads');
    assert.equal(getOut.stdout, false);
    assert.equal(getOut.overwrite, true);

    const pullStdout = parseArgs(['pull', 'report.csv', '--stdout'], {});
    assert.equal(pullStdout.command, 'get');
    assert.deepEqual(pullStdout.paths, ['report.csv']);
    assert.equal(pullStdout.stdout, true);

    const dashOut = parseArgs(['get', 'report.csv', '-o', '-'], {});
    assert.equal(dashOut.command, 'get');
    assert.equal(dashOut.stdout, true);
    assert.equal(dashOut.out, null);

    const eqDashOut = parseArgs(['get', 'report.csv', '--out=-'], {});
    assert.equal(eqDashOut.stdout, true);
    assert.equal(eqDashOut.out, null);

    const allZip = parseArgs(['get', '--all', '--zip', '--out=./bundle'], {});
    assert.equal(allZip.command, 'get');
    assert.equal(allZip.all, true);
    assert.equal(allZip.zip, true);
    assert.equal(allZip.out, './bundle');

    const peers = parseArgs(['peers', '--host', '10.0.0.5', '-p', '5055'], {});
    assert.equal(peers.command, 'peers');
    assert.equal(peers.baseUrl, 'http://10.0.0.5:5055');

    const devices = parseArgs(['devices', '--json'], {});
    assert.equal(devices.command, 'peers');
    assert.equal(devices.json, true);

    const concDefault = parseArgs(['get', 'a.txt', 'b.txt'], {});
    assert.equal(concDefault.concurrency, DEFAULT_CONCURRENCY);
    assert.equal(concDefault.archiveStream, true);

    const concCustom = parseArgs(
      ['get', '--concurrency', '4', '--no-archive-stream', 'a.txt'],
      {},
    );
    assert.equal(concCustom.concurrency, 4);
    assert.equal(concCustom.archiveStream, false);

    const concEq = parseArgs(['get', '--concurrency=12', 'a.txt'], {});
    assert.equal(concEq.concurrency, 12);

    assert.throws(
      () => parseArgs(['get', '--concurrency', '0', 'a.txt'], {}),
      /Invalid concurrency/,
    );
    assert.throws(
      () => parseArgs(['get', '--concurrency=-2', 'a.txt'], {}),
      /Invalid concurrency/,
    );
    assert.throws(
      () => parseArgs(['get', '--concurrency=abc', 'a.txt'], {}),
      /Invalid concurrency/,
    );
    assert.throws(
      () => parseArgs(['get', '--concurrency=999', 'a.txt'], {}),
      /Invalid concurrency/,
    );
    assert.throws(
      () => parseArgs(['get', '--concurrency'], {}),
      /Missing value for --concurrency/,
    );
  });

  it('parses clipboard read modes (clipboard --get, bare clipboard, paste) and rejects conflicts', () => {
    const withFlag = parseArgs(['clipboard', '--get'], {});
    assert.equal(withFlag.command, 'clipboard');
    assert.equal(withFlag.get, true);

    const bare = parseArgs(['clipboard'], {});
    assert.equal(bare.command, 'clipboard');
    assert.equal(bare.get, true);

    const paste = parseArgs(['paste', '--url', 'http://192.168.1.9:5050'], {});
    assert.equal(paste.command, 'clipboard');
    assert.equal(paste.get, true);
    assert.equal(paste.baseUrl, 'http://192.168.1.9:5050');

    const push = parseArgs(['clipboard', 'hello world'], {});
    assert.equal(push.command, 'clipboard');
    assert.equal(push.get, false);
    assert.equal(push.text, 'hello world');

    assert.throws(
      () => parseArgs(['clipboard', '--get', '-t', 'nope'], {}),
      /Cannot combine/,
    );
    assert.throws(
      () => parseArgs(['paste', '-t', 'nope'], {}),
      /Cannot combine/,
    );
    assert.throws(
      () => parseArgs(['get', 'a.txt', '--stdout', '--json'], {}),
      /Cannot combine --stdout with --json/,
    );
    assert.throws(
      () => parseArgs(['get', 'a.txt', '-o'], {}),
      /Missing value for -o/,
    );
  });

  it('documents ephemeral WebSocket peer query behavior in help text', () => {
    const help = getHelpText();
    assert.match(help, /airbridge ls/);
    assert.match(help, /airbridge get\|pull/);
    assert.match(help, /airbridge peers\|devices/);
    assert.match(help, /briefly appears as a room join/);
    assert.match(help, /Node\.js 22\+/);
  });
});

describe('Path traversal protection and HTTP receive helpers', () => {
  it('normalizes safe relative paths and rejects traversal, absolute, drive, and null-byte paths', () => {
    assert.equal(
      normalizeSafeRelativePath('project/sub/report.csv'),
      'project/sub/report.csv',
    );
    assert.equal(
      normalizeSafeRelativePath('project\\sub\\report.csv'),
      'project/sub/report.csv',
    );
    assert.equal(
      encodeRemotePath('folder name/my file.txt'),
      'folder%20name/my%20file.txt',
    );

    const unsafePaths = [
      '',
      '   ',
      '../secret.txt',
      'a/../../secret.txt',
      '/etc/passwd',
      '\\Windows\\System32',
      'C:\\evil.txt',
      'safe\0evil.txt',
      '.',
      './.',
    ];
    for (const bad of unsafePaths) {
      assert.throws(() => normalizeSafeRelativePath(bad), /Unsafe|Invalid/);
    }

    const outDir = path.join(TEST_ROOT_DIR, 'safe-out');
    const resolved = resolveSafeOutputPath(outDir, 'nested/file.txt');
    assert.equal(resolved.destPath, path.resolve(outDir, 'nested', 'file.txt'));
    assert.throws(
      () => resolveSafeOutputPath(outDir, '../escape.txt'),
      /Unsafe/,
    );
  });

  it('rejects malicious server folder manifest entries that attempt path traversal or cross-origin URLs', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'manifest-sec-'));

    const traversalFetch = async (url) => {
      if (url.endsWith('/api/files/evil')) {
        return createFakeResponse(
          400,
          { error: 'Not a file' },
          { 'content-type': 'application/json' },
        );
      }
      if (url.includes('/api/folder-manifest/evil')) {
        return createFakeResponse(
          200,
          {
            folderName: 'evil',
            totalBytes: 10,
            files: [
              {
                relativePath: '../../pwned.txt',
                size: 10,
                url: '/api/files/evil/pwned.txt',
              },
            ],
          },
          { 'content-type': 'application/json' },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    await assert.rejects(
      () =>
        downloadTargets({
          baseUrl: 'http://127.0.0.1:5050',
          targets: ['evil'],
          outDir,
          archiveStream: false,
          fetchImpl: traversalFetch,
        }),
      /Unsafe path traversal/,
    );

    const crossOriginFetch = async (url) => {
      if (url.endsWith('/api/files/evil')) {
        return createFakeResponse(
          400,
          { error: 'Not a file' },
          { 'content-type': 'application/json' },
        );
      }
      if (url.includes('/api/folder-manifest/evil')) {
        return createFakeResponse(
          200,
          {
            folderName: 'evil',
            totalBytes: 10,
            files: [
              {
                relativePath: 'ok.txt',
                size: 10,
                url: 'https://attacker.example/steal',
              },
            ],
          },
          { 'content-type': 'application/json' },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    await assert.rejects(
      () =>
        downloadTargets({
          baseUrl: 'http://127.0.0.1:5050',
          targets: ['evil'],
          outDir,
          archiveStream: false,
          fetchImpl: crossOriginFetch,
        }),
      /Unsafe server download URL/,
    );
  });

  it('fetches clipboard history with PIN header and picks newest text item', async () => {
    let seenHeaders = null;
    const mockFetch = async (_url, init) => {
      seenHeaders = init.headers;
      return createFakeResponse(
        200,
        {
          items: [
            { id: 'img_1', kind: 'image', from: 'Phone', timestamp: 300 },
            {
              id: 'txt_2',
              kind: 'text',
              text: 'latest clip',
              from: 'Mac',
              timestamp: 200,
            },
            {
              id: 'txt_1',
              kind: 'text',
              text: 'older clip',
              from: 'Mac',
              timestamp: 100,
            },
          ],
        },
        { 'content-type': 'application/json' },
      );
    };

    const result = await fetchClipboardHistory({
      baseUrl: 'http://127.0.0.1:5050',
      pin: '9876',
      fetchImpl: mockFetch,
    });

    assert.equal(seenHeaders['X-AirBridge-Pin'], '9876');
    assert.equal(result.items.length, 3);
    assert.equal(result.latest.text, 'latest clip');
  });
});

function buildSyntheticZip(entries) {
  const parts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawData = Buffer.isBuffer(entry.data)
      ? entry.data
      : Buffer.from(entry.data || '', 'utf8');
    const method = entry.method ?? 0;
    const payload = method === 8 ? zlib.deflateRawSync(rawData) : rawData;
    const crc = computeCrc32(rawData);
    const useDataDescriptor = Boolean(entry.dataDescriptor);
    const useZip64 = Boolean(entry.zip64);
    const zeroHeaderSizes = Boolean(entry.zeroHeaderSizes);
    const declaredUncomp =
      entry.declaredUncompressedSize !== undefined
        ? entry.declaredUncompressedSize
        : rawData.length;
    const declaredComp =
      entry.declaredCompressedSize !== undefined
        ? entry.declaredCompressedSize
        : payload.length;
    const flags = 0x0800 | (useDataDescriptor ? 0x0008 : 0);

    const extraBuf = useZip64 ? Buffer.alloc(20) : Buffer.alloc(0);
    if (useZip64) {
      extraBuf.writeUInt16LE(0x0001, 0);
      extraBuf.writeUInt16LE(16, 2);
      extraBuf.writeBigUInt64LE(BigInt(declaredUncomp), 4);
      extraBuf.writeBigUInt64LE(BigInt(declaredComp), 12);
    }

    const lfh = Buffer.alloc(30 + nameBuf.length + extraBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(useZip64 ? 45 : 20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(useDataDescriptor ? 0 : crc, 14);
    lfh.writeUInt32LE(
      zeroHeaderSizes ? 0 : useZip64 ? 0xffffffff : declaredComp,
      18,
    );
    lfh.writeUInt32LE(
      zeroHeaderSizes ? 0 : useZip64 ? 0xffffffff : declaredUncomp,
      22,
    );
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(extraBuf.length, 28);
    nameBuf.copy(lfh, 30);
    extraBuf.copy(lfh, 30 + nameBuf.length);

    parts.push(lfh, payload);

    let ddLen = 0;
    if (useDataDescriptor) {
      const dd = Buffer.alloc(useZip64 ? 24 : 16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc, 4);
      if (useZip64) {
        dd.writeBigUInt64LE(BigInt(payload.length), 8);
        dd.writeBigUInt64LE(BigInt(rawData.length), 16);
      } else {
        dd.writeUInt32LE(payload.length, 8);
        dd.writeUInt32LE(rawData.length, 12);
      }
      parts.push(dd);
      ddLen = dd.length;
    }

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | (useZip64 ? 45 : 20), 4);
    cd.writeUInt16LE(useZip64 ? 45 : 20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(rawData.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    const mode = entry.symlink ? 0o120777 : 0o100644;
    cd.writeUInt32LE((mode << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    cdParts.push(cd);

    offset += lfh.length + payload.length + ddLen;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...parts, cdBuf, eocd]);
}

function createChunkedStream(buf, chunkSize) {
  return Readable.from(
    (async function* () {
      for (let i = 0; i < buf.length; i += chunkSize) {
        yield buf.subarray(i, Math.min(buf.length, i + chunkSize));
      }
    })(),
  );
}

describe('Streaming ZIP extraction and bounded multi-file concurrency', () => {
  it('extracts stored, deflated, data-descriptor, ZIP64, and archiver streams across tiny chunk boundaries', async () => {
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'zip-extract-unit-'),
    );
    const createdDirs = new Set();
    const inFlightDirs = new Map();

    // Include literal 0x08074b50 bytes inside an unknown-length stored entry to verify false-positive safety
    const trickyBytes = Buffer.concat([
      Buffer.from('prefix-'),
      Buffer.from([0x50, 0x4b, 0x07, 0x08, 0x01, 0x02, 0x03, 0x04]),
      Buffer.from('-suffix'),
    ]);

    const syntheticZip = buildSyntheticZip([
      { name: 'dir/stored.txt', data: 'stored plain text', method: 0 },
      {
        name: 'dir/stored-dd.txt',
        data: 'stored with descriptor',
        method: 0,
        dataDescriptor: true,
      },
      {
        name: 'dir/stored-unknown.bin',
        data: trickyBytes,
        method: 0,
        dataDescriptor: true,
        zeroHeaderSizes: true,
      },
      {
        name: 'dir/empty.txt',
        data: '',
        method: 0,
        dataDescriptor: true,
        zeroHeaderSizes: true,
      },
      {
        name: 'dir/sub/deflate.txt',
        data: 'compressible '.repeat(500),
        method: 8,
      },
      {
        name: 'dir/sub/deflate-dd.txt',
        data: 'streamed deflate '.repeat(300),
        method: 8,
        dataDescriptor: true,
        zeroHeaderSizes: true,
      },
      {
        name: 'dir/zip64.txt',
        data: 'zip64 payload content',
        method: 0,
        dataDescriptor: true,
        zip64: true,
      },
    ]);

    const extracted = await extractZipStream({
      stream: createChunkedStream(syntheticZip, 7),
      outDir,
      overwrite: false,
      ensureDir: (d) => ensureDirCached(d, createdDirs, inFlightDirs),
      normalizeSafeRelativePath,
      resolveSafeOutputPath,
    });

    assert.equal(extracted.length, 7);
    assert.equal(
      fs.readFileSync(path.join(outDir, 'dir', 'stored.txt'), 'utf8'),
      'stored plain text',
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, 'dir', 'stored-dd.txt'), 'utf8'),
      'stored with descriptor',
    );
    assert.deepEqual(
      fs.readFileSync(path.join(outDir, 'dir', 'stored-unknown.bin')),
      trickyBytes,
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, 'dir', 'empty.txt'), 'utf8'),
      '',
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, 'dir', 'sub', 'deflate.txt'), 'utf8'),
      'compressible '.repeat(500),
    );
    assert.equal(
      fs.readFileSync(
        path.join(outDir, 'dir', 'sub', 'deflate-dd.txt'),
        'utf8',
      ),
      'streamed deflate '.repeat(300),
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, 'dir', 'zip64.txt'), 'utf8'),
      'zip64 payload content',
    );

    // Also test real archiver streaming output (both stored and deflated with Readable inputs)
    for (const store of [true, false]) {
      const archOut = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, `archiver-${store}-`),
      );
      const archive = new ZipArchive({ store });
      archive.append(
        Readable.from([Buffer.from('archiver alpha '), Buffer.from('body')]),
        { name: 'pkg/a.txt' },
      );
      archive.append(
        Readable.from([Buffer.from('archiver beta '.repeat(100))]),
        { name: 'pkg/nested/b.txt' },
      );
      archive.finalize();

      const res = await extractZipStream({
        stream: archive,
        outDir: archOut,
        overwrite: false,
        ensureDir: (d) => ensureDirCached(d, new Set(), new Map()),
        normalizeSafeRelativePath,
        resolveSafeOutputPath,
      });
      assert.equal(res.length, 2);
      assert.equal(
        fs.readFileSync(path.join(archOut, 'pkg', 'a.txt'), 'utf8'),
        'archiver alpha body',
      );
      assert.equal(
        fs.readFileSync(path.join(archOut, 'pkg', 'nested', 'b.txt'), 'utf8'),
        'archiver beta '.repeat(100),
      );
    }
  });

  it('rejects Zip Slip traversal, absolute paths, symlinks, size overflow, and enforces --overwrite / EEXIST', async () => {
    // 1. Zip Slip traversal
    const slipDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'zip-slip-'));
    const slipZip = buildSyntheticZip([
      { name: '../../escape.txt', data: 'pwned' },
    ]);
    await assert.rejects(
      () =>
        extractZipStream({
          stream: Readable.from([slipZip]),
          outDir: slipDir,
          overwrite: false,
          ensureDir: (d) => ensureDirCached(d, new Set(), new Map()),
          normalizeSafeRelativePath,
          resolveSafeOutputPath,
        }),
      /Unsafe path traversal/,
    );
    assert.equal(
      fs.existsSync(path.resolve(slipDir, '..', '..', 'escape.txt')),
      false,
    );

    // 2. Absolute path
    const absZip = buildSyntheticZip([{ name: '/etc/evil.txt', data: 'nope' }]);
    await assert.rejects(
      () =>
        extractZipStream({
          stream: Readable.from([absZip]),
          outDir: slipDir,
          overwrite: false,
          ensureDir: (d) => ensureDirCached(d, new Set(), new Map()),
          normalizeSafeRelativePath,
          resolveSafeOutputPath,
        }),
      /Unsafe absolute path/,
    );

    // 3. Symlink entry in Central Directory is rejected and cleaned up
    const symDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'zip-sym-'));
    const symZip = buildSyntheticZip([
      { name: 'link.txt', data: '/etc/passwd', symlink: true },
    ]);
    await assert.rejects(
      () =>
        extractZipStream({
          stream: Readable.from([symZip]),
          outDir: symDir,
          overwrite: false,
          ensureDir: (d) => ensureDirCached(d, new Set(), new Map()),
          normalizeSafeRelativePath,
          resolveSafeOutputPath,
        }),
      /Unsafe symlink entry/,
    );
    assert.equal(fs.existsSync(path.join(symDir, 'link.txt')), false);

    // 4. Entry exceeding declared uncompressed size
    const bombDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'zip-bomb-'));
    const bombZip = buildSyntheticZip([
      {
        name: 'bomb.txt',
        data: 'A'.repeat(2048),
        method: 8,
        declaredUncompressedSize: 16,
      },
    ]);
    await assert.rejects(
      () =>
        extractZipStream({
          stream: Readable.from([bombZip]),
          outDir: bombDir,
          overwrite: false,
          ensureDir: (d) => ensureDirCached(d, new Set(), new Map()),
          normalizeSafeRelativePath,
          resolveSafeOutputPath,
        }),
      /exceeds declared uncompressed size/,
    );
    assert.equal(fs.existsSync(path.join(bombDir, 'bomb.txt')), false);

    // 5. EEXIST safety when overwrite is false, and replacement when overwrite is true
    const owDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'zip-ow-'));
    fs.writeFileSync(path.join(owDir, 'keep.txt'), 'original', 'utf8');
    const owZip = buildSyntheticZip([
      { name: 'keep.txt', data: 'replacement' },
    ]);

    await assert.rejects(
      () =>
        extractZipStream({
          stream: Readable.from([owZip]),
          outDir: owDir,
          overwrite: false,
          ensureDir: (d) => ensureDirCached(d, new Set(), new Map()),
          normalizeSafeRelativePath,
          resolveSafeOutputPath,
        }),
      (err) => err && err.code === 'EEXIST' && /--overwrite/.test(err.message),
    );
    assert.equal(
      fs.readFileSync(path.join(owDir, 'keep.txt'), 'utf8'),
      'original',
    );

    await extractZipStream({
      stream: Readable.from([owZip]),
      outDir: owDir,
      overwrite: true,
      ensureDir: (d) => ensureDirCached(d, new Set(), new Map()),
      normalizeSafeRelativePath,
      resolveSafeOutputPath,
    });
    assert.equal(
      fs.readFileSync(path.join(owDir, 'keep.txt'), 'utf8'),
      'replacement',
    );
  });

  it('downloads explicit multi-file targets with bounded concurrency and deduplicated mkdir calls', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'multi-conc-'));
    const targets = Array.from(
      { length: 12 },
      (_, idx) => `file_${String(idx).padStart(2, '0')}.txt`,
    );

    let inFlight = 0;
    let maxInFlight = 0;
    const mockFetch = async (url, init = {}) => {
      if (url.endsWith('/api/files/stat') && init.method === 'POST') {
        const body = JSON.parse(init.body);
        return createFakeResponse(
          200,
          {
            entries: body.paths.map((p) => ({
              path: p,
              exists: true,
              isDirectory: false,
              size: 10,
            })),
          },
          { 'content-type': 'application/json' },
        );
      }
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight -= 1;
      const name = decodeURIComponent(url.split('/api/files/')[1]);
      return createFakeResponse(200, `body:${name}`, {
        'content-type': 'text/plain',
      });
    };

    const origMkdir = fs.promises.mkdir;
    let mkdirCalls = 0;
    fs.promises.mkdir = async (...args) => {
      mkdirCalls += 1;
      return origMkdir.apply(fs.promises, args);
    };

    try {
      const result = await downloadTargets({
        baseUrl: 'http://127.0.0.1:5050',
        targets,
        outDir,
        concurrency: 4,
        fetchImpl: mockFetch,
      });

      assert.equal(result.files.length, 12);
      assert.deepEqual(
        result.files.map((f) => f.remotePath),
        targets,
      );
      assert.ok(
        maxInFlight > 1 && maxInFlight <= 4,
        `Expected maxInFlight in 2..4, got ${maxInFlight}`,
      );
      assert.equal(
        mkdirCalls,
        1,
        `Expected 1 deduplicated mkdir call, got ${mkdirCalls}`,
      );

      for (const name of targets) {
        assert.equal(
          fs.readFileSync(path.join(outDir, name), 'utf8'),
          `body:${name}`,
        );
      }
    } finally {
      fs.promises.mkdir = origMkdir;
    }
  });

  it('falls back to DEFAULT_CONCURRENCY for invalid or sub-1 concurrency values', async () => {
    const invalidValues = [0, -3, 0.5, Number.NaN, 'invalid', Infinity];
    const targets = Array.from(
      { length: DEFAULT_CONCURRENCY + 4 },
      (_, idx) => `fallback_${String(idx).padStart(2, '0')}.txt`,
    );

    for (const badConcurrency of invalidValues) {
      const outDir = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'invalid-conc-fallback-'),
      );
      let inFlight = 0;
      let maxInFlight = 0;
      const mockFetch = async (url, init = {}) => {
        if (url.endsWith('/api/files/stat') && init.method === 'POST') {
          const body = JSON.parse(init.body);
          return createFakeResponse(
            200,
            {
              entries: body.paths.map((p) => ({
                path: p,
                exists: true,
                isDirectory: false,
                size: 10,
              })),
            },
            { 'content-type': 'application/json' },
          );
        }
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight -= 1;
        const name = decodeURIComponent(url.split('/api/files/')[1]);
        return createFakeResponse(200, `body:${name}`, {
          'content-type': 'text/plain',
        });
      };

      const result = await downloadTargets({
        baseUrl: 'http://127.0.0.1:5050',
        targets,
        outDir,
        concurrency: badConcurrency,
        fetchImpl: mockFetch,
      });

      assert.equal(result.files.length, targets.length);
      assert.deepEqual(
        result.files.map((f) => f.remotePath),
        targets,
      );
      assert.equal(
        maxInFlight,
        DEFAULT_CONCURRENCY,
        `Expected fallback concurrency=${DEFAULT_CONCURRENCY} for input ${String(badConcurrency)}, got ${maxInFlight}`,
      );
    }
  });

  it('aborts scheduling on first error, drains active downloads, and rethrows the first error', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'abort-drain-'));
    const targets = ['slow.txt', 'fail.txt', 'queued-1.txt', 'queued-2.txt'];
    const started = [];
    const finished = [];
    let releaseSlow;
    const slowGate = new Promise((resolve) => {
      releaseSlow = resolve;
    });

    const firstError = Object.assign(new Error('first download error'), {
      statusCode: 404,
    });
    const secondError = Object.assign(new Error('second download error'), {
      statusCode: 404,
    });

    const mockFetch = async (url, init = {}) => {
      if (url.endsWith('/api/files/stat') && init.method === 'POST') {
        const body = JSON.parse(init.body);
        return createFakeResponse(
          200,
          {
            entries: body.paths.map((p) => ({
              path: p,
              exists: true,
              isDirectory: false,
              size: 10,
            })),
          },
          { 'content-type': 'application/json' },
        );
      }
      const name = decodeURIComponent(url.split('/api/files/')[1]);
      started.push(name);
      if (name === 'slow.txt') {
        await slowGate;
        finished.push(name);
        throw secondError;
      }
      if (name === 'fail.txt') {
        await new Promise((resolve) => setTimeout(resolve, 10));
        finished.push(name);
        throw firstError;
      }
      finished.push(name);
      return createFakeResponse(200, `body:${name}`, {
        'content-type': 'text/plain',
      });
    };

    const promise = downloadTargets({
      baseUrl: 'http://127.0.0.1:5050',
      targets,
      outDir,
      concurrency: 2,
      fetchImpl: mockFetch,
    });

    let settled = false;
    promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(
      settled,
      false,
      'downloadTargets must drain in-flight workers before rejecting',
    );
    assert.deepEqual(
      started,
      ['slow.txt', 'fail.txt'],
      'Workers must not start queued targets after the first error',
    );

    releaseSlow();
    await assert.rejects(promise, (err) => err === firstError);
    assert.deepEqual(started, ['slow.txt', 'fail.txt']);
    assert.deepEqual(finished, ['fail.txt', 'slow.txt']);
  });

  it('uses a single ?compress=0 archive request for folders and --all, and falls back when unsupported or disabled', async () => {
    const outDir1 = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'folder-stream-'));
    const outDir2 = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'folder-fallback-'),
    );
    const folderZip = buildSyntheticZip([
      { name: 'proj/a.txt', data: 'alpha', method: 0, dataDescriptor: true },
      { name: 'proj/sub/b.txt', data: 'beta', method: 0, dataDescriptor: true },
    ]);

    const seenUrls = [];
    const archiveFetch = async (url) => {
      seenUrls.push(url);
      if (url.endsWith('/api/files/proj')) {
        return createFakeResponse(
          400,
          { error: 'Not a file' },
          { 'content-type': 'application/json' },
        );
      }
      if (url.endsWith('/api/download-folder/proj?compress=0')) {
        return createFakeResponse(200, folderZip, {
          'content-type': 'application/zip',
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const streamRes = await downloadTargets({
      baseUrl: 'http://127.0.0.1:5050',
      targets: ['proj'],
      outDir: outDir1,
      fetchImpl: archiveFetch,
    });
    assert.equal(streamRes.files.length, 2);
    assert.ok(
      seenUrls.includes(
        'http://127.0.0.1:5050/api/download-folder/proj?compress=0',
      ),
    );
    assert.equal(
      fs.readFileSync(path.join(outDir1, 'proj', 'a.txt'), 'utf8'),
      'alpha',
    );
    assert.equal(
      fs.readFileSync(path.join(outDir1, 'proj', 'sub', 'b.txt'), 'utf8'),
      'beta',
    );

    // Fallback on HTTP 501 from archive endpoint
    const fallbackUrls = [];
    const fallbackFetch = async (url) => {
      fallbackUrls.push(url);
      if (url.endsWith('/api/files/proj')) {
        return createFakeResponse(
          400,
          { error: 'Not a file' },
          { 'content-type': 'application/json' },
        );
      }
      if (url.endsWith('/api/download-folder/proj?compress=0')) {
        return createFakeResponse(
          501,
          { error: 'Not implemented' },
          { 'content-type': 'application/json' },
        );
      }
      if (url.endsWith('/api/folder-manifest/proj')) {
        return createFakeResponse(
          200,
          {
            folderName: 'proj',
            totalBytes: 5,
            files: [
              { relativePath: 'a.txt', size: 5, url: '/api/files/proj/a.txt' },
            ],
          },
          { 'content-type': 'application/json' },
        );
      }
      if (url.endsWith('/api/files/proj/a.txt')) {
        return createFakeResponse(200, 'alpha', {
          'content-type': 'text/plain',
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const fbRes = await downloadTargets({
      baseUrl: 'http://127.0.0.1:5050',
      targets: ['proj'],
      outDir: outDir2,
      fetchImpl: fallbackFetch,
    });
    assert.equal(fbRes.files.length, 1);
    assert.ok(
      fallbackUrls.includes('http://127.0.0.1:5050/api/folder-manifest/proj'),
    );
    assert.equal(
      fs.readFileSync(path.join(outDir2, 'proj', 'a.txt'), 'utf8'),
      'alpha',
    );
  });
});

describe('WebSocket peer discovery unit tests', () => {
  it('prefers global WebSocket, falls back to server/node_modules/ws, and errors cleanly when unavailable', () => {
    class FakeGlobalWs {}
    assert.equal(
      resolveWebSocketCtor({ globalWebSocket: FakeGlobalWs }),
      FakeGlobalWs,
    );

    class FakeFallbackWs {}
    const fromFallback = resolveWebSocketCtor({
      globalWebSocket: undefined,
      requireFn: () => ({ WebSocket: FakeFallbackWs }),
    });
    assert.equal(fromFallback, FakeFallbackWs);

    assert.throws(
      () =>
        resolveWebSocketCtor({
          globalWebSocket: undefined,
          requireFn: () => {
            throw new Error('Cannot find module ws');
          },
        }),
      /Node\.js 22\+/,
    );
  });

  it('builds ws/wss URLs without putting the Room PIN in the query string', () => {
    const httpUrl = buildPeersWsUrl('http://192.168.1.20:5050', {
      pin: '1234',
      name: 'CLI',
    });
    assert.equal(httpUrl, 'ws://192.168.1.20:5050/ws?name=CLI');

    const httpsUrl = buildPeersWsUrl('https://airbridge.local:8443', {
      name: 'CLI',
    });
    assert.equal(httpsUrl, 'wss://airbridge.local:8443/ws?name=CLI');
  });

  it('handles init self-exclusion, room_full, auth_required, and timeout cleanup without dangling sockets', async () => {
    class MockWs extends EventEmitter {
      constructor(url) {
        super();
        this.url = url;
        this.readyState = 1;
        this.closed = false;
        this.terminated = false;
        MockWs.lastInstance = this;
      }
      close() {
        this.closed = true;
        this.readyState = 3;
      }
      terminate() {
        this.terminated = true;
        this.readyState = 3;
      }
    }

    // 1. init strips self clientId and closes socket
    const initPromise = fetchPeers({
      baseUrl: 'http://127.0.0.1:5050',
      WebSocketImpl: MockWs,
      timeoutMs: 1000,
    });
    MockWs.lastInstance.emit(
      'message',
      JSON.stringify({
        type: 'init',
        clientId: 'cli_self',
        devices: [
          { id: 'cli_self', name: 'AirBridge CLI', os: 'Linux' },
          { id: 'peer_1', name: 'Pixel', os: 'Android', ip: '192.168.1.25' },
        ],
      }),
    );
    const initRes = await initPromise;
    assert.equal(initRes.clientId, 'cli_self');
    assert.equal(initRes.peers.length, 1);
    assert.equal(initRes.peers[0].id, 'peer_1');
    assert.equal(MockWs.lastInstance.closed, true);

    // 2. room_full closes socket and rejects with clear error
    const fullPromise = fetchPeers({
      baseUrl: 'http://127.0.0.1:5050',
      WebSocketImpl: MockWs,
      timeoutMs: 1000,
    });
    MockWs.lastInstance.emit(
      'message',
      JSON.stringify({
        type: 'room_full',
        currentCount: 2,
        maxParticipants: 2,
        message: 'Room is full (2/2 people joined)',
      }),
    );
    await assert.rejects(() => fullPromise, /Room is full/);
    assert.equal(MockWs.lastInstance.closed, true);

    // 3. auth_required closes socket and rejects with actionable error
    const authPromise = fetchPeers({
      baseUrl: 'http://127.0.0.1:5050',
      WebSocketImpl: MockWs,
      timeoutMs: 1000,
    });
    MockWs.lastInstance.emit(
      'message',
      JSON.stringify({
        type: 'auth_required',
        officeSecurity: true,
        requiresApproval: false,
      }),
    );
    await assert.rejects(() => authPromise, /--pin/);
    assert.equal(MockWs.lastInstance.closed, true);

    // 4. Stalled handshake times out and terminates socket cleanly
    const timeoutPromise = fetchPeers({
      baseUrl: 'http://127.0.0.1:5050',
      WebSocketImpl: MockWs,
      timeoutMs: 120,
    });
    await assert.rejects(() => timeoutPromise, /Timed out/);
    assert.equal(MockWs.lastInstance.terminated, true);
  });
});

describe('CLI receive, clipboard read, and peer discovery end-to-end against unmodified server', () => {
  it('supports ls, get (file, folder, zip, all, stdout, overwrite), clipboard --get/paste, and peers', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    const port = server.address().port;
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    fs.mkdirSync(path.join(uploadsDir, 'docs', 'nested'), { recursive: true });
    fs.writeFileSync(
      path.join(uploadsDir, 'report.csv'),
      'id,value\n1,alpha\n2,beta\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(uploadsDir, 'docs', 'readme.txt'),
      'folder root doc',
      'utf8',
    );
    fs.writeFileSync(
      path.join(uploadsDir, 'docs', 'nested', 'spec.txt'),
      'nested spec doc',
      'utf8',
    );

    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'downloads-'));
    const allOutDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'downloads-all-'),
    );
    const zipOutDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'downloads-zip-'),
    );

    let peerWs = null;
    let peerClientId = null;

    try {
      // Connect a simulated peer so `airbridge peers` has a peer to discover
      peerWs = new WsPackageWebSocket(
        `ws://127.0.0.1:${port}/ws?id=peer_android_1&name=Pixel%209&simulatePeer=1`,
      );
      peerClientId = await new Promise((resolve, reject) => {
        peerWs.once('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8'));
          resolve(msg.clientId);
        });
        peerWs.once('error', reject);
      });

      // 1. `airbridge ls --json`
      const lsOut = createCaptureStream();
      const lsErr = createCaptureStream();
      const lsCode = await runCli(
        ['ls', '--port', String(port), '--no-autostart', '--json'],
        { stdout: lsOut, stderr: lsErr },
      );
      assert.equal(lsCode, 0, lsErr.getText());
      const lsJson = JSON.parse(lsOut.getText());
      const names = lsJson.files.map((f) => f.name).sort();
      assert.deepEqual(names, ['docs', 'report.csv']);

      // 2. `airbridge get report.csv --out <outDir>`
      const getOut = createCaptureStream();
      const getErr = createCaptureStream();
      const getCode = await runCli(
        [
          'get',
          'report.csv',
          '--out',
          outDir,
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: getOut, stderr: getErr },
      );
      assert.equal(getCode, 0, getErr.getText());
      assert.equal(
        fs.readFileSync(path.join(outDir, 'report.csv'), 'utf8'),
        'id,value\n1,alpha\n2,beta\n',
      );

      // 2b. Re-downloading without --overwrite fails cleanly; with --overwrite succeeds
      const dupOut = createCaptureStream();
      const dupErr = createCaptureStream();
      const dupCode = await runCli(
        [
          'get',
          'report.csv',
          '--out',
          outDir,
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: dupOut, stderr: dupErr },
      );
      assert.equal(dupCode, 1);
      assert.match(dupErr.getText(), /--overwrite/);

      const owOut = createCaptureStream();
      const owErr = createCaptureStream();
      const owCode = await runCli(
        [
          'get',
          'report.csv',
          '--out',
          outDir,
          '--overwrite',
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: owOut, stderr: owErr },
      );
      assert.equal(owCode, 0, owErr.getText());

      // 3. `airbridge get report.csv --stdout` (and `-o -`) keeps stdout strictly raw bytes
      const rawOut = createCaptureStream();
      const rawErr = createCaptureStream();
      const rawCode = await runCli(
        [
          'get',
          'report.csv',
          '--stdout',
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: rawOut, stderr: rawErr },
      );
      assert.equal(rawCode, 0, rawErr.getText());
      assert.equal(rawOut.getText(), 'id,value\n1,alpha\n2,beta\n');
      assert.equal(rawErr.getText(), '');

      const dashOut = createCaptureStream();
      const dashErr = createCaptureStream();
      const dashCode = await runCli(
        [
          'pull',
          'report.csv',
          '-o',
          '-',
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: dashOut, stderr: dashErr },
      );
      assert.equal(dashCode, 0, dashErr.getText());
      assert.equal(dashOut.getText(), 'id,value\n1,alpha\n2,beta\n');

      // 4. `airbridge get docs --out <outDir>` downloads nested folder via folder-manifest
      const dirOut = createCaptureStream();
      const dirErr = createCaptureStream();
      const dirCode = await runCli(
        [
          'get',
          'docs',
          '--out',
          outDir,
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: dirOut, stderr: dirErr },
      );
      assert.equal(dirCode, 0, dirErr.getText());
      assert.equal(
        fs.readFileSync(path.join(outDir, 'docs', 'readme.txt'), 'utf8'),
        'folder root doc',
      );
      assert.equal(
        fs.readFileSync(
          path.join(outDir, 'docs', 'nested', 'spec.txt'),
          'utf8',
        ),
        'nested spec doc',
      );

      // 5. `airbridge get docs --zip --out <zipOutDir>` and `airbridge get --all --zip --out <zipOutDir>`
      const zipDirCode = await runCli(
        [
          'get',
          'docs',
          '--zip',
          '--out',
          zipOutDir,
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: createCaptureStream(), stderr: createCaptureStream() },
      );
      assert.equal(zipDirCode, 0);
      const docsZipBytes = fs.readFileSync(path.join(zipOutDir, 'docs.zip'));
      assert.equal(docsZipBytes[0], 0x50); // 'P'
      assert.equal(docsZipBytes[1], 0x4b); // 'K'

      const allZipCode = await runCli(
        [
          'get',
          '--all',
          '--zip',
          '--out',
          zipOutDir,
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: createCaptureStream(), stderr: createCaptureStream() },
      );
      assert.equal(allZipCode, 0);
      const allZipBytes = fs.readFileSync(
        path.join(zipOutDir, 'AirBridge_Files.zip'),
      );
      assert.equal(allZipBytes[0], 0x50);
      assert.equal(allZipBytes[1], 0x4b);

      // 6. `airbridge get --all --out <allOutDir>`
      const allCode = await runCli(
        [
          'get',
          '--all',
          '--out',
          allOutDir,
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: createCaptureStream(), stderr: createCaptureStream() },
      );
      assert.equal(allCode, 0);
      assert.equal(
        fs.readFileSync(path.join(allOutDir, 'report.csv'), 'utf8'),
        'id,value\n1,alpha\n2,beta\n',
      );
      assert.equal(
        fs.readFileSync(
          path.join(allOutDir, 'docs', 'nested', 'spec.txt'),
          'utf8',
        ),
        'nested spec doc',
      );

      // 7. Clipboard push + read via `clipboard --get`, bare `clipboard`, `paste`, and `--json`
      const pushCode = await runCli(
        [
          'clipboard',
          'secret-token-42',
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: createCaptureStream(), stderr: createCaptureStream() },
      );
      assert.equal(pushCode, 0);

      for (const args of [
        ['clipboard', '--get', '--port', String(port), '--no-autostart'],
        ['clipboard', '--port', String(port), '--no-autostart'],
        ['paste', '--port', String(port), '--no-autostart'],
      ]) {
        const cOut = createCaptureStream();
        const cErr = createCaptureStream();
        const cCode = await runCli(args, { stdout: cOut, stderr: cErr });
        assert.equal(cCode, 0, cErr.getText());
        assert.equal(cOut.getText(), 'secret-token-42');
        assert.equal(cErr.getText(), '');
      }

      const clipJsonOut = createCaptureStream();
      const clipJsonCode = await runCli(
        [
          'clipboard',
          '--get',
          '--json',
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: clipJsonOut, stderr: createCaptureStream() },
      );
      assert.equal(clipJsonCode, 0);
      const clipJson = JSON.parse(clipJsonOut.getText());
      assert.equal(clipJson.latest.text, 'secret-token-42');

      // 8. `airbridge peers --json` using Node's global WebSocket and excluding self clientId
      const peersOut = createCaptureStream();
      const peersErr = createCaptureStream();
      const peersCode = await runCli(
        ['peers', '--port', String(port), '--no-autostart', '--json'],
        { stdout: peersOut, stderr: peersErr },
      );
      assert.equal(peersCode, 0, peersErr.getText());
      const peersJson = JSON.parse(peersOut.getText());
      assert.ok(peersJson.clientId);
      assert.ok(
        peersJson.peers.some(
          (p) => p.id === peerClientId && p.name === 'Pixel 9',
        ),
      );
      assert.equal(
        peersJson.peers.some((p) => p.id === peersJson.clientId),
        false,
      );

      // 8b. Also verify fallback `ws` package constructor works against the live server
      const wsPkgResult = await fetchPeers({
        baseUrl: `http://127.0.0.1:${port}`,
        WebSocketImpl: WsPackageWebSocket,
      });
      assert.ok(wsPkgResult.peers.some((p) => p.id === peerClientId));
      assert.equal(
        wsPkgResult.peers.some((p) => p.id === wsPkgResult.clientId),
        false,
      );
    } finally {
      if (peerWs && peerWs.readyState === WsPackageWebSocket.OPEN) {
        peerWs.close();
      }
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('handles room_full, auth_required, and handshake timeout against a live WebSocket server', async () => {
    let mode = 'room_full';
    const httpSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          hostname: 'mock-host',
          primaryIp: '127.0.0.1',
          allIps: ['127.0.0.1'],
          platform: process.platform,
          officeSecurity: { enabled: true },
          roomSettings: { roomName: 'Test Room' },
        }),
      );
    });
    const wss = new WebSocketServer({ server: httpSrv });
    wss.on('connection', (ws) => {
      if (mode === 'room_full') {
        ws.send(
          JSON.stringify({
            type: 'room_full',
            maxParticipants: 1,
            currentCount: 1,
            message: 'Room is full (1/1 people joined)',
          }),
        );
        ws.close(4003, 'Room is full');
      } else if (mode === 'auth_required') {
        ws.send(
          JSON.stringify({
            type: 'auth_required',
            officeSecurity: true,
            requiresApproval: false,
            clientId: 'tmp_1',
          }),
        );
      } else if (mode === 'stall') {
        // Intentionally send nothing to exercise timeout cleanup
      }
    });

    await new Promise((resolve) => httpSrv.listen(0, '127.0.0.1', resolve));
    const port = httpSrv.address().port;

    try {
      // room_full
      mode = 'room_full';
      const fullErr = createCaptureStream();
      const fullCode = await runCli(
        ['peers', '--port', String(port), '--no-autostart'],
        { stdout: createCaptureStream(), stderr: fullErr },
      );
      assert.equal(fullCode, 1);
      assert.match(fullErr.getText(), /Room is full/);

      // auth_required
      mode = 'auth_required';
      const authErr = createCaptureStream();
      const authCode = await runCli(
        ['peers', '--port', String(port), '--no-autostart'],
        { stdout: createCaptureStream(), stderr: authErr },
      );
      assert.equal(authCode, 1);
      assert.match(authErr.getText(), /--pin/);

      // timeout
      mode = 'stall';
      const stallErr = createCaptureStream();
      const stallCode = await runCli(
        ['peers', '--port', String(port), '--no-autostart'],
        { stdout: createCaptureStream(), stderr: stallErr, wsTimeoutMs: 150 },
      );
      assert.equal(stallCode, 1);
      assert.match(stallErr.getText(), /Timed out/);
    } finally {
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {}
      }
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => httpSrv.close(resolve));
    }
  });
});

describe('CLI --resume HTTP 206 continuation and SHA-256 verification', () => {
  it('parses --resume flag and documents it in help text', () => {
    const parsed = parseArgs(['get', 'archive.bin', '--resume']);
    assert.equal(parsed.command, 'get');
    assert.equal(parsed.resume, true);
    assert.deepEqual(parsed.paths, ['archive.bin']);
    assert.match(getHelpText(), /--resume/);
  });

  it('preserves partial file on stream error, appends on HTTP 206, restarts on HTTP 200, completes on matching HTTP 416, and rejects stale SHA-256', async () => {
    const crypto = require('node:crypto');
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'cli-resume-unit-'));
    const fullContent = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    const fullSha = crypto
      .createHash('sha256')
      .update(fullContent)
      .digest('hex');

    // 1. Preserves partial file on error when --resume is set
    const partialPath = path.join(outDir, 'partial.bin');
    let chunkIndex = 0;
    const failingStream = new ReadableStream({
      async pull(controller) {
        if (chunkIndex === 0) {
          chunkIndex += 1;
          controller.enqueue(fullContent.subarray(0, 10));
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
        controller.error(new Error('Simulated network drop'));
      },
    });
    await assert.rejects(
      () =>
        downloadUrlToFile({
          url: 'http://127.0.0.1:5050/api/files/partial.bin',
          destPath: partialPath,
          resume: true,
          maxRetries: 0,
          fetchImpl: async () =>
            new Response(failingStream, {
              status: 200,
              headers: { 'X-Content-SHA256': fullSha },
            }),
        }),
      /Simulated network drop/,
    );
    assert.equal(fs.existsSync(partialPath), true);
    assert.equal(fs.readFileSync(partialPath).length, 10);

    // 2. Resumes from offset 10 with Range header, appends HTTP 206, and matches SHA-256
    let seenRangeHeader = null;
    const resumed = await downloadUrlToFile({
      url: 'http://127.0.0.1:5050/api/files/partial.bin',
      destPath: partialPath,
      resume: true,
      fetchImpl: async (_url, init) => {
        seenRangeHeader = init.headers.Range;
        return new Response(fullContent.subarray(10), {
          status: 206,
          headers: {
            'Content-Range': `bytes 10-${fullContent.length - 1}/${fullContent.length}`,
            'X-Content-SHA256': fullSha,
          },
        });
      },
    });
    assert.equal(seenRangeHeader, 'bytes=10-');
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.bytesWritten, fullContent.length);
    assert.deepEqual(fs.readFileSync(partialPath), fullContent);

    // 3. Matching-size HTTP 416 is treated as already complete
    const alreadyDone = await downloadUrlToFile({
      url: 'http://127.0.0.1:5050/api/files/partial.bin',
      destPath: partialPath,
      resume: true,
      fetchImpl: async (_url, init) => {
        assert.equal(init.headers.Range, `bytes=${fullContent.length}-`);
        return new Response(null, {
          status: 416,
          headers: {
            'Content-Range': `bytes */${fullContent.length}`,
            'X-Content-SHA256': fullSha,
          },
        });
      },
    });
    assert.equal(alreadyDone.alreadyComplete, true);
    assert.equal(alreadyDone.bytesWritten, fullContent.length);

    // 4. HTTP 200 on an existing file without --overwrite refuses to truncate with EEXIST
    const restartPath = path.join(outDir, 'restart.bin');
    fs.writeFileSync(restartPath, 'STALE_PREFIX');
    await assert.rejects(
      () =>
        downloadUrlToFile({
          url: 'http://127.0.0.1:5050/api/files/restart.bin',
          destPath: restartPath,
          resume: true,
          fetchImpl: async () =>
            new Response(fullContent, {
              status: 200,
              headers: { 'X-Content-SHA256': fullSha },
            }),
        }),
      (err) => err && err.code === 'EEXIST' && /--overwrite/.test(err.message),
    );
    assert.equal(fs.readFileSync(restartPath, 'utf8'), 'STALE_PREFIX');

    // 4b. With --overwrite, HTTP 200 restarts cleanly from byte 0
    const restarted = await downloadUrlToFile({
      url: 'http://127.0.0.1:5050/api/files/restart.bin',
      destPath: restartPath,
      resume: true,
      overwrite: true,
      fetchImpl: async () =>
        new Response(fullContent, {
          status: 200,
          headers: { 'X-Content-SHA256': fullSha },
        }),
    });
    assert.equal(restarted.bytesWritten, fullContent.length);
    assert.deepEqual(fs.readFileSync(restartPath), fullContent);

    // 5. Stale partial file whose SHA-256 no longer matches host is discarded with clear error
    const stalePath = path.join(outDir, 'stale.bin');
    fs.writeFileSync(stalePath, Buffer.from('WRONG_BYTE'));
    await assert.rejects(
      () =>
        downloadUrlToFile({
          url: 'http://127.0.0.1:5050/api/files/stale.bin',
          destPath: stalePath,
          resume: true,
          fetchImpl: async () =>
            new Response(fullContent.subarray(10), {
              status: 206,
              headers: {
                'Content-Range': `bytes 10-${fullContent.length - 1}/${fullContent.length}`,
                'X-Content-SHA256': fullSha,
              },
            }),
        }),
      /SHA-256 mismatch/i,
    );
    assert.equal(fs.existsSync(stalePath), false);
  });

  it('resumes a partial file end-to-end with `airbridge get <file> --resume` against the AirBridge server', async () => {
    const crypto = require('node:crypto');
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'cli-resume-e2e-'));
    const payload = crypto.randomBytes(64 * 1024);
    const expectedSha = crypto
      .createHash('sha256')
      .update(payload)
      .digest('hex');

    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, 'resume-e2e.bin'), payload);
    // Seed first 20 KB locally to simulate an interrupted download
    const localFile = path.join(outDir, 'resume-e2e.bin');
    fs.writeFileSync(localFile, payload.subarray(0, 20 * 1024));

    try {
      const out = createCaptureStream();
      const err = createCaptureStream();
      const code = await runCli(
        [
          'get',
          'resume-e2e.bin',
          '--resume',
          '--out',
          outDir,
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: out, stderr: err },
      );
      assert.equal(code, 0, err.getText());
      const finalBytes = fs.readFileSync(localFile);
      assert.equal(finalBytes.length, payload.length);
      const actualSha = crypto
        .createHash('sha256')
        .update(finalBytes)
        .digest('hex');
      assert.equal(actualSha, expectedSha);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('persists X-AirBridge-Resume-Token in a 0600 sibling sidecar, loads it automatically on retry, and cleans it up on completion or checksum mismatch', async () => {
    const crypto = require('node:crypto');
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'cli-resume-sidecar-'),
    );
    const fullContent = Buffer.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');
    const fullSha = crypto
      .createHash('sha256')
      .update(fullContent)
      .digest('hex');
    const destPath = path.join(outDir, 'secret-report.bin');
    const sidecarPath = getResumeSidecarPath(destPath);
    const fileUrl = 'http://127.0.0.1:5050/api/files/secret-report.bin';
    const token = 'tok_0123456789abcdef0123456789abcdef';

    // 1. Initial run sends Range: bytes=0- and persists sidecar with 0600 permissions before stream drops
    let firstRangeHeader = null;
    let chunkCount = 0;
    const interruptedStream = new ReadableStream({
      async pull(controller) {
        if (chunkCount === 0) {
          chunkCount += 1;
          controller.enqueue(fullContent.subarray(0, 12));
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
        controller.error(new Error('Connection reset'));
      },
    });
    await assert.rejects(
      () =>
        downloadUrlToFile({
          url: fileUrl,
          destPath,
          resume: true,
          maxRetries: 0,
          fetchImpl: async (_url, init) => {
            firstRangeHeader = init.headers.Range;
            return new Response(interruptedStream, {
              status: 206,
              headers: {
                'Content-Range': `bytes 0-${fullContent.length - 1}/${fullContent.length}`,
                'Content-Length': String(fullContent.length),
                'X-Content-SHA256': fullSha,
                'X-AirBridge-Resume-Token': token,
              },
            });
          },
        }),
      /Connection reset/,
    );

    assert.equal(firstRangeHeader, 'bytes=0-');
    assert.equal(path.dirname(sidecarPath), outDir);
    assert.ok(path.basename(sidecarPath).startsWith('.'));
    assert.equal(fs.existsSync(sidecarPath), true);
    if (process.platform !== 'win32') {
      const mode = fs.statSync(sidecarPath).mode & 0o777;
      assert.equal(mode, 0o600);
    }
    const savedSidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
    assert.equal(savedSidecar.url, fileUrl);
    assert.equal(savedSidecar.resumeToken, token);
    assert.equal(savedSidecar.sha256, fullSha);

    // 2. Retry automatically loads sidecar token, finishes download, and removes sidecar
    let retryHeaders = null;
    const resumed = await downloadUrlToFile({
      url: fileUrl,
      destPath,
      resume: true,
      fetchImpl: async (_url, init) => {
        retryHeaders = init.headers;
        return new Response(fullContent.subarray(12), {
          status: 206,
          headers: {
            'Content-Range': `bytes 12-${fullContent.length - 1}/${fullContent.length}`,
            'Content-Length': String(fullContent.length - 12),
            'X-Content-SHA256': fullSha,
            'X-AirBridge-Resume-Token': token,
          },
        });
      },
    });
    assert.equal(retryHeaders.Range, 'bytes=12-');
    assert.equal(retryHeaders['X-AirBridge-Resume-Token'], token);
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.bytesWritten, fullContent.length);
    assert.equal('resumeToken' in resumed, false);
    assert.equal(fs.existsSync(sidecarPath), false);
    assert.deepEqual(fs.readFileSync(destPath), fullContent);

    // 3. Checksum mismatch removes both stale partial file and sidecar
    const mismatchPath = path.join(outDir, 'mismatch.bin');
    const mismatchSidecar = getResumeSidecarPath(mismatchPath);
    fs.writeFileSync(mismatchPath, Buffer.from('STALE_BYTES!'));
    fs.writeFileSync(
      mismatchSidecar,
      JSON.stringify({
        version: 1,
        url: 'http://127.0.0.1:5050/api/files/mismatch.bin',
        resumeToken: token,
        sha256: fullSha,
      }),
      { mode: 0o600 },
    );
    await assert.rejects(
      () =>
        downloadUrlToFile({
          url: 'http://127.0.0.1:5050/api/files/mismatch.bin',
          destPath: mismatchPath,
          resume: true,
          fetchImpl: async () =>
            new Response(fullContent.subarray(12), {
              status: 206,
              headers: {
                'Content-Range': `bytes 12-${fullContent.length - 1}/${fullContent.length}`,
                'X-Content-SHA256': fullSha,
              },
            }),
        }),
      /SHA-256 mismatch/i,
    );
    assert.equal(fs.existsSync(mismatchPath), false);
    assert.equal(fs.existsSync(mismatchSidecar), false);
  });

  it('recovers a targeted maxDownloads: 1 download after active lease expires using persisted sidecar token without leaking the token', async () => {
    const crypto = require('node:crypto');
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'cli-resume-targeted-'),
    );
    const filename = 'targeted-lease-resume.bin';
    const payload = crypto.randomBytes(32 * 1024 * 1024);
    const expectedSha = crypto
      .createHash('sha256')
      .update(payload)
      .digest('hex');

    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, filename), payload);
    stateStore.setTargetedFile(filename, {
      recipientIds: ['dev_cli_alice'],
      maxDownloads: 1,
      downloadCount: 0,
      expiresAt: Date.now() + 60_000,
    });

    const aliceToken = issueDeviceToken('dev_cli_alice');
    const localFile = path.join(outDir, filename);
    const sidecarPath = getResumeSidecarPath(localFile);
    let capturedToken = null;

    // Helper that injects Alice's targeted device auth headers
    const makeTargetedFetch = ({ abortAfterBytes = null } = {}) => {
      return async (url, init = {}) => {
        const headers = {
          ...init.headers,
          'x-airbridge-device-token': aliceToken,
          'x-airbridge-simulated-peer': 'true',
        };
        if (
          abortAfterBytes !== null &&
          url.includes(`/api/files/${filename}`)
        ) {
          const controller = new AbortController();
          const res = await fetch(url, {
            ...init,
            headers,
            signal: controller.signal,
          });
          const tok = res.headers.get('x-airbridge-resume-token');
          if (tok) capturedToken = tok;
          const reader = res.body.getReader();
          let sent = 0;
          let shouldErrorNext = false;
          const partialStream = new ReadableStream({
            async pull(streamController) {
              if (shouldErrorNext) {
                await new Promise((resolve) => setTimeout(resolve, 15));
                streamController.error(new Error('Simulated mid-stream drop'));
                return;
              }
              const { value, done } = await reader.read();
              if (done) {
                streamController.close();
                return;
              }
              const buf = Buffer.from(value);
              const remaining = abortAfterBytes - sent;
              if (buf.length >= remaining) {
                if (remaining > 0) {
                  streamController.enqueue(buf.subarray(0, remaining));
                  sent += remaining;
                }
                controller.abort();
                shouldErrorNext = true;
                return;
              }
              streamController.enqueue(buf);
              sent += buf.length;
            },
          });
          return new Response(partialStream, {
            status: res.status,
            headers: res.headers,
          });
        }
        return fetch(url, { ...init, headers });
      };
    };

    try {
      // 1. First run aborts mid-stream after 64 KB; sidecar token is saved
      const err1 = createCaptureStream();
      const out1 = createCaptureStream();
      const code1 = await runCli(
        [
          'get',
          filename,
          '--resume',
          '--out',
          outDir,
          '--port',
          String(port),
          '--no-autostart',
        ],
        {
          stdout: out1,
          stderr: err1,
          fetchImpl: makeTargetedFetch({ abortAfterBytes: 64 * 1024 }),
        },
      );
      assert.equal(code1, 1);
      assert.ok(capturedToken && capturedToken.length >= 16);
      assert.equal(fs.readFileSync(localFile).length, 4 * 64 * 1024);
      assert.equal(fs.existsSync(sidecarPath), true);
      assert.equal(out1.getText().includes(capturedToken), false);
      assert.equal(err1.getText().includes(capturedToken), false);

      // 2. Wait past the 100ms active grant TTL so grant.expiresAt has expired
      await new Promise((resolve) => setTimeout(resolve, 160));

      // 3. Retry with --resume --json; should succeed without HTTP 403 and delete sidecar
      const out2 = createCaptureStream();
      const err2 = createCaptureStream();
      const code2 = await runCli(
        [
          'get',
          filename,
          '--resume',
          '--json',
          '--out',
          outDir,
          '--port',
          String(port),
          '--no-autostart',
        ],
        {
          stdout: out2,
          stderr: err2,
          fetchImpl: makeTargetedFetch(),
        },
      );
      assert.equal(code2, 0, err2.getText());
      assert.equal(fs.existsSync(sidecarPath), false);
      const finalBytes = fs.readFileSync(localFile);
      assert.equal(finalBytes.length, payload.length);
      const actualSha = crypto
        .createHash('sha256')
        .update(finalBytes)
        .digest('hex');
      assert.equal(actualSha, expectedSha);
      assert.equal(stateStore.getTargetedFile(filename).downloadCount, 1);

      const jsonText = out2.getText();
      assert.equal(jsonText.includes(capturedToken), false);
      assert.equal(err2.getText().includes(capturedToken), false);
      const parsedJson = JSON.parse(jsonText);
      assert.equal(parsedJson.files[0].resumed, true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('rejects --resume combined with --zip and leaves existing local .zip files untouched', async () => {
    assert.throws(
      () => parseArgs(['get', '--all', '--zip', '--resume'], {}),
      /Cannot combine --resume with --zip/,
    );
    assert.throws(
      () => parseArgs(['get', 'docs', '--zip', '--resume'], {}),
      /Cannot combine --resume with --zip/,
    );

    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'cli-zip-guard-'));
    const allZipPath = path.join(outDir, 'AirBridge_Files.zip');
    const docsZipPath = path.join(outDir, 'docs.zip');
    fs.writeFileSync(allZipPath, 'ORIGINAL_ALL_ZIP', 'utf8');
    fs.writeFileSync(docsZipPath, 'ORIGINAL_DOCS_ZIP', 'utf8');

    await assert.rejects(
      () =>
        downloadTargets({
          baseUrl: 'http://127.0.0.1:5050',
          all: true,
          zip: true,
          resume: true,
          outDir,
          fetchImpl: async () => {
            throw new Error('Should not have made any network request');
          },
        }),
      /Cannot combine --resume with --zip/,
    );

    const errAll = createCaptureStream();
    const codeAll = await runCli(
      ['get', '--all', '--zip', '--resume', '--out', outDir, '--no-autostart'],
      { stdout: createCaptureStream(), stderr: errAll },
    );
    assert.equal(codeAll, 1);
    assert.match(errAll.getText(), /Cannot combine --resume with --zip/);
    assert.equal(fs.readFileSync(allZipPath, 'utf8'), 'ORIGINAL_ALL_ZIP');

    const errDir = createCaptureStream();
    const codeDir = await runCli(
      ['get', 'docs', '--zip', '--resume', '--out', outDir, '--no-autostart'],
      { stdout: createCaptureStream(), stderr: errDir },
    );
    assert.equal(codeDir, 1);
    assert.match(errDir.getText(), /Cannot combine --resume with --zip/);
    assert.equal(fs.readFileSync(docsZipPath, 'utf8'), 'ORIGINAL_DOCS_ZIP');
  });

  it('credits preexisting bytes in folder resume progress without skewing speed and prints distinct downloaded, resumed, and skipped counts', async () => {
    const crypto = require('node:crypto');
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'cli-folder-resume-'),
    );
    const completeData = Buffer.alloc(10 * 1024, 0x41); // 10 KB already complete
    const partialData = Buffer.alloc(10 * 1024, 0x42); // 10 KB (6 KB local, 4 KB remaining)
    const freshData = Buffer.alloc(4 * 1024, 0x43); // 4 KB brand new
    const totalFolderBytes =
      completeData.length + partialData.length + freshData.length; // 24 KB

    const shaOf = (buf) =>
      crypto.createHash('sha256').update(buf).digest('hex');

    fs.mkdirSync(path.join(outDir, 'bundle'), { recursive: true });
    fs.writeFileSync(path.join(outDir, 'bundle', 'done.bin'), completeData);
    fs.writeFileSync(
      path.join(outDir, 'bundle', 'half.bin'),
      partialData.subarray(0, 6 * 1024),
    );

    const filesMap = new Map([
      ['bundle/done.bin', completeData],
      ['bundle/half.bin', partialData],
      ['bundle/new.bin', freshData],
    ]);

    let fakeClock = 10_000;
    const progressChunks = [];
    const ttyStderr = new Writable({
      write(chunk, _encoding, callback) {
        progressChunks.push(chunk.toString('utf8'));
        callback();
      },
    });
    ttyStderr.isTTY = true;
    ttyStderr.columns = 140;

    const httpSrv = http.createServer((req, res) => {
      if (req.url === '/api/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            hostname: 'mock-host',
            primaryIp: '127.0.0.1',
            allIps: ['127.0.0.1'],
            platform: process.platform,
            officeSecurity: { enabled: false },
            roomSettings: { roomName: 'Test Room' },
          }),
        );
        return;
      }
      if (req.url === '/api/folder-manifest/bundle') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            folderName: 'bundle',
            totalBytes: totalFolderBytes,
            files: [
              {
                relativePath: 'done.bin',
                size: completeData.length,
                url: '/api/files/bundle/done.bin',
              },
              {
                relativePath: 'half.bin',
                size: partialData.length,
                url: '/api/files/bundle/half.bin',
              },
              {
                relativePath: 'new.bin',
                size: freshData.length,
                url: '/api/files/bundle/new.bin',
              },
            ],
          }),
        );
        return;
      }
      if (req.url === '/api/files/bundle') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not a file' }));
        return;
      }
      if (req.url.startsWith('/api/files/')) {
        const key = decodeURIComponent(req.url.slice('/api/files/'.length));
        if (key === 'bundle') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Not a file' }));
          return;
        }
        const data = filesMap.get(key);
        if (!data) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const rangeHeader = req.headers.range || '';
        const match = /^bytes=(\d+)-$/i.exec(rangeHeader);
        const start = match ? Number(match[1]) : 0;
        if (start >= data.length) {
          res.writeHead(416, {
            'Content-Range': `bytes */${data.length}`,
            'X-Content-SHA256': shaOf(data),
          });
          res.end();
          return;
        }
        // Advance clock by 2 seconds per network transfer so speed is deterministic
        fakeClock += 2000;
        const slice = data.subarray(start);
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${data.length - 1}/${data.length}`,
          'Content-Length': String(slice.length),
          'X-Content-SHA256': shaOf(data),
        });
        res.end(slice);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => httpSrv.listen(0, '127.0.0.1', resolve));
    const port = httpSrv.address().port;

    try {
      const stdout = createCaptureStream();
      const code = await runCli(
        [
          'get',
          'bundle',
          '--resume',
          '--concurrency',
          '1',
          '--out',
          outDir,
          '--port',
          String(port),
          '--no-autostart',
        ],
        {
          stdout,
          stderr: ttyStderr,
          progressOptions: {
            isTTY: true,
            throttleMs: 0,
            now: () => fakeClock,
          },
        },
      );
      assert.equal(code, 0);

      // Progress output reached 100% (24.0 KB / 24.0 KB) and speed was computed from 8 KB new bytes / 4s = 2.0 KB/s (not 24 KB / 4s = 6.0 KB/s)
      const rendered = progressChunks.join('');
      assert.match(rendered, /100%/);
      assert.match(rendered, /24\.0 KB \/ 24\.0 KB/);
      assert.match(rendered, /2\.0 KB\/s/);
      assert.doesNotMatch(rendered, /6\.0 KB\/s/);

      // Human-readable summary distinguishes downloaded, resumed, and skipped counts
      const outText = stdout.getText();
      assert.match(outText, /1 downloaded/);
      assert.match(outText, /1 resumed/);
      assert.match(outText, /1 already complete \(skipped\)/);
      assert.match(outText, /bundle\/done\.bin.*already complete/);
      assert.match(outText, /bundle\/half\.bin.*resumed/);

      // Also verify --json preserves top-level fields and per-file status flags
      const jsonOutDir = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'cli-folder-resume-json-'),
      );
      fs.mkdirSync(path.join(jsonOutDir, 'bundle'), { recursive: true });
      fs.writeFileSync(
        path.join(jsonOutDir, 'bundle', 'done.bin'),
        completeData,
      );
      fs.writeFileSync(
        path.join(jsonOutDir, 'bundle', 'half.bin'),
        partialData.subarray(0, 6 * 1024),
      );

      const jsonStdout = createCaptureStream();
      const jsonCode = await runCli(
        [
          'get',
          'bundle',
          '--resume',
          '--json',
          '--concurrency',
          '1',
          '--out',
          jsonOutDir,
          '--port',
          String(port),
          '--no-autostart',
        ],
        {
          stdout: jsonStdout,
          stderr: createCaptureStream(),
        },
      );
      assert.equal(jsonCode, 0);
      const jsonPayload = JSON.parse(jsonStdout.getText());
      assert.equal(jsonPayload.mode, 'files');
      assert.equal(jsonPayload.outDir, path.resolve(jsonOutDir));
      assert.equal(jsonPayload.totalBytes, totalFolderBytes);
      assert.equal(jsonPayload.files.length, 3);
      const byPath = new Map(jsonPayload.files.map((f) => [f.remotePath, f]));
      assert.equal(byPath.get('bundle/done.bin').alreadyComplete, true);
      assert.equal(byPath.get('bundle/done.bin').resumed, true);
      assert.equal(byPath.get('bundle/half.bin').resumed, true);
      assert.equal(byPath.get('bundle/half.bin').alreadyComplete, undefined);
      assert.equal(byPath.get('bundle/new.bin').resumed, undefined);
      assert.equal(byPath.get('bundle/new.bin').alreadyComplete, undefined);
    } finally {
      httpSrv.closeAllConnections?.();
      await new Promise((resolve) => httpSrv.close(resolve));
    }

    // Direct unit check on createProgressReporter preexistingBytes speed & ETA
    let t = 0;
    const unitErr = createCaptureStream();
    unitErr.isTTY = true;
    unitErr.columns = 120;
    const rep = createProgressReporter({
      stderr: unitErr,
      enabled: true,
      isTTY: true,
      throttleMs: 0,
      now: () => t,
    });
    rep.start({ phase: 'Downloading', totalBytes: 10000, totalFiles: 2 });
    rep.addPreexistingBytes(5000, 'a.bin'); // 50% done, 0 B/s
    t = 1000; // 1s elapsed
    rep.addBytes(1000, 'b.bin'); // 60% done, 1000 B/s, remaining 4000 B -> ETA 4s
    const unitOutput = unitErr.getText();
    assert.match(unitOutput, /60%/);
    assert.match(unitOutput, /1000 B\/s/);
    assert.match(unitOutput, /ETA 4s/);
  });

  function makeDeterministicPayload(length, seed = 0x9e3779b9) {
    const out = Buffer.allocUnsafe(length);
    let state = seed >>> 0;
    for (let i = 0; i < length; i += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      out[i] = (state >>> 24) & 0xff;
    }
    return out;
  }

  it('matches node:crypto across empty, block-boundary, multi-megabyte, and checkpointed inputs', () => {
    const crypto = require('node:crypto');
    const boundaryLengths = [
      0,
      1,
      55,
      56,
      63,
      64,
      65,
      119,
      120,
      127,
      128,
      129,
      2 * 1024 * 1024 + 17,
    ];

    for (const len of boundaryLengths) {
      const data = makeDeterministicPayload(len, 0x12345678 + len);
      const expected = crypto.createHash('sha256').update(data).digest('hex');
      const hasher = new SerializableSha256();
      hasher.update(data);
      assert.equal(hasher.totalBytes, len);
      assert.equal(hasher.digest('hex'), expected);
      // Calling digest() must be non-destructive
      assert.equal(hasher.digest('hex'), expected);
    }

    // Verify exportState / fromState round-trips across mid-block and block-aligned splits
    const payload = makeDeterministicPayload(4096 + 37, 0x87654321);
    const expectedFull = crypto
      .createHash('sha256')
      .update(payload)
      .digest('hex');

    for (const splitAt of [0, 1, 55, 63, 64, 65, 128, 1000, payload.length]) {
      const part1 = new SerializableSha256().update(
        payload.subarray(0, splitAt),
      );
      const state = part1.exportState();
      assert.equal(state.totalBytes, splitAt);
      const restored = SerializableSha256.fromState(state);
      restored.update(payload.subarray(splitAt));
      assert.equal(restored.totalBytes, payload.length);
      assert.equal(restored.digest('hex'), expectedFull);
    }

    // Strict validation rejects malformed states
    assert.throws(() => SerializableSha256.fromState(null));
    assert.throws(() =>
      SerializableSha256.fromState({ h: 'not-hex', buffer: '', totalBytes: 0 }),
    );
    assert.throws(() =>
      SerializableSha256.fromState({
        h: 'a'.repeat(64),
        buffer: '00',
        totalBytes: 64,
      }),
    );
    assert.throws(() =>
      SerializableSha256.fromState({
        h: 'a'.repeat(64),
        buffer: '',
        totalBytes: -1,
      }),
    );
  });

  it('defers WebAssembly.Module compilation until first SerializableSha256 instantiation and matches JS fallback digests', () => {
    const crypto = require('node:crypto');
    const modulePath = require.resolve('../lib/serializableSha256');
    const originalCacheEntry = require.cache[modulePath];
    const OriginalWebAssemblyModule = WebAssembly.Module;

    const payload = makeDeterministicPayload(2048 + 37, 0x55aa1234);
    const expectedDigest = crypto
      .createHash('sha256')
      .update(payload)
      .digest('hex');

    try {
      // 1. Wasm path: require() must not compile Wasm; first instantiation compiles once and caches.
      let wasmCompileCalls = 0;
      WebAssembly.Module = function SpyWebAssemblyModule(bytes) {
        wasmCompileCalls += 1;
        return new OriginalWebAssemblyModule(bytes);
      };

      delete require.cache[modulePath];
      const { SerializableSha256: LazyWasmSha256 } = require(modulePath);
      assert.equal(
        wasmCompileCalls,
        0,
        'require() must not invoke WebAssembly.Module eagerly',
      );

      const firstWasmHasher = new LazyWasmSha256();
      assert.equal(
        wasmCompileCalls,
        1,
        'first instantiation should compile Wasm once',
      );

      const secondWasmHasher = new LazyWasmSha256();
      assert.equal(
        wasmCompileCalls,
        1,
        'subsequent instantiations must reuse cached compressor',
      );

      const wasmDigest1 = firstWasmHasher.update(payload).digest('hex');
      const wasmDigest2 = secondWasmHasher.update(payload).digest('hex');
      assert.equal(wasmDigest1, expectedDigest);
      assert.equal(wasmDigest2, expectedDigest);

      // Verify SerializableSha256.fromState() also triggers lazy initialization cleanly.
      const savedState = firstWasmHasher.exportState();
      delete require.cache[modulePath];
      wasmCompileCalls = 0;
      const { SerializableSha256: FromStateSha256 } = require(modulePath);
      assert.equal(wasmCompileCalls, 0);
      const restored = FromStateSha256.fromState(savedState);
      assert.equal(wasmCompileCalls, 1);
      assert.equal(restored.digest('hex'), expectedDigest);

      // 2. JS fallback path: when WebAssembly.Module throws, silently fall back to JS and cache it.
      let fallbackAttempts = 0;
      WebAssembly.Module = function ThrowingWebAssemblyModule() {
        fallbackAttempts += 1;
        throw new Error('WebAssembly disabled in test');
      };

      delete require.cache[modulePath];
      const { SerializableSha256: FallbackJsSha256 } = require(modulePath);
      assert.equal(
        fallbackAttempts,
        0,
        'require() must not attempt Wasm compilation before instantiation',
      );

      const jsHasher1 = new FallbackJsSha256();
      assert.equal(fallbackAttempts, 1);
      const jsHasher2 = new FallbackJsSha256();
      assert.equal(
        fallbackAttempts,
        1,
        'JS fallback compressor must be cached without retrying Wasm',
      );

      const jsDigest1 = jsHasher1.update(payload).digest('hex');
      const jsDigest2 = jsHasher2.update(payload).digest('hex');
      assert.equal(jsDigest1, expectedDigest);
      assert.equal(jsDigest2, expectedDigest);
      assert.equal(jsDigest1, wasmDigest1);
    } finally {
      WebAssembly.Module = OriginalWebAssemblyModule;
      if (originalCacheEntry) {
        require.cache[modulePath] = originalCacheEntry;
      } else {
        delete require.cache[modulePath];
      }
    }
  });

  it('completes fresh 200 OK --resume downloads with 0 disk reads and no sidecar file', async () => {
    const crypto = require('node:crypto');
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'cli-resume-fresh-'),
    );
    const payload = makeDeterministicPayload(128 * 1024 + 19, 0x11223344);
    const expectedSha = crypto
      .createHash('sha256')
      .update(payload)
      .digest('hex');

    const destPath = path.join(outDir, 'fresh.bin');
    const checkpointPath = getSha256CheckpointPath(destPath);
    const readPaths = [];
    const origCreateReadStream = fs.createReadStream;
    fs.createReadStream = function spyCreateReadStream(target, ...rest) {
      readPaths.push(path.resolve(String(target)));
      return origCreateReadStream.call(this, target, ...rest);
    };

    try {
      // 1. Streaming response.body path
      const res = await downloadUrlToFile({
        url: 'http://127.0.0.1:5050/api/files/fresh.bin',
        destPath,
        resume: true,
        fetchImpl: async () =>
          new Response(payload, {
            status: 200,
            headers: {
              'Content-Length': String(payload.length),
              'X-Content-SHA256': expectedSha,
            },
          }),
      });
      assert.equal(res.bytesWritten, payload.length);
      assert.deepEqual(fs.readFileSync(destPath), payload);
      assert.equal(fs.existsSync(checkpointPath), false);
      assert.equal(
        readPaths.filter((p) => p === path.resolve(destPath)).length,
        0,
      );

      // 2. response.arrayBuffer() fallback path (no response.body)
      const bufDestPath = path.join(outDir, 'fresh-arraybuf.bin');
      const bufCheckpointPath = getSha256CheckpointPath(bufDestPath);
      const bufRes = await downloadUrlToFile({
        url: 'http://127.0.0.1:5050/api/files/fresh-arraybuf.bin',
        destPath: bufDestPath,
        resume: true,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: new Headers({
            'Content-Length': String(payload.length),
            'X-Content-SHA256': expectedSha,
          }),
          body: null,
          async arrayBuffer() {
            return payload.buffer.slice(
              payload.byteOffset,
              payload.byteOffset + payload.byteLength,
            );
          },
        }),
      });
      assert.equal(bufRes.bytesWritten, payload.length);
      assert.deepEqual(fs.readFileSync(bufDestPath), payload);
      assert.equal(fs.existsSync(bufCheckpointPath), false);
      assert.equal(
        readPaths.filter((p) => p === path.resolve(bufDestPath)).length,
        0,
      );
    } finally {
      fs.createReadStream = origCreateReadStream;
    }
  });

  it('persists sidecar checkpoints across multi-part drops, resumes with 0 disk reads on destPath, and removes sidecar on completion and 416', async () => {
    const crypto = require('node:crypto');
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'cli-resume-checkpoint-'),
    );
    const payload = makeDeterministicPayload(192 * 1024 + 31, 0x22334455);
    const expectedSha = crypto
      .createHash('sha256')
      .update(payload)
      .digest('hex');
    const destPath = path.join(outDir, 'multipart.bin');
    const checkpointPath = getSha256CheckpointPath(destPath);

    const cut1 = 64 * 1024 + 13;
    const cut2 = 128 * 1024 + 27;

    // Attempt 1: 200 OK fails after cut1 bytes -> writes sidecar checkpoint
    let step1 = 0;
    const stream1 = new ReadableStream({
      async pull(controller) {
        if (step1 === 0) {
          step1 += 1;
          controller.enqueue(payload.subarray(0, cut1));
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
        controller.error(new Error('Drop 1'));
      },
    });
    await assert.rejects(
      () =>
        downloadUrlToFile({
          url: 'http://127.0.0.1:5050/api/files/multipart.bin',
          destPath,
          resume: true,
          maxRetries: 0,
          fetchImpl: async () =>
            new Response(stream1, {
              status: 200,
              headers: {
                'Content-Length': String(payload.length),
                'X-Content-SHA256': expectedSha,
              },
            }),
        }),
      /Drop 1/,
    );
    assert.equal(fs.readFileSync(destPath).length, cut1);
    const cp1 = JSON.parse(fs.readFileSync(checkpointPath, 'utf8'));
    assert.equal(cp1.version, 1);
    assert.equal(cp1.size, cut1);
    assert.equal(cp1.expectedSize, payload.length);
    assert.equal(cp1.serverSha256, expectedSha);
    assert.equal(cp1.state.totalBytes, cut1);

    // Spy on fs.createReadStream to prove 0 disk reads on destPath during 206 resumes
    const readPaths = [];
    const origCreateReadStream = fs.createReadStream;
    fs.createReadStream = function spyCreateReadStream(target, ...rest) {
      readPaths.push(path.resolve(String(target)));
      return origCreateReadStream.call(this, target, ...rest);
    };

    try {
      // Attempt 2: 206 resume from cut1 fails after cut2 bytes -> updates sidecar checkpoint with 0 disk reads
      let step2 = 0;
      const stream2 = new ReadableStream({
        async pull(controller) {
          if (step2 === 0) {
            step2 += 1;
            controller.enqueue(payload.subarray(cut1, cut2));
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
          controller.error(new Error('Drop 2'));
        },
      });
      await assert.rejects(
        () =>
          downloadUrlToFile({
            url: 'http://127.0.0.1:5050/api/files/multipart.bin',
            destPath,
            resume: true,
            maxRetries: 0,
            fetchImpl: async (_url, init) => {
              assert.equal(init.headers.Range, `bytes=${cut1}-`);
              return new Response(stream2, {
                status: 206,
                headers: {
                  'Content-Range': `bytes ${cut1}-${payload.length - 1}/${payload.length}`,
                  'Content-Length': String(payload.length - cut1),
                  'X-Content-SHA256': expectedSha,
                },
              });
            },
          }),
        /Drop 2/,
      );
      assert.equal(fs.readFileSync(destPath).length, cut2);
      const cp2 = JSON.parse(fs.readFileSync(checkpointPath, 'utf8'));
      assert.equal(cp2.size, cut2);
      assert.equal(cp2.state.totalBytes, cut2);
      assert.equal(
        readPaths.filter((p) => p === path.resolve(destPath)).length,
        0,
      );

      // Attempt 3: 206 resume from cut2 completes with 0 disk reads and removes sidecar
      const finalRes = await downloadUrlToFile({
        url: 'http://127.0.0.1:5050/api/files/multipart.bin',
        destPath,
        resume: true,
        fetchImpl: async (_url, init) => {
          assert.equal(init.headers.Range, `bytes=${cut2}-`);
          return new Response(payload.subarray(cut2), {
            status: 206,
            headers: {
              'Content-Range': `bytes ${cut2}-${payload.length - 1}/${payload.length}`,
              'Content-Length': String(payload.length - cut2),
              'X-Content-SHA256': expectedSha,
            },
          });
        },
      });
      assert.equal(finalRes.resumed, true);
      assert.equal(finalRes.bytesWritten, payload.length);
      assert.deepEqual(fs.readFileSync(destPath), payload);
      assert.equal(fs.existsSync(checkpointPath), false);
      assert.equal(
        readPaths.filter((p) => p === path.resolve(destPath)).length,
        0,
      );
    } finally {
      fs.createReadStream = origCreateReadStream;
    }
  });

  it('finalizes 416 Range Not Satisfiable from a matching sidecar checkpoint with 0 disk reads', async () => {
    const crypto = require('node:crypto');
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'cli-resume-416-cp-'),
    );
    const payload = makeDeterministicPayload(64 * 1024 + 29, 0x33445566);
    const expectedSha = crypto
      .createHash('sha256')
      .update(payload)
      .digest('hex');
    const destPath = path.join(outDir, 'complete416.bin');
    const checkpointPath = getSha256CheckpointPath(destPath);

    fs.writeFileSync(destPath, payload);
    const st = fs.statSync(destPath);
    const fullHasher = new SerializableSha256().update(payload);
    fs.writeFileSync(
      checkpointPath,
      JSON.stringify({
        version: 1,
        size: st.size,
        mtimeMs: st.mtimeMs,
        expectedSize: payload.length,
        serverSha256: expectedSha,
        state: fullHasher.exportState(),
      }),
    );

    const readPaths = [];
    const origCreateReadStream = fs.createReadStream;
    fs.createReadStream = function spyCreateReadStream(target, ...rest) {
      readPaths.push(path.resolve(String(target)));
      return origCreateReadStream.call(this, target, ...rest);
    };

    try {
      const done416 = await downloadUrlToFile({
        url: 'http://127.0.0.1:5050/api/files/complete416.bin',
        destPath,
        resume: true,
        fetchImpl: async () =>
          new Response(null, {
            status: 416,
            headers: {
              'Content-Range': `bytes */${payload.length}`,
              'X-Content-SHA256': expectedSha,
            },
          }),
      });
      assert.equal(done416.alreadyComplete, true);
      assert.equal(fs.existsSync(checkpointPath), false);
      assert.equal(
        readPaths.filter((p) => p === path.resolve(destPath)).length,
        0,
      );
    } finally {
      fs.createReadStream = origCreateReadStream;
    }
  });

  it('falls back to prefix hashing on modified destPath or corrupted sidecar, catches ECHECKSUM, and cleans up stale sidecars', async () => {
    const crypto = require('node:crypto');
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'cli-resume-fallback-'),
    );
    const payload = makeDeterministicPayload(16 * 1024 + 11, 0x44556677);
    const expectedSha = crypto
      .createHash('sha256')
      .update(payload)
      .digest('hex');
    const cut = 4096 + 5;

    // 1. Corrupted sidecar JSON falls back to prefix hashing and catches modified bytes with ECHECKSUM
    const corruptedPath = path.join(outDir, 'corrupted-cp.bin');
    const corruptedCpPath = getSha256CheckpointPath(corruptedPath);
    const badPrefix = Buffer.from(payload.subarray(0, cut));
    badPrefix[0] ^= 0xff;
    fs.writeFileSync(corruptedPath, badPrefix);
    fs.writeFileSync(corruptedCpPath, '{not valid json');

    await assert.rejects(
      () =>
        downloadUrlToFile({
          url: 'http://127.0.0.1:5050/api/files/corrupted-cp.bin',
          destPath: corruptedPath,
          resume: true,
          fetchImpl: async () =>
            new Response(payload.subarray(cut), {
              status: 206,
              headers: {
                'Content-Range': `bytes ${cut}-${payload.length - 1}/${payload.length}`,
                'X-Content-SHA256': expectedSha,
              },
            }),
        }),
      (err) => err && err.code === 'ECHECKSUM',
    );
    assert.equal(fs.existsSync(corruptedPath), false);
    assert.equal(fs.existsSync(corruptedCpPath), false);

    // 2. Modified destPath (different mtime + tampered bytes) invalidates sidecar, falls back to prefix hash, and rejects with ECHECKSUM
    const tamperedPath = path.join(outDir, 'tampered.bin');
    const tamperedCpPath = getSha256CheckpointPath(tamperedPath);
    const tamperedFd = fs.openSync(tamperedPath, 'w+');
    try {
      const initialPrefix = payload.subarray(0, cut);
      fs.writeSync(tamperedFd, initialPrefix, 0, initialPrefix.length, 0);
      const origStat = fs.fstatSync(tamperedFd);
      const goodPrefixState = new SerializableSha256()
        .update(initialPrefix)
        .exportState();
      fs.writeFileSync(
        tamperedCpPath,
        JSON.stringify({
          version: 1,
          size: origStat.size,
          mtimeMs: origStat.mtimeMs,
          expectedSize: payload.length,
          serverSha256: expectedSha,
          state: goodPrefixState,
        }),
      );
      // Tamper with file content and advance mtime so checkpoint mtime no longer matches
      const tamperedBytes = Buffer.from(initialPrefix);
      tamperedBytes[10] ^= 0xff;
      fs.writeSync(tamperedFd, tamperedBytes, 0, tamperedBytes.length, 0);
      const newTime = new Date(origStat.mtimeMs + 5000);
      fs.futimesSync(tamperedFd, newTime, newTime);
    } finally {
      fs.closeSync(tamperedFd);
    }

    await assert.rejects(
      () =>
        downloadUrlToFile({
          url: 'http://127.0.0.1:5050/api/files/tampered.bin',
          destPath: tamperedPath,
          resume: true,
          fetchImpl: async () =>
            new Response(payload.subarray(cut), {
              status: 206,
              headers: {
                'Content-Range': `bytes ${cut}-${payload.length - 1}/${payload.length}`,
                'X-Content-SHA256': expectedSha,
              },
            }),
        }),
      (err) => err && err.code === 'ECHECKSUM',
    );
    assert.equal(fs.existsSync(tamperedPath), false);
    assert.equal(fs.existsSync(tamperedCpPath), false);

    // 3. HTTP 200 restart from byte 0 (with --overwrite) removes any stale sidecar checkpoint file
    const restartPath = path.join(outDir, 'restart-cp.bin');
    const restartCpPath = getSha256CheckpointPath(restartPath);
    fs.writeFileSync(restartPath, Buffer.from('OLD_DATA'));
    fs.writeFileSync(
      restartCpPath,
      JSON.stringify({ version: 1, stale: true }),
    );
    const restarted = await downloadUrlToFile({
      url: 'http://127.0.0.1:5050/api/files/restart-cp.bin',
      destPath: restartPath,
      resume: true,
      overwrite: true,
      fetchImpl: async () =>
        new Response(payload, {
          status: 200,
          headers: {
            'Content-Length': String(payload.length),
            'X-Content-SHA256': expectedSha,
          },
        }),
    });
    assert.equal(restarted.bytesWritten, payload.length);
    assert.deepEqual(fs.readFileSync(restartPath), payload);
    assert.equal(fs.existsSync(restartCpPath), false);
  });

  it('never requests GET /api/files for explicit files, nested paths, --zip targets, or top-level folders', async () => {
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'no-upfront-listing-'),
    );
    const folderZip = buildSyntheticZip([
      {
        name: 'bundle/inside.txt',
        data: 'bundle-content',
        method: 0,
        dataDescriptor: true,
      },
    ]);

    const requestedUrls = [];
    const mockFetch = async (url) => {
      requestedUrls.push(url);
      if (url.endsWith('/api/files')) {
        throw new Error(`Unexpected upfront vault listing request: ${url}`);
      }
      if (url.endsWith('/api/files/single.txt')) {
        return createFakeResponse(200, 'single-body', {
          'content-type': 'text/plain',
        });
      }
      if (url.endsWith('/api/files/nested/target.txt')) {
        return createFakeResponse(200, 'nested-body', {
          'content-type': 'text/plain',
        });
      }
      if (url.endsWith('/api/files/bundle')) {
        return createFakeResponse(
          400,
          { error: 'Not a file' },
          { 'content-type': 'application/json' },
        );
      }
      if (url.endsWith('/api/download-folder/bundle')) {
        return createFakeResponse(200, folderZip, {
          'content-type': 'application/zip',
        });
      }
      if (url.endsWith('/api/download-folder/bundle?compress=0')) {
        return createFakeResponse(200, folderZip, {
          'content-type': 'application/zip',
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    // 1. Single top-level file to disk -> 1 request, no /api/files
    requestedUrls.length = 0;
    const singleRes = await downloadTargets({
      baseUrl: 'http://127.0.0.1:5050',
      targets: ['single.txt'],
      outDir,
      fetchImpl: mockFetch,
    });
    assert.equal(singleRes.totalBytes, 11);
    assert.deepEqual(requestedUrls, [
      'http://127.0.0.1:5050/api/files/single.txt',
    ]);
    assert.equal(
      fs.readFileSync(path.join(outDir, 'single.txt'), 'utf8'),
      'single-body',
    );

    // 2. Nested file to disk -> 1 request, no /api/files
    requestedUrls.length = 0;
    const nestedRes = await downloadTargets({
      baseUrl: 'http://127.0.0.1:5050',
      targets: ['nested/target.txt'],
      outDir,
      fetchImpl: mockFetch,
    });
    assert.equal(nestedRes.totalBytes, 11);
    assert.deepEqual(requestedUrls, [
      'http://127.0.0.1:5050/api/files/nested/target.txt',
    ]);
    assert.equal(
      fs.readFileSync(path.join(outDir, 'nested', 'target.txt'), 'utf8'),
      'nested-body',
    );

    // 3. Explicit --zip folder to disk -> 1 request, no /api/files
    requestedUrls.length = 0;
    const zipDiskRes = await downloadTargets({
      baseUrl: 'http://127.0.0.1:5050',
      targets: ['bundle'],
      zip: true,
      outDir,
      fetchImpl: mockFetch,
    });
    assert.equal(zipDiskRes.totalBytes, folderZip.length);
    assert.deepEqual(requestedUrls, [
      'http://127.0.0.1:5050/api/download-folder/bundle',
    ]);
    assert.deepEqual(
      fs.readFileSync(path.join(outDir, 'bundle.zip')),
      folderZip,
    );

    // 4. Explicit --zip folder to stdout -> 1 request, no /api/files
    requestedUrls.length = 0;
    const zipStdout = createCaptureStream();
    const zipStdoutRes = await downloadTargets({
      baseUrl: 'http://127.0.0.1:5050',
      targets: ['bundle'],
      zip: true,
      toStdout: true,
      stdout: zipStdout,
      fetchImpl: mockFetch,
    });
    assert.equal(zipStdoutRes.totalBytes, folderZip.length);
    assert.deepEqual(requestedUrls, [
      'http://127.0.0.1:5050/api/download-folder/bundle',
    ]);
    assert.deepEqual(zipStdout.getBuffer(), folderZip);

    // 5. Top-level folder to disk -> 400 fallback to downloadTargetFolder, no /api/files
    requestedUrls.length = 0;
    const folderOutDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'no-upfront-folder-'),
    );
    const folderRes = await downloadTargets({
      baseUrl: 'http://127.0.0.1:5050',
      targets: ['bundle'],
      outDir: folderOutDir,
      fetchImpl: mockFetch,
    });
    assert.equal(folderRes.files.length, 1);
    assert.deepEqual(requestedUrls, [
      'http://127.0.0.1:5050/api/files/bundle',
      'http://127.0.0.1:5050/api/download-folder/bundle?compress=0',
    ]);
    assert.equal(
      fs.readFileSync(path.join(folderOutDir, 'bundle', 'inside.txt'), 'utf8'),
      'bundle-content',
    );

    // 6. Top-level folder to stdout without --zip -> 400 throws clear error, no /api/files
    requestedUrls.length = 0;
    const dirStdout = createCaptureStream();
    await assert.rejects(
      () =>
        downloadTargets({
          baseUrl: 'http://127.0.0.1:5050',
          targets: ['bundle'],
          toStdout: true,
          stdout: dirStdout,
          fetchImpl: mockFetch,
        }),
      /Cannot stream directory "bundle" to stdout without --zip\./,
    );
    assert.deepEqual(requestedUrls, ['http://127.0.0.1:5050/api/files/bundle']);
    assert.equal(dirStdout.getBuffer().length, 0);
  });
});

describe('Batch target metadata endpoint and metadata-bypass behavior', () => {
  it('completes single-file, nested-file, and --zip downloads in 1 HTTP request with 0 catalog/stat requests', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'single-bypass-'));

    // 1. Single top-level file
    const singleReqs = [];
    const singleRes = await downloadTargets({
      baseUrl: 'http://127.0.0.1:5050',
      targets: ['report.pdf'],
      outDir,
      fetchImpl: async (url, init = {}) => {
        singleReqs.push({ method: init.method || 'GET', url });
        if (url.endsWith('/api/files/report.pdf')) {
          return createFakeResponse(200, 'pdf-bytes', {
            'content-type': 'application/pdf',
            'content-length': '9',
          });
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    });
    assert.equal(singleReqs.length, 1);
    assert.equal(
      singleReqs[0].url,
      'http://127.0.0.1:5050/api/files/report.pdf',
    );
    assert.equal(singleRes.totalBytes, 9);

    // 2. Single nested file
    const nestedReqs = [];
    const nestedRes = await downloadTargets({
      baseUrl: 'http://127.0.0.1:5050',
      targets: ['docs/nested/spec.txt'],
      outDir,
      fetchImpl: async (url, init = {}) => {
        nestedReqs.push({ method: init.method || 'GET', url });
        if (url.endsWith('/api/files/docs/nested/spec.txt')) {
          return createFakeResponse(200, 'spec-body', {
            'content-type': 'text/plain',
            'content-length': '9',
          });
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    });
    assert.equal(nestedReqs.length, 1);
    assert.equal(
      nestedReqs[0].url,
      'http://127.0.0.1:5050/api/files/docs/nested/spec.txt',
    );
    assert.equal(nestedRes.totalBytes, 9);

    // 3. Single --zip target (1 request, no metadata probe)
    const zipReqs = [];
    const zipRes = await downloadTargets({
      baseUrl: 'http://127.0.0.1:5050',
      targets: ['bundle'],
      zip: true,
      outDir,
      fetchImpl: async (url, init = {}) => {
        zipReqs.push({ method: init.method || 'GET', url });
        if (url.endsWith('/api/download-folder/bundle')) {
          return createFakeResponse(200, 'PKzipdata', {
            'content-type': 'application/zip',
            'content-length': '9',
          });
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    });
    assert.equal(zipReqs.length, 1);
    assert.equal(
      zipReqs[0].url,
      'http://127.0.0.1:5050/api/download-folder/bundle',
    );
    assert.equal(zipRes.totalBytes, 9);

    // 4. Multi-target --zip also bypasses /api/files/stat
    const multiZipReqs = [];
    await downloadTargets({
      baseUrl: 'http://127.0.0.1:5050',
      targets: ['dirA', 'dirB'],
      zip: true,
      outDir,
      fetchImpl: async (url, init = {}) => {
        multiZipReqs.push({ method: init.method || 'GET', url });
        if (url.includes('/api/download-folder/')) {
          return createFakeResponse(200, 'PKzip', {
            'content-type': 'application/zip',
          });
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    });
    assert.equal(multiZipReqs.length, 2);
    assert.ok(
      multiZipReqs.every((r) => !r.url.includes('/api/files')),
      'Multi-target --zip must never query /api/files or /api/files/stat',
    );
  });

  it('uses 1 POST /api/files/stat for multi-target mixed files and folders, pre-seeds progress without double-counting, and avoids 400 probes', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'batch-stat-mix-'));
    const docsZip = buildSyntheticZip([
      { name: 'docs/a.txt', data: 'alpha', method: 0, dataDescriptor: true },
    ]);

    const requests = [];
    const addedTotals = [];
    const mockProgress = {
      start() {},
      update() {},
      addTotalBytes(delta) {
        addedTotals.push(delta);
      },
      addBytes() {},
      addPreexistingBytes() {},
      incrementFiles() {},
      finish() {},
    };

    const result = await downloadTargets({
      baseUrl: 'http://127.0.0.1:5050',
      targets: ['notes.txt', 'docs', 'assets/logo.txt'],
      outDir,
      progress: mockProgress,
      fetchImpl: async (url, init = {}) => {
        requests.push({ method: init.method || 'GET', url });
        if (url.endsWith('/api/files/stat') && init.method === 'POST') {
          const body = JSON.parse(init.body);
          assert.deepEqual(body.paths, [
            'notes.txt',
            'docs',
            'assets/logo.txt',
          ]);
          return createFakeResponse(
            200,
            {
              entries: [
                {
                  path: 'notes.txt',
                  exists: true,
                  isDirectory: false,
                  size: 10,
                },
                { path: 'docs', exists: true, isDirectory: true, size: 0 },
                {
                  path: 'assets/logo.txt',
                  exists: true,
                  isDirectory: false,
                  size: 4,
                },
              ],
            },
            { 'content-type': 'application/json' },
          );
        }
        if (url.endsWith('/api/files/notes.txt')) {
          return createFakeResponse(200, '0123456789', {
            'content-type': 'text/plain',
            'content-length': '10',
          });
        }
        if (url.endsWith('/api/files/assets/logo.txt')) {
          return createFakeResponse(200, 'LOGO', {
            'content-type': 'text/plain',
            'content-length': '4',
          });
        }
        if (url.endsWith('/api/download-folder/docs?compress=0')) {
          return createFakeResponse(200, docsZip, {
            'content-type': 'application/zip',
            'content-length': String(docsZip.length),
          });
        }
        throw new Error(`Unexpected request: ${init.method || 'GET'} ${url}`);
      },
    });

    assert.equal(result.files.length, 3);
    assert.equal(
      requests.filter((r) => r.url.endsWith('/api/files')).length,
      0,
      'Must never call GET /api/files',
    );
    assert.equal(
      requests.filter((r) => r.url.endsWith('/api/files/stat')).length,
      1,
      'Must issue exactly 1 POST /api/files/stat',
    );
    assert.equal(
      requests.filter((r) => r.url.endsWith('/api/files/docs')).length,
      0,
      'Must dispatch directory directly without 400 probe on /api/files/docs',
    );
    // Pre-seeded total bytes for known files is 10 + 4 = 14 (not double-counted by Content-Length)
    assert.equal(addedTotals[0], 14);
    assert.ok(
      !addedTotals.includes(10) && !addedTotals.includes(4),
      `Known file sizes must not be double-counted: ${JSON.stringify(addedTotals)}`,
    );
  });

  it('falls back to direct GET + HTTP 400 directory fallback when older server returns 404 or 405 on POST /api/files/stat', async () => {
    for (const unsupportedStatus of [404, 405]) {
      const outDir = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, `older-server-${unsupportedStatus}-`),
      );
      const docsZip = buildSyntheticZip([
        { name: 'docs/a.txt', data: 'alpha', method: 0, dataDescriptor: true },
      ]);
      const seen = [];

      const res = await downloadTargets({
        baseUrl: 'http://127.0.0.1:5050',
        targets: ['notes.txt', 'docs'],
        outDir,
        fetchImpl: async (url, init = {}) => {
          seen.push(`${init.method || 'GET'} ${url}`);
          if (url.endsWith('/api/files/stat') && init.method === 'POST') {
            return createFakeResponse(
              unsupportedStatus,
              { error: 'Not found' },
              { 'content-type': 'application/json' },
            );
          }
          if (url.endsWith('/api/files/notes.txt')) {
            return createFakeResponse(200, 'hello', {
              'content-type': 'text/plain',
              'content-length': '5',
            });
          }
          if (url.endsWith('/api/files/docs')) {
            return createFakeResponse(
              400,
              { error: 'Not a file' },
              { 'content-type': 'application/json' },
            );
          }
          if (url.endsWith('/api/download-folder/docs?compress=0')) {
            return createFakeResponse(200, docsZip, {
              'content-type': 'application/zip',
            });
          }
          throw new Error(`Unexpected request: ${init.method || 'GET'} ${url}`);
        },
      });

      assert.equal(res.files.length, 2);
      assert.equal(
        fs.readFileSync(path.join(outDir, 'notes.txt'), 'utf8'),
        'hello',
      );
      assert.equal(
        fs.readFileSync(path.join(outDir, 'docs', 'a.txt'), 'utf8'),
        'alpha',
      );
      assert.ok(
        seen.includes('GET http://127.0.0.1:5050/api/files/docs'),
        `Expected HTTP 400 fallback probe on status ${unsupportedStatus}`,
      );
    }
  });
});

describe('Progress pausing around interactive prompts and JSON-mode prompt suppression', () => {
  function createTtyCaptureStream(columns = 120) {
    const writes = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        writes.push(Buffer.from(chunk).toString('utf8'));
        callback();
      },
    });
    stream.isTTY = true;
    stream.columns = columns;
    stream.getWrites = () => writes;
    stream.getText = () => writes.join('');
    return stream;
  }

  function createFakeTtyStdin() {
    const stdin = new EventEmitter();
    stdin.isTTY = true;
    stdin.isRaw = false;
    stdin.setRawMode = (mode) => {
      stdin.isRaw = Boolean(mode);
    };
    stdin.resume = () => {};
    stdin.pause = () => {};
    return stdin;
  }

  it('pauses progress cleanly around share-link PIN prompt and host approval status', async () => {
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'prompt-share-clean-'),
    );
    const stderr = createTtyCaptureStream();
    const stdin = createFakeTtyStdin();
    const progress = createProgressReporter({
      stderr,
      enabled: true,
      throttleMs: 0,
    });

    // Respond with PIN once prompt is written to stderr
    const origWrite = stderr._write.bind(stderr);
    let pinSent = false;
    stderr._write = (chunk, encoding, callback) => {
      origWrite(chunk, encoding, callback);
      if (
        !pinSent &&
        Buffer.from(chunk).toString('utf8').includes('Enter share link PIN: ')
      ) {
        pinSent = true;
        setImmediate(() => stdin.emit('data', '4321\r'));
      }
    };

    let pollCount = 0;
    const res = await downloadTargets({
      baseUrl: 'http://127.0.0.1:5050',
      targets: ['http://127.0.0.1:5050/s/tok_pin_approval'],
      outDir,
      stdin,
      stderr,
      progress,
      approvalPollIntervalMs: 10,
      fetchImpl: async (url, init = {}) => {
        if (url.endsWith('/api/share/tok_pin_approval/meta')) {
          return createFakeResponse(
            200,
            {
              name: 'secret.txt',
              requirePin: true,
              verified: false,
              autoAccept: false,
              isDirectory: false,
              isBundle: false,
            },
            { 'content-type': 'application/json' },
          );
        }
        if (
          url.endsWith('/api/share/tok_pin_approval/verify') &&
          init.method === 'POST'
        ) {
          const body = JSON.parse(init.body);
          assert.equal(body.pin, '4321');
          return createFakeResponse(
            200,
            { verified: true, accessToken: 'acc_123' },
            { 'content-type': 'application/json' },
          );
        }
        if (
          url.endsWith('/api/share/tok_pin_approval/request-access') &&
          init.method === 'POST'
        ) {
          return createFakeResponse(
            200,
            { status: 'pending', requestId: 'req_1' },
            { 'content-type': 'application/json' },
          );
        }
        if (url.endsWith('/api/share/tok_pin_approval/request-status/req_1')) {
          pollCount += 1;
          if (pollCount === 1) {
            return createFakeResponse(
              200,
              { status: 'pending' },
              { 'content-type': 'application/json' },
            );
          }
          return createFakeResponse(
            200,
            { status: 'approved', approvalToken: 'appr_456' },
            { 'content-type': 'application/json' },
          );
        }
        if (url.endsWith('/api/share/tok_pin_approval/download')) {
          return createFakeResponse(200, 'approved payload', {
            'content-type': 'text/plain',
            'content-length': '16',
          });
        }
        throw new Error(`Unexpected request: ${init.method || 'GET'} ${url}`);
      },
    });

    assert.equal(res.files.length, 1);
    assert.equal(
      fs.readFileSync(path.join(outDir, 'secret.txt'), 'utf8'),
      'approved payload',
    );

    const writes = stderr.getWrites();
    const pinIdx = writes.findIndex((w) =>
      w.includes('Enter share link PIN: '),
    );
    const approvalIdx = writes.findIndex((w) =>
      w.includes('Waiting for host approval...\n'),
    );
    assert.ok(
      pinIdx > 0,
      `Expected PIN prompt in stderr: ${JSON.stringify(writes)}`,
    );
    assert.ok(
      approvalIdx > pinIdx,
      `Expected approval line after PIN prompt: ${JSON.stringify(writes)}`,
    );
    // Progress line must be cleared right before the PIN prompt
    assert.equal(writes[pinIdx - 1], '\r\x1b[K');
    // No progress bar writes between PIN prompt and approval status line
    const between = writes.slice(pinIdx, approvalIdx + 1);
    assert.ok(
      between.every((w) => !w.includes('Downloading')),
      `Progress must stay paused between PIN and approval prompts: ${JSON.stringify(between)}`,
    );
  });

  it('pauses progress during concurrent .abenc passphrase entry without flicker for flag passphrases and resumes on Ctrl+C', async () => {
    const { encryptBufferAesGcm } = require('../lib/e2ee');
    const passphrase = 'correct-horse-battery';
    const { bytes: encryptedBuf } = await encryptBufferAesGcm(
      Buffer.from('decrypted secret content'),
      passphrase,
      { name: 'secret.txt' },
    );

    // 1. Concurrent download: encrypted file prompts while sibling file streams bytes
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'prompt-concurrent-enc-'),
    );
    const stderr = createTtyCaptureStream();
    const stdin = createFakeTtyStdin();
    const progress = createProgressReporter({
      stderr,
      enabled: true,
      throttleMs: 0,
    });

    let promptSeen = false;
    let releaseSiblingChunk;
    const siblingChunkGate = new Promise((resolve) => {
      releaseSiblingChunk = resolve;
    });
    let siblingChunkSent;
    const siblingChunkSentPromise = new Promise((resolve) => {
      siblingChunkSent = resolve;
    });

    const origWrite = stderr._write.bind(stderr);
    stderr._write = (chunk, encoding, callback) => {
      origWrite(chunk, encoding, callback);
      if (
        !promptSeen &&
        Buffer.from(chunk)
          .toString('utf8')
          .includes('Enter decryption passphrase: ')
      ) {
        promptSeen = true;
        // Let sibling stream emit bytes while prompt is open, then enter passphrase
        releaseSiblingChunk();
        siblingChunkSentPromise.then(() => {
          setImmediate(() => stdin.emit('data', `${passphrase}\r`));
        });
      }
    };

    const res = await downloadTargets({
      baseUrl: 'http://127.0.0.1:5050',
      targets: ['secret.txt.abenc', 'sibling.bin'],
      outDir,
      concurrency: 2,
      stdin,
      stderr,
      progress,
      fetchImpl: async (url, init = {}) => {
        if (url.endsWith('/api/files/stat') && init.method === 'POST') {
          return createFakeResponse(
            200,
            {
              items: [
                {
                  path: 'secret.txt.abenc',
                  exists: true,
                  isDirectory: false,
                  size: encryptedBuf.length,
                },
                {
                  path: 'sibling.bin',
                  exists: true,
                  isDirectory: false,
                  size: 16,
                },
              ],
            },
            { 'content-type': 'application/json' },
          );
        }
        if (url.endsWith('/api/files/secret.txt.abenc')) {
          return createFakeResponse(200, encryptedBuf, {
            'content-type': 'application/octet-stream',
            'content-length': String(encryptedBuf.length),
          });
        }
        if (url.endsWith('/api/files/sibling.bin')) {
          return {
            ok: true,
            status: 200,
            headers: {
              get(name) {
                const k = String(name).toLowerCase();
                if (k === 'content-type') return 'application/octet-stream';
                if (k === 'content-length') return '16';
                return null;
              },
            },
            body: {
              async *[Symbol.asyncIterator]() {
                yield Buffer.from('12345678');
                await siblingChunkGate;
                yield Buffer.from('abcdefgh');
                siblingChunkSent();
              },
            },
          };
        }
        throw new Error(`Unexpected request: ${init.method || 'GET'} ${url}`);
      },
    });

    assert.equal(res.files.length, 2);
    assert.equal(
      fs.readFileSync(path.join(outDir, 'secret.txt'), 'utf8'),
      'decrypted secret content',
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, 'sibling.bin'), 'utf8'),
      '12345678abcdefgh',
    );

    const writes = stderr.getWrites();
    const promptIdx = writes.findIndex((w) =>
      w.includes('Enter decryption passphrase: '),
    );
    assert.ok(
      promptIdx > 0,
      `Expected passphrase prompt: ${JSON.stringify(writes)}`,
    );
    assert.equal(writes[promptIdx - 1], '\r\x1b[K');
    // Immediately following the prompt must be the newline from promptHiddenInput - no progress writes in between
    assert.equal(
      writes[promptIdx + 1],
      '\n',
      `Sibling transfer must not overwrite passphrase prompt: ${JSON.stringify(writes.slice(promptIdx, promptIdx + 4))}`,
    );

    // 2. Non-interactive flag passphrase does NOT pause/flicker progress
    const outDirFlag = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'prompt-flag-no-flicker-'),
    );
    let pauseCalls = 0;
    const baseProgress = createProgressReporter({
      stderr: createTtyCaptureStream(),
      enabled: true,
      throttleMs: 0,
    });
    const trackedProgress = {
      ...baseProgress,
      pause() {
        pauseCalls += 1;
        baseProgress.pause();
      },
    };

    await downloadTargets({
      baseUrl: 'http://127.0.0.1:5050',
      targets: ['secret.txt.abenc'],
      outDir: outDirFlag,
      passphrase,
      progress: trackedProgress,
      fetchImpl: async (url) => {
        if (url.endsWith('/api/files/secret.txt.abenc')) {
          return createFakeResponse(200, encryptedBuf, {
            'content-type': 'application/octet-stream',
            'content-length': String(encryptedBuf.length),
          });
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    });
    assert.equal(
      pauseCalls,
      0,
      'Providing --passphrase must not pause/flicker progress',
    );

    // 3. Ctrl+C during passphrase prompt still runs resume() in finally
    const outDirCancel = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'prompt-cancel-resume-'),
    );
    const cancelStderr = createTtyCaptureStream();
    const cancelStdin = createFakeTtyStdin();
    let cancelPauseCount = 0;
    let cancelResumeCount = 0;
    const cancelBase = createProgressReporter({
      stderr: cancelStderr,
      enabled: true,
      throttleMs: 0,
    });
    const cancelProgress = {
      ...cancelBase,
      pause() {
        cancelPauseCount += 1;
        cancelBase.pause();
      },
      resume() {
        cancelResumeCount += 1;
        cancelBase.resume();
      },
    };

    const origCancelWrite = cancelStderr._write.bind(cancelStderr);
    let ctrlCSent = false;
    cancelStderr._write = (chunk, encoding, callback) => {
      origCancelWrite(chunk, encoding, callback);
      if (
        !ctrlCSent &&
        Buffer.from(chunk)
          .toString('utf8')
          .includes('Enter decryption passphrase: ')
      ) {
        ctrlCSent = true;
        setImmediate(() => cancelStdin.emit('data', '\u0003'));
      }
    };

    await assert.rejects(
      () =>
        downloadTargets({
          baseUrl: 'http://127.0.0.1:5050',
          targets: ['secret.txt.abenc'],
          outDir: outDirCancel,
          stdin: cancelStdin,
          stderr: cancelStderr,
          progress: cancelProgress,
          fetchImpl: async (url) => {
            if (url.endsWith('/api/files/secret.txt.abenc')) {
              return createFakeResponse(200, encryptedBuf, {
                'content-type': 'application/octet-stream',
                'content-length': String(encryptedBuf.length),
              });
            }
            throw new Error(`Unexpected request: ${url}`);
          },
        }),
      /Input cancelled/i,
    );
    assert.equal(cancelPauseCount, 1);
    assert.equal(cancelResumeCount, 1);
  });

  it('fails fast without blocking on TTY prompts in --json mode for share-link PIN, .abenc decrypt, and send --encrypt', async () => {
    const { encryptBufferAesGcm } = require('../lib/e2ee');
    const { bytes: encryptedBuf } = await encryptBufferAesGcm(
      Buffer.from('json-mode-secret'),
      'secret-pass',
      { name: 'doc.txt' },
    );

    // 1. Share-link PIN in --json mode fails fast even when stdin.isTTY === true
    const pinOutDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'json-pin-'));
    const pinStdin = createFakeTtyStdin();
    const pinStderr = createTtyCaptureStream();
    await assert.rejects(
      () =>
        downloadTargets({
          baseUrl: 'http://127.0.0.1:5050',
          targets: ['http://127.0.0.1:5050/s/tok_json_pin'],
          outDir: pinOutDir,
          stdin: pinStdin,
          stderr: pinStderr,
          json: true,
          fetchImpl: async (url) => {
            if (url.endsWith('/api/share/tok_json_pin/meta')) {
              return createFakeResponse(
                200,
                {
                  name: 'locked.txt',
                  requirePin: true,
                  verified: false,
                  autoAccept: true,
                },
                { 'content-type': 'application/json' },
              );
            }
            throw new Error(`Unexpected request: ${url}`);
          },
        }),
      /This share link requires a PIN/i,
    );
    assert.equal(pinStderr.getText(), '');

    // 2. .abenc decryption in --json mode fails fast even when stdin.isTTY === true
    const encOutDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'json-enc-'));
    const encStdin = createFakeTtyStdin();
    const encStderr = createTtyCaptureStream();
    await assert.rejects(
      () =>
        downloadTargets({
          baseUrl: 'http://127.0.0.1:5050',
          targets: ['doc.txt.abenc'],
          outDir: encOutDir,
          stdin: encStdin,
          stderr: encStderr,
          json: true,
          fetchImpl: async (url) => {
            if (url.endsWith('/api/files/doc.txt.abenc')) {
              return createFakeResponse(200, encryptedBuf, {
                'content-type': 'application/octet-stream',
                'content-length': String(encryptedBuf.length),
              });
            }
            throw new Error(`Unexpected request: ${url}`);
          },
        }),
      /Passphrase required to decrypt \.abenc file in non-interactive mode/i,
    );
    assert.equal(encStderr.getText(), '');

    // 3. send --encrypt --json fails fast even when stdin.isTTY === true
    const sendFile = path.join(TEST_ROOT_DIR, 'plain-send-json.txt');
    fs.writeFileSync(sendFile, 'hello json encrypt');
    const sendStdin = createFakeTtyStdin();
    const sendStdout = createCaptureStream();
    const sendStderr = createTtyCaptureStream();
    const exitCode = await runCli(['send', '--encrypt', '--json', sendFile], {
      stdin: sendStdin,
      stdout: sendStdout,
      stderr: sendStderr,
      env: {},
    });
    assert.equal(exitCode, 1);
    assert.equal(sendStdout.getText(), '');
    assert.match(
      sendStderr.getText(),
      /Passphrase required to encrypt with --encrypt in non-interactive mode/i,
    );
    assert.equal(
      sendStderr.getText().includes('Enter encryption passphrase:'),
      false,
    );
  });
});

describe('Automatic retry logic in downloadUrlToFile and watch pulls', () => {
  it('retries transient socket resets, HTTP 503, and HTTP 429 (with Retry-After) and completes cleanly', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'dl-retry-http-'));
    const destPath = path.join(outDir, 'recovered.bin');
    const payload = Buffer.from('recovered-after-transient-errors');

    let attempts = 0;
    const attemptTimes = [];
    const res = await downloadUrlToFile({
      url: 'http://127.0.0.1:5050/api/files/recovered.bin',
      destPath,
      maxRetries: 3,
      retryBaseMs: 10,
      retryMaxMs: 60,
      fetchImpl: async () => {
        attempts += 1;
        attemptTimes.push(Date.now());
        if (attempts === 1) {
          throw Object.assign(new TypeError('fetch failed: ECONNRESET'), {
            code: 'ECONNRESET',
          });
        }
        if (attempts === 2) {
          return new Response(
            JSON.stringify({ error: 'Service Unavailable' }),
            {
              status: 503,
              headers: { 'content-type': 'application/json' },
            },
          );
        }
        if (attempts === 3) {
          return new Response(JSON.stringify({ error: 'Too Many Requests' }), {
            status: 429,
            headers: {
              'content-type': 'application/json',
              'retry-after': '0.03',
            },
          });
        }
        return new Response(payload, {
          status: 200,
          headers: { 'content-length': String(payload.length) },
        });
      },
    });

    assert.equal(attempts, 4);
    assert.ok(
      attemptTimes[3] - attemptTimes[2] >= 25,
      `Expected Retry-After delay >= 25ms, got ${attemptTimes[3] - attemptTimes[2]}ms`,
    );
    assert.equal(res.bytesWritten, payload.length);
    assert.deepEqual(fs.readFileSync(destPath), payload);
  });

  it('resumes from the last written byte on mid-stream disconnect with resume: true and does not double-count progress', async () => {
    const crypto = require('node:crypto');
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'dl-retry-resume-'));
    const destPath = path.join(outDir, 'resumed-retry.bin');
    const payload = Buffer.alloc(64 * 1024);
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] = (i * 31) & 0xff;
    }
    const expectedSha = crypto
      .createHash('sha256')
      .update(payload)
      .digest('hex');
    const resumeToken = 'tok_retry_resume_1234567890';

    // Pre-populate 16 KiB on disk to verify addPreexistingBytes is counted once
    const initialCut = 16 * 1024;
    const midCut = 40 * 1024;
    fs.writeFileSync(destPath, payload.subarray(0, initialCut));

    const seenRanges = [];
    const seenTokens = [];
    let totalBytesAddedCalls = 0;
    let totalBytesAddedSum = 0;
    let preexistingBytesCalls = 0;
    let preexistingBytesSum = 0;
    let streamedBytesSum = 0;
    let incrementedFiles = 0;
    const progress = {
      addTotalBytes(n) {
        totalBytesAddedCalls += 1;
        totalBytesAddedSum += n;
      },
      addPreexistingBytes(n) {
        preexistingBytesCalls += 1;
        preexistingBytesSum += n;
      },
      addBytes(n) {
        streamedBytesSum += n;
      },
      incrementFiles() {
        incrementedFiles += 1;
      },
    };

    let attempt = 0;
    const res = await downloadUrlToFile({
      url: 'http://127.0.0.1:5050/api/files/resumed-retry.bin',
      destPath,
      resume: true,
      addTotalFromHeader: true,
      progress,
      label: 'resumed-retry.bin',
      maxRetries: 3,
      retryBaseMs: 5,
      retryMaxMs: 25,
      fetchImpl: async (_url, init) => {
        attempt += 1;
        seenRanges.push(init.headers.Range);
        seenTokens.push(init.headers['X-AirBridge-Resume-Token'] || null);

        if (attempt === 1) {
          // Transient 503 before any bytes are written
          return new Response(JSON.stringify({ error: 'Busy' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (attempt === 2) {
          // Writes bytes [16 KiB .. 40 KiB) and then drops mid-stream
          let sent = false;
          const partialStream = new ReadableStream({
            async pull(controller) {
              if (!sent) {
                sent = true;
                controller.enqueue(payload.subarray(initialCut, midCut));
                return;
              }
              await new Promise((resolve) => setTimeout(resolve, 15));
              controller.error(new Error('Simulated mid-stream reset'));
            },
          });
          return new Response(partialStream, {
            status: 206,
            headers: {
              'Content-Range': `bytes ${initialCut}-${payload.length - 1}/${payload.length}`,
              'Content-Length': String(payload.length - initialCut),
              'X-Content-SHA256': expectedSha,
              'X-AirBridge-Resume-Token': resumeToken,
            },
          });
        }
        // Attempt 3: resumes from midCut (40 KiB) with persisted sidecar token
        return new Response(payload.subarray(midCut), {
          status: 206,
          headers: {
            'Content-Range': `bytes ${midCut}-${payload.length - 1}/${payload.length}`,
            'Content-Length': String(payload.length - midCut),
            'X-Content-SHA256': expectedSha,
            'X-AirBridge-Resume-Token': resumeToken,
          },
        });
      },
    });

    assert.equal(attempt, 3);
    assert.deepEqual(seenRanges, [
      `bytes=${initialCut}-`,
      `bytes=${initialCut}-`,
      `bytes=${midCut}-`,
    ]);
    assert.deepEqual(seenTokens, [null, null, resumeToken]);
    assert.equal(res.resumed, true);
    assert.equal(res.bytesWritten, payload.length);
    assert.deepEqual(fs.readFileSync(destPath), payload);
    assert.equal(fs.existsSync(getResumeSidecarPath(destPath)), false);
    assert.equal(fs.existsSync(getSha256CheckpointPath(destPath)), false);

    // Progress must never double-count across retries
    assert.equal(totalBytesAddedCalls, 1);
    assert.equal(totalBytesAddedSum, payload.length);
    assert.equal(preexistingBytesCalls, 1);
    assert.equal(preexistingBytesSum, initialCut);
    assert.equal(streamedBytesSum, payload.length - initialCut);
    assert.equal(incrementedFiles, 1);
  });

  it('cleans up partial file and deduplicates progress on mid-stream retry when resume is false', async () => {
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'dl-retry-no-resume-'),
    );
    const destPath = path.join(outDir, 'full.bin');
    const payload = Buffer.from('0123456789abcdef0123456789abcdef');

    let totalAdded = 0;
    let totalCalls = 0;
    let reportedBytes = 0;
    const progress = {
      addTotalBytes(n) {
        totalCalls += 1;
        totalAdded += n;
      },
      addBytes(n) {
        reportedBytes += n;
      },
      incrementFiles() {},
    };

    let attempt = 0;
    const res = await downloadUrlToFile({
      url: 'http://127.0.0.1:5050/api/files/full.bin',
      destPath,
      resume: false,
      addTotalFromHeader: true,
      progress,
      maxRetries: 2,
      retryBaseMs: 5,
      retryMaxMs: 20,
      fetchImpl: async () => {
        attempt += 1;
        if (attempt === 1) {
          let sent = false;
          const brokenStream = new ReadableStream({
            async pull(controller) {
              if (!sent) {
                sent = true;
                controller.enqueue(payload.subarray(0, 12));
                return;
              }
              await new Promise((resolve) => setTimeout(resolve, 15));
              controller.error(new Error('socket reset'));
            },
          });
          return new Response(brokenStream, {
            status: 200,
            headers: { 'content-length': String(payload.length) },
          });
        }
        assert.equal(
          fs.existsSync(destPath),
          false,
          'partial file must be removed before non-resume retry',
        );
        return new Response(payload, {
          status: 200,
          headers: { 'content-length': String(payload.length) },
        });
      },
    });

    assert.equal(attempt, 2);
    assert.equal(res.bytesWritten, payload.length);
    assert.deepEqual(fs.readFileSync(destPath), payload);
    assert.equal(totalCalls, 1);
    assert.equal(totalAdded, payload.length);
    assert.equal(reportedBytes, payload.length);
  });

  it('fails immediately without retrying on 4xx, HTTP 416 range mismatch, ECHECKSUM, and AbortSignal', async () => {
    const crypto = require('node:crypto');
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'dl-retry-nonretryable-'),
    );

    // 1. HTTP 404
    let calls404 = 0;
    await assert.rejects(
      () =>
        downloadUrlToFile({
          url: 'http://127.0.0.1:5050/api/files/missing.bin',
          destPath: path.join(outDir, 'missing.bin'),
          maxRetries: 3,
          retryBaseMs: 5,
          fetchImpl: async () => {
            calls404 += 1;
            return new Response(JSON.stringify({ error: 'Not Found' }), {
              status: 404,
              headers: { 'content-type': 'application/json' },
            });
          },
        }),
      (err) => err && err.statusCode === 404,
    );
    assert.equal(calls404, 1);

    // 2. HTTP 416 range mismatch
    const mismatch416Path = path.join(outDir, 'mismatch416.bin');
    fs.writeFileSync(mismatch416Path, '1234567890');
    let calls416 = 0;
    await assert.rejects(
      () =>
        downloadUrlToFile({
          url: 'http://127.0.0.1:5050/api/files/mismatch416.bin',
          destPath: mismatch416Path,
          resume: true,
          maxRetries: 3,
          retryBaseMs: 5,
          fetchImpl: async () => {
            calls416 += 1;
            return new Response(null, {
              status: 416,
              headers: { 'Content-Range': 'bytes */5' },
            });
          },
        }),
      (err) => err && err.statusCode === 416,
    );
    assert.equal(calls416, 1);

    // 3. ECHECKSUM
    const badShaPath = path.join(outDir, 'badsha.bin');
    const body = Buffer.from('actual-bytes');
    const wrongSha = crypto
      .createHash('sha256')
      .update('different-bytes')
      .digest('hex');
    let callsSha = 0;
    await assert.rejects(
      () =>
        downloadUrlToFile({
          url: 'http://127.0.0.1:5050/api/files/badsha.bin',
          destPath: badShaPath,
          resume: true,
          maxRetries: 3,
          retryBaseMs: 5,
          fetchImpl: async () => {
            callsSha += 1;
            return new Response(body, {
              status: 200,
              headers: { 'X-Content-SHA256': wrongSha },
            });
          },
        }),
      (err) => err && err.code === 'ECHECKSUM',
    );
    assert.equal(callsSha, 1);

    // 4. AbortSignal during retry backoff
    const ac = new AbortController();
    let callsAbort = 0;
    const abortPromise = downloadUrlToFile({
      url: 'http://127.0.0.1:5050/api/files/abort.bin',
      destPath: path.join(outDir, 'abort.bin'),
      maxRetries: 3,
      retryBaseMs: 500,
      retryMaxMs: 500,
      signal: ac.signal,
      fetchImpl: async () => {
        callsAbort += 1;
        setTimeout(() => ac.abort(), 15);
        return new Response(JSON.stringify({ error: 'Unavailable' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await assert.rejects(
      () => abortPromise,
      (err) => err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'),
    );
    assert.equal(callsAbort, 1);
  });

  it('recovers watch-mode incoming pulls automatically on transient HTTP 503 errors', async () => {
    const { watchFiles } = require('../lib/watch');
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-retry-'));
    const sockets = [];

    class FakeWs extends EventEmitter {
      constructor(url) {
        super();
        this.url = url;
        this.readyState = 1;
        sockets.push(this);
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    }

    const received = [];
    const errors = [];
    let fetchAttempts = 0;
    const controller = new AbortController();

    const watchPromise = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir,
      WebSocketImpl: FakeWs,
      signal: controller.signal,
      fetchImpl: async () => {
        fetchAttempts += 1;
        if (fetchAttempts === 1) {
          return new Response(
            JSON.stringify({ error: 'Temporary Gateway Error' }),
            {
              status: 503,
              headers: { 'content-type': 'application/json' },
            },
          );
        }
        return new Response('watch-recovered-content', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      },
      onFileReceived: (evt) => received.push(evt),
      onFileError: (evt) => errors.push(evt),
    });

    const waitUntil = async (fn, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      while (!fn()) {
        if (Date.now() > deadline) {
          throw new Error('Timed out waiting for watch recovery condition');
        }
        await new Promise((r) => setTimeout(r, 15));
      }
    };

    try {
      await waitUntil(() => sockets.length === 1);
      sockets[0].emit(
        'message',
        JSON.stringify({
          type: 'init',
          clientId: 'cli-watch-retry',
          devices: [],
        }),
      );
      sockets[0].emit(
        'message',
        JSON.stringify({
          type: 'files_uploaded',
          isSelfUpload: false,
          sender: 'Phone',
          files: [{ name: 'note.txt', relativePath: 'note.txt' }],
        }),
      );

      await waitUntil(() => received.length === 1);
    } finally {
      controller.abort();
      await watchPromise;
    }

    assert.equal(fetchAttempts, 2);
    assert.equal(errors.length, 0);
    assert.equal(received[0].remotePath, 'note.txt');
    assert.equal(
      fs.readFileSync(path.join(outDir, 'note.txt'), 'utf8'),
      'watch-recovered-content',
    );
  });

  it('verifies SHA-256 by default on non-resume downloads, cleans up on mismatch, handles missing header, and honors --no-verify', async () => {
    const nodeCrypto = require('node:crypto');
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'verify-default-'));
    const payload = Buffer.from('verified-download-payload');
    const validSha = nodeCrypto
      .createHash('sha256')
      .update(payload)
      .digest('hex');
    const wrongSha = nodeCrypto
      .createHash('sha256')
      .update('corrupted-payload')
      .digest('hex');

    // 1. Default download sends X-Request-Content-SHA256: 1 and succeeds on valid digest
    let capturedHeaders = null;
    const okPath = path.join(outDir, 'ok.bin');
    await downloadUrlToFile({
      url: 'http://127.0.0.1:5050/api/files/ok.bin',
      destPath: okPath,
      fetchImpl: async (_url, opts) => {
        capturedHeaders = opts && opts.headers ? opts.headers : {};
        return new Response(payload, {
          status: 200,
          headers: { 'X-Content-SHA256': validSha },
        });
      },
    });
    assert.equal(capturedHeaders['X-Request-Content-SHA256'], '1');
    assert.deepEqual(fs.readFileSync(okPath), payload);

    // 2. Mismatch deletes corrupted file, throws ECHECKSUM without retrying, and includes recovery guidance
    const badPath = path.join(outDir, 'corrupt.bin');
    let mismatchAttempts = 0;
    await assert.rejects(
      () =>
        downloadUrlToFile({
          url: 'http://127.0.0.1:5050/api/files/corrupt.bin',
          destPath: badPath,
          maxRetries: 2,
          retryBaseMs: 5,
          fetchImpl: async () => {
            mismatchAttempts += 1;
            return new Response(payload, {
              status: 200,
              headers: { 'X-Content-SHA256': wrongSha },
            });
          },
        }),
      (err) =>
        err &&
        err.code === 'ECHECKSUM' &&
        /ECHECKSUM/.test(err.message) &&
        /--no-verify/.test(err.message),
    );
    assert.equal(mismatchAttempts, 1);
    assert.equal(
      fs.existsSync(badPath),
      false,
      'corrupted local file should be deleted on ECHECKSUM',
    );

    // 3. Missing X-Content-SHA256 header (e.g. Go server / legacy host) completes cleanly
    const legacyPath = path.join(outDir, 'legacy.bin');
    await downloadUrlToFile({
      url: 'http://127.0.0.1:5050/api/files/legacy.bin',
      destPath: legacyPath,
      fetchImpl: async () => new Response(payload, { status: 200 }),
    });
    assert.deepEqual(fs.readFileSync(legacyPath), payload);

    // 4. --no-verify omits X-Request-Content-SHA256 and skips digest comparison
    let noVerifyHeaders = null;
    const stdoutBuf = createCaptureStream();
    const stderrBuf = createCaptureStream();
    const exitCode = await runCli(
      [
        'get',
        '--no-autostart',
        '--no-verify',
        '--url',
        'http://127.0.0.1:5050',
        '--out',
        outDir,
        'skip.bin',
      ],
      {
        stdout: stdoutBuf,
        stderr: stderrBuf,
        probeImpl: async () => ({
          status: 'ready',
          info: { hostname: 'test-host' },
        }),
        fetchImpl: async (_url, opts) => {
          noVerifyHeaders = opts && opts.headers ? opts.headers : {};
          return new Response(payload, {
            status: 200,
            headers: { 'X-Content-SHA256': wrongSha },
          });
        },
      },
    );
    assert.equal(exitCode, 0, stderrBuf.getText());
    assert.equal(noVerifyHeaders['X-Request-Content-SHA256'], undefined);
    assert.deepEqual(fs.readFileSync(path.join(outDir, 'skip.bin')), payload);
  });

  it('verifies SHA-256 on --stdout streams by default, exits non-zero with ECHECKSUM on mismatch, and honors --no-verify', async () => {
    const nodeCrypto = require('node:crypto');
    const payload = Buffer.from('stdout-stream-payload');
    const validSha = nodeCrypto
      .createHash('sha256')
      .update(payload)
      .digest('hex');
    const wrongSha = nodeCrypto
      .createHash('sha256')
      .update('different-stdout-payload')
      .digest('hex');

    // 1. Default --stdout requests X-Request-Content-SHA256 and succeeds on valid digest
    let okHeaders = null;
    const okStdout = createCaptureStream();
    const okStderr = createCaptureStream();
    const okCode = await runCli(
      [
        'get',
        '--no-autostart',
        '--stdout',
        '--url',
        'http://127.0.0.1:5050',
        'stream.txt',
      ],
      {
        stdout: okStdout,
        stderr: okStderr,
        probeImpl: async () => ({
          status: 'ready',
          info: { hostname: 'test-host' },
        }),
        fetchImpl: async (_url, opts) => {
          okHeaders = opts && opts.headers ? opts.headers : {};
          return new Response(payload, {
            status: 200,
            headers: { 'X-Content-SHA256': validSha },
          });
        },
      },
    );
    assert.equal(okCode, 0, okStderr.getText());
    assert.equal(okHeaders['X-Request-Content-SHA256'], '1');
    assert.equal(okStdout.getText(), 'stdout-stream-payload');

    // 2. Mismatch on --stdout exits non-zero with ECHECKSUM and --no-verify hint on stderr
    const badStdout = createCaptureStream();
    const badStderr = createCaptureStream();
    const badCode = await runCli(
      [
        'get',
        '--no-autostart',
        '--stdout',
        '--url',
        'http://127.0.0.1:5050',
        'stream.txt',
      ],
      {
        stdout: badStdout,
        stderr: badStderr,
        probeImpl: async () => ({
          status: 'ready',
          info: { hostname: 'test-host' },
        }),
        fetchImpl: async () =>
          new Response(payload, {
            status: 200,
            headers: { 'X-Content-SHA256': wrongSha },
          }),
      },
    );
    assert.equal(badCode, 1);
    assert.match(badStderr.getText(), /ECHECKSUM/);
    assert.match(badStderr.getText(), /--no-verify/);

    // 3. --stdout --no-verify omits header and succeeds even with mismatched server header
    let skipHeaders = null;
    const skipStdout = createCaptureStream();
    const skipStderr = createCaptureStream();
    const skipCode = await runCli(
      [
        'get',
        '--no-autostart',
        '--stdout',
        '--no-verify',
        '--url',
        'http://127.0.0.1:5050',
        'stream.txt',
      ],
      {
        stdout: skipStdout,
        stderr: skipStderr,
        probeImpl: async () => ({
          status: 'ready',
          info: { hostname: 'test-host' },
        }),
        fetchImpl: async (_url, opts) => {
          skipHeaders = opts && opts.headers ? opts.headers : {};
          return new Response(payload, {
            status: 200,
            headers: { 'X-Content-SHA256': wrongSha },
          });
        },
      },
    );
    assert.equal(skipCode, 0, skipStderr.getText());
    assert.equal(skipHeaders['X-Request-Content-SHA256'], undefined);
    assert.equal(skipStdout.getText(), 'stdout-stream-payload');
  });
});
