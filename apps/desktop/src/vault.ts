/**
 * The desktop app's vault: the web vault's engine (`WebVault`), whose vault is
 * also kept on this computer, sealed, so it opens with no network at all
 * (docs/security.md, Passhold for desktop).
 *
 * What is kept is one file, written by the app into its own folder: the
 * account's address and id, to say whose vault it is before it opens, and the
 * extension's own vault file (`VaultFile`) — its payload the vault as the
 * engine holds it, with Passhold's key in the account and the session's
 * tokens, AES-256-GCM under a data key; the data key wrapped under the
 * account's password (`passwordIs: 'account'`), as the extension wraps it,
 * and beside it, where its owner turned it on, a copy opened by the
 * fingerprint: Touch ID on a Mac (src-tauri/src/touch.rs), Windows Hello on
 * Windows (`vault/hello.ts`). Nothing readable is on disk.
 *
 * The session is the file's: a worker takes none from its page, and tells the
 * page only that it ended, so the tokens are never in the window's storage.
 *
 * It also answers the doors other programs knock at (src/doors.ts; D2): the
 * SSH agent lists and signs with the vaults' SSH keys, whose private halves
 * never leave this worker; the command line is handed Passhold's key, wrapped
 * for the key it sent. Both follow the paid command line's plan, read from
 * the server first, and both ask the person: what they allow "until Passhold
 * locks" is kept here, and so ends with this worker at the lock. Where the
 * fingerprint opens the vault, a yes is the fingerprint's: what it hands back
 * must open its copy of the data key here, which no click can fake.
 */
import { deriveAccountKeys, openProductKey, prelogin, type ProductKey } from '@keyrook/account';
import {
  accountRootFor,
  createVault,
  exportDataKey,
  fromBase64,
  newPairingKeys,
  planAllows,
  planFromBilling,
  readPlan,
  sshSigner,
  walletTitle,
  wrapKeyForPairing,
  type Plan,
  type SshSigner,
  type SshSignerResult,
  heldAfter,
  heldKeyOf,
  isPreviousKeyVouched,
  heldOf,
  helloChallenge,
  helloSecret,
  importDataKey,
  isDeviceUnlock,
  isPassholdError,
  isVaultFile,
  openWithDevice,
  pinnedOf,
  PRODUCT,
  readPayload,
  recordsKey,
  rootsOf,
  sealVault,
  sealWithDevice,
  toBase64,
  unlockVault,
  utf8,
  verifyMasterPassword,
  type DeviceUnlock,
  type SealedBox,
  type VaultData,
  type VaultFile,
} from '@passhold/core';
import { AppError } from '../../extension/src/i18n/errors.js';
import type { AnyRequest, FromWorker, SignInStep, Ways } from '../../web/src/protocol.js';
import { WebVault, type EngineOptions, type Open } from '../../web/src/worker/engine.js';
import { fill } from '../../web/src/words.js';
import { DESKTOP_WORDS, TOUCH_GONE } from './words.js';

export const KEPT_FORMAT = 'passhold.desktop';
export const KEPT_VERSION = 1;

/** The file the app keeps, as `vault_read` hands it back: read as input, checked before anything is taken from it. */
export interface Kept {
  format: typeof KEPT_FORMAT;
  version: number;
  email: string;
  accountId: string;
  vault: VaultFile;
  /** Windows Hello's copy of the data key, where its owner turned it on. */
  hello?: DeviceUnlock;
  /** Touch ID's, on a Mac. */
  touch?: TouchCopy;
  /**
   * When a build that binds Passhold's key first ran with this file: a key
   * held from before is this computer's own only if that was before the date
   * the build carries (`heldOf`). Never the server's clock.
   */
  firstRun?: number;
}

/**
 * Touch ID's copy of the data key (src-tauri/src/touch.rs): the Secure
 * Enclave key in the wrapped form only this Mac's Secure Enclave uses, the 32
 * bytes it sealed, and the data key wrapped under those bytes as a device's
 * copy is (`vault/device.ts`, `passhold:v1:device:<vault id>`). None of it
 * opens without the finger.
 */
export interface TouchCopy {
  key: string;
  sealed: string;
  wrappedKey: SealedBox;
}

/** The fingerprint a system offers: Touch ID on a Mac, Windows Hello on Windows, none on Linux. */
export type Finger = 'touch' | 'hello';
export const FINGER: Finger | null = __PASSHOLD_PLATFORM__ === 'macos' ? 'touch' : __PASSHOLD_PLATFORM__ === 'windows' ? 'hello' : null;
/** What the fingerprint said, where it did not open the vault: Touch ID's word (`touch:…`), or Windows Hello's sentence. */
export interface FingerFailed {
  failed: string;
}

/** What the desktop's page asks its worker, beside what the web vault's asks. */
export type DesktopRequest =
  /** Whose vault this computer keeps, or whose sign-in waits in this worker; null for none. */
  | { type: 'desktop/start' }
  /** Every change kept on disk: asked before the worker is ended at a lock. */
  | { type: 'desktop/settle' }
  /** Which fingerprint this system has, whether it can be asked now, and whether it opens this vault. */
  | { type: 'desktop/finger' }
  /** The fingerprint opens this vault from now on: the account's password, typed again, is the proof. */
  | { type: 'desktop/fingerOn'; password: string }
  | { type: 'desktop/fingerOff' }
  | { type: 'desktop/fingerUnlock' }
  /** The SSH keys the agent offers now: none while locked, or on a plan without the agent. */
  | { type: 'desktop/agentKeys' }
  /** A signature: made at once where its owner allowed it until the lock, else the question to ask first; `approved` once they answered yes. */
  | { type: 'desktop/agentSign'; blob: string; data: string; flags: number; caller: Caller; forwarded: boolean; approved?: { untilLock: boolean } }
  /** What the window's agent panel shows. */
  | { type: 'desktop/agentInfo' }
  /** A terminal asks to be unlocked: refused at once, or the question to ask its owner. */
  | { type: 'desktop/cliAsk'; ask: Record<string, unknown> }
  /** Its owner said yes: Passhold's key, wrapped for the terminal's key. */
  | { type: 'desktop/cliHand'; ask: Record<string, unknown> };

/** Who asks at a door, by the system's word (src-tauri/src/doors.rs). */
export interface Caller {
  program: string;
  from: string | null;
  path: string | null;
  pid: number | null;
}

/** A key the agent offers, and where it is kept. */
interface Offered {
  signer: SshSigner;
  name: string;
  vault: string;
}

/** What the agent's question names: the key, and the fingerprint that answers it, if one opens the vault. */
export interface KeyAsked {
  name: string;
  vault: string;
  fingerprint: string;
  finger: Finger | null;
}

/** How long a terminal is handed Passhold's key at most: the command line's own unlock (apps/cli/src/store.ts). */
export const CLI_MINUTES = 15;

/** An answer to the command line's door that hands nothing (apps/cli/src/app.ts, `AppRefusal`). */
const refusal = (refused: 'locked' | 'otherAccount' | 'plan' | 'refused' | 'broken', say: string) => ({ v: 1, refused, say });

/** A grant "until Passhold locks": this program, by the system's word, and this key. */
const grantOf = (caller: Caller, blob: string) => JSON.stringify([caller.path, caller.program, caller.from, blob]);

/** The app's commands the worker calls, through its page (`Relayed`). */
export interface AppCalls {
  call<T>(command: string, args?: Record<string, unknown>): Promise<T>;
}

function isKept(value: unknown): value is Kept {
  const kept = value as Partial<Kept> | null;
  return (
    typeof kept === 'object' &&
    kept !== null &&
    kept.format === KEPT_FORMAT &&
    typeof kept.version === 'number' &&
    typeof kept.email === 'string' &&
    typeof kept.accountId === 'string' &&
    isVaultFile(kept.vault) &&
    (kept.hello === undefined || isDeviceUnlock(kept.hello)) &&
    (kept.touch === undefined || isTouchCopy(kept.touch)) &&
    (kept.firstRun === undefined || (typeof kept.firstRun === 'number' && Number.isFinite(kept.firstRun)))
  );
}

function isTouchCopy(value: unknown): value is TouchCopy {
  const copy = value as Partial<TouchCopy> | null;
  return typeof copy === 'object' && copy !== null && typeof copy.key === 'string' && typeof copy.sealed === 'string' && isDeviceUnlock({ credentialId: '', salt: '', wrappedKey: copy.wrappedKey });
}

/** A password that does not open the kept vault, said as the web vault says one that does not open the account's key. */
const wrongPassword = () => new AppError('error.accountKeyWrong');

export class DesktopVault extends WebVault {
  private kept: Kept | null | undefined;
  private dataKey: CryptoKey | null = null;
  /** The password of a sign-in waiting on its second step, to keep the vault under once it opens: dropped then, or when the step is given up. */
  private typed: string | null = null;
  private saving: Promise<void> = Promise.resolve();
  private queued = false;
  private binding: Promise<void> | null = null;
  /** Each SSH key's signer, made once per worker. */
  private signers = new Map<string, Promise<SshSignerResult>>();
  /** What its owner allowed until Passhold locks: gone with this worker. */
  private grants = new Set<string>();
  private plan: { at: number; plan: Plan } | null = null;

  constructor(
    options: EngineOptions,
    private readonly app: AppCalls,
  ) {
    super(options);
  }

  /** What the engine tells the page, heard here first: a change is kept on disk; a session's tokens never leave this worker. */
  heard(message: FromWorker): FromWorker | null {
    if ('event' in message && message.event === 'changed') this.save();
    if ('event' in message && message.event === 'session') {
      if (message.session) {
        // Turned over: the file holds the pair the server will take next, or the next start would spend one twice.
        this.save();
        return null;
      }
      // Ended by the server, or by signing out: the kept vault goes with the session, as the web vault's sitting does.
      void this.forget();
    }
    return message;
  }

  override async handle(request: AnyRequest | DesktopRequest): Promise<unknown> {
    switch (request.type) {
      // The session is the file's alone: whatever a page hands a new worker is not taken.
      case 'web/start':
        return null;
      case 'desktop/start': {
        // The vault kept here, or the sign-in this worker just made, waiting for what opens it.
        const kept = await this.loaded();
        return kept ? { email: kept.email } : this.session ? { email: this.session.email } : null;
      }
      case 'desktop/settle':
        await this.saving;
        return undefined;
      case 'web/ways':
        // Kept, it opens here with the password, or Windows Hello: nothing the server must answer first.
        if (await this.loaded()) return { password: true, recoveryKey: false, passkey: false } satisfies Ways;
        break;
      case 'web/unlock': {
        if (await this.loaded()) return this.unlockKept(String(request.password));
        const step = (await super.handle(request)) as SignInStep;
        await this.keep(String(request.password));
        return step;
      }
      case 'web/signIn': {
        const password = String(request.password);
        const step = (await super.handle(request)) as SignInStep;
        if (step.step === 'open') await this.keep(password);
        else this.typed = step.step === 'secondStep' ? password : null;
        return step;
      }
      case 'web/secondStep': {
        const step = (await super.handle(request)) as SignInStep;
        if (step.step === 'open' && this.typed) await this.keep(this.typed);
        this.typed = null;
        return step;
      }
      case 'web/signOut':
        this.typed = null;
        await super.handle(request);
        await this.forget();
        return undefined;
      case 'web/flush': {
        const state = await super.handle(request);
        await this.saving;
        return state;
      }
      case 'desktop/finger': {
        const kept = await this.loaded();
        const available = FINGER ? await this.app.call<boolean>(`${FINGER}_available`).catch(() => false) : false;
        return { finger: FINGER, available, on: Boolean(kept && this.fingerCopy(kept)) };
      }
      case 'desktop/fingerOn':
        return this.fingerOn(String(request.password));
      case 'desktop/fingerOff':
        return this.fingerOff();
      case 'desktop/fingerUnlock':
        return this.fingerUnlock();
      case 'desktop/agentKeys':
        if (!this.open || !(await this.allowed())) return [];
        return (await this.offered()).map(({ signer, name }) => ({ blob: toBase64(signer.blob), comment: name }));
      case 'desktop/agentSign':
        return this.agentSign(request);
      case 'desktop/agentInfo': {
        if (!this.open) return null;
        const allowed = await this.allowed();
        return { allowed, offered: this.open.data.account?.plansOffered === true, keys: allowed ? (await this.offered()).map(({ signer, name, vault }) => ({ name, vault, fingerprint: signer.fingerprint })) : [] };
      }
      case 'desktop/cliAsk': {
        const refused = await this.cliRefusal(request.ask);
        if (refused) return { answer: refused };
        return { question: { minutes: this.cliMinutes(request.ask), finger: await this.answeringFinger() } };
      }
      case 'desktop/cliHand':
        return { answer: await this.cliHand(request.ask) };
    }
    return super.handle(request as AnyRequest);
  }

  /** The kept file, read once per worker: a file that is not one, or not whole, is no vault. */
  private async loaded(): Promise<Kept | null> {
    if (this.kept !== undefined) return this.kept;
    const text = await this.app.call<string | null>('vault_read');
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    this.kept = isKept(parsed) ? parsed : null;
    if (this.kept && this.kept.firstRun === undefined) {
      // The first time this build reads a file kept by one before it: recorded now, once.
      this.kept = { ...this.kept, firstRun: Date.now() };
      await this.write();
    }
    return this.kept;
  }

  /** The vault as it is now, with the tokens the session holds now: the ones the server will take next. */
  private snapshot(open: Open): VaultData {
    const data = open.data;
    if (!this.session || !data.account) return data;
    return { ...data, account: { ...data.account, tokens: { accessToken: this.session.accessToken, refreshToken: this.session.refreshToken } } };
  }

  /** The vault just opened, kept from now on under the password that opened it. */
  private async keep(password: string): Promise<void> {
    const open = this.open;
    if (!open || !this.session) return;
    let made: Awaited<ReturnType<typeof createVault>>;
    try {
      made = await createVault(password);
    } catch (error) {
      // An account's password shorter than a vault takes (made elsewhere, under other rules): nothing is kept, and it opens online.
      if (isPassholdError(error) && error.code === 'passwordTooShort') return;
      throw error;
    }
    this.dataKey = made.dataKey;
    const vault = await sealVault({ ...made.file, passwordIs: 'account' }, made.dataKey, this.snapshot(open));
    this.kept = { format: KEPT_FORMAT, version: KEPT_VERSION, email: this.session.email, accountId: this.session.accountId, vault, firstRun: Date.now() };
    await this.write();
  }

  private async write(): Promise<void> {
    if (this.kept) await this.app.call('vault_write', { text: JSON.stringify(this.kept) });
  }

  /** Each change sealed and written, one at a time and never more than one waiting: the last state is the one kept. */
  private save(): void {
    if (this.queued) return;
    this.queued = true;
    this.saving = this.saving
      .then(async () => {
        this.queued = false;
        const open = this.open;
        if (!this.kept || !this.dataKey || !open) return;
        this.kept = { ...this.kept, vault: await sealVault(this.kept.vault, this.dataKey, this.snapshot(open)) };
        await this.write();
      })
      .catch(() => undefined);
  }

  private async forget(): Promise<void> {
    await this.saving;
    const had = this.kept;
    this.kept = null;
    this.dataKey = null;
    if (had !== null) await this.app.call('vault_forget').catch(() => undefined);
    if (had?.hello) await this.app.call('hello_forget', { name: had.vault.id }).catch(() => undefined);
    // Touch ID's key was in the file alone, and went with it.
  }

  /** Opened from the file, with no network: the server is read again once it can be, and nothing waits on it. */
  private async openFrom(data: VaultData, dataKey: CryptoKey): Promise<SignInStep> {
    const link = data.account;
    if (!link?.productKey || !link.accountId || !link.tokens) throw new AppError('error.vaultCorrupt');
    const key = await importDataKey(link.productKey);
    // What this computer vouches for of its key: what it kept, or a key held from before this build's date.
    const held = heldOf(link, this.kept?.firstRun ?? Date.now());
    const productKey: ProductKey = {
      accountId: link.accountId,
      product: PRODUCT,
      key,
      keyGeneration: link.keyGeneration,
      root: link.root ?? '',
      rootGeneration: link.rootGeneration,
      sheetVerifiedAt: link.sheetVerifiedAt,
      vouched: held?.vouched === true,
      chain: held?.chain ?? [],
      roots: rootsOf(link),
      replacedChecks: held?.replacedChecks ?? [],
      ...(held?.mustReplace ? { mustReplace: true } : {}),
    };
    const before = link.previousKey ? await importDataKey(link.previousKey) : null;
    this.session = { accessToken: link.tokens.accessToken, refreshToken: link.tokens.refreshToken, accountId: link.accountId, email: link.email, deviceId: link.deviceId, provider: link.provider };
    this.api = this.adapter();
    if (held?.mustReplace) this.rememberReplaceDue(link.productKey);
    this.open = {
      productKey,
      records: await recordsKey(key),
      previous: before
        ? {
            key: before,
            records: await recordsKey(before),
            keyGeneration: link.previousKeyGeneration ?? link.keyGeneration - 1,
            vouched: isPreviousKeyVouched(link),
          }
        : null,
      data,
      codes: null,
      // Kept on this computer's disk, the key is one it vouches for, or it writes nothing until it does.
      bound: held?.vouched === true,
      replaceDue: held?.mustReplace === true,
    };
    this.dataKey = dataKey;
    this.options.emit({ event: 'changed' });
    this.scheduleSync(0);
    return { step: 'open' };
  }

  private async unlockKept(password: string): Promise<SignInStep> {
    const kept = (await this.loaded())!;
    let opened: Awaited<ReturnType<typeof unlockVault>>;
    try {
      opened = await unlockVault(kept.vault, password);
    } catch (error) {
      if (isPassholdError(error) && error.code === 'wrongPassword') throw wrongPassword();
      throw error;
    }
    const step = await this.openFrom(opened.data, opened.dataKey);
    // At the first password unlock after this build, bind a grandfathered key this computer vouches for.
    void this.bindAfterUnlock(password);
    return step;
  }

  /**
   * Binds a key this computer vouches for (e.g. held from before this build)
   * on its first local unlock with the account's password: opens the root once
   * and lets `openProductKey` make or check the binding, keeping the chain on disk.
   */
  bindAfterUnlock(password: string): Promise<void> {
    this.binding ??= this.runBindAfterUnlock(password).finally(() => {
      this.binding = null;
    });
    return this.binding;
  }

  private async runBindAfterUnlock(password: string): Promise<void> {
    const open = this.open;
    const link = open?.data.account;
    if (!open || !link?.productKey || !link.accountId || !this.session) return;
    const firstRun = this.kept?.firstRun ?? Date.now();
    const before = heldOf(link, firstRun);
    if (!before?.vouched || before.bound || before.mustReplace || open.replaceDue) return;
    const api = this.api ?? this.adapter();
    const previousProductKey = open.productKey;
    try {
      const kdf = await prelogin(this.options.baseUrl, link.email, this.options.fetcher);
      const keys = await deriveAccountKeys(password, kdf);
      const root = await accountRootFor(api, link.accountId, { keys });
      const heldKey = await heldKeyOf(link, before);
      const pinned = pinnedOf(link);
      const opened = await openProductKey(api, {
        accountId: link.accountId,
        product: PRODUCT,
        unlockWith: { root },
        ...(heldKey ? { held: heldKey } : {}),
        ...(pinned ? { pinned } : {}),
      });
      if (opened.status !== 'open' || this.open !== open || (await exportDataKey(opened.productKey.key)) !== link.productKey) return;
      if (opened.mustReplace) this.flagReplaceDue(open);
      await this.turn(previousProductKey)(async (data) => {
        if (!data.account || data.account.productKey !== link.productKey) return { value: undefined };
        const latestHeld = heldOf(data.account, firstRun);
        const nextHeld = heldAfter(opened.productKey, opened.outcome, latestHeld);
        const finalHeld = latestHeld?.mustReplace || open.replaceDue ? { ...nextHeld, mustReplace: true } : nextHeld;
        open.productKey = finalHeld.mustReplace ? { ...opened.productKey, mustReplace: true } : opened.productKey;
        return { data: { ...data, account: { ...data.account, held: finalHeld } }, value: undefined };
      });
    } catch {
      // Offline or refused: tried again at the next unlock or sign-in.
    }
  }

  /** The fingerprint's copy of the data key in this file: Touch ID's on a Mac, Windows Hello's on Windows. */
  private fingerCopy(kept: Kept): DeviceUnlock | TouchCopy | undefined {
    return FINGER === 'touch' ? kept.touch : FINGER === 'hello' ? kept.hello : undefined;
  }

  /** The fingerprint that answers a question, if one opens this vault. */
  private async answeringFinger(): Promise<Finger | null> {
    const kept = await this.loaded();
    return kept && this.fingerCopy(kept) ? FINGER : null;
  }

  /** What Windows Hello signs for this vault, as the 32 bytes that open its copy of the data key. */
  private async helloSecretFor(kept: Kept, create: boolean): Promise<Uint8Array> {
    const signed = await this.app.call<string>('hello_sign', { name: kept.vault.id, challenge: toBase64(helloChallenge(kept.vault.id)), create });
    return helloSecret(fromBase64(signed), kept.vault.id);
  }

  /** The data key, from the fingerprint's copy: the finger (or Windows Hello) asked, with `reason` in Touch ID's own dialog. */
  private async fingerOpens(kept: Kept, reason: string): Promise<CryptoKey> {
    if (FINGER === 'touch' && kept.touch) {
      const touch = kept.touch;
      const secret = await this.app.call<string>('touch_open', { key: touch.key, sealed: touch.sealed, reason }).catch(async (error: unknown) => {
        // A key the Secure Enclave retired when a finger was added or removed opens nothing ever again. Kept, it
        // would leave a Touch ID button that can only fail and hide the offer to turn Touch ID on afresh, which is
        // what its words tell its owner to do; the password's own copy is untouched (src-tauri/src/touch.rs).
        if (error instanceof Error && error.message === TOUCH_GONE && this.kept?.touch === touch) {
          const { touch: _, ...rest } = this.kept;
          this.kept = rest;
          await this.write();
        }
        throw error;
      });
      return openWithDevice({ credentialId: '', salt: '', wrappedKey: touch.wrappedKey }, fromBase64(secret), kept.vault.id);
    }
    if (FINGER === 'hello' && kept.hello) return openWithDevice(kept.hello, await this.helloSecretFor(kept, false), kept.vault.id);
    throw new AppError('error.locked');
  }

  private async fingerOn(password: string): Promise<FingerFailed | undefined> {
    const kept = await this.loaded();
    if (!kept || !this.dataKey || !this.open) throw new AppError('error.locked');
    // A new way in: whoever is at the open vault holds the data key, not necessarily the password.
    if (!(await verifyMasterPassword(kept.vault, password))) throw wrongPassword();
    try {
      if (FINGER === 'touch') {
        // The finger is asked once here: a Touch ID that cannot open what it sealed is never kept.
        const made = await this.app.call<{ key: string; sealed: string; secret: string }>('touch_make', { reason: DESKTOP_WORDS.touchReasonOn });
        const copy = await sealWithDevice(this.dataKey, fromBase64(made.secret), kept.vault.id, { credentialId: '', salt: '' });
        this.kept = { ...kept, touch: { key: made.key, sealed: made.sealed, wrappedKey: copy.wrappedKey } };
      } else if (FINGER === 'hello') {
        const secret = await this.helloSecretFor(kept, true);
        this.kept = { ...kept, hello: await sealWithDevice(this.dataKey, secret, kept.vault.id, { credentialId: toBase64(utf8(kept.vault.id)), salt: '' }) };
      } else {
        throw new AppError('error.locked');
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      return { failed: error instanceof Error ? error.message : String(error) };
    }
    await this.write();
    return undefined;
  }

  private async fingerOff(): Promise<void> {
    const kept = await this.loaded();
    if (!kept) return;
    const { hello, touch: _, ...rest } = kept;
    this.kept = rest;
    await this.write();
    if (hello) await this.app.call('hello_forget', { name: kept.vault.id }).catch(() => undefined);
  }

  private async fingerUnlock(): Promise<SignInStep | FingerFailed> {
    const kept = await this.loaded();
    if (!kept || !this.fingerCopy(kept)) throw new AppError('error.locked');
    let dataKey: CryptoKey;
    try {
      dataKey = await this.fingerOpens(kept, DESKTOP_WORDS.touchReasonUnlock);
    } catch (error) {
      return { failed: error instanceof Error ? error.message : String(error) };
    }
    return this.openFrom(await readPayload(kept.vault, dataKey), dataKey);
  }

  // --- the doors: the SSH agent and the command line (D2) ---------------------------------------

  /**
   * Whether the plan holds the agent and the command line through the app,
   * asked of the server first (`GET /account/billing`), at most once a minute;
   * the answer kept with the vault when the server cannot be asked. A plan
   * that ends deletes nothing: the agent offers no key, the terminal types the
   * password, and the window opens everything as before.
   */
  private async allowed(): Promise<boolean> {
    const open = this.open;
    if (!open) return false;
    if (!this.plan || Date.now() - this.plan.at >= __PASSHOLD_PLAN_FRESH_MS__) {
      let plan: Plan;
      try {
        plan = planFromBilling(await (this.api ?? this.adapter()).billing());
      } catch {
        plan = readPlan(open.data.account?.plan);
      }
      this.plan = { at: Date.now(), plan };
    }
    return planAllows(this.plan.plan, 'cli');
  }

  /** Each SSH key in the vaults — the vault's own and each family's — that can sign here, once each. */
  private async offered(): Promise<Offered[]> {
    const open = this.open;
    if (!open) return [];
    const vaults = [
      { name: 'personal', items: [...open.data.items, ...open.data.wallet] },
      ...open.data.families.flatMap((family) => family.vaults.map((vault) => ({ name: vault.name, items: [...vault.items, ...vault.wallet] }))),
    ];
    const out: Offered[] = [];
    for (const vault of vaults) {
      for (const item of vault.items) {
        if (item.deletedAt !== null || !('kind' in item) || item.kind !== 'ssh') continue;
        let made = this.signers.get(item.privateKey);
        if (!made) {
          made = sshSigner(item.privateKey);
          this.signers.set(item.privateKey, made);
        }
        const result = await made;
        if (result.status !== 'ready') continue;
        const blob = toBase64(result.signer.blob);
        if (!out.some((entry) => toBase64(entry.signer.blob) === blob)) out.push({ signer: result.signer, name: walletTitle(item), vault: vault.name });
      }
    }
    return out;
  }

  /**
   * The fingerprint's answer, where it opens this vault: what Touch ID or
   * Windows Hello hands back must open its copy of the data key, which no click
   * can fake. Where none opens it, the click in the window was the answer.
   */
  private async fingerSays(reason: string): Promise<boolean> {
    const kept = await this.loaded();
    if (!kept || !this.fingerCopy(kept)) return true;
    try {
      await this.fingerOpens(kept, reason);
      return true;
    } catch {
      return false;
    }
  }

  private async agentSign(request: Extract<DesktopRequest, { type: 'desktop/agentSign' }>): Promise<{ signature: string } | { ask: KeyAsked } | { refused: string }> {
    if (!this.open) return { refused: 'locked' };
    if (!(await this.allowed())) return { refused: 'plan' };
    const key = (await this.offered()).find(({ signer }) => toBase64(signer.blob) === request.blob);
    if (!key) return { refused: 'unknown' };
    const grant = grantOf(request.caller, request.blob);
    if (request.approved) {
      if (!(await this.fingerSays(fill(DESKTOP_WORDS.touchReasonSign, { program: request.caller.program })))) return { refused: 'finger' };
      // A forwarded request is asked each time: whoever is on that host asks through it.
      if (request.approved.untilLock && !request.forwarded) this.grants.add(grant);
    } else if (request.forwarded || !this.grants.has(grant)) {
      return { ask: { name: key.name, vault: key.vault, fingerprint: key.signer.fingerprint, finger: await this.answeringFinger() } };
    }
    // The unlock may have ended while the question waited: a worker that held it is ended with it.
    if (!this.open) return { refused: 'locked' };
    return { signature: toBase64(await key.signer.sign(fromBase64(request.data), request.flags)) };
  }

  private cliMinutes(ask: Record<string, unknown>): number {
    const minutes = typeof ask.minutes === 'number' && Number.isInteger(ask.minutes) ? ask.minutes : CLI_MINUTES;
    return Math.max(1, Math.min(CLI_MINUTES, minutes));
  }

  /** Why a terminal is handed nothing, or null: it is asked of its owner then. */
  private async cliRefusal(ask: Record<string, unknown>) {
    const open = this.open;
    if (!open || !this.session) return refusal('locked', 'Passhold is locked on this computer: unlock it there, or type the password here.');
    if (ask.v !== 1 || ask.ask !== 'unlock' || typeof ask.publicKey !== 'string' || !/^[A-Za-z0-9+/]{40,200}={0,2}$/.test(ask.publicKey)) return refusal('broken', 'Passhold did not understand this terminal’s question.');
    if (ask.accountId !== open.productKey.accountId) return refusal('otherAccount', 'Passhold on this computer is signed in to another account: type this account’s password.');
    // A terminal takes what it is handed as the account's key: only one the root's word names, and none the account asked to replace.
    if (!open.bound || open.replaceDue) return refusal('refused', 'Passhold on this computer cannot confirm this account’s key yet: type this account’s password here.');
    if (!(await this.allowed())) return refusal('plan', 'Unlocking the command line through Passhold is part of Premium, which this Keyrook account is not on.');
    return null;
  }

  /** Passhold's key, wrapped for the key the terminal sent alone, as a Passhold browser wraps it at a pairing, under an id no server's pairing has. */
  private async cliHand(ask: Record<string, unknown>) {
    const refused = await this.cliRefusal(ask);
    if (refused) return refused;
    if (!(await this.fingerSays(DESKTOP_WORDS.touchReasonCli))) return refusal('refused', FINGER === 'touch' ? 'Touch ID did not say yes in Passhold.' : 'Windows Hello did not say yes in Passhold.');
    const open = this.open!;
    const approver = await newPairingKeys();
    const id = `desktop:${toBase64(crypto.getRandomValues(new Uint8Array(18))).replace(/[+/=]/g, '')}`;
    const wrap = await wrapKeyForPairing(open.productKey.accountId, open.productKey.key, approver, id, String(ask.publicKey));
    return { v: 1, unlocked: { id, approverKey: approver.publicKey, wrap, expiresAt: Date.now() + this.cliMinutes(ask) * 60_000 } };
  }
}
