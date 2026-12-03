/**
 * Passhold for macOS, made ready to hand out: the app
 * `npm run build -w @passhold/desktop` left — one program for Apple silicon
 * and Intel, for the official server — signed with Keyrook's Developer ID and
 * the hardened runtime, notarized by Apple and its ticket stapled; then a disk
 * image holding it, signed, notarized and stapled too; its SHA-256; and the
 * Homebrew cask that names it. Into .tmp/desktop-release/<version>/.
 *
 *   node apps/desktop/scripts/mac-release.mjs              signed ad hoc, nothing sent to Apple: to try
 *   PASSHOLD_CODESIGN_IDENTITY="Developer ID Application: BRICK IT ALL LLC (<team>)" \
 *     node apps/desktop/scripts/mac-release.mjs --notarize the release
 *
 * The Developer ID's private key stays in this Mac's Keychain, where codesign
 * uses it; notarytool reads the App Store Connect key from the Keychain too,
 * under the profile its owner stored (apps/cli/scripts/notary.mjs). Nothing
 * secret passes through here.
 *
 * Nothing is published from here: not the disk image to the repository's
 * releases, not the cask to Keyrook's tap. Each is outward-facing, and its
 * owner's to do once they have looked at what is here.
 *
 * The app needs no entitlement: its web view's JavaScript runs in Apple's own
 * process, and Touch ID's key is kept in the vault's file, not the keychain
 * (src-tauri/src/touch.rs), so no provisioning profile either. The hardened
 * runtime is on with no exception, and a build that asks for any is refused.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { notarize, notaryProfile, staple } from '../../cli/scripts/notary.mjs';
import { HOMEPAGE, REPOSITORY } from '../../cli/scripts/packaging.mjs';
import { OFFICIAL_API } from '../../extension/scripts/api.mjs';
import { APP_IDENTIFIER, appRequirement, checkTeam, macApp } from './apple.mjs';

const here = resolve(import.meta.dirname, '..');
const root = resolve(here, '../..');
const args = new Set(process.argv.slice(2));
const { version } = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'));
const target = process.env.CARGO_TARGET_DIR ?? resolve(root, '.tmp/target-desktop');
const built = resolve(target, macApp(true));
const OUT = resolve(root, '.tmp/desktop-release', version);
const say = (line) => process.stdout.write(`${line}\n`);
const run = (command, rest) => execFileSync(command, rest, { stdio: 'inherit' });
const read = (command, rest) => execFileSync(command, rest, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

/** The tag a desktop release is built from, and where its disk image is downloaded. */
export const tagOf = (release) => `desktop-v${release}`;
export const dmgOf = (release) => `Passhold-${release}.dmg`;

/** The cask for Keyrook's tap (`brew install --cask keyrook/tap/passhold`): the disk image, by its SHA-256. */
export function homebrewCask(release, sum) {
  return `cask "passhold" do
  version "${release}"
  sha256 "${sum}"

  url "${REPOSITORY}/releases/download/desktop-v#{version}/Passhold-#{version}.dmg",
      verified: "${REPOSITORY.replace(/^https:\/\//, '')}/"
  name "Passhold"
  desc "Password manager by Keyrook, with an SSH agent"
  homepage "${HOMEPAGE}"

  livecheck do
    url :url
    regex(/^desktop[._-]v?(\\d+(?:\\.\\d+)+)$/i)
    strategy :github_releases
  end

  auto_updates true
  depends_on macos: ">= :big_sur"

  app "Passhold.app"

  zap trash: [
    "~/Library/Application Support/com.keyrook.passhold.desktop",
    "~/Library/Caches/com.keyrook.passhold.desktop",
    "~/Library/Saved Application State/com.keyrook.passhold.desktop.savedState",
    "~/Library/WebKit/com.keyrook.passhold.desktop",
  ]
end
`;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  if (process.platform !== 'darwin') throw new Error('The Mac’s app is signed on a Mac.');
  const identity = process.env.PASSHOLD_CODESIGN_IDENTITY || null;
  const team = identity ? checkTeam(process.env.PASSHOLD_APPLE_TEAM ?? /\(([A-Z0-9]{10})\)$/.exec(identity)?.[1]) : null;
  if (args.has('--notarize') && !identity) throw new Error('--notarize sends Apple an app signed with the Developer ID: name it in PASSHOLD_CODESIGN_IDENTITY.');
  // BUILT_FROM names a commit: a release whose files differ from it would name one it was not built from.
  const changed = read('git', ['-C', root, 'status', '--porcelain', '--untracked-files=no']).trim();
  if (args.has('--notarize') && changed) throw new Error(`What is checked out differs from ${read('git', ['-C', root, 'rev-parse', '--short', 'HEAD']).trim()}: commit it, build again, then release.\n${changed}`);

  // --- what was built ------------------------------------------------------------------------------
  const binary = join(built, 'Contents/MacOS/passhold-desktop');
  if (!existsSync(binary)) throw new Error(`No app at ${built}: npm run build -w @passhold/desktop first.`);
  const halves = read('lipo', ['-archs', binary]).trim().split(/\s+/).sort().join(' ');
  if (halves !== 'arm64 x86_64') throw new Error(`${binary} holds ${halves}, not one program for Apple silicon and Intel.`);
  const plist = (key) => read('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, join(built, 'Contents/Info.plist')]).trim();
  if (plist('CFBundleIdentifier') !== APP_IDENTIFIER) throw new Error(`The app is ${plist('CFBundleIdentifier')}, not ${APP_IDENTIFIER}.`);
  if (plist('CFBundleShortVersionString') !== version) throw new Error(`The app says ${plist('CFBundleShortVersionString')}, the package ${version}: build it again.`);
  // Only the official build goes out: one made for the kit's server, with the checks in it, or with the checks' updater key, never does.
  // The checks' code reads PASSHOLD_PROBE_* from its surroundings, and is compiled into no other build; their commands'
  // names are no sign of them, since every build lists every command's permission (src-tauri/build.rs).
  const made = existsSync(join(built, '../passhold-build.json')) ? JSON.parse(readFileSync(join(built, '../passhold-build.json'), 'utf8')) : {};
  const bytes = readFileSync(binary);
  if (made.api !== OFFICIAL_API || made.probe !== false || made.testUpdater !== false || !bytes.includes(Buffer.from(OFFICIAL_API)) || bytes.includes(Buffer.from('PASSHOLD_PROBE_'))) {
    throw new Error(`${binary} is not the build for ${OFFICIAL_API} (${JSON.stringify(made)}): npm run build -w @passhold/desktop, with nothing else.`);
  }
  // A release names Keyrook's team for the command line's door: a build without it hands a terminal nothing on a Mac.
  if (team && !String(made.cliRequirement ?? '').includes(`"${team}"`)) {
    throw new Error(`The app was built without PASSHOLD_APPLE_TEAM=${team}: the command line's door would refuse Keyrook's own program. Build it again with it.`);
  }
  if (!made.cliRequirement) say('This build names no team for the command line: on a Mac, every terminal will type its password.');
  if (!made.updates) say('This build checks for no updates: PASSHOLD_UPDATER_PUBKEY, the owner’s public key, was not given.');

  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  const app = join(OUT, 'Passhold.app');
  // ditto keeps what a bundle is made of, as cp does not.
  run('ditto', [built, app]);

  // --- signed -------------------------------------------------------------------------------------------
  // The program first, then the bundle around it: a signature covers what it holds, and --deep is not how Apple asks for it.
  const sign = (path) => run('codesign', ['--force', '--sign', identity ?? '-', '--options', 'runtime', ...(identity ? ['--timestamp'] : []), path]);
  sign(join(app, 'Contents/MacOS/passhold-desktop'));
  sign(app);
  run('codesign', ['--verify', '--strict', '--deep', '--verbose=2', app]);
  const shown = spawnSync('codesign', ['--display', '--verbose=2', app], { encoding: 'utf8' }).stderr;
  if (!/flags=0x10000\(runtime\)|flags=0x10002\(adhoc,runtime\)/.test(shown)) throw new Error(`The app is not signed with the hardened runtime alone:\n${shown}`);
  const entitlements = spawnSync('codesign', ['--display', '--entitlements', '-', '--xml', app], { encoding: 'utf8' }).stdout.trim();
  if (entitlements.includes('<key>')) throw new Error(`The app asks for entitlements it does not need:\n${entitlements}`);
  if (team) run('codesign', ['--verify', '--strict', `-R=${appRequirement(team)}`, app]);
  say(identity ? `Signed by ${identity}, with the hardened runtime.` : 'Signed ad hoc, with the hardened runtime: it runs on this Mac alone. Nothing is sent to Apple.');

  // --- notarized, the ticket stapled ------------------------------------------------------------------
  const profile = args.has('--notarize') ? notaryProfile() : null;
  if (profile) {
    const zipped = join(OUT, 'Passhold.zip');
    run('ditto', ['-c', '-k', '--keepParent', app, zipped]);
    say(`Sending the app to Apple's notary service (${profile})…`);
    say(`Notarized: ${notarize(zipped, profile).id}`);
    rmSync(zipped, { force: true });
    staple(app);
    // Gatekeeper's own word: what a person's Mac will say when it opens it.
    run('spctl', ['--assess', '--type', 'execute', '--verbose=2', app]);
  }

  // --- the disk image -------------------------------------------------------------------------------
  const stage = join(OUT, 'dmg');
  mkdirSync(stage, { recursive: true });
  run('ditto', [app, join(stage, 'Passhold.app')]);
  // Dragged onto this to install: the one thing beside the app.
  symlinkSync('/Applications', join(stage, 'Applications'));
  const dmg = join(OUT, dmgOf(version));
  run('hdiutil', ['create', '-volname', 'Passhold', '-srcfolder', stage, '-fs', 'HFS+', '-format', 'UDZO', '-ov', dmg]);
  rmSync(stage, { recursive: true, force: true });
  if (identity) run('codesign', ['--sign', identity, '--timestamp', dmg]);
  if (profile) {
    say(`Sending the disk image to Apple's notary service (${profile})…`);
    say(`Notarized: ${notarize(dmg, profile).id}`);
    staple(dmg);
    run('spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', '--verbose=2', dmg]);
  }

  // The app inside the image, as a person will find it: mounted read-only, nowhere they would look.
  const mount = join(OUT, 'mounted');
  mkdirSync(mount, { recursive: true });
  run('hdiutil', ['attach', dmg, '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount]);
  try {
    run('codesign', ['--verify', '--strict', '--deep', join(mount, 'Passhold.app')]);
    if (read('lipo', ['-archs', join(mount, 'Passhold.app/Contents/MacOS/passhold-desktop')]).trim().split(/\s+/).sort().join(' ') !== 'arm64 x86_64') throw new Error('The image’s app is not the universal one.');
  } finally {
    run('hdiutil', ['detach', mount]);
    rmSync(mount, { recursive: true, force: true });
  }

  // --- what goes beside it ----------------------------------------------------------------------------
  const sum = sha256(dmg);
  writeFileSync(join(OUT, 'SHA256SUMS'), `${sum}  ${dmgOf(version)}\n`);
  mkdirSync(join(OUT, 'homebrew'), { recursive: true });
  writeFileSync(join(OUT, 'homebrew/passhold.rb'), homebrewCask(version, sum));
  writeFileSync(
    join(OUT, 'BUILT_FROM'),
    `${JSON.stringify({ commit: read('git', ['-C', root, 'rev-parse', 'HEAD']).trim(), changed: Boolean(changed), signedBy: identity ?? 'ad hoc', notarized: Boolean(profile) }, null, 2)}\n`,
  );
  say(`Ready in ${OUT}: ${dmgOf(version)} (${sum}), homebrew/passhold.rb for Keyrook's tap. Nothing was published.`);
  if (!profile) say('Not notarized: Gatekeeper stops it on any other Mac, and Homebrew takes no cask that fails Gatekeeper.');
}
