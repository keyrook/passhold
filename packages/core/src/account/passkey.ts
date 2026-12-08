/**
 * Passhold's key in the account under a passkey, for a new computer to open
 * with a touch.
 *
 * An account made with Google or GitHub has no password, so a new browser
 * otherwise waits for one already in to let it in, or for the recovery key.
 * A passkey kept by Google Password Manager is on every Chrome its owner signs
 * in to, and its PRF answer is a secret only it can give: Passhold's key,
 * wrapped under that answer, is stored in the account as a record of
 * Passhold's own kind. Keyrook's server holds the wrap and cannot open it; a
 * new browser signed in with Google asks the passkey, and is in.
 *
 * The salt the passkey answers for is fixed and public: the passkey's own
 * secret is what makes the answer, and a fixed salt is what lets a computer
 * that has never seen this account ask for it.
 */
import { PassholdError } from '../errors.js';
import { fromBase64, toBase64, utf8 } from '../util/bytes.js';
import type { SealedBox } from '../crypto/aead.js';
import type { RemoteRecord } from './sync.js';

export const PASSKEY_KIND = 'passhold.passkey';
const KEY_INFO = 'passhold:v1:account-passkey';
const PREFIX = 'passkey:';

/** What the account's passkey is asked to answer for, wherever it is asked. */
export async function accountPasskeySalt(): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(KEY_INFO) as BufferSource));
}

const base64url = (bytes: Uint8Array) => toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromBase64url = (text: string) => fromBase64(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));

/** One record per passkey, named by its credential, so asking again replaces it. */
export function passkeyRecordId(credentialId: string): string {
  return PREFIX + base64url(fromBase64(credentialId));
}

/** The credential a record is for, to ask the authenticator for it; null for anything else. */
export function passkeyOfRecord(id: string): string | null {
  if (!id.startsWith(PREFIX)) return null;
  try {
    const raw = fromBase64url(id.slice(PREFIX.length));
    return raw.length > 0 ? toBase64(raw) : null;
  } catch {
    return null;
  }
}

async function wrappingKey(prf: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', prf as BufferSource, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0) as BufferSource, info: utf8(KEY_INFO) as BufferSource },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['wrapKey', 'unwrapKey'],
  );
}

/** Bound to its record: a wrap moved under another credential's name does not open. */
const params = (iv: Uint8Array, recordId: string): AesGcmParams => ({
  name: 'AES-GCM',
  iv: iv as BufferSource,
  tagLength: 128,
  additionalData: utf8(`passhold.passkey:v1:${recordId}`) as BufferSource,
});

export async function wrapForPasskey(productKey: CryptoKey, prf: Uint8Array, recordId: string): Promise<SealedBox> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const wrapped = await crypto.subtle.wrapKey('raw', productKey, await wrappingKey(prf), params(iv, recordId));
  return { iv: toBase64(iv), ct: toBase64(new Uint8Array(wrapped)) };
}

export async function openWithPasskey(box: SealedBox, prf: Uint8Array, recordId: string): Promise<CryptoKey> {
  try {
    return await crypto.subtle.unwrapKey(
      'raw',
      fromBase64(box.ct) as BufferSource,
      await wrappingKey(prf),
      params(fromBase64(box.iv), recordId),
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt'],
    );
  } catch {
    throw new PassholdError('passkeyWrong');
  }
}

/** Minimal sync surface needed to tombstone stale Passhold passkey records after a key change. */
export interface PasskeyRecordStore {
  pull(since: number): Promise<{ records: RemoteRecord[]; serverRev: number; hasMore: boolean }>;
  push(records: RemoteRecord[], since: number): Promise<{ accepted: { id: string; rev: number }[]; conflicts: RemoteRecord[] }>;
}

/** Result of one tombstone pass over stale `passhold.passkey` records. */
export interface ClearPasskeyResult {
  done: boolean;
  /** Next `serverRev` cursor to resume from when `done` is false; never skips uncleared records. */
  nextSince: number;
}

/** Reads the account's current server revision in a single empty pull. */
export async function serverRevision(store: Pick<PasskeyRecordStore, 'pull'>): Promise<number> {
  const answer = await store.pull(Number.MAX_SAFE_INTEGER);
  return answer.serverRev;
}

const CLEAR_PASSKEY_BATCH = 100;

/**
 * Deletes every live `passhold.passkey` record on the server written at or
 * before `before`, resuming from `since` across pages so very large accounts
 * finish without restarting from zero. Pushes in batches of at most 100
 * records to stay below the server push limit. Records written strictly after
 * `before` (including conflicts returned by the server) belong to the new key
 * and are left untouched.
 */
export async function clearPasskeyRecords(
  store: PasskeyRecordStore,
  deviceId: string,
  options: { before: number; since?: number },
): Promise<ClearPasskeyResult> {
  const before = options.before;
  const startSince = Math.max(0, options.since ?? 0);
  if (before <= 0 || startSince >= before) return { done: true, nextSince: before };

  const live = new Map<string, { rev: number; serverRev: number }>();
  let cursor = startSince;
  let reachedEnd = false;
  for (let page = 0; page < 40; page++) {
    const answer = await store.pull(cursor);
    for (const record of answer.records) {
      if (record.serverRev > before) continue;
      if (record.kind !== PASSKEY_KIND) continue;
      if (record.deleted || !record.box) live.delete(record.id);
      else live.set(record.id, { rev: record.rev, serverRev: record.serverRev });
    }
    cursor = Math.max(cursor, answer.serverRev);
    if (!answer.hasMore || answer.serverRev >= before) {
      reachedEnd = true;
      break;
    }
  }
  if (live.size === 0) return { done: reachedEnd, nextSince: cursor };

  let pending = new Map(live);
  for (let tries = 0; tries < 3 && pending.size > 0; tries++) {
    const entries = [...pending.entries()];
    const next = new Map<string, { rev: number; serverRev: number }>();
    for (let at = 0; at < entries.length; at += CLEAR_PASSKEY_BATCH) {
      const slice = entries.slice(at, at + CLEAR_PASSKEY_BATCH);
      const batch: RemoteRecord[] = slice.map(([id, info]) => ({
        id,
        kind: PASSKEY_KIND,
        serverRev: 0,
        rev: info.rev + 1,
        deleted: true,
        updatedAt: Date.now(),
        deviceId,
        box: null,
      }));
      const answer = await store.push(batch, cursor);
      const accepted = new Set(answer.accepted.map((entry) => entry.id));
      const conflicted = new Set(answer.conflicts.map((entry) => entry.id));
      for (const conflict of answer.conflicts) {
        // Leave alone any record written strictly after `before`: another device enrolled it under the new key.
        if (conflict.kind === PASSKEY_KIND && !conflict.deleted && conflict.box && conflict.serverRev <= before) {
          next.set(conflict.id, { rev: conflict.rev, serverRev: conflict.serverRev });
        }
      }
      for (const [id, info] of slice) {
        if (!accepted.has(id) && !conflicted.has(id)) {
          next.set(id, info);
        }
      }
    }
    pending = next;
  }

  if (pending.size === 0) return { done: reachedEnd, nextSince: cursor };
  const earliestUncleared = Math.min(...[...pending.values()].map((info) => info.serverRev));
  return { done: false, nextSince: Math.max(startSince, earliestUncleared - 1) };
}
