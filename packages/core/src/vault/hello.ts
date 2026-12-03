/**
 * Unlocking Passhold for desktop with Windows Hello (docs/security.md,
 * Passhold for desktop).
 *
 * A key Windows Hello makes for Passhold, in the TPM where the computer has
 * one, signs a challenge bound to the vault's id. The signature is the same
 * every time — RSA's PKCS #1 v1.5 has no randomness in it — and comes only
 * after Windows Hello: a face, a finger, or its PIN. HKDF under the label
 * below turns it into the 32 bytes that stand where a passkey's PRF answer
 * stands (`vault/device.ts`), which wrap the data key as the device's copy
 * does. Nothing on disk opens without the signature, and the signature is
 * made only by that computer's Windows Hello.
 *
 * The label is frozen (test/hello.test.ts holds it to a vector made once):
 * changing it would leave every copy of the key sealed under it unopenable.
 */
import { PassholdError } from '../errors.js';
import { utf8 } from '../util/bytes.js';

/** Frozen, before anything was sealed under it. */
export const DESKTOP_HELLO_LABEL = 'passhold:v1:desktop-hello';

/** What Windows Hello is asked to sign for a vault: its id, under the label, so a signature for one vault opens no other. */
export function helloChallenge(vaultId: string): Uint8Array {
  return utf8(`${DESKTOP_HELLO_LABEL}:challenge:${vaultId}`);
}

/** The 32 bytes a Windows Hello signature over `helloChallenge(vaultId)` stands for, bound to the vault's id. */
export async function helloSecret(signature: Uint8Array, vaultId: string): Promise<Uint8Array> {
  // Less than a 1024-bit key's signature is nothing Windows Hello makes.
  if (signature.length < 128) throw new PassholdError('deviceKeyWrong');
  const material = await crypto.subtle.importKey('raw', signature as BufferSource, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32) as BufferSource, info: utf8(`${DESKTOP_HELLO_LABEL}:${vaultId}`) as BufferSource },
    material,
    256,
  );
  return new Uint8Array(bits);
}
