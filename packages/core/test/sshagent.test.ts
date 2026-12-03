/**
 * The SSH agent's protocol, shared by the command line and the desktop app
 * (src/sshagent.ts), and Ed25519 where WebCrypto refuses (src/crypto/ed25519.ts).
 * What is checked against is Node's own crypto, not Passhold's.
 */
import { createPublicKey, generateKeyPairSync, randomBytes, sign as nodeSign, verify as nodeVerify, type KeyObject } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_FAILURE,
  AGENT_IDENTITIES_ANSWER,
  AGENT_MAX_MESSAGE,
  AGENT_SIGN_RESPONSE,
  AGENT_SUCCESS,
  AgentConnection,
  agentFrame,
  describeSign,
  ed25519Key,
  ed25519Verify,
  fromBase64,
  generateSshKey,
  SshReader,
  sshSigner,
  SshWriter,
  takeAgentFrames,
  verifySshSignature,
  type AgentSide,
  type SignAsk,
} from '@passhold/core';

const b64url = (text: string) => new Uint8Array(Buffer.from(text, 'base64url'));

/** A key pair of Node's, as its seed and public key. */
function nodeEd25519(): { seed: Uint8Array; publicKey: Uint8Array; key: KeyObject; pub: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const jwk = privateKey.export({ format: 'jwk' });
  return { seed: b64url(jwk.d!), publicKey: b64url(jwk.x!), key: privateKey, pub: publicKey };
}

afterEach(() => vi.restoreAllMocks());

describe('Ed25519 where WebCrypto refuses', () => {
  it('signs the same 64 bytes with the bundled one as WebCrypto does, and Node takes both', async () => {
    for (let round = 0; round < 8; round++) {
      const { seed, publicKey, pub } = nodeEd25519();
      const data = randomBytes(round * 37 + 1);
      const native = (await ed25519Key(seed, publicKey))!;
      const bundled = (await ed25519Key(seed, publicKey, { webCrypto: false }))!;
      const a = await native.sign(data);
      const b = await bundled.sign(data);
      expect(Buffer.from(b)).toEqual(Buffer.from(a));
      expect(native.fallbacks).toBe(0);
      expect(bundled.fallbacks).toBe(1);
      expect(nodeVerify(null, data, pub, b)).toBe(true);
    }
  });

  it('signs with the bundled one when WebCrypto throws, as WebKitGTK’s worker did, and the signature still holds', async () => {
    const { seed, publicKey, pub } = nodeEd25519();
    const key = (await ed25519Key(seed, publicKey))!;
    const data = randomBytes(100);
    const expected = await key.sign(data);
    const real = crypto.subtle.sign.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'sign').mockImplementation(async (algorithm, signing, signed) => {
      if ((algorithm as { name?: string }).name === 'Ed25519') throw new DOMException('The operation failed', 'OperationError');
      return real(algorithm, signing, signed);
    });
    const signed = await key.sign(data);
    expect(key.fallbacks).toBe(1);
    expect(Buffer.from(signed)).toEqual(Buffer.from(expected));
    expect(nodeVerify(null, data, pub, signed)).toBe(true);
  });

  it('refuses a seed that makes another public key than the one it is listed with', async () => {
    const one = nodeEd25519();
    const other = nodeEd25519();
    expect(await ed25519Key(one.seed, other.publicKey)).toBeNull();
    expect(await ed25519Key(one.seed.subarray(0, 31), one.publicKey)).toBeNull();
  });

  it('verifies with the bundled one when WebCrypto throws, and a changed byte fails either way', async () => {
    const { key, publicKey } = nodeEd25519();
    const data = randomBytes(64);
    const signature = new Uint8Array(nodeSign(null, data, key));
    expect(await ed25519Verify(publicKey, data, signature)).toBe(true);
    vi.spyOn(crypto.subtle, 'importKey').mockRejectedValue(new DOMException('no', 'NotSupportedError'));
    expect(await ed25519Verify(publicKey, data, signature)).toBe(true);
    signature[10] ^= 1;
    expect(await ed25519Verify(publicKey, data, signature)).toBe(false);
  });

  it('makes a new SSH key with the bundled one when WebCrypto will not, which then signs as Node checks', async () => {
    vi.spyOn(crypto.subtle, 'generateKey').mockRejectedValue(new DOMException('no', 'OperationError'));
    const made = await generateSshKey('fallback');
    vi.restoreAllMocks();
    const signer = await sshSigner(made.privateKey);
    expect(signer.status).toBe('ready');
    if (signer.status !== 'ready') return;
    const data = randomBytes(50);
    const reader = new SshReader(await signer.signer.sign(data));
    expect(Buffer.from(reader.string()).toString()).toBe('ssh-ed25519');
    const raw = reader.string();
    const blob = new SshReader(signer.signer.blob);
    blob.string();
    const pub = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(blob.string()).toString('base64url') }, format: 'jwk' });
    expect(nodeVerify(null, data, pub, raw)).toBe(true);
  });
});

/** A side that lists one key and signs with it when `allow` says so, remembering what it was asked. */
function sideFor(allow: (ask: SignAsk) => boolean) {
  const asked: SignAsk[] = [];
  const blob = new SshWriter().string('ssh-ed25519').string(new Uint8Array(32).fill(7)).done();
  const side: AgentSide = {
    identities: async () => [{ blob, comment: 'deploy key' }],
    sign: async (ask) => {
      asked.push(ask);
      return allow(ask) ? new SshWriter().string('ssh-ed25519').string(new Uint8Array(64).fill(1)).done() : null;
    },
  };
  return { side, asked, blob };
}

const signRequest = (blob: Uint8Array, data: Uint8Array, flags = 0) => new SshWriter().byte(13).string(blob).string(data).uint32(flags).done();

/** A session-bind, as ssh sends one: the host's key, the session's id, the host's signature over it, and whether it is a forwarding. */
function bindRequest(hostKey: Uint8Array, sessionId: Uint8Array, signature: Uint8Array, forwarding: boolean) {
  return new SshWriter().byte(27).string('session-bind@openssh.com').string(hostKey).string(sessionId).string(signature).byte(forwarding ? 1 : 0).done();
}

/** A host's Ed25519 key and its signature over a session, as sshd makes them. */
function hostEd25519(sessionId: Uint8Array) {
  const { key, publicKey } = nodeEd25519();
  return {
    blob: new SshWriter().string('ssh-ed25519').string(publicKey).done(),
    signature: new SshWriter().string('ssh-ed25519').string(new Uint8Array(nodeSign(null, sessionId, key))).done(),
  };
}

describe('the agent’s protocol', () => {
  it('lists the side’s keys, and signs only what the side says yes to', async () => {
    let yes = true;
    const { side, asked, blob } = sideFor(() => yes);
    const connection = new AgentConnection(side);
    const list = new SshReader(await connection.answer(new Uint8Array([11])));
    expect(list.byte()).toBe(AGENT_IDENTITIES_ANSWER);
    expect(list.uint32()).toBe(1);
    expect(Buffer.from(list.string())).toEqual(Buffer.from(blob));
    expect(Buffer.from(list.string()).toString()).toBe('deploy key');

    const data = new SshWriter().string(new Uint8Array(32)).byte(50).string('git').string('ssh-connection').string('publickey').done();
    const signed = await connection.answer(signRequest(blob, data, 4));
    expect(signed[0]).toBe(AGENT_SIGN_RESPONSE);
    expect(asked[0]).toMatchObject({ what: 'sign in as "git"', flags: 4, forwarded: false, binds: [] });
    yes = false;
    expect(Array.from(await connection.answer(signRequest(blob, data)))).toEqual([AGENT_FAILURE]);
  });

  it('refuses adding, removing and locking keys, other extensions, and what does not read as a request', async () => {
    const { side, asked } = sideFor(() => true);
    const connection = new AgentConnection(side);
    for (const message of [
      new SshWriter().byte(17).string('ssh-ed25519').done(), // add
      new Uint8Array([18]), // remove one
      new Uint8Array([19]), // remove all
      new SshWriter().byte(22).string('passphrase').done(), // lock
      new SshWriter().byte(27).string('query').done(),
      new Uint8Array([13, 0, 0]), // a sign request cut short
      new Uint8Array([]),
    ]) {
      expect(Array.from(await connection.answer(message))).toEqual([AGENT_FAILURE]);
    }
    expect(asked).toEqual([]);
  });

  it('takes a bind a host proved, and a forwarded connection is said to be one, with its host', async () => {
    const { side, asked, blob } = sideFor(() => true);
    const sessionId = randomBytes(32);
    const host = hostEd25519(sessionId);
    const connection = new AgentConnection(side);
    expect(Array.from(await connection.answer(bindRequest(host.blob, sessionId, host.signature, true)))).toEqual([AGENT_SUCCESS]);
    await connection.answer(signRequest(blob, randomBytes(20)));
    expect(asked[0]!.forwarded).toBe(true);
    expect(asked[0]!.binds).toHaveLength(1);
    expect(asked[0]!.binds[0]!.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);

    // A connection bound for a sign-in on this computer is not forwarded, and is bound no further.
    const local = new AgentConnection(side);
    expect(Array.from(await local.answer(bindRequest(host.blob, sessionId, host.signature, false)))).toEqual([AGENT_SUCCESS]);
    expect(local.forwarded).toBe(false);
    expect(Array.from(await local.answer(bindRequest(host.blob, sessionId, host.signature, true)))).toEqual([AGENT_FAILURE]);
    expect(local.forwarded).toBe(true);
  });

  it('refuses a bind the host did not sign, and asks everything after it as forwarded', async () => {
    const { side, asked, blob } = sideFor(() => true);
    const sessionId = randomBytes(32);
    const host = hostEd25519(sessionId);
    const connection = new AgentConnection(side);
    // Signed over another session: whoever sent it holds no session with that host.
    expect(Array.from(await connection.answer(bindRequest(host.blob, randomBytes(32), host.signature, false)))).toEqual([AGENT_FAILURE]);
    expect(connection.binds).toEqual([]);
    await connection.answer(signRequest(blob, randomBytes(20)));
    expect(asked[0]!.forwarded).toBe(true);
  });

  it('checks a host’s ECDSA and RSA signatures as OpenSSH writes them, and refuses SHA-1', async () => {
    const data = randomBytes(32);
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ecJwk = ec.publicKey.export({ format: 'jwk' });
    const point = new Uint8Array([4, ...b64url(ecJwk.x!), ...b64url(ecJwk.y!)]);
    const ecBlob = new SshWriter().string('ecdsa-sha2-nistp256').string('nistp256').string(point).done();
    const raw = nodeSign('sha256', data, { key: ec.privateKey, dsaEncoding: 'ieee-p1363' });
    const ecSig = new SshWriter().string('ecdsa-sha2-nistp256').string(new SshWriter().mpint(raw.subarray(0, 32)).mpint(raw.subarray(32)).done()).done();
    expect(await verifySshSignature(ecBlob, data, ecSig)).toBe(true);
    expect(await verifySshSignature(ecBlob, randomBytes(32), ecSig)).toBe(false);

    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaJwk = rsa.publicKey.export({ format: 'jwk' });
    const rsaBlob = new SshWriter().string('ssh-rsa').mpint(b64url(rsaJwk.e!)).mpint(b64url(rsaJwk.n!)).done();
    for (const [name, hash] of [['rsa-sha2-256', 'sha256'], ['rsa-sha2-512', 'sha512']] as const) {
      const sig = new SshWriter().string(name).string(new Uint8Array(nodeSign(hash, data, rsa.privateKey))).done();
      expect(await verifySshSignature(rsaBlob, data, sig)).toBe(true);
    }
    const sha1 = new SshWriter().string('ssh-rsa').string(new Uint8Array(nodeSign('sha1', data, rsa.privateKey))).done();
    expect(await verifySshSignature(rsaBlob, data, sha1)).toBe(false);
  });

  it('reads frames as they arrive, in pieces or several at once, and refuses one longer than any agent’s', () => {
    const one = agentFrame(new Uint8Array([11]));
    const two = agentFrame(new Uint8Array([13, 1, 2, 3]));
    const joined = new Uint8Array([...one, ...two]);
    expect(takeAgentFrames(joined.subarray(0, 3))).toEqual({ messages: [], rest: joined.subarray(0, 3) });
    const read = takeAgentFrames(joined.subarray(0, 7))!;
    expect(read.messages.map((message) => Array.from(message))).toEqual([[11]]);
    expect(Array.from(read.rest)).toEqual(Array.from(joined.subarray(5, 7)));
    expect(takeAgentFrames(joined)!.messages).toHaveLength(2);
    expect(takeAgentFrames(new SshWriter().uint32(AGENT_MAX_MESSAGE + 1).done())).toBeNull();
  });

  it('says what is signed in words, with nothing a dialog would act on', () => {
    const sshsig = new Uint8Array([...Buffer.from('SSHSIG'), ...new SshWriter().string('git\u001b[31m').done()]);
    expect(describeSign(sshsig)).toBe('sign for "git [31m"');
    expect(describeSign(fromBase64('AAAA'))).toBe('sign');
  });
});
