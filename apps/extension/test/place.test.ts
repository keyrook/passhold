/**
 * The settings tab's address for an item the popup sent there (`files=`,
 * `send=`): the item's id and the place its screen showed, read back as they
 * were, so a shared item given the id of one of the vault's own opens as the
 * shared one (ui/place.tsx, `itemAt` in the core).
 */
import { describe, expect, it } from 'vitest';
import { itemAddress, readItemAddress } from '../src/ui/place.js';

describe('an item’s address in the settings tab', () => {
  it('reads back the id and the place it was made with, whatever the ids hold', () => {
    const place = { orgId: 'org@1/x', vaultId: 'vault/2@y' };
    for (const id of ['plain-id', 'with@at', 'with/slash', 'a b%c']) {
      expect(readItemAddress(itemAddress(id, null))).toEqual({ id, place: null });
      expect(readItemAddress(itemAddress(id, place))).toEqual({ id, place });
    }
  });

  it('reads nothing it did not make: never an id alone where a place was named badly', () => {
    for (const bad of ['', 'id@', 'id@org', 'id@org/', 'id@/vault', 'id@org/vault/more', 'id@org/vault@more', '%E0%A4%A@org/vault', 'id@%E0%A4%A/vault']) {
      expect([bad, readItemAddress(bad)]).toEqual([bad, null]);
    }
  });
});
