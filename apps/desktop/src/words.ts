/**
 * Passhold for desktop's own words, in English first, as the web vault's are:
 * the web vault's sentences that speak of a tab or a browser, said as an app
 * says them, and the few only the app says. When the app is translated, these move into the language files with the rest.
 */
import { speakAs } from '../../web/src/words.js';

export const DESKTOP_WORDS = {
  tagline: 'Your vault, on this computer.',
  lockNote: 'Locks too when the screen locks or the computer sleeps.',
  copyNote: 'Cleared from the clipboard in 30 seconds. Copied elsewhere, it may stay.',
  notSent: 'Not saved to your account yet: it is kept on this computer, and goes up as soon as Passhold reaches your account.',
  browserSignIn: 'Finish signing in in your browser. Passhold waits here.',
  wrongPassword: 'That password does not open the vault on this computer.',
  unlockHello: 'Unlock with Windows Hello',
  helloNextTime: 'Use Windows Hello next time',
  helloStop: 'Stop using Windows Hello',
  helloNote: 'Windows Hello accepts its PIN as well as a face or a finger.',
  unlockTouch: 'Unlock with Touch ID',
  touchNextTime: 'Use Touch ID next time',
  touchStop: 'Stop using Touch ID',
  touchNote: 'Only a finger opens it, never your Mac’s password. Adding or removing a finger turns it off.',
  touchNext: 'Touch ID asks next.',
  // What Touch ID's own dialog says, after "Passhold is trying to".
  touchReasonOn: 'turn on Touch ID for your vault',
  touchReasonUnlock: 'unlock your vault',
  touchReasonSign: 'let {program} use an SSH key',
  touchReasonCli: 'unlock a terminal',
  // What Touch ID said, where it did not open the vault (src-tauri/src/touch.rs).
  'touch:cancelled': 'Touch ID was cancelled.',
  'touch:refused': 'Touch ID did not recognise that finger.',
  'touch:locked': 'Touch ID is locked after too many tries. Unlock your Mac with its password, or use your Passhold password here.',
  'touch:noFinger': 'No finger is set up for Touch ID on this Mac. Add one in System Settings, then try again.',
  'touch:unavailable': 'Touch ID is not available right now. Use your password.',
  'touch:gone': 'Touch ID no longer opens this vault: a finger was added or removed. Unlock with your password, then turn Touch ID on again.',
  'touch:failed': 'Touch ID could not be used. Use your password.',
  keptNote: 'Your vault is kept on this computer, sealed, and opens without a connection.',
  // The doors (src/doors.ts, src/Doors.tsx): the SSH agent's questions, a terminal's, and the agent's panel.
  sshAgent: 'SSH agent',
  signTitle: '{program} asks to use an SSH key',
  signWhat: 'To {what}, with this key:',
  from: 'From {app}',
  forwarded: 'Through an agent forwarded to {hosts}: whoever is on that host asks through it. Asked every time.',
  untilLock: 'Until Passhold locks, let {program} use this key without asking',
  allow: 'Allow',
  deny: 'Deny',
  helloNext: 'Windows Hello asks next.',
  cliTitle: 'A terminal asks to be unlocked',
  cliBody: '{program} asks to be unlocked for {minutes} minutes, as your password would unlock it. It locks again when Passhold locks.',
  cliChecked: 'Passhold’s own command line, signed by Keyrook.',
  cliUnchecked: 'Linux cannot say which program this is. Allow it only if you just ran passhold unlock.',
  cliAllow: 'Unlock the terminal',
  agentTitle: 'SSH agent',
  agentIntro: 'ssh, git and ssh-keygen sign with the SSH keys in your vaults, here. Passhold asks you before each signature, and answers nothing while locked. No key ever leaves the vault.',
  agentAt: 'Listening at',
  agentOff: 'The SSH agent is off. Turn it on in the tray.',
  agentNotListening: 'The SSH agent is not listening. {error}',
  agentKeys: 'Keys it offers',
  agentNoKeys: 'No SSH key in your vaults can sign here yet. A key sealed with a passphrase is not offered: keep it in Passhold without one.',
  agentPaid: 'The SSH agent, and unlocking the command line through Passhold, are part of Premium.',
  agentNotHere: 'The SSH agent is not available on this account.',
  agentConfigure: 'Use it for every ssh',
  agentConfigureNote: 'Puts one line first in ~/.ssh/config: IdentityAgent, naming this agent.',
  agentConfigured: 'Every ssh asks it: ~/.ssh/config names it.',
  agentUnconfigure: 'Take the line out',
  agentWindows: 'Windows’ ssh looks for it there without being told.',
  agentCli: 'In a terminal, passhold unlock asks Passhold first, here.',
  close: 'Close',
} as const;

/** What the fingerprint said, said in these words: Touch ID's word (`touch:…`), or Windows Hello's own sentence. */
/** What Touch ID says of a key the Secure Enclave no longer knows (`said::GONE` in src-tauri/src/touch.rs). */
export const TOUCH_GONE = 'touch:gone';

export function fingerSaid(failed: string): string {
  const word = /^touch:[A-Za-z]+/.exec(failed)?.[0];
  if (!word) return failed;
  return word in DESKTOP_WORDS ? DESKTOP_WORDS[word as keyof typeof DESKTOP_WORDS] : DESKTOP_WORDS['touch:failed'];
}

/** Said once, before the first screen is drawn: the screens shared with the web vault speak as the app. */
export function speakAsTheApp(): void {
  speakAs({ tagline: DESKTOP_WORDS.tagline, lockNote: DESKTOP_WORDS.lockNote, copyNote: DESKTOP_WORDS.copyNote, notSent: DESKTOP_WORDS.notSent });
}
