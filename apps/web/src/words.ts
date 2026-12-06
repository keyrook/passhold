/**
 * The web vault's own words, in English for now, other languages after. The
 * screens it shares with the extension speak through the extension's
 * language files, held to English here too (main.tsx), so a page never mixes
 * two languages. When the web vault is translated, these move into those
 * files, beside the rest.
 */
import { AppError } from '../../extension/src/i18n/errors.js';
import type { MessageKey } from '../../extension/src/i18n/locales/en.js';

export const WORDS = {
  tagline: 'Your passwords, in any browser.',
  signInTitle: 'Sign in to your vault',
  email: 'Email',
  password: 'Account password',
  signIn: 'Sign in',
  signingIn: 'Signing in…',
  or: 'or',
  google: 'Continue with Google',
  github: 'Continue with GitHub',
  passkey: 'Sign in with a passkey',
  newHere: 'New to Keyrook? Make your account on account.keyrook.com, then sign in here.',
  makeAccount: 'Make an account',
  secondStepTitle: 'One more step',
  secondStepBody: 'Enter the code from your authenticator app. Lost it? Enter your recovery key instead.',
  secondStepField: 'Code or recovery key',
  continue: 'Continue',
  usePasskey: 'Use a passkey instead',
  startAgain: 'Start again',
  lockedTitle: 'Your vault is locked',
  lockedAs: 'Signed in as {email}',
  savingAtLock: 'Saving your last change to your account…',
  lostAtLock: 'Your last change could not reach your account before the vault locked. Make it again once it is open.',
  unlock: 'Unlock',
  opening: 'Opening your vault…',
  unlockPasskey: 'Unlock with a passkey',
  recoveryKey: 'Recovery key',
  useRecoveryKey: 'Use the recovery key instead',
  usePassword: 'Use the password instead',
  noPasswordBody: 'Your account has no password. Unlock with one of its passkeys, or with its recovery key.',
  noPasswordNoPasskeyBody: 'Your account has no password. Unlock with its recovery key.',
  triesLeft: 'Wrong password. {count} more and this tab signs out.',
  signOut: 'Sign out',
  lock: 'Lock',
  lockAfter: 'Lock after',
  minutes: '{count} min',
  lockNote: 'Locks too when this tab is hidden for a minute.',
  menu: 'Menu',
  items: 'Items',
  account: 'Keyrook account',
  devices: 'Devices',
  recovery: 'Recovery key',
  passkeys: 'Passkeys',
  agents: 'Agents',
  checkup: 'Password checkup',
  checkupClear: 'No weak, reused or expiring items found',
  checkupIssues: '{count} need attention',
  checkupOpenItem: 'Open',
  emergencyKit: 'Emergency kit',
  emergencyKitDesc: 'Print an archival recovery sheet for your Keyrook account and keep it offline in a safe place.',
  emergencyKitEmail: 'Account email',
  emergencyKitWhere: 'Where to sign in',
  emergencyKitKeyOptional: 'Account recovery key (optional)',
  emergencyKitKeyHint: 'Leave blank to write your key by hand on paper, or enter your 32-character key to include a scannable QR code. Nothing typed here is saved.',
  emergencyKitPrint: 'Print emergency kit',
  emergencyKitBlankNote: 'Write your 32-character Keyrook recovery key carefully in the boxes below:',
  emergencyKitStepsTitle: 'How to recover your vault',
  emergencyKitStep1: 'Open account.keyrook.com or Passhold and sign in with your email address.',
  emergencyKitStep2: 'If you forget your password or lose your devices, choose recovery and enter the 32-character key above.',
  emergencyKitStep3: 'Keep this sheet offline and separate from your email account — together they open your vault.',
  emergencyKitPrinted: 'Prepared {date}',
  emergencyKitVerify: 'Verify key',
  emergencyKitVerified: 'Verified: this key opens your Keyrook account.',
  trash: 'Trash',
  back: 'Back',
  choose: 'Choose an item to see it here.',
  copied: 'Copied',
  copyNote: 'Cleared from the clipboard in 30 seconds while this page is open. Copied elsewhere, it may stay.',
  syncing: 'Saving…',
  notSent: 'Not saved to your account yet. Keep this tab open, or try again.',
  tryAgain: 'Try again',
  trashEmpty: 'Nothing in the trash.',
  restore: 'Restore',
  deleteForever: 'Delete for good',
  emptyTrash: 'Empty trash',
  emptyTrashConfirm: 'Delete everything in the trash for good? This cannot be undone.',
  deleteConfirm: 'Delete “{name}” for good? This cannot be undone.',
  cancel: 'Cancel',
  kitTitle: 'Check your recovery key',
  kitBody: 'Type the recovery key you saved for your Keyrook account once, so you know it works while you can still make another.',
  kitCheck: 'Check it',
  kitDone: 'Your recovery key works.',
  later: 'Later',
  aliasRelay: 'Firefox Relay does not answer web pages like this one: make its aliases in Passhold’s browser extension or on your phone.',
  error: {
    noAccount: 'There is no Keyrook account for that sign-in yet. Make one on account.keyrook.com, then sign in here.',
    signedOutTries: 'Five wrong passwords: this tab signed out. Sign in again.',
    passkeyOnly: 'Sign in with the password, Google or GitHub first, then unlock with a passkey.',
    noPasskey: 'This account has no passkey. Add one on account.keyrook.com, or unlock another way.',
    notThisSignIn: 'That answer was for another sign-in. Start again.',
    stepLeft: 'This tab was left at the second step, so that sign-in was given up. Sign in again.',
  },
} as const;

export type WebError = keyof (typeof WORDS)['error'];

/** A sentence of the web vault's, which a screen it shares may be made to say another way. */
export type Sentence = Exclude<keyof typeof WORDS, 'error'>;

/**
 * The few sentences the desktop app says its own way (apps/desktop/src/words.ts)
 * — it is no tab and no browser — set once, before the first screen is drawn.
 * The web vault never calls it.
 */
export function speakAs(own: Partial<Record<Sentence, string>>): void {
  Object.assign(WORDS as Record<string, unknown>, own);
}

/** A refusal in the web vault's own words: it travels as a key, as every refusal does, and the page says it. */
export function webFail(word: WebError): never {
  throw new AppError(`web.${word}` as MessageKey);
}

/** The web vault's sentence for a key it made, or null for one of the extension's. */
export function webSays(key: string): string | null {
  if (!key.startsWith('web.')) return null;
  const word = key.slice(4) as WebError;
  return WORDS.error[word] ?? null;
}

/** `{name}` and the like, filled. */
export function fill(text: string, values: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => (name in values ? String(values[name]) : whole));
}
