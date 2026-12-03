/**
 * Builds Passhold for desktop on the system it runs on: the window (Vite, into
 * .tmp/desktop-web), then the app around it (Tauri), for the account's server
 * named here and checked as the extension's is (../extension/scripts/api.mjs).
 *
 *   npm run build -w @passhold/desktop                      the official server
 *   npm run build:local -w @passhold/desktop                a kit's on 127.0.0.1:8797
 *   node scripts/build.mjs --api <url> [--probe] [--bundles <list>] [--test-updater] [--cargo-test] [--host-only]
 *
 * Updates: a build checks for them only with a key to check them against.
 * The owner's own is packaging/updater.pub, its public half alone (the
 * private half never comes near a build), read by the build for the official
 * server; PASSHOLD_UPDATER_PUBKEY, given, stands in its place. `--test-updater`
 * makes a test key under .tmp/updater-test and builds against it, for the
 * checks: never for anyone else. With none of them, the build has no updater.
 *
 * What was built is written beside the bundles (passhold-build.json): the
 * server, whether the checks or a test key are in it, and the SHA-256 of the
 * program and of each of the window's files, so that two builds of one tag
 * can be compared and scripts/release.mjs hands out only the official one.
 *
 * Cargo's caches and the build stay inside the repository, in .tmp/
 * (nothing is written outside it), unless CARGO_HOME or CARGO_TARGET_DIR say otherwise. Rust is
 * the one src-tauri/rust-toolchain.toml names: on a Mac, rustup's, kept in
 * .toolchain/ (scripts/toolchain.mjs) or the runner's own.
 *
 * On a Mac the app is one program for Apple silicon and Intel
 * (`universal-apple-darwin`; `--host-only` builds this Mac's half alone, for
 * a quicker try), signed ad hoc: it runs on the Mac that built it and nowhere
 * else. A release is signed with the Developer ID and notarized after, by
 * scripts/mac-release.mjs.
 *
 * The command line's door hands an unlock only to Passhold's own program
 * (src-tauri/src/cli.rs). On a Mac the official build names Keyrook's team in
 * that program's code signing requirement, given as PASSHOLD_APPLE_TEAM (the
 * ten characters Apple gave the team; not a secret): without it, the door
 * there hands an unlock to no program.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { accountPageFor, checkApi, filesStoreFor, OFFICIAL_API } from '../../extension/scripts/api.mjs';
import { cliRequirement, macApp } from './apple.mjs';
import { kept as rustupKept, MAC_TARGETS, rustEnv } from './toolchain.mjs';

const here = resolve(import.meta.dirname, '..');
const root = resolve(here, '../..');
const args = process.argv.slice(2);
const option = (name) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};

const api = checkApi(option('--api') ?? OFFICIAL_API);
const local = api.startsWith('http://127.0.0.1:');
const probe = args.includes('--probe');
const bundles = option('--bundles') ?? { darwin: 'app', win32: 'nsis', linux: 'deb,appimage,rpm' }[process.platform] ?? 'deb';
const node = process.execPath;
const tauri = resolve(root, 'node_modules/@tauri-apps/cli/tauri.js');
const icons = resolve(root, '.tmp/desktop-icons');
const trayIcons = resolve(root, '.tmp/desktop-tray');
const testKey = resolve(root, '.tmp/updater-test/passhold.key');
/** The owner's updater key, its public half: every official build trusts it, and nothing else. */
const ownerKey = resolve(here, 'packaging/updater.pub');
const mac = process.platform === 'darwin';
const universal = mac && !args.includes('--host-only');
/** Where the Mac's app is left: both halves joined, or this Mac's alone. */
const MAC_APP = macApp(universal);

let env = {
  ...process.env,
  NODE_ENV: 'production',
  KEYROOK_API: api,
  PASSHOLD_API: api,
  PASSHOLD_FILES: filesStoreFor(api) ?? '',
  PASSHOLD_ACCOUNT_PAGE: accountPageFor(api),
  PASSHOLD_TRAY_ICON: resolve(trayIcons, '64x64.png'),
  PASSHOLD_PROBE: probe ? '1' : '0',
  CARGO_HOME: process.env.CARGO_HOME ?? resolve(root, '.tmp/cargo-home'),
  CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR ?? resolve(root, '.tmp/target-desktop'),
};

if (mac) env = rustEnv(env);

// The same program from the same tag wherever it is built, so that two builds can be compared: the
// paths of this checkout and of Cargo's caches are not written into it, and on Windows the linker writes
// no time and a PDB id drawn from the program's own bytes (/Brepro), not a fresh one each build.
// Cargo's encoded form, split on 0x1f: RUSTFLAGS is split on spaces, which a path may hold.
env.CARGO_ENCODED_RUSTFLAGS = [
  ...(process.env.CARGO_ENCODED_RUSTFLAGS?.split('\x1f') ?? process.env.RUSTFLAGS?.split(/\s+/) ?? []),
  // rustc applies the last of these that matches, and Cargo's caches are usually inside the checkout.
  `--remap-path-prefix=${root}=/passhold`,
  `--remap-path-prefix=${env.CARGO_HOME}=/cargo`,
  ...(process.platform === 'win32' ? ['-C', 'link-arg=/Brepro'] : []),
]
  .filter(Boolean)
  .join('\x1f');

// Whom the command line's door hands an unlock to (src-tauri/src/cli.rs). A build for the kit's server alone
// takes what can be had before Keyrook's own signatures: on a Mac a program signed ad hoc as the command line,
// on Windows one signed with the checks' own test certificate. The official
// build names Keyrook's: on Windows the company its certificate is issued to; on a Mac its team, once the
// Apple Developer account exists (D3) — until then it hands an unlock to no program there.
if (local) {
  env.PASSHOLD_CLI_REQUIREMENT = 'identifier "com.keyrook.passhold.cli"';
  env.PASSHOLD_CLI_SIGNER = 'Passhold Test Signing';
} else {
  env.PASSHOLD_CLI_SIGNER = process.env.PASSHOLD_CLI_SIGNER ?? 'BRICK IT ALL LLC';
  delete env.PASSHOLD_CLI_REQUIREMENT;
  if (process.env.PASSHOLD_APPLE_TEAM) env.PASSHOLD_CLI_REQUIREMENT = cliRequirement(process.env.PASSHOLD_APPLE_TEAM);
  else if (mac) console.log('▸ No PASSHOLD_APPLE_TEAM: this build hands a terminal’s unlock to no program on a Mac.');
}

function run(what, command, commandArgs, cwd = here) {
  console.log(`▸ ${what}`);
  const done = spawnSync(command, commandArgs, { cwd, env, stdio: 'inherit' });
  if (done.status !== 0) {
    console.error(`✗ ${what} failed.`);
    process.exit(done.status ?? 1);
  }
}

// Each system's icons, drawn from the kit's mark as it is (vendor/keyrook-brand): never kept as copies here.
if (!existsSync(resolve(icons, 'icon.icns'))) {
  run('The icons, from the kit', node, [tauri, 'icon', resolve(root, 'vendor/keyrook-brand/assets/passhold-mark-512.png'), '--output', icons]);
}
// The Mac's menu bar draws a template: the same mark in black on clear, which macOS colours as its menu bar is.
if (!existsSync(resolve(trayIcons, '64x64.png'))) {
  mkdirSync(trayIcons, { recursive: true });
  const black = readFileSync(resolve(root, 'vendor/keyrook-brand/assets/passhold-mark-compact.svg'), 'utf8').replace(/#[0-9A-Fa-f]{6}\b/g, '#000000');
  writeFileSync(resolve(trayIcons, 'tray.svg'), black);
  run('The menu bar’s mark, from the kit', node, [tauri, 'icon', resolve(trayIcons, 'tray.svg'), '--output', trayIcons, '--png', '64']);
}

// The key updates are checked against: the owner's, or a test key for the checks alone.
let pubkey = process.env.PASSHOLD_UPDATER_PUBKEY ?? null;
if (!pubkey && !local && existsSync(ownerKey)) pubkey = readFileSync(ownerKey, 'utf8').trim();
if (!pubkey && args.includes('--test-updater')) {
  if (!existsSync(testKey)) {
    mkdirSync(resolve(testKey, '..'), { recursive: true });
    run('A test key for updates, under .tmp', node, [tauri, 'signer', 'generate', '--ci', '--password', '', '--write-keys', testKey]);
  }
  pubkey = readFileSync(`${testKey}.pub`, 'utf8').trim();
}
const merged = [];
if (pubkey) {
  env.PASSHOLD_UPDATER_PUBKEY = pubkey;
  // Where the list is read: the kit's stage for a test build; for the official one, Keyrook's own host (decided with the owner before a release).
  const endpoint = local ? `${api}/__updates/latest.json` : 'https://keyrook.com/passhold/desktop/latest.json';
  merged.push(JSON.stringify({ plugins: { updater: { pubkey, endpoints: [endpoint], requireSignedVersion: true, dangerousInsecureTransportProtocol: local } } }));
} else {
  delete env.PASSHOLD_UPDATER_PUBKEY;
}

// Both of the Mac's targets, for the compiler rust-toolchain.toml names: kept in .toolchain/, or added to the runner's rustup.
if (universal && !rustupKept()) {
  const added = spawnSync('rustup', ['target', 'add', ...MAC_TARGETS], { cwd: resolve(here, 'src-tauri'), env, stdio: 'inherit' });
  if (added.error || added.status !== 0) {
    console.error('✗ One program for both Macs needs rustup: node apps/desktop/scripts/toolchain.mjs keeps it in .toolchain/ (or build this Mac’s half alone with --host-only).');
    process.exit(1);
  }
}

run(`The window, for ${api}${probe ? ', with the checks' : ''}`, node, [resolve(root, 'node_modules/vite/bin/vite.js'), 'build', '--config', resolve(here, 'vite.config.ts'), '--logLevel', 'warn']);
// The app's own tests (Rust), which build the window into the program as a build does.
if (args.includes('--cargo-test')) {
  run('The app’s own tests', 'cargo', ['test', '--locked', ...(probe ? ['--features', 'probe'] : [])], resolve(here, 'src-tauri'));
  process.exit(0);
}
// Packages from an earlier build, of another version or for another server, would lie beside this one's:
// Cargo's folder is kept between builds (and restored from the runners' cache), its bundles with it.
rmSync(resolve(env.CARGO_TARGET_DIR, universal ? 'universal-apple-darwin/release/bundle' : 'release/bundle'), { recursive: true, force: true });
run(`The app (${bundles}${universal ? ', for Apple silicon and Intel' : ''}${pubkey ? ', with updates' : ''})`, node, [
  tauri,
  'build',
  '--ci',
  '--bundles',
  bundles,
  ...(universal ? ['--target', 'universal-apple-darwin'] : []),
  ...(probe ? ['--features', 'probe'] : []),
  ...merged.flatMap((config) => ['--config', config]),
]);
if (mac) {
  // Both halves, or the build says it is one program for both Macs when it is not.
  const binary = resolve(env.CARGO_TARGET_DIR, MAC_APP, 'Contents/MacOS/passhold-desktop');
  const halves = spawnSync('lipo', ['-archs', binary], { encoding: 'utf8' }).stdout.trim();
  if (universal && halves.split(/\s+/).sort().join(' ') !== 'arm64 x86_64') {
    console.error(`✗ ${binary} holds ${halves || 'nothing lipo reads'}, not arm64 and x86_64.`);
    process.exit(1);
  }
  // What this build is for, beside it: scripts/mac-release.mjs signs only the official build, never a test one.
  writeFileSync(resolve(env.CARGO_TARGET_DIR, MAC_APP, '../passhold-build.json'), `${JSON.stringify({ api, probe, testUpdater: args.includes('--test-updater'), updates: Boolean(pubkey), cliRequirement: env.PASSHOLD_CLI_REQUIREMENT ?? null, universal }, null, 2)}\n`);
  console.log(`✓ Built ${resolve(env.CARGO_TARGET_DIR, MAC_APP)} (${halves})`);
} else {
  const program = resolve(env.CARGO_TARGET_DIR, 'release', process.platform === 'win32' ? 'passhold-desktop.exe' : 'passhold-desktop');
  const window = resolve(root, '.tmp/desktop-web');
  const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(resolve(dir, entry.name)) : [resolve(dir, entry.name)]));
  const built = {
    version: JSON.parse(readFileSync(resolve(here, 'package.json'), 'utf8')).version,
    system: process.platform,
    api,
    probe,
    testUpdater: args.includes('--test-updater'),
    updates: Boolean(pubkey),
    pubkey,
    cliSigner: env.PASSHOLD_CLI_SIGNER ?? null,
    bundles,
    // After the bundles: Tauri marks the program with the kind of package it goes into, the last one it made.
    program: sha256(program),
    window: Object.fromEntries(files(window).sort().map((file) => [relative(window, file).split(sep).join('/'), sha256(file)])),
  };
  writeFileSync(resolve(env.CARGO_TARGET_DIR, 'release/bundle/passhold-build.json'), `${JSON.stringify(built, null, 2)}\n`);
  console.log(`✓ Built in ${env.CARGO_TARGET_DIR}/release (program ${built.program})`);
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
