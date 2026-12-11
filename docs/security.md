# Passhold's security design

What Passhold defends, against whom, and where each defence lives. Every
claim here has a test that tries to break it; the test is named beside it.

## What it holds

Logins — a name, a username, a password, the websites it is for, notes, and
a website's passkey when it has one — and beside them payment cards,
addresses, notes, SSH keys and API keys, in one vault per browser profile. Any of them may have
fields of its owner's own — a PIN, a security question's answer — and a
folder. Both are sealed inside the item, as its password is: a folder is a
name on each item, not a record of its own, so the server learns no folder's
name nor that there are any (`folders.test.ts`, `e2e/folders.spec.ts`). A
field marked hidden is kept out of sight in Passhold's pages until asked
for, and out of search; it is never filled into a web page. Signed out of a Keyrook account, nothing
leaves the machine; signed in, only sealed records, to Keyrook's server and
nowhere else (below), and files to the store the account names. No favicon
service; the breach check only on a paid plan, when pressed (below). The one
other way out is an email alias, asked of the person's own alias service
with their own key, when they press for one (Email aliases, below). The
extension's `connect-src` is that server, Keyrook's Cloudflare R2 address,
where files are put sealed, and the three alias services' APIs, fixed at
build time (`test/manifest.test.ts`).

## The Keyrook account and sync

The account is the one Keyrook Authenticator signs in to: one email, and one
password or one Google or GitHub sign-in, for every Keyrook app. Each app has
a key of its own in it. The account's code — how a password becomes keys,
the account's root, each product's key, pairing, recovery, starting over — is
not written twice: it is keyrook-account's `@keyrook/account`, copied into
`vendor/keyrook-account` as it is committed there, never edited here, and
Passhold runs its flows (`src/flows`) rather than its own.

**The root and Passhold's key.** The account has a root, an ECDH P-256 key
pair. Its public half is on the server; its private half is there only
wrapped — under a key the password derives (HKDF, `keyrook:v1:root-wrap`) and
under the recovery key — and is in Passhold's memory only inside a flow, for
as long as it takes to open Passhold's box. Passhold's key is drawn in
Passhold and sealed to the root's public half (its box, bound to the account
and to the name `passhold`), beside a pin sealed under Passhold's key that
names the root. So the password or the recovery key opens Passhold's key on a
new computer; nothing Passhold holds opens Authenticator's key, nor
Authenticator's Passhold's; and a box or pin the server made up opens as
nothing (`account.test.ts`, `account-server.test.ts`, and `e2e/account.spec.ts`
against a derivation written with Node's own crypto and no Keyrook code).

- **The public half is never taken on the server's word.** It is the one
  the private half just opened has; and the one this vault pinned last time
  is passed back, so that a server hiding or swapping the root is caught.
- **A root is never gone back to.** The password still opens an older
  root's wrap if the server kept it, so a server could hand back the root
  from before a leak — the one whoever read the leaked recovery key holds —
  with or without Passhold's box as it was sealed to it then. The vault
  keeps every root it moved off (`rootsLeft`), and refuses one of them
  before anything is sent, however it opened: no key sealed to it, none
  taken from it (`e2e/account.spec.ts`, a root the server hands back). The
  command line keeps them too, beside the root it pinned, and refuses one at
  every unlock, a key a browser or the desktop app hands over included
  (`apps/cli/test/cli.test.ts`). Passhold for Android opens Passhold's key
  only as it signs in, and keeps nothing readable from before — its vault is
  sealed under the fingerprint until then, and forgotten at a sign-out — so
  it is a computer that never saw the newer root, below.
- **Passhold's key is sealed again only to the root this vault pinned.** A
  box that does not open under the root the password just opened says
  another app replaced the root and left Passhold's box behind — or that the
  server hands back an old root. The password cannot tell which, so the key
  is sealed again only to the root it was already sealed to, where it goes
  nowhere it was not; any other root is refused, and the person is told the
  account's keys were replaced elsewhere. The recovery key typed here is
  the one word Passhold takes for a root this vault never had (or a code
  compared, where the flows offer one): the password opens an older root's
  wrap as readily as the newest, a sheet only the root it wraps. The sign-in
  says so and waits, with its session, for the key, which must open the very
  root the password just opened. A root this vault moved off stays refused
  whatever opened it. The command line
  and Passhold for Android seal it again to no root at all: they send their
  owner to Passhold on a computer.
- **What a vault keeps** is Passhold's key, the root's public half it
  pinned, the roots it moved off, and the session's tokens, sealed in the vault — never the root's
  private half, never on disk as they are, never in a backup
  (`e2e/account.spec.ts`).
**The root's word for Passhold's key.** A box sealed to the root proves no
sender: the root's public half is public, so the server could seal a key of
its own choosing to it, with a pin naming the root, and read every record
Passhold sealed after. So the root signs its word for each product key — a
binding: the key's digest, its generation and the key it replaced, under a
tag only the root's private half can make, bound to the account and to
`passhold` — and Passhold takes a key from a box only when that word checks,
or when it already vouches for the key itself (keyrook-account's design
of the product key binding).

- **What a device vouches for is its own record**, sealed in the vault
  beside the key (`AccountLink.held`): the generation it recorded from a
  binding it checked or made, the chain of bindings, and the checks of the
  keys it replaced. A key made here, one handed over a pairing whose code its
  owner compared, one opened under a binding that checked: each is vouched
  for, and nothing else. A key held from before this build is taken as one
  only if the build first ran on that device before 2027-02-04
  (`GRANDFATHER_UNTIL`), compared with the device's own first run, never a
  clock the server sets; after that it is a first unlock. A key held that
  way is bound at the first unlock that opens the root, unless the account
  asked for a new key, which is never bound.
- **A binding that does not check refuses the key**, and nothing is opened,
  sealed or sent: a box swapped under the root's word, a binding replayed
  from another account or from another product, a generation or tag forged,
  a chain that does not lead from the key held here, the box from before a
  replacement, a root this vault moved off (`apps/web/test/binding.test.ts`,
  `packages/core/test/held.test.ts`, `e2e/binding.spec.ts`).
- **A key with no binding is read with, never written under.** A server can
  strip a binding as easily as forge one. Such a key shows what it opens and
  changes nothing — no record, no box, no binding, no replacement, no agents
  moved, no family's key taken — and the popup and the web vault say so. A
  Passhold that holds the key confirms it at its next sign-in. Its owner may
  instead secure it where they are ("Secure this vault"): Passhold makes a
  new key, bound by the root their password or recovery key opens there, and
  moves every item under it. The agents and the link with Keyrook
  Authenticator are sealed under the key it leaves, so they would be the
  server's if that key was: securing ends them, at their owner's word, and
  is not offered while an item cannot be opened. A plan that may not read
  the link is told there may be one, and securing ends it all the same: a
  plan's limit never keeps its owner under a key nobody vouches for
  (`keyUses`; `apps/web/test/binding.test.ts`, a lapsed plan). The web vault never binds a
  key it only opened.
- **A new key the account asks for** (`mustReplace`) is made only from a key
  this device vouches for, with the root in hand: at once when the sign-in
  opened it, otherwise nothing more is written until the person types the
  password or the recovery key. A key nobody vouches for is never replaced:
  the replacement would carry the server's key on.

- **Making an account** proves the address with a six-digit code, takes a
  password Passhold rates strong (the root sits on the server under it, and
  the server never sees it to check), and sends the root, Passhold's box and
  pin and their proofs from the first moment: the server refuses a Passhold
  sign-up without them (`account-server.test.ts`). Every request names the
  build (`x-keyrook-client: passhold/x.y.z`).
- **An account Keyrook Authenticator made before roots** has none. Passhold
  says so before anything changes, and only then gives it one — under the
  recovery key the account already has, typed again and checked by the
  server without Passhold ever seeing what it wrapped before, or under a new
  one, shown once (`e2e/account.spec.ts`). The sign-in that found no root
  waits in session memory for that choice and makes the root, rather than a
  second sign-in; an owner who goes no further ends it. One made with Google
  or GitHub has no password to prove its owner, and a session alone is not
  proof: its owner signs in with the provider once more, for this alone, and
  a sign-in as anyone else changes nothing (`e2e/provider.spec.ts`).

**The account's recovery key** comes with the account: 160 random bits,
kept sealed inside the vault and offered to download, print, scan as a QR
code, or copy. Downloading or printing marks it saved and unlocks Continue at
once; otherwise a single confirmation box unlocks Continue. On a brand-new
empty account, Passhold skips blocking on the sheet so the person can add or
import their first login, then reminds them in the popup and Settings once the
vault holds an item. The screen says to keep it apart
from the email (or the Google or GitHub account): the two together open
everything. It wraps the root (HKDF, `keyrook:v1:root-recovery`, bound to the account),
so one sheet opens every app's key. The server holds that wrap and a proof of
the key (HKDF under its own label); neither opens anything without the key.

- **A forgotten password takes the sheet and the inbox.** The key's proof
  gets the root's wrap back, the key opens it, and a code emailed to the
  address must come with the new password, which wraps the same root: whoever
  found the printed sheet still needs the inbox. Every other session ends.
- **A new sheet takes the account password**, which opens the root to wrap
  it again; the server retires the sheet before it, everywhere, and tells
  the address. It is set last: the key is drawn first and held in session
  memory only, shown as not yet in use, saved and confirmed, and only then
  does the password set it. Let go before that, nothing changed and the old
  sheet still works — no account is left with a sheet its owner never kept
  (`e2e/account.spec.ts`).
- **Its key is kept sealed in the vault**, as the vault's own recovery key
  is, and shown again only with proof of the vault's owner. A sheet set since
  by another app retires the key here: it is no longer shown.
- **A sheet no Passhold has seen open the root is asked for once.** An
  account made on account.keyrook.com, or one Passhold joined after another
  app made its sheet, has a key Passhold has never seen work. Passhold's pin
  (sealed under Passhold's key, which the server cannot write) records when
  a sheet last opened the root; while it says never, the popup and Settings
  ask for the key. Typed, it must open the root the server reports, and that
  root must be the one this vault is sealed to; then the pin says so, for
  every Passhold browser, and the key is kept as one made here is. A wrong
  key changes nothing (`e2e/account.spec.ts`). It is a reminder, not a
  lock: nothing is withheld until it is typed. The server is told too, with
  the key's proof, so the account page does not remind its owner for a
  while; a server that cannot note it changes nothing here.
- **A sheet that leaked** is replaced on the account page, account.keyrook.com,
  with a new root; whoever read the old one could still have opened
  Passhold's key, and every record sealed under it. So the server asks
  Passhold for a new key of its own (`mustReplace`), and the next time
  Passhold opens its key with the root in hand — or once its owner types the
  password or the recovery key — it takes one (`replaceProductKey`), keeps the old
  one, seals every login again under the new one and sends it a revision on —
  records still sealed under the old key open here meanwhile — and lets the
  old key go only once the server holds everything under the new one. A
  passkey that held the old key is taken down, to be set up again. The old key
  opens none of what the server holds after (`e2e/account.spec.ts`).

**A second step at sign-in**, where the account's owner turned it on at
account.keyrook.com: the password, or Google or GitHub, then gives no
session but a ticket, held in session memory for the five minutes the server
keeps it, and Passhold asks for the code from the authenticator app — or the
account's recovery key in its place, or one of the account's passkeys,
answered in Passhold's own page and sent without its extension results. A
wrong code changes nothing and the ticket stays for another try. Changes
that take the owner's proof (a new recovery key, an old account's root) take
a code of their own beside the password or a provider's sign-in again: the
server takes each code once, even right after a sign-in, and counts one it
took before as a wrong one toward locking the address out. So Passhold asks
for the app's next code, saying to wait for it, and refuses here, unsent,
the code a step took in the last minute and a half. A provider's sign-in
again is spent only once its code is right: the server checks the sign-in,
then the code, so a mistyped one is typed again within the sign-in's two
minutes, and Passhold keeps it waiting in session memory until then.
Passhold says it knows a sign-in may ask for this; a build that did not
would be told to update rather than let in on the password alone
(`e2e/account.spec.ts`, `e2e/provider.spec.ts`, `e2e/passkey.spec.ts`).

**The account's name.** Given, changed and cleared on account.keyrook.com,
never here; a sign-in says it, and every sync after, and Settings shows it
beside the address. It
is the server's word, so it is text and nothing more: never taken as a sign
of who anyone is, kept to 64 characters with no control or format character
(a direction override would turn what follows it around), and put into a
sentence after the sentence's own markup is gone, so a name that looks like
markup reads as it was written (`i18n.test.ts`, `e2e/account.spec.ts`). An
email's code is taken as the email shows it, `482 913`, the space dropped.

**The account's address.** Moved on account.keyrook.com, never here, with a
code sent to the new address; every session stays, so the next sync says
it, and Settings shows it with no sign-in again. It is the server's word
too: an address with no control or format character, or the one known
stays. Who the account is never rests on it: a sign-in again with Google,
GitHub or a passkey checks the account's id, so a browser signed out before
the move still comes back to its own account, and only to that one
(`e2e/account.spec.ts`).

**Google or GitHub on an account with a password.** Either may be added to
such an account on account.keyrook.com, and signs in to it. The provider
is not what proves this account's owner: its password is. Signed in that
way, Passhold asks for the password to open the root, as at any sign-in —
or the recovery key — and asks no other browser to let this one in; the
vault then opens with the account's password. Whether an account has a
password is kept apart from the provider it signed in with, as each
sign-in says (`account.test.ts`, `e2e/provider.spec.ts`).

**Starting over**, with nothing left but the email: a code to the inbox asks
for new keys — a new root, a new sheet, Passhold's new key, a new password
where it had one — made on the device that asks, and carried out by the
server a week later. The inbox gets the account back, never the data: what
it held is kept by the server still sealed, for 90 days, and opens only with
the old password or the old recovery key, which bring Passhold's old key back
and with it the old logins, joined into the vault as a backup's are
(`e2e/account.spec.ts`, `account-server.test.ts`). A computer that was signed
in before takes the new root only with the new recovery key typed there,
beside the new password: its own record of roots names the old one, and the
password alone takes no root it never had (The root's word, above).

- **The week is the owner's to say no.** Whoever took the inbox gets the code
  too. Until the day, nothing changes and no session is given; every browser
  still signed in shows it in red, in Settings and the popup, with the day,
  and cancels it with one click — nothing more is asked, since cancelling
  changes nothing. The name the asking device gave is shown in quotes and cut
  short: whoever asked chose it, so it is their words, never a fact. The
  server also emails the address when it is asked for, the day before, and
  when it happens or is cancelled.
- **The new recovery key is shown when it is asked for**, and kept nowhere
  here: there is no session to keep it with until the day, when it is the
  one that opens the new root. From then, the account signs in as at any
  sign-in, and Passhold's new key is in its box. A browser the server signs
  out on the day says why.

- **The password never leaves the device.** It is reduced to `authHash` and
  the root's wrapping key (PBKDF2, then HKDF under their labels). Only
  `authHash` is sent; the server keeps a peppered slow hash of it. A server
  asking for a cheaper derivation than 600,000 iterations, or a costlier one
  than ten million, is refused before anything is sent (`account.test.ts`,
  `e2e/account.spec.ts`).
- **Each login is a record of its own kind** (`passhold.login`), sealed under
  a key drawn from Passhold's (HKDF, `passhold:v1:records`) and bound to its
  id and revision. The server hands each app only its own kinds. What it sees
  is the email, when devices sync, how many records there are and how large:
  never a password, a name, a site or a folder. Cards, addresses and notes are records
  of one kind together (`passhold.wallet`), so the server cannot tell a card
  from a note; their sealing is bound to that kind, so neither kind opens as
  the other, and a Passhold from before them passes them over rather than
  read one as a login (`wallet.test.ts`, `e2e/wallet.spec.ts`).
- **The server is untrusted.** A record that will not open is skipped — or,
  over a login this vault holds, written over at the revision after it; never
  deleted — a revision no newer than one this device holds is ignored; a
  deletion for good on another device is applied, counted and said, never
  silent. A deletion is sealed as a login is, under a label of its own and
  bound to the kind, id and revision it deletes, and takes something away
  only if it opens: the protocol's flag alone, which the server could set on
  every record it holds — even after saying it was restored from a backup,
  when no revision is checked — is skipped, and the login goes back up over
  it (`account.test.ts`, `e2e/account.spec.ts`). A login edited on two
  devices keeps the newer edit, and the other password goes into its
  history. Every sentence the server can send back is said in the reader's
  language from a table held to the kit's list (`test/i18n.test.ts`), never
  shown as it came.
- **The network never holds the vault.** A sync pulls, brings what came into
  the vault inside the write queue, pushes, and settles inside the queue
  again; a change made meanwhile goes out next time. One sync runs at a time,
  and every refresh the service worker makes, for a sync or anything else,
  goes through one place that spends a refresh token once and hands whoever
  else held it the pair it rotated to (`lib/refresh.ts`): the server ends a
  session for a token spent twice (`test/refresh.test.ts`).
- **Signing out takes the vault off this browser**, as Bitwarden's and
  1Password's do: whoever uses it next finds nothing of its owner's, and
  signing in again brings everything back from the account. It happens only
  after a last sync leaves nothing the account does not hold; otherwise
  nothing is removed, and the person is told how many logins have not reached
  it (`e2e/account.spec.ts`).
- Signed out by the server, the vault keeps every login and asks to sign in
  again; signing in picks up where it stopped. A vault linked before each
  app had a key of its own holds the account's old shared key: it is dropped
  on opening, the vault is signed out, and signing in again gives Passhold
  its own key and sends every login up under it; a passkey record holding
  the old key is taken down.
- **Removed from the account** on its page, this browser hears so at its
  next call (`device_removed`). Only when the proof the page sent checks out
  under Passhold's key (`removalProved`), which the server never holds, does
  Passhold take the account's logins, cards, addresses and notes off it,
  with Passhold's key, the account's recovery key and the session; one added
  or changed here and never sent stays, this browser's own
  (`removedFromAccount`), and a notice says so until its owner closes it.
  With no proof, a bent one, or one replayed from an earlier session — whose
  device id this one, drawn anew at each sign-in, never shares — it is an
  ordinary sign-out and everything stays: the server can sign a browser
  out, never empty it (`e2e/account.spec.ts`).
- **Google and GitHub** sign in to an account with no password. The sign-in
  happens in Passhold's own tab: it goes to Keyrook's server, on to the
  provider, and comes back on a page of the server's that hands the answer to
  Passhold — the one web page that may message it (`externally_connectable`,
  checked again by sender in the service worker). The answer is a ticket
  worth nothing without a PKCE verifier that never left session memory, and
  it is taken only if its state is the one this browser sent
  (`e2e/provider.spec.ts` forges both). Making such an account makes its
  recovery key too, which its root is wrapped under, and it cannot be skipped.
- **Nothing Google, GitHub or Keyrook holds opens such an account's keys.** A
  new browser, or the command line, gets Passhold's key from a Passhold
  browser already in, after a person sees the same fifteen-character code on
  both and says so on both — worked out over both sides' ECDH keys,
  Passhold's name and the account, so a server that swapped a key or routed
  the request to another app's browser would show two codes — or with the
  recovery key, which opens the root. The asking side is held to the key it
  showed a code for: an answer naming another ends the request, and what
  arrives is opened only with that key, once its owner has said there too
  that the codes match. The server writes Passhold's pin as well, so a key of
  its own with a pin forged under it would pass every other check: the codes
  are what stop it, and "They differ" ends the request (`e2e/provider.spec.ts`
  and `apps/cli/test/cli.test.ts` answer with such a key). A key that arrives
  is taken only if Passhold's pin opens under it: one the server chose,
  wrapped correctly for this side but with the pin left alone, is still
  refused.
- **A passkey opens such an account on a new computer.** The passkey that
  unlocks the vault is asked, in the same touch, for a second answer to a
  fixed public salt; Passhold's key goes up wrapped under it (HKDF, then
  AES-GCM bound to the record's name), as a record of Passhold's own kind
  that the server cannot open. Kept by Google Password Manager, the passkey
  is on every Chrome its owner signs in to: a new computer signed in with
  Google asks it, and is in. Whoever holds both the Google or GitHub sign-in
  and the passkey — itself behind Google's screen lock or PIN — can open
  Passhold's key; that is what it is for. The key it opens is taken only if
  Passhold's pin opens under it, and a wrap the server changed is refused
  (`e2e/passkey.spec.ts`).
- **The account's own passkeys sign a new computer in.** A passkey added on
  account.keyrook.com belongs to that site; Chrome lets Passhold use it only
  with the host permission for it, which is optional, asked for when its
  owner chooses a passkey, and used for nothing else (the CSP still allows
  the Keyrook server alone, and Passhold's passkey scripts stay off the
  page). The passkey is asked in Passhold's own page, for a challenge the
  server issued for that site alone — one naming any other is refused. Its
  answer goes to the server without the PRF answer, which the server
  refuses anyway; the PRF answer opens the account's root in the service
  worker, and the root Passhold's key, as the password does — a root the
  server names is never taken. A passkey that only signs in opens nothing,
  and its session is ended (`account-server.test.ts`,
  `e2e/passkey.spec.ts`); one whose authenticator gives no PRF answer is
  refused before its answer is sent. The person is told which it is, since
  the account's page lets either in and is where each is set right: one
  with no wrap there may be let unlock, one with no PRF answer needs another
  passkey kept elsewhere. Signed in this way, no password was typed, so the
  vault opens with this computer's own unlock. Passhold's own passkey record
  (above) stays where it is set up; the account's passkeys are the way for
  new computers from now on.
- **One password.** A vault made by signing in with an email address
  opens with the account's own password where there is no fingerprint
  reader — wrapped as any master password is, PBKDF2 at 600,000 rounds —
  and follows it when it changes: signed in with the new one, the vault is
  wrapped under it and the old one opens nothing (`e2e/join.spec.ts`).
- **Signing in can come before the vault**, on a computer where Passhold is
  new. The session and Passhold's key wait in session memory — where an
  open vault's data key waits, closed to content scripts, never on disk — for
  at most fifteen minutes, and go into the vault the moment it is made with
  them. Choosing to start empty instead ends that session on the server.
  Such a vault's own recovery key is not pressed on its owner: signed in, the
  account brings every login back, and the Security page says so rather than
  that the key is put away.

**Where this is weakest.** The password and the recovery key each open the
root, and so every app's key: whoever has the password has everything, as
they always did. What keys per product take away is the rest: a Passhold
compromised while unlocked holds Passhold's key, not Authenticator's. A new
sheet, a forgotten password and starting over are Passhold's own screens;
replacing the root itself, or changing the account password, are left to
the account's own page. A root another app replaced is taken here only with
Passhold's box sealed to it already; one this vault moved off, never. A
computer that never saw the newer root cannot tell an old one the server
hands back from it.

## A family's shared vault

A family is made and run on account.keyrook.com: who is in it, who
organises it, and its keys. Passhold shares vaults in it, through the
account's own family flows (`openFamily`, `sealFamilyRecord`, `pullFamily`,
`pushFamily` in `@keyrook/account`), and wires none of the family's calls
itself. The labels its records and keys are sealed under are frozen with the
account's, so what is sealed today opens the same in every later version.
Until the account's server offers families, Passhold asks, hears that none
are, and keeps none.

- **Opened with Passhold's key.** Each member has a member key for the
  family, sealed under each product's key; Passhold opens its own copy. Where
  Passhold has no copy yet — it had no key in the account when its owner
  joined — the family is opened again, once, with the root the same sign-in
  opened, and only from a Passhold key the root's word names: the member key
  is then sealed under a key that is the account's, never kept, never asked
  of the server (the web vault, `test/launch.test.ts`). A key with no such
  word never takes it — the server would hold the family — and the
  extension, which asks for no root after its sign-in yet, sends its owner to
  the account's page, which gives Passhold a copy. No page may ask a worker
  to open a family with the password, whatever it sends
  (`e2e/family.spec.ts`, `test/launch.test.ts`).
- **Who holds which key is the roster's to say**, under a MAC the server
  cannot make, checked against the roster this browser pinned, sealed under
  Passhold's key in the vault. A roster older than the pin, or one that lists
  another key for someone, is refused. The family's key from someone not
  pinned, or a collection's key from someone whose key changed, is not taken
  until the two compare a code on two screens; the person says whether the
  codes match, and only a key the flows named is trusted then
  (`trustMember`), never one a page names. An organiser this browser pinned
  who compared that key as they let its holder in, and said so in a word only
  the two of them could make — a MAC under a key their two member keys
  agree — stands for that comparison: the server can drop such a word, never
  make or bend one (`e2e/family.spec.ts` bends one). Let in without
  comparing, nobody's word goes with a key. A key this browser saw end —
  someone gone's, or one someone replaced — is taken for nothing new: it
  sends no family key, hands over no collection key newer than those already
  seen, and no organiser's word brings it back, only two screens comparing a
  code. The code is shown as the account
  gives it, so it reads on both screens alike. Settings lists who is in a
  family by that roster alone, their names and addresses as the server gives
  them, as text; until the family opens here, nobody is listed.
- **Each item one record of the family's**, sealed under the collection's
  key in use, bound to the family, the collection, the generation, the id
  and the revision, with Passhold's own kind sealed inside it: a card's
  record never opens as a login, nor a record moved from another collection
  as this one's (`account/family.ts`). The server learns how many items a
  shared vault holds and when they change, never what they are, nor the
  vault's name.
- **A deletion is sealed too.** The flags the server could set on any record
  delete nothing: Passhold seals its deletions of shared items as values in
  live records, and takes only those. A record the flows cannot read is never
  taken; over an item this browser holds, its own copy goes up above it, as
  the vault's own does (`e2e/family.spec.ts`).
- **Nothing goes up under a key someone gone still holds.** Once someone
  who held a shared vault's key leaves, what is changed in it waits on this
  browser, unsent, and its people are told why, until an organiser's
  Passhold gives everyone left new keys, which it does as it syncs
  (`rotateFamilyKeys`), or the account page does; the server refuses it
  meanwhile. Nobody is given a new key on a key this browser has not taken:
  the rotation waits for that code to be compared. A rotation runs with
  nobody watching, so it never seals to the server's list of who holds a
  vault: it seals to the list sealed under the vault's key, which only someone
  holding that key could write, and a vault with no such list stays as it is.
  Then everything this browser holds of the vault goes up again under the new
  key, not only what changed, as the account leaves each product to do.
- **Someone gone is named.** Whoever the roster stops listing is said once by
  the flows (`left`), and Passhold keeps it above the list and in Settings,
  by the name this browser last knew, until its owner closes it. It says
  Passhold cannot tell why they went, for it cannot (below): this is how a
  server's putting someone out comes to be seen, by someone who knows they
  never left (`e2e/family.spec.ts`).
- **Only an organiser destroys.** Anyone in the family changes a shared
  item, and its earlier passwords are kept as the vault's own are; anyone
  restores from its trash; emptying the trash, or deleting one item from it
  for good, is an organiser's. Moving an item of one's own into a shared vault
  takes it out of one's own, under a new id, without its earlier passwords.
- **Nothing a family held is lost to its going.** A family left, or a shared
  vault this account is no longer let into, goes with what it held — the
  family still holds it — but an item added or changed here and never sent
  moves into the vault's own. Signing out counts what a family has not been
  given yet, as it counts the vault's own.
- **Filled as the vault's own is.** A shared login is offered on its own site
  only, named by its vault, and filled by the same checks. A website's passkey
  kept with a shared login travels with it, and a page is never handed its
  private key: it signs in the service worker, for its own site only, as the
  vault's own do — whoever shares a login shares signing in to it. A new
  passkey is always kept in the vault's own; one a site already holds in a
  shared vault is not made again.

**Where this is weakest.** Everyone in a family can read what it shares, and
what they read cannot be taken back: removing someone changes the keys for
what is added from then on, and nothing more. Someone who compared a code
without looking is trusted as if they had looked — and an organiser who did,
by everyone their word reaches. A
browser that first opens a family takes its roster as the server sends it,
with nothing pinned to hold it to, as the account page does. Who has gone is
the server's word: someone who starts their account over keeps no key to say
so with, so an organiser's Passhold gives everyone left new keys without them
on the server's say, and nothing stops a server putting someone out that way.
Everyone left is told; the one put out is not, and only people can undo it.

## The vault at rest

- A random 256-bit data key encrypts the vault with AES-256-GCM. The payload
  is bound to the vault's id as associated data, so a payload from another
  vault does not open in this one (`vault.test.ts`: spliced payload, flipped
  bit).
- The master password, through PBKDF2-HMAC-SHA256 at 600,000 iterations with
  a random salt, derives a key that wraps the data key. That derived key is
  non-extractable. Changing the password re-wraps 32 bytes under a fresh salt;
  the logins are not touched (`vault.test.ts`).
- The KDF settings live in the file, so the file's word on them is checked:
  fewer than 100,000 iterations, more than 10 million, or an unknown
  algorithm is refused (`vault.test.ts`). A file from a newer Passhold is
  refused rather than opened and rewritten without what it did not know.
- A decrypted payload is still input: every field is type-checked and
  bounded on the way in (`vault.test.ts`: hostile payload).
- The master password has a ten-character floor and is never stored. Nobody
  can recover a vault whose password is forgotten; the setup screen says so
  and asks for that to be acknowledged.

## A vault with no master password

Where the device has an unlock that answers PRF (see below), the vault can be
made without a master password (`recovery.test.ts`, `e2e/passwordless.spec.ts`):

- The file is sealed exactly as above, but under a **recovery key** Passhold
  draws: 120 random bits, in Crockford base32, six groups of four. There is
  nothing to guess, so the file and its backups are safe from password
  guessing however weak a person's memory.
- The key is kept only sealed inside the vault's payload, never readable on
  disk or in memory (`e2e/passwordless.spec.ts` looks in both), so its owner
  can see it again — after proving themselves, as for export — while the
  vault still opens. It opens as much as a master password would, and whoever
  can read the payload can read every password already.
- Most people keep nothing they are not pushed to, so it is offered every
  way that stays on the device: a file, the clipboard (cleared as a copied
  password is), a QR code drawn here for a phone to read, and a printed
  sheet. Downloading or printing marks it saved and unlocks Continue;
  otherwise the person checks the confirmation box before continuing, and
  until it is marked saved the popup and the checkup keep asking. A new one can be made, which stops the old one opening the vault,
  though backups made before still open with it.
- Every day the vault opens with the device. The device's copy of the key
  stays until a master password is set: without it, only the recovery key
  would open the vault.
- Moving to a master password, or back, re-wraps the data key under the new
  secret after the owner proves themselves; no login is re-encrypted.
- What this trades: lose both the device and the recovery key and nobody can
  open the vault. And whoever can satisfy the device's authenticator can open
  it, as with any device unlock.

**Where this is weakest.** PBKDF2 is what Web Crypto offers; it is not memory
hard. Someone who copies the vault file can try passwords on a GPU, and a
weak master password will fall. The KDF is versioned so a later release can
move to Argon2id on the next unlock without re-encrypting a login.

## Unlocking with a PIN

A six-digit PIN has a million values; on disk, a copy of the file would give
it up in minutes. So the PIN never guards anything on disk
(`checkup.test.ts`, `e2e/smart.spec.ts`):

- While the browser stays open, the data key is kept wrapped by a key derived
  from the PIN (PBKDF2, as for the master password) in session memory, beside
  the unwrapped key while unlocked and in its place once locked. The disk
  never sees it (`e2e/smart.spec.ts` dumps storage and looks).
- Five wrong PINs and that copy is gone: the service worker counts the tries,
  no page can reset them, and from then on another way in is needed. Closing
  the browser drops it too.
- Setting, changing or turning off the PIN asks for proof of the owner (the
  vault's secret, the device, or a security key): it is a new way in, and
  whoever is at an unlocked browser holds the data key but not necessarily
  any of them. Right after a vault is made to open with a password or a
  code, a PIN is offered once, before anything else; the proof is that
  password, typed a moment before, kept by the page only until the offer is
  answered (`e2e/join.spec.ts`).
- The PIN itself is sealed in the vault's payload, so unlocking another way
  can make the copy again — with a full set of tries — without asking for
  the PIN.

## Unlocking with Touch ID, Windows Hello or a screen lock

The device's platform authenticator holds a secret that never leaves it. A
credential made for Passhold's own origin — no web page can ask it for
anything — answers a fixed salt with 32 bytes (WebAuthn's PRF extension),
after the person proves themselves to it. Those bytes, through HKDF and bound
to the vault's id, wrap the data key (`checkup.test.ts`, `e2e/device.spec.ts`):

- The wrapped copy may stay on disk across restarts: there is nothing in it to
  guess, only 256 bits the authenticator alone can produce. The disk never
  holds the key itself (`e2e/device.spec.ts`).
- Another authenticator's answer, or this one's for another vault, opens
  nothing (`checkup.test.ts`, `e2e/device.spec.ts`).
- Setting it up asks for the master password, as the PIN does — checked
  before the authenticator is asked, so a mistyped password leaves no passkey
  behind (`e2e/device.spec.ts`). Turning it off takes it off the disk and
  asks for nothing: one way in fewer.
- Not every place Chrome keeps a passkey answers PRF. A passkey in Google
  Password Manager does; one in the Chrome profile does not, nor iCloud
  Keychain before macOS 15, and the settings page says which to choose.
- Where there is no PRF but the authenticator keeps a few bytes with the
  passkey (WebAuthn's largeBlob, which iCloud Keychain has from macOS 14),
  32 random bytes are kept there instead, and serve the same way: handed back
  only to the person the authenticator answers to, never on disk; random
  bytes in their place open nothing (`e2e/device.spec.ts`). Such a passkey
  opens the vault on this computer; it does not open the account on another,
  which needs PRF. Where neither comes, nothing is kept.
- What it does not change: anyone who can satisfy the authenticator can open
  Passhold — on most computers that includes whoever knows the computer's own
  password, which the authenticator accepts in place of a fingerprint. The
  settings page says so before it is turned on.
- No server checks the WebAuthn signature, so the challenge is only random
  bytes: the proof is the answer itself.
- The popup asks the authenticator as soon as it opens, since opening it is
  asking to get in; the settings page waits for the button. A dismissed
  prompt says nothing and leaves the PIN and the password to type
  (`e2e/device.spec.ts`).

## Unlocking with a security key

A USB security key — a FIDO2 key with hmac-secret, which Chrome offers as
PRF — opens the vault too, beside the master password or recovery key, this
computer's own unlock and the PIN, never in their place (`keys.test.ts`,
`e2e/keys.spec.ts`):

- It is asked as the device is: a credential for Passhold's own origin
  answers a salt of its own with 32 bytes once the key's PIN is typed and the
  key is touched (user verification required), and those bytes, through HKDF
  and bound to the vault's id, wrap the data key. Each key has its own copy
  on disk, beside the device's, and an answer opens only the copy of the
  authenticator it is said to come from: a key's answer opens neither
  Touch ID's copy nor another key's, nor the reverse, and a proof is held to
  the same (`e2e/keys.spec.ts` asks each authenticator itself, as a page
  could, and swaps the answers).
- The credential is not discoverable. The key keeps nothing of Passhold's
  and gives up none of the few places it has for passkeys (retail keys hold
  tens): it answers only to the credential's id, which this browser alone
  keeps (`e2e/keys.spec.ts` looks in the authenticator). PRF alone: a key
  without it — one made only for two-step sign-in (U2F) — is refused and
  nothing is kept, and no bytes are ever stored on a key (largeBlob), as
  they are in a passkey that lacks PRF. The same key added twice is refused
  by the key itself.
- Adding a key asks for proof of the owner, as the device does — checked
  before the key is asked, so a mistyped password costs no PIN and makes
  nothing; the service worker checks it again however it is asked
  (`e2e/keys.spec.ts`). Removing one asks for nothing: a key is never the
  only way in. A vault with no master password opens with this computer's
  own unlock, and a key does not stand in for it there.
- Where there is no device unlock to ask, a key set up here proves the owner
  as the device would: plain text out, a new PIN or a new way in
  (`e2e/keys.spec.ts`).
- It opens Passhold only in the browser where it was set up: its copy of the
  key is in that browser's storage. On another computer it opens nothing
  until it is set up there too, with proof there. Removing the vault, or
  making a new one, takes every key's copy with it.
- What it trades: whoever holds the key and knows its PIN can open Passhold
  wherever it was set up. The key guards its PIN — a FIDO2 key blocks after
  eight wrong ones, and only a reset, which voids every credential on it,
  unblocks it — but only a key that keeps its secret does: an unhardened one
  (a development board) gives it up to whoever holds the key, PIN or not,
  and belongs on test vaults alone. Losing a key leaves the other ways in.
  The settings page says both before a key is added.
- The popup offers the key and waits for the button, unlike the device: a
  key may be in a drawer, and a prompt would stand there waiting for it
  (`e2e/keys.spec.ts`).
- A key opens this vault on this computer; it does not open the Keyrook
  account on another. Passhold's own passkey for new computers is the one
  that unlocks the vault where it was made — a computer let in with it makes
  it that computer's only way in, which a key is never meant to be — so a
  key is not made that passkey. A security key added on account.keyrook.com
  as one of the account's own passkeys is the way meant for that (above).

## While unlocked

- The unwrapped key is kept in `chrome.storage.session`: memory only, wiped
  when the browser closes, and readable only by Passhold's own pages
  (`TRUSTED_CONTEXTS`). The disk never sees it (`e2e/vault.spec.ts`).
- The vault locks after the chosen idle time, when the computer locks, and
  on "Lock". A lock never waits behind a write in progress, and a write that
  finishes after a lock does not put the vault back.
- Idle is counted from the last click, key or wheel in one of Passhold's
  pages, or the popup or Settings opening — which no web page can do. Never
  from a request a page makes by itself: the list, the save prompt and the
  passkey frame are put up by whatever web page they are on, ask what to show
  as they load, and would otherwise hold the vault open for as long as its
  owner is away (`e2e/smart.spec.ts`).
- A copied password is cleared from the clipboard after the chosen time.

## Who may ask the service worker for what

The service worker is the only thing that opens the vault. Chrome stamps
every message with the sender's origin, and that origin — never anything the
message claims — decides what it may ask (`test/sender.test.ts`):

- **Passhold's own pages** (`chrome-extension://<id>`): the vault API.
- **The content script** (the web page's origin): whether to draw its button,
  a token for the list, "a sign-in was just sent", "a checkout was just
  sent", "this frame holds a card's fields", "the list drawn for this frame
  is no longer wanted", and a
  website's request for a passkey (below). Nothing that returns a login, a
  card or an address. It runs in every page; whatever it may ask for, a page
  that takes over its renderer may ask for too.

Nor can the content script reach what Passhold keeps: local storage, where
the sealed vault file and the device's and keys' copies of the key are, is
closed to it as session storage is (`TRUSTED_CONTEXTS`, set at every start
and kept by Chrome across restarts). Open, a page that took over its
renderer could take the file to guess the master password against offline,
or write over the vault or remove it (`e2e/renderer.spec.ts`, which runs in
the content script's own world what such a page would).

Firefox cannot close local storage to content scripts. In the Firefox build
the vault file, the copies of its key and the switches are kept instead in
the extension's own IndexedDB, which belongs to the extension's origin while
a content script has the page's; local storage holds only the theme and when
to ask for a rating (`lib/storage.ts`; `test/storage.test.ts` plays a page
that reads, writes over and removes everything there). Firefox leaves an
extension's databases alone when its owner clears site data, and the build
asks for `unlimitedStorage` so that Firefox does not evict this one when the
disk fills up. It needs Firefox 153, the first that names each document
(`documentId`): the worker learns where a frame is from that stamp and sends
a fill to that one document, as it does in Chrome.

## Filling

1. The person presses the Passhold button in a field. The content script asks
   for a token; the service worker records the frame's document, origin and
   address *as Chrome reports them*.
2. The list is `menu.html`, an extension page framed into the web page inside
   a closed shadow root. It asks the service worker for logins with the token,
   and is answered only from a page in the same tab. A web page cannot frame
   `menu.html` itself, even at the same address (`use_dynamic_url`,
   `e2e/autofill.spec.ts`), and cannot read the frame.
3. Only logins for the frame's own site are listed:
   - a site is its registrable domain from the Public Suffix List, private
     section included, so `alice.github.io` and `mallory.github.io` are two
     sites (`match.test.ts`);
   - a page over plain http is offered only a login saved for exactly that
     origin, never one from the https site (`match.test.ts`,
     `e2e/autofill.spec.ts`);
   - an address or `localhost` matches only its exact origin.
   A cross-site frame inside a page is its own site and is offered its own
   logins, not the page's (`e2e/autofill.spec.ts`).
4. A click in the list goes to the service worker, which checks the login
   against the site again and sends it to that one document by `documentId`.
   The content script checks the origin once more before typing.
5. Only visible fields are filled. A password field hidden beside the real
   one gets nothing (`e2e/autofill.spec.ts`).
6. A list or prompt that the page has covered, faded or transformed will not
   act: IntersectionObserver v2 reports whether the frame is really seen,
   computed by the browser out of the page's reach. Firefox does not compute
   it: there the frame counts as seen, and a decoy laid over the list is
   held back only by the half second below.
7. A click counts only once the frame has been seen, where it is, for half a
   second. A list put up, filled with its rows, or moved — the page scrolled,
   or moved or resized the field — under a pointer already on its way down,
   as the second click of a double click a page asked for, chooses nothing
   (`e2e/autofill.spec.ts`). The content script says when it moves the frame;
   a page that moves it by restyling what holds it, rather than the field,
   goes unseen by that, and is left to the half second from when it appeared.

From the popup, "Fill" goes to the active tab's top frame. Passhold has no
`tabs` permission, so Chrome does not tell it a tab's address, and the
frame's own word for it is never taken — a page that took over its renderer
could name any site, and be handed its login. The frame is asked to check in
instead, and where it is, is what Chrome stamps on that message; the fill
goes to that document alone (`e2e/renderer.spec.ts`).

Nothing fills without a click. There is no fill on page load.

The list may open by itself, so the person does not have to find the button:
when a sign-in field is clicked or reached with Tab, and the vault is open,
and there is something to offer — logins for the frame's own site, or a
strong password for a new-password field. A page's own script focusing a
field does not open it: only a trusted click or key does, and script cannot
make one (`e2e/smart.spec.ts`). Opening the list is all this does; filling
from it still takes a click in Passhold's frame. The answer to "is there
something to offer?" tells a frame whether its own site has a saved login —
which the height of the list told it already, and which the site learns at
the next sign-in anyway.

## Cards and addresses

A card or an address belongs to no site, so the list under a card's or an
address's field offers every one, and fills the one the person clicks; the
list names a card by its network, its last four digits and its expiry, never
its number or its code. The rest is filling as above: the frame that asked,
by `documentId`, its origin checked again before a character is typed, only
visible fields (`e2e/wallet.spec.ts`), and nothing without a click.

- **A card fills only an https page**, as Chrome's own autofill: a page over
  plain http sends it for anyone on the way to read. The list says so, and
  the service worker refuses even when asked directly (`e2e/wallet.spec.ts`).
- **A card fills its own fields, an address its own**: the card's fields of
  the form it was chosen in, never the address beside it, and the other way
  round. A security code a checkout hides as a password is the card's, never
  a password to offer a login for or to save (`e2e/wallet.spec.ts`).
- **A card split across a payment provider's frames** — number, date and code
  each in a frame of their own — reaches every frame of that provider's
  origin in the tab that said it holds a card's fields, and no frame of any
  other origin: a frame of the same origin could read it from the first one
  anyway (`e2e/wallet.spec.ts`).
- **A frame too small to hold the list** has it drawn in the top frame,
  beside it. The frame posts a random word to the top window and sends the
  same word with its request; the top frame draws the list beside the frame
  whose window the word came from. The page can read the word but cannot post
  it from that window, and all a wrong frame would get is the list in the
  wrong place: what is chosen still fills the field's own document. The list
  is the same extension page in a closed shadow root, kept to the frame's own
  box.
- **Search never takes a whole card number**: a card is found by its last
  digits, so its number need not be typed into a search box (`wallet.test.ts`).
- Cards, addresses and notes go to the trash as logins do, travel in backups,
  and are filled nowhere a note is concerned: a note is shown and copied only
  in Passhold's own pages.

**Offering to save what a checkout sent.** When a form is sent — or a
button that says it pays is pressed — the content script reads the card from
its card fields and the address from an address form's, only fields a person
can see: a card number the page hides before the real one is never what is
offered (`e2e/wallet.spec.ts`). They wait in session memory for five minutes,
as a sign-in does, and are checked as anything typed is:

- A card is taken only from an https page, and only when its number adds up:
  a slip of a digit, saved, would be filled in at every checkout after
  (`wallet.test.ts`, `e2e/wallet.spec.ts`).
- One the vault has as it is says nothing; one whose date, code or name
  changed is offered as an update, which keeps the card's own name and notes
  (`wallet.test.ts`).
- The prompt names the card by its network and last four digits and the
  address by its first line; never the number or the code
  (`e2e/wallet.spec.ts`). Saving takes a click there; locked, it waits for the
  popup.
- It can be turned off in General, apart from sign-ins; and "never for this
  site" is not offered, as it would stop the site's sign-ins too.

A card split across a payment provider's frames is not offered: the frames
that hold it are not the one that sends the checkout.

## API keys

A key a program uses to reach a service — Stripe's, GitHub's, a cloud's —
kept as a wallet item (`ApiKeyItem`): the key, the part that is not secret
(an access key's id), the hosts it goes to, how a request carries it, the
variable a command reads it from, its environment and scopes, its dates.

- **Never filled into a page.** No list under a field offers one, and the
  service worker fills a field only with a card or an address of that
  field's kind, whatever id a page names (`fillableWalletItem`,
  `apikey.test.ts`); Android's autofill hands out logins alone
  (`apps/android/test/apikey.test.ts`). A key is copied, read by a command
  (`passhold://vault/item/key`), or, later, used by an agent through Passhold.
- **Sealed as every wallet item is**, a `passhold.wallet` record under
  Passhold's key: the server cannot tell an API key from a card or a note,
  nor read its service, hosts or dates (`apikey.test.ts`). A Passhold from
  before it skips such a record and leaves it alone, as it skips any wallet
  kind it does not know (`mergePulled`).
- **Its expiry is this device's to see.** Expired, or running out within 14
  days, a key is said in its list, on its page and in the checkup; the date
  is sealed, so the server cannot remind anyone, and does not.
- **A key replaced is kept**, as a login keeps its passwords: the last five
  keys and hidden fields' values, in the item, joined across devices so
  neither copy's is lost (`apikey.test.ts`). No page sends that history: an
  edit that carries one plants nothing.
- **Never searched by its key**, nor shown in a list: a list names it by
  its service and environment, or its last four characters when nothing
  else tells two apart.
- **Where it may go is checked as it is saved.** A host is a host, or
  `*.example.com` for one and those under it; a star over a whole suffix
  (`*.com`, `*.github.io`) is refused, as it would hand the key to whoever
  registers a name there. How it is sent is one of four ways, and a header's
  name is an HTTP token, so no line break rides into a request.
- **Its service's mark** is the catalogue's, compiled in (`apikey.ts`, beside
  `brand/catalog.ts`); a key pasted with a service's prefix names the
  service, and nothing is fetched.
- **Imported** from Passhold's own CSV of API keys, 1Password's `.1pux` (its
  API Credentials; only `export.data` is read out of the archive, and a file
  that inflates past the import bound is refused before it is all in memory),
  Bitwarden Secrets Manager's list of secrets, and Bitwarden's export, where a
  login's password starts as a service's keys do or a hidden field is named
  for one: those are offered, and come as keys only where their owner ticks
  them. Exported, after proof as logins are, in a CSV of their own.

## Email aliases

An address at the person's own alias service — SimpleLogin, addy.io or
Firefox Relay — made for one login and forwarding to their inbox, asked for
from the login's form and put in its username (`packages/core/src/alias.ts`).
Free on every plan: nothing asks the plan. Passhold calls the service
itself, with the person's own API key for it: Keyrook runs no mail and its
server never sees the key, an alias or a message (the owner's decision of 1
December 2026). That key is the one to guard. An alias receives a site's
password-reset mail, and whoever holds the key that steers it can point it
elsewhere and take the site's account over: so it is kept like a password
and sent to its own service alone.

- **Kept as an API key**, a wallet item like any other (`aliasKeyDraft`):
  sealed in the vault, synced end to end as a `passhold.wallet` record,
  hidden in every page until asked for, kept in its history when replaced,
  in the trash when deleted. A pasted key is kept only once its service has
  made an alias with it (`keepAliasKey`): a key refused is not saved. It goes
  out in an export with the other API keys, after proof as any export does:
  it is its owner's, and an export holds the password of the mailbox it
  forwards to besides. It is found again by its service's host in the item's
  hosts, never by what a page says.
- **One origin per service, and nowhere else.** `https://app.simplelogin.io`,
  `https://app.addy.io` and `https://relay.firefox.com` are written in the
  code, not read from the item: the key goes there whatever the item's hosts
  say, and a redirect is refused rather than followed — SimpleLogin's key
  rides in a header of its own, `Authentication`, which a browser would carry
  on to wherever a redirect pointed. No cookie, no referrer, nothing cached.
  The extension's `connect-src` names those three beside Keyrook's two
  addresses, the web vault's the two that answer a page, and Passhold for
  Android's native requests go to the account's server and the three alone
  (`mayReach`); the tests hold each list to the same table
  (`test/manifest.test.ts`, `apps/web/test/bundle.test.ts`,
  `apps/android/test/aliases.test.ts`).
- **Asked by the worker, never the page.** In the extension and the web
  vault the page sends `alias/create` with the service and the login's
  addresses; the service worker (the web vault's worker) reads the key from
  the vault itself, asks the service and answers with the alias alone. The
  extension's own pages hold the open vault as they hold every password, the
  key with them, and show it only when asked, as any API key; the web vault's
  are handed it hidden (`hideSecrets`), and none of the pages framed into a
  website holds the vault at all. On Android the page holds the open vault,
  as it does every password, and asks from native code.
- **From a terminal too.** `passhold alias <service>` asks with the key the
  vault keeps, or one typed unseen with `--new-key`, kept as the apps keep
  it once the service took it; it prints the alias before it writes, so a
  key that could not be kept never loses an alias made. It runs behind the
  command line's own plan, as every command does; the apps ask for none.
  Its requests go out through `fetch` itself, never the client that names
  the build to Keyrook's server (`apps/cli/test/alias.test.ts`).
- **Asked for in the extension, service by service.** Each service's API is
  an optional host permission, asked on the click that first asks it for an
  alias, and the service worker checks it again before it sends a thing.
  Chrome then lets the worker reach it whatever the service's CORS says:
  Firefox Relay lets no page but Bitwarden's web vault call it, so the web
  vault leaves it out and says so; from Android's native code there is no
  origin to refuse.
- **Nothing before the button, and only what it needs.** Nothing goes to a
  service until its owner presses "Make an alias". It is told the key and the
  registrable domain of the login's first website (`aliasSite`:
  `accounts.example.co.uk` gives `example.co.uk`; nothing for an address,
  `localhost` or a login with no website) — SimpleLogin as `hostname`,
  addy.io and Relay as the alias's description — so its owner can tell
  their aliases apart there and turn off the one a site leaked. The service
  learns that domain anyway from the first mail the site sends the alias.
  Never a path, a query, a username, a password or anything else of the
  vault. addy.io is first asked which domain its owner made their default,
  since it makes an alias only under one they may use.
- **What comes back is data.** An answer is read as JSON of at most 64 KB,
  and the alias is taken only if it is one email address a form can hold —
  letters, digits and `._+-` before one `@`, a domain name after it
  (`plausibleAlias`) — so no markup, second address, line break or look-alike
  letter becomes a field's value; React writes it as text besides.
- **Said plainly, in Passhold's words.** A wrong key (401), a plan's limit
  at the service (SimpleLogin's 400, Relay's 403 `free_tier_limit`, addy.io's
  403), too many at once (429) and a service not answering (offline, a 5xx,
  20 seconds) each have their sentence, named for the service; anything else
  is "did not make an alias". The service's own words are never shown and no
  refusal carries the key. The form keeps what was typed and the generator
  its password; a key refused is asked for again in place.

## Saving

When a form with a password is sent, the content script reports the
username and password. The service worker keeps them in session memory for
five minutes, decides whether they are new, a changed password, or already
known, and shows the save prompt — another framed extension page, which
shows the username and site but never the password. Saving while locked
waits for the popup to be unlocked. "Never for this site" is remembered in
the vault.

Nothing is offered until the sign-in went through: its password field went
away, or the page moved on to one without a sign-in form. A page that comes
back to its form, keeps it a while, or is left by the person after sending
it most likely refused the password, and a refused password is never offered
— least of all over the right one already saved. A form that names no
username is matched by the username sent on the step before it in the same
tab, or by the password it says it is changing; where the site has several
logins and nothing names one, nothing is offered rather than a guess.

A page can make the prompt appear with whatever it puts in its own fields;
saving still needs a click, and saves only for that page's own site. The
same is true of what it says went through, or of a first step's username: it
can change only what is offered for its own site, in its own tab.

## Websites' passkeys

A site that offers passkeys asks `navigator.credentials`; Passhold answers
the way Google Password Manager or iCloud Keychain do — it makes the passkey,
keeps it in the login for that account, and signs in with it.

1. `webauthn.js` runs in the page's own world before the page, in the top
   frame, and stands in front of `navigator.credentials`. It holds nothing
   and is trusted by nothing: the page can read and replace it. It passes the
   request to `bridge.js`, Passhold's script beside it, which takes a message
   only from its own window — a frame of another site inside the page posting
   to its parent does not speak for the page (`e2e/site-passkeys.spec.ts`).
2. The service worker reads the request as input: every field checked and
   bounded (`webauthn.test.ts`). Where it came from is the frame's origin and
   document *as Chrome reports them*. The site it is for (the relying party
   id) must be that origin's host, or a parent of it within the same
   registrable domain, private suffixes included: `alice.github.io` cannot
   make or use a passkey for `github.io`, nor `example.com` for `com`
   (`webauthn.test.ts`, `e2e/site-passkeys.spec.ts`). Secure pages only, and
   `localhost`. Anything else — another site, a security key, a request
   Passhold cannot read — is left to the browser, which answers as it would
   without Passhold.
   The Keyrook account's page, `account.keyrook.com`, is left out entirely:
   its passkeys answer PRF with what opens the account's root, and so every
   app's key, so `webauthn.js` and `bridge.js` never run there (the
   manifest's `exclude_matches`), and a request for it from anywhere is
   refused (`rpIdFor`). Its answer passes through nothing of Passhold's, and
   a passkey that opens Passhold is never kept in Passhold, where losing the
   computer would lose both (`manifest.test.ts`, `webauthn.test.ts`,
   `e2e/site-passkeys.spec.ts`).
3. The person chooses in `passkey.html`, an extension page framed into the
   page as the list is: the page cannot read which accounts are offered,
   cannot frame it itself, and a covered frame will not act. Or, for a site
   that offers passkeys in its username field's own list (conditional
   mediation), in Passhold's list under the field. "Save it elsewhere" or "Use
   a passkey from elsewhere" hands the request to the browser — its own
   dialog, with iCloud Keychain, Google Password Manager, a phone or a key.
   What comes back looks to the site like the browser's own credential, its
   methods replaceable as the browser's are: GitHub's library replaces
   `toJSON` on it (`e2e/site-passkeys.spec.ts`).
4. The service worker signs. The private key never leaves it: pages are told
   a login has a passkey, for which site and account, and nothing more
   (`e2e/site-passkeys.spec.ts`). What it signs includes the origin Chrome
   reported, so a signature made for one site means nothing to another
   (`webauthn.test.ts`). The answer goes to the document that asked, by
   `documentId`.
5. A passkey is saved before the site hears of it, so the site never holds
   one Passhold lost. One the site makes again for the same account replaces
   it, and the old one goes to the trash, not away. A passkey the site says it
   already holds is not made twice.

Every passkey is P-256, discoverable, and says it is backed up: it lives in
the vault, its backups and the account. The vault being open counts as the
person verified, as in other password managers: they proved who they are to
open it, and choose each passkey in Passhold's own frame. The counter stays
at zero, as synced passkeys' do. Attestation is "none"; a site can tell the
passkey is Passhold's from its AAGUID, and nothing about the person. A CSV
export cannot carry passkeys; a backup does.

A passkey made elsewhere comes in only from Bitwarden's JSON export, and only
as one Passhold would have made: P-256, its private key one WebCrypto signs
with, its count still at zero — a site that has seen a count could take a
zero for a copy — and for a site's own name: never an address, a public
suffix, or the Keyrook account, whose passkeys open Passhold. The page that
reads the file checks each, and the service worker checks again whatever a
page sends (`importLogins`); one that fails is left, and the page says how
many, so its owner keeps the old manager until each site has another
(`bitwarden.test.ts`, `e2e/site-passkeys.spec.ts`).

A locked Passhold puts up its frame — asking to be opened, in its own popup —
only for a site it held a passkey for when last open; every other site's
sign-in is the browser's at once. That list is kept in session memory, gone
with the browser.

Not handled, and left to the browser: requests from frames inside the page,
a site naming another site of its own as related (Related Origin Requests),
making a passkey quietly after a password sign-in (conditional create), and
the PRF and large-blob extensions.

## Plain text out

Exporting asks for proof of the owner even when unlocked — the master
password or recovery key, the device's unlock, or a security key set up
here — and the page says what a CSV file is. Importing reads a file the person chose, bounded in size
and rows, and cleans every field the same way a typed login, card or address
is cleaned; what an exporter writes as JSON (Bitwarden's export, Proton's
cards and identities in a cell) is read only for the fields it names, as
strings, and anything else in it is kept as a note's words or left out,
never run or merged (`csv.test.ts`, `bitwarden.test.ts`). An encrypted
Bitwarden export is refused by name: Passhold asks for no Bitwarden
password, and opens nothing sealed under one.
A login's two-step secret is counted and kept nowhere: the page says how
many the file holds, and where to move them, before the old manager is
deleted with them in it.

## Backups

A backup is the vault file itself, downloaded: sealed exactly as it is on
disk, so it holds nothing readable (`backup.test.ts`, `e2e/backup.spec.ts`)
and is as safe in a cloud drive as on this computer — and as exposed to
password guessing as the vault file, which is why the master password's
strength matters. Making one asks for proof of the owner. It opens with the
vault's secret in use when it was made — the master password, or for a vault
with none, the recovery key: changing either later does not re-lock old
backups, so after one is exposed, old backups are worth deleting.

Restoring reads a file the person chose, which may have been damaged, swapped
or made by someone else, so it is input like any other (`backup.test.ts`):

- Only the fields a vault has are kept, the KDF is bounded as it is for the
  vault on disk — a backup cannot bring a one-iteration KDF onto the device —
  and the payload is sanitised field by field.
- A damaged payload is reported as a damaged backup, a wrong password as the
  backup's password: neither is mistaken for a problem with the vault here.
- Into a browser with no vault, the backup becomes the vault, sealed afresh.
  Into one with a vault, it must be unlocked, and the backup's logins are
  added: nothing is removed, a login both have keeps the newer edit, and the
  other password goes into its history. Settings stay the vault's own.

## The checkup and site marks

The checkup — weak passwords, passwords used for more than one login, a
backup missing or behind — is worked out in the page from the vault, and
nothing is sent anywhere for it. The breach check beside it is the exception,
run only when its owner presses it (below). "Change" opens the site's
own `/.well-known/change-password` address in a new tab: a visit the person
chooses, not a request Passhold makes.

The mark beside a login is compiled into the extension (NOTICE.md) and chosen
by the login's own websites, never fetched: an icon requested at display time
would tell whoever serves it every site its owner has an account on. A login
saved for a look-alike host does not wear the real site's mark
(`checkup.test.ts`).

## What the paid plans add

Each runs the Keyrook account's flows (`packages/core/src/account/paid.ts`,
tested against the account's own server from the kit in
`packages/core/test/paid.test.ts`, the extension in `e2e/paid.spec.ts`). The
plan is the server's to say: a feature it does not hold is refused there, in a
sentence placed in `background/sentences.ts`, and nothing is deleted for it.
Passhold reads the plan (`GET /account/billing`) as it syncs, only to know what
to offer, and keeps it on the account link: a server that cannot be asked
leaves the last answer standing (`e2e/paid.spec.ts`, the plan). Until the
server says it sells plans (`offered`), a page shows nothing of a paid plan,
not even that a feature is part of one; a plan held from before is honoured
either way (`e2e/paid.spec.ts`, a server that sells no plans yet).

- **2FA codes**, from the link the account keeps between Keyrook Authenticator
  and Passhold. The link is turned on on the account page alone; Passhold
  sends its owner there. Its records are sealed under a key both apps hold
  and nothing else does, bound to their place and revision: a record the
  server moved or replayed does not open, and shows no code. A code goes with
  a login by the site its websites name, never by anything the server says.
  The codes are read at each sync and kept in session storage, beside the
  vault's key and gone with a lock, so opening a login asks the server
  nothing (`e2e/paid.spec.ts` watches for it). A page is handed the code it
  shows now and when it changes, never the secret, which the suite looks for
  in what a page gets and on disk.
- **Send.** What is sent is sealed here, under a key the link's secret (and
  the password, if one is set) derives, and the link is shown once and kept
  nowhere. The server holds nothing it could read (`paid.test.ts` reads its
  table). A copy of a login is plain text out, and asks for proof first, as
  an export does. Text and files are sealed in the page that read them, each
  file under a key of its own that only the sealed text holds; the page puts
  the files where the server says, and the service worker, asked first for
  the plan, makes every call to the account (`send/begin`, `send/finish`,
  `send/cancel`). A Send whose files do not all arrive is deleted again. The
  store learns sealed sizes; `e2e/paid.spec.ts` reads what it was sent.
- **The breach check**, on a plan that holds it — the service worker asks the
  plan before anything is hashed, never learning it from the server's refusal
  (`e2e/paid.spec.ts`) — and run only when its owner presses it. Each password's
  SHA-1 is made in the service worker; the first five characters of each go to
  Keyrook, which asks Pwned Passwords, and the rest is matched here
  (`paid.test.ts` reads every request it made). Keyrook learns those five
  characters per password, which narrow nothing down to one password, linked
  to the account that asked.
- **A shared vault this account may only view** is filled and copied from,
  and refused every change in the service worker, whatever a page sends; its
  records are never sent up (`e2e/family.spec.ts`). A record not signed by
  someone who may edit it does not open, and shows as an item that does not.
- **Emergency access.** Passhold makes its own box of the account's contact
  key as it syncs, and hands over only to a contact whose key was compared
  here, on both screens. A key the server swaps in after that is a code to
  compare again, and nothing is sealed to it (`paid.test.ts`). What it hands
  over is never Passhold's key, which also opens the account's contact key,
  pins, a family's and a link's keys: it is the key Passhold's records are
  sealed under, drawn from Passhold's key one way (HKDF), by the account's
  code (keyrook-account's design of emergency access, *A key that only reads*). One for
  the key's generation now and, while this browser still moves records off a
  key it replaced, one for that key's too, so a contact reads the whole vault
  through a replacement; a deletion left under the key before is not seen.
  Nothing is handed over from, or read with, a key this browser does not
  vouch for or must replace. The contact reads the grantor's vault, once
  access opens, read only, with a key that only decrypts and never leaves
  the service worker — every kind of item as it is kept, never a passkey's
  private key, nor the versions a page would ask of the contact's own vault.
  Files show too, read only: a page is handed a file's key only for the one
  it opens, from a record of the grantor's the worker opened, and fetches it
  through the grant (`downloadEmergencyFile`'s address). Each claim is tried
  by a server that hands the box over as another generation, by keys left
  unvouched, and by a key that opens Passhold's records and nothing else
  (`paid.test.ts`, `e2e/paid.spec.ts`). Settings shows emergency access as
  the last sync saw it, so opening it asks the server nothing.
- **Files kept with an item** (`packages/core/src/account/files.ts` and
  `vault/attachments.ts`).
  A file is sealed on the device that adds it, by the account's own flow,
  under a key made for that file alone; the bytes go straight to the store
  and the server learns a size, never a name, a type or a key. The key and
  the name are kept in the item's own sealed record, so a file opens for
  whoever opens the record and for no one else, and travels as its item does.
  Its seal binds each 1 MiB chunk to the file's id, its place and how many
  there are, and the item names the file's size besides: a store or a server
  that hands back another file, a changed byte, chunks moved or a file cut
  short is refused, and nothing is saved (`packages/core/test/files.test.ts`,
  `apps/cli/test/cli.test.ts`, `e2e/paid.spec.ts`). In the extension the page
  its owner is looking at moves the bytes and runs the flow, while every call
  to the account goes through the service worker, which holds the session
  and decides which item, and which vault's store, a file is for. Pages are
  handed a file's key only for the one being opened. A picture or a text is
  shown as an image or as text, never as a page of Passhold's own; anything
  else is saved, typed as plain bytes. A file is chosen in Settings: a popup
  closes when a file chooser opens over it. Two devices adding or taking off
  files at once lose none of them: a copy that lacks a file never takes its
  key from another, and a file taken off is named in the item, so a copy from
  before does not bring it back. A file no item names any more — taken off,
  or its item's trash emptied — is deleted in the account after the record
  that no longer names it has gone up, and tried again at each sync until the
  account says it is gone. In a shared vault, only an organiser deletes one.
  An item with files does not move into a shared vault: they are its owner's
  in the account, which no one else in the family may read. On a plan that
  has ended, what is kept still opens and deletes; only adding stops. The
  store is a Cloudflare R2 bucket of Keyrook's, named in `connect-src` by
  the account's R2 address (`FILES_STORE`, `scripts/api.mjs`), under which
  each of Keyrook's buckets is a path; the server signs an address for one
  file, for minutes.

## The command line

`passhold` (`apps/cli`, a paid feature) runs the same account flows as the
extension, against the account's server, tested against the one from the kit
(`apps/cli/test`).

- **Nothing a login holds is written to disk.** The terminal keeps which
  account is signed in, its session, and the unlock: Passhold's key sealed
  under a key that exists only in the shell's `PASSHOLD_SESSION`, its end
  sealed with it, so a file edited to last longer does not open. Every command
  pulls the sealed records and opens them in memory (`cli.test.ts` reads the
  folder for every secret it put in).
- **Plain text out asks for its owner again**, as in the extension: an export
  and a copy of a login sent by link take the account's password or the
  recovery key, which must open the very key the unlock holds.
- **A family's shared vaults** are opened as the extension opens them
  (`openFamily`): on its first look it takes the roster as the account page
  does; after, the roster is checked against what this terminal pinned the
  time before, kept sealed under Passhold's key, and a family key or a member
  key it has not seen is taken only once its owner compares codes
  (`passhold compare`). Someone the roster stops listing is named on every
  command until `passhold vaults` has shown it. A vault this account may only
  view is never written: the command refuses, and past it the flows sign
  nothing and the server takes nothing (`family.test.ts` goes past the
  command's own check). Nothing is sealed under a key someone gone still
  holds; a deletion goes to the shared trash, and nothing here empties one.
- **The SSH agent** lists and signs; it hands out no key and takes none
  (`ssh-add` is refused). It listens on a socket only its owner may open
  (mode 600, in their own folder) or, on Windows, on OpenSSH's named pipe.
  Each signature is asked for first — in a dialog, through `SSH_ASKPASS`, or
  in its terminal — and it will not start where it cannot ask unless told to
  sign without asking (`--no-confirm`). The question says which key, and the
  user name or `ssh-keygen` namespace the request names, made one short
  line so a crafted name cannot write the question. The key offered is the
  one the private key's own fields make; a file whose public key in the clear
  says otherwise is refused. It stops when Passhold is locked or the unlock
  ends (`agent.test.ts`, with OpenSSH's own `ssh-add` and `ssh-keygen`).
  Any process running as its owner may still ask, and is asked about.

## Passhold for Android

A first build (`apps/android`, Capacitor): the account's logins, read and
filled, never changed on the phone; and its API keys, read, copied, made and
changed. It reaches the account's server from
native code with no origin and names itself `passhold-android/…`; the
WebView's pages come from the package. Its native requests go to that server
and the three email alias services' APIs and nowhere else (`mayReach`).

- **Kept on the phone only behind a fingerprint.** Signed in, the vault is in
  memory and gone with the app. Its owner may keep it (`src/phone.ts`): one
  file in the app's no-backup files, plain JSON whose payload — the logins,
  Passhold's key in the account, the session's tokens — is AES-256-GCM under
  a data key drawn for the phone and bound to the file's id. The data key is
  sealed by a key in Android's keystore made for strong biometrics only, on
  every use, and thrown away by Android when a fingerprint is added: someone
  who learns the phone's PIN cannot enrol a finger and open Passhold
  (`PhonePlugin.java`). Android 11 and later; before that, or with no
  fingerprint, nothing is kept and the account opens the vault each time.
  `test/phone.test.ts` looks for every secret in what is written and tries
  other keys, spliced payloads and a flipped bit. A session the server no
  longer takes ends the kept copy at the next read; the app locks itself
  five minutes out of sight.
- **Filling another app** goes through Android's autofill. The service holds
  nothing: it offers one row, "Passhold", locked; choosing it opens the app,
  which asks for the fingerprint, and only the login chosen there comes back,
  to the fields Android found in the asking screen, never fields the page
  names. In a browser the logins of the page's own site are put first, matched
  as the extension matches; in an app none is put forward. A copy to the
  clipboard is marked sensitive and cleared after the vault's clipboard time.
- **Websites' passkeys** through Credential Manager (Android 14 and later).
  Only a browser on Google Password Manager's own list
  (`res/raw/passkey_browsers.json`, its release builds only, refreshed by
  `scripts/passkey-browsers.ts`) is believed when it names the page; Android
  checks its package and signing key. Any other app asks for itself, and no
  website's passkey is for it. The signature is made in the app, for the
  site the request comes from, as the extension's worker makes it
  (`test/vault.test.ts`).
- **An API key made or changed on the phone goes to the account at once**
  (`writeOne` in `src/phone.ts`): the account read again, that one record
  sealed under Passhold's key at the revision after the account's, nothing
  else written, then read back. Another device's edit made a moment before
  is gone over, not lost; the phone never holds a change of its own unsent,
  so a server restored from a backup still reads it afresh
  (`test/apikey.test.ts`).
- **No page but its own, and no plan.** Google Play takes the payment for
  what an app sells, and Passhold's plans are sold on the web: the app never
  points there. The WebView loads the app's pages and nothing else — a link,
  a script, a redirect opens nothing, not even in a browser
  (`PhonePlugin.ownPage`, `PageLockTest.java`); the one page opened, in the
  browser sheet, is a Google or GitHub sign-in started at the account's
  server (`sheetMayOpen`); no word on a screen names a plan or a price
  (`test/links.test.ts`).

## Passhold's web vault

The vault in any browser, phones first, at `vault.keyrook.com`
(`apps/web`): a page of Passhold's own, apart from the account's page, on an
origin of its own. It is a Passhold device as the extension is one: it signs
in with the account's flows, opens Passhold's key as any Passhold does, and
reads and writes the account's sealed records with the same code
(`@passhold/core`: `applyMutation`, `syncOwnRecords`, `syncFamilies`). What
any Passhold takes from the server, it takes; what none takes, it does not.

- **Where the keys live.** A dedicated worker the page starts holds
  Passhold's key, the records key and the opened vault, for as long as the
  vault is unlocked (`src/worker/engine.ts`). The screens describe a change
  and the worker applies, seals and sends it, as the extension's service
  worker does. The screens are handed less than the extension's pages are:
  besides what no page is handed (`pageView`: a website's passkey's private
  key, a file's key, the account's key or its session), every hidden value
  stands hidden (`hideSecrets`) — a password and those it replaced, a hidden
  field, a card's number and code, an SSH key's private half, and each of
  them in an item's versions. One is asked of the worker as it is shown or
  copied (`item/reveal`), and an item's own values are handed whole only to
  its edit screen (`item/full`), still without the passwords it replaced or
  its versions, which an edit never sends; a value hidden again is let go.
  Both are asked of the place the screen shows — the vault's own or one
  shared vault (`itemAt`) — never by id alone: a member who writes to a
  shared vault may give an item the id of another member's own, whose Edit
  would otherwise load that member's password and save it into the family
  (`test/hold.test.ts`). So are a file's key, the item a file is added to
  and the login a 2FA code is matched with (`files/open`, `files/begin`,
  `codes/forLogin`); the extension asks the same way, and for a Send of a
  login's copy, whose settings-tab address names the place too — so a
  shared item under the id of one of the person's own is never handed their
  own file, code or password (`test/launch.test.ts`,
  `packages/core/test/mutation.test.ts`).
- **A lock ends that worker** and starts an empty one, which opens nothing
  until the password, the recovery key or a passkey opens it again. The
  screens drop every item at once; the worker is first let send what was
  changed and not yet sent — ten seconds at most — and the lock screen says
  so when a change could not go. Leaving the page ends it at once, sent or
  not: a change goes up the moment it is made, and again as the tab is
  hidden, and a computer's browser asks before a tab is closed on one. It locks
  after the minutes chosen without a key, a tap or a click (15 unless
  chosen; 1 to 60, never "never"), after more than a minute hidden — a minute
  lets a person copy a password into another app and come back — and when
  the page is left, so a page the browser restores from its back-forward
  cache opens locked. A tab hidden past the minute locks while it is still
  hidden, at the first tick of its timers the browser runs (slowed, in a
  hidden tab), and is compared again as it is shown where they were frozen:
  nobody has to show a tab left behind for its keys to go (`test/lock.test.ts`).
  A lock watches the worker, not the screen: a worker that may hold keys
  before any screen says open — a password's, waiting on the second step, or
  an unlock or a sign-in under way, which would open the vault after the
  lock — is ended as an open vault's is, and a second step left five minutes
  lets its keys go by itself. A reload opens locked. Five wrong passwords at
  a locked tab sign it out; a password or recovery key refused goes from its
  field. `e2e/vault.spec.ts` tries each.
- **Twelve hours.** The sitting ends twelve hours after its sign-in, open or
  locked, whatever the server says (`sittingLimit`): the worker drops
  everything, the tab signs out, and the server is told. The server's session
  ends then too, but an open vault whose network is gone would otherwise go
  on showing what it holds. The time is kept with the tab's sign-in; one kept
  without it is not taken.
- **What it keeps.** In the tab's `sessionStorage` only, under
  `passhold.web.session`: the session's tokens, when it was signed in, the
  account's id and address, the tab's device id, the lock time chosen and
  the wrong tries so far; and,
  only across a Google or GitHub sign-in's redirect, `passhold.web.oauth`.
  Nothing in `localStorage`, IndexedDB or caches, and no service worker:
  every sitting reads the records again. Closing the tab ends the sitting,
  and twelve hours end it in any case. A
  string a screen showed is freed when the browser collects it, which no
  page controls.
- **What Passhold on a computer keeps between sittings, and the vault does
  not:** the root and the families it pinned, read again from what
  Passhold's key opens in the account; what it knows of each record's
  revision, read again from the start; when a login was last used, and the
  vault's own settings (the generator's, the lock's), which the vault does
  without; the account's recovery key kept in the vault, which the web vault
  never shows; files no item names, deleted by the next Passhold that syncs
  as by this one.
- **What it cannot catch, keeping nothing:** a root or a key the account
  had before, replayed. Every sitting is a first unlock: the password opens
  an older root's wrap as readily as the newest, and the vault has no
  record of roots it moved off, nor of the chain it last checked, to refuse
  an older root, or an older key and its binding under the same root. It
  takes what checks under the root it opened, as any device that never saw
  the newer one would (a fresh browser on the account's page included).
  Passhold on a computer keeps both and refuses them. A device with no
  memory is outside what the root's word stops (keyrook-account's design,
  *What it does not stop*, decision 10); after
  a leak, the new password the root change asks for is what keeps a replay
  from opening here.
- **Unlocking.** The account's password, typed in the page itself: the
  root's password wrap opens here, with no new sign-in and no second step.
  Whatever proves or opens with the password — signing in, unlocking, the
  agents' approvals — derives its keys only with the
  account's own parameters: a prelogin answer asking for fewer rounds than
  the account's 600,000, a shorter salt, or a count no browser would finish
  is refused before anything is derived or sent (`deriveAccountKeys` in the
  core, `test/hold.test.ts`).
  Or the account's recovery key. Or one of the account's passkeys, whose PRF
  answer opens the root in the worker and is never sent — offered only where
  the browser says it honours the account's page's list of its related
  origins, and on an iPhone from iOS 18.4. Signing in asks the second step
  when the account has one; Google and GitHub prove who signs in, never what
  opens the data.
- **The served code.** Its policy: its own scripts and the account's two
  addresses, and the two email alias services whose APIs answer a page
  (Email aliases, above), nothing else — no framework or font loaded at run time, no
  analytics — with Trusted Types required, so no markup is ever written into
  the page (`headers.mjs`). Every script and stylesheet `index.html` loads
  carries its `integrity`. Not minified, and the same bytes from two builds
  of one tag, so anyone can rebuild it and compare each file with the list
  of hashes published beside the tag. `test/bundle.test.ts` reads the built
  page for anything it must not hold, and is shown to catch each kind
  planted in a copy.
- **What it does not do.** It fills no other site — a page cannot reach
  another site's fields — and signs in to no website with a stored passkey.
  It sets nothing up and sends no plain text out: import, export, backups,
  Send, emergency access and managing a family stay in the extension and on
  the account's page. It opens a family it has no copy for only at a
  sign-in, with the root that sign-in opened and a Passhold key the root's
  word names (A family's shared vault, above); with a key the root never
  named, the family is sent to the account's page, which gives Passhold one.
  No page asks it to open a family with the password: the worker refuses the
  request, whatever a page sends (`test/launch.test.ts`,
  `e2e/vault.spec.ts`).
- **The extension stays out of it.** No script of Passhold's runs on the
  web vault (`scripts/manifest.mjs`): nothing offered to be saved or filled
  there, and no passkey request of that page — the account's passkeys —
  taken by Passhold's passkey provider. The worker refuses anything from that
  origin besides (`e2e/autofill.spec.ts`).

## Passhold for desktop

An app for Windows and Linux, and for macOS once Apple has signed it
(`apps/desktop`, Tauri 2): the web vault's screens and worker in a window of
its own, with the vault kept on the computer, an SSH agent and the command
line's unlock. Its window is drawn by the system's own web view — WebView2 on
Windows, WebKitGTK on Linux, WKWebView on a Mac — and talks to nothing but
the app.

- **Where the keys live.** One worker in the window holds Passhold's key, the
  records key and the opened vault, as the web vault's does
  (`src/worker.ts`, the web vault's engine): the screens are handed every
  hidden value hidden, and a lock ends the worker and starts an empty one.
  The Rust that carries the window holds no key of the account's and runs
  none of its flows: it moves the sealed vault file, makes the requests,
  draws the tray and listens at the doors below. On its first sign-in on a
  computer (with no vault file kept on disk yet), it has no prior record of
  roots or keys, so like the web vault it cannot detect an older root or
  older bound key replayed by the server (keyrook-account's design, *What
  it does not stop*, decision 10). Once
  the vault file is kept on disk, it keeps what it vouches for (`held`, the
  chain, and its root record), binds a grandfathered key on its first
  password unlock, and hands the command line only a key it vouches for
  (`apps/desktop/test/binding.test.ts`).
- **The network.** The window reaches nothing itself: its policy allows the
  app's own commands alone. Every request goes through one command of the
  app's (`src-tauri/src/fetch.rs`), which reaches the account's server and
  Keyrook's file store, both fixed when the app is built, and nothing else,
  redirects refused. The requests carry no origin — a Tauri window's is the
  same in every Tauri app — and name the build (`x-keyrook-client:
  passhold-windows/…`, `passhold-linux/…`, `passhold-macos/…`). Signing in
  with Google or GitHub opens the person's own browser, never a window of
  the app's; the answer comes back on 127.0.0.1, for the state the window
  asked for, and is worth nothing without the verifier the window kept
  (`src-tauri/src/browser.rs`, its tests).
- **What it keeps.** The vault file the extension keeps (`VaultFile`), sealed
  under a data key bound to the vault's id, in the app's folder in its
  owner's profile (`700`, the file `600`, on Linux and macOS). Sealed in it:
  the items, Passhold's key in the account and the session's tokens, which
  never reach the window. The data key is wrapped under the account's
  password (`passwordIs: 'account'`), and under Windows Hello where its owner
  turned it on. It opens offline, and a wrong password signs nothing out. An
  account with no password keeps nothing yet: it opens online, with its
  recovery key, each time (`src/vault.ts`). The app's own checks read the
  file on each system for every secret they put in, and open it with the
  server stopped.
- **The fingerprint.** On Windows, a key Windows Hello makes for Passhold
  signs a fixed challenge bound to the vault's id, and the signature, through
  HKDF under `passhold:v1:desktop-hello`, opens the device's copy of the data
  key (`src-tauri/src/hello.rs`; the label's vector in
  `packages/core/test/hello.test.ts`). Windows Hello takes its PIN as well as
  a face or a finger, and keeps its key when a finger is added; the app says
  so before it is turned on. On a Mac, once released: a key made in the Secure
  Enclave for Touch ID alone seals 32 random bytes that open that copy, never
  the Mac's password in a finger's place, and gone when a finger is added or
  removed (`src-tauri/src/touch.rs`). On Linux there is none: the password
  opens it. Passhold never sees a finger or a face.
- **It locks** after the minutes chosen without the person's own hand — a
  key, a click, an answer to one of its questions; 1 to 240, never "never" —
  and never because a program asked something; when the screen locks, the
  session is switched or disconnected, or the computer sleeps, by the
  system's own word and by a gap between the wall clock and the monotonic one
  (`src-tauri/src/watch.rs`, its tests); on Lock and on Quit.
- **Who may ask.** Two doors, each for its owner alone: a socket `600` in a
  `700` folder, `~/.config/passhold`, on Linux and macOS; on Windows a named
  pipe whose access list names only its owner, remote clients refused, made
  first or not at all. SSH programs, for a signature: any, named by the
  process the system says is at the other end and the app it runs in, never
  by what the request says (`src-tauri/src/doors.rs`, its tests). The
  command line, for an unlock: on Windows only a program whose Authenticode
  signature is issued to BRICK IT ALL LLC, on a Mac only one Keyrook's team
  signed, checked before the person is asked anything; on Linux any program
  of its owner's, which the question says. Until Keyrook's own command line
  is signed so, no terminal on Windows or a Mac is unlocked through the app:
  each types its password, as without it. Each request is asked about, one
  question at a time, and a minute without an answer is a no; where Windows
  Hello opens the vault, the yes is a Windows Hello signature the worker
  checks, so a program that drives the screen cannot answer. "This program,
  this key, until Passhold locks" is the one other choice, and ends with the
  worker. A lock ends every unlock the app handed out, and the doors answer
  nothing until it is open again.
- **The SSH agent** lists and signs with the code the command line's runs
  (`packages/core/src/sshagent.ts`, `packages/core/test/sshagent.test.ts`): it
  hands out no key and takes none, and the private keys never leave the
  worker. Ed25519 is WebCrypto's where it signs and a bundled one's where it
  refuses, the same bytes either way. A request through a forwarded agent, as
  OpenSSH's `session-bind` proves it, is asked each time, its host named.
- **The command line through the app** is handed Passhold's key wrapped for
  a key the terminal drew for this asking, as a Passhold browser wraps it at
  a pairing, for its own minutes at most: Rust carries the wrap and cannot
  open it. The command line takes it only if it opens Passhold's pin, keeps
  its own session with the server, and `passhold approve` never takes it
  (`apps/cli/test/app.test.ts`).
- **Both are paid,** as the command line is: the worker asks the server for
  the plan first, and a plan that ends deletes nothing.
- **The served code** is bundled into the program, not minified: its own
  scripts under a policy that names nothing else, with Trusted Types where
  the web view has them, no `eval`. The window navigates nowhere and opens no
  other window; only Keyrook's own `https` addresses open, in the person's
  own browser (`src-tauri/src/main.rs`; the rule's tests in
  `src-tauri/src/browser.rs`).
- **Built from a tag, twice.** Each release is built from its tag on
  GitHub's runners, and built again from this public tree's copy of the tag;
  each build writes the SHA-256 of its program and of every file of its
  window, and the release says for which systems the two matched. Its
  packages' hashes are published beside it (`SHA256SUMS`).
- **Updates** are taken only signed with the updater key the build trusts
  (`packaging/updater.pub`), for the very version announced, so an older
  signed release cannot be passed off as a newer one; nothing is installed
  but on its owner's click. The key's private half is its owner's alone,
  never on a build machine: each release is signed on their own computer after
  its hashes are compared, and its signatures checked against the public
  half before it goes out (`apps/desktop/test/release.test.ts` tries a
  changed file, another key, an older version and a moved comment). Checking
  tells keyrook.com the address and the version asking, and can be turned off
  in the tray. On Windows a release is also signed with Authenticode once
  Keyrook's certificate exists; until then Windows warns of an unknown
  publisher, and the updater's signature is the one that holds.
- **What a program running as its owner can still do:** ask, and be asked
  about; run the signed command line once a terminal is unlocked; read the
  app's memory on Windows and Linux, as it can a browser's; point SSH at
  another agent. Malware stays in Not defended against.

## Not defended against

- Malware on the computer, or another extension with broad permissions.
- Someone at the browser while it is unlocked.
- A weak or reused master password, against someone who has the vault file.
- A site that is itself compromised: it is the site the login is for.
- A page learning that Passhold is installed. The passkey script stands in
  front of the browser's methods without changing how they look — on the same
  prototype, with their names, lengths and "[native code]"
  (`e2e/site-passkeys.spec.ts`) — because anti-bot checks that see a replaced
  function fail the sign-in they guard. A page set on finding out still can,
  as with every password manager that offers passkeys. It learns nothing of
  the vault from it — at most, from a sign-in it starts, whether Passhold
  holds a passkey for its own site, which it would learn the moment the
  person signs in.
- Bot checks are left alone: no script of Passhold's runs in Cloudflare's
  Turnstile or challenge pages, reCAPTCHA or hCaptcha, and on any page the
  field button is drawn only once a sign-in field needs it
  (`e2e/autofill.spec.ts`). Anything a script changes in such a check can fail
  it, and with it the sign-in around it.
