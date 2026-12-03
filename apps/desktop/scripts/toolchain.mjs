/**
 * Rust for Passhold for desktop on a Mac, kept in .toolchain/ (nothing is written outside the repository):
 * rustup, at the version and SHA-256 pinned in packaging/rustup.json, installs the compiler that
 * src-tauri/rust-toolchain.toml names, with both of the Mac's targets, so one program runs on Apple silicon
 * and on Intel. Homebrew's Rust builds for this Mac's own processor alone.
 *
 *   node apps/desktop/scripts/toolchain.mjs           install it, or say it is there
 *   import { rustEnv } from './toolchain.mjs'         what a build adds to its environment to use it
 *
 * On GitHub's runners, rustup is the runner's own: the same file names the same compiler there.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const here = resolve(import.meta.dirname, '..');
const root = resolve(here, '../..');
export const TOOLCHAIN = resolve(root, '.toolchain');
const RUSTUP_HOME = resolve(TOOLCHAIN, 'rustup');
const CARGO_BIN = resolve(TOOLCHAIN, 'cargo/bin');
/** Both of the Mac's processors: `tauri build --target universal-apple-darwin` builds each and joins them. */
export const MAC_TARGETS = ['aarch64-apple-darwin', 'x86_64-apple-darwin'];

const pins = JSON.parse(readFileSync(resolve(here, 'packaging/rustup.json'), 'utf8'));
const channel = /^channel\s*=\s*"([^"]+)"/m.exec(readFileSync(resolve(here, 'src-tauri/rust-toolchain.toml'), 'utf8'))?.[1];
if (!channel) throw new Error('src-tauri/rust-toolchain.toml names no channel.');

/** Whether rustup is kept here. */
export const kept = () => existsSync(resolve(CARGO_BIN, 'rustup'));

/** What a build adds to its environment: rustup's own folders, and its programs first on the PATH. */
export function rustEnv(env) {
  if (!kept()) return env;
  return { ...env, RUSTUP_HOME, PATH: `${CARGO_BIN}:${env.PATH ?? ''}`, RUSTUP_TOOLCHAIN: channel };
}

function run(command, args, env) {
  const done = spawnSync(command, args, { stdio: 'inherit', env });
  if (done.status !== 0) throw new Error(`${command} ${args.join(' ')} failed.`);
}

/** rustup-init for this Mac, from static.rust-lang.org, taken only at the SHA-256 pinned. */
async function rustupInit() {
  const host = { arm64: 'aarch64-apple-darwin', x64: 'x86_64-apple-darwin' }[process.arch];
  if (process.platform !== 'darwin' || !host) throw new Error('The toolchain kept here is the Mac’s: elsewhere, the system’s rustup reads src-tauri/rust-toolchain.toml.');
  const pinned = pins.init[host];
  const path = resolve(TOOLCHAIN, 'downloads', `rustup-init-${pins.rustup}-${host}`);
  if (!existsSync(path)) {
    mkdirSync(resolve(path, '..'), { recursive: true });
    const url = `https://static.rust-lang.org/rustup/archive/${pins.rustup}/${host}/rustup-init`;
    console.log(`Fetching ${url}…`);
    const answer = await fetch(url);
    if (!answer.ok) throw new Error(`static.rust-lang.org answered ${answer.status} for rustup-init ${pins.rustup}.`);
    writeFileSync(`${path}.part`, Buffer.from(await answer.arrayBuffer()));
    renameSync(`${path}.part`, path);
  }
  const sum = createHash('sha256').update(readFileSync(path)).digest('hex');
  if (sum !== pinned) {
    rmSync(path, { force: true });
    throw new Error(`rustup-init is not the file pinned in packaging/rustup.json (SHA-256 ${sum}): removed, nothing run.`);
  }
  chmodSync(path, 0o755);
  return path;
}

/** Installs what is missing: rustup, the compiler, the Mac's two targets. */
export async function ensure() {
  const env = { ...process.env, RUSTUP_HOME, CARGO_HOME: resolve(TOOLCHAIN, 'cargo') };
  if (!kept()) {
    // No change to the shell's profile, no default toolchain: only what is asked for, only in .toolchain/.
    run(await rustupInit(), ['-y', '--no-modify-path', '--profile', 'minimal', '--default-toolchain', 'none'], env);
  }
  const rustup = resolve(CARGO_BIN, 'rustup');
  run(rustup, ['toolchain', 'install', channel, '--profile', 'minimal', '--target', MAC_TARGETS.join(',')], env);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  await ensure();
  console.log(`✓ Rust ${channel} in ${TOOLCHAIN}, for ${MAC_TARGETS.join(' and ')}`);
}
