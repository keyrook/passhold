/**
 * What the Mac's signatures name, for the app's build (scripts/build.mjs) and its release
 * (scripts/mac-release.mjs). The command line's identifier and requirement are the command line's own
 * (apps/cli/scripts/packaging.mjs), which signs its program with them: the two never disagree on what
 * Keyrook's own command line is.
 */
import { checkTeam } from '../../cli/scripts/packaging.mjs';

export { checkTeam, MAC_IDENTIFIER as CLI_IDENTIFIER, macRequirement as cliRequirement } from '../../cli/scripts/packaging.mjs';

/** The app's own identifier, as Tauri signs it from tauri.conf.json. */
export const APP_IDENTIFIER = 'com.keyrook.passhold.desktop';

/** What the app meets once Keyrook's team signs it: a Developer ID of that team, with the app's identifier. */
export function appRequirement(team) {
  return `anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "${checkTeam(team)}" and identifier "${APP_IDENTIFIER}"`;
}

/** Where scripts/build.mjs leaves the Mac's app, under Cargo's target folder. */
export const macApp = (universal = true) => (universal ? 'universal-apple-darwin/release/bundle/macos/Passhold.app' : 'release/bundle/macos/Passhold.app');
