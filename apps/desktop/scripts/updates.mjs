/**
 * What a release of Passhold for Windows and Linux carries, and the list the
 * app reads to learn of a newer one (latest.json, at
 * https://keyrook.com/passhold/desktop/latest.json): text only, nothing read
 * from a disk or the network. scripts/release.mjs makes the files these name.
 */
import { REPOSITORY } from '../../cli/scripts/packaging.mjs';

/**
 * What a release carries for each system, and where the app looks for it in latest.json: Tauri's updater asks
 * for `<os>-<arch>-<package>` first (tauri-plugin-updater, `get_urls`), the package being the one the program
 * was installed from, so a .deb updates from a .deb and an AppImage from an AppImage. No entry for
 * `<os>-<arch>` alone: a program not installed from one of these packages is offered nothing.
 */
export const PACKAGES = [
  { system: 'Windows', ending: '-setup.exe', platform: 'windows-x86_64-nsis' },
  { system: 'Linux', ending: '.AppImage', platform: 'linux-x86_64-appimage' },
  { system: 'Linux', ending: '.deb', platform: 'linux-x86_64-deb' },
  { system: 'Linux', ending: '.rpm', platform: 'linux-x86_64-rpm' },
];

/** The public repository's address of a file this release carries. */
export const urlOf = (release, file) => `${REPOSITORY}/releases/download/desktop-v${release}/${file}`;

/** latest.json, as Tauri's updater reads a static list: the version, its notes, and each package's address and signature. */
export function updateList(release, notes, signed, date = new Date()) {
  return {
    version: release,
    notes,
    pub_date: date.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    platforms: Object.fromEntries(signed.map(({ platform, file, signature }) => [platform, { signature, url: urlOf(release, file) }])),
  };
}
