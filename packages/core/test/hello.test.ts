import { hkdfSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DESKTOP_HELLO_LABEL, generateDataKey, helloChallenge, helloSecret, openWithDevice, sealWithDevice, exportDataKey } from '../src/index.js';

/** A signature as Windows Hello's RSA key would hand one back: 256 bytes, here a pattern, so the vector can be made again by anyone. */
const SIGNATURE = new Uint8Array(256).map((_, index) => (index * 7 + 3) & 0xff);
const VAULT = 'vault-fixture-0001';
/** Made once by this code, before anything was sealed under the label, and never again. */
const FROZEN = '10e599a00730f6dbfea6cdc7c0dad17d6f40b16b14db0bf90b407fc9dfc4d446';

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

describe('Windows Hello’s copy of the key (passhold:v1:desktop-hello)', () => {
  it('draws the same 32 bytes it drew when the label was frozen', async () => {
    expect(DESKTOP_HELLO_LABEL).toBe('passhold:v1:desktop-hello');
    expect(hex(await helloSecret(SIGNATURE, VAULT))).toBe(FROZEN);
  });

  it('is plain HKDF-SHA-256 under the label and the vault’s id, as Node’s own crypto draws it', async () => {
    const node = new Uint8Array(hkdfSync('sha256', SIGNATURE, new Uint8Array(32), `passhold:v1:desktop-hello:${VAULT}`, 32));
    expect(hex(await helloSecret(SIGNATURE, VAULT))).toBe(hex(node));
  });

  it('asks Windows Hello to sign a challenge naming the vault, so one vault’s signature is not another’s', () => {
    expect(new TextDecoder().decode(helloChallenge(VAULT))).toBe('passhold:v1:desktop-hello:challenge:vault-fixture-0001');
    expect(hex(helloChallenge('another'))).not.toBe(hex(helloChallenge(VAULT)));
  });

  it('opens the data key with the signature it was sealed with, and with no other signature or vault', async () => {
    const dataKey = await generateDataKey();
    const sealed = await sealWithDevice(dataKey, await helloSecret(SIGNATURE, VAULT), VAULT, { credentialId: 'aGVsbG8=', salt: '' });
    const opened = await openWithDevice(sealed, await helloSecret(SIGNATURE, VAULT), VAULT);
    expect(await exportDataKey(opened)).toBe(await exportDataKey(dataKey));

    const other = SIGNATURE.slice();
    other[0] ^= 1;
    await expect(openWithDevice(sealed, await helloSecret(other, VAULT), VAULT)).rejects.toThrow();
    await expect(openWithDevice(sealed, await helloSecret(SIGNATURE, 'another-vault'), 'another-vault')).rejects.toThrow();
  });

  it('refuses what no Windows Hello key would sign with: a few bytes', async () => {
    await expect(helloSecret(new Uint8Array(32), VAULT)).rejects.toThrow();
  });
});
