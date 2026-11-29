/**
 * KeePass binary database (`.kdbx`) importer: supports KDBX 3.1 and KDBX 4.x
 * with AES-KDF, Argon2d and Argon2id key derivation, AES-256-CBC and ChaCha20
 * outer ciphers, Salsa20 and ChaCha20 inner protected value streams, and gzip
 * payload decompression — zero runtime dependencies, Web Crypto + pure TS.
 */
import { serviceOfKey } from '../apikey.js';
import { PassholdError } from '../errors.js';
import { normaliseUrl } from '../match.js';
import { concatBytes, fromBase64, toHex, utf8 } from '../util/bytes.js';
import type { CustomField, VaultData } from '../vault/model.js';
import { apiKeyFrom, keyField } from './apikeys.js';
import { collector, MAX_IMPORT_BYTES, MAX_IMPORT_ROWS, type ImportResult } from './collect.js';

const SIG1 = 0x9aa2d903;
const SIG2 = 0xb54bfb67;

const CIPHER_AES256 = '31c1f2e6bf714350be5805216afc5aff';
const CIPHER_CHACHA20 = 'd6038a2b8b6f4cb5a524339a31dbb59a';

const KDF_AES = 'c9d9f39a628a4460bf740d08c18a4fea';
const KDF_AES_V3 = '7c02bb8279a74ac0927d114a00648238';
const KDF_ARGON2D = 'ef636ddf8c29444b91f7a9a403e30a0c';
const KDF_ARGON2ID = '9e298b1956db4773b23dfc3ec6f0a1e6';

const MAX_KDBX_BYTES = 50 * 1024 * 1024;
const MAX_AES_ROUNDS = 50_000_000;
const MAX_ARGON2_MEMORY_KIB = 256 * 1024; // 256 MiB safety bound in browser/extension
const MAX_ARGON2_ITERATIONS = 100;
const MAX_ARGON2_LANES = 32;

const SALSA20_IV = new Uint8Array([0xe8, 0x30, 0x09, 0x4b, 0x97, 0x20, 0x5d, 0x2a]);

/** Whether these bytes begin with the KeePass 2 (`.kdbx`) signature. */
export function isKdbx(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint32(0, true) === SIG1 && view.getUint32(4, true) === SIG2;
}

// --- Crypto primitives (Web Crypto + FIPS-197 / RFC 8439 / Salsa20 / RFC 7693 / RFC 9106) ----

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data as BufferSource));
}

async function sha512(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-512', data as BufferSource));
}

async function hmacSha256(keyBytes: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', keyBytes as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, data as BufferSource));
}

function constantEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function u64le(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value, true);
  return out;
}

function u32le(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, true);
  return out;
}

// --- FIPS-197 AES-256 single-block encryption (for KDBX AES-KDF rounds) ---

// prettier-ignore
const AES_SBOX = new Uint8Array([
  0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
  0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
  0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
  0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
  0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
  0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
  0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
  0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
  0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
  0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
  0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
  0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
  0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
  0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
  0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
  0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16,
]);

const AES_RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80];

function aes256ExpandKey(key: Uint8Array): Uint8Array {
  const rk = new Uint8Array(240);
  rk.set(key.subarray(0, 32), 0);
  for (let i = 8; i < 60; i++) {
    let t0 = rk[(i - 1) * 4]!;
    let t1 = rk[(i - 1) * 4 + 1]!;
    let t2 = rk[(i - 1) * 4 + 2]!;
    let t3 = rk[(i - 1) * 4 + 3]!;
    if (i % 8 === 0) {
      const tmp = t0;
      t0 = AES_SBOX[t1]! ^ AES_RCON[i / 8 - 1]!;
      t1 = AES_SBOX[t2]!;
      t2 = AES_SBOX[t3]!;
      t3 = AES_SBOX[tmp]!;
    } else if (i % 8 === 4) {
      t0 = AES_SBOX[t0]!;
      t1 = AES_SBOX[t1]!;
      t2 = AES_SBOX[t2]!;
      t3 = AES_SBOX[t3]!;
    }
    const prev = (i - 8) * 4;
    const dst = i * 4;
    rk[dst] = rk[prev]! ^ t0;
    rk[dst + 1] = rk[prev + 1]! ^ t1;
    rk[dst + 2] = rk[prev + 2]! ^ t2;
    rk[dst + 3] = rk[prev + 3]! ^ t3;
  }
  return rk;
}

const xtime = (x: number) => ((x << 1) ^ ((x & 0x80) !== 0 ? 0x1b : 0)) & 0xff;

/** Encrypts a single 16-byte block in place under expanded 240-byte AES-256 round keys. */
export function aes256EncryptBlockInPlace(s: Uint8Array, rk: Uint8Array): void {
  for (let i = 0; i < 16; i++) s[i] = s[i]! ^ rk[i]!;
  for (let round = 1; round <= 14; round++) {
    // SubBytes + ShiftRows
    const b0 = AES_SBOX[s[0]!]!;
    const b1 = AES_SBOX[s[5]!]!;
    const b2 = AES_SBOX[s[10]!]!;
    const b3 = AES_SBOX[s[15]!]!;
    const b4 = AES_SBOX[s[4]!]!;
    const b5 = AES_SBOX[s[9]!]!;
    const b6 = AES_SBOX[s[14]!]!;
    const b7 = AES_SBOX[s[3]!]!;
    const b8 = AES_SBOX[s[8]!]!;
    const b9 = AES_SBOX[s[13]!]!;
    const b10 = AES_SBOX[s[2]!]!;
    const b11 = AES_SBOX[s[7]!]!;
    const b12 = AES_SBOX[s[12]!]!;
    const b13 = AES_SBOX[s[1]!]!;
    const b14 = AES_SBOX[s[6]!]!;
    const b15 = AES_SBOX[s[11]!]!;

    const off = round * 16;
    if (round < 14) {
      // MixColumns + AddRoundKey
      let t = b0 ^ b1 ^ b2 ^ b3;
      s[0] = b0 ^ t ^ xtime(b0 ^ b1) ^ rk[off]!;
      s[1] = b1 ^ t ^ xtime(b1 ^ b2) ^ rk[off + 1]!;
      s[2] = b2 ^ t ^ xtime(b2 ^ b3) ^ rk[off + 2]!;
      s[3] = b3 ^ t ^ xtime(b3 ^ b0) ^ rk[off + 3]!;

      t = b4 ^ b5 ^ b6 ^ b7;
      s[4] = b4 ^ t ^ xtime(b4 ^ b5) ^ rk[off + 4]!;
      s[5] = b5 ^ t ^ xtime(b5 ^ b6) ^ rk[off + 5]!;
      s[6] = b6 ^ t ^ xtime(b6 ^ b7) ^ rk[off + 6]!;
      s[7] = b7 ^ t ^ xtime(b7 ^ b4) ^ rk[off + 7]!;

      t = b8 ^ b9 ^ b10 ^ b11;
      s[8] = b8 ^ t ^ xtime(b8 ^ b9) ^ rk[off + 8]!;
      s[9] = b9 ^ t ^ xtime(b9 ^ b10) ^ rk[off + 9]!;
      s[10] = b10 ^ t ^ xtime(b10 ^ b11) ^ rk[off + 10]!;
      s[11] = b11 ^ t ^ xtime(b11 ^ b8) ^ rk[off + 11]!;

      t = b12 ^ b13 ^ b14 ^ b15;
      s[12] = b12 ^ t ^ xtime(b12 ^ b13) ^ rk[off + 12]!;
      s[13] = b13 ^ t ^ xtime(b13 ^ b14) ^ rk[off + 13]!;
      s[14] = b14 ^ t ^ xtime(b14 ^ b15) ^ rk[off + 14]!;
      s[15] = b15 ^ t ^ xtime(b15 ^ b12) ^ rk[off + 15]!;
    } else {
      s[0] = b0 ^ rk[off]!;
      s[1] = b1 ^ rk[off + 1]!;
      s[2] = b2 ^ rk[off + 2]!;
      s[3] = b3 ^ rk[off + 3]!;
      s[4] = b4 ^ rk[off + 4]!;
      s[5] = b5 ^ rk[off + 5]!;
      s[6] = b6 ^ rk[off + 6]!;
      s[7] = b7 ^ rk[off + 7]!;
      s[8] = b8 ^ rk[off + 8]!;
      s[9] = b9 ^ rk[off + 9]!;
      s[10] = b10 ^ rk[off + 10]!;
      s[11] = b11 ^ rk[off + 11]!;
      s[12] = b12 ^ rk[off + 12]!;
      s[13] = b13 ^ rk[off + 13]!;
      s[14] = b14 ^ rk[off + 14]!;
      s[15] = b15 ^ rk[off + 15]!;
    }
  }
}

async function aesKdf(compositeKey: Uint8Array, seed: Uint8Array, rounds: number): Promise<Uint8Array> {
  if (seed.length !== 32 || rounds < 1 || rounds > MAX_AES_ROUNDS) throw new PassholdError('kdfUnsupported');
  const rk = aes256ExpandKey(seed);
  const left = compositeKey.slice(0, 16);
  const right = compositeKey.slice(16, 32);
  for (let i = 0; i < rounds; i++) {
    aes256EncryptBlockInPlace(left, rk);
    aes256EncryptBlockInPlace(right, rk);
  }
  return sha256(concatBytes(left, right));
}

// --- ChaCha20 (RFC 8439) & Salsa20 stream ciphers ---

const rotl32 = (v: number, n: number) => ((v << n) | (v >>> (32 - n))) >>> 0;

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16) | (bytes[offset + 3]! << 24)) >>> 0;
}

function writeU32LE(out: Uint8Array, offset: number, val: number): void {
  out[offset] = val & 0xff;
  out[offset + 1] = (val >>> 8) & 0xff;
  out[offset + 2] = (val >>> 16) & 0xff;
  out[offset + 3] = (val >>> 24) & 0xff;
}

interface StreamCipher {
  xor(input: Uint8Array): Uint8Array;
}

/** RFC 8439 ChaCha20 stream cipher (32-byte key, 12-byte nonce, initial counter default 0). */
export function createChaCha20(key: Uint8Array, nonce: Uint8Array, initialCounter = 0): StreamCipher {
  const base = new Uint32Array(16);
  base[0] = 0x61707865;
  base[1] = 0x3320646e;
  base[2] = 0x79622d32;
  base[3] = 0x6b206574;
  for (let i = 0; i < 8; i++) base[4 + i] = readU32LE(key, i * 4);
  base[12] = initialCounter >>> 0;
  base[13] = readU32LE(nonce, 0);
  base[14] = readU32LE(nonce, 4);
  base[15] = readU32LE(nonce, 8);

  const work = new Uint32Array(16);
  const block = new Uint8Array(64);
  let pos = 64;

  const qr = (a: number, b: number, c: number, d: number) => {
    work[a] = (work[a]! + work[b]!) >>> 0;
    work[d] = rotl32(work[d]! ^ work[a]!, 16);
    work[c] = (work[c]! + work[d]!) >>> 0;
    work[b] = rotl32(work[b]! ^ work[c]!, 12);
    work[a] = (work[a]! + work[b]!) >>> 0;
    work[d] = rotl32(work[d]! ^ work[a]!, 8);
    work[c] = (work[c]! + work[d]!) >>> 0;
    work[b] = rotl32(work[b]! ^ work[c]!, 7);
  };

  const nextBlock = () => {
    work.set(base);
    for (let i = 0; i < 10; i++) {
      qr(0, 4, 8, 12);
      qr(1, 5, 9, 13);
      qr(2, 6, 10, 14);
      qr(3, 7, 11, 15);
      qr(0, 5, 10, 15);
      qr(1, 6, 11, 12);
      qr(2, 7, 8, 13);
      qr(3, 4, 9, 14);
    }
    for (let i = 0; i < 16; i++) writeU32LE(block, i * 4, (work[i]! + base[i]!) >>> 0);
    base[12] = (base[12]! + 1) >>> 0;
    pos = 0;
  };

  return {
    xor(input: Uint8Array): Uint8Array {
      const out = new Uint8Array(input.length);
      for (let i = 0; i < input.length; i++) {
        if (pos === 64) nextBlock();
        out[i] = input[i]! ^ block[pos++]!;
      }
      return out;
    },
  };
}

/** Salsa20 stream cipher (32-byte key, 8-byte nonce) used for KDBX 3.1/4 inner protected values. */
export function createSalsa20(key: Uint8Array, nonce: Uint8Array): StreamCipher {
  const base = new Uint32Array(16);
  base[0] = 0x61707865;
  base[1] = readU32LE(key, 0);
  base[2] = readU32LE(key, 4);
  base[3] = readU32LE(key, 8);
  base[4] = readU32LE(key, 12);
  base[5] = 0x3320646e;
  base[6] = readU32LE(nonce, 0);
  base[7] = readU32LE(nonce, 4);
  base[8] = 0;
  base[9] = 0;
  base[10] = 0x79622d32;
  base[11] = readU32LE(key, 16);
  base[12] = readU32LE(key, 20);
  base[13] = readU32LE(key, 24);
  base[14] = readU32LE(key, 28);
  base[15] = 0x6b206574;

  const x = new Uint32Array(16);
  const block = new Uint8Array(64);
  let pos = 64;

  const qr = (a: number, b: number, c: number, d: number) => {
    x[b] = (x[b]! ^ rotl32((x[a]! + x[d]!) >>> 0, 7)) >>> 0;
    x[c] = (x[c]! ^ rotl32((x[b]! + x[a]!) >>> 0, 9)) >>> 0;
    x[d] = (x[d]! ^ rotl32((x[c]! + x[b]!) >>> 0, 13)) >>> 0;
    x[a] = (x[a]! ^ rotl32((x[d]! + x[c]!) >>> 0, 18)) >>> 0;
  };

  const nextBlock = () => {
    x.set(base);
    for (let i = 0; i < 10; i++) {
      // Column rounds
      qr(0, 4, 8, 12);
      qr(5, 9, 13, 1);
      qr(10, 14, 2, 6);
      qr(15, 3, 7, 11);
      // Row rounds
      qr(0, 1, 2, 3);
      qr(5, 6, 7, 4);
      qr(10, 11, 8, 9);
      qr(15, 12, 13, 14);
    }
    for (let i = 0; i < 16; i++) writeU32LE(block, i * 4, (x[i]! + base[i]!) >>> 0);
    base[8] = (base[8]! + 1) >>> 0;
    if (base[8] === 0) base[9] = (base[9]! + 1) >>> 0;
    pos = 0;
  };

  return {
    xor(input: Uint8Array): Uint8Array {
      const out = new Uint8Array(input.length);
      for (let i = 0; i < input.length; i++) {
        if (pos === 64) nextBlock();
        out[i] = input[i]! ^ block[pos++]!;
      }
      return out;
    },
  };
}

// --- BLAKE2b (RFC 7693) & Argon2d / Argon2id (RFC 9106) ---

const MASK64 = 0xffffffffffffffffn;
const rotr64 = (x: bigint, n: bigint) => ((x >> n) | ((x << (64n - n)) & MASK64)) & MASK64;

const BLAKE2B_IV = [
  0x6a09e667f3bcc908n,
  0xbb67ae8584caa73bn,
  0x3c6ef372fe94f82bn,
  0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n,
  0x9b05688c2b3e6c1fn,
  0x1f83d9abfb41bd6bn,
  0x5be0cd19137e2179n,
] as const;

// prettier-ignore
const BLAKE2B_SIGMA = [
  [0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15],
  [14,10,4,8,9,15,13,6,1,12,0,2,11,7,5,3],
  [11,8,12,0,5,2,15,13,10,14,3,6,7,1,9,4],
  [7,9,3,1,13,12,11,14,2,6,5,10,4,0,15,8],
  [9,0,5,7,2,4,10,15,14,1,11,12,6,8,3,13],
  [2,12,6,10,0,11,8,3,4,13,7,5,15,14,1,9],
  [12,5,1,15,14,13,4,10,0,7,6,3,9,2,8,11],
  [13,11,7,14,12,1,3,9,5,0,15,4,8,6,2,10],
  [6,15,14,9,11,3,0,8,12,2,13,7,1,4,10,5],
  [10,2,8,4,7,6,1,5,15,11,9,14,3,12,13,0],
] as const;

/** Unkeyed BLAKE2b (RFC 7693) producing `outLen` (1..64) bytes. */
export function blake2b(input: Uint8Array, outLen = 64): Uint8Array {
  const h = new BigUint64Array(BLAKE2B_IV);
  h[0] = (h[0]! ^ (0x01010000n | BigInt(outLen))) & MASK64;
  const v = new BigUint64Array(16);
  const m = new BigUint64Array(16);

  const g = (a: number, b: number, c: number, d: number, x: bigint, y: bigint) => {
    v[a] = (v[a]! + v[b]! + x) & MASK64;
    v[d] = rotr64(v[d]! ^ v[a]!, 32n);
    v[c] = (v[c]! + v[d]!) & MASK64;
    v[b] = rotr64(v[b]! ^ v[c]!, 24n);
    v[a] = (v[a]! + v[b]! + y) & MASK64;
    v[d] = rotr64(v[d]! ^ v[a]!, 16n);
    v[c] = (v[c]! + v[d]!) & MASK64;
    v[b] = rotr64(v[b]! ^ v[c]!, 63n);
  };

  const compress = (block: Uint8Array, offset: number, bytesRead: bigint, last: boolean) => {
    const dv = new DataView(block.buffer, block.byteOffset + offset, 128);
    for (let i = 0; i < 16; i++) m[i] = dv.getBigUint64(i * 8, true);
    for (let i = 0; i < 8; i++) v[i] = h[i]!;
    for (let i = 0; i < 8; i++) v[8 + i] = BLAKE2B_IV[i]!;
    v[12] = v[12]! ^ (bytesRead & MASK64);
    v[13] = v[13]! ^ (bytesRead >> 64n);
    if (last) v[14] = v[14]! ^ MASK64;

    for (let r = 0; r < 12; r++) {
      const s = BLAKE2B_SIGMA[r % 10]!;
      g(0, 4, 8, 12, m[s[0]!]!, m[s[1]!]!);
      g(1, 5, 9, 13, m[s[2]!]!, m[s[3]!]!);
      g(2, 6, 10, 14, m[s[4]!]!, m[s[5]!]!);
      g(3, 7, 11, 15, m[s[6]!]!, m[s[7]!]!);
      g(0, 5, 10, 15, m[s[8]!]!, m[s[9]!]!);
      g(1, 6, 11, 12, m[s[10]!]!, m[s[11]!]!);
      g(2, 7, 8, 13, m[s[12]!]!, m[s[13]!]!);
      g(3, 4, 9, 14, m[s[14]!]!, m[s[15]!]!);
    }
    for (let i = 0; i < 8; i++) h[i] = h[i]! ^ v[i]! ^ v[i + 8]!;
  };

  let pos = 0;
  let total = 0n;
  while (input.length - pos > 128) {
    total += 128n;
    compress(input, pos, total, false);
    pos += 128;
  }
  const tail = new Uint8Array(128);
  const rem = input.length - pos;
  tail.set(input.subarray(pos), 0);
  total += BigInt(rem);
  compress(tail, 0, total, true);

  const out = new Uint8Array(outLen);
  const outBuf = new Uint8Array(64);
  const outDv = new DataView(outBuf.buffer);
  for (let i = 0; i < 8; i++) outDv.setBigUint64(i * 8, h[i]!, true);
  out.set(outBuf.subarray(0, outLen));
  return out;
}

function blake2bLong(input: Uint8Array, outLen: number): Uint8Array {
  const payload = concatBytes(u32le(outLen), input);
  if (outLen <= 64) return blake2b(payload, outLen);
  const out = new Uint8Array(outLen);
  let v = blake2b(payload, 64);
  out.set(v.subarray(0, 32), 0);
  let written = 32;
  while (outLen - written > 64) {
    v = blake2b(v, 64);
    out.set(v.subarray(0, 32), written);
    written += 32;
  }
  const last = blake2b(v, outLen - written);
  out.set(last, written);
  return out;
}

// Argon2 BlaMka & G using 32-bit half-word arithmetic (avoids BigInt GC overhead inside tight memory loops).
function fBlaMka(vLo: Uint32Array, vHi: Uint32Array, a: number, b: number): void {
  const xLo = vLo[a]!;
  const xHi = vHi[a]!;
  const yLo = vLo[b]!;
  const yHi = vHi[b]!;
  // 32x32 -> 64 product of low 32 bits: lo = xLo * yLo
  const x0 = xLo & 0xffff;
  const x1 = xLo >>> 16;
  const y0 = yLo & 0xffff;
  const y1 = yLo >>> 16;
  const p00 = x0 * y0;
  const p01 = x0 * y1;
  const p10 = x1 * y0;
  const p11 = x1 * y1;
  const mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff);
  const prodLo = ((mid & 0xffff) << 16) | (p00 & 0xffff);
  const prodHi = (p11 + (p01 >>> 16) + (p10 >>> 16) + (mid >>> 16)) >>> 0;
  // 2 * prod
  const mulLo = (prodLo << 1) >>> 0;
  const mulHi = ((prodHi << 1) | (prodLo >>> 31)) >>> 0;
  // sum = x + y + 2*prod
  const s1 = xLo + yLo;
  const c1 = s1 > 0xffffffff ? 1 : 0;
  const s2 = (s1 >>> 0) + mulLo;
  const c2 = s2 > 0xffffffff ? 1 : 0;
  vLo[a] = s2 >>> 0;
  vHi[a] = (xHi + yHi + mulHi + c1 + c2) >>> 0;
}

function xorRotr(vLo: Uint32Array, vHi: Uint32Array, dst: number, src: number, bits: number): void {
  const lo = (vLo[dst]! ^ vLo[src]!) >>> 0;
  const hi = (vHi[dst]! ^ vHi[src]!) >>> 0;
  if (bits === 32) {
    vLo[dst] = hi;
    vHi[dst] = lo;
  } else if (bits === 24) {
    vLo[dst] = ((lo >>> 24) | (hi << 8)) >>> 0;
    vHi[dst] = ((hi >>> 24) | (lo << 8)) >>> 0;
  } else if (bits === 16) {
    vLo[dst] = ((lo >>> 16) | (hi << 16)) >>> 0;
    vHi[dst] = ((hi >>> 16) | (lo << 16)) >>> 0;
  } else {
    // bits === 63 -> rotl by 1
    vLo[dst] = ((lo << 1) | (hi >>> 31)) >>> 0;
    vHi[dst] = ((hi << 1) | (lo >>> 31)) >>> 0;
  }
}

function argonG(vLo: Uint32Array, vHi: Uint32Array, a: number, b: number, c: number, d: number): void {
  fBlaMka(vLo, vHi, a, b);
  xorRotr(vLo, vHi, d, a, 32);
  fBlaMka(vLo, vHi, c, d);
  xorRotr(vLo, vHi, b, c, 24);
  fBlaMka(vLo, vHi, a, b);
  xorRotr(vLo, vHi, d, a, 16);
  fBlaMka(vLo, vHi, c, d);
  xorRotr(vLo, vHi, b, c, 63);
}

function argonPermute(
  vLo: Uint32Array,
  vHi: Uint32Array,
  i0: number, i1: number, i2: number, i3: number,
  i4: number, i5: number, i6: number, i7: number,
  i8: number, i9: number, i10: number, i11: number,
  i12: number, i13: number, i14: number, i15: number,
): void {
  argonG(vLo, vHi, i0, i4, i8, i12);
  argonG(vLo, vHi, i1, i5, i9, i13);
  argonG(vLo, vHi, i2, i6, i10, i14);
  argonG(vLo, vHi, i3, i7, i11, i15);
  argonG(vLo, vHi, i0, i5, i10, i15);
  argonG(vLo, vHi, i1, i6, i11, i12);
  argonG(vLo, vHi, i2, i7, i8, i13);
  argonG(vLo, vHi, i3, i4, i9, i14);
}

/** RFC 9106 Argon2d (type=0) / Argon2id (type=2), version 0x13 (1.3). */
export function argon2(params: {
  type: 0 | 2;
  password: Uint8Array;
  salt: Uint8Array;
  memoryKiB: number;
  iterations: number;
  parallelism: number;
  hashLength: number;
  version?: number;
  secret?: Uint8Array;
  ad?: Uint8Array;
}): Uint8Array {
  const { type, password, salt, iterations, parallelism, hashLength } = params;
  const version = params.version ?? 0x13;
  const secret = params.secret ?? new Uint8Array(0);
  const ad = params.ad ?? new Uint8Array(0);
  if (
    iterations < 1 ||
    iterations > MAX_ARGON2_ITERATIONS ||
    parallelism < 1 ||
    parallelism > MAX_ARGON2_LANES ||
    params.memoryKiB < 8 * parallelism ||
    params.memoryKiB > MAX_ARGON2_MEMORY_KIB ||
    (version !== 0x10 && version !== 0x13)
  ) {
    throw new PassholdError('kdfUnsupported');
  }

  const segmentLength = Math.floor(params.memoryKiB / (4 * parallelism));
  const laneLength = segmentLength * 4;
  const totalBlocks = laneLength * parallelism;

  const h0 = blake2b(
    concatBytes(
      u32le(parallelism),
      u32le(hashLength),
      u32le(params.memoryKiB),
      u32le(iterations),
      u32le(version),
      u32le(type),
      u32le(password.length),
      password,
      u32le(salt.length),
      salt,
      u32le(secret.length),
      secret,
      u32le(ad.length),
      ad,
    ),
    64,
  );

  // Store every 1024-byte block as 128 low-32 words and 128 high-32 words.
  const memLo = new Uint32Array(totalBlocks * 128);
  const memHi = new Uint32Array(totalBlocks * 128);

  const loadBlock = (blockIndex: number, bytes: Uint8Array) => {
    const base = blockIndex * 128;
    for (let i = 0; i < 128; i++) {
      memLo[base + i] = readU32LE(bytes, i * 8);
      memHi[base + i] = readU32LE(bytes, i * 8 + 4);
    }
  };

  for (let lane = 0; lane < parallelism; lane++) {
    loadBlock(lane * laneLength, blake2bLong(concatBytes(h0, u32le(0), u32le(lane)), 1024));
    loadBlock(lane * laneLength + 1, blake2bLong(concatBytes(h0, u32le(1), u32le(lane)), 1024));
  }

  const rLo = new Uint32Array(128);
  const rHi = new Uint32Array(128);
  const zLo = new Uint32Array(128);
  const zHi = new Uint32Array(128);
  const addrInLo = new Uint32Array(128);
  const addrInHi = new Uint32Array(128);
  const addrLo = new Uint32Array(128);
  const addrHi = new Uint32Array(128);
  const zeroLo = new Uint32Array(128);
  const zeroHi = new Uint32Array(128);

  const compressBlocks = (
    xLo: Uint32Array,
    xOff: number,
    xHi: Uint32Array,
    yLo: Uint32Array,
    yOff: number,
    yHi: Uint32Array,
    outLo: Uint32Array,
    outOff: number,
    outHi: Uint32Array,
    xorOut: boolean,
  ) => {
    for (let i = 0; i < 128; i++) {
      rLo[i] = (xLo[xOff + i]! ^ yLo[yOff + i]!) >>> 0;
      rHi[i] = (xHi[xOff + i]! ^ yHi[yOff + i]!) >>> 0;
    }
    zLo.set(rLo);
    zHi.set(rHi);
    // 8 row permutations
    for (let r = 0; r < 8; r++) {
      const b = r * 16;
      argonPermute(zLo, zHi, b, b + 1, b + 2, b + 3, b + 4, b + 5, b + 6, b + 7, b + 8, b + 9, b + 10, b + 11, b + 12, b + 13, b + 14, b + 15);
    }
    // 8 column permutations
    for (let c = 0; c < 8; c++) {
      const b = c * 2;
      argonPermute(
        zLo,
        zHi,
        b, b + 1, b + 16, b + 17,
        b + 32, b + 33, b + 48, b + 49,
        b + 64, b + 65, b + 80, b + 81,
        b + 96, b + 97, b + 112, b + 113,
      );
    }
    if (xorOut) {
      for (let i = 0; i < 128; i++) {
        outLo[outOff + i] = (outLo[outOff + i]! ^ zLo[i]! ^ rLo[i]!) >>> 0;
        outHi[outOff + i] = (outHi[outOff + i]! ^ zHi[i]! ^ rHi[i]!) >>> 0;
      }
    } else {
      for (let i = 0; i < 128; i++) {
        outLo[outOff + i] = (zLo[i]! ^ rLo[i]!) >>> 0;
        outHi[outOff + i] = (zHi[i]! ^ rHi[i]!) >>> 0;
      }
    }
  };

  const nextAddresses = () => {
    addrInLo[6] = (addrInLo[6]! + 1) >>> 0;
    compressBlocks(zeroLo, 0, zeroHi, addrInLo, 0, addrInHi, addrLo, 0, addrHi, false);
    compressBlocks(zeroLo, 0, zeroHi, addrLo, 0, addrHi, addrLo, 0, addrHi, false);
  };

  for (let pass = 0; pass < iterations; pass++) {
    for (let slice = 0; slice < 4; slice++) {
      for (let lane = 0; lane < parallelism; lane++) {
        const dataIndependent = type === 2 && pass === 0 && slice < 2;
        if (dataIndependent) {
          addrInLo.fill(0);
          addrInHi.fill(0);
          addrInLo[0] = pass;
          addrInLo[1] = lane;
          addrInLo[2] = slice;
          addrInLo[3] = totalBlocks;
          addrInLo[4] = iterations;
          addrInLo[5] = type;
        }
        const startIndex = pass === 0 && slice === 0 ? 2 : 0;
        for (let idx = startIndex; idx < segmentLength; idx++) {
          const currOffset = slice * segmentLength + idx;
          const prevOffset = currOffset === 0 ? laneLength - 1 : currOffset - 1;
          const currBlock = lane * laneLength + currOffset;
          const prevBlock = lane * laneLength + prevOffset;

          let j1: number;
          let j2: number;
          if (dataIndependent) {
            if (idx % 128 === 0 || (idx === startIndex && idx > 0)) {
              // Ensure address block for index 0..127 is generated once at startIndex=2 or every 128
              if (addrInLo[6] === 0 || idx % 128 === 0) nextAddresses();
            }
            j1 = addrLo[idx % 128]!;
            j2 = addrHi[idx % 128]!;
          } else {
            j1 = memLo[prevBlock * 128]!;
            j2 = memHi[prevBlock * 128]!;
          }

          let refLane = j2 % parallelism;
          if (pass === 0 && slice === 0) refLane = lane;

          let refAreaSize: number;
          if (pass === 0) {
            if (slice === 0) refAreaSize = idx - 1;
            else if (refLane === lane) refAreaSize = slice * segmentLength + idx - 1;
            else refAreaSize = slice * segmentLength + (idx === 0 ? -1 : 0);
          } else {
            if (refLane === lane) refAreaSize = laneLength - segmentLength + idx - 1;
            else refAreaSize = laneLength - segmentLength + (idx === 0 ? -1 : 0);
          }

          // Map j1 into relative position per RFC 9106 §3.4.2
          const j1Big = BigInt(j1);
          const x = (j1Big * j1Big) >> 32n;
          const y = (BigInt(refAreaSize) * x) >> 32n;
          const relPos = refAreaSize - 1 - Number(y);

          const startPos = pass === 0 || slice === 3 ? 0 : (slice + 1) * segmentLength;
          const refIndex = (startPos + relPos) % laneLength;
          const refBlock = refLane * laneLength + refIndex;

          const xorOut = pass > 0 && version === 0x13;
          compressBlocks(memLo, prevBlock * 128, memHi, memLo, refBlock * 128, memHi, memLo, currBlock * 128, memHi, xorOut);
        }
      }
    }
  }

  // Final block C = XOR of last block of every lane
  const finalLo = new Uint32Array(128);
  const finalHi = new Uint32Array(128);
  for (let lane = 0; lane < parallelism; lane++) {
    const base = (lane * laneLength + laneLength - 1) * 128;
    for (let i = 0; i < 128; i++) {
      finalLo[i] = (finalLo[i]! ^ memLo[base + i]!) >>> 0;
      finalHi[i] = (finalHi[i]! ^ memHi[base + i]!) >>> 0;
    }
  }
  const finalBytes = new Uint8Array(1024);
  for (let i = 0; i < 128; i++) {
    writeU32LE(finalBytes, i * 8, finalLo[i]!);
    writeU32LE(finalBytes, i * 8 + 4, finalHi[i]!);
  }
  return blake2bLong(finalBytes, hashLength);
}

// --- Bounded gzip decompression ---

async function gunzip(data: Uint8Array, limit: number): Promise<Uint8Array> {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });
  const reader = source.pipeThrough(new DecompressionStream('gzip')).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) {
        await reader.cancel();
        throw new PassholdError('importTooLarge');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof PassholdError) throw error;
    throw new PassholdError('backupInvalid');
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

// --- VariantDictionary (KDBX 4 KDF parameters) ---

type VariantValue = Uint8Array | number | bigint | boolean | string;

function parseVariantDict(bytes: Uint8Array): Map<string, VariantValue> {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 2) throw new PassholdError('importUnknownFormat');
  let pos = 2; // version uint16
  const dec = new TextDecoder();
  const out = new Map<string, VariantValue>();
  while (pos < bytes.length) {
    const type = bytes[pos++]!;
    if (type === 0) break;
    if (pos + 4 > bytes.length) throw new PassholdError('importUnknownFormat');
    const nameLen = dv.getUint32(pos, true);
    pos += 4;
    if (pos + nameLen + 4 > bytes.length) throw new PassholdError('importUnknownFormat');
    const name = dec.decode(bytes.subarray(pos, pos + nameLen));
    pos += nameLen;
    const valLen = dv.getUint32(pos, true);
    pos += 4;
    if (pos + valLen > bytes.length) throw new PassholdError('importUnknownFormat');
    const slice = bytes.subarray(pos, pos + valLen);
    const vdv = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
    pos += valLen;
    switch (type) {
      case 0x04:
        out.set(name, vdv.getUint32(0, true));
        break;
      case 0x05:
        out.set(name, vdv.getBigUint64(0, true));
        break;
      case 0x08:
        out.set(name, slice[0] !== 0);
        break;
      case 0x0c:
        out.set(name, vdv.getInt32(0, true));
        break;
      case 0x0d:
        out.set(name, vdv.getBigInt64(0, true));
        break;
      case 0x18:
        out.set(name, dec.decode(slice));
        break;
      case 0x42:
        out.set(name, slice.slice());
        break;
      default:
        out.set(name, slice.slice());
    }
  }
  return out;
}

// --- Outer decryption (AES-256-CBC or ChaCha20) ---

async function decryptOuter(cipherHex: string, masterKey: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array): Promise<Uint8Array> {
  if (cipherHex === CIPHER_AES256) {
    if (iv.length !== 16) throw new PassholdError('importUnknownFormat');
    const key = await crypto.subtle.importKey('raw', masterKey as BufferSource, { name: 'AES-CBC' }, false, ['decrypt']);
    try {
      return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: iv as BufferSource }, key, ciphertext as BufferSource));
    } catch {
      throw new PassholdError('backupWrongPassword');
    }
  }
  if (cipherHex === CIPHER_CHACHA20) {
    if (iv.length !== 12) throw new PassholdError('importUnknownFormat');
    return createChaCha20(masterKey, iv, 0).xor(ciphertext);
  }
  throw new PassholdError('kdfUnsupported');
}

async function createInnerStream(streamId: number, streamKey: Uint8Array): Promise<StreamCipher | null> {
  if (streamId === 0) return null;
  if (streamId === 2) {
    const key = await sha256(streamKey);
    return createSalsa20(key, SALSA20_IV);
  }
  if (streamId === 3) {
    const hash = await sha512(streamKey);
    return createChaCha20(hash.subarray(0, 32), hash.subarray(32, 44), 0);
  }
  throw new PassholdError('kdfUnsupported');
}

// --- KDBX 3.1 and 4.x decryption to XML + inner stream cipher ---

async function decryptKdbxToXml(bytes: Uint8Array, password: string): Promise<{ xml: string; stream: StreamCipher | null }> {
  if (!isKdbx(bytes)) throw new PassholdError('importUnknownFormat');
  if (bytes.length > MAX_KDBX_BYTES) throw new PassholdError('importTooLarge');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const major = dv.getUint16(10, true);
  if (major !== 3 && major !== 4) throw new PassholdError('importUnknownFormat');

  const compositeKey = await sha256(await sha256(utf8(password)));
  const fields = new Map<number, Uint8Array>();
  let pos = 12;
  while (pos < bytes.length) {
    const id = bytes[pos++]!;
    const len = major === 3 ? dv.getUint16(pos, true) : dv.getUint32(pos, true);
    pos += major === 3 ? 2 : 4;
    if (pos + len > bytes.length) throw new PassholdError('importUnknownFormat');
    const data = bytes.subarray(pos, pos + len);
    pos += len;
    fields.set(id, data);
    if (id === 0) break;
  }
  const headerBytes = bytes.subarray(0, pos);
  const cipherId = fields.get(2);
  const compressionBytes = fields.get(3);
  const masterSeed = fields.get(4);
  const iv = fields.get(7);
  if (!cipherId || !compressionBytes || !masterSeed || !iv || compressionBytes.length < 4) {
    throw new PassholdError('importUnknownFormat');
  }
  const cipherHex = toHex(cipherId);
  const compressed = new DataView(compressionBytes.buffer, compressionBytes.byteOffset, 4).getUint32(0, true) === 1;

  if (major === 3) {
    const transformSeed = fields.get(5);
    const transformRoundsBytes = fields.get(6);
    const innerStreamKey = fields.get(8);
    const streamStartBytes = fields.get(9);
    const innerStreamIdBytes = fields.get(10);
    if (!transformSeed || !transformRoundsBytes || !streamStartBytes || transformRoundsBytes.length < 8) {
      throw new PassholdError('importUnknownFormat');
    }
    const rounds = Number(new DataView(transformRoundsBytes.buffer, transformRoundsBytes.byteOffset, 8).getBigUint64(0, true));
    const transformed = await aesKdf(compositeKey, transformSeed, rounds);
    const masterKey = await sha256(concatBytes(masterSeed, transformed));
    const plain = await decryptOuter(cipherHex, masterKey, iv, bytes.subarray(pos));
    if (plain.length < 32 || !constantEqual(plain.subarray(0, 32), streamStartBytes)) {
      throw new PassholdError('backupWrongPassword');
    }
    // Parse HashedBlockStream
    const blocks: Uint8Array[] = [];
    let bpos = 32;
    let total = 0;
    const pdv = new DataView(plain.buffer, plain.byteOffset, plain.byteLength);
    let expectedIndex = 0;
    while (bpos + 40 <= plain.length) {
      const idx = pdv.getUint32(bpos, true);
      if (idx !== expectedIndex++) throw new PassholdError('backupInvalid');
      const blockHash = plain.subarray(bpos + 4, bpos + 36);
      const blockSize = pdv.getUint32(bpos + 36, true);
      bpos += 40;
      if (blockSize === 0) break;
      if (bpos + blockSize > plain.length) throw new PassholdError('backupInvalid');
      const chunk = plain.subarray(bpos, bpos + blockSize);
      bpos += blockSize;
      if (!constantEqual(await sha256(chunk), blockHash)) throw new PassholdError('backupInvalid');
      total += blockSize;
      if (total > MAX_IMPORT_BYTES) throw new PassholdError('importTooLarge');
      blocks.push(chunk);
    }
    const payload = concatBytes(...blocks);
    const xmlBytes = compressed ? await gunzip(payload, MAX_IMPORT_BYTES) : payload;
    const streamId = innerStreamIdBytes && innerStreamIdBytes.length >= 4 ? new DataView(innerStreamIdBytes.buffer, innerStreamIdBytes.byteOffset, 4).getUint32(0, true) : 0;
    const stream = innerStreamKey ? await createInnerStream(streamId, innerStreamKey) : null;
    return { xml: new TextDecoder().decode(xmlBytes), stream };
  }

  // KDBX 4.x
  const kdfBytes = fields.get(11);
  if (!kdfBytes) throw new PassholdError('importUnknownFormat');
  const kdf = parseVariantDict(kdfBytes);
  const kdfUuid = kdf.get('$UUID');
  if (!(kdfUuid instanceof Uint8Array)) throw new PassholdError('kdfUnsupported');
  const kdfHex = toHex(kdfUuid);

  let transformed: Uint8Array;
  if (kdfHex === KDF_AES || kdfHex === KDF_AES_V3) {
    const seed = kdf.get('S');
    const rounds = kdf.get('R');
    if (!(seed instanceof Uint8Array) || (typeof rounds !== 'bigint' && typeof rounds !== 'number')) {
      throw new PassholdError('kdfUnsupported');
    }
    transformed = await aesKdf(compositeKey, seed, Number(rounds));
  } else if (kdfHex === KDF_ARGON2D || kdfHex === KDF_ARGON2ID) {
    const salt = kdf.get('S');
    const mem = kdf.get('M');
    const iter = kdf.get('I');
    const par = kdf.get('P');
    const ver = kdf.get('V');
    if (!(salt instanceof Uint8Array) || mem === undefined || iter === undefined || par === undefined) {
      throw new PassholdError('kdfUnsupported');
    }
    transformed = argon2({
      type: kdfHex === KDF_ARGON2D ? 0 : 2,
      password: compositeKey,
      salt,
      memoryKiB: Math.floor(Number(mem) / 1024),
      iterations: Number(iter),
      parallelism: Number(par),
      hashLength: 32,
      version: typeof ver === 'number' ? ver : 0x13,
    });
  } else {
    throw new PassholdError('kdfUnsupported');
  }

  if (pos + 64 > bytes.length) throw new PassholdError('importUnknownFormat');
  const headerHash = bytes.subarray(pos, pos + 32);
  const headerHmac = bytes.subarray(pos + 32, pos + 64);
  pos += 64;
  if (!constantEqual(await sha256(headerBytes), headerHash)) throw new PassholdError('backupInvalid');

  const masterKey = await sha256(concatBytes(masterSeed, transformed));
  const hmacKeyBase = await sha512(concatBytes(masterSeed, transformed, new Uint8Array([1])));
  const headerHmacKey = await sha512(concatBytes(u64le(0xffffffffffffffffn), hmacKeyBase));
  if (!constantEqual(await hmacSha256(headerHmacKey, headerBytes), headerHmac)) {
    throw new PassholdError('backupWrongPassword');
  }

  // Verify and collect HMAC Block Stream
  const encryptedBlocks: Uint8Array[] = [];
  let blockIndex = 0n;
  let totalEncrypted = 0;
  while (pos + 36 <= bytes.length) {
    const blockHmac = bytes.subarray(pos, pos + 32);
    const blockSize = dv.getUint32(pos + 32, true);
    pos += 36;
    if (pos + blockSize > bytes.length) throw new PassholdError('backupInvalid');
    const blockData = bytes.subarray(pos, pos + blockSize);
    pos += blockSize;
    const blockKey = await sha512(concatBytes(u64le(blockIndex), hmacKeyBase));
    const expectedHmac = await hmacSha256(blockKey, concatBytes(u64le(blockIndex), u32le(blockSize), blockData));
    if (!constantEqual(expectedHmac, blockHmac)) throw new PassholdError('backupInvalid');
    blockIndex += 1n;
    if (blockSize === 0) break;
    totalEncrypted += blockSize;
    if (totalEncrypted > MAX_KDBX_BYTES) throw new PassholdError('importTooLarge');
    encryptedBlocks.push(blockData);
  }

  const decrypted = await decryptOuter(cipherHex, masterKey, iv, concatBytes(...encryptedBlocks));
  const innerPayload = compressed ? await gunzip(decrypted, MAX_IMPORT_BYTES) : decrypted;

  // Parse KDBX 4 Inner Header
  const idv = new DataView(innerPayload.buffer, innerPayload.byteOffset, innerPayload.byteLength);
  let ipos = 0;
  let streamId = 0;
  let streamKey: Uint8Array | null = null;
  while (ipos < innerPayload.length) {
    const id = innerPayload[ipos++]!;
    if (ipos + 4 > innerPayload.length) throw new PassholdError('backupInvalid');
    const len = idv.getUint32(ipos, true);
    ipos += 4;
    if (ipos + len > innerPayload.length) throw new PassholdError('backupInvalid');
    const data = innerPayload.subarray(ipos, ipos + len);
    ipos += len;
    if (id === 0) break;
    if (id === 1 && len >= 4) streamId = new DataView(data.buffer, data.byteOffset, 4).getUint32(0, true);
    else if (id === 2) streamKey = data;
  }
  const stream = streamKey ? await createInnerStream(streamId, streamKey) : null;
  return { xml: new TextDecoder().decode(innerPayload.subarray(ipos)), stream };
}

// --- Zero-DOM Safe XML Parser for KeePass XML ---

interface XmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

function unescapeXml(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_, entity: string) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    if (entity.startsWith('#x')) return String.fromCodePoint(parseInt(entity.slice(2), 16));
    return String.fromCodePoint(parseInt(entity.slice(1), 10));
  });
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of raw.matchAll(/([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs[m[1]!] = unescapeXml(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

function parseXml(xml: string): XmlNode {
  const root: XmlNode = { tag: '#doc', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];
  let pos = 0;
  const len = xml.length;
  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) {
      stack[stack.length - 1]!.text += unescapeXml(xml.slice(pos));
      break;
    }
    if (lt > pos) {
      stack[stack.length - 1]!.text += unescapeXml(xml.slice(pos, lt));
    }
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      pos = end < 0 ? len : end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      const content = end < 0 ? xml.slice(lt + 9) : xml.slice(lt + 9, end);
      stack[stack.length - 1]!.text += content;
      pos = end < 0 ? len : end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      pos = end < 0 ? len : end + 2;
      continue;
    }
    const gt = xml.indexOf('>', lt + 1);
    if (gt < 0) break;
    const inner = xml.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!inner || inner.startsWith('!')) continue;
    if (inner.startsWith('/')) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const selfClosing = inner.endsWith('/');
    const body = selfClosing ? inner.slice(0, -1).trim() : inner;
    const sp = body.search(/\s/);
    const tag = sp < 0 ? body : body.slice(0, sp);
    const attrs = sp < 0 ? {} : parseAttrs(body.slice(sp + 1));
    const node: XmlNode = { tag, attrs, children: [], text: '' };
    stack[stack.length - 1]!.children.push(node);
    if (!selfClosing) stack.push(node);
  }
  return root;
}

const childOf = (node: XmlNode | undefined, tag: string) => node?.children.find((c) => c.tag === tag);
const childrenOf = (node: XmlNode | undefined, tag: string) => node?.children.filter((c) => c.tag === tag) ?? [];

/** Decrypts every `<Value Protected="True">` in document order (including History) so the stream cipher stays in sync. */
function unprotectInOrder(node: XmlNode, stream: StreamCipher | null, dec: TextDecoder): void {
  if (node.tag === 'Value' && /^true$/i.test(node.attrs.Protected ?? '') && node.text.trim()) {
    if (stream) {
      const raw = fromBase64(node.text.trim());
      node.text = dec.decode(stream.xor(raw));
    }
  }
  for (const child of node.children) unprotectInOrder(child, stream, dec);
}

const TOTP_FIELD = /^(otp|totp|totp seed|timeotp-secret.*)$/i;

/**
 * Imports a KeePass `.kdbx` (v3.1 or v4.x) database using its master password.
 * Skips Recycle Bin and entry History, preserves folder names, custom fields,
 * flags TOTP entries in `twoFactor`, and surfaces API key candidates.
 */
export async function importKdbx(
  bytes: Uint8Array,
  password: string,
  vault: Pick<VaultData, 'items' | 'wallet'> = { items: [], wallet: [] },
): Promise<ImportResult> {
  const { xml, stream } = await decryptKdbxToXml(bytes, password);
  const doc = parseXml(xml);
  const kp = childOf(doc, 'KeePassFile');
  const rootNode = childOf(kp, 'Root');
  const rootGroup = childOf(rootNode, 'Group');
  if (!kp || !rootGroup) throw new PassholdError('importUnknownFormat');

  // Decrypt all protected values strictly in XML document order before walking live entries.
  unprotectInOrder(kp, stream, new TextDecoder());

  const meta = childOf(kp, 'Meta');
  const recycleBinUuid = childOf(meta, 'RecycleBinUUID')?.text.trim() ?? '';
  const emptyUuid = 'AAAAAAAAAAAAAAAAAAAAAA==';

  const entries: { node: XmlNode; folder: string }[] = [];
  const walkGroup = (group: XmlNode, path: string[], depth: number) => {
    const uuid = childOf(group, 'UUID')?.text.trim() ?? '';
    const name = childOf(group, 'Name')?.text.trim() ?? '';
    if (depth > 0 && ((recycleBinUuid && recycleBinUuid !== emptyUuid && uuid === recycleBinUuid) || /^recycle bin$/i.test(name))) {
      return;
    }
    const nextPath = depth === 0 ? [] : name ? [...path, name] : path;
    const folder = nextPath.join('/');
    for (const entry of childrenOf(group, 'Entry')) {
      entries.push({ node: entry, folder });
      if (entries.length > MAX_IMPORT_ROWS) throw new PassholdError('importTooLarge');
    }
    for (const sub of childrenOf(group, 'Group')) walkGroup(sub, nextPath, depth + 1);
  };
  walkGroup(rootGroup, [], 0);
  if (!entries.length) throw new PassholdError('importEmpty');

  const into = collector(vault);
  for (const { node, folder } of entries) {
    let title = '';
    let username = '';
    let passwordVal = '';
    let rawUrl = '';
    let notes = '';
    let hasTotp = false;
    const fields: CustomField[] = [];

    for (const strNode of childrenOf(node, 'String')) {
      const k = childOf(strNode, 'Key')?.text ?? '';
      const vNode = childOf(strNode, 'Value');
      const v = vNode?.text ?? '';
      const hidden = /^true$/i.test(vNode?.attrs.Protected ?? '');
      if (k === 'Title') title = v;
      else if (k === 'UserName') username = v;
      else if (k === 'Password') passwordVal = v;
      else if (k === 'URL') rawUrl = v;
      else if (k === 'Notes') notes = v;
      else if (TOTP_FIELD.test(k.trim())) {
        if (v.trim()) hasTotp = true;
      } else if (k.trim() && v) {
        fields.push({ name: k.trim(), value: v, hidden });
      }
    }

    if (hasTotp) into.twoFactor();
    const urls = rawUrl
      .split(/\s+/)
      .map(normaliseUrl)
      .filter((u): u is string => u !== null);
    const hosts = urls.map((u) => new URL(u).host);
    const held = !passwordVal ? keyField(fields) : null;
    const asKey =
      passwordVal && serviceOfKey(passwordVal, username)
        ? { key: passwordVal, rest: fields }
        : held
          ? { key: held.value, rest: fields.filter((f) => f !== held) }
          : null;

    if (!username && !passwordVal) {
      const words = [rawUrl.trim(), notes].filter(Boolean).join('\n');
      const at = into.keep(fields.length || words ? { kind: 'note', title, text: words, fields } : null, title, words, folder);
      if (asKey) into.offerKey('wallet', at, apiKeyFrom({ title, key: asKey.key, hosts, notes, folder, fields: asKey.rest }));
    } else {
      const at = into.login({ title, username, password: passwordVal, urls, notes, folder, fields });
      if (asKey) into.offerKey('login', at, apiKeyFrom({ title, key: asKey.key, keyId: username, hosts, notes, folder, fields: asKey.rest }));
    }
  }
  return into.done('keepass');
}
