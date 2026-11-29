/**
 * Isolated Agent Browser Mode for the Passhold browser extension.
 *
 * Lets a dedicated browser profile (used by browser-operating agents) enroll as
 * a Passhold machine via an invitation (`phi_...`) or machine token (`pht_...`)
 * WITHOUT signing into the owner's personal or family vault.
 *
 * Security invariants:
 * - Mutually exclusive with a personal vault in the same browser profile.
 * - Never holds a personal vault key, family vault key, or account session.
 * - Never writes plaintext item values or session keys to disk.
 * - Never returns passwords or TOTP setup seeds to popup/options UI or content scripts.
 * - Every fill and 2FA code request checks Chrome's active tab origin against
 *   `fillUrlAllowed` (HTTPS/loopback, never Keyrook pages) and `hostAllowed`
 *   against the grant's pinned `delivery.hosts`.
 * - Enforces `standing`, `session`, and `each` human approval gates and wipes
 *   in-memory credentials immediately if revoked or paused (`401`/`403`).
 */
import {
  consumeMachineRelease,
  fromBase64,
  machineEnrollmentStatus,
  openGivenRecord,
  parseMachineToken,
  pinAuthority,
  prepareMachineUse,
  pullMachine,
  readMachineStatus,
  sealMachineLogBatch,
  sendMachineAsk,
  sendMachineLogBatch,
  submitMachineEnrollment,
  SyncHttpError,
  toBase64,
  type AgentAuthorityPoints,
  type MachineApproval,
  type MachineAsk,
  type MachineClient,
  type MachineGivenItem,
  type MachineIdentity,
  type MachineLogEntry,
  type MachineMarks,
  type MachineOperation,
  type MachineRelease,
  type MemberKey,
  type PendingMachine,
} from '@keyrook/account';
import {
  extractAgentField,
  hostAllowed,
  newId,
  normalizeRequestUrl,
  readTotpSetup,
  totpCode,
  type AgentItemValue,
} from '@passhold/core';
import { fillUrlAllowed } from './nativeFill.js';

export interface StoredAgentBrowserMachine {
  version: 1;
  kind: 'enrolled' | 'token';
  accountId: string;
  machineId: string;
  invitationId: string;
  /** PKCS#8 base64 of the machine's ECDH P-256 private key. */
  privateKey: string;
  /** Uncompressed P-256 public point, base64. */
  publicKey: string;
  credential: string;
  authority: AgentAuthorityPoints;
  /** Authority-signed expiry once confirmed; 0 while waiting for owner confirmation. */
  expiresAt: number;
  confirmed: boolean;
  /** Confirmation code shown while awaiting owner approval in main Passhold. */
  code?: string;
}

export interface AgentBrowserItemView {
  vault: string;
  item: string;
  title: string;
  vaultName: string;
  kind: string;
  username: string | null;
  hosts: string[];
  approval: MachineApproval;
  canFill: boolean;
  /** True if standing item has a TOTP setup, or if login requires approval so TOTP is checked on release. */
  hasTotp: boolean;
  expiresAt: number | null;
}

export interface AgentBrowserStatusView {
  machineId: string;
  confirmed: boolean;
  code: string | null;
  expiresAt: number;
  paused: boolean;
  revoked: boolean;
  syncedAt: number | null;
  items: AgentBrowserItemView[];
}

export interface AgentBrowserFillResult {
  filled: true;
  title: string;
  host: string;
  mode: 'standing' | 'session' | 'once';
}

export interface AgentBrowserTotpResult {
  code: string;
  digits: number;
  period: number;
  expiresAt: number;
  secondsRemaining: number;
  title: string;
}

interface SessionKeyHeld {
  key: CryptoKey;
  until: number;
  version: number;
}

export interface AgentBrowserStorage {
  loadMachine(): Promise<StoredAgentBrowserMachine | null>;
  saveMachine(machine: StoredAgentBrowserMachine): Promise<void>;
  loadMarks(): Promise<MachineMarks | null>;
  saveMarks(marks: MachineMarks): Promise<void>;
  clear(): Promise<void>;
}

export interface AgentBrowserDeps {
  storage: AgentBrowserStorage;
  client: () => Pick<
    MachineClient,
    'enroll' | 'enrollmentStatus' | 'status' | 'pull' | 'submitRequest' | 'requestState' | 'log'
  >;
  hasPersonalVault: () => Promise<boolean>;
  blockedOrigins: () => readonly string[];
  inspectActiveTab: () => Promise<{ tabId: number; url: string; documentId: string } | null>;
  deliver: (
    tabId: number,
    documentId: string,
    payload: { origin: string; username: string; password: string },
  ) => Promise<void>;
  onChanged?: () => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  approvalTimeoutMs?: number;
  pollIntervalMs?: number;
}

export interface AgentBrowserController {
  isActive(): Promise<boolean>;
  status(): Promise<AgentBrowserStatusView | null>;
  enroll(rawInput: string): Promise<AgentBrowserStatusView>;
  sync(): Promise<AgentBrowserStatusView>;
  fill(vault: string, item: string, reason?: string): Promise<AgentBrowserFillResult>;
  totp(vault: string, item: string, reason?: string): Promise<AgentBrowserTotpResult>;
  disconnect(): Promise<void>;
}

export function isStoredAgentBrowserMachine(value: unknown): value is StoredAgentBrowserMachine {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  const auth = v.authority as Record<string, unknown> | undefined;
  return (
    v.version === 1 &&
    (v.kind === 'enrolled' || v.kind === 'token') &&
    typeof v.accountId === 'string' &&
    typeof v.machineId === 'string' &&
    typeof v.invitationId === 'string' &&
    typeof v.privateKey === 'string' &&
    typeof v.publicKey === 'string' &&
    typeof v.credential === 'string' &&
    typeof v.expiresAt === 'number' &&
    typeof v.confirmed === 'boolean' &&
    Boolean(auth && typeof auth.box === 'string' && typeof auth.sign === 'string')
  );
}

/** Normalizes a pasted invitation (`phi_...`) or machine token (`pht_...` / `PASSHOLD_MACHINE_TOKEN=pht_...`). */
export function parseAgentBrowserInput(raw: string): { kind: 'invitation' | 'token'; value: string } | null {
  let trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^PASSHOLD_MACHINE_TOKEN\s*=/i.test(trimmed)) {
    trimmed = trimmed.replace(/^PASSHOLD_MACHINE_TOKEN\s*=/i, '').trim();
  }
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (trimmed.startsWith('phi_')) return { kind: 'invitation', value: trimmed };
  if (trimmed.startsWith('pht_')) return { kind: 'token', value: trimmed };
  return null;
}

async function exportMemberKey(key: MemberKey): Promise<{ privateKey: string; publicKey: string }> {
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', key.privateKey));
  return { privateKey: toBase64(pkcs8), publicKey: key.publicKey };
}

async function importMemberKey(stored: { privateKey: string; publicKey: string }): Promise<MemberKey> {
  const raw = fromBase64(stored.privateKey);
  const privateKey = await crypto.subtle.importKey(
    'pkcs8',
    raw as BufferSource,
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  );
  return { privateKey, publicKey: stored.publicKey };
}

async function identityOf(stored: StoredAgentBrowserMachine): Promise<MachineIdentity> {
  const key = await importMemberKey(stored);
  const pinned = await pinAuthority(stored.authority);
  return {
    credentials: {
      accountId: stored.accountId,
      machineId: stored.machineId,
      credential: stored.credential,
    },
    key,
    pinned,
  };
}

function vaultNameFromRef(ref: string | undefined, fallbackVaultId: string): string {
  if (ref && ref.startsWith('passhold://')) {
    const rest = ref.slice('passhold://'.length);
    const slash = rest.indexOf('/');
    if (slash > 0) return rest.slice(0, slash);
  }
  return fallbackVaultId;
}

function itemKey(vault: string, item: string): string {
  return `${vault}:${item}`;
}

function isRevocationError(err: unknown): boolean {
  return err instanceof SyncHttpError && (err.status === 401 || err.status === 403);
}

/** Creates the isolated Agent Browser Mode controller for the extension service worker. */
export function createAgentBrowserController(deps: AgentBrowserDeps): AgentBrowserController {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const approvalTimeoutMs = deps.approvalTimeoutMs ?? 90_000;
  const pollIntervalMs = deps.pollIntervalMs ?? 1_500;

  let items = new Map<string, MachineGivenItem<AgentItemValue>>();
  let sessionKeys = new Map<string, SessionKeyHeld>();
  let paused = false;
  let revoked = false;
  let syncedAt: number | null = null;
  let logStream = newId();
  let logSeq = 0;

  const clearMemory = () => {
    items = new Map();
    sessionKeys = new Map();
    syncedAt = null;
  };

  const toItemView = (entry: MachineGivenItem<AgentItemValue>): AgentBrowserItemView => {
    const canFill = entry.grant.uses.includes('fill');
    const standingValue = entry.record && !entry.record.deleted ? entry.record.value : null;
    const username =
      (standingValue?.kind === 'login' ? standingValue.username : null) ||
      entry.delivery.keyId ||
      null;
    const hasTotp =
      standingValue !== null
        ? Boolean(extractAgentField(standingValue, 'totp'))
        : entry.listing.kind === 'login' && canFill;
    return {
      vault: entry.vault,
      item: entry.item,
      title: entry.listing.title || entry.item,
      vaultName: vaultNameFromRef(entry.listing.ref, entry.vault),
      kind: entry.listing.kind ?? 'login',
      username,
      hosts: [...entry.delivery.hosts],
      approval: entry.grant.approval,
      canFill,
      hasTotp,
      expiresAt: entry.grant.expiresAt,
    };
  };

  const buildStatusView = (stored: StoredAgentBrowserMachine): AgentBrowserStatusView => ({
    machineId: stored.machineId,
    confirmed: stored.confirmed,
    code: stored.confirmed ? null : (stored.code ?? null),
    expiresAt: stored.expiresAt,
    paused,
    revoked,
    syncedAt,
    items: [...items.values()]
      .sort((a, b) => (a.listing.title || a.item).localeCompare(b.listing.title || b.item))
      .map(toItemView),
  });

  const emitAudit = async (identity: MachineIdentity, body: Record<string, unknown>): Promise<void> => {
    try {
      const sequence = ++logSeq;
      const entry: MachineLogEntry = {
        stream: logStream,
        at: now(),
        entry: body,
      };
      const batch = await sealMachineLogBatch(identity, [{ sequence, entry }]);
      await sendMachineLogBatch(deps.client(), identity, batch);
    } catch {
      // Best-effort audit delivery — never fail a fill if the log endpoint is temporarily busy.
    }
  };

  const ensureActiveConfirmed = async (): Promise<{
    stored: StoredAgentBrowserMachine;
    identity: MachineIdentity;
  }> => {
    const stored = await deps.storage.loadMachine();
    if (!stored) throw new Error('Agent Mode is not set up in this browser.');
    if (revoked) throw new Error('This browser machine was revoked or paused. Reconnect or ask the owner to resume it.');
    if (!stored.confirmed) {
      throw new Error('This browser is still waiting to be confirmed in Passhold.');
    }
    if (stored.expiresAt > 0 && stored.expiresAt <= now()) {
      throw new Error('This machine’s access has expired. Renew it in Passhold.');
    }
    const identity = await identityOf(stored);
    return { stored, identity };
  };

  const waitForApproval = async (
    identity: MachineIdentity,
    stored: StoredAgentBrowserMachine,
    ask: MachineAsk,
  ): Promise<Extract<MachineRelease, { status: 'answered' }>> => {
    const client = deps.client();
    const marks = await deps.storage.loadMarks();
    await sendMachineAsk(client, identity, ask);
    const deadline = now() + approvalTimeoutMs;
    while (true) {
      const res = await consumeMachineRelease(client, identity, ask, {
        machineExpiresAt: stored.expiresAt,
        marks,
        now: now(),
      });
      if (res.status === 'answered') {
        return res;
      }
      if (now() >= deadline) {
        throw new Error('Timed out waiting for approval in Passhold.');
      }
      await sleep(pollIntervalMs);
    }
  };

  const obtainFieldValue = async (
    identity: MachineIdentity,
    stored: StoredAgentBrowserMachine,
    entry: MachineGivenItem<AgentItemValue>,
    field: 'password' | 'totp',
    operation: MachineOperation,
    reason: string,
  ): Promise<{ value: string; username: string; mode: 'standing' | 'session' | 'once' }> => {
    const t = now();
    const title = entry.listing.title || entry.item;
    if (!entry.grant.uses.includes('fill')) {
      throw new Error(`Item "${title}" is not granted for browser fill.`);
    }
    if (entry.grant.expiresAt !== null && entry.grant.expiresAt <= t) {
      throw new Error(`Grant for "${title}" has expired.`);
    }

    if (entry.grant.approval === 'standing') {
      const standingValue = entry.record && !entry.record.deleted ? entry.record.value : null;
      if (!standingValue) {
        throw new Error(`No standing value available for "${title}". Try refreshing.`);
      }
      const fieldValue = extractAgentField(standingValue, field);
      if (!fieldValue) {
        throw new Error(field === 'totp' ? `No 2FA code is stored on "${title}".` : `Item "${title}" does not hold a password.`);
      }
      const username = (standingValue.kind === 'login' ? standingValue.username : '') || entry.delivery.keyId || '';
      return { value: fieldValue, username, mode: 'standing' };
    }

    const sessionKeyId = itemKey(entry.vault, entry.item);
    if (entry.grant.approval === 'session') {
      const held = sessionKeys.get(sessionKeyId);
      if (held && held.until > t && held.version === entry.version && entry.record) {
        const opened = await openGivenRecord<AgentItemValue>(identity.credentials.accountId, entry, held.key);
        const fieldValue = opened ? extractAgentField(opened, field) : null;
        if (!fieldValue) {
          throw new Error(field === 'totp' ? `No 2FA code is stored on "${title}".` : `Item "${title}" does not hold a password.`);
        }
        const username = (opened?.kind === 'login' ? opened.username : '') || entry.delivery.keyId || '';
        return { value: fieldValue, username, mode: 'session' };
      }
      sessionKeys.delete(sessionKeyId);
    }

    const ask = await prepareMachineUse(identity, entry, { field, operation, reason }, t);
    const answered = await waitForApproval(identity, stored, ask);
    if (answered.outcome !== 'allow') {
      throw new Error(`Request for "${title}" was denied.`);
    }
    if (answered.release === 'once') {
      const username = entry.delivery.keyId || '';
      return { value: answered.value, username, mode: 'once' };
    }
    if (answered.release === 'session') {
      if (!entry.record) {
        throw new Error(`Missing sealed record for session grant on "${title}".`);
      }
      const until = answered.until ?? t + (entry.grant.session ?? 15 * 60_000);
      sessionKeys.set(sessionKeyId, { key: answered.key, until, version: entry.version });
      const opened = await openGivenRecord<AgentItemValue>(identity.credentials.accountId, entry, answered.key);
      const fieldValue = opened ? extractAgentField(opened, field) : null;
      if (!fieldValue) {
        throw new Error(field === 'totp' ? `No 2FA code is stored on "${title}".` : `Item "${title}" does not hold a password.`);
      }
      const username = (opened?.kind === 'login' ? opened.username : '') || entry.delivery.keyId || '';
      return { value: fieldValue, username, mode: 'session' };
    }
    throw new Error(`Unexpected approval response for "${title}".`);
  };

  const syncInternal = async (): Promise<AgentBrowserStatusView> => {
    let stored = await deps.storage.loadMachine();
    if (!stored) throw new Error('Agent Mode is not set up in this browser.');

    const client = deps.client();
    let identity = await identityOf(stored);

    if (!stored.confirmed) {
      const pending: PendingMachine = {
        accountId: stored.accountId,
        machineId: stored.machineId,
        invitationId: stored.invitationId,
        key: identity.key,
        credential: stored.credential,
        authority: stored.authority,
        code: stored.code ?? '',
      };
      try {
        const check = await machineEnrollmentStatus(client, pending, now());
        if (!check.confirmed) {
          return buildStatusView(stored);
        }
        stored = {
          ...stored,
          confirmed: true,
          expiresAt: check.expiresAt,
          code: undefined,
        };
        await deps.storage.saveMachine(stored);
        identity = await identityOf(stored);
        deps.onChanged?.();
      } catch (err) {
        if (isRevocationError(err)) {
          revoked = true;
          clearMemory();
          return buildStatusView(stored);
        }
        throw err;
      }
    }

    try {
      const statusRes = await readMachineStatus(client, identity, stored.invitationId, now());
      paused = statusRes.status === 'paused';
      revoked = false;
      if (statusRes.expiresAt !== stored.expiresAt) {
        stored = { ...stored, expiresAt: statusRes.expiresAt };
        await deps.storage.saveMachine(stored);
      }
      if (paused) {
        clearMemory();
        return buildStatusView(stored);
      }
    } catch (err) {
      if (isRevocationError(err)) {
        revoked = true;
        paused = true;
        clearMemory();
        return buildStatusView(stored);
      }
      throw err;
    }

    const storedMarks = await deps.storage.loadMarks();
    // On a cold service-worker start (`syncedAt === null`), pull from `rev: 0`
    // while keeping every per-item anti-rollback mark and epoch check intact so
    // no plaintext ever needs to be written to disk.
    const pullMarks: MachineMarks | null =
      syncedAt === null && storedMarks ? { ...storedMarks, rev: 0 } : storedMarks;

    try {
      const pulled = await pullMachine<AgentItemValue>(client, identity, pullMarks, now());
      const nextItems = new Map<string, MachineGivenItem<AgentItemValue>>();
      if (syncedAt !== null) {
        for (const [k, existing] of items) nextItems.set(k, existing);
      }
      for (const w of pulled.withdrawn) {
        const k = itemKey(w.vault, w.item);
        nextItems.delete(k);
        sessionKeys.delete(k);
      }
      for (const g of pulled.given) {
        const k = itemKey(g.vault, g.item);
        if (g.record?.deleted) {
          nextItems.delete(k);
          sessionKeys.delete(k);
          continue;
        }
        nextItems.set(k, g);
      }
      items = nextItems;
      syncedAt = now();
      await deps.storage.saveMarks(pulled.marks);
      return buildStatusView(stored);
    } catch (err) {
      if (isRevocationError(err)) {
        revoked = true;
        paused = true;
        clearMemory();
        return buildStatusView(stored);
      }
      throw err;
    }
  };

  return {
    async isActive() {
      return (await deps.storage.loadMachine()) !== null;
    },

    async status() {
      const stored = await deps.storage.loadMachine();
      if (!stored) return null;
      return buildStatusView(stored);
    },

    async enroll(rawInput: string) {
      if (await deps.hasPersonalVault()) {
        throw new Error('Cannot enable Agent Mode in a browser that holds a personal Passhold vault. Use a separate browser profile.');
      }
      const parsedInput = parseAgentBrowserInput(rawInput);
      if (!parsedInput) {
        throw new Error('Paste a valid Passhold machine invitation (phi_...) or machine token (pht_...).');
      }

      clearMemory();
      paused = false;
      revoked = false;
      logStream = newId();
      logSeq = 0;

      if (parsedInput.kind === 'invitation') {
        const pending = await submitMachineEnrollment(deps.client(), parsedInput.value);
        const exported = await exportMemberKey(pending.key);
        const stored: StoredAgentBrowserMachine = {
          version: 1,
          kind: 'enrolled',
          accountId: pending.accountId,
          machineId: pending.machineId,
          invitationId: pending.invitationId,
          privateKey: exported.privateKey,
          publicKey: exported.publicKey,
          credential: pending.credential,
          authority: pending.authority,
          expiresAt: 0,
          confirmed: false,
          code: pending.code,
        };
        await deps.storage.clear();
        await deps.storage.saveMachine(stored);
        deps.onChanged?.();
        return buildStatusView(stored);
      }

      const token = await parseMachineToken(parsedInput.value);
      const exported = await exportMemberKey(token.key);
      const stored: StoredAgentBrowserMachine = {
        version: 1,
        kind: 'token',
        accountId: token.accountId,
        machineId: token.machineId,
        invitationId: token.machineId,
        privateKey: exported.privateKey,
        publicKey: exported.publicKey,
        credential: token.credential,
        authority: token.authority,
        expiresAt: token.expiresAt,
        confirmed: true,
      };
      await deps.storage.clear();
      await deps.storage.saveMachine(stored);
      deps.onChanged?.();
      return syncInternal();
    },

    sync: syncInternal,

    async fill(vault: string, item: string, reason?: string) {
      if (syncedAt === null) {
        await syncInternal();
      }
      const { stored, identity } = await ensureActiveConfirmed();
      if (paused) throw new Error('This browser machine is paused.');

      const entry = items.get(itemKey(vault, item));
      if (!entry) throw new Error('Granted item not found. Try refreshing.');

      const active = await deps.inspectActiveTab();
      if (!active) {
        throw new Error('No active web page tab is ready for filling.');
      }
      const urlCheck = fillUrlAllowed(active.url, active.url, deps.blockedOrigins());
      if (!urlCheck.ok) {
        throw new Error(urlCheck.error);
      }
      const normalized = normalizeRequestUrl(active.url, { allowInsecureLoopback: true });
      if (!hostAllowed(normalized, entry.delivery.hosts)) {
        void emitAudit(identity, {
          kind: 'browser_fill',
          use: 'fill',
          item: `${entry.vault}:${entry.item}`,
          host: normalized.host,
          outcome: 'blocked_host',
        });
        throw new Error(`Active site (${normalized.host}) is not in the allowed hosts for "${entry.listing.title || entry.item}".`);
      }

      const targetUrl = `${normalized.protocol}//${normalized.host}${normalized.pathname}`;
      const operation: MachineOperation = { use: 'fill', url: targetUrl };
      const obtained = await obtainFieldValue(
        identity,
        stored,
        entry,
        'password',
        operation,
        reason?.trim() || `Browser fill on ${normalized.host}`,
      );

      await deps.deliver(active.tabId, active.documentId, {
        origin: urlCheck.origin,
        username: obtained.username,
        password: obtained.value,
      });

      void emitAudit(identity, {
        kind: 'browser_fill',
        use: 'fill',
        item: `${entry.vault}:${entry.item}`,
        host: normalized.host,
        outcome: 'filled',
        mode: obtained.mode,
      });

      return {
        filled: true,
        title: entry.listing.title || entry.item,
        host: normalized.host,
        mode: obtained.mode,
      };
    },

    async totp(vault: string, item: string, reason?: string) {
      if (syncedAt === null) {
        await syncInternal();
      }
      const { stored, identity } = await ensureActiveConfirmed();
      if (paused) throw new Error('This browser machine is paused.');

      const entry = items.get(itemKey(vault, item));
      if (!entry) throw new Error('Granted item not found. Try refreshing.');

      const title = entry.listing.title || entry.item;
      let targetUrl = 'totp://code';
      let hostForLog: string | undefined;

      const active = await deps.inspectActiveTab();
      if (entry.delivery.hosts.length > 0) {
        if (!active) {
          throw new Error(`Open an allowed site (${entry.delivery.hosts.join(', ')}) to generate a 2FA code for "${title}".`);
        }
        const urlCheck = fillUrlAllowed(active.url, active.url, deps.blockedOrigins());
        if (!urlCheck.ok) {
          throw new Error(urlCheck.error);
        }
        const normalized = normalizeRequestUrl(active.url, { allowInsecureLoopback: true });
        if (!hostAllowed(normalized, entry.delivery.hosts)) {
          void emitAudit(identity, {
            kind: 'browser_totp',
            use: 'fill',
            item: `${entry.vault}:${entry.item}`,
            host: normalized.host,
            outcome: 'blocked_host',
          });
          throw new Error(`Active site (${normalized.host}) is not in the allowed hosts for "${title}".`);
        }
        targetUrl = `${normalized.protocol}//${normalized.host}${normalized.pathname}`;
        hostForLog = normalized.host;
      } else if (active) {
        const urlCheck = fillUrlAllowed(active.url, active.url, deps.blockedOrigins());
        if (urlCheck.ok) {
          const normalized = normalizeRequestUrl(active.url, { allowInsecureLoopback: true });
          targetUrl = `${normalized.protocol}//${normalized.host}${normalized.pathname}`;
          hostForLog = normalized.host;
        }
      }

      const operation: MachineOperation = { use: 'fill', url: targetUrl };
      const obtained = await obtainFieldValue(
        identity,
        stored,
        entry,
        'totp',
        operation,
        reason?.trim() || (hostForLog ? `2FA code for ${hostForLog}` : `2FA code for ${title}`),
      );

      const setup = readTotpSetup(obtained.value);
      if (!setup) {
        throw new Error(`Item "${title}" does not hold a valid 2FA setup key.`);
      }
      const nowMs = now();
      const { code, expiresAt } = await totpCode(setup, nowMs);
      const secondsRemaining = Math.max(1, Math.ceil((expiresAt - nowMs) / 1000));

      void emitAudit(identity, {
        kind: 'browser_totp',
        use: 'fill',
        item: `${entry.vault}:${entry.item}`,
        ...(hostForLog ? { host: hostForLog } : {}),
        outcome: 'generated',
        mode: obtained.mode,
      });

      return {
        code,
        digits: setup.digits,
        period: setup.period,
        expiresAt,
        secondsRemaining,
        title,
      };
    },

    async disconnect() {
      clearMemory();
      paused = false;
      revoked = false;
      await deps.storage.clear();
      deps.onChanged?.();
    },
  };
}
