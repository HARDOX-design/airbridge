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

const { parseArgs, getHelpText } = require('../lib/args');
const { fetchClipboardHistory } = require('../lib/clipboard');
const {
  DEFAULT_CONCURRENCY,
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
      if (url.endsWith('/api/files')) {
        return createFakeResponse(
          200,
          {
            files: [{ name: 'evil', isDirectory: true, size: 10 }],
          },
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
      if (url.endsWith('/api/files')) {
        return createFakeResponse(
          200,
          {
            files: [{ name: 'evil', isDirectory: true, size: 10 }],
          },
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
    const mockFetch = async (url) => {
      if (url.endsWith('/api/files')) {
        return createFakeResponse(
          200,
          {
            files: targets.map((name) => ({
              name,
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
      if (url.endsWith('/api/files')) {
        return createFakeResponse(
          200,
          {
            files: [{ name: 'proj', isDirectory: true, size: 9 }],
          },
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
      if (url.endsWith('/api/files')) {
        return createFakeResponse(
          200,
          {
            files: [{ name: 'proj', isDirectory: true, size: 9 }],
          },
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

  it('builds ws/wss URLs with optional pin query param', () => {
    const httpUrl = buildPeersWsUrl('http://192.168.1.20:5050', {
      pin: '1234',
      name: 'CLI',
    });
    assert.equal(httpUrl, 'ws://192.168.1.20:5050/ws?name=CLI&pin=1234');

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

    // 4. HTTP 200 restarts cleanly from byte 0
    const restartPath = path.join(outDir, 'restart.bin');
    fs.writeFileSync(restartPath, 'STALE_PREFIX');
    const restarted = await downloadUrlToFile({
      url: 'http://127.0.0.1:5050/api/files/restart.bin',
      destPath: restartPath,
      resume: true,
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

    // 3. HTTP 200 restart from byte 0 removes any stale sidecar checkpoint file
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
});
