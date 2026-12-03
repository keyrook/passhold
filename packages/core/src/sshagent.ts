/**
 * The SSH agent's protocol (draft-miller-ssh-agent, and OpenSSH's
 * PROTOCOL.agent for `session-bind@openssh.com`), shared by `passhold
 * ssh-agent` (apps/cli/src/agent.ts) and Passhold for desktop's agent
 * (apps/desktop/src/agent.ts): reading a request, saying in words what it
 * asks (`describeSign`), and answering it. Where the frames come from — the
 * command line's socket in Node, the app's in Rust — is each one's own; what
 * a frame means is decided here, once.
 *
 * An agent built on it lists and signs, nothing else: a key is never handed
 * out, a key added with `ssh-add` is refused, and so are locking it with a
 * passphrase and removing keys, so what it signs with is always what the
 * vaults hold. Whether to sign is the side's own question (`AgentSide`).
 */
import { ed25519Verify } from './crypto/ed25519.js';
import { SshReader, SshWriter } from './ssh.js';
import { fromUtf8, toBase64, toBase64url } from './util/bytes.js';

export const AGENT_FAILURE = 5;
export const AGENT_SUCCESS = 6;
export const AGENT_REQUEST_IDENTITIES = 11;
export const AGENT_IDENTITIES_ANSWER = 12;
export const AGENT_SIGN_REQUEST = 13;
export const AGENT_SIGN_RESPONSE = 14;
export const AGENT_EXTENSION = 27;
/** OpenSSH's own ceiling on a message: anything longer is not one of theirs. */
export const AGENT_MAX_MESSAGE = 256 * 1024;
/** As many hops as OpenSSH's agent keeps for one connection. */
const MAX_BINDS = 16;

const FAILURE = new Uint8Array([AGENT_FAILURE]);
const SUCCESS = new Uint8Array([AGENT_SUCCESS]);

/** One request, read. Anything else an agent may be asked is `other`, and refused. */
export type AgentRequest =
  | { kind: 'identities' }
  | { kind: 'sign'; blob: Uint8Array; data: Uint8Array; flags: number }
  | { kind: 'bind'; hostKey: Uint8Array; sessionId: Uint8Array; signature: Uint8Array; forwarding: boolean }
  | { kind: 'other' };

export function readAgentRequest(message: Uint8Array): AgentRequest {
  if (!message.length) return { kind: 'other' };
  const reader = new SshReader(message.subarray(1));
  try {
    switch (message[0]) {
      case AGENT_REQUEST_IDENTITIES:
        return { kind: 'identities' };
      case AGENT_SIGN_REQUEST: {
        const blob = reader.string().slice();
        const data = reader.string().slice();
        const flags = reader.uint32();
        return { kind: 'sign', blob, data, flags };
      }
      case AGENT_EXTENSION: {
        if (fromUtf8(reader.string()) !== 'session-bind@openssh.com') return { kind: 'other' };
        const hostKey = reader.string().slice();
        const sessionId = reader.string().slice();
        const signature = reader.string().slice();
        const forwarding = reader.byte() !== 0;
        return { kind: 'bind', hostKey, sessionId, signature, forwarding };
      }
    }
  } catch {
    // Cut short or overlong: no request.
  }
  return { kind: 'other' };
}

/** Nothing a dialog or a terminal would act on, and not too much of it. */
export const printable = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, 80);

/** What one request asks to have signed, in words: a sign-in, as whom, or what `ssh-keygen -Y sign` signs for. */
export function describeSign(data: Uint8Array): string {
  try {
    if (fromUtf8(data.subarray(0, 6)) === 'SSHSIG') {
      const reader = new SshReader(data.subarray(6));
      return `sign for "${printable(fromUtf8(reader.string()))}"`;
    }
    const reader = new SshReader(data);
    reader.string();
    // SSH_MSG_USERAUTH_REQUEST: a sign-in to a server.
    if (reader.byte() !== 50) return 'sign';
    const user = printable(fromUtf8(reader.string()));
    reader.string();
    const method = fromUtf8(reader.string());
    return method.startsWith('publickey') ? `sign in as "${user}"` : 'sign';
  } catch {
    return 'sign';
  }
}

/** A key's fingerprint, as `ssh-keygen -l` prints it. */
export async function sshFingerprint(blob: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', blob as BufferSource));
  return `SHA256:${toBase64(digest).replace(/=+$/, '')}`;
}

/** One hop a connection was bound to, by OpenSSH: a host's key, proven by its signature over the session. */
export interface AgentBind {
  hostKey: Uint8Array;
  fingerprint: string;
  /** Bound as the hop a forwarded agent was forwarded to, rather than one this connection signs in to. */
  forwarding: boolean;
}

/** A key the agent lists: its public key, as the protocol names it, and its comment. */
export interface AgentKey {
  blob: Uint8Array;
  comment: string;
}

/** A request to sign, as a side is asked it. */
export interface SignAsk {
  blob: Uint8Array;
  data: Uint8Array;
  flags: number;
  /** What it signs, in words (`describeSign`). */
  what: string;
  /** The hops OpenSSH bound the connection to, in order. */
  binds: AgentBind[];
  /**
   * Whether the request came through an agent forwarded to another host, or
   * claimed hops it could not prove: asked each time, wherever "until lock"
   * was said (docs/security.md, Passhold for desktop).
   */
  forwarded: boolean;
}

/** What an agent built on this answers with: its keys now, and a signature, or null to refuse. */
export interface AgentSide {
  identities(): Promise<AgentKey[]>;
  sign(ask: SignAsk): Promise<Uint8Array | null>;
}

/**
 * One connection to the agent: what OpenSSH told it of the hops (session
 * binds), and its answers, one request at a time as the caller hands them.
 */
export class AgentConnection {
  readonly binds: AgentBind[] = [];
  /** A bind it could not prove, or one after the connection was bound for a sign-in: everything after is asked as forwarded. */
  private doubted = false;

  constructor(private readonly side: AgentSide) {}

  get forwarded(): boolean {
    return this.doubted || this.binds.some((bind) => bind.forwarding);
  }

  /** The answer to one message, never a throw: what fails is a failure. */
  async answer(message: Uint8Array): Promise<Uint8Array> {
    try {
      const request = readAgentRequest(message);
      switch (request.kind) {
        case 'identities': {
          const keys = await this.side.identities();
          const writer = new SshWriter().byte(AGENT_IDENTITIES_ANSWER).uint32(keys.length);
          for (const { blob, comment } of keys) writer.string(blob).string(comment);
          return writer.done();
        }
        case 'sign': {
          const signature = await this.side.sign({ ...request, what: describeSign(request.data), binds: [...this.binds], forwarded: this.forwarded });
          return signature ? new SshWriter().byte(AGENT_SIGN_RESPONSE).string(signature).done() : FAILURE;
        }
        case 'bind': {
          // As OpenSSH's agent: once bound for a sign-in, a connection is bound no further, and only so many hops are kept.
          if (this.binds.length >= MAX_BINDS || this.binds.some((bind) => !bind.forwarding) || !(await verifySshSignature(request.hostKey, request.sessionId, request.signature))) {
            this.doubted = true;
            return FAILURE;
          }
          this.binds.push({ hostKey: request.hostKey, fingerprint: await sshFingerprint(request.hostKey), forwarding: request.forwarding });
          return SUCCESS;
        }
        default:
          // Adding, removing, locking, other extensions: the agent holds what the vaults hold, and nothing else.
          return FAILURE;
      }
    } catch {
      return FAILURE;
    }
  }
}

/** Each whole message in what was read so far, and what is left over: `null` once a frame says it is longer than any agent's. */
export function takeAgentFrames(buffered: Uint8Array): { messages: Uint8Array[]; rest: Uint8Array } | null {
  const messages: Uint8Array[] = [];
  let at = 0;
  for (;;) {
    if (buffered.length - at < 4) break;
    const length = ((buffered[at]! << 24) | (buffered[at + 1]! << 16) | (buffered[at + 2]! << 8) | buffered[at + 3]!) >>> 0;
    if (length > AGENT_MAX_MESSAGE) return null;
    if (buffered.length - at < 4 + length) break;
    messages.push(buffered.slice(at + 4, at + 4 + length));
    at += 4 + length;
  }
  return { messages, rest: buffered.slice(at) };
}

/** A message as it goes on the wire: its length, then itself. */
export const agentFrame = (payload: Uint8Array): Uint8Array => new SshWriter().uint32(payload.length).bytes(payload).done();

// --- a host's signature over the session, as a bind carries it ----------------------------

const CURVES: Record<string, { named: string; size: number; hash: string }> = {
  'ecdsa-sha2-nistp256': { named: 'P-256', size: 32, hash: 'SHA-256' },
  'ecdsa-sha2-nistp384': { named: 'P-384', size: 48, hash: 'SHA-384' },
  'ecdsa-sha2-nistp521': { named: 'P-521', size: 66, hash: 'SHA-512' },
};
const RSA_HASHES: Record<string, string> = { 'rsa-sha2-256': 'SHA-256', 'rsa-sha2-512': 'SHA-512' };

/** An mpint as exactly `size` bytes, or null when it does not fit. */
function fixed(value: Uint8Array, size: number): Uint8Array | null {
  let at = 0;
  while (at < value.length && value[at] === 0) at++;
  const bare = value.subarray(at);
  if (bare.length > size) return null;
  const out = new Uint8Array(size);
  out.set(bare, size - bare.length);
  return out;
}

const unsigned = (value: Uint8Array) => {
  let at = 0;
  while (at < value.length - 1 && value[at] === 0) at++;
  return value.subarray(at);
};

/**
 * Whether `signature` (as SSH writes one: its algorithm, then the signature)
 * is the key `blob`'s over `data`. Ed25519, ECDSA on the NIST curves, and RSA
 * with SHA-2; the old SHA-1 `ssh-rsa` is not taken.
 */
export async function verifySshSignature(blob: Uint8Array, data: Uint8Array, signature: Uint8Array): Promise<boolean> {
  try {
    const key = new SshReader(blob);
    const type = fromUtf8(key.string());
    const sig = new SshReader(signature);
    const algorithm = fromUtf8(sig.string());
    const raw = sig.string();
    if (type === 'ssh-ed25519') {
      return algorithm === type && ed25519Verify(key.string(), data, raw);
    }
    const curve = CURVES[type];
    if (curve) {
      if (algorithm !== type) return false;
      key.string();
      const point = key.string();
      const rs = new SshReader(raw);
      const [r, s] = [fixed(rs.string(), curve.size), fixed(rs.string(), curve.size)];
      if (!r || !s || point.length !== 1 + 2 * curve.size || point[0] !== 4) return false;
      const jwk = { kty: 'EC', crv: curve.named, x: toBase64url(point.subarray(1, 1 + curve.size)), y: toBase64url(point.subarray(1 + curve.size)) };
      const verify = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: curve.named }, false, ['verify']);
      const joined = new Uint8Array(2 * curve.size);
      joined.set(r);
      joined.set(s, curve.size);
      return crypto.subtle.verify({ name: 'ECDSA', hash: curve.hash }, verify, joined as BufferSource, data as BufferSource);
    }
    const hash = RSA_HASHES[algorithm];
    if (type === 'ssh-rsa' && hash) {
      const e = unsigned(key.string());
      const n = unsigned(key.string());
      const verify = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: toBase64url(n), e: toBase64url(e) }, { name: 'RSASSA-PKCS1-v1_5', hash }, false, ['verify']);
      return crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, verify, raw as BufferSource, data as BufferSource);
    }
    return false;
  } catch {
    return false;
  }
}
