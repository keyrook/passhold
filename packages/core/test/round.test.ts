/**
 * A round of the vault's own records (account/round.ts), against a server
 * that holds a record the vault's key does not open — sealed under a key the
 * server swapped in, say. "Secure" moves every item under a new key and
 * leaves the old one behind, so it must count such a record however many
 * rounds have gone by since it first failed to open.
 */
import type { AccountKeysResponse, HttpSyncAdapter, ProductKey } from '@keyrook/account';
import { describe, expect, it } from 'vitest';
import { addLogin, drainPreviousRecords, emptyData, generateDataKey, planPush, PRODUCT, recordsKey, syncOwnRecords, type AccountLink, type RemoteRecord, type VaultData, type VaultTurn } from '../src/index.js';

const link: AccountLink = {
  email: 'lan@example.test',
  name: null,
  deviceId: 'here',
  accountId: 'acc',
  productKey: 'k'.repeat(44),
  previousKey: null,
  root: 'root-1',
  keyGeneration: 1,
  rootGeneration: 1,
  sheetVerifiedAt: null,
  tokens: null,
  serverRev: 0,
  epoch: null,
  known: {},
  lastSyncAt: null,
  kit: null,
  pendingStartOver: null,
  removedAt: null,
  provider: null,
  passwordless: false,
  passkey: null,
};

async function sealedUnder(key: CryptoKey, title: string, from: number): Promise<RemoteRecord[]> {
  const data = addLogin(emptyData(), { title, username: 'lan', password: `${title}-Pass-1!`, urls: [`https://${title.toLowerCase()}.example.test/`], notes: '' }).data;
  const { records } = await planPush(data, {}, await recordsKey(key), 'elsewhere');
  return records.map((record, at) => ({ ...record, serverRev: from + at }));
}

describe('a round of the vault’s own records', () => {
  it('counts a record that will not open again only when asked to read from the start, and takes nothing twice', async () => {
    const key = await generateDataKey();
    const other = await generateDataKey();
    const held = [...(await sealedUnder(key, 'Bank', 1)), ...(await sealedUnder(other, 'Shop', 2))];
    const server = {
      pull: async (since: number) => {
        const records = held.filter((record) => record.serverRev > since);
        return { records, serverRev: held.length, hasMore: false, epoch: null };
      },
      push: async () => {
        throw new Error('a read-only round sends nothing');
      },
      accountKeys: async () => ({ box: null, recovery: { wrappedAt: null } }) as unknown as AccountKeysResponse,
    };
    let data: VaultData = { ...emptyData(), account: link };
    const turn: VaultTurn = async (step) => {
      const answer = await step(data);
      if (answer.data) data = answer.data;
      return answer.value;
    };
    const keys = { productKey: key, records: await recordsKey(key), previous: null };
    const round = (fromStart = false) => syncOwnRecords(server, turn, keys, data.account!, { readOnly: true, fromStart });

    expect(await round()).toMatchObject({ skipped: 1 });
    expect(data.account!.serverRev).toBe(2);
    // From where the last round stopped, the record that failed is behind it: unseen, uncounted.
    expect(await round()).toMatchObject({ skipped: 0 });
    // From the start it is seen again, as often as it is asked; what opened is not taken twice.
    expect(await round(true)).toMatchObject({ skipped: 1 });
    expect(await round(true)).toMatchObject({ skipped: 1 });
    expect(data.items.map((item) => item.title)).toEqual(['Bank']);
    expect(data.account!.serverRev).toBe(2);
  });

  it('marks incomplete when the server resets epoch on the 40th page so the loop ends without hasMore === false', async () => {
    const key = await generateDataKey();
    let calls = 0;
    const server = {
      pull: async () => {
        calls++;
        // First 39 pages say hasMore: true under epoch-1; 40th page changes epoch to epoch-2 (triggering continue and exiting loop).
        return {
          records: [],
          serverRev: calls,
          hasMore: true,
          epoch: calls === 40 ? 'epoch-2' : 'epoch-1',
        };
      },
      push: async () => {
        throw new Error('read-only');
      },
      accountKeys: async () => ({ box: null, recovery: { wrappedAt: null } }) as unknown as AccountKeysResponse,
    };
    let data: VaultData = { ...emptyData(), account: { ...link, epoch: 'epoch-1' } };
    const turn: VaultTurn = async (step) => {
      const answer = await step(data);
      if (answer.data) data = answer.data;
      return answer.value;
    };
    const keys = { productKey: key, records: await recordsKey(key), previous: null };
    const outcome = await syncOwnRecords(server, turn, keys, data.account!, { readOnly: true, fromStart: true });
    expect(calls).toBe(40);
    expect(outcome?.incomplete).toBe(true);
  });

  it('never drops previousKey after an incomplete writable sync round', async () => {
    const key = await generateDataKey();
    const prev = await generateDataKey();
    const server = {
      pull: async (since: number) => ({ records: [], serverRev: since + 1, hasMore: true, epoch: 'epoch-1' }),
      push: async () => ({ accepted: [], conflicts: [], serverRev: 40 }),
      accountKeys: async () => ({ box: null, recovery: { wrappedAt: null } }) as unknown as AccountKeysResponse,
    };
    const prevRaw = 'p'.repeat(44);
    let data: VaultData = { ...emptyData(), account: { ...link, previousKey: prevRaw, previousKeyGeneration: 1 } };
    const turn: VaultTurn = async (step) => {
      const answer = await step(data);
      if (answer.data) data = answer.data;
      return answer.value;
    };
    const keys = { productKey: key, records: await recordsKey(key), previous: await recordsKey(prev) };
    const outcome = await syncOwnRecords(server, turn, keys, data.account!, { readOnly: false });
    expect(outcome?.incomplete).toBe(true);
    expect(data.account!.previousKey).toBe(prevRaw);
  });

  it('drainPreviousRecords never calls dropPreviousKey itself and returns drained fromRev/toRev pairs', async () => {
    const prevKey = await generateDataKey();
    const curKey = await generateDataKey();
    const [rec] = await sealedUnder(prevKey, 'Bank', 1);
    let held: RemoteRecord[] = [rec!];
    let dropped = 0;
    const server = {
      pull: async (since: number) => ({
        records: held.filter((entry) => entry.serverRev > since),
        serverRev: held.at(-1)?.serverRev ?? 0,
        hasMore: false,
        epoch: null,
      }),
      push: async (records: RemoteRecord[]) => {
        const nextRev = (held.at(-1)?.serverRev ?? 0) + 1;
        held = records.map((entry, idx) => ({ ...entry, serverRev: nextRev + idx }));
        return { accepted: records.map((entry) => ({ id: entry.id, rev: entry.rev })), conflicts: [], serverRev: held.at(-1)!.serverRev };
      },
      dropPreviousKey: async () => {
        dropped += 1;
      },
    } as unknown as HttpSyncAdapter;
    const productKey: ProductKey = {
      accountId: 'acc',
      product: PRODUCT,
      key: curKey,
      keyGeneration: 2,
      root: 'root-1',
      rootGeneration: 1,
      sheetVerifiedAt: null,
      vouched: true,
    };
    const revs = await drainPreviousRecords(server, productKey, prevKey, 'dev-1');
    expect(dropped).toBe(0);
    expect(revs.get(rec!.id)).toEqual({ fromRev: 1, toRev: 2 });
  });

  it('drainPreviousRecords records only accepted revisions, never conflicts written concurrently by another device', async () => {
    const prevKey = await generateDataKey();
    const curKey = await generateDataKey();
    const [bank] = await sealedUnder(prevKey, 'Bank', 1);
    const [mail] = await sealedUnder(prevKey, 'Mail', 2);
    // Another device already wrote Mail at rev 2 under curKey concurrently!
    const mailConcurrentData = addLogin(emptyData(), { title: 'Mail-From-Other', username: 'lan', password: 'Other-Pass-9!', urls: ['https://mail.example.test/'], notes: '' }).data;
    const mailWithSameId = { ...mailConcurrentData, items: [{ ...mailConcurrentData.items[0]!, id: mail!.id }] };
    const [mailFromOther] = (await planPush(mailWithSameId, { [mail!.id]: { rev: 1, sig: 'x' } }, await recordsKey(curKey), 'other-dev')).records;

    let held: RemoteRecord[] = [bank!, mail!];
    const server = {
      pull: async (since: number) => ({
        records: held.filter((entry) => entry.serverRev > since),
        serverRev: held.at(-1)?.serverRev ?? 0,
        hasMore: false,
        epoch: null,
      }),
      push: async (records: RemoteRecord[]) => {
        const nextRev = (held.at(-1)?.serverRev ?? 0) + 1;
        const accepted: { id: string; rev: number }[] = [];
        const conflicts: RemoteRecord[] = [];
        const nextHeld: RemoteRecord[] = [];
        let cursor = nextRev;
        for (const rec of records) {
          if (rec.id === mail!.id) {
            const winning = { ...mailFromOther!, serverRev: cursor++ };
            conflicts.push(winning);
            nextHeld.push(winning);
          } else {
            accepted.push({ id: rec.id, rev: rec.rev });
            nextHeld.push({ ...rec, serverRev: cursor++ });
          }
        }
        held = nextHeld;
        return { accepted, conflicts, serverRev: cursor - 1 };
      },
    } as unknown as HttpSyncAdapter;

    const productKey: ProductKey = {
      accountId: 'acc',
      product: PRODUCT,
      key: curKey,
      keyGeneration: 2,
      root: 'root-1',
      rootGeneration: 1,
      sheetVerifiedAt: null,
      vouched: true,
    };
    const revs = await drainPreviousRecords(server, productKey, prevKey, 'dev-1');
    expect(revs.get(bank!.id)).toEqual({ fromRev: 1, toRev: 2 });
    expect(revs.has(mail!.id)).toBe(false);
  });
});
