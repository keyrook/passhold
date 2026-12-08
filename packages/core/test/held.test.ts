/**
 * What a device keeps of the root's word for Passhold's key (`account/held.ts`),
 * and what it refuses with it: a chain forged from the key it holds to another,
 * a box put back from before its key was replaced, and a root it moved off,
 * replayed by a server that kept them. The kit's server plays the hostile one;
 * the public tree has no kit, and those are skipped there.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  beginLogin,
  checkRecoveryKey,
  consoleReplaceRoot,
  consoleSignIn,
  createAccount,
  deriveAccountKeys,
  generateRecoveryKey,
  HttpSyncAdapter,
  namedClient,
  newAccountRoot,
  openProductKey,
  prelogin,
  replaceProductKey,
  startRegistration,
  wrapRootUnderPasskey,
  type AccountKeysResponse,
  type Fetcher,
  type LoginResponse,
  type ProductKey,
  type Tokens,
} from '@keyrook/account';
import { describe, expect, it } from 'vitest';
import {
  accountRootFromPasskey,
  cleanHeld,
  exportDataKey,
  GRANDFATHER_UNTIL,
  heldAfter,
  heldKeyOf,
  heldMade,
  heldOf,
  isPreviousKeyVouched,
  keyWritable,
  pinnedOf,
  PRODUCT,
  rootsOf,
  type AccountLink,
  type HeldBinding,
} from '@passhold/core';

const KIT = resolve(import.meta.dirname, '../../../vendor/keyrook-account-kit/server-kit.mjs');
const ORIGIN = 'chrome-extension://passholdtestextensionidaaaaaaaaa';
const PAGE = 'http://localhost:5174';
const PASSWORD = 'Correct-Horse-Battery-9!';
const R1 = 'BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1=';
const R2 = 'BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA2=';

const vouched: HeldBinding = { vouched: true, generation: 2, chain: [], replacedChecks: [], bound: true };

describe('what a device keeps of the root’s word', () => {
  it('takes a key held from before this build as its own only when the build first ran here before the date', () => {
    const link = { productKey: 'AAAA', keyGeneration: 3 };
    expect(heldOf(link, GRANDFATHER_UNTIL - 1)).toEqual({ vouched: true, generation: 3, chain: [], replacedChecks: [], bound: false });
    // First seen by this build after the date, it may be one a server swapped in meanwhile: read only until bound.
    expect(heldOf(link, GRANDFATHER_UNTIL)?.vouched).toBe(false);
    expect(heldOf({ ...link, held: vouched }, GRANDFATHER_UNTIL + 1)).toBe(vouched);
    expect(heldOf({ keyGeneration: 1 }, 0)).toBeNull();
    expect(heldOf(null, 0)).toBeNull();
  });

  it('reads back nothing malformed as the root’s word, and no binding for a key it does not vouch for', () => {
    expect(cleanHeld({ vouched: 'yes', generation: 1 })).toBeUndefined();
    expect(cleanHeld({ vouched: true, generation: 0 })).toBeUndefined();
    expect(cleanHeld({ vouched: true, generation: '2' })).toBeUndefined();
    expect(cleanHeld(null)).toBeUndefined();
    expect(cleanHeld({ vouched: false, generation: null, bound: true })?.bound).toBe(false);
    const read = cleanHeld({
      vouched: true,
      generation: 2,
      chain: [{ generation: 1, value: 'v', previous: '', tag: 't' }, { generation: 0, value: 'v', previous: '', tag: 't' }, 'nonsense', { generation: 2, value: 7 }],
      replacedChecks: ['c', 7, ''],
      bound: true,
    });
    expect(read).toEqual({ vouched: true, generation: 2, chain: [{ generation: 1, value: 'v', previous: '', tag: 't' }], replacedChecks: ['c'], bound: true });
  });

  it('records a generation only from a binding checked or made, and writes under no key it does not vouch for', () => {
    const key = { keyGeneration: 4, chain: [], replacedChecks: [] } as unknown as ProductKey;
    expect(heldAfter({ ...key, vouched: false }, 'checked')).toMatchObject({ vouched: false, generation: null, bound: false });
    expect(heldAfter({ ...key, vouched: true }, 'unbound', vouched)).toMatchObject({ vouched: true, generation: 2, bound: false });
    expect(heldAfter({ ...key, vouched: true }, 'checked', vouched)).toMatchObject({ vouched: true, generation: 4, bound: true });
    expect(heldMade({ ...key, vouched: true })).toMatchObject({ generation: 4, bound: true });
    expect(heldAfter({ ...key, vouched: true, mustReplace: true }, 'unbound', vouched)).toMatchObject({ vouched: true, bound: false, mustReplace: true });
    expect(cleanHeld({ vouched: true, generation: 2, chain: [], replacedChecks: [], bound: false, mustReplace: true })?.mustReplace).toBe(true);
    expect(cleanHeld({ vouched: true, generation: 2, chain: [], replacedChecks: [], bound: false, mustReplace: 'yes' })?.mustReplace).toBeUndefined();
    expect(keyWritable({ productKey: 'AAAA', held: { ...vouched, vouched: false } })).toBe(false);
    expect(keyWritable({ productKey: 'AAAA' })).toBe(false);
    expect(keyWritable({ productKey: 'AAAA', held: vouched })).toBe(true);
    // Legacy 0.8.2 links lack previousKeyVouched: only vouched when agentsMovePending is true; explicit false always wins.
    expect(isPreviousKeyVouched({ previousKey: null })).toBe(false);
    expect(isPreviousKeyVouched({ previousKey: 'AAAA', previousKeyVouched: true })).toBe(true);
    expect(isPreviousKeyVouched({ previousKey: 'AAAA', previousKeyVouched: false, agentsMovePending: true })).toBe(false);
    expect(isPreviousKeyVouched({ previousKey: 'AAAA', agentsMovePending: true })).toBe(true);
    expect(isPreviousKeyVouched({ previousKey: 'AAAA' })).toBe(false);
  });

  it('keeps its own record of roots, oldest first, the pinned one last, and passes nothing else as pinned', async () => {
    expect(rootsOf({ root: R2, rootsLeft: [R1, R2] })).toEqual([R1, R2]);
    expect(rootsOf({ root: R2 })).toEqual([R2]);
    expect(rootsOf({ rootsLeft: [R1] })).toEqual([]);
    expect(pinnedOf({ root: R2, rootsLeft: [R1] })).toEqual({ root: R2, roots: [R1, R2] });
    expect(pinnedOf({})).toBeUndefined();
    // A key nobody vouches for is never handed to the flows as held: they would take its box's word for it.
    expect(await heldKeyOf({ productKey: 'AAAA' }, { ...vouched, vouched: false })).toBeUndefined();
  });

  it('opens an account root from passkeyWraps and reports server root mismatches and error codes', async () => {
    const accountId = 'acc-1';
    const credId = 'cred_aaaaaaaaaaaaaaaaaaaaaa';
    const prf = new Uint8Array(32).fill(7);
    const root = await newAccountRoot();
    const otherRoot = await newAccountRoot();
    const rootWrap = await wrapRootUnderPasskey(root, prf, accountId, credId);

    const apiWith = (response: Partial<AccountKeysResponse>): HttpSyncAdapter =>
      ({
        accountKeys: async () => ({
          accountId,
          root: { publicKey: root.publicKey, generation: 1, passwordWrap: null, recoveryWrap: null, sheetVerifiedAt: null },
          box: null,
          passkeyWraps: [{ id: credId, rootWrap }],
          ...response,
        }),
      }) as unknown as HttpSyncAdapter;

    // Matching wrap opens the root and returns both the opened root and reportedRoot.
    const opened = await accountRootFromPasskey(apiWith({}), accountId, { credentialId: credId, prf });
    expect(opened.root.publicKey).toBe(root.publicKey);
    expect(opened.reportedRoot).toBe(root.publicKey);

    // Server reports a different root publicKey: returned as reportedRoot so callers enforce pinning and mismatch checks.
    const mismatched = await accountRootFromPasskey(
      apiWith({ root: { publicKey: otherRoot.publicKey, generation: 2, passwordWrap: null, recoveryWrap: null, sheetVerifiedAt: null } }),
      accountId,
      { credentialId: credId, prf },
    );
    expect(mismatched.root.publicKey).toBe(root.publicKey);
    expect(mismatched.reportedRoot).toBe(otherRoot.publicKey);

    // Missing or wrong-length PRF -> passkeyNoPrf.
    await expect(accountRootFromPasskey(apiWith({}), accountId, { credentialId: credId, prf: null })).rejects.toMatchObject({ code: 'passkeyNoPrf' });
    await expect(accountRootFromPasskey(apiWith({}), accountId, { credentialId: credId, prf: new Uint8Array(16) })).rejects.toMatchObject({ code: 'passkeyNoPrf' });

    // Credential not in passkeyWraps -> passkeyNoUnlock.
    await expect(accountRootFromPasskey(apiWith({ passkeyWraps: [] }), accountId, { credentialId: credId, prf })).rejects.toMatchObject({ code: 'passkeyNoUnlock' });
    await expect(accountRootFromPasskey(apiWith({ passkeyWraps: undefined }), accountId, { credentialId: credId, prf })).rejects.toMatchObject({ code: 'passkeyNoUnlock' });

    // Wrong PRF bytes -> passkeyWrong.
    await expect(accountRootFromPasskey(apiWith({}), accountId, { credentialId: credId, prf: new Uint8Array(32).fill(9) })).rejects.toMatchObject({ code: 'passkeyWrong' });

    // Wrong account id -> rejects.
    await expect(accountRootFromPasskey(apiWith({ accountId: 'acc-other' }), accountId, { credentialId: credId, prf })).rejects.toThrow();
  });
});

function connect(fetcher: Fetcher, answer: Pick<LoginResponse, 'accessToken' | 'refreshToken'>): HttpSyncAdapter {
  let tokens: Tokens | null = { accessToken: answer.accessToken, refreshToken: answer.refreshToken };
  return new HttpSyncAdapter({ baseUrl: '', fetcher, tokens: { get: async () => tokens, set: async (next) => void (tokens = next), clear: async () => void (tokens = null) } });
}

/** A fetcher through which the server says of Passhold's key what `bend` makes of it. */
const bending = (fetcher: Fetcher, bend: (keys: AccountKeysResponse) => AccountKeysResponse): Fetcher => async (input, init) => {
  const answer = await fetcher(input, init);
  if ((init?.method ?? 'GET') !== 'GET' || String(input).split('?')[0] !== '/account/keys' || !answer.ok) return answer;
  return new Response(JSON.stringify(bend((await answer.json()) as AccountKeysResponse)), { status: answer.status, headers: { 'content-type': 'application/json' } });
};

/** The link a device keeps for a key the flows opened or made: what Passhold's extension and desktop seal into the vault. */
async function linkOf(key: ProductKey, rootsLeft: string[] = []): Promise<AccountLink> {
  return {
    accountId: key.accountId,
    productKey: await exportDataKey(key.key),
    keyGeneration: key.keyGeneration,
    root: key.root,
    rootGeneration: key.rootGeneration,
    sheetVerifiedAt: key.sheetVerifiedAt,
    rootsLeft,
  } as unknown as AccountLink;
}

describe.skipIf(!existsSync(KIT))('the root’s word, from a server that bends it', () => {
  async function setUp(email: string) {
    const kit = (await import(/* @vite-ignore */ KIT)) as { startServer(options: Record<string, unknown>): Promise<{ fetcherFrom(origin: string): Fetcher; codeFor(email: string): string | undefined; close(): Promise<void>; sql: { query<T>(text: string, values?: unknown[]): Promise<T[]> } }> };
    const running = await kit.startServer({ products: { passhold: [ORIGIN], console: [PAGE] }, consoleUrl: PAGE });
    const browser = namedClient(running.fetcherFrom(ORIGIN), 'passhold/0.9.0');
    await startRegistration('', email, browser);
    const made = await createAccount({ baseUrl: '', fetcher: browser }, { email, code: running.codeFor(email)!, password: PASSWORD, product: PRODUCT, deviceId: 'browser', deviceName: 'Passhold · test' });
    const keys = await deriveAccountKeys(PASSWORD, await prelogin('', email, browser));
    /** A sign-in as the extension makes one, through whatever server `bend` plays. */
    const signIn = async (bend?: (served: AccountKeysResponse) => AccountKeysResponse) => {
      const through = bend ? bending(browser, bend) : browser;
      return connect(through, (await beginLogin('', { email, authHash: keys.authHash, deviceId: 'browser', deviceName: 'Passhold · test' }, through)) as LoginResponse);
    };
    return { running, browser, made, keys, signIn, accountId: made.productKey.accountId };
  }

  it('refuses a chain forged from the key it holds, and takes the one the root made', async () => {
    const { running, made, keys, signIn, accountId } = await setUp('chain@example.test');
    const api = await signIn();
    const root = await checkRecoveryKey(api, accountId, made.recoveryKey);
    const held = heldMade(made.productKey);
    const pinned = pinnedOf(await linkOf(made.productKey))!;
    // Replaced twice while this device was away: the box's binding names the key between, not the one it holds, so
    // only the chain can carry it from its key to the box's.
    const between = await replaceProductKey(api, made.productKey, root);
    const replaced = await replaceProductKey(api, between.productKey, root);
    const holding = { key: made.productKey.key, generation: held.generation, chain: held.chain, replacedChecks: held.replacedChecks };

    // Each link of the line from the key it holds to the box's, its tag changed: no root made that line.
    const forged = await openProductKey(await signIn((served) => ({ ...served, box: { ...served.box!, chain: (served.box!.chain ?? []).map((link) => ({ ...link, tag: (link.tag[0] === 'A' ? 'B' : 'A') + link.tag.slice(1) })) } })), {
      accountId,
      product: PRODUCT,
      unlockWith: { keys },
      held: holding,
      pinned,
    });
    expect(forged).toMatchObject({ status: 'refused' });

    // The line as the root made it: the new key, checked, with the one it held handed back to move what it sealed.
    const taken = await openProductKey(await signIn(), { accountId, product: PRODUCT, unlockWith: { keys }, held: holding, pinned });
    expect(taken).toMatchObject({ status: 'open', outcome: 'checked' });
    if (taken.status !== 'open') throw new Error(taken.status);
    expect(await exportDataKey(taken.productKey.key)).toBe(await exportDataKey(replaced.productKey.key));
    expect(heldAfter(taken.productKey, taken.outcome, held)).toMatchObject({ vouched: true, generation: replaced.productKey.keyGeneration, bound: true });
    await running.close();
  });

  it('refuses the box from before its key was replaced, put back with the binding that named it then', async () => {
    const { running, made, keys, signIn, accountId } = await setUp('behind@example.test');
    const api = await signIn();
    const before = await api.accountKeys();
    const root = await checkRecoveryKey(api, accountId, made.recoveryKey);
    const replaced = await replaceProductKey(api, made.productKey, root);
    const held = heldMade(replaced.productKey);
    const opened = await openProductKey(await signIn((served) => ({ ...served, box: before.box })), {
      accountId,
      product: PRODUCT,
      unlockWith: { keys },
      held: { key: replaced.productKey.key, generation: held.generation, chain: held.chain, replacedChecks: held.replacedChecks },
      pinned: pinnedOf(await linkOf(replaced.productKey))!,
    });
    expect(opened).toMatchObject({ status: 'refused' });
    await running.close();
  });

  it('never goes back to a root it moved off, whatever the password opens and whatever pin the server holds', async () => {
    const { running, made, keys, accountId, signIn } = await setUp('older-root@example.test');
    const asItIs = async () => {
      const [rootRow] = await running.sql.query<Record<string, unknown>>('SELECT * FROM account_roots WHERE account_id = $1', [accountId]);
      const [boxRow] = await running.sql.query<Record<string, unknown>>("SELECT * FROM product_keys WHERE account_id = $1 AND product = 'passhold'", [accountId]);
      return { rootRow: rootRow!, boxRow: boxRow! };
    };
    const old = await asItIs();
    // The root replaced on the account's page, every product's box sealed again to the new one.
    const page = namedClient(running.fetcherFrom(PAGE), 'console/0.1.0');
    const onPage = (await consoleSignIn({ baseUrl: '', fetcher: page }, { email: 'older-root@example.test', password: PASSWORD, deviceId: 'page', deviceName: 'Page' })) as LoginResponse;
    await consoleReplaceRoot(connect(page, onPage), { baseUrl: '', fetcher: page }, { proof: { email: 'older-root@example.test', password: PASSWORD }, leaked: true, recoveryKey: generateRecoveryKey() });
    const [newRoot] = await running.sql.query<{ public_key: string }>('SELECT public_key FROM account_roots WHERE account_id = $1', [accountId]);
    // The device moved with it: its own record names both roots, the new one pinned.
    const link = await linkOf({ ...made.productKey, root: newRoot!.public_key }, [made.productKey.root]);
    const held = heldMade(made.productKey);
    const holding = { key: made.productKey.key, generation: held.generation, chain: held.chain, replacedChecks: held.replacedChecks };

    // A server that kept the old root, its wraps and the box sealed to it, and hands them back.
    for (const [table, row, where] of [
      ['account_roots', old.rootRow, 'account_id = $1'],
      ['product_keys', old.boxRow, "account_id = $1 AND product = 'passhold'"],
    ] as const) {
      const columns = Object.keys(row).filter((column) => column !== 'account_id' && column !== 'product');
      const values = columns.map((column) => (row[column] !== null && typeof row[column] === 'object' ? JSON.stringify(row[column]) : row[column]));
      await running.sql.query(`UPDATE ${table} SET ${columns.map((column, at) => `${column} = $${at + 2}`).join(', ')} WHERE ${where}`, [accountId, ...values]);
    }
    const opened = await openProductKey(await signIn(), { accountId, product: PRODUCT, unlockWith: { keys }, held: holding, pinned: pinnedOf(link)! });
    expect(opened).toEqual({ status: 'refused', reason: 'older-root' });
    await running.close();
  });
});
