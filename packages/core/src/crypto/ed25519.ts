/**
 * Ed25519, signed by WebCrypto where it will and by a JavaScript one bundled
 * with Passhold where it refuses (@noble/ed25519, audited, no dependencies).
 *
 * Why both: WebKitGTK 2.52's WebCrypto refused Ed25519 in a worker now and
 * then (`OperationError`, one run in four, between making a key and signing
 * with it), and the desktop app's SSH agent
 * signs in a worker. Signing in the
 * app's Rust would put the private key outside the worker that holds the
 * vault, which the design keeps from it. Ed25519 is deterministic: both give
 * the same 64 bytes for the same key and data, so which one signed never
 * shows.
 *
 * Only the hash is WebCrypto's in the bundled one (SHA-512, which every web
 * view does). It is not constant-time, as nothing written in JavaScript can
 * promise to be: a program timing it would have to run beside it, on the
 * same computer, as the same person, which can read the worker's memory
 * anyway (docs/security.md, Passhold for desktop).
 */
import { getPublicKeyAsync, signAsync, verifyAsync } from '@noble/ed25519';
import { toBase64url } from '../util/bytes.js';

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, index) => byte === b[index]);

export interface Ed25519Key {
  readonly publicKey: Uint8Array;
  sign(data: Uint8Array): Promise<Uint8Array>;
  /** How many signatures the bundled Ed25519 made because WebCrypto refused: said by the desktop app's checks. */
  readonly fallbacks: number;
}

/**
 * A key to sign with, from its 32-byte seed and the public key it must make.
 * Refused (`null`) when the seed makes another public key: what is listed and
 * what signs are then one key. `webCrypto: false` signs with the bundled one
 * alone, for the tests that hold the two to the same bytes.
 */
export async function ed25519Key(seed: Uint8Array, publicKey: Uint8Array, options: { webCrypto?: boolean } = {}): Promise<Ed25519Key | null> {
  if (seed.length !== 32 || publicKey.length !== 32) return null;
  const secret = seed.slice();
  if (!same(await getPublicKeyAsync(secret), publicKey)) return null;
  let native: CryptoKey | null = null;
  if (options.webCrypto !== false) {
    try {
      native = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', d: toBase64url(secret), x: toBase64url(publicKey) }, { name: 'Ed25519' }, false, ['sign']);
    } catch {
      native = null;
    }
  }
  let fallbacks = 0;
  return {
    publicKey: publicKey.slice(),
    get fallbacks() {
      return fallbacks;
    },
    async sign(data: Uint8Array): Promise<Uint8Array> {
      if (native) {
        try {
          return new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, native, data as BufferSource));
        } catch {
          // Refused this once, as WebKitGTK's worker did: the bundled one signs the same bytes.
        }
      }
      fallbacks++;
      return signAsync(data, secret);
    },
  };
}

/** Whether `signature` is `publicKey`'s over `data`: WebCrypto where it answers, the bundled one where it throws. */
export async function ed25519Verify(publicKey: Uint8Array, data: Uint8Array, signature: Uint8Array): Promise<boolean> {
  if (publicKey.length !== 32 || signature.length !== 64) return false;
  try {
    const key = await crypto.subtle.importKey('raw', publicKey as BufferSource, { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, signature as BufferSource, data as BufferSource);
  } catch {
    try {
      return await verifyAsync(signature, data, publicKey);
    } catch {
      return false;
    }
  }
}

/** A new key's seed and public key, WebCrypto's where it makes one, else drawn here and made by the bundled one. */
export async function newEd25519(): Promise<{ seed: Uint8Array; publicKey: Uint8Array }> {
  try {
    const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    // PKCS#8 for Ed25519 is a fixed header and then the 32-byte seed.
    const seed = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).slice(-32);
    return { seed, publicKey };
  } catch {
    const seed = crypto.getRandomValues(new Uint8Array(32));
    return { seed, publicKey: await getPublicKeyAsync(seed) };
  }
}
