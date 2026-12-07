/**
 * The Keyrook account, from a terminal: signing in, opening Passhold's key,
 * and reading the vault's sealed records. Every step is one of
 * @keyrook/account's own flows, as the extension runs them; nothing of the
 * key design is wired here.
 *
 * Signing in says who is at the terminal. Opening Passhold's key is apart
 * from it, as on a new browser: with the account's password, with the
 * recovery key, or from a Passhold browser already in, after its owner
 * checks both show the same code.
 */
import {
  beginLogin,
  checkRecoveryKey,
  DecryptionError,
  familyCompareCode,
  finishSecondStep,
  HttpSyncAdapter,
  MachineClient,
  namedClient,
  openFamily,
  openProductKey,
  passwordKeys,
  productKeyDigest,
  providerSession,
  pullFamily,
  pushFamily,
  sealFamilyRecord,
  signInOptions,
  SyncHttpError,
  trustFamilyMember,
  type AccountKeys,
  type AccountRoot,
  type AccountServer,
  type Fetcher,
  type LoginResponse,
  type OpenedProductKey,
  type OrgRecord,
  type OwnerProofFields,
  type ProductFamily,
  type ProductKey,
  type SealedBox,
  type SignInProvider,
} from '@keyrook/account';
import {
  applyPulled,
  cleanAccountName,
  emptyData,
  exportDataKey,
  importDataKey,
  keyCodec,
  mergeFamilyPulled,
  newPairingKeys,
  newProviderFlow,
  openPairedKey,
  pairingCode,
  planAllows,
  sendOfferedFromProviders,
  planFamilyPush,
  planFromBilling,
  planPush,
  planRecords,
  PRODUCT,
  readPassholdPin,
  readPlan,
  recordsKey,
  type FamilyLink,
  type FamilyValue,
  type FamilyVault,
  type Items,
  type KnownRecord,
  type OpenedFamilyRecord,
  type PaidFeature,
  type Plan,
  type RemoteRecord,
  type StoredAgentsState,
  type UnreadableRecord,
  type VaultData,
} from '@passhold/core';
import { askTheApp, sessionFile } from './app.js';
import { CliError, type Vault } from './reference.js';
import { UNLOCK_MINUTES, type Store, type StoredAccount, type StoredFamily, type StoredHeld, type Unlocked } from './store.js';

export const VERSION = '0.7.2';
export const OFFICIAL_API = 'https://api.keyrook.com';

/**
 * The command line's id as an app the account's server may hand a Google or
 * GitHub sign-in back to: it is listed there as the phone apps are, and no
 * other id is this program.
 */
export const APP_ID = 'com.keyrook.passhold.cli';

const PLATFORMS: Partial<Record<NodeJS.Platform, { name: string; shown: string }>> = {
  darwin: { name: 'macos', shown: 'Mac' },
  win32: { name: 'windows', shown: 'Windows' },
  linux: { name: 'linux', shown: 'Linux' },
};

/** How this build names itself to the server: the product, then where it runs (`x-keyrook-client`). */
export function clientName(platform: NodeJS.Platform = process.platform): string {
  return `passhold-${PLATFORMS[platform]?.name ?? 'linux'}/${VERSION}`;
}

/** What the account's list of devices shows for a terminal. */
export function deviceName(platform: NodeJS.Platform = process.platform): string {
  return `Passhold CLI on ${PLATFORMS[platform]?.shown ?? 'Linux'}`;
}

/** A sign-in with Google or GitHub that has left for the browser: what it waits for, kept in memory only. */
export interface ProviderFlow {
  provider: SignInProvider;
  url: string;
  state: string;
  verifier: string;
}

/** What one request to be let in shows, and how it ends. */
export interface PairingAsk {
  /**
   * Asked once a Passhold browser has answered, with the code both must show:
   * true only if its owner says the browser shows the same. Nothing is taken
   * before: the key that comes, and Passhold's pin under it, may both be the
   * server's, and only the two codes tell.
   */
  confirm: (code: string) => Promise<boolean>;
  /** Waits between two looks at the request. */
  wait: (milliseconds: number) => Promise<void>;
  /** How long to wait in all before giving up. */
  timeoutMs?: number;
}

/** A request to be let in, asked at a terminal: the code said, and yes only for a "y". */
export function pairingAtTerminal(say: (line: string) => void, ask: (prompt: string) => Promise<string>): PairingAsk {
  return {
    confirm: async (code) => {
      say(`Check that the browser shows this code:  ${code}`);
      const same = /^y(es)?$/i.test((await ask('Does the browser show the same? [y/N] ')).trim());
      if (same) say('Approve it in the browser too, if you have not.');
      return same;
    },
    wait: (milliseconds) => new Promise((done) => setTimeout(done, milliseconds)),
  };
}

const deviceId = () => crypto.randomUUID();

/** As many roots left as a vault keeps (the core's `ROOTS_LEFT_KEPT`): one per root replaced, so never reached in practice. */
const ROOTS_LEFT_KEPT = 256;

/**
 * A root this terminal moved off is never taken back, however it opened: the
 * server would be handing back the root from before a leak, which whoever
 * read the leaked recovery key holds, and the key sealed to it then.
 */
function refuseLeft(account: StoredAccount, root: string): void {
  if (Array.isArray(account.rootsLeft) && account.rootsLeft.includes(root)) {
    throw new CliError(OLDER_ROOT);
  }
}

/** The roots this terminal took, oldest first, the one it pins last: its own record, never the server's pin. */
function rootsOf(account: StoredAccount): string[] {
  if (!account.pinned) return [];
  return [...(Array.isArray(account.rootsLeft) ? account.rootsLeft : []).filter((root) => root !== account.pinned), account.pinned];
}

const KEY_REFUSED = 'The key Keyrook sent is not this account’s as Passhold knows it, so nothing was opened. Open Passhold in a browser where it is signed in.';
const OLDER_ROOT = 'The account’s server handed back an older account key, one this terminal has moved off. Nothing was taken.';
const KEY_UNCONFIRMED =
  'Passhold’s key on this account isn’t confirmed yet, so nothing is written from here. Open Passhold in a browser where it is signed in to confirm it, then unlock here again. Reading still works.';
const KEY_REPLACE_DUE =
  'Passhold’s key must be replaced before anything is written here: someone who held it no longer should. Open Passhold in your browser and let it sync, then sign in here again. Reading still works.';

/** What this terminal takes of a key it opened: whether it vouches for it, and the record to keep of it. */
interface Taken {
  bound: boolean;
  held?: StoredHeld;
}

/** What the account keeps once Passhold's key is seen sealed to `root`: the root before it joins the roots never gone back to. */
function pinnedTo(account: StoredAccount, root: string | null): Pick<StoredAccount, 'pinned' | 'rootsLeft'> {
  if (!root) return { pinned: account.pinned, ...(Array.isArray(account.rootsLeft) ? { rootsLeft: account.rootsLeft } : {}) };
  refuseLeft(account, root);
  const left = Array.isArray(account.rootsLeft) ? [...account.rootsLeft] : [];
  if (account.pinned && account.pinned !== root && !left.includes(account.pinned)) left.push(account.pinned);
  return { pinned: root, ...(left.length ? { rootsLeft: left.slice(-ROOTS_LEFT_KEPT) } : {}) };
}

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Every vault the account holds, opened in memory, and what a change to one needs to go up. */
export interface Opened {
  /** The vault's own items, and each family's shared vaults in `families`. */
  data: VaultData;
  /** Each of the vault's own records as the server holds it: a change goes up one revision above. */
  known: Record<string, KnownRecord>;
  /** The account's counter when they were read. */
  serverRev: number;
  /** Each family opened, by its id: what seals a change to one of its vaults. */
  families: Map<string, ProductFamily>;
}

/** A change to one vault: its items as they are after, and the id of the one item changed. */
export type Change = <T extends Items>(items: T) => { items: T; id: string };

/** Pages of a family's records, at most: a server that always says there is more stops here, not never. */
const PAGES = 40;

export class Account {
  private readonly fetcher: Fetcher;

  constructor(
    private readonly store: Store,
    readonly api: string,
    fetcher: Fetcher = fetch,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.fetcher = namedClient(fetcher, clientName());
  }

  private get server(): AccountServer {
    return { baseUrl: this.api, fetcher: this.fetcher };
  }

  /** The signed-in account, or a sentence saying how to sign in. */
  signedIn(): StoredAccount {
    const account = this.store.account();
    if (!account?.tokens) throw new CliError('Not signed in. Run: passhold login');
    if (account.api !== this.api) throw new CliError(`Signed in at ${account.api}, not ${this.api}. Run: passhold login`);
    return account;
  }

  /** The account's API as this session: tokens are kept as they are renewed, and dropped when the server ends the session. */
  private adapter(account: StoredAccount): HttpSyncAdapter {
    return new HttpSyncAdapter({
      baseUrl: this.api,
      fetcher: this.fetcher,
      tokens: {
        get: async () => this.store.account()?.tokens ?? null,
        set: async (tokens) => this.store.saveAccount({ ...(this.store.account() ?? account), tokens }),
        clear: async () => this.store.saveAccount({ ...(this.store.account() ?? account), tokens: null }),
      },
    });
  }

  private keep(session: Pick<LoginResponse, 'accessToken' | 'refreshToken' | 'account'>, device: string): StoredAccount {
    const before = this.store.account();
    const same = before?.accountId === session.account.id;
    const account: StoredAccount = {
      api: this.api,
      accountId: session.account.id,
      email: session.account.email,
      deviceId: device,
      tokens: { accessToken: session.accessToken, refreshToken: session.refreshToken },
      // What was pinned stays only for the same account: another's root, or its families/agents, say nothing of this one.
      pinned: same ? before.pinned : null,
      // And the roots it moved off: a server that ends the session to replay an old root is not forgotten for it.
      ...(same && before.rootsLeft ? { rootsLeft: before.rootsLeft } : {}),
      // And the key it vouches for: a sign-in again is not a first one.
      ...(same && before.held ? { held: before.held } : {}),
      ...(same && before.keyGeneration ? { keyGeneration: before.keyGeneration } : {}),
      ...(same && before.previousKey ? { previousKey: before.previousKey, previousKeyGeneration: before.previousKeyGeneration } : {}),
      ...(same && before.agentsMovePending ? { agentsMovePending: true } : {}),
      ...(same && before.families ? { families: before.families } : {}),
      ...(same && before.agents ? { agents: before.agents } : {}),
    };
    this.store.lock();
    this.store.saveAccount(account);
    return account;
  }

  /** With the account's email and password; `code` is asked only of an account with a second step. */
  async signInWithPassword(email: string, password: string, code: () => Promise<string>): Promise<StoredAccount> {
    const { keys } = await passwordKeys(this.server, email, password);
    const device = deviceId();
    const answer = await beginLogin(this.api, { email, authHash: keys.authHash, deviceId: device, deviceName: deviceName() }, this.fetcher);
    const session = 'secondStep' in answer ? await finishSecondStep(this.api, { ticket: answer.secondStep.ticket, code: (await code()).replace(/\s+/g, '') }, this.fetcher) : answer;
    return this.keep(session, device);
  }

  /**
   * Whether the server makes Sends, and takes files in them (`GET /providers`'s
   * `send` and `sendFiles`, which @keyrook/account's `signInOptions` does not
   * carry). A server that keeps Send off refuses every one, whatever the plan:
   * asked before a copy's proof is typed or anything is sealed.
   */
  async sendOffered(): Promise<{ send: boolean; sendFiles: boolean }> {
    let answer: Response;
    try {
      answer = await this.fetcher(`${this.api}/providers`, { method: 'GET' });
    } catch {
      throw new CliError(`Keyrook could not be reached at ${this.api}. Try again later.`);
    }
    if (!answer.ok) throw new CliError('Keyrook did not say whether it offers Send. Try again later.');
    return sendOfferedFromProviders((await answer.json().catch(() => ({}))) as { send?: unknown; sendFiles?: unknown });
  }

  /** Which of Google and GitHub the server signs in with, when it can hand the answer back to an app at all. */
  async providers(): Promise<SignInProvider[]> {
    const { providers, byApp } = await signInOptions(this.api, this.fetcher);
    return byApp ? providers : [];
  }

  /**
   * A sign-in with Google or GitHub, to open in the person's own browser: the
   * phone apps' flow (`return=app`), with the port this program listens on so
   * the answer can come back to it at `http://127.0.0.1:<port>/oauth`. The
   * verifier never leaves this process: the ticket in the answer is worth
   * nothing without it.
   */
  async startProvider(provider: SignInProvider, port: number): Promise<ProviderFlow> {
    const { verifier, challenge, state } = await newProviderFlow();
    const query = new URLSearchParams({ return: 'app', app: APP_ID, port: String(port), challenge, state });
    return { provider, url: `${this.api}/oauth/${provider}/start?${query}`, state, verifier };
  }

  /**
   * The answer the browser came back with: the address it ended at, or its
   * fragment. Taken only if its state is the one this sign-in sent.
   */
  async finishProvider(flow: ProviderFlow, answer: string): Promise<StoredAccount> {
    const fragment = new URLSearchParams(answer.includes('#') ? answer.slice(answer.indexOf('#') + 1) : answer.replace(/^[?#]/, ''));
    if (fragment.get('state') !== flow.state) throw new CliError('That answer is not for this sign-in.');
    const refused = fragment.get('error');
    if (refused) throw new CliError(fragment.get('message') || (refused === 'denied' ? 'The sign-in was cancelled.' : `The sign-in was refused (${refused}).`));
    const ticket = fragment.get('ticket');
    if (!ticket) throw new CliError('That answer carries no sign-in.');
    const device = deviceId();
    const result = await providerSession(this.api, { ticket, verifier: flow.verifier, deviceId: device, deviceName: deviceName() }, this.fetcher);
    switch (result.status) {
      case 'existing':
        return this.keep({ ...result.session, account: result.session.account }, device);
      case 'new':
        throw new CliError(`${result.email} has no Keyrook account yet. Make one in Passhold first, then sign in here.`);
      case 'second_step':
        throw new CliError('This account asks for a second step, which a sign-in with Google or GitHub cannot answer here yet. Sign in with: passhold login --email <address>');
      default:
        throw new CliError('That sign-in is for the account page, not for Passhold.');
    }
  }

  async signOut(): Promise<void> {
    this.store.signOut();
  }

  // --- Passhold's key ------------------------------------------------------------

  /** Passhold's key, opened as the account's flows open it: with the password's keys, or the root the recovery key opened. */
  private async productKey(
    account: StoredAccount,
    unlockWith: { keys: AccountKeys } | { root: AccountRoot },
    recoveryKeyTyped = false,
    options?: { existingOnly?: boolean; mustReplaceKey?: CryptoKey },
  ): Promise<{ key: CryptoKey; root: string; keyGeneration: number; rootGeneration: number; sheetVerifiedAt: number | null } & Taken> {
    const existingOnly = options?.existingOnly === true || Boolean(account.held);
    const result = await openProductKey(this.adapter(account), {
      accountId: account.accountId,
      product: PRODUCT,
      unlockWith,
      // The roots it took, in order: the flows refuse one it moved off, and take a new one only on the recovery key.
      ...(account.pinned ? { pinned: { root: account.pinned, roots: rootsOf(account) } } : {}),
      ...(recoveryKeyTyped ? { recoveryKeyTyped: true } : {}),
      ...(existingOnly ? { existingOnly: true } : {}),
      ...(options?.mustReplaceKey ? { mustReplaceKey: options.mustReplaceKey } : {}),
    });
    if (result.status === 'refused' && result.reason === 'older-root') throw new CliError(OLDER_ROOT);
    // First: a root this terminal left is refused whatever came with it, the box sealed to it then or the box as it is now.
    const root =
      result.status === 'awaiting-confirmation' || result.status === 'confirm-root' ? result.root : result.status === 'no-root' || result.status === 'refused' ? null : result.productKey.root;
    if (root) refuseLeft(this.store.account() ?? account, root);
    // A box that is not this account's as the flows know it, or a root new to them: nothing is taken from here.
    if (result.status === 'refused') throw new CliError(KEY_REFUSED);
    if (result.status === 'confirm-root') throw new CliError('This account’s key is new here. Unlock with your recovery key to confirm it.');
    // Nor is Passhold's key sealed again to a root from here: only a browser that holds it does that, once its owner says so there.
    if (result.status === 'no-root') throw new CliError('This account has no keys yet. Open Passhold in a browser once, then unlock here.');
    if (result.status === 'awaiting-confirmation') throw new CliError('The account’s key was replaced. Open Passhold in a browser to confirm it, then unlock here.');
    return {
      key: result.productKey.key,
      root: result.productKey.root,
      keyGeneration: result.productKey.keyGeneration,
      rootGeneration: result.productKey.rootGeneration,
      sheetVerifiedAt: result.productKey.sheetVerifiedAt,
      ...(await this.vouch(this.store.account() ?? account, result)),
    };
  }

  /**
   * Whether this terminal takes the key it just opened as the account's. It
   * keeps no key at rest, so the flows open each unlock as a first sign-in;
   * what it recorded of the key it vouches for (`held`) is held to them here:
   *
   * - a key whose binding checked is the account's, recorded, if this
   *   terminal recorded none, or that one, or one the chain the flows checked
   *   link by link under the root reaches from it; or under a root the
   *   recovery key typed here just confirmed, where a start over begins a new
   *   chain. Any other — an older key replayed, the box from before a
   *   replacement — is refused: nothing is opened.
   * - a key with no binding is read only, unless it is the very key this
   *   terminal recorded: the server can strip a binding, not make one.
   */
  private async vouch(account: StoredAccount, opened: Extract<OpenedProductKey, { productKey: ProductKey; outcome: unknown }>): Promise<Taken> {
    const digest = await productKeyDigest(PRODUCT, opened.productKey.key);
    const record = account.held;
    const sameDigest = Boolean(record && record.digest === digest);
    if (sameDigest && record!.generation !== null && record!.generation !== opened.productKey.keyGeneration) {
      throw new CliError(KEY_REFUSED);
    }
    const serverMustReplace = opened.status === 'open' && opened.mustReplace;
    const priorMustReplace = sameDigest && record?.mustReplace === true;
    const root = opened.productKey.root;
    const rootChanged = opened.status === 'open' && opened.rootChanged;
    if (opened.outcome === 'unbound') {
      if (record && !sameDigest) throw new CliError(KEY_REFUSED);
      if (sameDigest) {
        const sameVouchedRoot = record!.root !== undefined ? record!.root === root : !rootChanged && account.pinned === root;
        const mustReplace = serverMustReplace || priorMustReplace || !sameVouchedRoot;
        if (sameVouchedRoot && !mustReplace) return { bound: true, held: { ...record!, root } };
        return { bound: false, held: { ...record!, ...(mustReplace ? { mustReplace: true } : {}) } };
      }
      return { bound: false };
    }
    if (!record) {
      return {
        bound: !serverMustReplace,
        held: { digest, generation: opened.productKey.keyGeneration, root, ...(serverMustReplace ? { mustReplace: true } : {}) },
      };
    }
    if (sameDigest) {
      const mustReplace = serverMustReplace || priorMustReplace;
      return {
        bound: !mustReplace,
        held: { digest, generation: opened.productKey.keyGeneration, root, ...(mustReplace ? { mustReplace: true } : {}) },
      };
    }
    const reached = (opened.productKey.chain ?? []).some(
      (link) => link.previous === record.digest && (record.generation === null || link.generation === record.generation + 1),
    );
    const freshRoot = rootChanged && Boolean(account.pinned) && root !== account.pinned;
    if (reached || freshRoot) {
      return {
        bound: !serverMustReplace,
        held: { digest, generation: opened.productKey.keyGeneration, root, ...(serverMustReplace ? { mustReplace: true } : {}) },
      };
    }
    throw new CliError(KEY_REFUSED);
  }

  /**
   * A key handed over by a Passhold that vouches for it — Passhold for
   * desktop at its door, or a browser once the codes matched — is this
   * terminal's own from then on (decision 8): recorded with no generation,
   * which only a binding checked names.
   */
  private async handed(account: StoredAccount, key: CryptoKey, root: string, serverMustReplace = false): Promise<Taken> {
    const digest = await productKeyDigest(PRODUCT, key);
    const before = (this.store.account() ?? account).held;
    const sameDigest = Boolean(before && before.digest === digest);
    const mustReplace = serverMustReplace || (sameDigest && before?.mustReplace === true);
    const held: StoredHeld = sameDigest
      ? { ...before!, ...(before!.root ? {} : { root }), ...(mustReplace ? { mustReplace: true } : {}) }
      : { digest, generation: null, root, ...(mustReplace ? { mustReplace: true } : {}) };
    return { bound: !mustReplace, held };
  }

  private async opened(account: StoredAccount, unlockWith: { keys: AccountKeys } | { root: AccountRoot }, minutes: number, now: number, recoveryKeyTyped = false): Promise<string> {
    const { key, root, keyGeneration, bound, held } = await this.productKey(account, unlockWith, recoveryKeyTyped);
    return this.unlocked(account, key, root, keyGeneration, minutes, now, undefined, { bound, ...(held ? { held } : {}) });
  }

  /**
   * Whether whoever is at the terminal is the account's owner, for what an
   * unlock alone should not give — everything out in plain text: the password
   * or the recovery key again, which must open the very key this unlock holds.
   */
  async prove(unlocked: Unlocked, secret: { password: string } | { recoveryKey: string }): Promise<void> {
    const account = this.signedIn();
    try {
      const unlockWith =
        'password' in secret
          ? { keys: (await passwordKeys(this.server, account.email, secret.password)).keys }
          : { root: await checkRecoveryKey(this.adapter(account), account.accountId, secret.recoveryKey) };
      const mustReplaceKey = account.held?.mustReplace ? await importDataKey(unlocked.productKey) : undefined;
      const { key } = await this.productKey(account, unlockWith, false, { existingOnly: true, mustReplaceKey });
      if ((await exportDataKey(key)) !== unlocked.productKey) throw new Error('another key');
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new CliError('That does not open this account, so nothing was written.');
    }
  }

  /**
   * Produces fresh `OwnerProofFields` directly from the owner's password (plus
   * optional 2FA code/recovery key) for destructive or security-sensitive
   * machine operations.
   */
  async ownerProof(secret: { password: string; secondStep?: string }): Promise<OwnerProofFields> {
    const account = this.signedIn();
    const { keys } = await passwordKeys(this.server, account.email, secret.password);
    return {
      authHash: keys.authHash,
      ...(secret.secondStep ? { secondStep: { code: secret.secondStep.replace(/\s+/g, '') } } : {}),
    };
  }

  /**
   * Freshly unlocks Passhold's `ProductKey` at the terminal WITHOUT reading or
   * writing `session.json` or `PASSHOLD_SESSION`. Used exclusively by
   * `passhold approve`, which must never accept an existing CLI unlock.
   */
  async freshProductKey(
    secret: { password: string } | { recoveryKey: string } | { browser: PairingAsk },
  ): Promise<{ api: HttpSyncAdapter; productKey: ProductKey; previous: ProductKey | null; account: StoredAccount }> {
    const account = this.signedIn();
    const api = this.adapter(account);
    let opened: { key: CryptoKey; root: string; keyGeneration: number; rootGeneration: number; sheetVerifiedAt: number | null } & Taken;
    if ('password' in secret) {
      const { keys } = await passwordKeys(this.server, account.email, secret.password);
      try {
        opened = await this.productKey(account, { keys });
      } catch (error) {
        if (error instanceof CliError) throw error;
        throw new CliError(`That password does not open this account (${said(error)})`);
      }
    } else if ('recoveryKey' in secret) {
      let root: AccountRoot;
      try {
        root = await checkRecoveryKey(api, account.accountId, secret.recoveryKey);
      } catch (error) {
        throw new CliError(said(error));
      }
      opened = await this.productKey(account, { root }, true);
    } else {
      const paired = await this.pairedKey(account, api, secret.browser);
      opened = { ...paired, rootGeneration: 1, sheetVerifiedAt: null, ...(await this.handed(account, paired.key, paired.root, paired.mustReplace)) };
    }
    // An approval hands a machine what it may use, under Passhold's key: never from a key this terminal does not vouch for.
    const latest = this.store.account() ?? account;
    if (!opened.bound) {
      if (opened.held?.mustReplace) {
        this.store.saveAccount({ ...latest, held: opened.held });
        throw new CliError(KEY_REPLACE_DUE);
      }
      throw new CliError(KEY_UNCONFIRMED);
    }
    const saved: StoredAccount = { ...latest, ...pinnedTo(latest, opened.root || null), keyGeneration: opened.keyGeneration, ...(opened.held ? { held: opened.held } : {}) };
    this.store.saveAccount(saved);
    const productKey: ProductKey = {
      accountId: saved.accountId,
      product: PRODUCT,
      key: opened.key,
      keyGeneration: opened.keyGeneration,
      root: opened.root,
      rootGeneration: opened.rootGeneration,
      sheetVerifiedAt: opened.sheetVerifiedAt,
      vouched: true,
      chain: [],
      roots: rootsOf(saved),
      replacedChecks: [],
    };
    const previous = await this.previousKeyOf(saved);
    return { api, productKey, previous, account: saved };
  }

  private async unlocked(
    account: StoredAccount,
    key: CryptoKey,
    root: string | null,
    keyGeneration: number,
    minutes: number,
    now: number,
    expiresAt = now + minutes * 60_000,
    taken: Taken = { bound: false },
  ): Promise<string> {
    const latest = this.store.account() ?? account;
    // Every way in comes through here or `freshProductKey`: a key let in by a browser or by Passhold for desktop names its root in the pin.
    this.store.saveAccount({ ...latest, ...pinnedTo(latest, root), keyGeneration, ...(taken.held ? { held: taken.held } : {}) });
    const unlocked: Unlocked = { accountId: account.accountId, productKey: await exportDataKey(key), keyGeneration, expiresAt, bound: taken.bound };
    return this.store.saveSession(unlocked);
  }

  /**
   * From Passhold for desktop, where one runs signed in to this account
   * (app.ts): null when no app answers, or when it hands nothing for a reason
   * the password gets round, which is said. The key it hands is taken only if
   * it opens Passhold's pin on the account, as a Passhold browser's is, and is
   * kept until the time the app gave, which is never past this program's own
   * minutes: the app takes the file away again at its every lock, by that time.
   */
  async unlockWithApp(env: NodeJS.ProcessEnv, minutes: number, now: number, say: (line: string) => void): Promise<string | null> {
    const account = this.signedIn();
    const answer = await askTheApp(env, { accountId: account.accountId, email: account.email, minutes, session: sessionFile(env) });
    if (answer.status === 'none') return null;
    if (answer.status === 'refused') {
      if (answer.why === 'refused') throw new CliError(answer.said);
      say(answer.said);
      return null;
    }
    // Its time as the app gave it, which is how the app knows the file again at a lock; never past what was asked for, give or take the app's clock reading it after its owner answered.
    if (answer.expiresAt <= now) throw new CliError('Passhold handed an unlock that has already ended. Nothing was taken.');
    if (answer.expiresAt > Date.now() + minutes * 60_000 + 5_000) throw new CliError('Passhold handed an unlock longer than was asked for. Nothing was taken.');
    const state = await this.adapter(account).accountKeys();
    const pin = state.box ? await readPassholdPin(answer.key, state.box.pin, account.accountId) : null;
    if (!pin) throw new CliError('The key Passhold handed is not Passhold’s on this account. Nothing was taken.');
    refuseLeft(this.store.account() ?? account, pin.root);
    // Passhold for desktop hands only a key it vouches for (`cliRefusal`): this terminal's own from now on.
    return this.unlocked(
      account,
      answer.key,
      pin.root,
      state.box?.keyGeneration ?? 1,
      minutes,
      now,
      answer.expiresAt,
      await this.handed(account, answer.key, pin.root, state.box?.mustReplace === true),
    );
  }

  /** With the account's password. The session key to keep in the shell is handed back. */
  async unlockWithPassword(password: string, minutes = UNLOCK_MINUTES, now = Date.now()): Promise<string> {
    const account = this.signedIn();
    const { keys } = await passwordKeys(this.server, account.email, password);
    try {
      return await this.opened(account, { keys }, minutes, now);
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new CliError(`That password does not open this account (${said(error)})`);
    }
  }

  /** With the account's recovery key: the way in for an account with no password and no Passhold browser at hand. */
  async unlockWithRecoveryKey(recoveryKey: string, minutes = UNLOCK_MINUTES, now = Date.now()): Promise<string> {
    const account = this.signedIn();
    let root: AccountRoot;
    try {
      root = await checkRecoveryKey(this.adapter(account), account.accountId, recoveryKey);
    } catch (error) {
      throw new CliError(said(error));
    }
    return this.opened(account, { root }, minutes, now, true);
  }

  /**
   * From a Passhold browser already in the account: this terminal asks, the
   * browser answers with its key, both show a code computed over both keys,
   * Passhold's name and the account, and once its owner says they match the
   * browser hands Passhold's key over, wrapped for this terminal alone. The
   * key is taken only if it opens Passhold's pin on the account.
   */
  async unlockWithBrowser(ask: PairingAsk, minutes = UNLOCK_MINUTES, now = Date.now()): Promise<string> {
    const account = this.signedIn();
    const { key, root, keyGeneration, mustReplace } = await this.pairedKey(account, this.adapter(account), ask);
    // A browser approves only a key it vouches for, and the codes were compared: this terminal's own from now on.
    return this.unlocked(account, key, root, keyGeneration, minutes, now, undefined, await this.handed(account, key, root, mustReplace));
  }

  /**
   * Asks a Passhold browser for Passhold's key and waits for it. The request
   * is held to the browser whose code was shown: an answer naming another
   * key ends it, or the server could show one browser's code and hand over
   * another's key, its own included. The key is opened only with that
   * browser's key, once its owner says the codes match, and taken only if it
   * opens Passhold's pin on the account.
   */
  private async pairedKey(account: StoredAccount, api: HttpSyncAdapter, ask: PairingAsk): Promise<{ key: CryptoKey; root: string; keyGeneration: number; mustReplace: boolean }> {
    const keys = await newPairingKeys();
    const { id, expiresAt } = await api.requestPairing({ publicKey: keys.publicKey, deviceName: deviceName() });
    const until = Math.min(expiresAt, Date.now() + (ask.timeoutMs ?? 5 * 60_000));
    const end = async (why: string): Promise<never> => {
      await api.denyPairing(id).catch(() => undefined);
      throw new CliError(why);
    };
    let approverKey: string | null = null;
    let matched = false;
    // The key as it came, kept until its owner answers: the server hands it over once and forgets the request.
    let wrap: SealedBox | null = null;
    for (;;) {
      if (!wrap) {
        const status = await api.pairingStatus(id);
        if (status.approverKey) {
          approverKey ??= status.approverKey;
          if (status.approverKey !== approverKey) await end('That key did not come from the browser whose code you checked, so it was refused. Nothing was taken.');
          if (status.status === 'approved' && status.wrap) wrap = status.wrap;
        }
      }
      if (approverKey && !matched) {
        matched = await ask.confirm(await pairingCode(account.accountId, id, keys.publicKey, approverKey));
        if (!matched) await end('The codes differ, so nothing was taken and the request is ended.');
        // Looked at again at once: the request may have changed while its owner read the code.
        continue;
      }
      if (approverKey && wrap) {
        const key = await openPairedKey(account.accountId, keys, id, approverKey, wrap);
        const state = await api.accountKeys();
        const pin = state.box ? await readPassholdPin(key, state.box.pin, account.accountId) : null;
        if (!pin) throw new CliError('The key that browser sent is not Passhold’s on this account. Nothing was taken.');
        refuseLeft(this.store.account() ?? account, pin.root);
        return { key, root: pin.root, keyGeneration: state.box?.keyGeneration ?? 1, mustReplace: state.box?.mustReplace === true };
      }
      if (Date.now() >= until) await end('No Passhold browser answered in time. Open Passhold in a browser signed in to this account, and try again.');
      await ask.wait(1_500);
    }
  }

  // --- the vault -----------------------------------------------------------------

  /**
   * A session and Passhold's key, for what the paid plans add. The link's
   * flows and a Send read the key, the account and the product's name; the
   * root is the extension's to pin, and nothing here seals to it.
   */
  async paid(unlocked: Unlocked, { reads = false }: { reads?: boolean } = {}): Promise<{ api: HttpSyncAdapter; productKey: ProductKey }> {
    const account = this.signedIn();
    const api = this.adapter(account);
    const productKey = await this.productKeyOf(account, unlocked);
    // A file kept or a Send made goes under Passhold's key or beside it: only what reads, asked so, from a key not vouched for.
    if (!reads) await this.refuseOldKey(api, productKey);
    return { api, productKey };
  }

  /**
   * The owner's plan, as the account's server names it now
   * (`GET /account/billing`), and kept for when it cannot be asked: a network
   * down, or a server that fails, takes nothing away. The free plan before
   * any answer. The server refuses on its own what a plan does not hold.
   */
  async plan(): Promise<Plan> {
    const account = this.signedIn();
    try {
      const plan = planFromBilling(await this.adapter(account).billing());
      const now = this.store.account() ?? account;
      if (now.plan !== plan) this.store.saveAccount({ ...now, plan });
      return plan;
    } catch {
      return readPlan(this.store.account()?.plan ?? account.plan);
    }
  }

  async requirePlan(feature: PaidFeature): Promise<Plan> {
    const plan = await this.plan();
    if (!planAllows(plan, feature)) throw new CliError('The command line is part of Premium, which this Keyrook account is not on.');
    return plan;
  }

  /** Passhold's key in the account, as the account's flows take it. */
  private async productKeyOf(account: StoredAccount, unlocked: Unlocked, resolvedGeneration?: number): Promise<ProductKey> {
    if (account.accountId !== unlocked.accountId) throw new CliError('That unlock is for another account. Run: eval "$(passhold unlock)"');
    const key = await importDataKey(unlocked.productKey);
    const keyGeneration = resolvedGeneration ?? unlocked.keyGeneration ?? account.keyGeneration ?? 1;
    const digest = await productKeyDigest(PRODUCT, key);
    const mustReplace = account.held?.digest === digest && account.held.mustReplace === true;
    return {
      accountId: unlocked.accountId,
      product: PRODUCT,
      key,
      keyGeneration,
      root: account.pinned ?? '',
      rootGeneration: 1,
      sheetVerifiedAt: null,
      // A family's flows and the agents' seal and send only under a key this terminal vouches for, never one awaiting replacement.
      vouched: unlocked.bound === true,
      chain: [],
      roots: rootsOf(account),
      replacedChecks: [],
      ...(mustReplace ? { mustReplace: true } : {}),
    };
  }

  private async previousKeyOf(account: StoredAccount): Promise<ProductKey | null> {
    if (!account.previousKey || !account.previousKeyGeneration) return null;
    return {
      accountId: account.accountId,
      product: PRODUCT,
      key: await importDataKey(account.previousKey),
      keyGeneration: account.previousKeyGeneration,
      root: account.pinned ?? '',
      rootGeneration: 1,
      sheetVerifiedAt: null,
      // Kept only by a replacement this terminal made from a key it vouched for; read only beside one it vouches for (`agents`).
      vouched: true,
      chain: [],
      roots: rootsOf(account),
      replacedChecks: [],
    };
  }

  /** Session, Passhold's key (with verified positive `keyGeneration`), and optional previous key for owner agent flows. */
  async agents(unlocked: Unlocked): Promise<{ api: HttpSyncAdapter; productKey: ProductKey; previous: ProductKey | null; account: StoredAccount }> {
    const account = this.signedIn();
    const api = this.adapter(account);
    let gen = unlocked.keyGeneration ?? account.keyGeneration;
    if (!gen || gen < 1) {
      const state = await api.accountKeys();
      gen = state.box?.keyGeneration ?? 1;
      this.store.saveAccount({ ...(this.store.account() ?? account), keyGeneration: gen });
    }
    const latest = this.store.account() ?? account;
    const productKey = await this.productKeyOf(latest, unlocked, gen);
    // The agents' authority and every machine's pin are under Passhold's key: nothing of them on a key this terminal does not vouch for or one awaiting replacement.
    await this.refuseOldKey(api, productKey);
    return {
      api,
      productKey,
      previous: await this.previousKeyOf(latest),
      account: latest,
    };
  }

  /** Updates persisted agent checkpoint/snapshot on `account.json`. */
  saveAgentsState(agents: StoredAgentsState, options: { clearMove?: boolean } = {}): void {
    const current = this.store.account();
    if (!current) return;
    if (options.clearMove) {
      const { previousKey: _, previousKeyGeneration: __, agentsMovePending: ___, ...rest } = current;
      this.store.saveAccount({ ...rest, agents });
    } else {
      this.store.saveAccount({ ...current, agents });
    }
  }

  /** A machine-authenticated HTTP client targeting this API server. */
  machineClient(): MachineClient {
    return new MachineClient({ baseUrl: this.api, fetcher: this.fetcher });
  }

  /** The vault's own records, pulled and opened in memory, with the revision of each and of the account: what a write goes up over. */
  private async read(account: StoredAccount, productKey: ProductKey): Promise<{ data: VaultData; known: Record<string, KnownRecord>; serverRev: number }> {
    const api = this.adapter(account);
    const records: RemoteRecord[] = [];
    let since = 0;
    for (;;) {
      const page = await api.pull(since);
      records.push(...(page.records as RemoteRecord[]));
      since = page.serverRev;
      if (!page.hasMore) break;
    }
    const pulled = await applyPulled(emptyData(), {}, records, await recordsKey(productKey.key));
    return { data: pulled.data, known: pulled.known, serverRev: since };
  }

  /**
   * The vault's own logins, cards, addresses, notes and SSH keys, read from
   * the account and opened in memory; with `shared`, each family's shared
   * vaults too (`families`). A record that does not open is passed over, as
   * in the extension; nothing is written. What a person should know of a
   * family — someone gone, a key to compare — is said through `tell`.
   */
  async open(unlocked: Unlocked, { shared }: { shared: boolean }, tell: (line: string) => void): Promise<Opened> {
    const account = this.signedIn();
    const productKey = await this.productKeyOf(account, unlocked);
    const { data, known, serverRev } = await this.read(account, productKey);
    const families = new Map<string, ProductFamily>();
    const links: FamilyLink[] = [];
    if (shared) {
      for (const { link, family } of await this.families(this.adapter(account), productKey, tell)) {
        links.push(link);
        families.set(link.orgId, family);
      }
    }
    return { data: { ...data, families: links }, known, serverRev, families };
  }

  /**
   * One item of the vault's own, changed and sent up as the extension's sync
   * sends it: sealed under Passhold's key, at the revision after the one the
   * account holds, and nothing else written. A device that changed the same
   * item a moment before wins the race: the item is read again and changed
   * again, once.
   */
  async writeItem(unlocked: Unlocked, id: string, change: (data: VaultData) => VaultData): Promise<VaultData> {
    const account = this.signedIn();
    const productKey = await this.productKeyOf(account, unlocked);
    const api = this.adapter(account);
    await this.refuseOldKey(api, productKey);
    for (let attempt = 0; attempt < 2; attempt++) {
      const { data, known, serverRev } = await this.read(account, productKey);
      const next = change(data);
      // That one item's record, and no other: the rest of the vault goes up from the extension, which holds it.
      const one = { items: next.items.filter((item) => item.id === id), wallet: next.wallet.filter((item) => item.id === id) };
      const plan = await planRecords(one, known[id] ? { [id]: known[id] } : {}, keyCodec(await recordsKey(productKey.key)), account.deviceId);
      if (!plan.records.length) return next;
      const pushed = await api.push(plan.records, serverRev);
      if (pushed.accepted.some((entry) => entry.id === id)) return next;
    }
    throw new CliError('Another device changed that item at the same moment. Try again.');
  }

  /**
   * Nothing more sealed under Passhold's key while the account asks for a new
   * one (`box.mustReplace`): an emergency contact who was handed it has been
   * withdrawn, or the recovery key leaked, and whoever held it could open
   * what is written now. A browser's Passhold replaces the key at its next
   * sync and seals every record again; replacing it here would have to do the
   * same with no vault to hold the key before, so the terminal reads, says so,
   * and leaves the writing to after. The server replacing the key ends this
   * session, hence signing in again.
   */
  private async refuseOldKey(api: HttpSyncAdapter, productKey: ProductKey): Promise<void> {
    const latest = this.store.account();
    const digest = await productKeyDigest(PRODUCT, productKey.key);
    if (productKey.mustReplace || (latest?.held?.digest === digest && latest.held.mustReplace === true)) {
      throw new CliError(KEY_REPLACE_DUE);
    }
    // A key the box alone gave may be the server's: nothing is sealed under it.
    if (!productKey.vouched) throw new CliError(KEY_UNCONFIRMED);
    const state = await api.accountKeys();
    const sameBox = Boolean(
      state.box?.mustReplace &&
        (state.box.keyGeneration === productKey.keyGeneration || (await readPassholdPin(productKey.key, state.box.pin, productKey.accountId)) !== null),
    );
    if (sameBox) {
      if (latest) {
        const nextHeld: StoredHeld =
          latest.held?.digest === digest
            ? { ...latest.held, mustReplace: true }
            : { digest, generation: productKey.keyGeneration, ...(latest.pinned ? { root: latest.pinned } : {}), mustReplace: true };
        this.store.saveAccount({ ...latest, held: nextHeld });
      }
      throw new CliError(KEY_REPLACE_DUE);
    }
  }

  /** The families the account is in; none where the server offers none. */
  private async listed(api: HttpSyncAdapter): Promise<{ id: string; name: string }[]> {
    try {
      return (await api.orgs()).orgs.filter((org) => org.kind === 'family');
    } catch (error) {
      if (error instanceof SyncHttpError && error.code === 'not_offered') return [];
      throw error;
    }
  }

  /** What this terminal kept of a family, once `change` has been made to it. */
  private keepFamily(orgId: string, change: (kept: StoredFamily | undefined) => StoredFamily): StoredFamily {
    const now = this.signedIn();
    const next = change(now.families?.[orgId]);
    this.store.saveAccount({ ...now, families: { ...now.families, [orgId]: next } });
    return next;
  }

  /**
   * Each family the account is in, opened as a Passhold browser opens it
   * (`openFamily`): the roster checked against what this terminal pinned
   * before, its key taken only from someone pinned, each shared vault's
   * records pulled and opened under its key. One that will not open is said
   * and left out; the others, and the vault's own, are read all the same.
   */
  private async families(api: HttpSyncAdapter, productKey: ProductKey, tell: (line: string) => void): Promise<{ link: FamilyLink; family: ProductFamily }[]> {
    const opened: { link: FamilyLink; family: ProductFamily }[] = [];
    for (const org of await this.listed(api)) {
      const named = cleanAccountName(org.name) ?? org.id;
      const kept = this.signedIn().families?.[org.id];
      let answer;
      try {
        answer = await openFamily(api, { productKey, orgId: org.id, pinned: kept?.pin ?? null });
      } catch (error) {
        if (error instanceof DecryptionError && kept) {
          tell(`What this terminal kept of ${named} does not open with Passhold's key on this account now, so nothing of it was read. Sign in again to start afresh: passhold logout, then passhold login.`);
        } else {
          tell(`${named} did not open, so nothing of it was read: ${said(error)}`);
        }
        continue;
      }
      if (answer.status === 'waiting') {
        tell(`You are waiting for an organiser of ${named} to let you in. Its vaults are here once they have.`);
        continue;
      }
      if (answer.status === 'needs-root') {
        tell(`${named} opens once in Passhold in a browser, with the account's password. Its vaults are here after that.`);
        continue;
      }
      if (answer.status === 'compare') {
        tell(`${named}: its key came from ${this.nameIn(kept, answer.accountId)}, with a key this terminal has not seen for them, so nothing of it was read. Compare codes with them: passhold compare "${named}"`);
        continue;
      }
      if (answer.status === 'compare-own') {
        tell(`${named}: your own key in it is not the one this terminal knows, so nothing of it was read. Open Passhold in a browser to compare codes with ${this.nameIn(kept, answer.accountId)}.`);
        continue;
      }
      const family = answer.family;
      const names = Object.fromEntries(family.detail.members.map((member) => [member.accountId, member.email]));
      const stored = this.keepFamily(org.id, (before) => ({
        pin: family.pinned,
        names: { ...before?.names, ...names },
        // Named once by the flows, and nowhere after: kept until shown, so a server putting someone out is seen.
        left: [...(before?.left ?? []), ...family.left.filter((id) => !before?.left.some((person) => person.accountId === id)).map((accountId) => ({ accountId, email: before?.names[accountId] ?? '' }))],
      }));
      for (const person of stored.left) tell(`${person.email || person.accountId} has left ${named}. passhold vaults shows this until you have read it.`);
      for (const change of family.keyChanged) {
        tell(`${named}: the key of ${this.nameIn(stored, change.accountId)} changed. Nothing new of theirs is taken until you compare codes: passhold compare "${named}"`);
      }
      opened.push({ link: await this.familyLink(api, family, named), family });
    }
    return opened;
  }

  private nameIn(kept: StoredFamily | undefined, accountId: string): string {
    return kept?.names[accountId] || accountId;
  }

  /** A family's shared vaults as the vault keeps them, from every record of the family the flows opened. */
  private async familyLink(api: HttpSyncAdapter, family: ProductFamily, named: string): Promise<FamilyLink> {
    const records: OpenedFamilyRecord[] = [];
    const unreadable: UnreadableRecord[] = [];
    for (let since = 0, page = 0; page < PAGES; page++) {
      const answer = await pullFamily<FamilyValue>(api, family, { since });
      records.push(...answer.records);
      unreadable.push(...answer.unreadable);
      since = answer.serverRev;
      if (!answer.hasMore) break;
    }
    // Someone gone still holds this key: what is written under it waits, as in the extension, for an organiser to change it.
    const due = new Set(family.detail.collections.filter((collection) => collection.rotationDue).map((collection) => collection.id));
    const vaults: FamilyVault[] = [];
    for (const collection of family.collections) {
      const base: FamilyVault = { id: collection.id, name: collection.name, generation: collection.generation, keyDue: due.has(collection.id), viewOnly: !collection.canEdit, items: [], wallet: [], known: {} };
      vaults.push((await mergeFamilyPulled(base, records, unreadable)).vault);
    }
    const lines = family.roster.body.members;
    const people = new Map(family.detail.members.map((member) => [member.accountId, member]));
    return {
      orgId: family.orgId,
      name: named,
      role: lines.find((line) => line.accountId === family.accountId)?.role === 'owner' ? 'owner' : 'member',
      members: lines.map((line) => ({
        accountId: line.accountId,
        email: people.get(line.accountId)?.email || line.accountId,
        name: cleanAccountName(people.get(line.accountId)?.name),
        role: line.role === 'owner' ? 'owner' : 'member',
        verified: line.verified,
      })),
      pin: family.pinned,
      keyChanged: family.keyChanged,
      left: [],
      state: { kind: 'open' },
      rotationDue: family.detail.org.rotationDue || due.size > 0,
      serverRev: 0,
      epoch: null,
      vaults,
    };
  }

  /** Those gone from each family since `passhold vaults` last showed them, and from now on not shown again. */
  readDepartures(): { family: string; email: string }[] {
    const account = this.signedIn();
    const told = Object.entries(account.families ?? {}).flatMap(([orgId, kept]) => kept.left.map((person) => ({ family: orgId, email: person.email || person.accountId })));
    if (told.length) {
      this.store.saveAccount({ ...account, families: Object.fromEntries(Object.entries(account.families ?? {}).map(([orgId, kept]) => [orgId, { ...kept, left: [] }])) });
    }
    return told;
  }

  /**
   * One change to one vault, sent as the extension sends it: the item at the
   * revision above the one the server held, sealed under the vault's key —
   * Passhold's in the account, or the shared vault's in its family. Only
   * that item goes up. A vault this account may only view, or whose key
   * someone gone still holds, is refused here before anything is sealed; the
   * server refuses the first again on its own.
   */
  async write(unlocked: Unlocked, opened: Opened, vault: Vault, change: Change): Promise<string> {
    const account = this.signedIn();
    const productKey = await this.productKeyOf(account, unlocked);
    const api = this.adapter(account);
    // Nothing sealed under a key this terminal does not vouch for, nor one awaiting replacement, nor into a shared vault from one.
    await this.refuseOldKey(api, productKey);
    if (vault.orgId === null) {
      const { items, id } = change(opened.data);
      const plan = await planPush(items, opened.known, await recordsKey(productKey.key), account.deviceId);
      const records = plan.records.filter((record) => record.id === id);
      if (records.length) this.landed(await api.push(records, opened.serverRev), id);
      return id;
    }
    if (vault.viewOnly) throw new CliError(`You can view ${vault.name}, not change it.`);
    if (vault.keyDue) throw new CliError(`Someone who left ${vault.family} still holds the key to ${vault.name}. Nothing is written to it until an organiser changes it, as their Passhold does when it syncs.`);
    const family = opened.families.get(vault.orgId);
    const shared = opened.data.families.find((entry) => entry.orgId === vault.orgId)?.vaults.find((entry) => entry.id === vault.id);
    if (!family || !shared) throw new CliError(`${vault.name} is not open here. Run the command again.`);
    const { items, id } = change(shared);
    const plan = await planFamilyPush(items, shared.known);
    const sealed: OrgRecord[] = [];
    for (const record of plan.records.filter((entry) => entry.id === id)) {
      sealed.push(await sealFamilyRecord(family, { collectionId: vault.id, id: record.id, kind: record.kind, rev: record.rev, value: record.value, updatedAt: record.updatedAt, deviceId: account.deviceId }));
    }
    if (!sealed.length) return id;
    try {
      this.landed(await pushFamily<FamilyValue>(api, family, sealed), id);
    } catch (error) {
      if (error instanceof SyncHttpError && error.status === 409) throw new CliError(`The key to ${vault.name} changed just now, so nothing was written. Run the command again.`);
      throw error;
    }
    return id;
  }

  /** Batches multiple new items into one push for `passhold import --env`. */
  async writeMany(unlocked: Unlocked, opened: Opened, vault: Vault, changes: Change[]): Promise<string[]> {
    if (!changes.length) return [];
    const account = this.signedIn();
    const productKey = await this.productKeyOf(account, unlocked);
    const api = this.adapter(account);
    // Nothing sealed under a key this terminal does not vouch for, nor one awaiting replacement, nor into a shared vault from one.
    await this.refuseOldKey(api, productKey);
    const ids: string[] = [];
    if (vault.orgId === null) {
      let current: VaultData = opened.data;
      for (const change of changes) {
        const applied = change(current);
        current = applied.items as VaultData;
        ids.push(applied.id);
      }
      const wanted = new Set(ids);
      const plan = await planPush(current, opened.known, await recordsKey(productKey.key), account.deviceId);
      const records = plan.records.filter((record) => wanted.has(record.id));
      if (records.length) {
        const pushed = await api.push(records, opened.serverRev);
        for (const id of ids) this.landed(pushed, id);
      }
      return ids;
    }
    if (vault.viewOnly) throw new CliError(`You can view ${vault.name}, not change it.`);
    if (vault.keyDue) throw new CliError(`Someone who left ${vault.family} still holds the key to ${vault.name}. Nothing is written to it until an organiser changes it, as their Passhold does when it syncs.`);
    const family = opened.families.get(vault.orgId);
    const shared = opened.data.families.find((entry) => entry.orgId === vault.orgId)?.vaults.find((entry) => entry.id === vault.id);
    if (!family || !shared) throw new CliError(`${vault.name} is not open here. Run the command again.`);
    let current: FamilyVault = shared;
    for (const change of changes) {
      const applied = change(current);
      current = applied.items as FamilyVault;
      ids.push(applied.id);
    }
    const wanted = new Set(ids);
    const plan = await planFamilyPush(current, shared.known);
    const sealed: OrgRecord[] = [];
    for (const record of plan.records.filter((entry) => wanted.has(entry.id))) {
      sealed.push(await sealFamilyRecord(family, { collectionId: vault.id, id: record.id, kind: record.kind, rev: record.rev, value: record.value, updatedAt: record.updatedAt, deviceId: account.deviceId }));
    }
    if (!sealed.length) return ids;
    try {
      const pushed = await pushFamily<FamilyValue>(api, family, sealed);
      for (const id of ids) this.landed(pushed, id);
    } catch (error) {
      if (error instanceof SyncHttpError && error.status === 409) throw new CliError(`The key to ${vault.name} changed just now, so nothing was written. Run the command again.`);
      throw error;
    }
    return ids;
  }

  /** What the server did with the one item sent: taken, or refused with nothing kept anywhere — said, never passed over. */
  private landed(pushed: { accepted: { id: string }[]; rejectedForLimit?: unknown }, id: string): void {
    const limited = Array.isArray(pushed.rejectedForLimit) ? pushed.rejectedForLimit.map((entry) => (typeof entry === 'string' ? entry : (entry as { id?: string }).id)) : [];
    if (limited.includes(id)) throw new CliError('The account keeps no more items on its plan, so this was not saved. Nothing else was changed.');
    if (!pushed.accepted.some((entry) => entry.id === id)) throw new CliError('It was changed somewhere else meanwhile, so nothing was written. Run the command again.');
  }

  /**
   * The codes to compare for a family: the one for whoever its key came
   * from, unseen here, or one for each person whose key changed. Each is
   * taken only once its owner says the other screen shows the same code,
   * as the extension takes it.
   */
  async compare(unlocked: Unlocked, named: string, confirm: (who: string, code: string) => Promise<boolean>): Promise<number> {
    const account = this.signedIn();
    const productKey = await this.productKeyOf(account, unlocked);
    // A member key is taken only from a key this terminal vouches for, and never one awaiting replacement.
    if (productKey.mustReplace) throw new CliError(KEY_REPLACE_DUE);
    if (!productKey.vouched) throw new CliError(KEY_UNCONFIRMED);
    const api = this.adapter(account);
    const orgs = (await this.listed(api)).filter((org) => (cleanAccountName(org.name) ?? org.id).localeCompare(named, undefined, { sensitivity: 'accent' }) === 0 || org.id === named);
    if (orgs.length !== 1) throw new CliError(orgs.length ? `${orgs.length} families are named "${named}". Use an id: ${orgs.map((org) => org.id).join(', ')}` : `No family named "${named}".`);
    const orgId = orgs[0]!.id;
    let trusted = 0;
    for (let round = 0; round < 20; round++) {
      const kept = this.signedIn().families?.[orgId];
      const answer = await openFamily(api, { productKey, orgId, pinned: kept?.pin ?? null });
      let ask: { accountId: string; memberKey: string; code: string; pinned: StoredFamily['pin'] | null } | null = null;
      if (answer.status === 'compare') ask = { ...answer, pinned: kept?.pin ?? null };
      else if (answer.status === 'open' && answer.family.keyChanged.length) {
        const change = answer.family.keyChanged[0]!;
        ask = { ...change, code: await familyCompareCode(answer.family, change.accountId), pinned: answer.family.pinned };
      }
      if (!ask) return trusted;
      if (!(await confirm(this.nameIn(kept, ask.accountId), ask.code))) throw new CliError('Nothing was taken. Compare again once you have both codes in front of you.');
      const pin = await trustFamilyMember(productKey, { orgId, pinned: ask.pinned, accountId: ask.accountId, memberKey: ask.memberKey });
      this.keepFamily(orgId, (before) => ({ pin, names: before?.names ?? {}, left: before?.left ?? [] }));
      trusted++;
    }
    return trusted;
  }
}
