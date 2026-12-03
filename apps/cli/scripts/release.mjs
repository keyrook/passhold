/**
 * A release of the command line, into .tmp/cli-release/<version>/:
 *
 *   npm run release -w @passhold/cli                 the npm package (.tgz)
 *   npm run release -w @passhold/cli -- --programs   and a program for each system, with
 *                                                    SHA256SUMS, the Homebrew formula and
 *                                                    the winget manifests that name them
 *   npm run release -w @passhold/cli -- --programs --ref cli-v<version>
 *                                                    the same, from that tag: it must be the
 *                                                    commit checked out, with nothing changed,
 *                                                    and every file is dated at its commit, so
 *                                                    two builds of one tag are the same bytes
 *   npm run release -w @passhold/cli -- --pin-node   the SHA-256 of each Node.js archive, from
 *                                                    nodejs.org's SHASUMS256.txt, into
 *                                                    packaging/node.json, to be read and committed
 *   … --programs --notarize                          and the Mac programs sent to Apple's notary
 *                                                    service (scripts/notary.mjs), its owner's
 *                                                    credentials read from this Mac's Keychain
 *
 * The Mac programs are signed with the command line's identifier and the
 * hardened runtime (packaging/entitlements.plist), so Passhold for desktop can
 * tell them from any other program: ad hoc, which runs on this Mac alone, or
 * with the Developer ID named in PASSHOLD_CODESIGN_IDENTITY ("Developer ID
 * Application: BRICK IT ALL LLC (<team>)"), checked against the requirement
 * the app holds them to (`macRequirement`).
 *
 * Nothing is published from here: not to npm, not to the repository's
 * releases, not to a tap or to winget-pkgs. Each of those is outward-facing,
 * and its owner's to do once they have looked at what is here. npm is given
 * the package by the public repository's own workflow (.github/workflows/npm.yml
 * there), once its owner publishes the release: built again from the tag, and
 * only if it is the file this release's SHA256SUMS names.
 *
 * Each program is Node.js's own, from nodejs.org, with the command line put
 * inside it as a single executable application (Node's SEA): nothing to
 * install beside it. An archive is taken only if its SHA-256 is the one
 * pinned in packaging/node.json, committed and read before; a Homebrew build
 * of Node.js links to the system's libraries and is no use to anyone else.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tarGz, zip } from './archive.mjs';
import { notarize, notaryProfile } from './notary.mjs';
import {
  assetOf,
  checkBuildNode,
  folderOf,
  FORMULA,
  homebrewFormula,
  MAC_IDENTIFIER,
  macRequirement,
  nodeArchiveOf,
  nodeUrlOf,
  npmManifest,
  programOf,
  sumsFile,
  tagOf,
  tarballOf,
  TARGETS,
  wingetManifests,
  withoutSignature,
} from './packaging.mjs';

const CLI = resolve(import.meta.dirname, '..');
const ROOT = resolve(CLI, '../..');
const { version } = JSON.parse(readFileSync(join(CLI, 'package.json'), 'utf8'));
const OUT = join(ROOT, '.tmp/cli-release', version);
const NODE_CACHE = join(ROOT, '.tmp/node-dist');
const PINS = join(CLI, 'packaging/node.json');
const argv = process.argv.slice(2);
const args = new Set(argv);
const ref = argv.includes('--ref') ? argv[argv.indexOf('--ref') + 1] : undefined;
const git = (...rest) => execFileSync('git', rest, { cwd: ROOT, encoding: 'utf8' }).trim();
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const run = (command, rest, options = {}) => execFileSync(command, rest, { stdio: 'inherit', ...options });
const say = (line) => process.stdout.write(`${line}\n`);

const pins = JSON.parse(readFileSync(PINS, 'utf8'));

if (args.has('--pin-node')) {
  // The list nodejs.org signs for each release: read once here, then reviewed in the diff of packaging/node.json.
  const answer = await fetch(`https://nodejs.org/dist/v${pins.version}/SHASUMS256.txt`);
  if (!answer.ok) throw new Error(`nodejs.org answered ${answer.status} for v${pins.version}'s SHASUMS256.txt.`);
  const listed = new Map((await answer.text()).split('\n').map((line) => line.trim().split(/\s+/).reverse()).filter(([name, sum]) => name && sum));
  const archives = {};
  for (const target of TARGETS) {
    const name = nodeArchiveOf(pins.version, target);
    if (!/^[0-9a-f]{64}$/.test(listed.get(name) ?? '')) throw new Error(`SHASUMS256.txt lists no ${name}.`);
    archives[name] = listed.get(name);
  }
  writeFileSync(PINS, `${JSON.stringify({ ...pins, archives }, null, 2)}\n`);
  say(`Pinned ${Object.keys(archives).length} archives of Node.js ${pins.version} in packaging/node.json. Read the diff, then commit it.`);
  process.exit(0);
}

// --- what it is built from -------------------------------------------------------

if (argv.includes('--ref') && !ref) throw new Error('--ref names a tag: --ref cli-v' + version + '.');
checkBuildNode(process.versions.node, pins.version, Boolean(ref));
if (ref) {
  if (ref !== tagOf(version)) throw new Error(`The package is ${version}, so its tag is ${tagOf(version)}, not ${ref}.`);
  // Under refs/tags/ by name: a branch called the same would pass for it otherwise.
  let commit;
  try {
    commit = git('rev-parse', '--verify', '--quiet', `refs/tags/${ref}^{commit}`);
  } catch {
    throw new Error(`There is no tag ${ref} here.`);
  }
  if (commit !== git('rev-parse', 'HEAD')) throw new Error(`${ref} is ${commit.slice(0, 7)}, and ${git('rev-parse', '--short', 'HEAD')} is checked out: check out ${ref} first.`);
  // What is built must be what the tag names: nothing changed beside it, nothing added that git would see.
  const changed = git('status', '--porcelain');
  if (changed) throw new Error(`Files differ from ${ref}:\n${changed}`);
}
// Every file in an archive is dated at the commit, never at the build: the same tag, the same bytes.
// SOURCE_DATE_EPOCH is taken only for a try from the working tree; a tag's build has its commit's time and no other.
const epoch = Number((!ref && process.env.SOURCE_DATE_EPOCH) || git('log', '-1', '--format=%ct', 'HEAD'));
// The Developer ID the Mac programs are signed with, and its team, named in it as Apple names it.
const identity = process.env.PASSHOLD_CODESIGN_IDENTITY || null;
const team = identity ? (process.env.PASSHOLD_APPLE_TEAM ?? /\(([A-Z0-9]{10})\)$/.exec(identity)?.[1]) : null;
if (identity && !team) throw new Error('PASSHOLD_CODESIGN_IDENTITY names no team: give PASSHOLD_APPLE_TEAM too.');
if (args.has('--notarize') && !identity) throw new Error('--notarize sends Apple programs signed with the Developer ID: name it in PASSHOLD_CODESIGN_IDENTITY.');
const ENTITLEMENTS = join(CLI, 'packaging/entitlements.plist');
if (identity) say('A Developer ID signature carries the time it was made: the Mac programs will not be the same bytes twice.');
if (!ref) say(`Built from the working tree, not a tag: to try, not to publish. A release is built with --ref ${tagOf(version)}.`);

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

// --- the program, as one file -------------------------------------------------------

run('npx', ['vite', 'build'], { cwd: CLI });
run('npx', ['vite', 'build', '--mode', 'sea'], { cwd: CLI });
// What must not be published is listed where it is not published itself; the public tree has no list to check against.
const traces = await import('../../../scripts/traces.mjs').catch(() => null);
for (const file of ['dist/passhold.mjs', 'dist/sea/passhold.cjs']) {
  const trace = traces?.markerInBundle(readFileSync(join(CLI, file), 'utf8'), ROOT);
  if (trace) throw new Error(`${file} holds "${trace}", which must not be published.`);
}
const said = execFileSync(process.execPath, [join(CLI, 'dist/sea/passhold.cjs'), '--version'], { encoding: 'utf8' }).trim();
if (said !== version) throw new Error(`The program says it is ${said}, the package ${version}.`);

// --- npm --------------------------------------------------------------------------------

const npm = join(OUT, 'npm');
mkdirSync(npm, { recursive: true });
copyFileSync(join(CLI, 'dist/passhold.mjs'), join(npm, 'passhold.mjs'));
chmodSync(join(npm, 'passhold.mjs'), 0o755);
copyFileSync(join(CLI, 'README.md'), join(npm, 'README.md'));
copyFileSync(join(ROOT, 'LICENSE'), join(npm, 'LICENSE'));
writeFileSync(join(npm, 'package.json'), `${JSON.stringify(npmManifest(version), null, 2)}\n`);
run('npm', ['pack', '--pack-destination', OUT], { cwd: npm, stdio: ['ignore', 'ignore', 'inherit'] });
const tarball = tarballOf(version);
// SHA256SUMS and npm-check.mjs know it by this name alone: a pack named otherwise would be checked by nothing.
if (!existsSync(join(OUT, tarball))) throw new Error(`npm pack made ${readdirSync(OUT).filter((name) => name.endsWith('.tgz')).join(', ') || 'nothing'}, not ${tarball}.`);
say(`npm: ${join(OUT, tarball)} (not published from here: the public repository's npm workflow builds it again from ${tagOf(version)} once that release is published, and publishes it only if it is this file)`);

if (!args.has('--programs')) {
  say('Programs for macOS, Linux and Windows: run again with --programs.');
  process.exit(0);
}

// --- a program for each system ------------------------------------------------------------

const archives = pins.archives ?? {};
for (const target of TARGETS) {
  if (!archives[nodeArchiveOf(pins.version, target)]) throw new Error(`No SHA-256 is pinned for ${nodeArchiveOf(pins.version, target)}: run with --pin-node, read the diff, commit it.`);
}
let inject;
try {
  const postject = await import('postject');
  inject = postject.inject ?? postject.default.inject;
} catch {
  throw new Error('postject is not installed: npm install, from the repository root.');
}

/** The archive from nodejs.org, kept in .tmp/node-dist, taken only at the SHA-256 pinned. */
async function nodeArchive(target) {
  const name = nodeArchiveOf(pins.version, target);
  const path = join(NODE_CACHE, name);
  if (!existsSync(path)) {
    mkdirSync(NODE_CACHE, { recursive: true });
    say(`Fetching ${nodeUrlOf(pins.version, target)}…`);
    const answer = await fetch(nodeUrlOf(pins.version, target));
    if (!answer.ok) throw new Error(`nodejs.org answered ${answer.status} for ${name}.`);
    writeFileSync(`${path}.part`, Buffer.from(await answer.arrayBuffer()));
    renameSync(`${path}.part`, path);
  }
  const sum = sha256(readFileSync(path));
  if (sum !== archives[name]) {
    rmSync(path, { force: true });
    throw new Error(`${name} is not the archive pinned (SHA-256 ${sum}): removed. Nothing was made from it.`);
  }
  return path;
}

/** Node.js's own program and licence out of its archive. */
function unpack(archive, target, into) {
  const top = archive.split('/').pop().replace(/\.(tar\.gz|zip)$/, '');
  const inside = target.os === 'windows' ? [`${top}/node.exe`, `${top}/LICENSE`] : [`${top}/bin/node`, `${top}/LICENSE`];
  mkdirSync(into, { recursive: true });
  // bsdtar, as macOS and Windows have it, reads a zip as well as a tarball.
  run('tar', ['-xf', archive, '-C', into, ...inside]);
  return { program: join(into, inside[0]), licence: join(into, inside[1]) };
}

const work = join(OUT, 'work');
const blob = join(work, 'passhold.blob');
mkdirSync(work, { recursive: true });
const seaConfig = join(work, 'sea.json');
// `main` is kept in the blob as written, so it is named from its own folder: a path of this computer's would be in every program, and a build in another folder would differ.
// The program runs its own script and no other: NODE_OPTIONS is not read (`execArgvExtension: "none"`, or `--require`
// would run any script inside a program Passhold for desktop trusts by its signature), and no signal opens the
// inspector, which would let another program run code in it (`--disable-sigusr1`).
writeFileSync(
  seaConfig,
  JSON.stringify({ main: 'passhold.cjs', output: blob, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false, execArgv: ['--disable-sigusr1'], execArgvExtension: 'none' }),
);

// The blob is made by the very Node.js the programs are, run here: this computer's own build where it is one of them.
const host = TARGETS.find((target) => target.node === `${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`);
if (!host) throw new Error(`No program is made for this computer (${process.platform}-${process.arch}), so none can make the blob.`);
const hostNode = unpack(await nodeArchive(host), host, join(work, 'host')).program;
run(hostNode, ['--experimental-sea-config', seaConfig], { cwd: join(CLI, 'dist/sea') });
if (readFileSync(blob).includes(ROOT)) throw new Error(`The blob names this computer's folder (${ROOT}).`);

const sums = {};
for (const target of TARGETS) {
  const { program: node, licence } = unpack(await nodeArchive(target), target, join(work, target.node));
  const folder = join(work, 'out', folderOf(version, target));
  mkdirSync(folder, { recursive: true });
  const program = join(folder, programOf(target));
  if (target.os === 'windows') writeFileSync(program, withoutSignature(readFileSync(node)));
  else copyFileSync(node, program);
  // A Mac program's signature covers what is changed next: taken off first, made again after.
  if (target.os === 'macos' && process.platform === 'darwin') run('codesign', ['--remove-signature', program]);
  await inject(program, 'NODE_SEA_BLOB', readFileSync(blob), {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    ...(target.os === 'macos' ? { machoSegmentName: 'NODE_SEA' } : {}),
  });
  if (target.os === 'macos') {
    if (process.platform !== 'darwin') throw new Error('A Mac program is signed on a Mac: run this there.');
    // Signed ad hoc, which is what an Apple silicon Mac needs to run it at all; a Developer ID signature, if one is named, for everyone else's.
    // Either way with the identifier the app's door asks for, and the hardened runtime with V8's two exceptions alone.
    run('codesign', ['--sign', identity || '-', '--identifier', MAC_IDENTIFIER, '--options', 'runtime', '--entitlements', ENTITLEMENTS, ...(identity ? ['--timestamp'] : []), program]);
    // The very requirement the app holds the program to: a program the app would refuse is not released.
    if (team) run('codesign', ['--verify', '--strict', `-R=${macRequirement(team)}`, program]);
    if (args.has('--notarize')) {
      const zipped = `${program}.zip`;
      run('ditto', ['-c', '-k', program, zipped]);
      const answer = notarize(zipped, notaryProfile());
      rmSync(zipped, { force: true });
      say(`${programOf(target)} for ${target.arch}: notarized by Apple (${answer.id}). A bare program carries no ticket: Gatekeeper asks Apple for it.`);
    }
  }
  chmodSync(program, 0o755);
  copyFileSync(join(ROOT, 'LICENSE'), join(folder, 'LICENSE'));
  // The program is Node.js's too, which asks for its own licence to go with every copy.
  copyFileSync(licence, join(folder, 'LICENSE.node.txt'));
  copyFileSync(join(CLI, 'README.md'), join(folder, 'README.md'));
  const asset = join(OUT, assetOf(version, target));
  // In this order in every archive, whatever order the disk would list them in.
  const entries = [programOf(target), 'LICENSE', 'LICENSE.node.txt', 'README.md'].map((name) => ({
    name: `${folderOf(version, target)}/${name}`,
    bytes: readFileSync(join(folder, name)),
    program: name === programOf(target),
  }));
  writeFileSync(asset, target.os === 'windows' ? zip(entries, epoch) : tarGz(entries, epoch));
  sums[assetOf(version, target)] = sha256(readFileSync(asset));
  say(`${assetOf(version, target)}  ${sums[assetOf(version, target)]}`);
}

// The program this computer runs, run: it must say what it is, and make a password with no account at all.
const mine = join(work, 'out', folderOf(version, host), programOf(host));
if (execFileSync(mine, ['--version'], { encoding: 'utf8' }).trim() !== version) throw new Error(`${mine} does not say ${version}.`);
// And run nothing NODE_OPTIONS names: a script it would load says so, and the program must not.
const planted = join(work, 'planted.cjs');
writeFileSync(planted, 'process.stdout.write("planted ");\n');
const withOptions = execFileSync(mine, ['--version'], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: `--require ${planted}` } }).trim();
if (withOptions !== version) throw new Error(`${mine} ran the script NODE_OPTIONS named (${withOptions}).`);
if (!/^.{24}$/.test(execFileSync(mine, ['generate', '--length', '24'], { encoding: 'utf8' }).trim())) throw new Error(`${mine} did not make a password.`);
// The Intel Mac's program, on an Apple silicon Mac with Rosetta: it must run under its hardened runtime too.
const intel = join(work, 'out', folderOf(version, TARGETS.find((target) => target.os === 'macos' && target.arch === 'x64')), 'passhold');
if (process.platform === 'darwin' && process.arch === 'arm64' && existsSync(intel)) {
  let said = null;
  try {
    said = execFileSync('/usr/bin/arch', ['-x86_64', intel, '--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    say('The Intel Mac’s program was not run: no Rosetta on this Mac.');
  }
  if (said !== null && said !== version) throw new Error(`${intel}, run through Rosetta, says ${said}, not ${version}.`);
}

// The npm package is listed too: it goes on the release, and npm is given it only if it is the file listed here.
sums[tarball] = sha256(readFileSync(join(OUT, tarball)));
writeFileSync(join(OUT, 'SHA256SUMS'), sumsFile(sums));
// Which commit and tag these were built from: a release is made only from a tag's build.
writeFileSync(join(OUT, 'BUILT_FROM'), `${JSON.stringify({ tag: ref ?? null, commit: git('rev-parse', 'HEAD'), epoch }, null, 2)}\n`);
mkdirSync(join(OUT, 'homebrew'), { recursive: true });
writeFileSync(join(OUT, 'homebrew', `${FORMULA}.rb`), homebrewFormula(version, sums));
for (const [path, text] of Object.entries(wingetManifests(version, sums, new Date(epoch * 1000).toISOString().slice(0, 10)))) {
  mkdirSync(dirname(join(OUT, 'winget', path)), { recursive: true });
  writeFileSync(join(OUT, 'winget', path), text);
}
rmSync(work, { recursive: true, force: true });
say(`Ready in ${OUT}: the programs and SHA256SUMS for the release ${version} (tag cli-v${version}), homebrew/${FORMULA}.rb for the tap, winget/ for winget-pkgs. Nothing was published.`);
