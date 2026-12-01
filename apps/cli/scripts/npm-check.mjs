/**
 * What npm may be given, after `npm run release -w @passhold/cli -- --ref cli-v<version>`:
 *
 *   node apps/cli/scripts/npm-check.mjs <the release's SHA256SUMS>
 *
 * The package built here must be the very file the release's SHA256SUMS names:
 * that list was read before the release was published, so anything else is
 * not what was read. And npm must hold nothing else under this version: a
 * version once published there is never replaced.
 *
 * It says which: `publish=true` and the file, for the step that publishes;
 * `publish=false` when npm already serves this very file (the workflow run
 * again after a publish, or the package published by hand); a refusal for
 * anything else. Run by the public repository's npm workflow, which writes
 * these to $GITHUB_OUTPUT. It publishes nothing itself.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { listedSum, PACKAGE, tarballOf } from './packaging.mjs';

const CLI = resolve(import.meta.dirname, '..');
const ROOT = resolve(CLI, '../..');
const { version } = JSON.parse(readFileSync(join(CLI, 'package.json'), 'utf8'));
const [sumsPath] = process.argv.slice(2);
if (!sumsPath) throw new Error('Name the release\'s SHA256SUMS: node apps/cli/scripts/npm-check.mjs <path>.');

const tarball = join(ROOT, '.tmp/cli-release', version, tarballOf(version));
const bytes = readFileSync(tarball);
const sum = createHash('sha256').update(bytes).digest('hex');
const listed = listedSum(readFileSync(sumsPath, 'utf8'), tarballOf(version));
if (sum !== listed) throw new Error(`${tarballOf(version)} built here is ${sum}; the release's SHA256SUMS names ${listed}. Nothing is published.`);

// What npm records of a file, and what it would record of this one.
const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
// The registry's own answer, not a cache's: a version is published at most once, so an old "not there" would only fail the publish.
const answer = await fetch(`https://registry.npmjs.org/${PACKAGE.replace('/', '%2f')}`, { headers: { accept: 'application/vnd.npm.install-v1+json', 'cache-control': 'no-cache' } });
if (answer.status !== 404 && !answer.ok) throw new Error(`The npm registry answered ${answer.status} for ${PACKAGE}.`);
const published = answer.ok ? (await answer.json()).versions?.[version]?.dist?.integrity : undefined;
if (published && published !== integrity) throw new Error(`npm already holds ${PACKAGE}@${version} as another file (${published}), and a version is never published twice.`);

const outputs = { publish: String(!published), tarball };
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join(''));
process.stdout.write(
  published
    ? `npm already serves ${PACKAGE}@${version} as this very file (${integrity}): nothing to publish.\n`
    : `${tarballOf(version)} is the file the release names (${sum}): it may go to npm as ${PACKAGE}@${version}.\n`,
);
