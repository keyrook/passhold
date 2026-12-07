/**
 * Passhold for desktop's vault worker (`DesktopVault`, src/vault.ts) against a
 * server that bends Passhold's key: what it keeps on disk (`held`, the chain,
 * its root record), binding a grandfathered key at its first password unlock,
 * refusing to hand the command line an unconfirmed key, and reading only when
 * no binding vouches for the key. The public tree has no kit, and these are
 * skipped there.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  createAccount,
  HttpSyncAdapter,
  namedClient,
  startRegistration,
  type AccountKeysResponse,
  type Fetcher,
  type LoginResponse,
  type Tokens,
} from '@keyrook/account';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { addLogin, emptyData, GRANDFATHER_UNTIL, newPairingKeys, planPush, PRODUCT, recordsKey, sealVault, unlockVault } from '@passhold/core';
import type { VaultStatus } from '../../extension/src/lib/messaging.js';
import type { DesktopRequest, Kept } from '../src/vault.js';

vi.stubGlobal('__PASSHOLD_PLATFORM__', 'macos');
vi.stubGlobal('__PASSHOLD_PLAN_FRESH_MS__', 60_000);

const { DesktopVault } = await import('../src/vault.js');

const KIT = process.env.KEYROOK_KIT ?? resolve(import.meta.dirname, '../../../vendor/keyrook-account-kit/server-kit.mjs');
const EXTENSION = 'chrome-extension://passholdtestextensionidaaaaaaaaa';
const PASSWORD = 'Correct-Horse-Battery-9!';

interface Kit {
  startServer(options: Record<string, unknown>): Promise<{
    fetcher: Fetcher;
    fetcherFrom(origin: string): Fetcher;
    codeFor(email: string): string | undefined;
    close(): Promise<void>;
    sql: { query<T>(text: string, values?: unknown[]): Promise<T[]> };
  }>;
}

let running: Awaited<ReturnType<Kit['startServer']>>;
let browser: Fetcher;

beforeAll(async () => {
  if (!existsSync(KIT)) return;
  const kit = (await import(/* @vite-ignore */ KIT)) as Kit;
  running = await kit.startServer({ products: { passhold: [EXTENSION] }, nativeProducts: ['passhold'], personalPlan: 'paid' });
  browser = namedClient(running.fetcherFrom(EXTENSION), 'passhold/0.9.0');
}, 60_000);
afterAll(async () => running?.close());

function connect(fetcher: Fetcher, answer: Pick<LoginResponse, 'accessToken' | 'refreshToken'>): HttpSyncAdapter {
  let tokens: Tokens | null = { accessToken: answer.accessToken, refreshToken: answer.refreshToken };
  return new HttpSyncAdapter({ baseUrl: '', fetcher, tokens: { get: async () => tokens, set: async (next) => void (tokens = next), clear: async () => void (tokens = null) } });
}

async function account(email: string) {
  await startRegistration('', email, browser);
  const made = await createAccount({ baseUrl: '', fetcher: browser }, { email, code: running.codeFor(email)!, password: PASSWORD, product: PRODUCT, deviceId: `browser-${email}`, deviceName: 'Passhold · test' });
  const data = addLogin(emptyData(), { title: 'Bank', username: 'alice', password: 'bank-Secret-2!', urls: ['https://bank.example.test'], notes: '' }).data;
  const api = connect(browser, made.session);
  const plan = await planPush(data, {}, await recordsKey(made.productKey.key), 'browser');
  expect((await api.push(plan.records)).accepted).toHaveLength(plan.records.length);
  return { email, id: made.session.account.id, made };
}

type Bend = (keys: AccountKeysResponse) => AccountKeysResponse | Promise<AccountKeysResponse>;

function makeDesktop(disk: { text: string | null }, bend: Bend | null = null) {
  const log: string[] = [];
  const fetcher: Fetcher = namedClient(async (input, init) => {
    const path = String(input).split('?')[0]!;
    const method = init?.method ?? 'GET';
    log.push(`${method} ${path}`);
    const answer = await running.fetcher(input, init);
    if (!bend || method !== 'GET' || !path.endsWith('/account/keys') || !answer.ok) return answer;
    return new Response(JSON.stringify(await bend((await answer.json()) as AccountKeysResponse)), { status: answer.status, headers: { 'content-type': 'application/json' } });
  }, 'passhold-macos/0.1.0');

  const vault = new DesktopVault(
    { baseUrl: '', fetcher, deviceName: 'Passhold on macOS · test', emit: (msg) => void vault.heard(msg) },
    {
      async call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
        if (command === 'vault_read') return disk.text as T;
        if (command === 'vault_write') {
          disk.text = String(args?.text ?? '');
          return undefined as T;
        }
        if (command === 'vault_forget') {
          disk.text = null;
          return undefined as T;
        }
        if (command === 'touch_available' || command === 'hello_available') return false as T;
        throw new Error(`unexpected desktop command: ${command}`);
      },
    },
  );
  const ask = async <T,>(request: Parameters<typeof vault.handle>[0]): Promise<T> => {
    const envelope = await vault.answer(request as never);
    if (!envelope.ok) throw Object.assign(new Error(envelope.error), { key: envelope.key });
    return envelope.value as T;
  };
  const refused = async (request: Parameters<typeof vault.handle>[0]): Promise<string | undefined> => {
    const envelope = await vault.answer(request as never);
    if (envelope.ok) throw new Error(`${(request as DesktopRequest).type} was not refused`);
    return envelope.key;
  };
  const status = () => ask<VaultStatus>({ type: 'vault/status' });
  const writes = (since = 0) => log.slice(since).filter((line) => /^(POST|PUT|DELETE) \/(sync|account\/keys|orgs\/)/.test(line));
  return { vault, ask, refused, status, log, writes };
}

const stripped = (keys: AccountKeysResponse): AccountKeysResponse => ({ ...keys, box: keys.box && { ...keys.box, binding: null, chain: [] } });

describe.skipIf(!existsSync(KIT))('Passhold for desktop’s key, on disk and on the root’s word', () => {
  it('keeps a bound key on disk, opens it offline writable, and answers the command line’s door', async () => {
    const owner = await account('desktop-bound@example.test');
    const disk = { text: null as string | null };
    const first = makeDesktop(disk);
    await first.ask({ type: 'web/signIn', email: owner.email, password: PASSWORD });
    await first.ask({ type: 'desktop/settle' });
    expect(disk.text).toBeTruthy();

    // New worker unlocking from disk keeps vouched + bound and answers the CLI door.
    const second = makeDesktop(disk);
    expect(await second.ask({ type: 'desktop/start' })).toEqual({ email: owner.email });
    await second.ask({ type: 'web/unlock', password: PASSWORD });
    const st = await second.status();
    if (st.state !== 'unlocked') throw new Error(st.state);
    expect(st.account?.key).toBe('bound');
    const cli = await newPairingKeys();
    const answer = await second.ask<{ question?: unknown; answer?: unknown }>({
      type: 'desktop/cliAsk',
      ask: { v: 1, ask: 'unlock', accountId: owner.id, publicKey: cli.publicKey, minutes: 5 },
    });
    expect(answer.question).toBeTruthy();
  });

  it('keeps an unbound key read only across restarts and refuses to hand it to the command line', async () => {
    const owner = await account('desktop-unbound@example.test');
    const disk = { text: null as string | null };
    const first = makeDesktop(disk, stripped);
    await first.ask({ type: 'web/signIn', email: owner.email, password: PASSWORD });
    await first.ask({ type: 'desktop/settle' });

    const second = makeDesktop(disk, stripped);
    await second.ask({ type: 'web/unlock', password: PASSWORD });
    const mark = second.log.length;
    const st = await second.status();
    if (st.state !== 'unlocked') throw new Error(st.state);
    expect(st.data.items.map((item) => item.title)).toEqual(['Bank']);
    expect(st.account?.key).toBe('unconfirmed');
    expect(await second.refused({ type: 'vault/mutate', mutation: { op: 'login/add', draft: { title: 'X', username: 'u', password: 'p', urls: [], notes: '' } } })).toBe('error.keyUnconfirmed');
    const cli = await newPairingKeys();
    const answer = await second.ask<{ answer?: { refused: string } }>({
      type: 'desktop/cliAsk',
      ask: { v: 1, ask: 'unlock', accountId: owner.id, publicKey: cli.publicKey, minutes: 5 },
    });
    expect(answer.answer?.refused).toBe('refused');
    expect(second.writes(mark)).toEqual([]);
  });

  it('binds a grandfathered key on its first password unlock before the date, and leaves one after the date read only', async () => {
    const owner = await account('desktop-grandfather@example.test');
    // Remove the server binding so bindAfterUnlock has to create one (simulating an account from before bindings).
    await running.sql.query("UPDATE product_keys SET binding_id = NULL WHERE account_id = $1 AND product = 'passhold'", [owner.id]);
    await running.sql.query("DELETE FROM key_bindings WHERE account_id = $1 AND subject = 'passhold'", [owner.id]);

    const disk = { text: null as string | null };
    const signed = makeDesktop(disk);
    await signed.ask({ type: 'web/signIn', email: owner.email, password: PASSWORD });
    await signed.ask({ type: 'desktop/settle' });

    // Rewrite the sealed vault file as an older build's (no `held` field on account link).
    const parsed = JSON.parse(disk.text!) as Kept;
    const opened = await unlockVault(parsed.vault, PASSWORD);
    const { held: _drop, ...olderAccount } = opened.data.account!;
    const legacyVault = await sealVault(parsed.vault, opened.dataKey, { ...opened.data, account: olderAccount });

    // After GRANDFATHER_UNTIL: opens read only and writes no binding.
    const lateDisk = { text: JSON.stringify({ ...parsed, vault: legacyVault, firstRun: GRANDFATHER_UNTIL } satisfies Kept) };
    const late = makeDesktop(lateDisk);
    await late.ask({ type: 'web/unlock', password: PASSWORD });
    await late.vault.bindAfterUnlock(PASSWORD);
    const lateStatus = await late.status();
    if (lateStatus.state !== 'unlocked') throw new Error(lateStatus.state);
    expect(lateStatus.account?.key).toBe('unconfirmed');
    expect(late.log.filter((line) => line === 'PUT /account/keys/binding')).toEqual([]);

    // Before GRANDFATHER_UNTIL: vouched, and the password unlock binds it on the server.
    const timelyDisk = { text: JSON.stringify({ ...parsed, vault: legacyVault, firstRun: GRANDFATHER_UNTIL - 1 } satisfies Kept) };
    const timely = makeDesktop(timelyDisk);
    await timely.ask({ type: 'web/unlock', password: PASSWORD });
    await timely.vault.bindAfterUnlock(PASSWORD);
    await timely.ask({ type: 'desktop/settle' });
    expect(timely.log.filter((line) => line === 'PUT /account/keys/binding')).toHaveLength(1);
    const rows = await running.sql.query<{ id: string }>("SELECT id FROM key_bindings WHERE account_id = $1 AND subject = 'passhold'", [owner.id]);
    expect(rows).toHaveLength(1);
    const saved = await unlockVault((JSON.parse(timelyDisk.text!) as Kept).vault, PASSWORD);
    expect(saved.data.account?.held?.bound).toBe(true);

    // Grandfathered vault that sees mustReplace on sync MUST persist mustReplace on disk and NEVER bind on password unlock even after the server clears mustReplace.
    const flaggedDisk = { text: JSON.stringify({ ...parsed, vault: legacyVault, firstRun: GRANDFATHER_UNTIL - 1 } satisfies Kept) };
    await running.sql.query("UPDATE product_keys SET binding_id = NULL, must_replace = TRUE WHERE account_id = $1 AND product = 'passhold'", [owner.id]);
    await running.sql.query("DELETE FROM key_bindings WHERE account_id = $1 AND subject = 'passhold'", [owner.id]);
    const sawFlag = makeDesktop(flaggedDisk);
    await sawFlag.ask({ type: 'web/unlock', password: PASSWORD });
    await sawFlag.ask({ type: 'account/sync' });
    await sawFlag.ask({ type: 'desktop/settle' });
    expect((await sawFlag.status())).toMatchObject({ state: 'unlocked', account: { key: 'replace' } });

    // Server clears must_replace; new worker unlocks with password -> bindAfterUnlock MUST NOT bind the flagged key.
    await running.sql.query("UPDATE product_keys SET must_replace = FALSE WHERE account_id = $1 AND product = 'passhold'", [owner.id]);
    const afterRestart = makeDesktop(flaggedDisk);
    await afterRestart.ask({ type: 'web/unlock', password: PASSWORD });
    await afterRestart.vault.bindAfterUnlock(PASSWORD);
    expect(afterRestart.log.filter((line) => line === 'PUT /account/keys/binding')).toEqual([]);
    expect(await afterRestart.status()).toMatchObject({ state: 'unlocked', account: { key: 'replace' } });
    expect(await afterRestart.refused({ type: 'vault/mutate', mutation: { op: 'login/add', draft: { title: 'Blocked', username: 'u', password: 'p', urls: [], notes: '' } } })).toBe('error.keyReplaceDue');
  });
});
