/**
 * Email aliases: an address of the person's own alias service, made for one
 * login, that forwards to their real mailbox — SimpleLogin, addy.io or
 * Firefox Relay, with the person's own API key for it.
 *
 * Passhold asks the service itself. Keyrook's server never sees the key, the
 * alias or any mail: an alias receives a site's password-reset mail, so
 * whoever holds the key that steers it can take over the person's account
 * there, and that key goes nowhere but its own service.
 *
 * - Each service has one fixed origin, written here. The key is sent there
 *   and nowhere else, whatever the item it is kept in says about hosts, and a
 *   redirect is refused rather than followed: a custom header (SimpleLogin's
 *   `Authentication`) would ride along to wherever it pointed.
 * - The key is kept as an API key item in the vault (`aliasKeyDraft`): sealed
 *   with everything else, synced end to end, hidden in every page until asked
 *   for, in the trash when deleted and in an export with the other keys.
 * - The service is told one thing besides the key: the registrable domain of
 *   the login's site, so its owner can tell their aliases apart there. It
 *   learns as much from the first mail that site sends to the alias.
 * - What a service answers is read as data, never as markup, and taken only
 *   if it is a plausible email address (`plausibleAlias`).
 */
import { PassholdError } from './errors.js';
import { siteOf } from './match.js';
import type { ApiKeyDraft, ApiKeyItem, Items, VaultData } from './vault/model.js';
import { addWalletItem, markWalletUsed, updateWalletItem, walletDraftOf } from './vault/wallet.js';

export type AliasProviderId = 'simplelogin' | 'addy' | 'relay';

export interface AliasProvider {
  id: AliasProviderId;
  /** As the service names itself. */
  name: string;
  /** The one origin its key is ever sent to. */
  origin: string;
  /** Its slug in the brand catalogue, for its mark; '' where the catalogue lists none. */
  slug: string;
  /** How a command sends its key, for the API key item (apikey.ts); the alias request below writes its own. */
  sendAs: string;
  /** Its own page where its owner makes a key: opened only on a click. */
  keyPage: string;
  /**
   * Whether it answers a web page (CORS): the web vault offers only those.
   * Firefox Relay lets Bitwarden's web vault alone call it from a page; the
   * extension and the phone call it with no page's origin.
   */
  pages: boolean;
}

export const ALIAS_PROVIDERS: readonly AliasProvider[] = [
  {
    id: 'simplelogin',
    name: 'SimpleLogin',
    origin: 'https://app.simplelogin.io',
    slug: 'simplelogin',
    sendAs: 'header:Authentication',
    keyPage: 'https://app.simplelogin.io/dashboard/api_key',
    pages: true,
  },
  {
    id: 'addy',
    name: 'addy.io',
    origin: 'https://app.addy.io',
    slug: '',
    sendAs: 'bearer',
    keyPage: 'https://app.addy.io/settings/api',
    pages: true,
  },
  {
    id: 'relay',
    name: 'Firefox Relay',
    origin: 'https://relay.firefox.com',
    slug: '',
    // Relay wants `Token <key>`, which no way of apikey.ts writes; the nearest, for a command.
    sendAs: 'header:Authorization',
    keyPage: 'https://relay.firefox.com/accounts/settings/',
    pages: false,
  },
];

/** Every origin an alias request may go to: what the policies list beside Keyrook's. */
export const ALIAS_ORIGINS: readonly string[] = ALIAS_PROVIDERS.map((provider) => provider.origin);

export function aliasProvider(id: unknown): AliasProvider | null {
  return ALIAS_PROVIDERS.find((provider) => provider.id === id) ?? null;
}

const hostOf = (provider: AliasProvider) => new URL(provider.origin).host;

// --- the key, kept as an API key item ---------------------------------------------------------

/**
 * The key for a service, from the vault's own API keys: one filed as sent to
 * that service's host (its item's `hosts`), out of the trash; the one changed
 * last where there are several. A shared vault's keys are not looked at — a
 * family's alias service is not this person's.
 */
export function aliasKeyItem(data: Pick<VaultData, 'wallet'>, id: AliasProviderId): ApiKeyItem | null {
  const provider = aliasProvider(id);
  if (!provider) return null;
  const host = hostOf(provider);
  let found: ApiKeyItem | null = null;
  for (const item of data.wallet) {
    if (item.kind !== 'apikey' || item.deletedAt || !item.key.trim()) continue;
    if (!item.hosts.some((entry) => entry.toLowerCase() === host)) continue;
    if (!found || item.updatedAt > found.updatedAt) found = item;
  }
  return found;
}

/**
 * The API key item a pasted key is kept in: named after its service, filed
 * as sent to its host alone — which is how `aliasKeyItem` finds it again, on
 * this device and every other one the vault syncs to.
 */
export function aliasKeyDraft(id: AliasProviderId, key: string): ApiKeyDraft {
  const provider = aliasProvider(id);
  if (!provider) throw new PassholdError('itemInvalid');
  if (!aliasKeyLooksRight(key)) throw new PassholdError('aliasKeyWrong');
  return {
    kind: 'apikey',
    title: provider.name,
    service: provider.slug,
    key: key.trim(),
    keyId: '',
    hosts: [hostOf(provider)],
    sendAs: provider.sendAs,
    env: '',
    environment: '',
    scopes: '',
    issuedAt: null,
    expiresAt: null,
    notes: '',
  };
}

/**
 * The vault once its owner's service made an alias: the key used marked so,
 * or — for one just pasted, which the service has now taken — kept: in the
 * service's item, its old key in the item's history, or in a new one.
 */
export function keepAliasKey<T extends Items>(data: T, id: AliasProviderId, pasted: string | null, now = Date.now()): T {
  const held = aliasKeyItem(data, id);
  if (pasted === null) return held ? markWalletUsed(data, held.id, now) : data;
  const draft = aliasKeyDraft(id, pasted);
  if (!held) {
    const added = addWalletItem(data, draft, now);
    return markWalletUsed(added.data, added.item.id, now);
  }
  const kept = held.key === draft.key ? data : updateWalletItem(data, held.id, { ...walletDraftOf(held), key: draft.key } as ApiKeyDraft, now);
  return markWalletUsed(kept, held.id, now);
}

/** Which services a vault holds keys for, and the one asked for an alias last: what a page is told, never a key. */
export function aliasView(data: Pick<VaultData, 'wallet'>): { keys: AliasProviderId[]; last: AliasProviderId | null } {
  let last: { id: AliasProviderId; at: number } | null = null;
  const keys: AliasProviderId[] = [];
  for (const provider of ALIAS_PROVIDERS) {
    const item = aliasKeyItem(data, provider.id);
    if (!item) continue;
    keys.push(provider.id);
    const at = item.lastUsedAt ?? 0;
    if (at && (!last || at > last.at)) last = { id: provider.id, at };
  }
  return { keys, last: last?.id ?? keys[0] ?? null };
}

/**
 * Whether a pasted key could be one: printable, no spaces, of a length the
 * three issue. What is not is never sent: a sentence pasted by mistake, a
 * key cut short, a line break that would split a header.
 */
export function aliasKeyLooksRight(key: string): boolean {
  return /^[\x21-\x7e]{16,512}$/.test(key.trim());
}

// --- the site a service is told ---------------------------------------------------------------

/**
 * The one thing about the login a service is told: its first website's
 * registrable domain (`accounts.example.co.uk` → `example.co.uk`). Never a
 * path, a query or a full address, and nothing for a site with no domain —
 * an address, `localhost` — or a login with no website.
 */
export function aliasSite(urls: readonly string[]): string | null {
  for (const url of urls) {
    const site = siteOf(url);
    if (site?.domain) return site.domain;
  }
  return null;
}

// --- asking a service ------------------------------------------------------------------------

export type AliasFetcher = (input: string, init?: RequestInit) => Promise<Response>;

/** Longer than any of the three takes to answer; past it, the service is not answering. */
export const ALIAS_TIMEOUT = 20_000;
/** An answer is a small JSON object: anything longer is not one of theirs. */
const ANSWER_LIMIT = 64 * 1024;

const LOCAL = /^[A-Za-z0-9_](?:[A-Za-z0-9._+-]{0,63})$/;
const DOMAIN = /^(?=.{4,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

/**
 * Whether a service's answer is an email address a sign-up form can take,
 * and nothing more: letters, digits and `._+-` before the @, a domain name
 * after it. What becomes a field's value must not be markup, a sentence, a
 * second address or a line break, whoever wrote the answer.
 */
export function plausibleAlias(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 254) return false;
  const at = value.indexOf('@');
  if (at < 1 || at !== value.lastIndexOf('@')) return false;
  const local = value.slice(0, at);
  return LOCAL.test(local) && !local.includes('..') && !local.endsWith('.') && DOMAIN.test(value.slice(at + 1));
}

/** A domain a service offers to make aliases under, as plausible as an alias's own. */
function plausibleDomain(value: unknown): value is string {
  return typeof value === 'string' && DOMAIN.test(value);
}

interface Call {
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
}

/** The headers that carry the key, as each service reads it. */
function authOf(provider: AliasProvider, key: string): Record<string, string> {
  switch (provider.id) {
    case 'simplelogin':
      return { Authentication: key };
    case 'addy':
      return { Authorization: `Bearer ${key}`, 'X-Requested-With': 'XMLHttpRequest' };
    case 'relay':
      return { Authorization: `Token ${key}` };
  }
}

/**
 * One request to a service, at its own origin only. Nothing is followed:
 * `redirect: 'error'`, so a key in a header of its own is not carried on to
 * wherever a redirect points; no cookies, no referrer, nothing cached.
 */
async function ask(provider: AliasProvider, key: string, call: Call, fetcher: AliasFetcher): Promise<unknown> {
  const url = new URL(call.path, provider.origin);
  // A path is this file's, never a service's or a page's; held all the same, as the one line between the key and another host.
  if (url.origin !== provider.origin) throw new PassholdError('aliasRefused');
  let response: Response;
  try {
    response = await fetcher(url.href, {
      method: call.method,
      headers: {
        Accept: 'application/json',
        ...(call.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...authOf(provider, key),
      },
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      signal: AbortSignal.timeout(ALIAS_TIMEOUT),
    });
  } catch {
    // Offline, refused, timed out, redirected: all one to the person — the service did not answer.
    throw new PassholdError('aliasUnreachable');
  }
  if (response.redirected) throw new PassholdError('aliasRefused');
  const text = await response.text().catch(() => '');
  const answer = text.length <= ANSWER_LIMIT ? parse(text) : undefined;
  if (!response.ok) throw new PassholdError(refusalOf(provider, response.status, answer));
  if (answer === undefined) throw new PassholdError('aliasRefused');
  return answer;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * What a refusal means, from each service's own code (read from their
 * sources, December 2026): a wrong key is a 401 from all three; a free
 * plan's limit is SimpleLogin's 400, Relay's 403 `free_tier_limit` and
 * addy.io's 403; too many at once is a 429; a 5xx is a service not answering.
 */
function refusalOf(provider: AliasProvider, status: number, answer: unknown): 'aliasKeyWrong' | 'aliasLimit' | 'aliasTooMany' | 'aliasUnreachable' | 'aliasRefused' {
  if (status === 401) return 'aliasKeyWrong';
  if (status === 429) return 'aliasTooMany';
  if (status >= 500) return 'aliasUnreachable';
  const code = typeof answer === 'object' && answer !== null ? (answer as { error_code?: unknown }).error_code : undefined;
  if (provider.id === 'simplelogin' && status === 400) return 'aliasLimit';
  if (provider.id === 'relay' && status === 403 && code === 'free_tier_limit') return 'aliasLimit';
  if (provider.id === 'addy' && status === 403) return 'aliasLimit';
  return 'aliasRefused';
}

function field(value: unknown, ...path: string[]): unknown {
  let at = value;
  for (const name of path) {
    if (typeof at !== 'object' || at === null || Array.isArray(at)) return undefined;
    at = (at as Record<string, unknown>)[name];
  }
  return at;
}

/**
 * A new alias from the person's own service, with their own key, for the
 * login at `site` (`aliasSite`; null tells the service nothing of it).
 * Throws `PassholdError` with an `alias…` code for each thing that can go
 * wrong; never with the key, nor with anything the service said.
 */
export async function createAlias(id: AliasProviderId, key: string, site: string | null, fetcher: AliasFetcher): Promise<string> {
  const provider = aliasProvider(id);
  if (!provider) throw new PassholdError('aliasRefused');
  const secret = key.trim();
  if (!aliasKeyLooksRight(secret)) throw new PassholdError('aliasKeyWrong');
  const label = site && plausibleDomain(site) ? site : null;
  let made: unknown;
  switch (provider.id) {
    case 'simplelogin': {
      // `hostname`: where SimpleLogin records the alias as used, and, if its owner chose so there, names it after.
      const query = label ? `?hostname=${encodeURIComponent(label)}` : '';
      const answer = await ask(provider, secret, { method: 'POST', path: `/api/alias/random/new${query}`, body: {} }, fetcher);
      made = field(answer, 'alias') ?? field(answer, 'email');
      break;
    }
    case 'addy': {
      // addy.io makes an alias only under a domain its owner may use: the one they made their default there.
      const options = await ask(provider, secret, { method: 'GET', path: '/api/v1/domain-options' }, fetcher);
      const listed = field(options, 'data');
      const domain = [field(options, 'defaultAliasDomain'), Array.isArray(listed) ? listed[0] : undefined].find(plausibleDomain);
      if (!domain) throw new PassholdError('aliasRefused');
      const answer = await ask(provider, secret, { method: 'POST', path: '/api/v1/aliases', body: { domain, ...(label ? { description: label } : {}) } }, fetcher);
      made = field(answer, 'data', 'email');
      break;
    }
    case 'relay': {
      const answer = await ask(provider, secret, { method: 'POST', path: '/api/v1/relayaddresses/', body: label ? { description: label } : {} }, fetcher);
      made = field(answer, 'full_address');
      break;
    }
  }
  if (!plausibleAlias(made)) throw new PassholdError('aliasRefused');
  return made;
}
