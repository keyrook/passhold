/**
 * The web vault against a server that bends Passhold's key:
 * a box it swapped, a
 * binding stripped, forged, or replayed from another account or another
 * product. The web vault keeps nothing between sittings, so the root's word
 * is all it has: a key the root names is written under; a key it does not
 * name is read, never written under; a key the word contradicts is not taken
 * at all. "Secure this vault" is its owner's choice, and is not offered over
 * items a key could not open. The public tree has no kit, and these are
 * skipped there.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  AUTHENTICATOR,
  beginLogin,
  checkRecoveryKey,
  consoleAddPasskey,
  consoleCreateFamily,
  consoleLinkProducts,
  consoleSignIn,
  createAccount,
  createProviderAccount,
  deriveAccountKeys,
  HttpSyncAdapter,
  linkIdOf,
  login,
  makeBinding,
  namedClient,
  newAccountRoot,
  openProductKey,
  PASSKEY_PRF_INPUT,
  passwordKeys,
  prelogin,
  productKeyDigest,
  replaceProductKey,
  sealProductBox,
  sealRootPin,
  startRegistration,
  toBase64,
  wrapRootUnderPasskey,
  type AccountKeysResponse,
  type Fetcher,
  type LoginResponse,
  type PasskeyAnswer,
  type PasskeyCreationOptions,
  type PasskeySignInOptions,
  type ProductKey,
  type Tokens,
} from '@keyrook/account';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addLogin, addWalletItem, emergencyView, emptyData, openLogin, openWalletItem, PASSKEY_KIND, passkeyRecordId, planPush, PRODUCT, recordsKey, wrapForPasskey } from '@passhold/core';
import type { VaultStatus } from '../../extension/src/lib/messaging.js';
import { WebVault } from '../src/worker/engine.js';

const KIT = process.env.KEYROOK_KIT ?? resolve(import.meta.dirname, '../../../vendor/keyrook-account-kit/server-kit.mjs');
const EXTENSION = 'chrome-extension://passholdtestextensionidaaaaaaaaa';
const WEB = 'http://localhost:5176';
const AUTH = 'http://localhost:5191';
const PAGE = 'http://localhost:5174';
const PASSWORD = 'Correct-Horse-Battery-9!';

interface Kit {
  startServer(options: Record<string, unknown>): Promise<{
    fetcher: Fetcher;
    fetcherFrom(origin: string): Fetcher;
    codeFor(email: string): string | undefined;
    close(): Promise<void>;
    sql: { query<T>(text: string, values?: unknown[]): Promise<T[]> };
  }>;
  softPasskey(
    options: { challenge: string; user?: { id: string } },
    where: { origin: string; rpId: string },
  ): {
    id: string;
    registration(): Record<string, unknown>;
    assertion(challenge: string, extra?: { clientData?: Record<string, unknown>; rpId?: string }): Record<string, unknown>;
    prf(input: Uint8Array): Uint8Array;
  };
}

let kitModule: Kit;
let running: Awaited<ReturnType<Kit['startServer']>>;
let browser: Fetcher;

beforeAll(async () => {
  if (!existsSync(KIT)) return;
  kitModule = (await import(/* @vite-ignore */ KIT)) as Kit;
  running = await kitModule.startServer({ orgs: true, agents: true, products: { passhold: [EXTENSION, WEB], [AUTHENTICATOR]: [AUTH], console: [PAGE] }, consoleUrl: PAGE });
  browser = namedClient(running.fetcherFrom(EXTENSION), 'passhold/0.3.0');
}, 60_000);
afterAll(async () => running?.close());

function session(fetcher: Fetcher, answer: Pick<LoginResponse, 'accessToken' | 'refreshToken'>): HttpSyncAdapter {
  let tokens: Tokens | null = { accessToken: answer.accessToken, refreshToken: answer.refreshToken };
  return new HttpSyncAdapter({ baseUrl: '', fetcher, tokens: { get: async () => tokens, set: async (next) => void (tokens = next), clear: async () => void (tokens = null) } });
}

/** An account a Passhold browser made and bound, with two logins and a note it sealed and sent. */
async function account(email: string) {
  await startRegistration('', email, browser);
  const made = await createAccount({ baseUrl: '', fetcher: browser }, { email, code: running.codeFor(email)!, password: PASSWORD, product: PRODUCT, deviceId: `browser-${email}`, deviceName: 'Passhold · test' });
  let data = addLogin(emptyData(), { title: 'Bank', username: 'alice', password: 'bank-Secret-2!', urls: ['https://bank.example.test'], notes: '' }).data;
  data = addLogin(data, { title: 'Mail', username: 'alice@mail.test', password: 'mail-Secret-3!', urls: ['https://mail.example.test'], notes: '' }).data;
  data = addWalletItem(data, { kind: 'note', title: 'Wi-Fi', text: 'pass-7Q!-river' }).data;
  const api = session(browser, made.session);
  const plan = await planPush(data, {}, await recordsKey(made.productKey.key), 'browser');
  expect((await api.push(plan.records)).accepted).toHaveLength(plan.records.length);
  return { email, id: made.session.account.id, productKey: made.productKey as ProductKey, recoveryKey: made.recoveryKey, api, data };
}

type Bend = (keys: AccountKeysResponse) => AccountKeysResponse | Promise<AccountKeysResponse>;

/** The web vault's own fetcher, through a server that bends what it says of Passhold's key; every request logged. */
function through(bend: Bend | null, log: string[]): Fetcher {
  const fromPage = running.fetcherFrom(WEB);
  return namedClient(async (input, init) => {
    const path = String(input).split('?')[0]!;
    const method = init?.method ?? 'GET';
    log.push(`${method} ${path}`);
    const answer = await fromPage(input, init);
    if (!bend || method !== 'GET' || !path.endsWith('/account/keys') || !answer.ok) return answer;
    const bent = await bend((await answer.json()) as AccountKeysResponse);
    return new Response(JSON.stringify(bent), { status: answer.status, headers: { 'content-type': 'application/json' } });
  }, 'passhold-web/0.1.0');
}

function worker(bend: Bend | null = null) {
  const log: string[] = [];
  const vault = new WebVault({ baseUrl: '', fetcher: through(bend, log), deviceName: 'Passhold on the web · test', emit: () => undefined });
  const ask = async <T,>(request: Parameters<WebVault['answer']>[0]): Promise<T> => {
    const envelope = await vault.answer(request);
    if (!envelope.ok) throw Object.assign(new Error(envelope.error), { key: envelope.key });
    return envelope.value as T;
  };
  const refused = async (request: Parameters<WebVault['answer']>[0]): Promise<string | undefined> => {
    const envelope = await vault.answer(request);
    if (envelope.ok) throw new Error(`${request.type} was not refused`);
    return envelope.key;
  };
  const status = () => ask<VaultStatus>({ type: 'vault/status' });
  /** What it wrote to the account: records, keys, bindings, a box replaced or secured. */
  const writes = (since = 0) => log.slice(since).filter((line) => /^(POST|PUT|DELETE) \/(sync|account\/keys|orgs\/)/.test(line));
  return { vault, ask, refused, status, log, writes };
}

const unlocked = (status: VaultStatus) => {
  if (status.state !== 'unlocked') throw new Error(`the vault is ${status.state}`);
  return status;
};
const titles = (status: VaultStatus) => {
  const open = unlocked(status);
  return [...open.data.items.map((item) => item.title), ...open.data.wallet.map((item) => item.title)].sort();
};
const draft = { title: 'Shop', username: 'al', password: 'shop-Secret-5!', urls: ['https://shop.example.test'], notes: '' };

/** A key of the server's choosing, sealed to the account's root (anyone can seal to its public half), with a pin under it. */
async function swapped(keys: AccountKeysResponse): Promise<AccountKeysResponse> {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const root = keys.root!.publicKey;
  return {
    ...keys,
    box: {
      ...keys.box!,
      box: await sealProductBox(key, root, keys.accountId, PRODUCT),
      pin: await sealRootPin(key, { root, sheetVerifiedAt: null }, keys.accountId, PRODUCT),
    },
  };
}
const stripped = (keys: AccountKeysResponse): AccountKeysResponse => ({ ...keys, box: { ...keys.box!, binding: null, chain: [] } });
const flip = (tag: string) => (tag[0] === 'A' ? 'B' : 'A') + tag.slice(1);

describe.skipIf(!existsSync(KIT))('the web vault’s key, from a server that bends it', () => {
  it('takes the key the root’s word names, and writes under it', async () => {
    const owner = await account('named@example.test');
    const tab = worker();
    await tab.ask({ type: 'web/signIn', email: owner.email, password: PASSWORD });
    expect(unlocked(await tab.status()).account?.key).toBe('bound');
    await tab.ask({ type: 'vault/mutate', mutation: { op: 'login/add', draft } });
    await tab.ask({ type: 'account/sync' });
    expect(tab.writes()).toContain('POST /sync');
  });

  it('reads with a key the root never named, and writes nothing under it, asked or not: no change, no replacement', async () => {
    const owner = await account('stripped@example.test');
    // The binding gone, and the account asking for a new key as well: a replacement from such a key would carry it on.
    const tab = worker((keys) => ({ ...stripped(keys), box: { ...stripped(keys).box!, mustReplace: true } }));
    await tab.ask({ type: 'web/signIn', email: owner.email, password: PASSWORD });
    const status = unlocked(await tab.status());
    expect(status.account?.key).toBe('unconfirmed');
    expect(titles(status)).toEqual(['Bank', 'Mail', 'Wi-Fi']);
    expect(await tab.refused({ type: 'vault/mutate', mutation: { op: 'login/add', draft } })).toBe('error.keyUnconfirmed');
    expect(await tab.refused({ type: 'vault/mutate', mutation: { op: 'login/trash', id: owner.data.items[0]!.id } })).toBe('error.keyUnconfirmed');
    await tab.ask({ type: 'account/sync' });
    expect(tab.writes()).toEqual([]);
  });

  it('takes no box the server swapped in: refused with the binding it served, and nothing written', async () => {
    const owner = await account('swapped@example.test');
    const tab = worker(swapped);
    expect(await tab.refused({ type: 'web/signIn', email: owner.email, password: PASSWORD })).toBe('error.keyRefused');
    expect((await tab.status()).state).not.toBe('unlocked');
    expect(tab.writes()).toEqual([]);
  });

  it('cannot be secured over a swapped box whose binding the server dropped: what it would leave behind is counted, nothing is made', async () => {
    const owner = await account('swapped-bare@example.test');
    const tab = worker(async (keys) => stripped(await swapped(keys)));
    await tab.ask({ type: 'web/signIn', email: owner.email, password: PASSWORD });
    const status = unlocked(await tab.status());
    expect(status.account?.key).toBe('unconfirmed');
    // Every record is sealed under the account's real key: a key of the server's choosing opens none of them.
    expect(titles(status)).toEqual([]);
    const view = await tab.ask<{ skipped: number }>({ type: 'key/secureView' });
    expect(view.skipped).toBe(3);
    // Rounds since the sitting opened read only what came after the one before: the records that failed are still counted.
    await tab.ask({ type: 'account/sync' });
    await tab.ask({ type: 'account/sync' });
    expect((await tab.ask<{ skipped: number }>({ type: 'key/secureView' })).skipped).toBe(3);
    expect(await tab.refused({ type: 'key/secure', password: PASSWORD })).toBe('error.keySecureSkipped');
    expect(tab.writes()).toEqual([]);
  });

  it('refuses a binding replayed from another account', async () => {
    const owner = await account('replay-a@example.test');
    const other = await account('replay-b@example.test');
    const theirs = (await other.api.accountKeys()).box!;
    const tab = worker((keys) => ({ ...keys, box: { ...keys.box!, binding: theirs.binding ?? null, chain: theirs.chain ?? [] } }));
    expect(await tab.refused({ type: 'web/signIn', email: owner.email, password: PASSWORD })).toBe('error.keyRefused');
    expect(tab.writes()).toEqual([]);
  });

  it('refuses a binding replayed from another product of the same account', async () => {
    const owner = await account('replay-product@example.test');
    // Keyrook Authenticator signs in to the same account and makes its own key, bound by the same root.
    const fromAuth = namedClient(running.fetcherFrom(AUTH), 'authenticator/1.0.0');
    const keys = await deriveAccountKeys(PASSWORD, await prelogin('', owner.email, fromAuth));
    const answer = (await beginLogin('', { email: owner.email, authHash: keys.authHash, deviceId: 'auth-device', deviceName: 'Authenticator' }, fromAuth)) as LoginResponse;
    const auth = session(fromAuth, answer);
    const opened = await openProductKey(auth, { accountId: owner.id, product: AUTHENTICATOR, unlockWith: { keys } });
    expect(['open', 'joined']).toContain(opened.status);
    const theirs = (await auth.accountKeys()).box!;
    expect(theirs.binding).toBeTruthy();
    const tab = worker((served) => ({ ...served, box: { ...served.box!, binding: theirs.binding ?? null, chain: theirs.chain ?? [] } }));
    expect(await tab.refused({ type: 'web/signIn', email: owner.email, password: PASSWORD })).toBe('error.keyRefused');
    expect(tab.writes()).toEqual([]);
  });

  it.each<[string, Bend]>([
    ['a generation the binding does not name', (keys) => ({ ...keys, box: { ...keys.box!, keyGeneration: keys.box!.keyGeneration + 1 } })],
    [
      'a binding’s generation moved with the box’s',
      (keys) => ({
        ...keys,
        box: { ...keys.box!, keyGeneration: keys.box!.keyGeneration + 1, binding: { ...keys.box!.binding!, generation: keys.box!.binding!.generation + 1 } },
      }),
    ],
    ['a binding whose tag was changed', (keys) => ({ ...keys, box: { ...keys.box!, binding: { ...keys.box!.binding!, tag: flip(keys.box!.binding!.tag) } } })],
    ['a binding naming a key it replaced that never was', (keys) => ({ ...keys, box: { ...keys.box!, binding: { ...keys.box!.binding!, previous: keys.box!.binding!.value } } })],
  ])('refuses %s, and writes nothing', async (_name, bend) => {
    const owner = await account(`forged-${Math.random().toString(36).slice(2, 8)}@example.test`);
    const tab = worker(bend);
    expect(await tab.refused({ type: 'web/signIn', email: owner.email, password: PASSWORD })).toBe('error.keyRefused');
    expect(tab.writes()).toEqual([]);
  });

  it('secures an unconfirmed vault at its owner’s word: a new key, bound here, every item moved under it', async () => {
    const owner = await account('secure@example.test');
    const tab = worker(stripped);
    await tab.ask({ type: 'web/signIn', email: owner.email, password: PASSWORD });
    // A free plan may not read the link: it may be there, so securing says it ends one, and ends it.
    expect(await tab.ask({ type: 'key/secureView' })).toEqual({ skipped: 0, agents: false, link: true, linkUnread: true });
    expect(await tab.refused({ type: 'key/secure', password: PASSWORD })).toBe('error.keySecureEnds');
    expect(await tab.refused({ type: 'key/secure', password: 'not-the-Password-1!', andEnd: true })).toBe('error.accountPasswordWrong');
    expect(tab.writes()).toEqual([]);
    await tab.ask({ type: 'key/secure', password: PASSWORD, andEnd: true });
    expect(unlocked(await tab.status()).account?.key).toBe('bound');
    await tab.ask({ type: 'vault/mutate', mutation: { op: 'login/add', draft } });
    await tab.ask({ type: 'account/sync' });

    // Read again by a sitting the server does not bend: the new key is the root's, and every item is under it.
    const [box] = await running.sql.query<{ key_generation: number; previous: unknown }>("SELECT key_generation, previous FROM product_keys WHERE account_id = $1 AND product = 'passhold'", [owner.id]);
    expect(box!.key_generation).toBe(owner.productKey.keyGeneration + 1);
    expect(box!.previous).toBeNull();
    const again = worker();
    await again.ask({ type: 'web/signIn', email: owner.email, password: PASSWORD });
    const status = unlocked(await again.status());
    expect(status.account?.key).toBe('bound');
    expect(titles(status)).toEqual(['Bank', 'Mail', 'Shop', 'Wi-Fi']);
  });

  it('ends a link a lapsed plan can no longer read, on its owner’s word, and secures the vault', async () => {
    const owner = await account('lapsed@example.test');
    const at = Date.now();
    await running.sql.query(
      "INSERT INTO subscriptions (id, customer_id, plan, account_id, status, event_at, created_at, updated_at) VALUES ($1, 'cus_lapsed', 'personal', $2, 'active', $3, $3, $3)",
      [`sub_${'a'.repeat(26)}`, owner.id, at],
    );
    // Authenticator on a phone, and the account page turning the link on while the plan was paid.
    const phone = namedClient(running.fetcher, 'authenticator/1.0.0');
    const { keys } = await passwordKeys({ baseUrl: '', fetcher: phone }, owner.email, PASSWORD);
    const onPhone = await login('', { email: owner.email, authHash: keys.authHash, deviceId: 'phone', deviceName: 'Phone' }, phone);
    await openProductKey(session(phone, onPhone), { accountId: owner.id, product: AUTHENTICATOR, unlockWith: { keys } });
    const page = namedClient(running.fetcherFrom(PAGE), 'console/0.1.0');
    const onPage = (await consoleSignIn({ baseUrl: '', fetcher: page }, { email: owner.email, password: PASSWORD, deviceId: 'page', deviceName: 'Page' })) as LoginResponse;
    await consoleLinkProducts(session(page, onPage), { baseUrl: '', fetcher: page }, { products: [AUTHENTICATOR, PRODUCT], proof: { email: owner.email, password: PASSWORD } });
    const linked = () => running.sql.query<{ link: string }>('SELECT link FROM links WHERE account_id = $1', [owner.id]);
    expect(await linked()).toEqual([{ link: linkIdOf(PRODUCT, AUTHENTICATOR) }]);

    // The plan lapses: the link is still there, and the server will not say so to Passhold.
    await running.sql.query("UPDATE subscriptions SET status = 'canceled' WHERE account_id = $1", [owner.id]);
    const tab = worker(stripped);
    await tab.ask({ type: 'web/signIn', email: owner.email, password: PASSWORD });
    expect(await tab.ask({ type: 'key/secureView' })).toEqual({ skipped: 0, agents: false, link: true, linkUnread: true });
    expect(await tab.refused({ type: 'key/secure', password: PASSWORD })).toBe('error.keySecureEnds');
    expect(await linked()).toHaveLength(1);
    await tab.ask({ type: 'key/secure', password: PASSWORD, andEnd: true });
    expect(unlocked(await tab.status()).account?.key).toBe('bound');
    expect(await linked()).toEqual([]);
    expect(titles(await tab.status())).toEqual(['Bank', 'Mail', 'Wi-Fi']);
  });

  it('stops writing when the account asks for a new key in the sitting, and makes it when its owner types the password', async () => {
    const owner = await account('replace@example.test');
    const tab = worker();
    await tab.ask({ type: 'web/signIn', email: owner.email, password: PASSWORD });
    await running.sql.query("UPDATE product_keys SET must_replace = TRUE WHERE account_id = $1 AND product = 'passhold'", [owner.id]);
    await tab.ask({ type: 'account/sync' });
    expect(unlocked(await tab.status()).account?.key).toBe('replace');
    const mark = tab.log.length;
    expect(await tab.refused({ type: 'vault/mutate', mutation: { op: 'login/add', draft } })).toBe('error.keyReplaceDue');
    expect(tab.writes(mark)).toEqual([]);
    expect(await tab.refused({ type: 'key/replace', password: 'not-the-Password-1!' })).toBe('error.accountPasswordWrong');
    await tab.ask({ type: 'key/replace', password: PASSWORD });
    expect(unlocked(await tab.status()).account?.key).toBe('bound');
    await tab.ask({ type: 'vault/mutate', mutation: { op: 'login/add', draft } });
    await tab.ask({ type: 'account/sync' });
    const [box] = await running.sql.query<{ key_generation: number; must_replace: boolean }>("SELECT key_generation, must_replace FROM product_keys WHERE account_id = $1 AND product = 'passhold'", [owner.id]);
    expect(box).toEqual({ key_generation: owner.productKey.keyGeneration + 1, must_replace: false });
  });

  it('drains records off previous before replacing when mustReplace arrives with both generations populated, without pushing user edits under the flagged key', async () => {
    // 1a. Sign-in with mustReplace while both gen 1 (`Bank`, `Mail`, `Wi-Fi`) and gen 2 (`Gen2`) still have records:
    // WebVault drains gen 1 -> gen 2, replaces gen 2 -> gen 3, stays writable, and loses zero records.
    const owner = await account('sticky-replace@example.test');
    const root = await checkRecoveryKey(owner.api, owner.id, owner.recoveryKey);
    const replaced = await replaceProductKey(owner.api, owner.productKey, root);
    const gen2Data = addLogin(emptyData(), { title: 'Gen2', username: 'lan', password: 'Gen2-Password-1!', urls: ['https://gen2.example.test/'], notes: '' }).data;
    const gen2Records = await recordsKey(replaced.productKey.key);
    await owner.api.push((await planPush(gen2Data, {}, gen2Records, 'gen2-device')).records);
    await running.sql.query("UPDATE product_keys SET must_replace = TRUE WHERE account_id = $1 AND product = 'passhold'", [owner.id]);

    const tabWithPrev = worker();
    await tabWithPrev.ask({ type: 'web/signIn', email: owner.email, password: PASSWORD });
    expect(unlocked(await tabWithPrev.status()).account?.key).toBe('bound');
    expect(titles(await tabWithPrev.status())).toEqual(['Bank', 'Gen2', 'Mail', 'Wi-Fi']);
    await tabWithPrev.ask({ type: 'vault/mutate', mutation: { op: 'login/add', draft } });
    await tabWithPrev.ask({ type: 'account/sync' });
    const [boxAfter] = await running.sql.query<{ key_generation: number; must_replace: boolean }>("SELECT key_generation, must_replace FROM product_keys WHERE account_id = $1 AND product = 'passhold'", [owner.id]);
    expect(boxAfter).toEqual({ key_generation: 3, must_replace: false });

    // A fresh tab sees every record from gen 1, gen 2, and the newly added login (`Shop`) under gen 3.
    const verifyTab = worker();
    await verifyTab.ask({ type: 'web/signIn', email: owner.email, password: PASSWORD });
    expect(titles(await verifyTab.status())).toEqual(['Bank', 'Gen2', 'Mail', 'Shop', 'Wi-Fi']);

    // 1b. Open vault already holding gen 2 + previous (gen 1) AND a pending local user edit when mustReplace arrives on gen 2:
    // No user edit is pushed under gen 2; key/replace drains gen 1 records only, replaces gen 2 -> gen 3, then pushes the user edit under gen 3.
    const ownerB = await account('drain-no-user-leak@example.test');
    const rootB = await checkRecoveryKey(ownerB.api, ownerB.id, ownerB.recoveryKey);
    const repB = await replaceProductKey(ownerB.api, ownerB.productKey, rootB);
    const gen2KeyB = await recordsKey(repB.productKey.key);
    const gen2Only = addLogin(emptyData(), { title: 'Gen2B', username: 'lan', password: 'Gen2B-Password-1!', urls: ['https://gen2b.example.test/'], notes: '' }).data;
    await ownerB.api.push((await planPush(gen2Only, {}, gen2KeyB, 'gen2-device')).records);

    const fromPage = running.fetcherFrom(WEB);
    let stallInitialPush = true;
    let replacedToGen3 = false;
    const pushedBeforeReplace3: Array<{ id: string; title: string | null }> = [];
    const fetcherB: Fetcher = namedClient(async (input, init) => {
      const path = String(input).split('?')[0]!;
      const method = init?.method ?? 'GET';
      if (method === 'POST' && path.endsWith('/account/keys/box/replace')) replacedToGen3 = true;
      if (method === 'POST' && path.endsWith('/sync')) {
        if (stallInitialPush) {
          return new Response(JSON.stringify({ accepted: [], conflicts: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (!replacedToGen3 && typeof init?.body === 'string') {
          const sent = JSON.parse(init.body) as { records?: Array<Parameters<typeof openLogin>[1]> };
          for (const rec of sent.records ?? []) {
            const opened = (await openLogin(gen2KeyB, rec)) ?? (await openWalletItem(gen2KeyB, rec));
            pushedBeforeReplace3.push({ id: rec.id, title: opened?.title ?? null });
          }
        }
      }
      return fromPage(input, init);
    }, 'passhold-web/0.1.0');
    const vaultB = new WebVault({ baseUrl: '', fetcher: fetcherB, deviceName: 'Passhold on the web · test', emit: () => undefined });
    // Sign in on gen 2 while initial push accepts nothing -> gen 1 records remain under gen 1 on the server and `previous` stays held.
    expect((await vaultB.answer({ type: 'web/signIn', email: ownerB.email, password: PASSWORD })).ok).toBe(true);
    // User adds a local unsynced login `UserSecretPending` while gen 2 is still writable.
    expect((await vaultB.answer({ type: 'vault/mutate', mutation: { op: 'login/add', draft: { ...draft, title: 'UserSecretPending' } } })).ok).toBe(true);
    // Allow pushes normally, and server flags gen 2 with must_replace = TRUE before sync runs!
    stallInitialPush = false;
    await running.sql.query("UPDATE product_keys SET must_replace = TRUE WHERE account_id = $1 AND product = 'passhold'", [ownerB.id]);
    expect((await vaultB.answer({ type: 'account/sync' })).ok).toBe(true);
    expect(unlocked(((await vaultB.answer({ type: 'vault/status' })) as { ok: true; value: VaultStatus }).value).account?.key).toBe('replace');
    expect(await vaultB.answer({ type: 'vault/mutate', mutation: { op: 'login/add', draft } })).toMatchObject({ ok: false, key: 'error.keyReplaceDue' });
    // Nothing was pushed during read-only sync.
    expect(pushedBeforeReplace3).toEqual([]);

    // User replaces gen 2 -> gen 3 with password: drains ONLY gen 1 records (`Bank`, `Mail`, `Wi-Fi`) onto gen 2 — NEVER `UserSecretPending`!
    expect((await vaultB.answer({ type: 'key/replace', password: PASSWORD })).ok).toBe(true);
    expect(pushedBeforeReplace3.map((entry) => entry.title).sort()).toEqual(['Bank', 'Mail', 'Wi-Fi']);
    expect(pushedBeforeReplace3.some((entry) => entry.title === 'UserSecretPending')).toBe(false);
    // After replacement to gen 3, sync pushes `UserSecretPending` and all records under gen 3, and vault is writable.
    expect((await vaultB.answer({ type: 'account/sync' })).ok).toBe(true);
    expect(unlocked(((await vaultB.answer({ type: 'vault/status' })) as { ok: true; value: VaultStatus }).value).account?.key).toBe('bound');
    const verifyB = worker();
    await verifyB.ask({ type: 'web/signIn', email: ownerB.email, password: PASSWORD });
    expect(titles(await verifyB.status())).toEqual(['Bank', 'Gen2B', 'Mail', 'UserSecretPending', 'Wi-Fi']);

    // 2 (round 2): emergencyView under an unvouched or mustReplace product key never creates/uploads a contact key.
    const ownerEm = await account('emergency-unvouched@example.test');
    await running.sql.query(
      "INSERT INTO subscriptions (id, customer_id, plan, account_id, status, event_at, created_at, updated_at) VALUES ($1, 'cus_em', 'personal', $2, 'active', $3, $3, $3)",
      [`sub_${'e'.repeat(26)}`, ownerEm.id, Date.now()],
    );
    expect(await emergencyView(ownerEm.api, { ...ownerEm.productKey, vouched: false })).toEqual({ status: 'needs-root' });
    expect(await emergencyView(ownerEm.api, { ...ownerEm.productKey, vouched: true, mustReplace: true })).toEqual({ status: 'needs-root' });
    expect(await running.sql.query('SELECT 1 FROM contact_keys WHERE account_id = $1', [ownerEm.id])).toEqual([]);

    // 5.1b: Failed replacement during openWith keeps mustReplace sticky in the same worker even if the server clears the flag on reopen.
    const owner2 = await account('failed-replace@example.test');
    let failReplace = true;
    let sendMustReplace = true;
    const log2: string[] = [];
    const fetcher2: Fetcher = namedClient(async (input, init) => {
      const path = String(input).split('?')[0]!;
      const method = init?.method ?? 'GET';
      log2.push(`${method} ${path}`);
      if (failReplace && method === 'POST' && path.endsWith('/account/keys/box/replace')) {
        return new Response(JSON.stringify({ error: 'internal' }), { status: 500, headers: { 'content-type': 'application/json' } });
      }
      const res = await fromPage(input, init);
      if (method === 'GET' && path.endsWith('/account/keys') && res.ok && sendMustReplace) {
        const body = (await res.json()) as AccountKeysResponse;
        return new Response(JSON.stringify({ ...body, box: body.box ? { ...body.box, mustReplace: true } : null }), { status: res.status, headers: { 'content-type': 'application/json' } });
      }
      return res;
    }, 'passhold-web/0.1.0');
    const vault2 = new WebVault({ baseUrl: '', fetcher: fetcher2, deviceName: 'Passhold on the web · test', emit: () => undefined });
    const firstOpen = await vault2.answer({ type: 'web/signIn', email: owner2.email, password: PASSWORD });
    expect(firstOpen.ok).toBe(false);
    // Server now stops sending mustReplace; replacement still fails so we check reopen keeps the flag and never writes.
    sendMustReplace = false;
    const secondOpen = await vault2.answer({ type: 'web/unlock', password: PASSWORD });
    expect(secondOpen.ok).toBe(false);
    // Now allow replacement to succeed: worker still remembered mustReplace and replaces the key rather than accepting it as writable!
    failReplace = false;
    const thirdOpen = await vault2.answer({ type: 'web/unlock', password: PASSWORD });
    expect(thirdOpen.ok).toBe(true);
    const [box2] = await running.sql.query<{ key_generation: number }>("SELECT key_generation FROM product_keys WHERE account_id = $1 AND product = 'passhold'", [owner2.id]);
    expect(box2!.key_generation).toBe(owner2.productKey.keyGeneration + 1);

    // 5.2: Second /account/keys in a sync round flags mustReplace (with spoofed keyGeneration) -> pushes nothing and keeps replaceDue sticky.
    const owner3 = await account('second-keys@example.test');
    let keysSeen = 0;
    let flagSecond = false;
    const log3: string[] = [];
    const fetcher3: Fetcher = namedClient(async (input, init) => {
      const path = String(input).split('?')[0]!;
      const method = init?.method ?? 'GET';
      log3.push(`${method} ${path}`);
      const res = await fromPage(input, init);
      if (method === 'GET' && path.endsWith('/account/keys') && res.ok && flagSecond) {
        keysSeen++;
        if (keysSeen === 2) {
          const body = (await res.json()) as AccountKeysResponse;
          return new Response(
            JSON.stringify({ ...body, box: body.box ? { ...body.box, keyGeneration: body.box.keyGeneration + 99, mustReplace: true } : null }),
            { status: res.status, headers: { 'content-type': 'application/json' } },
          );
        }
      }
      return res;
    }, 'passhold-web/0.1.0');
    const vault3 = new WebVault({ baseUrl: '', fetcher: fetcher3, deviceName: 'Passhold on the web · test', emit: () => undefined });
    expect((await vault3.answer({ type: 'web/signIn', email: owner3.email, password: PASSWORD })).ok).toBe(true);
    expect((await vault3.answer({ type: 'vault/mutate', mutation: { op: 'login/add', draft } })).ok).toBe(true);
    flagSecond = true;
    const mark3 = log3.length;
    expect((await vault3.answer({ type: 'account/sync' })).ok).toBe(true);
    expect(log3.slice(mark3).filter((line) => line === 'POST /sync')).toEqual([]);
    const st3 = (await vault3.answer({ type: 'vault/status' })) as { ok: true; value: VaultStatus };
    expect(unlocked(st3.value).account?.key).toBe('replace');
    // Server drops flag on next sync: still sticky!
    flagSecond = false;
    const mark3b = log3.length;
    expect((await vault3.answer({ type: 'account/sync' })).ok).toBe(true);
    expect(log3.slice(mark3b).filter((line) => line === 'POST /sync')).toEqual([]);
    expect((await vault3.answer({ type: 'vault/mutate', mutation: { op: 'login/add', draft } }))).toMatchObject({ ok: false, key: 'error.keyReplaceDue' });
  });

  it('refuses Secure when pulling stops incomplete after 40 pages, refuses in-flight agent vault creation when flagged, refuses family product-box sealing under mustReplace, and checkKit never creates a hidden box', async () => {
    const fromPage = running.fetcherFrom(WEB);

    // 5.5: Secure refuses when server returns hasMore: true for all 40 pages, sending zero PUT /account/keys/box.
    const owner = await account('secure-incomplete@example.test');
    let forceMore = false;
    const log: string[] = [];
    const fetcher: Fetcher = namedClient(async (input, init) => {
      const path = String(input).split('?')[0]!;
      const method = init?.method ?? 'GET';
      log.push(`${method} ${path}`);
      if (forceMore && method === 'GET' && path.endsWith('/sync')) {
        return new Response(JSON.stringify({ records: [], serverRev: 0, hasMore: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const res = await fromPage(input, init);
      if (method === 'GET' && path.endsWith('/account/keys') && res.ok) {
        const body = (await res.json()) as AccountKeysResponse;
        return new Response(JSON.stringify(stripped(body)), { status: res.status, headers: { 'content-type': 'application/json' } });
      }
      return res;
    }, 'passhold-web/0.1.0');
    const vault = new WebVault({ baseUrl: '', fetcher, deviceName: 'Passhold on the web · test', emit: () => undefined });
    expect((await vault.answer({ type: 'web/signIn', email: owner.email, password: PASSWORD })).ok).toBe(true);
    forceMore = true;
    const markSecure = log.length;
    expect(await vault.answer({ type: 'key/secureView' })).toMatchObject({ ok: false });
    expect(await vault.answer({ type: 'key/secure', password: PASSWORD, andEnd: true })).toMatchObject({ ok: false });
    expect(log.slice(markSecure).filter((line) => /^(POST|PUT|DELETE) \/account\/keys/.test(line))).toEqual([]);

    // 11: checkKit when server hides the box (`box: null`) refuses and sends zero POST /account/keys/box.
    const ownerKit = await account('check-kit-hidden@example.test');
    let hideBox = false;
    const logKit: string[] = [];
    const fetcherKit: Fetcher = namedClient(async (input, init) => {
      const path = String(input).split('?')[0]!;
      const method = init?.method ?? 'GET';
      logKit.push(`${method} ${path}`);
      const res = await fromPage(input, init);
      if (hideBox && method === 'GET' && path.endsWith('/account/keys') && res.ok) {
        const body = (await res.json()) as AccountKeysResponse;
        return new Response(JSON.stringify({ ...body, box: null }), { status: res.status, headers: { 'content-type': 'application/json' } });
      }
      return res;
    }, 'passhold-web/0.1.0');
    const vaultKit = new WebVault({ baseUrl: '', fetcher: fetcherKit, deviceName: 'Passhold on the web · test', emit: () => undefined });
    expect((await vaultKit.answer({ type: 'web/signIn', email: ownerKit.email, password: PASSWORD })).ok).toBe(true);
    hideBox = true;
    const markKit = logKit.length;
    expect(await vaultKit.answer({ type: 'account/checkKit', recoveryKey: ownerKit.recoveryKey })).toMatchObject({ ok: false });
    expect(logKit.slice(markKit).filter((line) => line === 'POST /account/keys/box')).toEqual([]);

    // 5.4: In-flight agents/createVault stops before sealing/sending if mustReplace lands mid-flight.
    const ownerAgent = await account('agent-race@example.test');
    await running.sql.query(
      "INSERT INTO subscriptions (id, customer_id, plan, account_id, status, event_at, created_at, updated_at) VALUES ($1, 'cus_agent', 'personal', $2, 'active', $3, $3, $3)",
      [`sub_${'b'.repeat(26)}`, ownerAgent.id, Date.now()],
    );
    let triggerFlagDuringAgentOpen = false;
    const logAgent: string[] = [];
    let vaultAgent!: WebVault;
    const fromApp = running.fetcherFrom(EXTENSION);
    const fetcherAgent: Fetcher = namedClient(async (input, init) => {
      const path = String(input).split('?')[0]!;
      const method = init?.method ?? 'GET';
      logAgent.push(`${method} ${path}`);
      const res = await fromApp(input, init);
      if (triggerFlagDuringAgentOpen && method === 'GET' && path.startsWith('/agents')) {
        triggerFlagDuringAgentOpen = false;
        await running.sql.query("UPDATE product_keys SET must_replace = TRUE WHERE account_id = $1 AND product = 'passhold'", [ownerAgent.id]);
        await vaultAgent.answer({ type: 'account/sync' });
      }
      return res;
    }, 'passhold-macos/0.1.0');
    vaultAgent = new WebVault({ baseUrl: '', fetcher: fetcherAgent, deviceName: 'Passhold on the web · test', emit: () => undefined });
    expect((await vaultAgent.answer({ type: 'web/signIn', email: ownerAgent.email, password: PASSWORD })).ok).toBe(true);
    const turnedOn = await vaultAgent.answer({ type: 'agents/turnOn' });
    expect(turnedOn).toEqual({ ok: true, value: expect.anything() });
    triggerFlagDuringAgentOpen = true;
    const markAgent = logAgent.length;
    expect(await vaultAgent.answer({ type: 'agents/vaultCreate', name: 'Blocked vault' })).toMatchObject({ ok: false, key: 'error.keyReplaceDue' });
    expect(logAgent.slice(markAgent).filter((line) => /^POST \/agents\/vaults/.test(line))).toEqual([]);

    // 5.3: Family sync under a key flagged mustReplace never seals a member product-box (PUT /orgs/.../product-box).
    const ownerFam = await account('family-must-replace@example.test');
    const at = Date.now();
    await running.sql.query(
      "INSERT INTO subscriptions (id, customer_id, plan, account_id, status, event_at, created_at, updated_at) VALUES ($1, 'cus_fam', 'family', $2, 'active', $3, $3, $3)",
      [`sub_${'c'.repeat(26)}`, ownerFam.id, at],
    );
    // Sign in before the family exists, then create the family and flag must_replace = TRUE before syncing:
    // family sync must not seal any product-box (PUT /orgs/.../product-box) under the flagged key.
    const tabFam = worker();
    await tabFam.ask({ type: 'web/signIn', email: ownerFam.email, password: PASSWORD });
    const pageFetch = namedClient(running.fetcherFrom(PAGE), 'console/0.1.0');
    const onPage = (await consoleSignIn({ baseUrl: '', fetcher: pageFetch }, { email: ownerFam.email, password: PASSWORD, deviceId: 'page-fam', deviceName: 'Page' })) as LoginResponse;
    const pageApi = session(pageFetch, onPage);
    await consoleCreateFamily(pageApi, { baseUrl: '', fetcher: pageFetch }, { name: 'Family', collectionName: 'Shared', proof: { email: ownerFam.email, password: PASSWORD } });
    await running.sql.query("DELETE FROM org_member_product_boxes WHERE account_id = $1 AND product = 'passhold'", [ownerFam.id]);
    await running.sql.query("UPDATE product_keys SET must_replace = TRUE WHERE account_id = $1 AND product = 'passhold'", [ownerFam.id]);
    const markFam = tabFam.log.length;
    await tabFam.ask({ type: 'account/sync' });
    expect(unlocked(await tabFam.status()).account?.key).toBe('replace');
    expect(tabFam.log.slice(markFam).filter((line) => /^(PUT|POST) \/orgs\//.test(line))).toEqual([]);

    // Round 3 item 2: unopenable server `box.previous` refuses key replacement (never overwrites `previous`).
    const ownerCorruptPrev = await account('corrupt-prev@example.test');
    const rootCorrupt = await checkRecoveryKey(ownerCorruptPrev.api, ownerCorruptPrev.id, ownerCorruptPrev.recoveryKey);
    await replaceProductKey(ownerCorruptPrev.api, ownerCorruptPrev.productKey, rootCorrupt);
    await running.sql.query("UPDATE product_keys SET must_replace = TRUE WHERE account_id = $1 AND product = 'passhold'", [ownerCorruptPrev.id]);
    let corruptPrevOn = false;
    const logCorruptPrev: string[] = [];
    const fetcherCorruptPrev: Fetcher = namedClient(async (input, init) => {
      const path = String(input).split('?')[0]!;
      const method = init?.method ?? 'GET';
      logCorruptPrev.push(`${method} ${path}`);
      const res = await fromPage(input, init);
      if (corruptPrevOn && method === 'GET' && path.endsWith('/account/keys') && res.ok) {
        const body = (await res.json()) as AccountKeysResponse;
        return new Response(
          JSON.stringify({
            ...body,
            box: body.box ? { ...body.box, previous: { v: 1, iv: 'AAAAAAAAAAAAAAAA', ct: 'AAAAAAAAAAAAAAAAAAAAAA==' } } : null,
          }),
          { status: res.status, headers: { 'content-type': 'application/json' } },
        );
      }
      return res;
    }, 'passhold-web/0.1.0');
    const vaultCorruptPrev = new WebVault({ baseUrl: '', fetcher: fetcherCorruptPrev, deviceName: 'Passhold on the web · test', emit: () => undefined });
    corruptPrevOn = true;
    const markCorruptPrev = logCorruptPrev.length;
    // Sign-in tries to replace under mustReplace, sees unopenable `box.previous`, and MUST refuse without replacing!
    expect(await vaultCorruptPrev.answer({ type: 'web/signIn', email: ownerCorruptPrev.email, password: PASSWORD })).toMatchObject({ ok: false, key: 'error.keyReplaceDue' });
    expect(logCorruptPrev.slice(markCorruptPrev).filter((line) => line === 'POST /account/keys/box/replace')).toEqual([]);
    const [boxCorruptAfter] = await running.sql.query<{ key_generation: number }>("SELECT key_generation FROM product_keys WHERE account_id = $1 AND product = 'passhold'", [ownerCorruptPrev.id]);
    expect(boxCorruptAfter!.key_generation).toBe(2);

    // Round 3 item 3: normal writable sync on Web never drops `previous` on server after an incomplete pull.
    const ownerIncPrev = await account('incomplete-prev@example.test');
    const rootIncPrev = await checkRecoveryKey(ownerIncPrev.api, ownerIncPrev.id, ownerIncPrev.recoveryKey);
    await replaceProductKey(ownerIncPrev.api, ownerIncPrev.productKey, rootIncPrev);
    let forceMorePrev = true;
    const logIncPrev: string[] = [];
    const fetcherIncPrev: Fetcher = namedClient(async (input, init) => {
      const path = String(input).split('?')[0]!;
      const method = init?.method ?? 'GET';
      logIncPrev.push(`${method} ${path}`);
      if (forceMorePrev && method === 'GET' && path.endsWith('/sync')) {
        return new Response(JSON.stringify({ records: [], serverRev: 0, hasMore: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return fromPage(input, init);
    }, 'passhold-web/0.1.0');
    const vaultIncPrev = new WebVault({ baseUrl: '', fetcher: fetcherIncPrev, deviceName: 'Passhold on the web · test', emit: () => undefined });
    expect((await vaultIncPrev.answer({ type: 'web/signIn', email: ownerIncPrev.email, password: PASSWORD })).ok).toBe(true);
    expect(logIncPrev.filter((line) => line === 'DELETE /account/keys/previous')).toEqual([]);
    const [boxIncAfter] = await running.sql.query<{ previous: unknown }>("SELECT previous FROM product_keys WHERE account_id = $1 AND product = 'passhold'", [ownerIncPrev.id]);
    expect(boxIncAfter!.previous).not.toBeNull();
    forceMorePrev = false;

    // Round 3 item 4: unsent local edit AND unsent local deletion survive drain + key replace on Web!
    const ownerEdits = await account('unsent-edit-delete@example.test');
    const rootEdits = await checkRecoveryKey(ownerEdits.api, ownerEdits.id, ownerEdits.recoveryKey);
    const repEdits = await replaceProductKey(ownerEdits.api, ownerEdits.productKey, rootEdits);
    const gen2KeyEdits = await recordsKey(repEdits.productKey.key);
    let stallEditsPush = true;
    let editsReplaced = false;
    const editsPushedUnderGen2: string[] = [];
    const fetcherEdits: Fetcher = namedClient(async (input, init) => {
      const path = String(input).split('?')[0]!;
      const method = init?.method ?? 'GET';
      if (method === 'POST' && path.endsWith('/account/keys/box/replace')) editsReplaced = true;
      if (method === 'POST' && path.endsWith('/sync')) {
        if (stallEditsPush) {
          return new Response(JSON.stringify({ accepted: [], conflicts: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (!editsReplaced && typeof init?.body === 'string') {
          const sent = JSON.parse(init.body) as { records?: Array<Parameters<typeof openLogin>[1]> };
          for (const rec of sent.records ?? []) {
            const opened = (await openLogin(gen2KeyEdits, rec)) ?? (await openWalletItem(gen2KeyEdits, rec));
            if (opened) editsPushedUnderGen2.push(`${opened.title}:${'password' in opened ? opened.password : ''}`);
          }
        }
      }
      return fromPage(input, init);
    }, 'passhold-web/0.1.0');
    const vaultEdits = new WebVault({ baseUrl: '', fetcher: fetcherEdits, deviceName: 'Passhold on the web · test', emit: () => undefined });
    expect((await vaultEdits.answer({ type: 'web/signIn', email: ownerEdits.email, password: PASSWORD })).ok).toBe(true);
    const openEdits = unlocked(((await vaultEdits.answer({ type: 'vault/status' })) as { ok: true; value: VaultStatus }).value);
    const bankItem = openEdits.data.items.find((item) => item.title === 'Bank')!;
    const mailItem = openEdits.data.items.find((item) => item.title === 'Mail')!;
    // Unsent local edit on "Bank" AND unsent permanent deletion on "Mail" BEFORE mustReplace arrives!
    expect(
      (
        await vaultEdits.answer({
          type: 'vault/mutate',
          mutation: {
            op: 'login/update',
            id: bankItem.id,
            draft: { title: 'Bank Edited', username: bankItem.username, password: 'Edited-Local-Password-9!', urls: bankItem.urls, notes: 'kept' },
          },
        })
      ).ok,
    ).toBe(true);
    expect((await vaultEdits.answer({ type: 'vault/mutate', mutation: { op: 'login/trash', id: mailItem.id } })).ok).toBe(true);
    expect((await vaultEdits.answer({ type: 'vault/mutate', mutation: { op: 'login/purge', id: mailItem.id } })).ok).toBe(true);

    // Server flags must_replace = TRUE on Gen 2 and releases pushes.
    stallEditsPush = false;
    await running.sql.query("UPDATE product_keys SET must_replace = TRUE WHERE account_id = $1 AND product = 'passhold'", [ownerEdits.id]);
    expect((await vaultEdits.answer({ type: 'account/sync' })).ok).toBe(true);
    expect(unlocked(((await vaultEdits.answer({ type: 'vault/status' })) as { ok: true; value: VaultStatus }).value).account?.key).toBe('replace');
    expect(editsPushedUnderGen2).toEqual([]);

    // Replace Gen 2 -> Gen 3: drain re-seals ONLY original remote Bank/Mail/Wi-Fi onto Gen 2 (NEVER the edited password!),
    // then Gen 3 sync preserves "Bank Edited" and keeps "Mail" permanently deleted (no zombie resurrection!).
    expect((await vaultEdits.answer({ type: 'key/replace', password: PASSWORD })).ok).toBe(true);
    expect(editsPushedUnderGen2.some((entry) => entry.includes('Edited-Local-Password-9!'))).toBe(false);
    expect((await vaultEdits.answer({ type: 'account/sync' })).ok).toBe(true);

    const verifyEdits = worker();
    await verifyEdits.ask({ type: 'web/signIn', email: ownerEdits.email, password: PASSWORD });
    const verifiedStatus = unlocked(await verifyEdits.status());
    expect(titles(await verifyEdits.status())).toEqual(['Bank Edited', 'Wi-Fi']);
    const verifiedBank = verifiedStatus.data.items.find((item) => item.title === 'Bank Edited')!;
    expect(verifiedBank.notes).toBe('kept');
    expect(await verifyEdits.ask({ type: 'item/reveal', id: verifiedBank.id, place: null, secret: { kind: 'password' } })).toBe('Edited-Local-Password-9!');
  });
});

describe.skipIf(!existsSync(KIT))('web vault passkey root binding, Secure, and key replacement', () => {
  /** Adds an unlocking passkey on the account page and returns it with its PRF answer. */
  async function addAccountPasskey(email: string, { unlocks = true } = {}) {
    const pageFetcher = namedClient(running.fetcherFrom(PAGE), 'console/0.1.0');
    const pageAt = { baseUrl: '', fetcher: pageFetcher };
    const signed = await consoleSignIn(pageAt, { email, password: PASSWORD, deviceId: `page-${email}`, deviceName: 'Account page' });
    if ('secondStep' in signed) throw new Error('unexpected second step');
    const api = session(pageFetcher, signed);
    let soft!: ReturnType<Kit['softPasskey']>;
    const view = await consoleAddPasskey(api, pageAt, {
      proof: { email, password: PASSWORD },
      name: 'Web Test Passkey',
      make: async (options: PasskeyCreationOptions) => {
        soft = kitModule.softPasskey(options.publicKey as { challenge: string; user: { id: string } }, { origin: PAGE, rpId: 'localhost' });
        return {
          answer: soft.registration() as unknown as PasskeyAnswer,
          prf: unlocks ? soft.prf(PASSKEY_PRF_INPUT) : null,
        };
      },
    });
    return {
      soft,
      id: view.id,
      prfBytes: soft.prf(PASSKEY_PRF_INPUT),
      prfBase64: toBase64(soft.prf(PASSKEY_PRF_INPUT)),
      touch: (options: PasskeySignInOptions) => ({
        challengeId: options.challengeId,
        answer: soft.assertion(options.publicKey.challenge, { clientData: { origin: WEB }, rpId: 'localhost' }) as unknown as PasskeyAnswer,
        prf: toBase64(soft.prf(PASSKEY_PRF_INPUT)),
      }),
    };
  }

  it('1. fresh web sign-in by account passkey writes immediately when bound, and stays read-only when server swaps box', async () => {
    const owner = await account('pk-fresh@example.test');
    const pk = await addAccountPasskey(owner.email);

    // Honest bound box: writable right away.
    const honest = worker();
    const opts1 = await honest.ask<PasskeySignInOptions>({ type: 'account/passkeyChallenge' });
    await honest.ask({ type: 'web/passkey', touch: pk.touch(opts1) });
    expect(unlocked(await honest.status()).account?.key).toBe('bound');
    await honest.ask({ type: 'vault/mutate', mutation: { op: 'login/add', draft } });
    await honest.ask({ type: 'account/sync' });
    expect(honest.writes()).toContain('POST /sync');

    // Hostile server swaps box and strips binding: read-only, zero writes.
    const hostile = worker(async (keys) => stripped(await swapped(keys)));
    const opts2 = await hostile.ask<PasskeySignInOptions>({ type: 'account/passkeyChallenge' });
    await hostile.ask({ type: 'web/passkey', touch: pk.touch(opts2) });
    expect(unlocked(await hostile.status()).account?.key).toBe('unconfirmed');
    const mark = hostile.log.length;
    expect(await hostile.refused({ type: 'vault/mutate', mutation: { op: 'login/add', draft } })).toBe('error.keyUnconfirmed');
    await hostile.ask({ type: 'account/sync' });
    expect(hostile.writes(mark)).toEqual([]);

    // Hostile server swaps box while leaving original binding beside it: refused, opens nothing.
    const forged = worker(swapped);
    const opts3 = await forged.ask<PasskeySignInOptions>({ type: 'account/passkeyChallenge' });
    expect(await forged.refused({ type: 'web/passkey', touch: pk.touch(opts3) })).toBe('error.keyRefused');
    expect((await forged.status()).state).not.toBe('unlocked');
  });

  it('2 & 3. refuses replayed older-root or unpinned-root passkey wrap during Secure', async () => {
    const owner = await account('pk-root-guard@example.test');
    const pk = await addAccountPasskey(owner.email);
    const foreignRoot = await newAccountRoot();
    const foreignWrap = await wrapRootUnderPasskey(foreignRoot, pk.prfBytes, owner.id, pk.id);

    let mode: 'stripped' | 'replay-mismatch' | 'replay-both' = 'stripped';
    const tab = worker((keys) => {
      const base = stripped(keys);
      if (mode === 'replay-mismatch') {
        return { ...base, passkeyWraps: [{ id: pk.id, rootWrap: foreignWrap }] };
      }
      if (mode === 'replay-both') {
        return {
          ...base,
          root: { ...base.root!, publicKey: foreignRoot.publicKey },
          passkeyWraps: [{ id: pk.id, rootWrap: foreignWrap }],
        };
      }
      return base;
    });
    const opts = await tab.ask<PasskeySignInOptions>({ type: 'account/passkeyChallenge' });
    await tab.ask({ type: 'web/passkey', touch: pk.touch(opts) });
    expect(unlocked(await tab.status()).account?.key).toBe('unconfirmed');

    // Passkey opens a root that disagrees with server-reported root -> refused, zero writes.
    mode = 'replay-mismatch';
    const mark1 = tab.log.length;
    expect(await tab.refused({ type: 'key/secure', passkey: { credentialId: pk.id, prf: pk.prfBase64 } })).toBe('error.accountServerWrong');
    expect(tab.writes(mark1)).toEqual([]);

    // Server replays both root.publicKey and passkeyWrap of a root never pinned by this sitting -> refused, zero writes.
    mode = 'replay-both';
    const mark2 = tab.log.length;
    expect(await tab.refused({ type: 'key/secure', passkey: { credentialId: pk.id, prf: pk.prfBase64 } })).toBe('error.accountRootChanged');
    expect(tab.writes(mark2)).toEqual([]);
  });

  it('4. mustReplace arriving mid-sitting stops writes even if server drops flag, and replaces with account passkey', async () => {
    const owner = await account('pk-replace@example.test');
    const pk = await addAccountPasskey(owner.email);
    // Also seed a stale `passhold.passkey` record to verify point 6 cleanup from Web Vault too.
    const staleCredId = toBase64(new Uint8Array(16).fill(9));
    const stalePrf = new Uint8Array(32).fill(5);
    const staleId = passkeyRecordId(staleCredId);
    const staleBox = await wrapForPasskey(owner.productKey.key, stalePrf, staleId);
    await owner.api.push([{ id: staleId, kind: PASSKEY_KIND, serverRev: 0, rev: 1, deleted: false, updatedAt: Date.now(), deviceId: 'other', box: staleBox }]);

    const tab = worker();
    const opts = await tab.ask<PasskeySignInOptions>({ type: 'account/passkeyChallenge' });
    await tab.ask({ type: 'web/passkey', touch: pk.touch(opts) });
    expect(unlocked(await tab.status()).account?.key).toBe('bound');
    expect(await tab.ask<{ credentialIds: string[] }>({ type: 'key/passkeys' })).toEqual({ credentialIds: [pk.id] });

    // Server sets must_replace during sitting with no root in memory -> writes stop.
    await running.sql.query("UPDATE product_keys SET must_replace = TRUE WHERE account_id = $1 AND product = 'passhold'", [owner.id]);
    await tab.ask({ type: 'account/sync' });
    expect(unlocked(await tab.status()).account?.key).toBe('replace');

    // Hostile server drops must_replace before user touches passkey -> MUST STILL refuse writes under old key!
    await running.sql.query("UPDATE product_keys SET must_replace = FALSE WHERE account_id = $1 AND product = 'passhold'", [owner.id]);
    const markDropped = tab.log.length;
    expect(await tab.refused({ type: 'vault/mutate', mutation: { op: 'login/add', draft } })).toBe('error.keyReplaceDue');
    await tab.ask({ type: 'account/sync' });
    expect(tab.writes(markDropped)).toEqual([]);

    // Touch account passkey -> replaces key cleanly, tombstones stale `passhold.passkey`, and becomes writable under Gen 2.
    await tab.ask({ type: 'key/replace', passkey: { credentialId: pk.id, prf: pk.prfBase64 } });
    expect(unlocked(await tab.status()).account?.key).toBe('bound');
    const [boxRow] = await running.sql.query<{ key_generation: number }>("SELECT key_generation FROM product_keys WHERE account_id = $1 AND product = 'passhold'", [owner.id]);
    expect(Number(boxRow!.key_generation)).toBe(2);
    const [staleRow] = await running.sql.query<{ deleted: boolean; box: unknown }>('SELECT deleted, box FROM records WHERE account_id = $1 AND id = $2', [owner.id, staleId]);
    expect(staleRow).toEqual({ deleted: true, box: null });

    await tab.ask({ type: 'vault/mutate', mutation: { op: 'login/add', draft } });
    await tab.ask({ type: 'account/sync' });
    expect(titles(await tab.status())).toEqual(['Bank', 'Mail', 'Shop', 'Wi-Fi']);
  });

  it('5. Secure by passkey works on a passwordless account and refuses passkeys without root wrap or wrong PRF', async () => {
    const owner = await account('pk-secure-nopw@example.test');
    const pk = await addAccountPasskey(owner.email);
    const signInOnly = await addAccountPasskey(owner.email, { unlocks: false });
    // Convert account to passwordless (no password_wrap, auth_method = provider), like a Google/GitHub account.
    await running.sql.query(
      `UPDATE accounts SET auth_method = 'provider', auth_hash = NULL, auth_salt = NULL, kdf_algorithm = NULL,
              kdf_iterations = NULL, kdf_salt = NULL, protected_key = NULL WHERE id = $1`,
      [owner.id],
    );
    await running.sql.query('UPDATE account_roots SET password_wrap = NULL WHERE account_id = $1', [owner.id]);

    let strip = true;
    const tab = worker((keys) => (strip ? stripped(keys) : keys));
    const opts = await tab.ask<PasskeySignInOptions>({ type: 'account/passkeyChallenge' });
    await tab.ask({ type: 'web/passkey', touch: pk.touch(opts) });
    expect(unlocked(await tab.status()).account?.key).toBe('unconfirmed');
    expect(unlocked(await tab.status()).account?.passwordless).toBe(true);

    const markBad = tab.log.length;
    // Passkey without root wrap -> refused clearly, zero writes.
    expect(await tab.refused({ type: 'key/secure', passkey: { credentialId: signInOnly.id, prf: signInOnly.prfBase64 }, andEnd: true })).toBe('error.passkeyNoUnlock');
    // Missing PRF -> refused clearly, zero writes.
    expect(await tab.refused({ type: 'key/secure', passkey: { credentialId: pk.id, prf: null }, andEnd: true })).toBe('error.passkeyNoPrf');
    // Wrong PRF bytes -> refused clearly, zero writes.
    expect(await tab.refused({ type: 'key/secure', passkey: { credentialId: pk.id, prf: toBase64(new Uint8Array(32).fill(42)) }, andEnd: true })).toBe('error.passkeyWrong');
    expect(tab.writes(markBad)).toEqual([]);

    // Valid account passkey on passwordless account -> Secure succeeds and vault becomes writable.
    strip = false;
    await tab.ask({ type: 'key/secure', passkey: { credentialId: pk.id, prf: pk.prfBase64 }, andEnd: true });
    expect(unlocked(await tab.status()).account?.key).toBe('bound');
    await tab.ask({ type: 'vault/mutate', mutation: { op: 'login/add', draft } });
    await tab.ask({ type: 'account/sync' });
    expect(titles(await tab.status())).toEqual(['Bank', 'Mail', 'Shop', 'Wi-Fi']);
  });

  it('retries stale passkey clearing in the same sitting without deleting passkeys enrolled under the new key', async () => {
    const owner = await account('pk-retry-cutoff@example.test');
    const pk = await addAccountPasskey(owner.email);
    const oldCredId = toBase64(new Uint8Array(16).fill(1));
    const oldId = passkeyRecordId(oldCredId);
    const oldBox = await wrapForPasskey(owner.productKey.key, new Uint8Array(32).fill(2), oldId);
    await owner.api.push([{ id: oldId, kind: PASSKEY_KIND, serverRev: 0, rev: 1, deleted: false, updatedAt: Date.now(), deviceId: 'old', box: oldBox }]);

    let failPush = false;
    const fromPage = running.fetcherFrom(WEB);
    const fetcher: Fetcher = namedClient(async (input, init) => {
      const path = String(input).split('?')[0]!;
      if (failPush && init?.method === 'POST' && path.endsWith('/sync')) {
        return new Response(JSON.stringify({ error: 'unavailable', message: 'held' }), { status: 503, headers: { 'content-type': 'application/json' } });
      }
      return fromPage(input, init);
    }, 'passhold-web/0.1.0');
    const vault = new WebVault({ baseUrl: '', fetcher, deviceName: 'Passhold on the web · test', emit: () => undefined });
    const opts = ((await vault.answer({ type: 'account/passkeyChallenge' })) as { ok: true; value: PasskeySignInOptions }).value;
    expect((await vault.answer({ type: 'web/passkey', touch: pk.touch(opts) })).ok).toBe(true);

    // Flag must_replace and sync; then block POST /sync so the first passkey clear inside key/replace fails.
    await running.sql.query("UPDATE product_keys SET must_replace = TRUE WHERE account_id = $1 AND product = 'passhold'", [owner.id]);
    expect((await vault.answer({ type: 'account/sync' })).ok).toBe(true);
    failPush = true;
    await vault.answer({ type: 'key/replace', passkey: { credentialId: pk.id, prf: pk.prfBase64 } }).catch(() => undefined);
    // Old passkey record is still live because push failed.
    const [oldStillLive] = await running.sql.query<{ deleted: boolean }>('SELECT deleted FROM records WHERE account_id = $1 AND id = $2', [owner.id, oldId]);
    expect(oldStillLive!.deleted).toBe(false);

    // Meanwhile another device signs in on Gen 2 and enrolls a brand-new passkey wrap (serverRev > cutoff).
    const otherSigned = (await beginLogin(
      '',
      { email: owner.email, authHash: (await deriveAccountKeys(PASSWORD, await prelogin('', owner.email, browser))).authHash, deviceId: 'other-b', deviceName: 'Other' },
      browser,
    )) as LoginResponse;
    const otherApi = session(browser, otherSigned);
    const newCredId = toBase64(new Uint8Array(16).fill(8));
    const newId = passkeyRecordId(newCredId);
    const newBox = await wrapForPasskey(owner.productKey.key, new Uint8Array(32).fill(9), newId);
    expect((await otherApi.push([{ id: newId, kind: PASSKEY_KIND, serverRev: 0, rev: 1, deleted: false, updatedAt: Date.now(), deviceId: 'other-b', box: newBox }])).accepted).toHaveLength(1);

    // Push recovers: Web Vault syncs -> retries clearServerPasskeys in the same sitting -> oldId is tombstoned, newId MUST stay live!
    failPush = false;
    expect((await vault.answer({ type: 'account/sync' })).ok).toBe(true);
    const [oldAfter] = await running.sql.query<{ deleted: boolean; box: unknown }>('SELECT deleted, box FROM records WHERE account_id = $1 AND id = $2', [owner.id, oldId]);
    const [newAfter] = await running.sql.query<{ deleted: boolean; box: unknown }>('SELECT deleted, box FROM records WHERE account_id = $1 AND id = $2', [owner.id, newId]);
    expect(oldAfter).toEqual({ deleted: true, box: null });
    expect(newAfter!.deleted).toBe(false);
    expect(newAfter!.box).not.toBeNull();
  });

  it('syncNow joining an in-flight sync never cancels a scheduled timer for edits made mid-sync', async () => {
    const owner = await account('sync-timer-join@example.test');
    let pauseFirstPull = false;
    let releasePull!: () => void;
    let pullPaused!: () => void;
    const pullReached = new Promise<void>((resolve) => {
      pullPaused = resolve;
    });
    const pullGate = new Promise<void>((resolve) => {
      releasePull = resolve;
    });

    const fromPage = running.fetcherFrom(WEB);
    const fetcher: Fetcher = namedClient(async (input, init) => {
      const path = String(input).split('?')[0]!;
      if (pauseFirstPull && (init?.method ?? 'GET') === 'GET' && path.endsWith('/sync')) {
        pauseFirstPull = false;
        pullPaused();
        await pullGate;
      }
      return fromPage(input, init);
    }, 'passhold-web/0.1.0');
    const vault = new WebVault({ baseUrl: '', fetcher, deviceName: 'Passhold on the web · test', emit: () => undefined });
    expect((await vault.answer({ type: 'web/signIn', email: owner.email, password: PASSWORD })).ok).toBe(true);

    // Start round #1 and pause it mid-flight on GET /sync.
    pauseFirstPull = true;
    const round1 = vault.answer({ type: 'account/sync' });
    await pullReached;

    // User adds a login while round #1 is in flight (schedules syncTimer at 150ms),
    // then another caller triggers syncNow() while round #1 is STILL running!
    expect((await vault.answer({ type: 'vault/mutate', mutation: { op: 'login/add', draft } })).ok).toBe(true);
    const joined = vault.answer({ type: 'account/sync' });

    // Release round #1: both promises settle, and the scheduled timer MUST fire automatically shortly after to push `draft`!
    releasePull();
    expect((await round1).ok).toBe(true);
    expect((await joined).ok).toBe(true);

    // Wait for the scheduled timer round to complete without calling account/sync again.
    await new Promise((done) => setTimeout(done, 600));
    const check = worker();
    await check.ask({ type: 'web/signIn', email: owner.email, password: PASSWORD });
    expect(titles(await check.status())).toEqual(['Bank', 'Mail', 'Shop', 'Wi-Fi']);
  });

  it('timer firing mid-sync schedules a follow-up round, and failed Secure still re-schedules sync in finally', async () => {
    // Subcase A: scheduleSync(150) timer fires WHILE round #1 is STILL paused on GET /sync ->
    // round #2 MUST run automatically right after round #1 finishes and push the mid-sync edit!
    const owner = await account('timer-fires-midsync@example.test');
    let pauseFirstPull = false;
    let releasePull!: () => void;
    let pullPaused!: () => void;
    const pullReached = new Promise<void>((resolve) => {
      pullPaused = resolve;
    });
    const pullGate = new Promise<void>((resolve) => {
      releasePull = resolve;
    });

    const fromPage = running.fetcherFrom(WEB);
    const fetcher: Fetcher = namedClient(async (input, init) => {
      const path = String(input).split('?')[0]!;
      if (pauseFirstPull && (init?.method ?? 'GET') === 'GET' && path.endsWith('/sync')) {
        pauseFirstPull = false;
        pullPaused();
        await pullGate;
      }
      return fromPage(input, init);
    }, 'passhold-web/0.1.0');
    const vault = new WebVault({ baseUrl: '', fetcher, deviceName: 'Passhold on the web · test', emit: () => undefined });
    expect((await vault.answer({ type: 'web/signIn', email: owner.email, password: PASSWORD })).ok).toBe(true);

    pauseFirstPull = true;
    const round1 = vault.answer({ type: 'account/sync' });
    await pullReached;
    // Mutate mid-sync (arms 150ms timer), then wait 260ms while round #1 is STILL paused so the timer actually fires mid-sync!
    expect((await vault.answer({ type: 'vault/mutate', mutation: { op: 'login/add', draft } })).ok).toBe(true);
    await new Promise((done) => setTimeout(done, 260));
    releasePull();
    expect((await round1).ok).toBe(true);

    // Wait for the automatic follow-up round triggered by syncAgain -> draft must reach server without another account/sync call.
    await new Promise((done) => setTimeout(done, 400));
    const verify = worker();
    await verify.ask({ type: 'web/signIn', email: owner.email, password: PASSWORD });
    expect(titles(await verify.status())).toEqual(['Bank', 'Mail', 'Shop', 'Wi-Fi']);

    // Subcase B: when a scheduled sync timer is armed and key/secure fails with `error.keySecureSkipped`,
    // `finally` MUST re-schedule the cancelled timer so the sync still fires without waiting!
    const ownerSkip = await account('secure-skip-finally@example.test');
    const skipLog: string[] = [];
    class ArmedWebVault extends WebVault {
      armSync(delay: number): void {
        this.scheduleSync(delay);
      }
    }
    const skipVault = new ArmedWebVault({
      baseUrl: '',
      fetcher: through(async (keys) => stripped(await swapped(keys)), skipLog),
      deviceName: 'Passhold on the web · test',
      emit: () => undefined,
    });
    expect((await skipVault.answer({ type: 'web/signIn', email: ownerSkip.email, password: PASSWORD })).ok).toBe(true);
    skipVault.armSync(250);
    expect(await skipVault.answer({ type: 'key/secure', password: PASSWORD, andEnd: true })).toMatchObject({ ok: false, key: 'error.keySecureSkipped' });
    const afterRefused = skipLog.length;
    await new Promise((done) => setTimeout(done, 350));
    expect(skipLog.slice(afterRefused)).toContain('GET /sync');
    expect(skipLog.slice(afterRefused).filter((line) => /^(POST|PUT|DELETE) \/(sync|account\/keys|orgs\/)/.test(line))).toEqual([]);
  });
});
