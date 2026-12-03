/**
 * `passhold unlock` through Passhold for desktop (src/app.ts), against the
 * account's own server from the kit and an app played here at its door: what
 * the terminal sends, what it takes, and what it refuses. The app's own side —
 * who may ask, its owner's yes, the lock that takes the unlock away — is
 * checked in the app (apps/desktop/scripts/probe.ts).
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { dirname } from 'node:path';
import { createAccount, startRegistration, type SealedBox } from '@keyrook/account';
import { afterAll, describe, expect, it } from 'vitest';
import { generateDataKey, newPairingKeys, PRODUCT, wrapKeyForPairing } from '@passhold/core';
import { appDoor } from '../src/app.js';
import { contents, DEVICE, forgetHomes, KIT, PASSWORD, server, terminal } from './kit.js';

afterAll(forgetHomes);

interface Asked {
  v: number;
  ask: string;
  accountId: string;
  email: string;
  minutes: number;
  session: string;
  publicKey: string;
}

/** An app at the door, answering each question as `answer` says: what it was asked is kept. */
async function door(path: string, answer: (asked: Asked) => Promise<unknown>) {
  const asked: Asked[] = [];
  let connections = 0;
  if (process.platform !== 'win32') {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    rmSync(path, { force: true });
  }
  const listening: Server = createServer((socket) => {
    connections++;
    let read = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      read = Buffer.concat([read, chunk]);
      if (read.length < 4 || read.length < 4 + read.readUInt32BE(0)) return;
      const question = JSON.parse(read.subarray(4, 4 + read.readUInt32BE(0)).toString('utf8')) as Asked;
      asked.push(question);
      void answer(question).then((reply) => {
        const body = Buffer.from(JSON.stringify(reply));
        const length = Buffer.alloc(4);
        length.writeUInt32BE(body.length);
        socket.end(Buffer.concat([length, body]));
      });
    });
    socket.on('error', () => undefined);
  });
  await new Promise<void>((done) => listening.listen(path, done));
  return { asked, connections: () => connections, close: () => new Promise<void>((done) => listening.close(() => done())) };
}

describe.skipIf(!existsSync(KIT))('passhold unlock, through Passhold for desktop', { timeout: 60_000 }, () => {
  async function alice() {
    const kit = await server();
    const email = `app-${Math.random().toString(36).slice(2)}@example.test`;
    await startRegistration('', email, kit.browser);
    const made = await createAccount({ baseUrl: '', fetcher: kit.browser }, { email, code: kit.running.codeFor(email)!, password: PASSWORD, product: PRODUCT, ...DEVICE });
    await kit.send(made.session, made.productKey.key, await contents());
    const shell = terminal(`app-${Math.random().toString(36).slice(2)}`, kit.from);
    // On Windows the door is a pipe named for the user: a name of this test's own.
    shell.env.USERNAME = `passhold-test-${process.pid}-${Math.random().toString(36).slice(2)}`;
    expect((await shell.passhold(['login', '--email', email], [PASSWORD])).code).toBe(0);
    return { ...kit, ...shell, made, email };
  }

  /** What the app hands: Passhold's key, wrapped for the key the terminal sent, under an id of the app's own. */
  const hand = (accountId: string, key: CryptoKey, expiresAt = Date.now() + 15 * 60_000) => async (asked: Asked) => {
    const approver = await newPairingKeys();
    const id = `desktop:${Math.random().toString(36).slice(2)}`;
    const wrap: SealedBox = await wrapKeyForPairing(accountId, key, approver, id, asked.publicKey);
    return { v: 1, unlocked: { id, approverKey: approver.publicKey, wrap, expiresAt } };
  };

  it('asks the app first, takes the key it hands once it opens Passhold’s pin, and keeps it until the time the app gave', async () => {
    const { env, home, passhold, unlock, made, email } = await alice();
    const expiresAt = Date.now() + 15 * 60_000;
    const app = await door(appDoor(env), hand(made.productKey.accountId, made.productKey.key, expiresAt));
    try {
      const opened = await unlock([], []);
      expect(opened.code).toBe(0);
      // No password asked for: the app answered.
      expect(opened.err).not.toMatch(/password/i);
      expect(app.asked).toEqual([{ v: 1, ask: 'unlock', accountId: made.productKey.accountId, email, minutes: 15, session: `${home}/session.json`.replace(/\//g, process.platform === 'win32' ? '\\' : '/'), publicKey: expect.any(String) }]);
      expect(JSON.parse(readFileSync(`${home}/session.json`, 'utf8')).expiresAt).toBe(expiresAt);
      expect((await passhold(['get', 'Bank', '--field', 'password'])).out).toBe('bank-Secret-2!\n');
    } finally {
      await app.close();
    }
  });

  it('refuses a key that does not open Passhold’s pin, and an unlock longer than asked for, and keeps nothing', async () => {
    const { env, home, unlock, made } = await alice();
    const other = await generateDataKey();
    let app = await door(appDoor(env), hand(made.productKey.accountId, other));
    try {
      const refused = await unlock([], []);
      expect(refused.code).toBe(1);
      expect(refused.err).toMatch(/not Passhold’s on this account/);
      expect(existsSync(`${home}/session.json`)).toBe(false);
    } finally {
      await app.close();
    }
    app = await door(appDoor(env), hand(made.productKey.accountId, made.productKey.key, Date.now() + 60 * 60_000));
    try {
      const longer = await unlock([], []);
      expect(longer.code).toBe(1);
      expect(longer.err).toMatch(/longer than was asked for/);
      expect(existsSync(`${home}/session.json`)).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('asks for the password when the app will not hand a key to this program, and stops when its owner says no', async () => {
    const { env, unlock } = await alice();
    let app = await door(appDoor(env), async () => ({ v: 1, refused: 'notSigned', say: 'This is not Passhold’s own signed program: type the password.' }));
    try {
      const fell = await unlock([], [PASSWORD]);
      expect(fell.code).toBe(0);
      expect(fell.err).toMatch(/not Passhold’s own signed program[\s\S]*Account password:/);
    } finally {
      await app.close();
    }
    app = await door(appDoor(env), async () => ({ v: 1, refused: 'refused', say: 'Refused in Passhold.' }));
    try {
      const no = await unlock([], [PASSWORD]);
      expect(no.code).toBe(1);
      expect(no.err).toMatch(/Refused in Passhold/);
      expect(no.err).not.toMatch(/Account password:/);
    } finally {
      await app.close();
    }
  });

  it('asks nothing of the app with --no-app; and passhold approve never takes an unlock from it', async () => {
    const { env, unlock, passhold, made } = await alice();
    const app = await door(appDoor(env), hand(made.productKey.accountId, made.productKey.key));
    try {
      expect((await unlock(['--no-app'], [PASSWORD])).code).toBe(0);
      expect(app.connections()).toBe(0);
      // A terminal, the password typed there: approve unlocks for itself, whatever the app would hand.
      await passhold(['approve'], [PASSWORD, ''], '', { isTTY: true, line: async () => 'n' });
      expect(app.connections()).toBe(0);
    } finally {
      await app.close();
    }
  });
});
