/**
 * What the web vault's worker holds, where, and for how long, each held
 * against a server or a family member that would bend it:
 *
 * - an item is looked for in the place its screen shows, never in another
 *   that holds the same id;
 * - a proof of the account's password is derived only with the account's own
 *   parameters, never the cheaper ones a server asks for;
 * - a sitting ends twelve hours after its sign-in, whatever the server says.
 *
 * The lines that need the account's server run only where the kit is.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createAccount, HttpSyncAdapter, namedClient, startRegistration, type Fetcher, type ProductKey, type Tokens } from '@keyrook/account';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addLogin, emptyData, planPush, PRODUCT, recordsKey, toBase64, type FamilyLink, type FamilyVault, type LoginItem, type VaultData } from '@passhold/core';
import type { VaultStatus } from '../../extension/src/lib/messaging.js';
import type { FromWorker, SignInStep, WebSession } from '../src/protocol.js';
import { WebVault, type EngineOptions } from '../src/worker/engine.js';

const KIT = process.env.KEYROOK_KIT ?? resolve(import.meta.dirname, '../../../vendor/keyrook-account-kit/server-kit.mjs');
const EXTENSION = 'chrome-extension://passholdtestextensionidaaaaaaaaa';
const WEB = 'http://localhost:5176';
const PAGE = 'http://localhost:5174';
const PASSWORD = 'Correct-Horse-Battery-9!';
const HOURS = 60 * 60_000;

interface Kit {
  startServer(options: Record<string, unknown>): Promise<{ fetcherFrom(origin: string): Fetcher; codeFor(email: string): string | undefined; close(): Promise<void> }>;
}

let running: Awaited<ReturnType<Kit['startServer']>>;
let browser: Fetcher;
let web: Fetcher;

beforeAll(async () => {
  if (!existsSync(KIT)) return;
  const kit = (await import(/* @vite-ignore */ KIT)) as Kit;
  running = await kit.startServer({ products: { passhold: [EXTENSION, WEB], console: [PAGE] }, consoleUrl: PAGE });
  browser = namedClient(running.fetcherFrom(EXTENSION), 'passhold/0.3.0');
  web = namedClient(running.fetcherFrom(WEB), 'passhold-web/0.1.0');
}, 60_000);
afterAll(async () => running?.close());

/** An account a Passhold browser made, with a login it sealed and sent. */
async function account(email: string) {
  await startRegistration('', email, browser);
  const made = await createAccount({ baseUrl: '', fetcher: browser }, { email, code: running.codeFor(email)!, password: PASSWORD, product: PRODUCT, deviceId: `browser-${email}`, deviceName: 'Passhold · test' });
  const data = addLogin(emptyData(), { title: 'Bank', username: 'alice', password: 'bank-Secret-2!', urls: ['https://bank.example.test'], notes: '' }).data;
  let tokens: Tokens | null = { accessToken: made.session.accessToken, refreshToken: made.session.refreshToken };
  const api = new HttpSyncAdapter({ baseUrl: '', fetcher: browser, tokens: { get: async () => tokens, set: async (next) => void (tokens = next), clear: async () => void (tokens = null) } });
  const plan = await planPush(data, {}, await recordsKey(made.productKey.key), 'browser');
  await api.push(plan.records);
  return { email, bank: data.items[0]! };
}

/** The engine with a vault handed to it whole, as an opened one holds it: what it answers is read from that alone. */
class Held extends WebVault {
  hold(data: VaultData): void {
    this.open = { productKey: { accountId: 'account' } as ProductKey, records: {} as CryptoKey, previous: null, data, codes: null, bound: true, replaceDue: false };
  }
}

/** A worker as the page starts one: what it told the page is kept, as the page keeps it. */
function worker(options: Partial<EngineOptions> = {}) {
  const heard: FromWorker[] = [];
  let kept: WebSession | null = null;
  const vault = new Held({
    baseUrl: '',
    fetcher: web,
    deviceName: 'Passhold on the web · Safari on iOS',
    emit: (message) => {
      heard.push(message);
      if ('event' in message && message.event === 'session') kept = message.session;
    },
    ...options,
  });
  const ask = async <T,>(request: Parameters<WebVault['answer']>[0]): Promise<T> => {
    const envelope = await vault.answer(request);
    if (!envelope.ok) throw Object.assign(new Error(`${request.type}: ${envelope.key}`), { key: envelope.key });
    return envelope.value as T;
  };
  const refused = async (request: Parameters<WebVault['answer']>[0]): Promise<string | undefined> => {
    const envelope = await vault.answer(request);
    if (envelope.ok) throw new Error(`${request.type} was not refused`);
    return envelope.key;
  };
  return { vault, ask, refused, heard, kept: () => kept };
}

describe('an item, in the place its screen shows', () => {
  const place = { orgId: 'family-1', vaultId: 'collection-1' };

  /** A login of the person's own, and a shared one a family member wrote under the same id. */
  function collided(): { data: VaultData; id: string } {
    const own = addLogin(emptyData(), { title: 'Mine', username: 'me', password: 'my-Own-Pass-2!', urls: [], notes: '' }).data;
    const mine = own.items[0]!;
    const theirs: LoginItem = { ...mine, title: 'Shared', username: 'family', password: 'their-Shared-Pass-1!' };
    const vault: FamilyVault = { id: place.vaultId, name: 'Family', generation: 1, keyDue: false, viewOnly: false, items: [theirs], wallet: [], known: {} };
    const family: FamilyLink = { orgId: place.orgId, name: 'Home', role: 'member', members: [], pin: null, keyChanged: [], left: [], state: { kind: 'open' }, rotationDue: false, serverRev: 0, epoch: null, vaults: [vault] };
    return { data: { ...own, families: [family] }, id: mine.id };
  }

  it('loads the shared item for its edit, and shows or copies its password, never the person’s own under the same id', async () => {
    const { data, id } = collided();
    const tab = worker();
    tab.vault.hold(data);
    // Edit of the shared item: what its Save writes into the family is what was loaded here.
    expect(await tab.ask<LoginItem>({ type: 'item/full', id, place })).toMatchObject({ title: 'Shared', password: 'their-Shared-Pass-1!' });
    expect(await tab.ask({ type: 'item/reveal', id, place, secret: { kind: 'password' } })).toBe('their-Shared-Pass-1!');
    // And the person's own, in their own vault.
    expect(await tab.ask<LoginItem>({ type: 'item/full', id, place: null })).toMatchObject({ title: 'Mine', password: 'my-Own-Pass-2!' });
    expect(await tab.ask({ type: 'item/reveal', id, place: null, secret: { kind: 'password' } })).toBe('my-Own-Pass-2!');
    // A page that names no place, or one that is not there, is handed nothing: never the first item found.
    for (const where of [undefined, { orgId: place.orgId, vaultId: 'gone' }, { orgId: 1, vaultId: place.vaultId }]) {
      expect(await tab.refused({ type: 'item/full', id, place: where } as never)).toBe('error.itemNotFound');
      expect(await tab.refused({ type: 'item/reveal', id, place: where, secret: { kind: 'password' } } as never)).toBe('error.itemNotFound');
    }
  });
});

describe.skipIf(!existsSync(KIT))('a proof of the account’s password, against a server that asks for less', () => {
  it('derives no proof with fewer rounds or a shorter salt than the account’s own, and sends none', async () => {
    const owner = await account('proof@example.test');
    let bend: ((kdf: Record<string, unknown>) => Record<string, unknown>) | null = null;
    const after: string[] = [];
    const tab = worker({
      fetcher: async (input, init) => {
        const path = String(input).split('?')[0]!;
        if (bend && path.endsWith('/auth/prelogin')) {
          const { kdf } = (await (await web(input, init)).json()) as { kdf: Record<string, unknown> };
          return Response.json({ kdf: bend(kdf) });
        }
        if (bend) after.push(`${init?.method ?? 'GET'} ${path} ${String(init?.body ?? '')}`);
        return web(input, init);
      },
    });
    await tab.ask({ type: 'web/signIn', email: owner.email, password: PASSWORD });
    for (const bent of [
      (kdf: Record<string, unknown>) => ({ ...kdf, iterations: 100_000 }),
      (kdf: Record<string, unknown>) => ({ ...kdf, salt: toBase64(new Uint8Array(8)) }),
      // A count no browser would finish before anything is checked.
      (kdf: Record<string, unknown>) => ({ ...kdf, iterations: 1_000_000_000 }),
    ]) {
      bend = bent;
      after.length = 0;
      // The agents' own proof: the password's, sent beside what it approves.
      expect(await tab.refused({ type: 'agents/stopAll', password: PASSWORD })).toBe('error.accountKdfRefused');
      // And an unlock of the tab itself: what it would derive opens the account's root.
      expect(await tab.refused({ type: 'web/unlock', password: PASSWORD })).toBe('error.accountKdfRefused');
      expect(after).toEqual([]);
    }
  });
});

describe.skipIf(!existsSync(KIT))('a sitting, twelve hours on', () => {
  it('ends twelve hours after its sign-in, open or locked, whatever the server says', async () => {
    const owner = await account('twelve@example.test');
    let clock = Date.now();
    const options = { now: () => clock, sittingLimit: 12 * HOURS };
    const tab = worker(options);
    expect(await tab.ask<SignInStep>({ type: 'web/signIn', email: owner.email, password: PASSWORD })).toEqual({ step: 'open' });
    const reveal = { type: 'item/reveal', id: owner.bank.id, place: null, secret: { kind: 'password' } } as const;
    clock += 12 * HOURS - 60_000;
    expect(await tab.ask(reveal)).toBe('bank-Secret-2!');
    const kept = tab.kept()!;
    expect(kept.since).toBeGreaterThan(0);

    // A new worker the page starts after a lock, with the sign-in it kept: it opens until the twelfth hour.
    const locked = worker(options);
    expect(await locked.ask({ type: 'web/start', session: kept })).toEqual({ step: 'locked' });

    clock += 2 * 60_000;
    // The server's session may live on — the network gone, a server that keeps it — and still nothing opens here.
    expect(await tab.refused(reveal)).toBe('error.locked');
    expect((await tab.ask<VaultStatus>({ type: 'vault/status' })).state).toBe('locked');
    expect(tab.kept()).toBeNull();
    expect(await locked.refused({ type: 'web/unlock', password: PASSWORD })).toBe('error.accountSignedOut');
    expect(locked.kept()).toBeNull();
    // Nor in a worker started with it after.
    const late = worker(options);
    expect(await late.ask({ type: 'web/start', session: kept })).toBeNull();
    expect(late.kept()).toBeNull();
    expect(await late.refused({ type: 'web/unlock', password: PASSWORD })).toBe('error.accountSignedOut');
    // A sign-in kept with no time beside it is not taken for a new one.
    const { since: _, ...undated } = kept;
    expect(await worker(options).ask({ type: 'web/start', session: undated as WebSession })).toBeNull();
  });
});
