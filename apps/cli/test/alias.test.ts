/**
 * `passhold alias`: a new address at the person's own alias service, asked
 * with the key their vault keeps — or one typed unseen, kept once the service
 * takes it — at that service's own address and nowhere else, against the
 * account's own server from the kit. The alias services are played here.
 */
import { existsSync } from 'node:fs';
import { createAccount, startRegistration, type Fetcher } from '@keyrook/account';
import { afterAll, describe, expect, it } from 'vitest';
import { PRODUCT, type AliasFetcher } from '@passhold/core';
import { contents, DEVICE, forgetHomes, KIT, PASSWORD, server, terminal } from './kit.js';

afterAll(forgetHomes);

/** Made up for this test: it opens nothing anywhere. */
const KEY = 'sl_cli_test_only_9f8e7d6c5b4a3928';

describe.skipIf(!existsSync(KIT))('passhold alias', () => {
  it('asks the person’s own service with their key, keeps a key typed unseen once taken, and says plainly what went wrong', async () => {
    const { running, from, browser, send } = await server();
    const email = 'aliases@example.test';
    await startRegistration('', email, browser);
    const made = await createAccount({ baseUrl: '', fetcher: browser }, { email, code: running.codeFor(email)!, password: PASSWORD, product: PRODUCT, ...DEVICE });
    await send(made.session, made.productKey.key, await contents());

    // What the account's server is sent, kept to look for the key in: it must never be there in the clear.
    const toKeyrook: string[] = [];
    const account: Fetcher = async (input, init) => {
      toKeyrook.push(`${input} ${typeof init?.body === 'string' ? init.body : ''}`);
      return from(input, init);
    };
    const asked: { url: string; headers: Record<string, string> }[] = [];
    const services: AliasFetcher = async (url, init) => {
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      asked.push({ url, headers });
      if (headers['authentication'] !== KEY) return new Response('{"error":"Wrong api key"}', { status: 401 });
      return Response.json({ alias: 'sun.moon42@aleeas.com' }, { status: 201 });
    };
    const { passhold, unlock } = terminal('alias', account, { aliasFetcher: services });
    expect((await passhold(['login', '--email', email], [PASSWORD])).code).toBe(0);
    expect((await unlock([], [PASSWORD])).code).toBe(0);

    expect((await passhold(['alias', 'mailbox'])).err).toMatch(/Say which service: passhold alias <simplelogin\|addy\|relay>/);
    // No key held: nothing is sent anywhere.
    expect((await passhold(['alias', 'simplelogin'])).err).toMatch(/No SimpleLogin API key in your vault\. Add yours: passhold alias simplelogin --new-key/);
    expect(asked).toEqual([]);

    // A key the service refuses is said so, and not kept.
    const refused = await passhold(['alias', 'simplelogin', '--new-key'], ['not-the-key-not-the-key']);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/SimpleLogin did not take this API key/);
    expect(refused.out).toBe('');

    // Typed unseen, taken, kept: the alias on the output, the site's registrable domain all the service hears of the login.
    const first = await passhold(['alias', 'simplelogin', '--site', 'https://accounts.shop.example.com/join?ref=me', '--new-key'], [KEY]);
    expect(first.code).toBe(0);
    expect(first.out).toBe('sun.moon42@aleeas.com\n');
    expect(first.err).toMatch(/Kept your SimpleLogin API key in your vault/);
    expect(asked.at(-1)).toMatchObject({ url: 'https://app.simplelogin.io/api/alias/random/new?hostname=example.com', headers: { authentication: KEY } });

    // Next time it is the vault's own, read back from the account as an API key item filed for SimpleLogin's host.
    const again = await passhold(['alias', 'simplelogin']);
    expect(again.out).toBe('sun.moon42@aleeas.com\n');
    expect(asked.at(-1)!.url).toBe('https://app.simplelogin.io/api/alias/random/new');
    expect((await passhold(['get', 'SimpleLogin'])).out).toBe(`${KEY}\n`);
    expect((await passhold(['get', 'SimpleLogin', '--field', 'host'])).out).toBe('app.simplelogin.io\n');

    // Every request with the key went to SimpleLogin's API; the account's server had it only sealed.
    for (const request of asked) expect(new URL(request.url).origin).toBe('https://app.simplelogin.io');
    expect(toKeyrook.some((line) => line.includes(KEY))).toBe(false);
    expect(toKeyrook.some((line) => /simplelogin|addy|relay/i.test(line.split(' ')[0]!))).toBe(false);
  });
});
