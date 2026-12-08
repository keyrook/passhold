/**
 * Passhold's side of the root's word for its key.
 * 
 *
 * A box sealed to the account's root proves no sender: anyone, the server
 * included, can seal to the root's public half. So a Passhold that opens its
 * key from a box takes it as the account's only once the root's word for it
 * (a binding, which only the root's holder can make) checks, or when it holds
 * that key already and vouches for it: it made it here, was handed it over a
 * pairing the person confirmed, opened it from a box whose binding checked,
 * or held it before this build (grandfathered, until a date).
 *
 * What a device vouches for is kept beside the key, sealed with the vault
 * (`AccountLink.held`): the generation it recorded from a binding it checked
 * or made, the whole chain of bindings, and the checks of the keys it
 * replaced. A key it does not vouch for is read with and never written
 * under: nothing is sent, sealed or bound from it.
 *
 * The roots a device took are its own record too (`root` and `rootsLeft`):
 * never the server's pin, which a server can replay. A root it moved off is
 * never taken back; one it never had is taken only on the recovery key typed
 * here or a code compared, never on the password alone.
 */
import {
  AUTHENTICATOR,
  DecryptionError,
  linkIdOf,
  openRootWithPasskey,
  openRootWithPassword,
  productKeyDigest,
  SyncHttpError,
  type AccountKeys,
  type AccountRoot,
  type BindingOutcome,
  type HeldKey,
  type HttpSyncAdapter,
  type KeyBinding,
  type OpenedProductKey,
  type ProductKey,
} from '@keyrook/account';
import { importDataKey } from '../crypto/aead.js';
import { PassholdError } from '../errors.js';
import type { AccountLink, HeldBinding } from '../vault/model.js';
import { PRODUCT } from './product.js';

export type { HeldBinding };

/**
 * The last moment a key held from before this build is taken as this
 * device's own: about 60 days after the first releases that carry it. Older
 * builds kept taking whatever key a box held at each sign-in, so a key first
 * seen by this build after the date may be one a server swapped in
 * meanwhile: it is a first unlock, read only until its binding checks or the
 * person secures it here. Compared with when this build first ran on the
 * device, never with a clock the server sets.
 *
 * 2027-02-04, 00:00 UTC, the same in every build (extension, web vault,
 * desktop, Android, iOS, CLI); no later release moves it.
 * 
 */
export const GRANDFATHER_UNTIL = Date.UTC(2027, 1, 4);

/** The roots this vault took, oldest first, the last the one it pins: its own record, never the server's pin. */
export function rootsOf(link: Pick<AccountLink, 'root' | 'rootsLeft'> | null | undefined): string[] {
  if (!link?.root) return [];
  return [...(link.rootsLeft ?? []).filter((root) => root !== link.root), link.root];
}

/** What `openProductKey` is told of the roots: nothing for a vault that never pinned one. */
export function pinnedOf(link: Pick<AccountLink, 'root' | 'rootsLeft'> | null | undefined): { root: string; roots: string[] } | undefined {
  return link?.root ? { root: link.root, roots: rootsOf(link) } : undefined;
}

/**
 * What a link holds of the root's word for its key. A link from before this
 * build says nothing: its key is taken as this device's own when this build
 * first ran here before `GRANDFATHER_UNTIL`, at the generation its old build
 * stored, with no chain yet; after that, it is not. A link with no key holds
 * nothing.
 */
export function heldOf(link: Pick<AccountLink, 'productKey' | 'keyGeneration' | 'held'> | null | undefined, firstRunAt: number): HeldBinding | null {
  if (!link?.productKey) return null;
  if (link.held) return link.held;
  return { vouched: firstRunAt < GRANDFATHER_UNTIL, generation: link.keyGeneration, chain: [], replacedChecks: [], bound: false };
}

/** The key a link holds as `openProductKey` takes it: only one this device vouches for, never one a box alone gave. */
export async function heldKeyOf(link: Pick<AccountLink, 'productKey'> | null | undefined, held: HeldBinding | null): Promise<HeldKey | undefined> {
  if (!link?.productKey || !held?.vouched) return undefined;
  return {
    key: await importDataKey(link.productKey),
    generation: held.generation,
    chain: held.chain,
    replacedChecks: held.replacedChecks,
    ...(held.mustReplace ? { mustReplace: true } : {}),
  };
}

/** Passhold's key as a link keeps it, with what this device vouches for: null for a link with no key. */
export async function productKeyOfLink(link: AccountLink | null | undefined, held: HeldBinding | null): Promise<ProductKey | null> {
  if (!link?.accountId || !link.productKey || !link.root) return null;
  return {
    accountId: link.accountId,
    product: PRODUCT,
    key: await importDataKey(link.productKey),
    keyGeneration: link.keyGeneration,
    root: link.root,
    rootGeneration: link.rootGeneration,
    sheetVerifiedAt: link.sheetVerifiedAt,
    vouched: held?.vouched === true,
    chain: held?.chain ?? [],
    roots: rootsOf(link),
    replacedChecks: held?.replacedChecks ?? [],
    ...(held?.mustReplace ? { mustReplace: true } : {}),
  };
}

/**
 * What to keep of a key a flow just opened, made or replaced. A generation is
 * recorded only from a binding checked or made; a key still vouched for with
 * none keeps the generation it had; one nobody vouches for records none.
 */
export function heldAfter(productKey: ProductKey, outcome: BindingOutcome, before: HeldBinding | null = null): HeldBinding {
  const vouched = productKey.vouched === true;
  const bound = vouched && (outcome === 'checked' || outcome === 'made');
  return {
    vouched,
    generation: bound ? productKey.keyGeneration : vouched ? (before?.generation ?? null) : null,
    chain: [...(productKey.chain ?? [])],
    replacedChecks: [...(productKey.replacedChecks ?? [])],
    bound,
    ...(productKey.mustReplace ? { mustReplace: true } : {}),
  };
}

/** A key this device just made, bound in the same request (a replacement, a key secured here): its chain says so. */
export function heldMade(productKey: ProductKey): HeldBinding {
  return heldAfter(productKey, 'made');
}

/** Whether a vault may seal anything under its key and send it: only a key this device vouches for, and not one awaiting replacement. */
export function keyWritable(link: Pick<AccountLink, 'productKey' | 'held'> | null | undefined): boolean {
  return Boolean(link?.productKey && link.held?.vouched && !link.held.mustReplace);
}

/**
 * Whether `link.previousKey` was vouched for: explicit `previousKeyVouched`
 * always wins, and a legacy link missing that field counts as vouched only
 * when `agentsMovePending` is true (which only a vouched replacement sets,
 * never "Secure").
 */
export function isPreviousKeyVouched(
  link: Pick<AccountLink, 'previousKey' | 'previousKeyVouched' | 'agentsMovePending'> | null | undefined,
): boolean {
  if (!link?.previousKey) return false;
  if (typeof link.previousKeyVouched === 'boolean') return link.previousKeyVouched;
  return link.agentsMovePending === true;
}

/**
 * The root, opened here from what the person typed or touched, for a flow
 * that must hold it (a replacement, a binding, "Secure"): the password's wrap
 * as the server keeps it, or the root a recovery key or a passkey already
 * opened. Whether it is the account's current root is the device's own record
 * to say (`openProductKey`), never the server's.
 */
export async function accountRootFor(api: HttpSyncAdapter, accountId: string, unlockWith: { keys: AccountKeys } | { root: AccountRoot }): Promise<AccountRoot> {
  if ('root' in unlockWith) return unlockWith.root;
  const held = await api.accountKeys();
  if (held.accountId !== accountId) throw new Error('The server answered for another account.');
  if (!held.root?.passwordWrap) throw new Error('This account has no password to open its keys with.');
  const root = await openRootWithPassword(held.root.passwordWrap, unlockWith.keys, accountId);
  if (root.publicKey !== held.root.publicKey) throw new Error('The server reported an account key other than the one that opened.');
  return root;
}

/** A passkey's credential id and 32-byte PRF output used to open the account root locally. */
export interface PasskeyPrfInput {
  credentialId: string;
  prf: Uint8Array | null;
}

/**
 * Opens the account's root from the passkey wrap returned by `GET /account/keys`,
 * checking the account id and returning both the locally derived root and the
 * root public key the server reported so callers can enforce local root pinning
 * before accepting it.
 */
export async function accountRootFromPasskey(
  api: HttpSyncAdapter,
  accountId: string,
  passkey: PasskeyPrfInput,
): Promise<{ root: AccountRoot; reportedRoot: string }> {
  if (!passkey.prf || passkey.prf.length !== 32) throw new PassholdError('passkeyNoPrf');
  const held = await api.accountKeys();
  if (held.accountId !== accountId) throw new Error('The server answered for another account.');
  if (!held.root) throw new Error('This account has no root key yet.');
  const wrap = held.passkeyWraps?.find((entry) => entry.id === passkey.credentialId);
  if (!wrap) throw new PassholdError('passkeyNoUnlock');
  try {
    const root = await openRootWithPasskey(wrap.rootWrap, passkey.prf, accountId, wrap.id);
    return { root, reportedRoot: held.root.publicKey };
  } catch (error) {
    if (error instanceof DecryptionError) throw new PassholdError('passkeyWrong');
    throw error;
  }
}

/** An open that took nothing: the box is not this account's as this device knows it, and nothing was changed. */
export function refusedKey(opened: Extract<OpenedProductKey, { status: 'refused' }>): never {
  void opened;
  throw new PassholdError('keyRefused');
}

/** A link's chain as the vault keeps it, read back: each link the four fields of a binding, nothing else. */
export function cleanChain(value: unknown): KeyBinding[] {
  if (!Array.isArray(value)) return [];
  const chain: KeyBinding[] = [];
  for (const entry of value.slice(-256)) {
    const link = entry as Partial<KeyBinding> | null;
    if (
      link &&
      Number.isSafeInteger(link.generation) &&
      (link.generation as number) >= 1 &&
      typeof link.value === 'string' &&
      link.value.length <= 128 &&
      typeof link.previous === 'string' &&
      link.previous.length <= 128 &&
      typeof link.tag === 'string' &&
      link.tag.length <= 64
    ) {
      chain.push({ generation: link.generation as number, value: link.value, previous: link.previous, tag: link.tag });
    }
  }
  return chain;
}

/** What a vault keeps of the root's word, read back from disk: anything malformed is no word at all. */
export function cleanHeld(value: unknown): HeldBinding | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.vouched !== 'boolean') return undefined;
  const generation = raw.generation === null ? null : Number.isSafeInteger(raw.generation) && (raw.generation as number) >= 1 ? (raw.generation as number) : undefined;
  if (generation === undefined) return undefined;
  const replacedChecks = Array.isArray(raw.replacedChecks)
    ? raw.replacedChecks.filter((check): check is string => typeof check === 'string' && check.length > 0 && check.length <= 64).slice(-256)
    : [];
  return {
    vouched: raw.vouched,
    generation,
    chain: cleanChain(raw.chain),
    replacedChecks,
    bound: raw.vouched && raw.bound === true,
    ...(raw.mustReplace === true ? { mustReplace: true } : {}),
  };
}

/**
 * What is sealed under Passhold's key besides items: the agents' authority or
 * an agent vault, and the link with Keyrook Authenticator. Securing a key
 * carries none of them — they are the server's if the key was — so it ends
 * them at the person's word, or is not offered. A server that offers no
 * agents, or no links, has none.
 *
 * A plan that refuses the link (`forbidden`) hides whether there is one: an
 * account whose plan lapsed may hold a link made before. A plan's limit must
 * never keep its owner under a key nobody vouches for, and ending a link is
 * not a feature of the plan (the server ends one on any plan), so the link is
 * counted as one that may be there (`linkUnread`) and ended with the rest:
 * the page says it may be there, not that it is.
 */
export async function keyUses(api: HttpSyncAdapter): Promise<{ agents: boolean; links: string[]; linkUnread: boolean }> {
  const offered = (error: unknown) => !(error instanceof SyncHttpError && (error.status === 404 || error.status === 501 || error.code === 'not_offered'));
  const none = (error: unknown) => {
    if (!offered(error) || (error instanceof SyncHttpError && error.status === 403 && error.code === 'forbidden')) return false;
    throw error;
  };
  const agents = await api.agents().then(async (state) => state.authority !== null || (await api.agentVaults()).vaults.length > 0, none);
  const id = linkIdOf(PRODUCT, AUTHENTICATOR);
  const link = await api.link(id).then(
    (state) => (state.products.includes(PRODUCT) ? 'held' : 'none'),
    (error: unknown) => {
      if (error instanceof SyncHttpError && error.status === 403 && error.code === 'forbidden') return 'unread' as const;
      if (!offered(error)) return 'none' as const;
      throw error;
    },
  );
  return { agents, links: link === 'none' ? [] : [id], linkUnread: link === 'unread' };
}

/** The generation the root's chain gives a key, or the one before `productKey`'s when it names none. */
export async function generationOf(productKey: ProductKey, key: CryptoKey): Promise<number> {
  const value = await productKeyDigest(PRODUCT, key);
  return (productKey.chain ?? []).find((link) => link.value === value)?.generation ?? productKey.keyGeneration - 1;
}
