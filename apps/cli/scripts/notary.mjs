/**
 * Apple's notary service, for the command line's Mac programs (scripts/release.mjs) and Passhold for
 * desktop's app and disk image. notarytool reads the credentials from this Mac's Keychain under a profile
 * name its owner stored once (`xcrun notarytool store-credentials <profile>`, with an App Store Connect API
 * key): nothing secret passes through here, and nothing is sent without its owner running this.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

/** The profile's name, as `store-credentials` was given it; `keyrook-apple-notary` unless PASSHOLD_NOTARY_PROFILE says otherwise. */
export function notaryProfile(env = process.env) {
  const profile = env.PASSHOLD_NOTARY_PROFILE || 'keyrook-apple-notary';
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(profile)) throw new Error(`PASSHOLD_NOTARY_PROFILE is a Keychain profile's name, not "${profile}".`);
  return profile;
}

/**
 * Sends `file` (a .zip, .dmg or .pkg) to Apple and waits for its answer. Anything but "Accepted" throws,
 * with Apple's log written beside the file to read.
 */
export function notarize(file, profile) {
  const said = spawnSync('xcrun', ['notarytool', 'submit', file, '--keychain-profile', profile, '--wait', '--output-format', 'json'], { encoding: 'utf8' });
  let answer = {};
  try {
    answer = JSON.parse(said.stdout);
  } catch {
    throw new Error(`notarytool did not answer for ${file}: ${said.stderr.trim()}`);
  }
  if (answer.status !== 'Accepted') {
    if (answer.id) {
      const log = spawnSync('xcrun', ['notarytool', 'log', answer.id, '--keychain-profile', profile], { encoding: 'utf8' });
      writeFileSync(`${file}.notary-log.json`, log.stdout || log.stderr);
    }
    throw new Error(`Apple did not accept ${file}: ${answer.status ?? 'no status'} (${answer.message ?? said.stderr.trim()}); its log is beside it.`);
  }
  return answer;
}

/** Apple's ticket, stapled to an app or a disk image so Gatekeeper need not ask Apple for it; a bare program cannot carry one. */
export function staple(path) {
  execFileSync('xcrun', ['stapler', 'staple', path], { stdio: 'inherit' });
  execFileSync('xcrun', ['stapler', 'validate', path], { stdio: 'inherit' });
}
