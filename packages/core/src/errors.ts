/**
 * Every refusal the core makes, as a code. The core says nothing in English:
 * the extension turns a code into a sentence in the reader's language, and a
 * future app will do the same in its own.
 */
export type ErrorCode =
  | 'wrongPassword'
  | 'passwordTooShort'
  | 'vaultCorrupt'
  | 'vaultTooNew'
  | 'itemNotFound'
  | 'itemInvalid'
  | 'importEmpty'
  | 'importTooLarge'
  | 'importUnknownFormat'
  | 'importEncrypted'
  | 'backupInvalid'
  | 'backupWrongPassword'
  | 'pinInvalid'
  | 'wrongPin'
  | 'deviceKeyWrong'
  | 'accountKdfRefused'
  | 'accountKeyWrong'
  | 'accountKitWrong'
  | 'pairingRefused'
  | 'passkeyWrong'
  | 'passkeyNoUnlock'
  | 'passkeyNoPrf'
  | 'passkeyKeyChanged'
  | 'kdfUnsupported'
  | 'familyOrganiserOnly'
  /** An item holds as many files as it may. */
  | 'attachmentsFull'
  /** A file is larger than the account keeps. */
  | 'fileTooLarge'
  /** An item with files moves into a shared vault only once they are off it: they are its owner's in the account, not the family's. */
  | 'filesStay'
  /** A shared vault this account may only view: every change refused, whatever a page sends. */
  | 'viewOnly'
  /** What the owner's plan does not hold, asked for all the same. */
  | 'notOnPlan'
  /** An email alias service (alias.ts) refused the key, or what was pasted is no key. */
  | 'aliasKeyWrong'
  /** The person's plan at their alias service makes no more aliases. */
  | 'aliasLimit'
  /** The alias service asked to wait before making another. */
  | 'aliasTooMany'
  /** The alias service did not answer: offline, down, or too slow. */
  | 'aliasUnreachable'
  /** The alias service refused otherwise, or answered with no address Passhold can use. */
  | 'aliasRefused'
  /** The key Keyrook's server handed over for Passhold is not one the account's root vouches for, or not this device's: nothing was taken. */
  | 'keyRefused'
  /** Passhold's key in the account is not confirmed by the account's root yet: nothing is sealed under it or sent. */
  | 'keyUnconfirmed'
  /** Passhold's key must be replaced, and the account's root is not open here: nothing is sent until it is. */
  | 'keyReplaceDue';

export class PassholdError extends Error {
  override readonly name = 'PassholdError';
  constructor(readonly code: ErrorCode) {
    super(code);
  }
}

export function isPassholdError(value: unknown): value is PassholdError {
  return value instanceof Error && value.name === 'PassholdError' && 'code' in value;
}
