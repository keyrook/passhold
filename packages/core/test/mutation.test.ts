/**
 * A change a page describes, applied as the extension's service worker and
 * the web vault's worker both apply it (vault/mutation.ts): whatever a page
 * sends, a shared vault this account may only view takes no change, a plan
 * without versions restores none, and a page is handed no key it has no use for.
 */
import { describe, expect, it } from 'vitest';
import {
  addLogin,
  addWalletItem,
  anyItem,
  blankApiKey,
  applyMutation,
  HIDDEN,
  hiddenValue,
  hideSecrets,
  updateLogin,
  createPasskey,
  emptyData,
  forEditing,
  fileAt,
  itemAt,
  liveItemAt,
  liveLoginAt,
  readPlace,
  isPassholdError,
  pageView,
  savePasskey,
  type FamilyLink,
  type FamilyVault,
  type ItemMutation,
  type Mutation,
  type VaultData,
} from '../src/index.js';

const place = { orgId: 'family-1', vaultId: 'collection-1' };
const draft = { title: 'Shared', username: 'alice', password: 'Shared-Pass-123!', urls: ['https://shared.test'], notes: '' };

function withShared(viewOnly: boolean, role: FamilyLink['role'] = 'owner'): VaultData {
  const inside = addLogin({ items: [], wallet: [] }, draft).data;
  const vault: FamilyVault = { id: place.vaultId, name: 'Family', generation: 1, keyDue: false, viewOnly, items: inside.items, wallet: [], known: {} };
  const family: FamilyLink = { orgId: place.orgId, name: 'Home', role, members: [], pin: null, keyChanged: [], left: [], state: { kind: 'open' }, rotationDue: false, serverRev: 0, epoch: null, vaults: [vault] };
  return { ...addLogin(emptyData(), { ...draft, title: 'Mine' }).data, families: [family] };
}

const code = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return isPassholdError(error) ? error.code : String(error);
  }
  return null;
};

describe('a change described by a page', () => {
  it('is refused, every kind of it, in a shared vault this account may only view — even by its family’s organiser', () => {
    const data = withShared(true);
    const shared = data.families[0]!.vaults[0]!.items[0]!;
    const mine = data.items[0]!;
    const changes: ItemMutation[] = [
      { op: 'login/add', draft },
      { op: 'login/update', id: shared.id, draft: { ...draft, password: 'Changed-Pass-456!' } },
      { op: 'login/favorite', id: shared.id, favorite: true },
      { op: 'login/trash', id: shared.id },
      { op: 'login/restore', id: shared.id },
      { op: 'login/purge', id: shared.id },
      { op: 'login/restoreVersion', id: shared.id, savedAt: 1 },
      { op: 'wallet/add', draft: { kind: 'note', title: 'n', text: 't' } },
      { op: 'file/detach', id: shared.id, fileId: 'f' },
      { op: 'trash/empty' },
    ];
    for (const change of changes) expect([change.op, code(() => applyMutation(data, { op: 'family/change', place, change }, 'family-premium'))]).toEqual([change.op, 'viewOnly']);
    // Nor is anything of the vault's own moved into it.
    expect(code(() => applyMutation(data, { op: 'family/move', id: mine.id, place }, 'family-premium'))).toBe('viewOnly');
    // Where it may be changed, the same changes go through.
    const editable = withShared(false);
    const next = applyMutation(editable, { op: 'family/change', place, change: { op: 'login/trash', id: editable.families[0]!.vaults[0]!.items[0]!.id } }, 'family');
    expect(next.families[0]!.vaults[0]!.items[0]!.deletedAt).not.toBeNull();
  });

  it('restores no version on a plan that keeps none, and destroys nothing in a shared vault but by its organiser', () => {
    const data = withShared(false, 'member');
    const id = data.items[0]!.id;
    expect(code(() => applyMutation(data, { op: 'login/restoreVersion', id, savedAt: 1 }, 'personal'))).toBe('notOnPlan');
    expect(code(() => applyMutation(data, { op: 'family/change', place, change: { op: 'file/detach', id: data.families[0]!.vaults[0]!.items[0]!.id, fileId: 'f' } }, 'family'))).toBe('familyOrganiserOnly');
  });

  it('hands a page no passkey’s private key, no file’s key, and nothing of the account’s', async () => {
    const { passkey } = await createPasskey({ rpId: 'example.com', rpName: 'Example', userHandle: 'dXNlcg', userName: 'alice', userDisplayName: 'Alice' });
    let data = savePasskey(addLogin(emptyData(), draft).data, 'https://example.com', passkey).data;
    data = addWalletItem(data, { kind: 'note', title: 'n', text: 't' }).data;
    const handed = pageView({ ...data, recoveryKey: 'the-recovery-key', families: withShared(false).families });
    const text = JSON.stringify(handed);
    expect(text).not.toContain(passkey.privateKey);
    expect(text).not.toContain('the-recovery-key');
    expect(handed.account).toBeNull();
    expect(handed.families[0]!.pin).toBeNull();
  });
});

describe('the vault as the web vault’s screens hold it', () => {
  it('holds no hidden value until it is asked for, and hands back each one asked for, from the item alone', () => {
    const secrets = ['first-Pass-1!', 'second-Pass-2!', 'the-pin-4321', '4111111111111111', '737', '-----BEGIN OPENSSH PRIVATE KEY-----x'];
    let data = addLogin(emptyData(), { title: 'Bank', username: 'alice', password: secrets[0]!, urls: [], notes: '', fields: [{ name: 'PIN', value: secrets[2]!, hidden: true }, { name: 'Branch', value: 'Main', hidden: false }] }).data;
    const login = data.items[0]!;
    data = updateLogin(data, login.id, { title: 'Bank', username: 'alice', password: secrets[1]!, urls: [], notes: '', fields: login.fields }, Date.now(), { versions: true });
    data = addWalletItem(data, { kind: 'card', title: 'Visa', holder: 'Alice', number: secrets[3]!, expMonth: 1, expYear: 2031, code: secrets[4]!, notes: '' }).data;
    data = addWalletItem(data, { kind: 'ssh', title: 'Deploy', privateKey: secrets[5]!, publicKey: 'ssh-ed25519 AAAA', fingerprint: 'SHA256:x', notes: '' }).data;
    const held = hideSecrets(pageView(data));
    const text = JSON.stringify(held);
    for (const secret of secrets) expect([secret, text.includes(secret)]).toEqual([secret, false]);
    // What is plainly not a secret stays in sight: the username, a visible field, a card's network digits and last four.
    expect(held.items[0]).toMatchObject({ username: 'alice', password: HIDDEN });
    expect(held.items[0]!.fields.map((field) => field.value)).toEqual([HIDDEN, 'Main']);
    expect(held.wallet[0]).toMatchObject({ number: '411111••••••1111', code: HIDDEN });
    const id = held.items[0]!.id;
    const card = held.wallet[0]!.id;
    const whole = (target: string) => anyItem(data, target)!;
    expect(hiddenValue(whole(id), { kind: 'password' })).toBe(secrets[1]);
    expect(hiddenValue(whole(id), { kind: 'history', index: 0 })).toBe(secrets[0]);
    expect(hiddenValue(whole(id), { kind: 'field', index: 0 })).toBe(secrets[2]);
    // A field in sight is no secret to ask for, nor a value an item does not have.
    expect(hiddenValue(whole(id), { kind: 'field', index: 1 })).toBeNull();
    expect(hiddenValue(whole(id), { kind: 'number' })).toBeNull();
    expect(hiddenValue(whole(card), { kind: 'number' })).toBe(secrets[3]);
    expect(hiddenValue(whole(card), { kind: 'code' })).toBe(secrets[4]);
    expect(hiddenValue(whole(data.wallet[1]!.id), { kind: 'privateKey' })).toBe(secrets[5]);
    expect(hiddenValue(whole(id), { kind: 'nothing' } as never)).toBeNull();
  });

  it('holds an API key and the keys it replaced as it holds a password, its last four in sight to tell two apart', () => {
    // Short of a real key's length, so that no secret scanner takes these for one.
    const first = 'sk_live_FIRSTkeyFIRST1234';
    const second = 'sk_live_SECONDkeySECOND5678';
    let data = addWalletItem(emptyData(), { ...blankApiKey(), title: 'Payments', key: first }).data;
    const id = data.wallet[0]!.id;
    data = applyMutation(data, { op: 'wallet/update', id, draft: { ...blankApiKey(), title: 'Payments', key: second } }, 'personal-premium');
    const held = hideSecrets(pageView(data));
    const text = JSON.stringify(held);
    expect([text.includes(first), text.includes(second)]).toEqual([false, false]);
    expect((held.wallet[0] as { key: string }).key.endsWith('5678')).toBe(true);
    expect(hiddenValue(anyItem(data, id)!, { kind: 'key' })).toBe(second);
    expect(hiddenValue(anyItem(data, id)!, { kind: 'history', index: 0 })).toBe(first);
    expect(hiddenValue(anyItem(data, id)!, { kind: 'password' })).toBeNull();
  });
});

describe('an item a page names, in the place it shows', () => {
  /** A login of the vault's own and a shared one under the same id: a member who writes to the shared vault may choose its ids. */
  function collided(): { data: VaultData; id: string } {
    const data = withShared(false, 'member');
    const mine = data.items[0]!;
    const vault = data.families[0]!.vaults[0]!;
    const theirs = { ...vault.items[0]!, id: mine.id, title: 'Shared', password: 'their-Shared-Pass-1!' };
    const families = [{ ...data.families[0]!, vaults: [{ ...vault, items: [theirs] }] }];
    return { data: { ...data, items: [{ ...mine, password: 'my-Own-Pass-2!' }], families }, id: mine.id };
  }

  it('is the shared one where a shared vault is shown, never the vault’s own under the same id', () => {
    const { data, id } = collided();
    expect(itemAt(data, place, id)).toMatchObject({ title: 'Shared', password: 'their-Shared-Pass-1!' });
    expect(itemAt(data, null, id)).toMatchObject({ title: 'Mine', password: 'my-Own-Pass-2!' });
    // A place that is not there holds nothing: never the vault's own instead.
    expect(itemAt(data, { orgId: place.orgId, vaultId: 'elsewhere' }, id)).toBeUndefined();
    expect(itemAt(data, { orgId: 'another-family', vaultId: place.vaultId }, id)).toBeUndefined();
  });

  it('hands a file’s key, a login for its codes or a Send, only at the place shown: a shared item under the id of one of the vault’s own gets none of its own', () => {
    const { data: held, id } = collided();
    const file = (key: string) => ({ id: 'file-1', key, name: 'deed.txt', type: 'text/plain', size: 10, addedAt: 1 });
    const vault = held.families[0]!.vaults[0]!;
    const data: VaultData = {
      ...held,
      items: [{ ...held.items[0]!, urls: ['https://bank.example.test'], attachments: [file('my-own-file-key')] }],
      families: [{ ...held.families[0]!, vaults: [{ ...vault, items: [{ ...vault.items[0]!, urls: ['https://their.example.test'], attachments: [file('their-file-key')] }] }] }],
    };
    expect(fileAt(data, place, id, 'file-1')?.file.key).toBe('their-file-key');
    expect(fileAt(data, null, id, 'file-1')?.file.key).toBe('my-own-file-key');
    expect(fileAt(data, { orgId: place.orgId, vaultId: 'elsewhere' }, id, 'file-1')).toBeNull();
    expect(liveLoginAt(data, place, id)?.urls).toEqual(['https://their.example.test']);
    expect(liveLoginAt(data, null, id)?.password).toBe('my-Own-Pass-2!');
    expect(liveLoginAt(data, { orgId: 'another-family', vaultId: place.vaultId }, id)).toBeUndefined();
    // One in the trash is not offered either: not the one at the other place in its stead.
    const trashed: VaultData = { ...data, families: [{ ...data.families[0]!, vaults: [{ ...data.families[0]!.vaults[0]!, items: [{ ...data.families[0]!.vaults[0]!.items[0]!, deletedAt: 5 }] }] }] };
    expect(liveLoginAt(trashed, place, id)).toBeUndefined();
    expect(liveItemAt(trashed, place, id)).toBeUndefined();
    expect(liveItemAt(trashed, null, id)?.title).toBe('Mine');
  });

  it('reads a place a page sends only as null or a shared vault’s two ids', () => {
    expect(readPlace(null)).toBeNull();
    expect(readPlace({ orgId: 'o', vaultId: 'v', extra: 1 })).toEqual({ orgId: 'o', vaultId: 'v' });
    for (const bad of [undefined, 'o/v', { orgId: 'o' }, { orgId: 1, vaultId: 'v' }, []]) expect(readPlace(bad)).toBeUndefined();
  });

  it('comes to its edit screen with its own values whole, and without the passwords it replaced or its versions', () => {
    let data = addLogin(emptyData(), { title: 'Bank', username: 'alice', password: 'first-Pass-1!', urls: [], notes: '', fields: [{ name: 'PIN', value: 'pin-4321', hidden: true }] }).data;
    const id = data.items[0]!.id;
    data = updateLogin(data, id, { title: 'Bank', username: 'alice', password: 'second-Pass-2!', urls: [], notes: '', fields: [{ name: 'PIN', value: 'pin-8765', hidden: true }] }, Date.now(), { versions: true });
    data = addWalletItem(data, { ...blankApiKey(), title: 'Payments', key: 'sk_live_FIRSTkeyFIRST1234' }).data;
    const key = data.wallet[0]!.id;
    data = applyMutation(data, { op: 'wallet/update', id: key, draft: { ...blankApiKey(), title: 'Payments', key: 'sk_live_SECONDkeySECOND5678' } }, 'personal-premium');

    const login = forEditing(anyItem(data, id)!) as typeof data.items[number];
    // What is typed over is what the item holds.
    expect(login).toMatchObject({ password: 'second-Pass-2!', fields: [{ name: 'PIN', value: 'pin-8765', hidden: true }] });
    const text = JSON.stringify(login);
    for (const old of ['first-Pass-1!', 'pin-4321']) expect([old, text.includes(old)]).toEqual([old, false]);
    expect(login.history.length).toBeGreaterThan(0);
    expect(login.versions?.length).toBeGreaterThan(0);
    const apiKey = JSON.stringify(forEditing(anyItem(data, key)!));
    expect(apiKey).toContain('sk_live_SECONDkeySECOND5678');
    expect(apiKey).not.toContain('sk_live_FIRSTkeyFIRST1234');
  });
});

// The union a page may send is the core's: the extension's messages name it, never a copy.
const _typed: Mutation = { op: 'trash/empty' };
void _typed;
