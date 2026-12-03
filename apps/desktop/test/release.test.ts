import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkSignature, publicKey } from '../scripts/minisign.mjs';
import { PACKAGES, updateList, urlOf } from '../scripts/updates.mjs';

const root = resolve(import.meta.dirname, '../../..');
const dir = resolve(root, `.tmp/desktop-release-test-${process.pid}`);
const tauri = resolve(root, 'node_modules/@tauri-apps/cli/tauri.js');
const FILE = 'Passhold_0.1.0_x64-setup.exe';

/** Tauri's own signer, with keys made here for these tests: what a release's signatures are made with. */
function tauriSigner(args: string[]) {
  const done = spawnSync(process.execPath, [tauri, 'signer', ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, CI: 'true' } });
  if (done.status !== 0) throw new Error(done.stderr || done.stdout);
}

function signed(key: string, file: string, version: string) {
  tauriSigner(['sign', '--private-key-path', key, '--password', '', '--app-version', version, file]);
  return readFileSync(join(dir, `${file}.sig`), 'utf8').trim();
}

let pub: string;
let other: string;
const data = Buffer.from(Array.from({ length: 4096 }, (_, at) => (at * 7) & 0xff));

beforeAll(() => {
  mkdirSync(dir, { recursive: true });
  tauriSigner(['generate', '--password', '', '--write-keys', 'owner.key']);
  tauriSigner(['generate', '--password', '', '--write-keys', 'other.key']);
  pub = readFileSync(join(dir, 'owner.key.pub'), 'utf8');
  other = readFileSync(join(dir, 'other.key.pub'), 'utf8');
  writeFileSync(join(dir, FILE), data);
}, 60_000);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('the updater signatures a release goes out with', () => {
  it('takes the owner’s signature of the file, for its version and name', () => {
    const fields = checkSignature(pub, data, signed('owner.key', FILE, '0.1.0'), { version: '0.1.0', file: FILE });
    expect(fields).toMatchObject({ version: '0.1.0', file: FILE });
  });

  it('refuses the file with one bit changed', () => {
    const signature = signed('owner.key', FILE, '0.1.0');
    const bent = Buffer.from(data);
    bent[1000]! ^= 1;
    expect(() => checkSignature(pub, bent, signature)).toThrow(/does not match the file/);
  });

  it('refuses an older release passed off as this version', () => {
    expect(() => checkSignature(pub, data, signed('owner.key', FILE, '0.0.9'), { version: '0.1.0' })).toThrow(/version "0.0.9"/);
  });

  it('refuses a signature made with any other key', () => {
    const signature = signed('other.key', FILE, '0.1.0');
    expect(() => checkSignature(pub, data, signature)).toThrow(/another key/);
    expect(checkSignature(other, data, signature).version).toBe('0.1.0');
  });

  it('refuses a trusted comment moved over from another signature by the same key', () => {
    const forThis = Buffer.from(signed('owner.key', FILE, '0.0.9'), 'base64').toString('utf8').split('\n');
    const forNewer = Buffer.from(signed('owner.key', FILE, '0.1.0'), 'base64').toString('utf8').split('\n');
    // The old release's signature of the file, with the newer one's comment (and its signature) in its place.
    const spliced = Buffer.from([forThis[0], forThis[1], forNewer[2], forNewer[3], ''].join('\n')).toString('base64');
    expect(() => checkSignature(pub, data, spliced, { version: '0.1.0' })).toThrow(/trusted comment is not signed/);
  });

  it('reads only a minisign Ed25519 public key', () => {
    expect(publicKey(pub).id).toHaveLength(8);
    expect(() => publicKey(Buffer.from('untrusted comment: x\nAAAA\n').toString('base64'))).toThrow(/not a minisign/);
  });
});

describe('latest.json', () => {
  it('names each package where the app looks for it, at the public repository’s release', () => {
    const list = updateList('0.1.0', 'Notes.', PACKAGES.map(({ platform }, at) => ({ platform, file: `file-${at}`, signature: `sig-${at}` })), new Date('2026-12-03T10:00:00.123Z'));
    expect(Object.keys(list.platforms).sort()).toEqual(['linux-x86_64-appimage', 'linux-x86_64-deb', 'linux-x86_64-rpm', 'windows-x86_64-nsis']);
    // No entry for a system alone: a program installed from none of these packages is offered nothing.
    expect(list.platforms).not.toHaveProperty('linux-x86_64');
    expect(list.platforms['windows-x86_64-nsis']).toEqual({ signature: 'sig-0', url: 'https://github.com/keyrook/passhold/releases/download/desktop-v0.1.0/file-0' });
    expect(list.pub_date).toBe('2026-12-03T10:00:00Z');
    expect(urlOf('0.1.0', FILE)).toBe(`https://github.com/keyrook/passhold/releases/download/desktop-v0.1.0/${FILE}`);
  });
});
