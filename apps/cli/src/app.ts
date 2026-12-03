/**
 * Passhold for desktop, asked first: `passhold unlock` asks the app, where one
 * runs signed in to the same account, to hand this terminal Passhold's key.
 * Its owner says yes in
 * the app, with Windows Hello where it opens the vault there; the key comes
 * wrapped for a key pair drawn here for this one asking, as a Passhold
 * browser wraps it at a pairing, and is taken only if it opens Passhold's pin
 * on the account (`Account.unlockWithApp`). Then it is kept as any unlock is.
 *
 * The app checks who asks by the system's word, never by what is sent: on a
 * Mac and on Windows it hands a key only to Passhold's own program, signed by
 * Keyrook; the npm package runs inside Node, signed by Node's makers, and
 * unlocks with the password as before. On Linux it cannot tell, and says so
 * in its question. It hands the key for this program's usual minutes at
 * most, and takes the unlock away again at its own every lock.
 *
 * The door is a socket in this program's own folder, beside the SSH agent's
 * (`app.sock`), or on Windows a named pipe for this user alone. Nothing there,
 * and the password is asked as before.
 */
import { createConnection } from 'node:net';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import type { SealedBox } from '@keyrook/account';
import { newPairingKeys, openPairedKey } from '@passhold/core';
import { homeOf } from './store.js';

/** The largest answer the app gives: a wrapped key and a few words. */
const MAX_ANSWER = 64 * 1024;
/** How long the person has to answer in the app: a minute there, and a little more for the way back. */
const ANSWER_MS = 75_000;
/** How long to wait for a door that is there to take the question. */
const CONNECT_MS = 2_000;

/** Where the app listens for this program: beside the SSH agent's socket, or the pipe named for this user. */
export function appDoor(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return `\\\\.\\pipe\\passhold-app-${env.USERNAME || userInfo().username}`;
  return join(homeOf(env), 'app.sock');
}

/** Why the app handed nothing: each but `refused` leaves the password to ask. */
export type AppRefusal = 'notSigned' | 'otherAccount' | 'locked' | 'plan' | 'refused' | 'broken';

export type AppAnswer =
  /** No app listening: the password, as before. */
  | { status: 'none' }
  | { status: 'refused'; why: AppRefusal; said: string }
  | { status: 'handed'; key: CryptoKey; expiresAt: number };

export interface AppAsk {
  accountId: string;
  email: string;
  minutes: number;
  /** Where this unlock will be kept: the app takes it away again at its every lock. */
  session: string;
}

const WHY: ReadonlySet<string> = new Set<AppRefusal>(['notSigned', 'otherAccount', 'locked', 'plan', 'refused']);

/** One question at the app's door, and its answer: a frame each way, its length and then JSON. */
async function exchange(door: string, question: unknown): Promise<unknown | null> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(door);
    let read = Buffer.alloc(0);
    let connected = false;
    let settled = false;
    const settle = (done: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(giveUp);
      socket.destroy();
      done();
    };
    // A door that takes no connection in time is no door: the password, as before.
    const giveUp = setTimeout(() => settle(() => (connected ? reject(new Error('Passhold did not answer in time.')) : resolve(null))), CONNECT_MS);
    socket.once('connect', () => {
      connected = true;
      clearTimeout(giveUp);
      socket.setTimeout(ANSWER_MS, () => settle(() => reject(new Error('Passhold did not answer in time.'))));
      const body = Buffer.from(JSON.stringify(question));
      const length = Buffer.alloc(4);
      length.writeUInt32BE(body.length);
      socket.write(Buffer.concat([length, body]));
    });
    socket.on('data', (chunk: Buffer) => {
      read = Buffer.concat([read, chunk]);
      if (read.length < 4) return;
      const length = read.readUInt32BE(0);
      if (length > MAX_ANSWER) return settle(() => reject(new Error('Passhold answered with more than an unlock.')));
      if (read.length < 4 + length) return;
      settle(() => {
        try {
          resolve(JSON.parse(read.subarray(4, 4 + length).toString('utf8')));
        } catch {
          reject(new Error('Passhold answered with something that is not an answer.'));
        }
      });
    });
    // Nothing listening there, before a connection: no app, or none for this folder.
    socket.once('error', (error: NodeJS.ErrnoException) => settle(() => (connected ? reject(error) : resolve(null))));
    socket.once('close', () => settle(() => (connected ? reject(new Error('Passhold closed the door without an answer.')) : resolve(null))));
  });
}

/**
 * Asks the app for Passhold's key. Its answer is read as input: a wrap that
 * does not open under this asking's own key, for this account, is refused
 * here, and the caller still checks the key against Passhold's pin.
 */
export async function askTheApp(env: NodeJS.ProcessEnv, ask: AppAsk, platform: NodeJS.Platform = process.platform): Promise<AppAnswer> {
  const keys = await newPairingKeys();
  let answer: unknown;
  try {
    answer = await exchange(appDoor(env, platform), { v: 1, ask: 'unlock', accountId: ask.accountId, email: ask.email, minutes: ask.minutes, session: ask.session, publicKey: keys.publicKey });
  } catch (error) {
    return { status: 'refused', why: 'broken', said: error instanceof Error ? error.message : String(error) };
  }
  if (answer === null) return { status: 'none' };
  const given = answer as { refused?: unknown; say?: unknown; unlocked?: { id?: unknown; approverKey?: unknown; wrap?: unknown; expiresAt?: unknown } };
  if (typeof given.refused === 'string') {
    const why = WHY.has(given.refused) ? (given.refused as AppRefusal) : 'broken';
    return { status: 'refused', why, said: typeof given.say === 'string' ? given.say.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, 300) : 'Passhold did not unlock this terminal.' };
  }
  const handed = given.unlocked;
  if (!handed || typeof handed.id !== 'string' || !handed.id.startsWith('desktop:') || typeof handed.approverKey !== 'string' || typeof handed.expiresAt !== 'number' || !handed.wrap) {
    return { status: 'refused', why: 'broken', said: 'Passhold answered with something that is not an unlock.' };
  }
  try {
    const key = await openPairedKey(ask.accountId, keys, handed.id, handed.approverKey, handed.wrap as SealedBox);
    return { status: 'handed', key, expiresAt: handed.expiresAt };
  } catch {
    return { status: 'refused', why: 'broken', said: 'What Passhold handed does not open for this terminal. Nothing was taken.' };
  }
}

/** The unlock file the app will take away at its every lock. */
export const sessionFile = (env: NodeJS.ProcessEnv) => join(homeOf(env), 'session.json');
