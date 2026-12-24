'use strict';

// FIPS 180-4 SHA-256 initial hash values (first 32 bits of the fractional parts
// of the square roots of the first 8 primes 2..19).
const INITIAL_H = new Int32Array([
  0x6a09e667 | 0,
  0xbb67ae85 | 0,
  0x3c6ef372 | 0,
  0xa54ff53a | 0,
  0x510e527f | 0,
  0x9b05688c | 0,
  0x1f83d9ab | 0,
  0x5be0cd19 | 0,
]);

// FIPS 180-4 SHA-256 round constants (first 32 bits of the fractional parts
// of the cube roots of the first 64 primes 2..311).
const K = new Int32Array([
  0x428a2f98 | 0,
  0x71374491 | 0,
  0xb5c0fbcf | 0,
  0xe9b5dba5 | 0,
  0x3956c25b | 0,
  0x59f111f1 | 0,
  0x923f82a4 | 0,
  0xab1c5ed5 | 0,
  0xd807aa98 | 0,
  0x12835b01 | 0,
  0x243185be | 0,
  0x550c7dc3 | 0,
  0x72be5d74 | 0,
  0x80deb1fe | 0,
  0x9bdc06a7 | 0,
  0xc19bf174 | 0,
  0xe49b69c1 | 0,
  0xefbe4786 | 0,
  0x0fc19dc6 | 0,
  0x240ca1cc | 0,
  0x2de92c6f | 0,
  0x4a7484aa | 0,
  0x5cb0a9dc | 0,
  0x76f988da | 0,
  0x983e5152 | 0,
  0xa831c66d | 0,
  0xb00327c8 | 0,
  0xbf597fc7 | 0,
  0xc6e00bf3 | 0,
  0xd5a79147 | 0,
  0x06ca6351 | 0,
  0x14292967 | 0,
  0x27b70a85 | 0,
  0x2e1b2138 | 0,
  0x4d2c6dfc | 0,
  0x53380d13 | 0,
  0x650a7354 | 0,
  0x766a0abb | 0,
  0x81c2c92e | 0,
  0x92722c85 | 0,
  0xa2bfe8a1 | 0,
  0xa81a664b | 0,
  0xc24b8b70 | 0,
  0xc76c51a3 | 0,
  0xd192e819 | 0,
  0xd6990624 | 0,
  0xf40e3585 | 0,
  0x106aa070 | 0,
  0x19a4c116 | 0,
  0x1e376c08 | 0,
  0x2748774c | 0,
  0x34b0bcb5 | 0,
  0x391c0cb3 | 0,
  0x4ed8aa4a | 0,
  0x5b9cca4f | 0,
  0x682e6ff3 | 0,
  0x748f82ee | 0,
  0x78a5636f | 0,
  0x84c87814 | 0,
  0x8cc70208 | 0,
  0x90befffa | 0,
  0xa4506ceb | 0,
  0xbef9a3f7 | 0,
  0xc67178f2 | 0,
]);

const STATE_HEX_RE = /^[0-9a-f]{64}$/;
const EVEN_HEX_RE = /^(?:[0-9a-f]{2})*$/;
const WASM_INPUT_OFFSET = 1024;
const WASM_MAX_CHUNK_BYTES = 64 * 1024;

function encodeLeb128Unsigned(value) {
  const out = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

function encodeLeb128Signed(value) {
  const out = [];
  let v = value | 0;
  let more = true;
  while (more) {
    let byte = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)) {
      more = false;
    } else {
      byte |= 0x80;
    }
    out.push(byte);
  }
  return out;
}

function encodeWasmSection(id, body) {
  return [id, ...encodeLeb128Unsigned(body.length), ...body];
}

function encodeWasmString(text) {
  return [
    ...encodeLeb128Unsigned(text.length),
    ...Array.from(text, (ch) => ch.charCodeAt(0)),
  ];
}

// Build a self-contained WebAssembly SHA-256 block compressor in memory so we
// get native i32.rotr instructions with zero npm dependencies and no checked-in
// binary artifacts. Memory layout:
//   0..31:     h[0..7] (8 x i32)
//   64..127:   W[0..15] rolling message schedule (16 x i32)
//   1024..66559: input block buffer (64 KiB)
function createWasmCompressor() {
  if (
    typeof WebAssembly !== 'object' ||
    typeof WebAssembly.Module !== 'function' ||
    typeof WebAssembly.Instance !== 'function'
  ) {
    return null;
  }

  try {
    const GET = 0x20;
    const SET = 0x21;
    const TEE = 0x22;
    const I32_LOAD = 0x28;
    const I32_STORE = 0x36;
    const I32_CONST = 0x41;
    const I32_EQZ = 0x45;
    const I32_ADD = 0x6a;
    const I32_SUB = 0x6b;
    const I32_AND = 0x71;
    const I32_OR = 0x72;
    const I32_XOR = 0x73;
    const I32_SHL = 0x74;
    const I32_SHRU = 0x76;
    const I32_ROTL = 0x77;
    const I32_ROTR = 0x78;

    // Locals: 0=ptr, 1=count, 2..9=a..hv, 10=t1, 11=tmp
    const code = [];
    const emit = (...bytes) => code.push(...bytes);
    const get = (idx) => emit(GET, ...encodeLeb128Unsigned(idx));
    const set = (idx) => emit(SET, ...encodeLeb128Unsigned(idx));
    const tee = (idx) => emit(TEE, ...encodeLeb128Unsigned(idx));
    const iconst = (val) => emit(I32_CONST, ...encodeLeb128Signed(val));
    const load = (off) => emit(I32_LOAD, 2, ...encodeLeb128Unsigned(off));
    const store = (off) => emit(I32_STORE, 2, ...encodeLeb128Unsigned(off));

    emit(0x02, 0x40); // block
    get(1);
    emit(I32_EQZ);
    emit(0x0d, 0); // br_if 0
    emit(0x03, 0x40); // loop

    for (let k = 0; k < 8; k += 1) {
      iconst(0);
      load(k * 4);
      set(2 + k);
    }

    for (let i = 0; i < 64; i += 1) {
      const wOff = 64 + ((i & 15) << 2);
      if (i < 16) {
        iconst(0);
        get(0);
        load(i << 2);
        tee(11);
        iconst(0x00ff00ff);
        emit(I32_AND);
        iconst(8);
        emit(I32_SHL);
        get(11);
        iconst(0xff00ff00 | 0);
        emit(I32_AND);
        iconst(8);
        emit(I32_SHRU);
        emit(I32_OR);
        iconst(16);
        emit(I32_ROTL);
        tee(11);
        store(wOff);
      } else {
        const w15Off = 64 + (((i - 15) & 15) << 2);
        const w7Off = 64 + (((i - 7) & 15) << 2);
        const w2Off = 64 + (((i - 2) & 15) << 2);
        iconst(0);
        iconst(0);
        load(wOff);
        iconst(0);
        load(w15Off);
        tee(11);
        iconst(7);
        emit(I32_ROTR);
        get(11);
        iconst(18);
        emit(I32_ROTR);
        emit(I32_XOR);
        get(11);
        iconst(3);
        emit(I32_SHRU);
        emit(I32_XOR);
        emit(I32_ADD);
        iconst(0);
        load(w7Off);
        emit(I32_ADD);
        iconst(0);
        load(w2Off);
        tee(11);
        iconst(17);
        emit(I32_ROTR);
        get(11);
        iconst(19);
        emit(I32_ROTR);
        emit(I32_XOR);
        get(11);
        iconst(10);
        emit(I32_SHRU);
        emit(I32_XOR);
        emit(I32_ADD);
        tee(11);
        store(wOff);
      }

      const va = 2 + ((8 - (i & 7)) & 7);
      const vb = 2 + ((9 - (i & 7)) & 7);
      const vc = 2 + ((10 - (i & 7)) & 7);
      const vd = 2 + ((11 - (i & 7)) & 7);
      const ve = 2 + ((12 - (i & 7)) & 7);
      const vf = 2 + ((13 - (i & 7)) & 7);
      const vg = 2 + ((14 - (i & 7)) & 7);
      const vh = 2 + ((15 - (i & 7)) & 7);

      get(vh);
      get(ve);
      iconst(6);
      emit(I32_ROTR);
      get(ve);
      iconst(11);
      emit(I32_ROTR);
      emit(I32_XOR);
      get(ve);
      iconst(25);
      emit(I32_ROTR);
      emit(I32_XOR);
      emit(I32_ADD);
      get(vg);
      get(ve);
      get(vf);
      get(vg);
      emit(I32_XOR);
      emit(I32_AND);
      emit(I32_XOR);
      emit(I32_ADD);
      iconst(K[i]);
      emit(I32_ADD);
      get(11);
      emit(I32_ADD);
      tee(10);
      get(vd);
      emit(I32_ADD);
      set(vd);

      get(10);
      get(va);
      iconst(2);
      emit(I32_ROTR);
      get(va);
      iconst(13);
      emit(I32_ROTR);
      emit(I32_XOR);
      get(va);
      iconst(22);
      emit(I32_ROTR);
      emit(I32_XOR);
      emit(I32_ADD);
      get(va);
      get(vb);
      emit(I32_AND);
      get(vc);
      get(va);
      get(vb);
      emit(I32_OR);
      emit(I32_AND);
      emit(I32_OR);
      emit(I32_ADD);
      set(vh);
    }

    for (let k = 0; k < 8; k += 1) {
      iconst(0);
      iconst(0);
      load(k * 4);
      get(2 + k);
      emit(I32_ADD);
      store(k * 4);
    }

    get(0);
    iconst(64);
    emit(I32_ADD);
    set(0);
    get(1);
    iconst(1);
    emit(I32_SUB);
    tee(1);
    emit(0x0d, 0); // br_if loop
    emit(0x0b); // end loop
    emit(0x0b); // end block
    emit(0x0b); // end func

    const funcBody = [1, ...encodeLeb128Unsigned(10), 0x7f, ...code];
    const wasmBytes = new Uint8Array([
      0x00,
      0x61,
      0x73,
      0x6d,
      0x01,
      0x00,
      0x00,
      0x00,
      ...encodeWasmSection(1, [1, 0x60, 2, 0x7f, 0x7f, 0]),
      ...encodeWasmSection(3, [1, 0]),
      ...encodeWasmSection(5, [1, 0x00, 2]),
      ...encodeWasmSection(7, [
        2,
        ...encodeWasmString('mem'),
        0x02,
        0,
        ...encodeWasmString('c'),
        0x00,
        0,
      ]),
      ...encodeWasmSection(10, [
        1,
        ...encodeLeb128Unsigned(funcBody.length),
        ...funcBody,
      ]),
    ]);

    const mod = new WebAssembly.Module(wasmBytes);
    const inst = new WebAssembly.Instance(mod);
    const mem8 = new Uint8Array(inst.exports.mem.buffer);
    const mem32 = new Int32Array(inst.exports.mem.buffer);
    const compress = inst.exports.c;

    return function compressBlocksWasm(h, data, offset, numBlocks) {
      mem32.set(h, 0);
      let pos = offset;
      let remainingBlocks = numBlocks;
      const maxBlocksPerCall = WASM_MAX_CHUNK_BYTES >>> 6;
      while (remainingBlocks > 0) {
        const batchBlocks =
          remainingBlocks > maxBlocksPerCall
            ? maxBlocksPerCall
            : remainingBlocks;
        const batchBytes = batchBlocks << 6;
        mem8.set(data.subarray(pos, pos + batchBytes), WASM_INPUT_OFFSET);
        compress(WASM_INPUT_OFFSET, batchBlocks);
        pos += batchBytes;
        remainingBlocks -= batchBlocks;
      }
      for (let i = 0; i < 8; i += 1) {
        h[i] = mem32[i];
      }
    };
  } catch {
    return null;
  }
}

const SHARED_W = new Int32Array(64);

function compressBlockJs(h, w, data, offset) {
  for (let i = 0; i < 16; i += 1) {
    const j = offset + (i << 2);
    w[i] =
      (data[j] << 24) | (data[j + 1] << 16) | (data[j + 2] << 8) | data[j + 3];
  }

  for (let i = 16; i < 64; i += 1) {
    const w15 = w[i - 15];
    const w2 = w[i - 2];
    const s0 =
      ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
    const s1 =
      ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
  }

  let a = h[0];
  let b = h[1];
  let c = h[2];
  let d = h[3];
  let e = h[4];
  let f = h[5];
  let g = h[6];
  let hv = h[7];

  for (let i = 0; i < 64; i += 1) {
    const S1 =
      ((e >>> 6) | (e << 26)) ^
      ((e >>> 11) | (e << 21)) ^
      ((e >>> 25) | (e << 7));
    const ch = (e & f) ^ (~e & g);
    const temp1 = (hv + S1 + ch + K[i] + w[i]) | 0;
    const S0 =
      ((a >>> 2) | (a << 30)) ^
      ((a >>> 13) | (a << 19)) ^
      ((a >>> 22) | (a << 10));
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const temp2 = (S0 + maj) | 0;

    hv = g;
    g = f;
    f = e;
    e = (d + temp1) | 0;
    d = c;
    c = b;
    b = a;
    a = (temp1 + temp2) | 0;
  }

  h[0] = (h[0] + a) | 0;
  h[1] = (h[1] + b) | 0;
  h[2] = (h[2] + c) | 0;
  h[3] = (h[3] + d) | 0;
  h[4] = (h[4] + e) | 0;
  h[5] = (h[5] + f) | 0;
  h[6] = (h[6] + g) | 0;
  h[7] = (h[7] + hv) | 0;
}

function compressBlocksJs(h, data, offset, numBlocks) {
  let pos = offset;
  for (let i = 0; i < numBlocks; i += 1) {
    compressBlockJs(h, SHARED_W, data, pos);
    pos += 64;
  }
}

let cachedCompressBlocks = null;

function getCompressBlocks() {
  if (!cachedCompressBlocks) {
    cachedCompressBlocks = createWasmCompressor() || compressBlocksJs;
  }
  return cachedCompressBlocks;
}

function encodeStateWordsToHex(words) {
  const out = Buffer.allocUnsafe(32);
  for (let i = 0; i < 8; i += 1) {
    out.writeUInt32BE(words[i] >>> 0, i << 2);
  }
  return out.toString('hex');
}

class SerializableSha256 {
  constructor() {
    this._compressBlocks = getCompressBlocks();
    this._h = new Int32Array(INITIAL_H);
    this._buf = new Uint8Array(64);
    this._bufLen = 0;
    this._totalBytes = 0;
  }

  get totalBytes() {
    return this._totalBytes;
  }

  update(chunk) {
    if (chunk === null || chunk === undefined) {
      return this;
    }
    const data =
      typeof chunk === 'string'
        ? Buffer.from(chunk, 'utf8')
        : chunk instanceof Uint8Array
          ? chunk
          : Buffer.from(chunk);

    const len = data.length;
    if (len === 0) {
      return this;
    }

    const nextTotal = this._totalBytes + len;
    if (!Number.isSafeInteger(nextTotal)) {
      throw new RangeError('SHA-256 input length exceeds MAX_SAFE_INTEGER.');
    }
    this._totalBytes = nextTotal;

    let offset = 0;
    const h = this._h;
    const buf = this._buf;

    if (this._bufLen > 0) {
      const needed = 64 - this._bufLen;
      if (len < needed) {
        buf.set(data, this._bufLen);
        this._bufLen += len;
        return this;
      }
      buf.set(data.subarray(0, needed), this._bufLen);
      this._compressBlocks(h, buf, 0, 1);
      this._bufLen = 0;
      offset = needed;
    }

    const fullBlocks = (len - offset) >>> 6;
    if (fullBlocks > 0) {
      this._compressBlocks(h, data, offset, fullBlocks);
      offset += fullBlocks << 6;
    }

    if (offset < len) {
      const remaining = len - offset;
      buf.set(data.subarray(offset), 0);
      this._bufLen = remaining;
    }

    return this;
  }

  digest(encoding = 'hex') {
    const hCopy = new Int32Array(this._h);
    const bufLen = this._bufLen;
    const paddedLen = bufLen < 56 ? 64 : 128;
    const padded = new Uint8Array(paddedLen);

    if (bufLen > 0) {
      padded.set(this._buf.subarray(0, bufLen), 0);
    }
    padded[bufLen] = 0x80;

    // 64-bit big-endian bit length (exact for files well beyond 4 GiB)
    const totalBits = BigInt(this._totalBytes) * 8n;
    const highBits = Number((totalBits >> 32n) & 0xffffffffn);
    const lowBits = Number(totalBits & 0xffffffffn);
    const lenOffset = paddedLen - 8;
    padded[lenOffset] = (highBits >>> 24) & 0xff;
    padded[lenOffset + 1] = (highBits >>> 16) & 0xff;
    padded[lenOffset + 2] = (highBits >>> 8) & 0xff;
    padded[lenOffset + 3] = highBits & 0xff;
    padded[lenOffset + 4] = (lowBits >>> 24) & 0xff;
    padded[lenOffset + 5] = (lowBits >>> 16) & 0xff;
    padded[lenOffset + 6] = (lowBits >>> 8) & 0xff;
    padded[lenOffset + 7] = lowBits & 0xff;

    this._compressBlocks(hCopy, padded, 0, paddedLen >>> 6);

    const digestBuf = Buffer.allocUnsafe(32);
    for (let i = 0; i < 8; i += 1) {
      digestBuf.writeUInt32BE(hCopy[i] >>> 0, i << 2);
    }
    if (encoding === 'hex') {
      return digestBuf.toString('hex');
    }
    if (encoding === null || encoding === undefined || encoding === 'buffer') {
      return digestBuf;
    }
    return digestBuf.toString(encoding);
  }

  exportState() {
    return {
      h: encodeStateWordsToHex(this._h),
      buffer:
        this._bufLen > 0
          ? Buffer.from(this._buf.subarray(0, this._bufLen)).toString('hex')
          : '',
      totalBytes: this._totalBytes,
    };
  }

  static fromState(state) {
    if (!state || typeof state !== 'object' || Array.isArray(state)) {
      throw new Error('Invalid SHA-256 state: expected an object.');
    }

    const { h, buffer, totalBytes } = state;
    if (
      typeof totalBytes !== 'number' ||
      !Number.isSafeInteger(totalBytes) ||
      totalBytes < 0
    ) {
      throw new Error(
        'Invalid SHA-256 state: totalBytes must be a non-negative safe integer.',
      );
    }
    if (typeof h !== 'string' || !STATE_HEX_RE.test(h)) {
      throw new Error(
        'Invalid SHA-256 state: h must be a 64-character lowercase hex string.',
      );
    }
    const expectedBufLen = totalBytes % 64;
    if (
      typeof buffer !== 'string' ||
      buffer.length !== expectedBufLen * 2 ||
      !EVEN_HEX_RE.test(buffer)
    ) {
      throw new Error(
        'Invalid SHA-256 state: buffer hex length does not match totalBytes % 64.',
      );
    }

    const instance = new SerializableSha256();
    const stateBuf = Buffer.from(h, 'hex');
    for (let i = 0; i < 8; i += 1) {
      instance._h[i] = stateBuf.readUInt32BE(i << 2) | 0;
    }
    if (expectedBufLen > 0) {
      const partialBuf = Buffer.from(buffer, 'hex');
      instance._buf.set(partialBuf, 0);
      instance._bufLen = expectedBufLen;
    }
    instance._totalBytes = totalBytes;
    return instance;
  }
}

module.exports = {
  SerializableSha256,
};
