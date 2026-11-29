import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  approveMachineUse,
  beginMachineEnrollment,
  confirmMachineEnrollment,
  createAccount,
  createAgentVault,
  createMachineToken,
  denyMachineUse,
  finishMachineRekey,
  giveMachineItems,
  HttpSyncAdapter,
  MachineClient,
  namedClient,
  openAgents,
  passwordKeys,
  putAgentItem,
  reviewMachineEnrollment,
  reviewMachineRequests,
  startRegistration,
  stopAllMachines,
  syncAgentVault,
  turnOnAgents,
  type Fetcher,
  type MachineMarks,
  type Tokens,
} from '@keyrook/account';
import {
  describeAgentItem,
  extractAgentField,
  readTotpSetup,
  totpCode,
  type AgentLoginValue,
} from '@passhold/core';
import {
  createAgentBrowserController,
  parseAgentBrowserInput,
  type AgentBrowserStorage,
  type StoredAgentBrowserMachine,
} from '../src/background/agentBrowser.js';

const KIT = resolve(import.meta.dirname, '../../../vendor/keyrook-account-kit/server-kit.mjs');
const ORIGIN = 'chrome-extension://passholdagentbrowsertestaaaaaaaa';
const PASSWORD = 'Correct-Horse-Battery-9!';
const BLOCKED = ['https://account.keyrook.com', 'https://vault.keyrook.com', 'https://api.keyrook.com'];
const TOTP_SEED = 'JBSWY3DPEHPK3PXP';
const TOTP_URI = `otpauth://totp/Sandbox:bot%40example.com?secret=${TOTP_SEED}&issuer=Sandbox`;

function memoryStorage(): AgentBrowserStorage & {
  dump: () => { machine: StoredAgentBrowserMachine | null; marks: MachineMarks | null };
} {
  let machine: StoredAgentBrowserMachine | null = null;
  let marks: MachineMarks | null = null;
  return {
    async loadMachine() {
      return machine ? structuredClone(machine) : null;
    },
    async saveMachine(next) {
      machine = structuredClone(next);
    },
    async loadMarks() {
      return marks ? structuredClone(marks) : null;
    },
    async saveMarks(next) {
      marks = structuredClone(next);
    },
    async clear() {
      machine = null;
      marks = null;
    },
    dump() {
      return { machine, marks };
    },
  };
}

describe('Agent Browser Mode input parsing and vault isolation', () => {
  it('parses invitations, raw tokens, and env-prefixed tokens while rejecting malformed inputs', () => {
    expect(parseAgentBrowserInput('  phi_abc123  ')).toEqual({ kind: 'invitation', value: 'phi_abc123' });
    expect(parseAgentBrowserInput('pht_xyz789')).toEqual({ kind: 'token', value: 'pht_xyz789' });
    expect(parseAgentBrowserInput('PASSHOLD_MACHINE_TOKEN="pht_xyz789"')).toEqual({ kind: 'token', value: 'pht_xyz789' });
    expect(parseAgentBrowserInput("passhold_machine_token='pht_xyz789'")).toEqual({ kind: 'token', value: 'pht_xyz789' });
    expect(parseAgentBrowserInput('')).toBeNull();
    expect(parseAgentBrowserInput('not-a-token')).toBeNull();
    expect(parseAgentBrowserInput('https://example.com')).toBeNull();
  });

  it('refuses to enroll Agent Mode if a personal vault already exists in this browser profile', async () => {
    const storage = memoryStorage();
    let networkCalled = false;
    const ctrl = createAgentBrowserController({
      storage,
      client: () =>
        ({
          enroll: async () => {
            networkCalled = true;
            throw new Error('should not call network');
          },
        }) as unknown as MachineClient,
      hasPersonalVault: async () => true,
      blockedOrigins: () => BLOCKED,
      inspectActiveTab: async () => null,
      deliver: async () => undefined,
    });

    await expect(ctrl.enroll('phi_fake')).rejects.toThrow(/personal Passhold vault/i);
    expect(networkCalled).toBe(false);
    expect(await ctrl.isActive()).toBe(false);
    expect(await ctrl.status()).toBeNull();
  });
});

describe.skipIf(!existsSync(KIT))('Agent Browser Mode end-to-end cryptographic & adversarial security', () => {
  it('enrolls via invitation & token, isolates secrets from UI/disk, enforces host/origin guards, supports standing & each approval for fill + 2FA, survives cold start, and wipes on pause/disconnect', async () => {
    const kit = (await import(/* @vite-ignore */ KIT)) as {
      startServer(options: Record<string, unknown>): Promise<{
        fetcher: Fetcher;
        fetcherFrom(origin: string): Fetcher;
        codeFor(email: string): string | undefined;
        close(): Promise<void>;
      }>;
    };
    const running = await kit.startServer({ products: { passhold: [ORIGIN] }, agents: true, personalPlan: 'paid' });

    try {
      const fetcher = namedClient(running.fetcherFrom(ORIGIN), 'passhold/0.7.0');
      const email = 'agent-browser-mode@example.test';
      await startRegistration('', email, fetcher);
      const code = running.codeFor(email)!;
      const made = await createAccount(
        { baseUrl: '', fetcher },
        { email, code, password: PASSWORD, product: 'passhold', deviceId: 'owner-dev', deviceName: 'Owner Browser' },
      );
      let tokens: Tokens | null = { accessToken: made.session.accessToken, refreshToken: made.session.refreshToken };
      const api = new HttpSyncAdapter({
        baseUrl: '',
        fetcher,
        tokens: { get: async () => tokens, set: async (t) => void (tokens = t), clear: async () => void (tokens = null) },
      });
      const pk = made.productKey;
      const proof = { authHash: (await passwordKeys({ baseUrl: '', fetcher }, email, PASSWORD)).keys.authHash };

      // Owner turns on agents and creates an isolated agent vault with two logins.
      let trusted = await turnOnAgents(api, pk);
      const openedVault = await createAgentVault(api, trusted, pk, 'Browser Agents');
      trusted = await openAgents(api, pk, openedVault.checkpoint);

      const standingLogin: AgentLoginValue = {
        kind: 'login',
        title: 'GitHub Sandbox',
        username: 'sandbox-bot@example.com',
        password: 'Standing-Login-Secret-99!',
        urls: ['https://github.com/login'],
        totp: TOTP_URI,
        notes: '',
      };
      const eachLogin: AgentLoginValue = {
        kind: 'login',
        title: 'Prod Admin',
        username: 'ops@example.com',
        password: 'Each-Approval-Secret-77!',
        urls: ['https://admin.example.com/signin'],
        totp: TOTP_SEED,
        notes: '',
      };
      const put1 = await putAgentItem(api, trusted, pk, openedVault.vault, null, standingLogin);
      const put2 = await putAgentItem(api, trusted, pk, openedVault.vault, null, eachLogin);

      // 1. Invitation enrollment flow.
      const invite = await beginMachineEnrollment(api, trusted, pk.accountId);
      const storage = memoryStorage();
      let activeTab: { tabId: number; url: string; documentId: string } | null = null;
      const delivered: { tabId: number; documentId: string; origin: string; username: string; password: string }[] = [];

      const machineClient = () => new MachineClient({ baseUrl: '', fetcher: namedClient(running.fetcher, 'passhold/0.7.0') });
      const makeController = (fixedNow?: () => number) =>
        createAgentBrowserController({
          storage,
          client: machineClient,
          hasPersonalVault: async () => false,
          blockedOrigins: () => BLOCKED,
          inspectActiveTab: async () => activeTab,
          deliver: async (tabId, documentId, payload) => {
            delivered.push({ tabId, documentId, ...payload });
          },
          now: fixedNow,
          pollIntervalMs: 30,
          approvalTimeoutMs: 5_000,
        });

      const browserAgent = makeController();
      const pendingStatus = await browserAgent.enroll(invite.text);
      expect(pendingStatus.confirmed).toBe(false);
      expect(pendingStatus.code).toBeTruthy();
      expect(pendingStatus.items).toEqual([]);

      // While unconfirmed, fill must refuse.
      await expect(browserAgent.fill(openedVault.vault.id, put1.item.item)).rejects.toThrow(/waiting to be confirmed/i);

      // Owner reviews and confirms matching confirmation code.
      const candidate = await reviewMachineEnrollment(api, trusted, pk.accountId, invite.invitationId);
      expect(candidate).not.toBeNull();
      expect(candidate!.code).toBe(pendingStatus.code);
      const confirmCp = await confirmMachineEnrollment(api, trusted, pk, candidate!, {
        name: 'Agent Chrome Profile',
        proof,
      });
      trusted = await openAgents(api, pk, confirmCp);

      // Owner grants login-standing (standing) and login-each (each) with `fill`.
      const d1 = describeAgentItem(put1.item, openedVault.vault.name);
      const d2 = describeAgentItem(put2.item, openedVault.vault.name);
      const granted = await giveMachineItems(api, trusted, pk, pendingStatus.machineId, [
        {
          vault: openedVault.vault,
          item: put1.item,
          uses: ['fill'],
          approval: 'standing',
          listing: d1.listing,
          delivery: d1.delivery,
        },
        {
          vault: openedVault.vault,
          item: put2.item,
          uses: ['fill'],
          approval: 'each',
          listing: d2.listing,
          delivery: d2.delivery,
        },
      ]);
      trusted = await openAgents(api, pk, granted.checkpoint);

      // Agent browser syncs -> confirmed, 2 items, ZERO plaintext secrets in view OR on disk!
      const synced = await browserAgent.sync();
      expect(synced.confirmed).toBe(true);
      expect(synced.code).toBeNull();
      expect(synced.items).toHaveLength(2);
      const serializedView = JSON.stringify(synced);
      const serializedDisk = JSON.stringify(storage.dump());
      for (const secret of [standingLogin.password, eachLogin.password, TOTP_SEED, 'otpauth://']) {
        expect(serializedView).not.toContain(secret);
        expect(serializedDisk).not.toContain(secret);
      }

      // 2. Adversarial origin & host checks on fill() and totp().
      activeTab = { tabId: 10, url: 'https://evil.example/login', documentId: 'doc-evil' };
      await expect(browserAgent.fill(openedVault.vault.id, put1.item.item)).rejects.toThrow(/allowed hosts/i);
      await expect(browserAgent.totp(openedVault.vault.id, put1.item.item)).rejects.toThrow(/allowed hosts/i);
      expect(delivered).toHaveLength(0);

      activeTab = { tabId: 11, url: 'https://account.keyrook.com/login', documentId: 'doc-kr' };
      await expect(browserAgent.fill(openedVault.vault.id, put1.item.item)).rejects.toThrow(/protected Keyrook/i);
      await expect(browserAgent.totp(openedVault.vault.id, put1.item.item)).rejects.toThrow(/protected Keyrook/i);

      activeTab = { tabId: 12, url: 'http://github.com/login', documentId: 'doc-http' };
      await expect(browserAgent.fill(openedVault.vault.id, put1.item.item)).rejects.toThrow(/non-HTTPS/i);
      expect(delivered).toHaveLength(0);

      // 3. Valid standing fill + 2FA code on allowed HTTPS origin (simulating MV3 cold restart!).
      const fixedNow = Math.floor(Date.now() / 30_000) * 30_000 + 10_000;
      const standingCtrl = makeController(() => fixedNow);
      activeTab = { tabId: 13, url: 'https://github.com/login', documentId: 'doc-gh' };
      const fillRes = await standingCtrl.fill(openedVault.vault.id, put1.item.item);
      expect(fillRes).toEqual({ filled: true, title: 'GitHub Sandbox', host: 'github.com', mode: 'standing' });
      expect(delivered).toEqual([
        {
          tabId: 13,
          documentId: 'doc-gh',
          origin: 'https://github.com',
          username: 'sandbox-bot@example.com',
          password: 'Standing-Login-Secret-99!',
        },
      ]);

      const totpRes = await standingCtrl.totp(openedVault.vault.id, put1.item.item);
      const expectedTotp = await totpCode(readTotpSetup(TOTP_URI)!, fixedNow);
      expect(totpRes.code).toBe(expectedTotp.code);
      expect(totpRes.secondsRemaining).toBe(20);
      expect(JSON.stringify(totpRes)).not.toContain(TOTP_SEED);

      // 4. Per-use (`each`) human approval flow for fill + 2FA + denial.
      activeTab = { tabId: 14, url: 'https://admin.example.com/signin', documentId: 'doc-admin' };
      const approveNext = async (expectedField: string, allow: boolean) => {
        for (let i = 0; i < 60; i++) {
          const reviewed = await reviewMachineRequests(api, trusted, pk);
          const req = reviewed.requests.find((r) => r.request.request.kind === 'use' && r.request.request.field === expectedField);
          if (req && req.request.request.kind === 'use') {
            if (allow) {
              const value = extractAgentField(eachLogin, req.request.request.field)!;
              const approved = await approveMachineUse(api, trusted, pk, req, { kind: 'once', value }, { deviceId: 'owner-dev', remember: () => undefined });
              trusted = await openAgents(api, pk, approved.checkpoint);
            } else {
              await denyMachineUse(api, trusted, pk, req, 'owner-dev');
            }
            return;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error(`Timed out waiting for pending ${expectedField} request`);
      };

      const [eachFill] = await Promise.all([
        standingCtrl.fill(openedVault.vault.id, put2.item.item),
        approveNext('password', true),
      ]);
      expect(eachFill).toEqual({ filled: true, title: 'Prod Admin', host: 'admin.example.com', mode: 'once' });
      expect(delivered[1]).toEqual({
        tabId: 14,
        documentId: 'doc-admin',
        origin: 'https://admin.example.com',
        username: 'ops@example.com',
        password: 'Each-Approval-Secret-77!',
      });

      const [eachTotp] = await Promise.all([
        standingCtrl.totp(openedVault.vault.id, put2.item.item),
        approveNext('totp', true),
      ]);
      expect(eachTotp.code).toBe(expectedTotp.code);

      await expect(
        Promise.all([
          standingCtrl.fill(openedVault.vault.id, put2.item.item),
          approveNext('password', false),
        ]),
      ).rejects.toThrow(/denied/i);
      expect(delivered).toHaveLength(2);

      // 5. Emergency stopAll pauses the browser machine immediately and wipes in-memory grants.
      const stopped = await stopAllMachines(api, trusted, pk, proof);
      trusted = await openAgents(api, pk, stopped.checkpoint);
      const pausedView = await standingCtrl.sync();
      expect(pausedView.paused).toBe(true);
      expect(pausedView.items).toEqual([]);
      await expect(standingCtrl.fill(openedVault.vault.id, put1.item.item)).rejects.toThrow(/paused|revoked/i);

      // 6. Disconnect wipes local keys & marks cleanly.
      await standingCtrl.disconnect();
      expect(await standingCtrl.isActive()).toBe(false);
      expect(await standingCtrl.status()).toBeNull();
      expect(storage.dump()).toEqual({ machine: null, marks: null });

      // 7. Enrollment via machine token (`pht_...`) works directly without confirmation step.
      const rekeyed = await finishMachineRekey(api, trusted, pk, (entry) => describeAgentItem(entry, openedVault.vault.name));
      trusted = await openAgents(api, pk, rekeyed.checkpoint);
      const syncedVault = await syncAgentVault(api, trusted, pk, openedVault.vault);
      const freshItem1 = syncedVault.items.find((i) => i.item === put1.item.item)!;
      const createdToken = await createMachineToken(api, trusted, pk, {
        name: 'Cloud VM Browser',
        proof,
      });
      trusted = await openAgents(api, pk, createdToken.checkpoint);
      const tokGranted = await giveMachineItems(api, trusted, pk, createdToken.machineId, [
        {
          vault: openedVault.vault,
          item: freshItem1,
          uses: ['fill'],
          approval: 'standing',
          listing: d1.listing,
          delivery: d1.delivery,
        },
      ]);
      trusted = await openAgents(api, pk, tokGranted.checkpoint);

      const tokenCtrl = makeController();
      const tokenStatus = await tokenCtrl.enroll(createdToken.token);
      expect(tokenStatus.confirmed).toBe(true);
      expect(tokenStatus.items).toHaveLength(1);
      expect(tokenStatus.items[0]!.title).toBe('GitHub Sandbox');
    } finally {
      await running.close();
    }
  }, 30_000);
});
