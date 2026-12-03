/**
 * What D0 asks of each system's web view:
 * the WebCrypto Passhold seals, opens and signs with, run through Passhold's
 * own code where it has it, in the window and in a worker alike.
 */
import { ed25519Key, ed25519Verify, generateDataKey, generateSshKey, newEd25519, openJson, sealJson, sshSigner, utf8 } from '@passhold/core';

export interface Check {
  name: string;
  ok: boolean;
  ms: number;
  /** Why it failed, as the web view said it. */
  error?: string;
}

async function timed(name: string, run: () => Promise<void>): Promise<Check> {
  const started = performance.now();
  try {
    await run();
    return { name, ok: true, ms: Math.round(performance.now() - started) };
  } catch (error) {
    return { name, ok: false, ms: Math.round(performance.now() - started), error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

function must(condition: boolean, what: string): void {
  if (!condition) throw new Error(what);
}

const subtle = () => globalThis.crypto.subtle;

/** Every check, in order; none stops the others. */
export async function cryptoChecks(): Promise<Check[]> {
  return [
    await timed('AES-256-GCM, as the vault is sealed', async () => {
      const key = await generateDataKey();
      const box = await sealJson(key, { probe: 1 }, utf8('passhold.probe'));
      const back = await openJson<{ probe: number }>(key, box, utf8('passhold.probe'));
      must(back.probe === 1, 'opened as something else');
    }),
    await timed('PBKDF2-SHA-256, 600,000 rounds, as a password is', async () => {
      const material = await subtle().importKey('raw', utf8('Correct-Horse-Battery-9!') as BufferSource, 'PBKDF2', false, ['deriveBits']);
      const bits = await subtle().deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new Uint8Array(16) as BufferSource, iterations: 600_000 }, material, 256);
      must(bits.byteLength === 32, 'not 32 bytes');
    }),
    await timed('HKDF-SHA-256, as keys are drawn from keys', async () => {
      const material = await subtle().importKey('raw', crypto.getRandomValues(new Uint8Array(32)) as BufferSource, 'HKDF', false, ['deriveKey']);
      await subtle().deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32) as BufferSource, info: utf8('passhold:v1:probe') as BufferSource }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    }),
    await timed('ECDH P-256, as the account’s boxes are sealed', async () => {
      const a = (await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])) as CryptoKeyPair;
      const b = (await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])) as CryptoKeyPair;
      const one = new Uint8Array(await subtle().deriveBits({ name: 'ECDH', public: b.publicKey }, a.privateKey, 256));
      const two = new Uint8Array(await subtle().deriveBits({ name: 'ECDH', public: a.publicKey }, b.privateKey, 256));
      must(one.every((byte, index) => byte === two[index]), 'the two sides disagree');
    }),
    await timed('ECDSA P-256, as a website’s passkey signs', async () => {
      const pair = (await subtle().generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])) as CryptoKeyPair;
      const data = utf8('passhold') as BufferSource;
      const signature = await subtle().sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, data);
      must(await subtle().verify({ name: 'ECDSA', hash: 'SHA-256' }, pair.publicKey, signature, data), 'the signature does not verify');
    }),
    // WebCrypto's own Ed25519, said and never failed on: WebKitGTK's worker refused it now and then (D0).
    await timed('Ed25519, WebCrypto alone: made, signed with and checked 20 times', async () => {
      const pair = (await subtle().generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
      for (let round = 0; round < 20; round++) {
        const data = utf8(`passhold ${round}`);
        const signature = await subtle().sign({ name: 'Ed25519' }, pair.privateKey, data);
        must(await subtle().verify({ name: 'Ed25519' }, pair.publicKey, signature, data), 'the signature does not verify');
      }
    }),
    // What the SSH agent signs with (D2): WebCrypto where it will, the bundled Ed25519 where it refuses; every signature checked.
    await timed('Ed25519, as the SSH agent signs: 50 signatures, each checked', async () => {
      const made = await generateSshKey('probe');
      const signer = await sshSigner(made.privateKey);
      must(signer.status === 'ready', `the key is ${signer.status}`);
      if (signer.status !== 'ready') return;
      const publicKey = signer.signer.blob.subarray(signer.signer.blob.length - 32);
      for (let round = 0; round < 50; round++) {
        const data = utf8(`passhold agent ${round}`);
        const signed = await signer.signer.sign(data, 0);
        must(await ed25519Verify(publicKey, data, signed.subarray(signed.length - 64)), `signature ${round} does not verify`);
      }
    }),
    await timed('Ed25519, the bundled one alone, as where WebCrypto refuses', async () => {
      const { seed, publicKey } = await newEd25519();
      const key = await ed25519Key(seed, publicKey, { webCrypto: false });
      must(key !== null, 'no key');
      const data = utf8('passhold bundled');
      must(await ed25519Verify(key!.publicKey, data, await key!.sign(data)), 'the signature does not verify');
    }),
  ];
}
