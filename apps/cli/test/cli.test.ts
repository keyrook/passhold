/**
 * The command line against the Keyrook account's own server, from
 * keyrook-account's kit (test/kit.ts): an account made as Passhold makes one,
 * its logins sealed and sent as the extension sends them, then read back from
 * a terminal these tests play.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve as path } from 'node:path';
import {
  AUTHENTICATOR,
  checkRecoveryKey,
  consoleCreateFamily,
  consoleLinkProducts,
  consoleReplaceRoot,
  consoleSignIn,
  createAccount,
  createProviderAccount,
  generateDataKey,
  generateRecoveryKey,
  HttpSyncAdapter,
  login,
  namedClient,
  openProductKey,
  openSend,
  passwordKeys,
  readSendLink,
  replaceAccountRoot,
  replaceProductKey,
  sealProductBox,
  sealRootPin,
  startRegistration,
  type AccountKeysResponse,
  type Fetcher,
  type LoginResponse,
  type Tokens,
} from '@keyrook/account';
import { afterAll, describe, expect, it } from 'vitest';
import {
  addLinkedCode,
  addLogin,
  applyPulled,
  attachmentsOf,
  emptyData,
  fetchFile,
  newPairingKeys,
  pairingCode,
  planPush,
  PRODUCT,
  readTotpSetup,
  recordsKey,
  totpCode,
  updateLogin,
  websitesOf,
  wrapKeyForPairing,
} from '@passhold/core';
import { APP_ID, clientName } from '../src/account.js';
import type { Context } from '../src/cli.js';
import { CliError, parseReference, resolve } from '../src/reference.js';
import { contents, DEVICE, forgetHomes, KIT, ORIGIN, PAGE, PASSWORD, server, terminal } from './kit.js';

afterAll(forgetHomes);

/** A terminal whose bytes, written as they are (`Context.write`), the test keeps. */
function terminalOf(passhold: ReturnType<typeof terminal>['passhold'], env: NodeJS.ProcessEnv) {
  return {
    run: (argv: string[], into: Uint8Array[]) => passhold(argv, [], '', { write: (bytes) => void into.push(bytes) }),
    env,
  };
}

describe('a reference', () => {
  it('is passhold://vault/item/field, each part written as an address writes it', () => {
    expect(parseReference('passhold://personal/My%20bank/One%2FTwo')).toEqual({ vault: 'personal', item: 'My bank', field: 'One/Two' });
    for (const text of ['passhold://personal/Bank', 'passhold://personal//password', 'https://personal/Bank/password', 'passhold://personal/Bank/password/more', 'passhold://personal/%E0%A4%A/x']) {
      expect(() => parseReference(text)).toThrow(CliError);
    }
  });

  it('names one item, by id or by a name only one has, and one field of its kind or of its own', async () => {
    let data = await contents();
    const bank = data.items.find((item) => item.title === 'Bank')!;
    expect(resolve(data, 'passhold://personal/Bank/password')).toBe('bank-Secret-2!');
    expect(resolve(data, `passhold://personal/${bank.id}/username`)).toBe('alice');
    expect(resolve(data, 'passhold://Personal/database/port')).toBe('5432');
    expect(resolve(data, 'passhold://personal/Wi-Fi/text')).toBe('pass-7Q!-river');
    expect(resolve(data, 'passhold://personal/Deploy%20key/private_key')).toContain('BEGIN OPENSSH PRIVATE KEY');
    expect(() => resolve(data, 'passhold://personal/Bank/pin')).toThrow(/has no field "pin"/);
    expect(() => resolve(data, 'passhold://family/Bank/password')).toThrow(/No vault named/);
    expect(() => resolve(data, 'passhold://personal/Nothing/password')).toThrow(/Nothing is named/);
    // Two of a name: never the first of them.
    data = addLogin(data, { title: 'Bank', username: 'bob', password: 'other', urls: [], notes: '' }).data;
    expect(() => resolve(data, 'passhold://personal/Bank/password')).toThrow(/2 items are named "Bank"/);
    // What is in the trash is not there to be read.
    const trashed = { ...data, items: data.items.map((item) => ({ ...item, deletedAt: 1 })) };
    expect(() => resolve(trashed, `passhold://personal/${bank.id}/password`)).toThrow(/Nothing is named/);
  });
});

describe('passhold generate', () => {
  it('makes a password of the length and kinds asked for, with no account at all', async () => {
    const { passhold } = terminal('generate', fetch);
    const made = await passhold(['generate', '--length', '40', '--no-symbols', '--no-upper']);
    expect(made.code).toBe(0);
    expect(made.out.trim()).toMatch(/^[a-z0-9]{40}$/);
    expect((await passhold(['generate', '--length', '4'])).err).toMatch(/whole number from 8 to 128/);
  });
});

describe.skipIf(!existsSync(KIT))('passhold, signed in', { timeout: 60_000 }, () => {
  it('signs in with the account’s email and password, unlocks with the password, and reads the vault from the account', async () => {
    const { running, from, browser, send } = await server();
    const email = 'alice@example.test';
    await startRegistration('', email, browser);
    const made = await createAccount({ baseUrl: '', fetcher: browser }, { email, code: running.codeFor(email)!, password: PASSWORD, product: PRODUCT, ...DEVICE });
    await send(made.session, made.productKey.key, await contents());

    const { home, env, passhold, unlock } = terminal('password', from);
    // Nothing is read before signing in, nor before unlocking.
    expect((await passhold(['list'])).err).toMatch(/Passhold is locked/);
    expect((await passhold(['unlock'], [PASSWORD])).err).toMatch(/Not signed in/);
    expect((await passhold(['login', '--email', email], ['not the password'])).code).toBe(1);
    expect((await passhold(['login', '--email', email], [PASSWORD])).err).toMatch(/Signed in as alice@example.test/);
    expect((await passhold(['list'])).err).toMatch(/Passhold is locked/);
    expect((await unlock([], ['not the password'])).code).toBe(1);
    expect((await unlock([], [PASSWORD])).code).toBe(0);

    const list = await passhold(['list']);
    expect(list.out.split('\n').filter(Boolean).map((line) => line.split('\t').slice(1))).toEqual([
      ['login', 'Bank', 'alice', 'personal'],
      ['login', 'Database', 'app', 'personal'],
      ['ssh', 'Deploy key', '', 'personal'],
      ['note', 'Wi-Fi', '', 'personal'],
    ]);
    expect(JSON.parse((await passhold(['list', '--search', 'bank', '--json'])).out)).toMatchObject([{ kind: 'login', name: 'Bank', username: 'alice' }]);
    expect((await passhold(['get', 'passhold://personal/Database/password'])).out).toBe('db-Secret-1!\n');
    expect((await passhold(['get', 'Bank'])).out).toBe('bank-Secret-2!\n');
    expect((await passhold(['get', 'Bank', '--field', 'username'])).out).toBe('alice\n');
    expect(JSON.parse((await passhold(['get', 'Database', '--json'])).out)).toMatchObject({ kind: 'login', title: 'Database', fields: [{ name: 'Port', value: '5432' }] });
    expect((await passhold(['get', 'passhold://personal/Database/nothing'])).code).toBe(1);

    // run: a reference in the environment becomes its value for the command alone, which is not handed the session.
    env.DB_PASSWORD = 'passhold://personal/Database/password';
    const ran = await passhold(['run', '--', process.execPath, '-e', 'process.stdout.write(`${process.env.DB_PASSWORD} ${process.env.PORT} ${process.env.PASSHOLD_SESSION}`); process.exit(7)'], [], '');
    expect(ran.code).toBe(7);
    expect(ran.out).toBe('db-Secret-1! undefined undefined');
    // Nor under another spelling, which Windows reads as the same variable.
    env.Passhold_Session = 'opens the unlock';
    expect((await passhold(['run', '--', process.execPath, '-e', 'process.stdout.write(String(process.env.Passhold_Session))'])).out).toBe('undefined');
    delete env.Passhold_Session;
    delete env.DB_PASSWORD;
    mkdirSync(home, { recursive: true });
    writeFileSync(path(home, 'app.env'), '# the app\nexport PORT="passhold://personal/Database/Port"\nPLAIN=as-it-is\n');
    const fromFile = await passhold(['run', '--env-file', path(home, 'app.env'), '--', process.execPath, '-e', 'process.stdout.write(`${process.env.PORT} ${process.env.PLAIN}`)']);
    expect(fromFile.out).toBe('5432 as-it-is');

    // inject: each reference in a template, and nothing else, replaced.
    const template = 'user: {{ passhold://personal/Database/username }}\npass: {{passhold://personal/Database/password}}\nkept: {{ not a reference }}\n';
    expect((await passhold(['inject'], [], template)).out).toBe('user: app\npass: db-Secret-1!\nkept: {{ not a reference }}\n');
    writeFileSync(path(home, 'config.tpl'), template);
    // Over a file already there that anyone could read: it is closed to them first.
    writeFileSync(path(home, 'config.yml'), 'old\n', { mode: 0o644 });
    chmodSync(path(home, 'config.yml'), 0o644);
    expect((await passhold(['inject', '--in', path(home, 'config.tpl'), '--out', path(home, 'config.yml')])).code).toBe(0);
    expect(readFileSync(path(home, 'config.yml'), 'utf8')).toContain('pass: db-Secret-1!');
    expect(statSync(path(home, 'config.yml')).mode & 0o077).toBe(0);
    expect((await passhold(['inject'], [], '{{ passhold://personal/Nothing/password }}')).code).toBe(1);

    // export: everything out in plain text asks for the owner again.
    expect((await passhold(['export'], ['not the password'])).out).toBe('');
    const csv = await passhold(['export'], [PASSWORD]);
    expect(csv.out.split(/\r?\n/)[0]).toBe('name,url,username,password,note');
    expect(csv.out).toContain('bank-Secret-2!');
    const json = JSON.parse((await passhold(['export', '--format', 'json'], [PASSWORD])).out) as { items: unknown[]; wallet: { kind: string }[] };
    expect([json.items.length, json.wallet.map((item) => item.kind).sort()]).toEqual([2, ['note', 'ssh']]);

    // On disk: who is signed in and a sealed unlock, for its owner alone, and nothing a login holds.
    const kept = ['account.json', 'session.json'].map((file) => readFileSync(path(home, file), 'utf8')).join('\n');
    for (const secret of ['db-Secret-1!', 'bank-Secret-2!', PASSWORD, env.PASSHOLD_SESSION!]) expect(kept).not.toContain(secret);
    expect(statSync(path(home, 'session.json')).mode & 0o077).toBe(0);

    // The unlock is the shell's: without its key, or once locked, or once its time is up, nothing opens.
    const session = env.PASSHOLD_SESSION!;
    delete env.PASSHOLD_SESSION;
    expect((await passhold(['get', 'Bank'])).err).toMatch(/Passhold is locked/);
    env.PASSHOLD_SESSION = session.replace(/^./, (first) => (first === 'A' ? 'B' : 'A'));
    expect((await passhold(['get', 'Bank'])).err).toMatch(/does not open this unlock/);
    env.PASSHOLD_SESSION = session;
    const edited = JSON.parse(readFileSync(path(home, 'session.json'), 'utf8')) as { expiresAt: number };
    writeFileSync(path(home, 'session.json'), JSON.stringify({ ...edited, expiresAt: edited.expiresAt + 3_600_000 }));
    expect((await passhold(['get', 'Bank'])).err).toMatch(/does not open this unlock/);
    expect((await passhold(['lock'])).code).toBe(0);
    expect((await passhold(['get', 'Bank'])).err).toMatch(/Passhold is locked/);
    expect((await passhold(['logout'])).code).toBe(0);
    expect(existsSync(path(home, 'account.json'))).toBe(false);
    await running.close();
  });

  it('reads the plan from the account: not given on the free plan, given when a family pays, and kept when the server cannot say', async () => {
    const email = 'alice@example.test';
    let billingDown = false;
    const { running, from, browser } = await server({ personalPlan: 'free', orgs: true, familyPlan: 'paid', products: { passhold: [ORIGIN], console: [PAGE] }, consoleUrl: PAGE });
    await startRegistration('', email, browser);
    const made = await createAccount({ baseUrl: '', fetcher: browser }, { email, code: running.codeFor(email)!, password: PASSWORD, product: PRODUCT, ...DEVICE });
    // The terminal's requests, with the plan's route failing when a test says so.
    const through: Fetcher = (input, init) => (billingDown && input.includes('/account/billing') ? Promise.reject(new TypeError('Failed to fetch')) : from(input, init));
    const { passhold, unlock } = terminal('plan', through);
    expect((await passhold(['login', '--email', email], [PASSWORD])).code).toBe(0);
    expect((await unlock([], [PASSWORD])).code).toBe(0);

    // The free plan: the command line is not given, generating a password still is.
    expect((await passhold(['list'])).err).toMatch(/part of Premium/);
    expect((await passhold(['generate'])).code).toBe(0);

    // A family Alice runs, on a paid plan: hers counts as paid.
    const page = namedClient(running.fetcherFrom(PAGE), 'console/0.1.0');
    const onPage = (await consoleSignIn({ baseUrl: '', fetcher: page }, { email, password: PASSWORD, deviceId: 'page', deviceName: 'Page' })) as LoginResponse;
    let pageTokens: Tokens | null = { accessToken: onPage.accessToken, refreshToken: onPage.refreshToken };
    const pageApi = new HttpSyncAdapter({ baseUrl: '', fetcher: page, tokens: { get: async () => pageTokens, set: async (next) => void (pageTokens = next), clear: async () => void (pageTokens = null) } });
    await consoleCreateFamily(pageApi, { baseUrl: '', fetcher: page }, { name: 'Home', collectionName: 'Shared', proof: { email, password: PASSWORD } });
    expect((await passhold(['list'])).code).toBe(0);

    // The server cannot be asked: the last answer stands, and nothing paid is taken away by a network.
    billingDown = true;
    expect((await passhold(['list'])).code).toBe(0);
    expect(made.productKey.product).toBe(PRODUCT);
    await running.close();
  });

  it('signs in with Google in the person’s browser, as the phone apps do, and unlocks with the recovery key or from a Passhold browser', async () => {
    const { running, from, browser, send, connect } = await server();
    const email = 'bob@example.test';
    // The account, made in a browser with Google: no password opens it.
    const signIn = async (fetcher: Fetcher, query: Record<string, string>) => {
      const start = await fetcher(`/oauth/google/start?${new URLSearchParams(query)}`);
      const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
      return fetcher(`/oauth/google/callback?${new URLSearchParams({ state, code: email })}`);
    };
    const back = await (await signIn(browser, { ext: 'abcdefghijklmnopabcdefghijklmnop', challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', state: 'client-state-0001', return: 'message' })).text();
    const ticket = new URLSearchParams(/data-answer="([^"]+)"/.exec(back)?.[1]?.replace(/&amp;/g, '&') ?? /answer[^?]*\?([^"']+)/.exec(back)?.[1] ?? '').get('ticket');
    const session = await (await browser('/oauth/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket, verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk', ...DEVICE }) })).json();
    const made = await createProviderAccount({ baseUrl: '', fetcher: browser }, { signupToken: session.signupToken, product: PRODUCT, ...DEVICE });
    await send(made.session, made.productKey.key, await contents());

    // The terminal's browser: it follows the start address to Google and back, and the page the
    // terminal serves hands the answer's fragment to the listener it came from.
    let opened = '';
    const { passhold, unlock } = terminal('provider', from, {
      browse: (url, listener) => {
        opened = url;
        void (async () => {
          const query = Object.fromEntries(new URL(url, 'http://server').searchParams);
          const answer = (await signIn(namedClient(from, clientName()), query)).headers.get('location')!;
          // Back to the terminal's own listener, never to an app's address.
          expect(answer.startsWith(`http://127.0.0.1:${listener.port}/oauth#`)).toBe(true);
          const page = await fetch(`http://127.0.0.1:${listener.port}/oauth`);
          expect(await page.text()).toContain('/oauth/answer');
          // An answer for another sign-in ends nothing.
          expect((await fetch(`http://127.0.0.1:${listener.port}/oauth/answer`, { method: 'POST', body: 'ticket=stolen&state=another' })).status).toBe(400);
          await fetch(`http://127.0.0.1:${listener.port}/oauth/answer`, { method: 'POST', body: answer.slice(answer.indexOf('#') + 1) });
        })();
      },
    });
    const signedIn = await passhold(['login', '--google']);
    expect(signedIn.err).toMatch(/Signed in as bob@example.test/);
    const asked = new URL(opened, 'http://server').searchParams;
    expect([asked.get('return'), asked.get('app'), Number(asked.get('port')) > 0, asked.get('challenge')?.length, asked.has('verifier')]).toEqual(['app', APP_ID, true, 43, false]);

    // No password opens this account; its recovery key does.
    expect((await unlock([], ['anything'])).code).toBe(1);
    expect((await unlock(['--recovery-key'], ['AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA'])).code).toBe(1);
    expect((await unlock(['--recovery-key'], [made.recoveryKey])).code).toBe(0);
    expect((await passhold(['get', 'passhold://personal/Bank/password'])).out).toBe('bank-Secret-2!\n');
    expect((await passhold(['lock'])).code).toBe(0);

    // Or a Passhold browser already in lets the terminal in, once both show the same code.
    const api = connect(made.session);
    const accountId = made.productKey.accountId;
    let shown = '';
    const approving = (async () => {
      for (let tries = 0; tries < 200; tries++) {
        const [request] = await api.openPairings();
        if (request) {
          const keys = await newPairingKeys();
          await api.acceptPairing(request.id, keys.publicKey);
          shown = await pairingCode(accountId, request.id, request.requesterKey, keys.publicKey);
          await api.approvePairing(request.id, await wrapKeyForPairing(accountId, made.productKey.key, keys, request.id, request.requesterKey));
          return;
        }
        await new Promise((done) => setTimeout(done, 25));
      }
    })();
    const paired = await unlock(['--with-browser'], ['y']);
    await approving;
    expect(paired.code).toBe(0);
    expect(paired.err).toContain(shown);
    expect(paired.err).toContain('Does the browser show the same? [y/N]');
    expect(shown).not.toBe('');
    expect((await passhold(['get', 'Database'])).out).toBe('db-Secret-1!\n');
    await running.close();
  });

  it('takes a Passhold browser’s key only once its owner says the codes match, and only from the browser whose code was shown', async () => {
    const { running, from, browser, send, connect } = await server();
    const email = 'carol@example.test';
    await startRegistration('', email, browser);
    const made = await createAccount({ baseUrl: '', fetcher: browser }, { email, code: running.codeFor(email)!, password: PASSWORD, product: PRODUCT, ...DEVICE });
    await send(made.session, made.productKey.key, await contents());
    const accountId = made.productKey.accountId;
    const { env, passhold } = terminal('pairing', from);
    expect((await passhold(['login', '--email', email], [PASSWORD])).code).toBe(0);

    // The server's own key, and Passhold's pin forged under it: every check the terminal makes passes but the code.
    const forged = await generateDataKey();
    const [root] = await running.sql.query<{ public_key: string }>('SELECT public_key FROM account_roots WHERE account_id = $1', [accountId]);
    const pin = await sealRootPin(forged, { root: root!.public_key, sheetVerifiedAt: null }, accountId, PRODUCT);
    await running.sql.query("UPDATE product_keys SET pin = $1 WHERE account_id = $2 AND product = 'passhold'", [JSON.stringify(pin), accountId]);
    const asked = async () => {
      for (let tries = 0; tries < 400; tries++) {
        const [row] = await running.sql.query<{ id: string; requester_key: string }>('SELECT id, requester_key FROM pairings WHERE account_id = $1', [accountId]);
        if (row) return row;
        await new Promise((done) => setTimeout(done, 25));
      }
      throw new Error('The terminal never asked.');
    };
    /** The server answers the request itself, as if a browser had approved it. */
    const takeOver = async () => {
      const request = await asked();
      const keys = await newPairingKeys();
      const wrap = await wrapKeyForPairing(accountId, forged, keys, request.id, request.requester_key);
      await running.sql.query("UPDATE pairings SET approver_session_id = 'server', approver_key = $1, wrap = $2, status = 'approved' WHERE id = $3", [keys.publicKey, JSON.stringify(wrap), request.id]);
    };
    const nothingTaken = async () => {
      expect(env.PASSHOLD_SESSION).toBeUndefined();
      expect((await passhold(['get', 'Database'])).err).toMatch(/Passhold is locked/);
    };

    // No browser of the account shows the code it comes with, so its owner says they differ: nothing is taken.
    const answered = takeOver();
    const differ = await passhold(['unlock', '--with-browser'], ['n']);
    await answered;
    expect(differ.code).toBe(1);
    expect(differ.err).toMatch(/The codes differ, so nothing was taken/);
    expect(await running.sql.query('SELECT id FROM pairings WHERE account_id = $1', [accountId])).toEqual([]);
    await nothingTaken();

    // A browser of the account answers and its code is shown; as its owner reads it, the server puts its own key in.
    const api = connect(made.session);
    const accepting = (async () => {
      const request = await asked();
      await api.acceptPairing(request.id, (await newPairingKeys()).publicKey);
    })();
    const swapped = await passhold(['unlock', '--with-browser'], [], '', {
      secret: async () => {
        await accepting;
        await takeOver();
        return 'y';
      },
    });
    expect(swapped.code).toBe(1);
    expect(swapped.err).toMatch(/did not come from the browser whose code you checked/);
    await nothingTaken();
    await running.close();
  });

  it('never goes back to a root it moved off, and seals Passhold’s key to no root but the one it pinned', async () => {
    const { running, from, browser, send } = await server({ products: { passhold: [ORIGIN], console: [PAGE] }, consoleUrl: PAGE });
    const email = 'dave@example.test';
    await startRegistration('', email, browser);
    const made = await createAccount({ baseUrl: '', fetcher: browser }, { email, code: running.codeFor(email)!, password: PASSWORD, product: PRODUCT, ...DEVICE });
    await send(made.session, made.productKey.key, await contents());
    const accountId = made.productKey.accountId;
    // What the terminal asks of the server, to see what it writes.
    const seen: string[] = [];
    const through: Fetcher = (input, init) => {
      seen.push(`${init?.method ?? 'GET'} ${new URL(input, 'http://server').pathname}`);
      return from(input, init);
    };
    const { passhold, unlock } = terminal('roots', through);
    expect((await passhold(['login', '--email', email], [PASSWORD])).code).toBe(0);
    expect((await unlock([], [PASSWORD])).code).toBe(0);
    expect((await passhold(['lock'])).code).toBe(0);

    /** The account's root and Passhold's box as the database holds them now, every column. */
    const asItIs = async () => {
      const [root] = await running.sql.query<Record<string, unknown>>('SELECT * FROM account_roots WHERE account_id = $1', [accountId]);
      const [box] = await running.sql.query<Record<string, unknown>>("SELECT * FROM product_keys WHERE account_id = $1 AND product = 'passhold'", [accountId]);
      return { root: root!, box: box! };
    };
    /** A server that kept what it was asked to replace and hands it back: the root and its wraps, and with `box` Passhold's box as it was. */
    const replay = async (then: Awaited<ReturnType<typeof asItIs>>, { box = false } = {}) => {
      const put = async (table: string, row: Record<string, unknown>, where: string) => {
        const columns = Object.keys(row).filter((column) => column !== 'account_id' && column !== 'product');
        const values = columns.map((column) => (row[column] !== null && typeof row[column] === 'object' ? JSON.stringify(row[column]) : row[column]));
        await running.sql.query(`UPDATE ${table} SET ${columns.map((column, at) => `${column} = $${at + 2}`).join(', ')} WHERE ${where}`, [accountId, ...values]);
      };
      await put('account_roots', then.root, 'account_id = $1');
      if (box) await put('product_keys', then.box, "account_id = $1 AND product = 'passhold'");
    };
    const page = namedClient(running.fetcherFrom(PAGE), 'console/0.1.0');
    const onPage = (await consoleSignIn({ baseUrl: '', fetcher: page }, { email, password: PASSWORD, deviceId: 'page', deviceName: 'Page' })) as LoginResponse;
    let pageTokens: Tokens | null = { accessToken: onPage.accessToken, refreshToken: onPage.refreshToken };
    const pageApi = new HttpSyncAdapter({ baseUrl: '', fetcher: page, tokens: { get: async () => pageTokens, set: async (next) => void (pageTokens = next), clear: async () => void (pageTokens = null) } });
    /** The root replaced on the account's page, as it replaces it: every product's box sealed again to the new root. */
    const replaceRoot = async (leaked: boolean) => {
      const recoveryKey = generateRecoveryKey();
      await consoleReplaceRoot(pageApi, { baseUrl: '', fetcher: page }, { proof: { email, password: PASSWORD }, leaked, recoveryKey });
      // The page ends every session of the account as it replaces the root: the terminal signs in again, as the same account.
      expect((await passhold(['login', '--email', email], [PASSWORD])).code).toBe(0);
      return recoveryKey;
    };
    const writes = (since: number) => seen.slice(since).filter((line) => line.startsWith('PUT ') || line.startsWith('POST /account/keys') || line === 'POST /sync');
    const locked = async () => expect((await passhold(['get', 'Database'])).err).toMatch(/Passhold is locked/);

    // The recovery key leaked, and the root was replaced. The password opens whatever root the server holds, so it
    // confirms none: the terminal takes the new one on the new recovery key typed here, and writes nothing before.
    const leaked = await asItIs();
    const newSheet = await replaceRoot(true);
    let mark = seen.length;
    const passwordOnly = await unlock([], [PASSWORD]);
    expect(passwordOnly.code).toBe(1);
    expect(passwordOnly.err).toMatch(/new here/);
    expect(writes(mark)).toEqual([]);
    expect((await unlock(['--recovery-key'], [newSheet])).code).toBe(0);
    expect((await passhold(['lock'])).code).toBe(0);
    const now = await asItIs();
    expect(now.root.public_key).not.toBe(leaked.root.public_key);

    // All of it as it was, the key sealed to the old root then: the password opens both, and the terminal does not go back.
    await replay(leaked, { box: true });
    mark = seen.length;
    const back = await unlock([], [PASSWORD]);
    expect(back.code).toBe(1);
    expect(back.err).toMatch(/moved off/);
    expect(writes(mark)).toEqual([]);
    await locked();

    // The old root alone, beside the box as it is now: refused as well, and nothing sealed to it.
    await replay(now, { box: true });
    await replay(leaked);
    mark = seen.length;
    const alone = await unlock([], [PASSWORD]);
    expect(alone.code).toBe(1);
    expect(alone.err).toMatch(/moved off/);
    expect(writes(mark)).toEqual([]);
    expect((await asItIs()).box.box).toEqual(now.box.box);
    await locked();

    // A root it never pinned, Passhold's box left on the one it did: nothing is sealed to it from here.
    await replay(now, { box: true });
    await replaceRoot(false);
    await replay({ root: (await asItIs()).root, box: now.box }, { box: true });
    mark = seen.length;
    const other = await unlock([], [PASSWORD]);
    expect(other.code).toBe(1);
    // The password opens the root it never pinned, and so confirms nothing: asked first for the recovery key.
    expect(other.err).toMatch(/new here/);
    expect(writes(mark)).toEqual([]);
    await locked();

    // Handed the root it holds again, it unlocks as before.
    await replay(now, { box: true });
    expect((await unlock([], [PASSWORD])).code).toBe(0);
    expect((await passhold(['get', 'passhold://personal/Database/password'])).out).toBe('db-Secret-1!\n');
    await running.close();
  });
});

describe.skipIf(!existsSync(KIT))('passhold totp and passhold send, on a paid plan', { timeout: 60_000 }, () => {
  const paid = { personalPlan: 'paid', send: true, files: true, products: { passhold: [ORIGIN], console: [PAGE] }, consoleUrl: PAGE };

  /** Alice's account, made in a browser with the vault's contents, and a terminal signed in and unlocked. */
  /** `extra` may be made from the server's own fetcher: to stand between the terminal and it. */
  async function alice(options: Record<string, unknown> = paid, more: Partial<Context> | ((from: Fetcher) => Partial<Context>) = {}) {
    const kit = await server(options);
    const extra = typeof more === 'function' ? more(kit.from) : more;
    const email = 'alice@example.test';
    await startRegistration('', email, kit.browser);
    const made = await createAccount({ baseUrl: '', fetcher: kit.browser }, { email, code: kit.running.codeFor(email)!, password: PASSWORD, product: PRODUCT, ...DEVICE });
    const data = await contents();
    await kit.send(made.session, made.productKey.key, data);
    const shell = terminal(`paid-${Math.random().toString(36).slice(2)}`, kit.from, extra);
    expect((await shell.passhold(['login', '--email', email], [PASSWORD])).code).toBe(0);
    expect((await shell.unlock([], [PASSWORD])).code).toBe(0);
    return { ...kit, ...shell, email, made, data };
  }

  it('prints the 2FA code the link holds for a login, matched by its site, and says where the link is turned on', async () => {
    const at = Date.now();
    const { running, passhold, connect, made, data, email } = await alice(paid, { now: () => at });
    const off = await passhold(['totp', 'passhold://personal/Database']);
    expect([off.code, off.out]).toEqual([1, '']);
    expect(off.err).toMatch(/account\.keyrook\.com\/#links/);

    // Authenticator signed in on a phone, and the account page turning the link on.
    const phone = namedClient(running.fetcher, 'authenticator/1.0.0');
    const { keys } = await passwordKeys({ baseUrl: '', fetcher: phone }, email, PASSWORD);
    const onPhone = await login('', { email, authHash: keys.authHash, deviceId: 'phone', deviceName: 'Phone' }, phone);
    let tokens: Tokens | null = { accessToken: onPhone.accessToken, refreshToken: onPhone.refreshToken };
    const phoneApi = new HttpSyncAdapter({ baseUrl: '', fetcher: phone, tokens: { get: async () => tokens, set: async (next) => void (tokens = next), clear: async () => void (tokens = null) } });
    await openProductKey(phoneApi, { accountId: onPhone.account.id, product: AUTHENTICATOR, unlockWith: { keys } });
    const page = namedClient(running.fetcherFrom(PAGE), 'console/0.1.0');
    const onPage = (await consoleSignIn({ baseUrl: '', fetcher: page }, { email, password: PASSWORD, deviceId: 'page', deviceName: 'Page' })) as LoginResponse;
    let pageTokens: Tokens | null = { accessToken: onPage.accessToken, refreshToken: onPage.refreshToken };
    const pageApi = new HttpSyncAdapter({ baseUrl: '', fetcher: page, tokens: { get: async () => pageTokens, set: async (next) => void (pageTokens = next), clear: async () => void (pageTokens = null) } });
    await consoleLinkProducts(pageApi, { baseUrl: '', fetcher: page }, { products: [AUTHENTICATOR, PRODUCT], proof: { email, password: PASSWORD } });

    // A code added in the browser for the database's site.
    const database = data.items.find((item) => item.title === 'Database')!;
    const setup = readTotpSetup('JBSWY3DPEHPK3PXP')!;
    await addLinkedCode(connect(made.session), made.productKey, setup, websitesOf(database));

    const printed = await passhold(['totp', 'passhold://personal/Database']);
    expect(printed.out).toBe(`${(await totpCode(setup, at)).code}\n`);
    expect((await passhold(['totp', 'Database'])).out).toBe(printed.out);
    expect((await passhold(['totp', 'passhold://personal/Wi-Fi'])).err).toMatch(/goes with a login/);
    await running.close();
  });

  it('sends text, a file, or a copy of a login after its owner again, by a link printed once', async () => {
    const { running, passhold, connect, made, env } = await alice();
    const opened = (url: string, password?: string) => openSend('', readSendLink(new URL(url).hash.slice(1))!, password, running.fetcher, running.fetcher);

    const text = await passhold(['send', 'the', 'door', 'code', 'is', '4821', '--opens', '2', '--expires', '1h']);
    expect(text.code).toBe(0);
    expect(text.err).toMatch(/Opens 2 times/);
    expect((await opened(text.out.trim())).body.text).toBe('the door code is 4821');

    // A copy of a login is plain text out: the password again, or nothing is made.
    expect((await passhold(['send', 'passhold://personal/Bank'], ['not the password'])).out).toBe('');
    expect((await connect(made.session).sends()).sends).toHaveLength(1);
    const copy = await passhold(['send', 'passhold://personal/Bank', '--password'], [PASSWORD, 'between-us']);
    const item = (await opened(copy.out.trim(), 'between-us')).body.item!;
    expect(item.name).toBe('Bank');
    expect(item.fields).toContainEqual({ label: 'Password', value: 'bank-Secret-2!', hidden: true });

    mkdirSync(env.PASSHOLD_HOME!, { recursive: true });
    const file = path(env.PASSHOLD_HOME!, 'report.txt');
    writeFileSync(file, 'quarterly numbers');
    const sent = await opened((await passhold(['send', '--file', file, '--expires', '7d'])).out.trim());
    const [attached] = sent.body.files!;
    expect(attached!.name).toBe('report.txt');
    expect(new TextDecoder().decode(await sent.file(attached!.id))).toBe('quarterly numbers');
    expect((await passhold(['send', 'x', '--expires', '2w'])).err).toMatch(/--expires is 1h, 1d, 7d or 30d/);
    await running.close();
  });

  it('is refused where the server makes no Sends, before a copy’s password is asked; and takes no file where it makes Sends without them', async () => {
    // Production keeps Send off (`/providers`: `send: false`), whatever the plan.
    const off = await alice({ ...paid, send: false });
    for (const args of [['send', 'hello'], ['send', 'passhold://personal/Bank']]) {
      const refused = await off.passhold(args, [PASSWORD]);
      expect([refused.code, refused.out]).toEqual([1, '']);
      expect(refused.err).toMatch(/does not offer Send yet/);
    }
    await off.running.close();

    // Sends made, with no file store behind them (`sendFiles: false`): text goes, a file is refused before it is read.
    const { running, passhold, env } = await alice({ ...paid, files: false });
    mkdirSync(env.PASSHOLD_HOME!, { recursive: true });
    const file = path(env.PASSHOLD_HOME!, 'report.txt');
    writeFileSync(file, 'quarterly numbers');
    const withFile = await passhold(['send', '--file', file]);
    expect([withFile.code, withFile.out]).toEqual([1, '']);
    expect(withFile.err).toMatch(/does not offer files in a Send yet/);
    expect((await passhold(['send', 'just', 'text'])).code).toBe(0);
    await running.close();
  });

  it('keeps a file with an item, sealed here: listed, read back, written out and deleted, and the extension opens it', async () => {
    const { running, from, passhold, connect, made, env } = await alice();
    const written: Uint8Array[] = [];
    const shell = terminalOf(passhold, env);
    mkdirSync(env.PASSHOLD_HOME!, { recursive: true });
    const scan = path(env.PASSHOLD_HOME!, 'passport.pdf');
    const secret = '%PDF-1.7 passport number P1234567';
    writeFileSync(scan, secret);

    const added = await passhold(['file', 'add', 'passhold://personal/Bank', scan]);
    expect(added.code).toBe(0);
    const id = added.out.trim();
    expect(added.err).toMatch(/Sealed and kept with Bank/);

    const listed = await passhold(['file', 'list', 'Bank']);
    expect(listed.out).toBe(`${id}\t${secret.length}\tpassport.pdf\n`);
    // What opens it never reaches the output, with --json or without.
    const json = await passhold(['file', 'list', 'Bank', '--json']);
    expect(JSON.parse(json.out)).toEqual([expect.objectContaining({ id, name: 'passport.pdf', type: 'application/pdf', size: secret.length })]);
    expect(JSON.parse(json.out)[0]).not.toHaveProperty('key');
    expect(JSON.parse((await passhold(['get', 'Bank', '--json'])).out).attachments[0]).not.toHaveProperty('key');

    // As the extension reads it: the record names the file, and its key opens what the store holds.
    const records = (await connect(made.session).pull(0)).records;
    const vault = (await applyPulled(emptyData(), {}, records as never, await recordsKey(made.productKey.key))).data;
    const named = attachmentsOf(vault.items.find((item) => item.title === 'Bank')!)[0]!;
    expect(new TextDecoder().decode(await fetchFile(() => connect(made.session).fileAddress(named.id), named, from))).toBe(secret);
    // The server holds no name, and the store nothing readable.
    const rows = await running.sql.query<Record<string, unknown>>('SELECT * FROM files');
    expect(JSON.stringify(rows)).not.toMatch(/passport/);

    const out = await shell.run(['file', 'get', 'Bank', 'passport.pdf'], written);
    expect([out.code, new TextDecoder().decode(written[0])]).toEqual([0, secret]);
    const target = path(env.PASSHOLD_HOME!, 'out.pdf');
    expect((await passhold(['file', 'get', 'Bank', id, '--out', target])).code).toBe(0);
    expect(readFileSync(target, 'utf8')).toBe(secret);
    expect(statSync(target).mode & 0o777).toBe(0o600);

    const gone = await passhold(['file', 'rm', 'Bank', 'passport.pdf']);
    expect([gone.code, gone.err]).toEqual([0, expect.stringMatching(/Deleted passport.pdf from Bank/)]);
    expect((await passhold(['file', 'list', 'Bank'])).out).toBe('');
    expect((await connect(made.session).files()).used).toBe(0);
    expect((await passhold(['file', 'get', 'Bank', 'passport.pdf'])).err).toMatch(/No file named "passport.pdf"/);
    await running.close();
  });

  it('refuses a file the store hands back changed, writing nothing, and keeps another device’s edit made at the same moment', async () => {
    let bend: ((bytes: Uint8Array) => Uint8Array) | null = null;
    let race: (() => Promise<void>) | null = null;
    const hostile =
      (from: Fetcher): Fetcher =>
      async (input, init) => {
        if (race && input.startsWith('/sync') && init?.method === 'POST') {
          const now = race;
          race = null;
          await now();
        }
        const answer = await from(input, init);
        if (!bend || !input.startsWith('/__files/') || (init?.method ?? 'GET') !== 'GET') return answer;
        return new Response(bend(new Uint8Array(await answer.arrayBuffer())) as BodyInit, { status: 200 });
      };
    const kit = await alice(paid, (from) => ({ fetcher: hostile(from) }));
    const { running, passhold, connect, made, env } = kit;
    mkdirSync(env.PASSHOLD_HOME!, { recursive: true });
    const note = path(env.PASSHOLD_HOME!, 'note.txt');
    writeFileSync(note, 'the real file');

    // The browser changes the Bank login just before the terminal sends its own change of it.
    race = async () => {
      const key = await recordsKey(made.productKey.key);
      const pulled = await applyPulled(emptyData(), {}, (await connect(made.session).pull(0)).records as never, key);
      const bank = pulled.data.items.find((item) => item.title === 'Bank')!;
      const edited = updateLogin(pulled.data, bank.id, { title: 'Bank', username: 'alice', password: 'changed-Elsewhere-3!', urls: bank.urls, notes: bank.notes }, Date.now() + 1);
      const plan = await planPush({ ...edited, items: edited.items.filter((item) => item.id === bank.id), wallet: [] }, pulled.known, key, 'other-browser');
      await connect(made.session).push(plan.records);
    };
    expect((await passhold(['file', 'add', 'Bank', note])).code).toBe(0);
    expect((await passhold(['get', 'passhold://personal/Bank/password'])).out.trim()).toBe('changed-Elsewhere-3!');
    expect((await passhold(['file', 'list', 'Bank'])).out).toMatch(/note\.txt/);

    bend = (bytes) => bytes.map((value, at) => (at === 3 ? value ^ 1 : value));
    const target = path(env.PASSHOLD_HOME!, 'bent.txt');
    const refused = await passhold(['file', 'get', 'Bank', 'note.txt', '--out', target]);
    expect([refused.code, refused.out, existsSync(target)]).toEqual([1, '', false]);
    bend = () => new TextEncoder().encode('a file of the server’s own');
    expect((await passhold(['file', 'get', 'Bank', 'note.txt'])).out).toBe('');
    await running.close();
  });

  it('is refused on the free plan, as the whole command line is, and keeps nothing', async () => {
    const { running, passhold, connect, made } = await alice({ ...paid, personalPlan: 'free' });
    const refused = await passhold(['send', 'hello']);
    expect([refused.code, refused.out]).toEqual([1, '']);
    expect(refused.err).toMatch(/part of Premium/);
    expect(await connect(made.session).sends().catch(() => null)).not.toEqual({ sends: [expect.anything()] });
    await running.close();
  });

  it('writes nothing under Passhold’s key while the account asks for a new one, keeps mustReplace sticky if the server drops it, and writes again only after the key is replaced', async () => {
    const { running, passhold, unlock, connect, send, made, data, email } = await alice();
    const flag = (on: boolean) => running.sql.query("UPDATE product_keys SET must_replace = $2 WHERE product = 'passhold' AND account_id = (SELECT id FROM accounts WHERE email_normalised = $1)", [email, on]);
    const revisions = () => running.sql.query<{ id: string; rev: number }>("SELECT id, rev FROM records WHERE product = 'passhold' ORDER BY id");
    // What the server sets once an emergency contact who was handed the key is withdrawn.
    await flag(true);
    const before = await revisions();
    expect((await passhold(['get', 'Bank'])).out).toBe('bank-Secret-2!\n');
    for (const write of [['edit', 'Bank', 'username=bob'], ['create', 'login', 'title=New', 'username=new'], ['delete', 'Bank']]) {
      const refused = await passhold(write);
      expect(refused.code).toBe(1);
      expect(refused.err).toMatch(/Passhold’s key must be replaced before anything is written here/);
    }
    expect(await revisions()).toEqual(before);
    // Server clearing must_replace without replacing the key MUST NOT clear the terminal's persisted mustReplace flag.
    await flag(false);
    const stillRefused = await passhold(['edit', 'Bank', 'username=bob']);
    expect(stillRefused.code).toBe(1);
    expect(stillRefused.err).toMatch(/Passhold’s key must be replaced before anything is written here/);
    expect(await revisions()).toEqual(before);

    // Once a browser actually replaces the key (new digest) and re-seals items, signing in & unlocking clears mustReplace.
    const browserApi = connect(made.session);
    const root = await checkRecoveryKey(browserApi, made.session.account.id, made.recoveryKey);
    const replaced = await replaceProductKey(browserApi, made.productKey, root);
    const pulled = await browserApi.pull(0);
    const known = Object.fromEntries(pulled.records.map((r) => [r.id, { rev: r.rev, sig: '' }]));
    const plan = await planPush(data, known, await recordsKey(replaced.productKey.key), DEVICE.deviceId);
    expect((await browserApi.push(plan.records)).accepted).toHaveLength(plan.records.length);
    expect((await passhold(['login', '--email', email], [PASSWORD])).code).toBe(0);
    expect((await unlock([], [PASSWORD])).code).toBe(0);
    expect((await passhold(['edit', 'Bank', 'username=bob'])).code).toBe(0);
    expect((await passhold(['get', 'Bank', '--field', 'username'])).out).toBe('bob\n');
    await running.close();
  });

  it('opens an unbound key read only, refuses a swapped box, and holds the chain across a replacement', async () => {
    let bend: ((keys: AccountKeysResponse) => AccountKeysResponse | Promise<AccountKeysResponse>) | null = null;
    const log: string[] = [];
    const { running, from, browser, send, connect } = await server(paid);
    const hostile: Fetcher = async (input, init) => {
      const pathOnly = String(input).split('?')[0]!;
      const method = init?.method ?? 'GET';
      log.push(`${method} ${pathOnly}`);
      const answer = await from(input, init);
      if (!bend || method !== 'GET' || !pathOnly.endsWith('/account/keys') || !answer.ok) return answer;
      return new Response(JSON.stringify(await bend((await answer.json()) as AccountKeysResponse)), {
        status: answer.status,
        headers: { 'content-type': 'application/json' },
      });
    };
    const writes = (since: number) => log.slice(since).filter((line) => /^(POST|PUT|DELETE) \/(sync|sends|files|account\/keys|orgs\/)/.test(line));
    const email = 'bound-cli@example.test';
    await startRegistration('', email, browser);
    const made = await createAccount({ baseUrl: '', fetcher: browser }, { email, code: running.codeFor(email)!, password: PASSWORD, product: PRODUCT, ...DEVICE });
    const data = await contents();
    await send(made.session, made.productKey.key, data);
    const reseal = async (api: HttpSyncAdapter, key: CryptoKey) => {
      const pulled = await api.pull(0);
      const known = Object.fromEntries(pulled.records.map((r) => [r.id, { rev: r.rev, sig: '' }]));
      const plan = await planPush(data, known, await recordsKey(key), DEVICE.deviceId);
      expect((await api.push(plan.records)).accepted).toHaveLength(plan.records.length);
    };

    // First unlock with binding stripped: opens read only, refuses every write.
    const stripped = (keys: AccountKeysResponse): AccountKeysResponse => ({ ...keys, box: keys.box && { ...keys.box, binding: null, chain: [] } });
    bend = stripped;
    const { passhold, unlock, env } = terminal('binding-cli', hostile);
    expect((await passhold(['login', '--email', email], [PASSWORD])).code).toBe(0);
    expect((await unlock([], [PASSWORD])).code).toBe(0);
    const mark = log.length;
    expect((await passhold(['get', 'Bank'])).out).toBe('bank-Secret-2!\n');
    mkdirSync(env.PASSHOLD_HOME!, { recursive: true });
    const note = path(env.PASSHOLD_HOME!, 'note.txt');
    writeFileSync(note, 'secret');
    for (const cmd of [
      ['edit', 'Bank', 'username=bob'],
      ['create', 'login', 'title=New', 'username=new'],
      ['delete', 'Bank'],
      ['send', 'hello'],
      ['file', 'add', 'Bank', note],
    ]) {
      const refused = await passhold(cmd);
      expect(refused.code, cmd.join(' ')).toBe(1);
      expect(refused.err, cmd.join(' ')).toMatch(/isn’t confirmed yet/);
    }
    expect(writes(mark)).toEqual([]);

    // Box swapped under the root's word: refused at unlock.
    bend = async (keys) => {
      const fake = await generateDataKey();
      const root = keys.root!.publicKey;
      return {
        ...keys,
        box: {
          ...keys.box!,
          box: await sealProductBox(fake, root, keys.accountId, PRODUCT),
          pin: await sealRootPin(fake, { root, sheetVerifiedAt: null }, keys.accountId, PRODUCT),
        },
      };
    };
    const swapped = await unlock([], [PASSWORD]);
    expect(swapped.code).toBe(1);
    expect(swapped.err).toMatch(/not this account’s/);

    // Honest server: unlock checks the binding, records `held`, and writes work.
    bend = null;
    expect((await unlock([], [PASSWORD])).code).toBe(0);
    expect((await passhold(['edit', 'Bank', 'username=alice-2'])).code).toBe(0);
    expect((await passhold(['get', 'Bank', '--field', 'username'])).out).toBe('alice-2\n');

    // Another device replaces Passhold's key: capture the old box first, then replace through the root and re-seal items under the new key.
    const browserApi = connect(made.session);
    const beforeReplace = await browserApi.accountKeys();
    const root = await checkRecoveryKey(browserApi, made.session.account.id, made.recoveryKey);
    const replaced = await replaceProductKey(browserApi, made.productKey, root);
    expect(replaced.productKey.keyGeneration).toBe(made.productKey.keyGeneration + 1);
    await reseal(browserApi, replaced.productKey.key);

    // Replacing the key ends other sessions of Passhold: signing in again keeps `held`, and unlock takes the replacement through the root's chain.
    expect((await passhold(['login', '--email', email], [PASSWORD])).code).toBe(0);
    expect((await unlock([], [PASSWORD])).code).toBe(0);

    // Server replays the pre-replacement box and its valid gen-1 binding: refused now that held moved on.
    bend = (keys) => ({ ...keys, box: beforeReplace.box });
    const replayed = await unlock([], [PASSWORD]);
    expect(replayed.code).toBe(1);
    expect(replayed.err).toMatch(/not this account’s/);

    // Server swaps in a different unbound key: refused now that held is recorded.
    bend = async (keys) => {
      const fake = await generateDataKey();
      const r = keys.root!.publicKey;
      return {
        ...keys,
        box: {
          ...keys.box!,
          box: await sealProductBox(fake, r, keys.accountId, PRODUCT),
          pin: await sealRootPin(fake, { root: r, sheetVerifiedAt: null }, keys.accountId, PRODUCT),
          binding: null,
          chain: [],
        },
      };
    };
    const unboundSwap = await unlock([], [PASSWORD]);
    expect(unboundSwap.code).toBe(1);
    expect(unboundSwap.err).toMatch(/not this account’s/);

    // Server strips binding and changes keyGeneration while keeping the same key digest: refused at unlock.
    bend = (keys) => ({
      ...keys,
      box: { ...keys.box!, keyGeneration: keys.box!.keyGeneration + 1, binding: null, chain: [] },
    });
    const bumpedGen = await unlock([], [PASSWORD]);
    expect(bumpedGen.code).toBe(1);
    expect(bumpedGen.err).toMatch(/not this account’s/);

    // Item 6 (round 2): Once CLI holds a key (`account.held` recorded), if the server hides `box: null`,
    // BOTH `prove` (`export`) and `unlock` (`productKey`) MUST refuse and send ZERO `POST /account/keys/box` writes.
    bend = null;
    expect((await unlock([], [PASSWORD])).code).toBe(0);
    bend = (keys) => ({ ...keys, box: null });
    const markHiddenProve = log.length;
    const hiddenProve = await passhold(['export', '--format', 'json'], [PASSWORD]);
    expect(hiddenProve.code).toBe(1);
    expect(writes(markHiddenProve)).toEqual([]);

    const markHiddenUnlock = log.length;
    const hiddenUnlock = await unlock([], [PASSWORD]);
    expect(hiddenUnlock.code).toBe(1);
    expect(hiddenUnlock.err).toMatch(/not this account’s/);
    expect(writes(markHiddenUnlock)).toEqual([]);

    // Honest unlock on the replaced key works; then server flags mustReplace during a write (`refuseOldKey`).
    bend = null;
    expect((await unlock([], [PASSWORD])).code).toBe(0);
    bend = (keys) => ({ ...keys, box: { ...keys.box!, mustReplace: true } });
    const markFlag = log.length;
    const refusedFlag = await passhold(['edit', 'Bank', 'username=alice-flagged']);
    expect(refusedFlag.code).toBe(1);
    expect(refusedFlag.err).toMatch(/must be replaced/);
    expect(writes(markFlag)).toEqual([]);

    // Server clears mustReplace afterwards: both retrying the write AND unlocking again under the same key still refuse writes.
    bend = null;
    const markAfterClear = log.length;
    const stillRefused = await passhold(['edit', 'Bank', 'username=alice-after-clear']);
    expect(stillRefused.code).toBe(1);
    expect(stillRefused.err).toMatch(/must be replaced/);
    expect((await unlock([], [PASSWORD])).code).toBe(0);
    const stillRefusedAfterReunlock = await passhold(['edit', 'Bank', 'username=alice-reunlock']);
    expect(stillRefusedAfterReunlock.code).toBe(1);
    expect(stillRefusedAfterReunlock.err).toMatch(/must be replaced/);
    expect(writes(markAfterClear)).toEqual([]);

    // Replacing the key (digest changes) clears mustReplace and restores writing.
    const replacedAgain = await replaceProductKey(browserApi, replaced.productKey, root);
    await reseal(browserApi, replacedAgain.productKey.key);
    expect((await passhold(['login', '--email', email], [PASSWORD])).code).toBe(0);
    expect((await unlock([], [PASSWORD])).code).toBe(0);
    expect((await passhold(['edit', 'Bank', 'username=alice-3'])).code).toBe(0);
    expect((await passhold(['get', 'Bank', '--field', 'username'])).out).toBe('alice-3\n');

    // Root changes while keeping the same key, and server strips its binding: both open 1 (recovery key) AND open 2 (password, mustReplace=false) stay read-only.
    const rotated = await replaceAccountRoot(browserApi, {
      productKey: replacedAgain.productKey,
      method: 'password',
      proof: { keys: (await passwordKeys({ baseUrl: '', fetcher: browser }, email, PASSWORD)).keys },
    });
    expect((await passhold(['login', '--email', email], [PASSWORD])).code).toBe(0);
    bend = (keys) => ({ ...keys, box: { ...keys.box!, binding: null, chain: [], mustReplace: false } });
    expect((await unlock(['--recovery-key'], [rotated.recoveryKey])).code).toBe(0);
    const markNewRoot1 = log.length;
    expect((await passhold(['edit', 'Bank', 'username=alice-new-root-1'])).code).toBe(1);
    expect(writes(markNewRoot1)).toEqual([]);
    // Second unlock under the new root: rootChanged is now false, server still sends no binding & mustReplace=false -> STILL refuses writes.
    expect((await unlock([], [PASSWORD])).code).toBe(0);
    const markNewRoot2 = log.length;
    expect((await passhold(['edit', 'Bank', 'username=alice-new-root-2'])).code).toBe(1);
    expect(writes(markNewRoot2)).toEqual([]);

    await running.close();
  });
});
