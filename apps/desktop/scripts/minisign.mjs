/**
 * Reads a signature Tauri's updater will take, the way the app checks it
 * (tauri-plugin-updater's `verify_signature`), with Node's own crypto: so a
 * release goes out only with signatures the owner's public key opens, for the
 * very file and version they are announced for. Tauri writes minisign's
 * format, each file base64 once more:
 *
 *   public key   "untrusted comment: …" / base64("Ed" ‖ key id ‖ 32-byte Ed25519 key)
 *   signature    "untrusted comment: …" / base64("ED" ‖ key id ‖ 64-byte signature of BLAKE2b-512(file))
 *                "trusted comment: timestamp:…\tfile:…\tversion:…" / base64(64-byte signature of signature ‖ comment)
 *
 * "Ed" in place of "ED" signs the file itself, not its hash: minisign's older
 * form, which the app takes too.
 */
import { createHash, createPublicKey, verify } from 'node:crypto';

const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex');

/** The two lines inside one of Tauri's base64 files. */
function lines(text) {
  const decoded = Buffer.from(String(text).trim(), 'base64').toString('utf8');
  return decoded.split('\n').map((line) => line.replace(/\r$/, ''));
}

/** A minisign Ed25519 public key, as `tauri signer generate` writes it into its .pub file. */
export function publicKey(pub) {
  const raw = Buffer.from(lines(pub)[1] ?? '', 'base64');
  if (raw.length !== 42 || raw.subarray(0, 2).toString('latin1') !== 'Ed') throw new Error('That is not a minisign Ed25519 public key.');
  return { id: raw.subarray(2, 10), key: createPublicKey({ key: Buffer.concat([ED25519_SPKI, raw.subarray(10)]), format: 'der', type: 'spki' }) };
}

/**
 * Checks `signature` (a .sig file's text) over `data` with `pub`, then the
 * trusted comment it carries, and returns that comment's fields. With `expect`,
 * each field named must say exactly that: `version` as the updater compares it
 * (`requireSignedVersion`), `file` as the file is published.
 */
export function checkSignature(pub, data, signature, expect = {}) {
  const { id, key } = publicKey(pub);
  const [, sig, trustedLine, global] = lines(signature);
  const raw = Buffer.from(sig ?? '', 'base64');
  if (raw.length !== 74) throw new Error('That is not a minisign signature.');
  if (!raw.subarray(2, 10).equals(id)) throw new Error('Signed with another key than the one the app trusts.');
  const algorithm = raw.subarray(0, 2).toString('latin1');
  const message = algorithm === 'ED' ? createHash('blake2b512').update(data).digest() : algorithm === 'Ed' ? data : null;
  if (!message) throw new Error(`A signature of a kind the app does not take (${algorithm}).`);
  const bytes = raw.subarray(10);
  if (!verify(null, message, key, bytes)) throw new Error('The signature does not match the file.');
  if (!trustedLine?.startsWith('trusted comment: ')) throw new Error('The signature carries no trusted comment.');
  const trusted = trustedLine.slice('trusted comment: '.length);
  // The comment counts only once its own signature holds: before that it is anyone's word.
  if (!verify(null, Buffer.concat([bytes, Buffer.from(trusted, 'utf8')]), key, Buffer.from(global ?? '', 'base64'))) {
    throw new Error('The trusted comment is not signed by that key.');
  }
  const fields = Object.fromEntries(
    trusted.split('\t').flatMap((field) => {
      const at = field.indexOf(':');
      return at > 0 ? [[field.slice(0, at), field.slice(at + 1)]] : [];
    }),
  );
  for (const [name, value] of Object.entries(expect)) {
    if (fields[name] !== value) throw new Error(`Signed for ${name} "${fields[name] ?? 'none'}", not "${value}".`);
  }
  return fields;
}
