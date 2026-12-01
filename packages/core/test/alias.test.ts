import { describe, expect, it } from 'vitest';
import {
  addWalletItem,
  ALIAS_ORIGINS,
  ALIAS_PROVIDERS,
  aliasKeyDraft,
  aliasKeyItem,
  aliasView,
  aliasSite,
  createAlias,
  emptyData,
  exportApiKeysCsv,
  isPassholdError,
  keepAliasKey,
  plausibleAlias,
  trashWalletItem,
  type AliasFetcher,
  type AliasProviderId,
} from '@passhold/core';

const KEY = 'sl_9f8e7d6c5b4a39281706f5e4d3c2b1a0';

interface Seen {
  url: string;
  init: RequestInit;
  headers: Record<string, string>;
  body: unknown;
}

/** A service that answers each path as told, and remembers every request it was sent. */
function service(answers: Record<string, () => Response>): { fetcher: AliasFetcher; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetcher: AliasFetcher = async (url, init = {}) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    seen.push({ url, init, headers, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body });
    const path = new URL(url).pathname;
    const answer = answers[path];
    if (!answer) return new Response('{}', { status: 404 });
    return answer();
  };
  return { fetcher, seen };
}

const json = (value: unknown, status = 200) => () => new Response(typeof value === 'string' ? value : JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

const RIGHT: Record<AliasProviderId, Record<string, () => Response>> = {
  simplelogin: { '/api/alias/random/new': json({ alias: 'wonder.cat123@aleeas.com', email: 'wonder.cat123@aleeas.com', id: 1 }, 201) },
  addy: {
    '/api/v1/domain-options': json({ data: ['anonaddy.me', 'me.anonaddy.com'], sharedDomains: ['anonaddy.me'], defaultAliasDomain: 'me.anonaddy.com', defaultAliasFormat: 'random_words' }),
    '/api/v1/aliases': json({ data: { id: 'x', email: 'quiet.river42@me.anonaddy.com', local_part: 'quiet.river42' } }, 201),
  },
  relay: { '/api/v1/relayaddresses/': json({ id: 7, address: 'q8w7e6r5t', full_address: 'q8w7e6r5t@mozmail.com' }, 201) },
};

const code = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(isPassholdError(error)).toBe(true);
    // A refusal is its code and nothing else: never the key, never what the service wrote.
    expect((error as Error).message).not.toContain(KEY);
    return (error as { code: string }).code;
  }
  throw new Error('it was taken');
};

describe('the services', () => {
  it('are three, each at one https origin of its own, and nothing wider', () => {
    expect(ALIAS_ORIGINS).toEqual(['https://app.simplelogin.io', 'https://app.addy.io', 'https://relay.firefox.com']);
    for (const origin of ALIAS_ORIGINS) expect(new URL(origin).origin).toBe(origin);
    // Firefox Relay lets no page but Bitwarden's call it: the web vault leaves it out.
    expect(ALIAS_PROVIDERS.filter((provider) => provider.pages).map((provider) => provider.id)).toEqual(['simplelogin', 'addy']);
  });
});

describe('making an alias', () => {
  it.each(['simplelogin', 'addy', 'relay'] as const)('with %s sends the key to that service alone, in its own header, follows no redirect and sends no cookie', async (id) => {
    const { fetcher, seen } = service(RIGHT[id]);
    const alias = await createAlias(id, KEY, 'example.co.uk', fetcher);
    expect(plausibleAlias(alias)).toBe(true);
    const origin = ALIAS_PROVIDERS.find((provider) => provider.id === id)!.origin;
    expect(seen.length).toBeGreaterThan(0);
    for (const request of seen) {
      expect(new URL(request.url).origin).toBe(origin);
      expect(request.init.redirect).toBe('error');
      expect(request.init.credentials).toBe('omit');
      expect(request.init.referrerPolicy).toBe('no-referrer');
      // The key is in the one header the service reads it from, and nowhere else: not the address, not the body.
      expect(request.url).not.toContain(KEY);
      expect(JSON.stringify(request.body ?? null)).not.toContain(KEY);
      const carrying = Object.entries(request.headers).filter(([, value]) => value.includes(KEY));
      expect(carrying).toEqual([
        id === 'simplelogin' ? ['authentication', KEY] : id === 'addy' ? ['authorization', `Bearer ${KEY}`] : ['authorization', `Token ${KEY}`],
      ]);
    }
  });

  it('tells each service the site’s registrable domain and nothing else of the login', async () => {
    const sl = service(RIGHT.simplelogin);
    await createAlias('simplelogin', KEY, 'example.co.uk', sl.fetcher);
    expect(sl.seen[0]!.url).toBe('https://app.simplelogin.io/api/alias/random/new?hostname=example.co.uk');
    expect(sl.seen[0]!.body).toEqual({});

    const addy = service(RIGHT.addy);
    await createAlias('addy', KEY, 'example.co.uk', addy.fetcher);
    expect(addy.seen.map((request) => [request.init.method, request.url])).toEqual([
      ['GET', 'https://app.addy.io/api/v1/domain-options'],
      ['POST', 'https://app.addy.io/api/v1/aliases'],
    ]);
    // Under the domain its owner made their default at addy.io; the format is left to theirs too.
    expect(addy.seen[1]!.body).toEqual({ domain: 'me.anonaddy.com', description: 'example.co.uk' });

    const relay = service(RIGHT.relay);
    await createAlias('relay', KEY, 'example.co.uk', relay.fetcher);
    expect(relay.seen[0]!.body).toEqual({ description: 'example.co.uk' });

    // No site, nothing about one.
    const bare = service(RIGHT.simplelogin);
    await createAlias('simplelogin', KEY, null, bare.fetcher);
    expect(bare.seen[0]!.url).toBe('https://app.simplelogin.io/api/alias/random/new');
    const bareRelay = service(RIGHT.relay);
    await createAlias('relay', KEY, null, bareRelay.fetcher);
    expect(bareRelay.seen[0]!.body).toEqual({});
  });

  it('never sends a site that is not a domain name, whatever a caller hands it', async () => {
    const sl = service(RIGHT.simplelogin);
    await createAlias('simplelogin', KEY, 'evil.example/&mode=word#', sl.fetcher);
    expect(sl.seen[0]!.url).toBe('https://app.simplelogin.io/api/alias/random/new');
  });

  it('sends nothing at all for a key that cannot be one', async () => {
    for (const key of ['', '   ', 'short', 'two words here and more words', `${KEY}\nX-Other: 1`, 'ключ-ключ-ключ-ключ-ключ']) {
      const { fetcher, seen } = service(RIGHT.simplelogin);
      expect(await code(createAlias('simplelogin', key, 'example.com', fetcher))).toBe('aliasKeyWrong');
      expect(seen).toEqual([]);
    }
  });

  it('says plainly what went wrong: a wrong key, a plan’s limit, too many at once, a service not answering', async () => {
    const cases: [AliasProviderId, Record<string, () => Response>, string][] = [
      ['simplelogin', { '/api/alias/random/new': json({ error: 'Wrong api key' }, 401) }, 'aliasKeyWrong'],
      ['addy', { '/api/v1/domain-options': json({ message: 'Unauthenticated.' }, 401) }, 'aliasKeyWrong'],
      ['relay', { '/api/v1/relayaddresses/': json({ detail: 'Invalid token.' }, 401) }, 'aliasKeyWrong'],
      ['simplelogin', { '/api/alias/random/new': json({ error: 'You have reached the limitation of a free account with the maximum of 5 aliases, please upgrade your plan to create more aliases' }, 400) }, 'aliasLimit'],
      ['relay', { '/api/v1/relayaddresses/': json({ detail: 'You’ve used all 5 email masks included with your free account.', error_code: 'free_tier_limit' }, 403) }, 'aliasLimit'],
      ['relay', { '/api/v1/relayaddresses/': json({ detail: 'Your account is on pause.', error_code: 'account_is_paused' }, 403) }, 'aliasRefused'],
      ['addy', { ...RIGHT.addy, '/api/v1/aliases': json({ message: 'You have reached your limit' }, 403) }, 'aliasLimit'],
      ['addy', { ...RIGHT.addy, '/api/v1/aliases': () => new Response('You have reached your hourly limit for creating new aliases', { status: 429 }) }, 'aliasTooMany'],
      ['simplelogin', { '/api/alias/random/new': json({ error: 'Rate limit exceeded' }, 429) }, 'aliasTooMany'],
      ['relay', { '/api/v1/relayaddresses/': () => new Response('<html>Bad gateway</html>', { status: 502 }) }, 'aliasUnreachable'],
      ['simplelogin', { '/api/alias/random/new': json({ error: 'Disabled account' }, 403) }, 'aliasRefused'],
    ];
    for (const [id, answers, expected] of cases) {
      expect(await code(createAlias(id, KEY, 'example.com', service(answers).fetcher)), `${id} ${expected}`).toBe(expected);
    }
    const offline: AliasFetcher = () => Promise.reject(new TypeError('Failed to fetch'));
    expect(await code(createAlias('addy', KEY, 'example.com', offline))).toBe('aliasUnreachable');
  });

  it('refuses a redirect, which would carry the key on to wherever it points', async () => {
    // A fetch told `redirect: 'error'` fails as a network error; a fetcher that followed anyway is caught after.
    const followed: AliasFetcher = async () => Object.defineProperty(new Response(JSON.stringify({ alias: 'a.b@aleeas.com' }), { status: 200 }), 'redirected', { value: true });
    expect(await code(createAlias('simplelogin', KEY, null, followed))).toBe('aliasRefused');
    const refused: AliasFetcher = async (_url, init) => {
      if (init?.redirect === 'error') throw new TypeError('redirect mode is error');
      return new Response(JSON.stringify({ alias: 'a.b@aleeas.com' }));
    };
    expect(await code(createAlias('simplelogin', KEY, null, refused))).toBe('aliasUnreachable');
  });

  it('takes nothing from a hostile or broken answer that is not an email address a form can hold', async () => {
    const hostile: unknown[] = [
      '<img src=x onerror=alert(1)>@evil.example',
      'a"><script>alert(1)</script>@evil.example',
      'someone@example.com\nBcc: everyone@example.com',
      'someone@example.com, other@example.com',
      'some one@example.com',
      '"quoted"@example.com',
      'javascript:alert(1)//@example.com',
      'a@b@example.com',
      '@example.com',
      'someone@',
      'someone@localhost',
      'someone@127.0.0.1',
      'someone@exa_mple.com',
      '.dot@example.com',
      'dot.@example.com',
      'two..dots@example.com',
      `${'a'.repeat(65)}@example.com`,
      `a@${'b'.repeat(250)}.com`,
      ' padded@example.com',
      'padded@example.com ',
      'someone@example.com‮',
      'sоmeone@example.com', // a Cyrillic о
      42,
      null,
      ['a@example.com'],
      { email: 'a@example.com' },
    ];
    for (const value of hostile) {
      expect(plausibleAlias(value), JSON.stringify(value)).toBe(false);
      const answer = json({ alias: value }, 201);
      expect(await code(createAlias('simplelogin', KEY, null, service({ '/api/alias/random/new': answer }).fetcher)), JSON.stringify(value)).toBe('aliasRefused');
    }
    for (const broken of ['not json', '', '[]', 'null', JSON.stringify({ data: 'x' }), `{"alias":"${'a'.repeat(70_000)}@x.com"}`]) {
      expect(await code(createAlias('simplelogin', KEY, null, service({ '/api/alias/random/new': json(broken, 201) }).fetcher))).toBe('aliasRefused');
    }
    // addy.io's domain goes back to it in a body: one that is not a domain name is not sent.
    const strange = service({ ...RIGHT.addy, '/api/v1/domain-options': json({ data: ['<b>x</b>'], defaultAliasDomain: 'evil.example/../x' }) });
    expect(await code(createAlias('addy', KEY, null, strange.fetcher))).toBe('aliasRefused');
    expect(strange.seen).toHaveLength(1);
  });

  it('takes the addresses the three really make', () => {
    for (const alias of ['wonder.cat123@aleeas.com', '50c9e585-e7f5-41c4-9016-9014c15454bc@anonaddy.me', 'quiet_river+x@me.anonaddy.com', 'q8w7e6r5t@mozmail.com', 'shop.abc@mysub.mozmail.com', 'UPPER.case@Example.ORG']) {
      expect(plausibleAlias(alias), alias).toBe(true);
    }
  });
});

describe('the key, kept in the vault', () => {
  const draft = (id: AliasProviderId, key = KEY) => aliasKeyDraft(id, key);

  it('is an API key item named after its service and filed as sent to its host alone', () => {
    expect(draft('simplelogin')).toMatchObject({ kind: 'apikey', title: 'SimpleLogin', service: 'simplelogin', key: KEY, hosts: ['app.simplelogin.io'], sendAs: 'header:Authentication' });
    expect(draft('addy')).toMatchObject({ title: 'addy.io', service: '', hosts: ['app.addy.io'], sendAs: 'bearer' });
    expect(draft('relay')).toMatchObject({ title: 'Firefox Relay', hosts: ['relay.firefox.com'] });
    expect(draft('addy', `  ${KEY}\n`).key).toBe(KEY);
    expect(() => aliasKeyDraft('addy', 'not a key')).toThrow('aliasKeyWrong');
  });

  it('is found by its service’s host, out of the trash, the one changed last; another service’s is never taken', () => {
    let data = emptyData();
    const older = addWalletItem(data, draft('addy', `${KEY}old`), 1_000);
    data = older.data;
    const newer = addWalletItem(data, draft('addy', `${KEY}new`), 2_000);
    data = newer.data;
    // A key filed for another host, though named for addy.io, is not addy.io's to send.
    data = addWalletItem(data, { ...draft('addy', `${KEY}elsewhere`), hosts: ['api.example.com'] }, 3_000).data;
    data = addWalletItem(data, draft('relay'), 4_000).data;
    expect(aliasKeyItem(data, 'addy')?.key).toBe(`${KEY}new`);
    expect(aliasKeyItem(data, 'simplelogin')).toBeNull();
    expect(aliasView(data).keys).toEqual(['addy', 'relay']);
    data = trashWalletItem(data, newer.item.id, 5_000);
    expect(aliasKeyItem(data, 'addy')?.key).toBe(`${KEY}old`);
  });

  it('is kept only once its service has taken it: in the service’s item, the key it replaces in that item’s history', () => {
    let data = emptyData();
    expect(aliasView(data)).toEqual({ keys: [], last: null });
    data = keepAliasKey(data, 'relay', `  ${KEY}\n`, 1_000);
    const kept = aliasKeyItem(data, 'relay')!;
    expect(kept).toMatchObject({ title: 'Firefox Relay', key: KEY, hosts: ['relay.firefox.com'], lastUsedAt: 1_000 });
    // The same key again is the same item, marked used, and nothing else changes.
    data = keepAliasKey(data, 'relay', KEY, 2_000);
    expect(data.wallet).toHaveLength(1);
    expect(aliasKeyItem(data, 'relay')).toMatchObject({ id: kept.id, updatedAt: 1_000, lastUsedAt: 2_000 });
    // A new key replaces it, as an edit would: the old one in the item's history, not lost.
    data = keepAliasKey(data, 'relay', `${KEY}2`, 3_000);
    expect(data.wallet).toHaveLength(1);
    expect(aliasKeyItem(data, 'relay')!.key).toBe(`${KEY}2`);
    expect(aliasKeyItem(data, 'relay')!.history.map((entry) => entry.password)).toEqual([KEY]);
    // No key pasted: the one held is marked used, which is what the next alias offers first.
    data = keepAliasKey(data, 'simplelogin', KEY, 4_000);
    expect(aliasView(data)).toEqual({ keys: ['simplelogin', 'relay'], last: 'simplelogin' });
    data = keepAliasKey(data, 'relay', null, 5_000);
    expect(aliasView(data).last).toBe('relay');
    expect(() => keepAliasKey(data, 'addy', 'no key')).toThrow('aliasKeyWrong');
  });

  it('goes out in an export with the other API keys: its owner’s, to take elsewhere', () => {
    const { data } = addWalletItem(emptyData(), draft('relay'));
    expect(exportApiKeysCsv(data.wallet)).toContain(KEY);
  });
});

describe('the site a service is told', () => {
  it('is the first website’s registrable domain, or nothing', () => {
    expect(aliasSite(['https://accounts.example.co.uk/signup?ref=me#x'])).toBe('example.co.uk');
    expect(aliasSite(['alice.github.io/blog'])).toBe('alice.github.io');
    expect(aliasSite(['', 'not a site', 'https://shop.example.com'])).toBe('example.com');
    expect(aliasSite(['http://192.168.1.1/admin', 'http://localhost:8080'])).toBeNull();
    expect(aliasSite([])).toBeNull();
  });
});
