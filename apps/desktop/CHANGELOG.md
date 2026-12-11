# Passhold for desktop: changes

## 0.1.3

- **An emergency contact keeps working through a key change.** When
  Passhold's key is replaced on this computer, your Keyrook account's
  emergency contact key moves to the new key with it, so a contact you named
  before can still be compared and trusted.
- **The web vault's screens and worker as Web Vault 0.2.9 has them.**

## 0.1.2

- **Only a key this computer vouched for moves your agents.** When
  Passhold's key changes, the key it replaces is used to move your agents and
  shared vaults only if this computer had vouched for it; a key let go by
  "Secure this vault" never is. A key replacement interrupted under 0.1.1 still
  finishes.
- **The web vault's screens and worker as Web Vault 0.2.8 has them**, where a
  Keyrook account passkey opens the account and confirms Passhold's key on a
  new device.

## 0.1.1

Security: Passhold's key is taken on your Keyrook account's word.

- **A key the account never vouched for is refused.** The app takes
  Passhold's key only when your account's own key has vouched for it, or when
  this computer already held it; a key the server hands over otherwise opens
  nothing.
- **Bound at your next unlock.** A key this computer has held since before
  this version is vouched for by your account the first time you unlock with
  the account's password.
- **Read only until the key is confirmed.** A key with no word of the
  account's yet reads your vault and changes nothing, and the app says so,
  with "Secure this vault" to make a new key confirmed by your account and
  move every item under it.
- **A key the account asked to replace** writes nothing until the new one is
  made; the items under the key it replaces are moved first, and changes not
  yet sent are kept.

## 0.1.0

The first release of Passhold for desktop, for Windows and Linux: a preview.
It runs on Windows 10 and 11 (x64), and on Linux (x64) from Ubuntu 24.04,
Debian 13 and Fedora 40. macOS follows once Apple has signed and notarized
the app.

- **Your vault in a window of its own:** the list, search, folders, every kind
  of item, copying, the generator, creating and editing, the trash, and a
  family's shared vaults, as in the web vault.
- **Kept on your computer, encrypted,** so it opens without a network; what
  you change offline goes up at the next sync. It opens with your Keyrook
  account's password, or with Windows Hello once you turn it on.
- **Signing in:** your account's password, its recovery key, or Google or
  GitHub in your own browser.
- **It locks** after the minutes you choose, when the screen locks, when the
  computer sleeps or the session is switched, and when you quit; never
  because a program asked something.
- **A tray icon:** open, lock, open at login (off until you turn it on),
  check for updates, quit. It names nothing of your vault.
- **Updates** are offered in the tray and installed only when you click, and
  only if they carry Passhold's signature.
- **On a paid plan, an SSH agent** that answers `ssh`, `git` and
  `ssh-keygen -Y sign` with the SSH keys in your vaults, asking you before
  each use; and **`passhold unlock`** answered by the app instead of your
  password, on Linux for now.

Known limits of this preview:

- **Windows warns of an unknown publisher:** the installer is not yet signed
  with a Windows code signing certificate. Choose "More info", then "Run
  anyway". Updates are signed with Passhold's own key whatever Windows says.
  Until it is signed, `passhold unlock` on Windows asks for your password.
- In English only for now.
- An account with no password opens online, with its recovery key, each time.
- Not in the app yet: import and export, backups, Send, emergency access,
  managing a family, email aliases and signing in with a passkey. They stay
  in the extension and on account.keyrook.com.
