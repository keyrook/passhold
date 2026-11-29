/**
 * `passhold scan`: local, offline secret & credential leak scanner + Git
 * pre-commit hook installer. Works without signing in and on every plan.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { scanText, type ScanFinding } from '@passhold/core';
import type { Context } from './cli.js';
import { CliError } from './reference.js';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const HOOK_MARKER = '# passhold-pre-commit';

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  'coverage',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  '.gradle',
  '.idea',
  '.tmp',
]);

const SKIP_FILES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'Cargo.lock',
  'poetry.lock',
  'Gemfile.lock',
  'composer.lock',
  'go.sum',
]);

const BINARY_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.svgz',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.tgz',
  '.bz2',
  '.xz',
  '.7z',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.mp3',
  '.mp4',
  '.mov',
  '.avi',
  '.mkv',
  '.wav',
  '.flac',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.wasm',
  '.kdbx',
  '.pyc',
  '.class',
  '.jar',
  '.apk',
  '.aab',
  '.db',
  '.sqlite',
  '.sqlite3',
  '.bin',
]);

export interface ScanReport {
  scannedFiles: number;
  findings: ScanFinding[];
}

function toPosix(path: string): string {
  return sep === '/' ? path : path.split(sep).join('/');
}

function looksBinary(bytes: Buffer): boolean {
  const limit = Math.min(bytes.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

function shouldSkipPath(relPosix: string, extraIgnores: readonly string[]): boolean {
  const parts = relPosix.split('/').filter(Boolean);
  const name = parts[parts.length - 1] ?? '';
  if (SKIP_FILES.has(name)) return true;
  if (BINARY_EXTS.has(extname(name).toLowerCase())) return true;
  for (const part of parts.slice(0, -1)) {
    if (SKIP_DIRS.has(part)) return true;
  }
  for (const pattern of extraIgnores) {
    if (!pattern) continue;
    if (relPosix === pattern || relPosix.startsWith(`${pattern}/`) || parts.includes(pattern)) return true;
  }
  return false;
}

function walkFiles(target: string, baseDir: string, extraIgnores: readonly string[], out: string[]): void {
  const stat = lstatSync(target);
  if (stat.isSymbolicLink()) return;
  const rel = toPosix(relative(baseDir, target) || basename(target));

  if (stat.isDirectory()) {
    const name = basename(target);
    if (rel !== '.' && (SKIP_DIRS.has(name) || extraIgnores.includes(name) || extraIgnores.includes(rel))) return;
    for (const entry of readdirSync(target)) {
      walkFiles(join(target, entry), baseDir, extraIgnores, out);
    }
    return;
  }

  if (!stat.isFile()) return;
  if (stat.size === 0 || stat.size > MAX_FILE_BYTES) return;
  if (shouldSkipPath(rel, extraIgnores)) return;
  out.push(target);
}

/** Scans files/directories on disk without leaving the machine. */
export function scanPaths(targets: readonly string[], cwd: string, extraIgnores: readonly string[] = []): ScanReport {
  const files: string[] = [];
  const roots = targets.length > 0 ? targets : ['.'];
  for (const raw of roots) {
    const full = isAbsolute(raw) ? raw : resolve(cwd, raw);
    if (!existsSync(full)) throw new CliError(`Path not found: ${raw}`);
    walkFiles(full, cwd, extraIgnores, files);
  }

  let scannedFiles = 0;
  const findings: ScanFinding[] = [];
  for (const file of files) {
    const bytes = readFileSync(file);
    if (bytes.length > MAX_FILE_BYTES || looksBinary(bytes)) continue;
    scannedFiles += 1;
    const label = toPosix(relative(cwd, file) || basename(file));
    findings.push(...scanText(bytes.toString('utf8'), { file: label }));
  }
  return { scannedFiles, findings };
}

function runGit(args: string[], cwd: string): Buffer {
  try {
    return execFileSync('git', args, { cwd, maxBuffer: MAX_FILE_BYTES + 16_384, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    const msg = error instanceof Error && 'stderr' in error ? String((error as { stderr?: Buffer | string }).stderr ?? '').trim() : '';
    throw new CliError(msg || 'Git failed. Run this command inside a Git repository.');
  }
}

/** Scans only the currently staged Git index blobs (`git diff --cached` + `git show :<path>`). */
export function scanStaged(cwd: string, extraIgnores: readonly string[] = []): ScanReport {
  const root = runGit(['rev-parse', '--show-toplevel'], cwd).toString('utf8').trim();
  const rawList = runGit(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'], root).toString('utf8');
  const names = rawList.split('\0').filter(Boolean);

  let scannedFiles = 0;
  const findings: ScanFinding[] = [];
  for (const rel of names) {
    const relPosix = toPosix(rel);
    if (shouldSkipPath(relPosix, extraIgnores)) continue;
    let bytes: Buffer;
    try {
      bytes = runGit(['show', `:${rel}`], root);
    } catch {
      // File may exceed MAX_FILE_BYTES or be a submodule entry; skip safely.
      continue;
    }
    if (bytes.length === 0 || bytes.length > MAX_FILE_BYTES || looksBinary(bytes)) continue;
    scannedFiles += 1;
    findings.push(...scanText(bytes.toString('utf8'), { file: relPosix }));
  }
  return { scannedFiles, findings };
}

const PRE_COMMIT_SCRIPT = `#!/bin/sh
${HOOK_MARKER}
# Blocks commits containing hardcoded API keys, private keys, or secrets.
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin"
if ! command -v passhold >/dev/null 2>&1; then
  echo "passhold: command not found in PATH; install passhold or bypass with git commit --no-verify" >&2
  exit 1
fi
exec passhold scan --staged
`;

/** Installs an executable Git pre-commit hook running `passhold scan --staged`. */
export function installPreCommitHook(cwd: string, force = false): { hookPath: string; updated: boolean } {
  const hooksDirRaw = runGit(['rev-parse', '--git-path', 'hooks'], cwd).toString('utf8').trim();
  const hooksDir = isAbsolute(hooksDirRaw) ? hooksDirRaw : resolve(cwd, hooksDirRaw);
  mkdirSync(hooksDir, { recursive: true });
  const hookPath = join(hooksDir, 'pre-commit');

  if (existsSync(hookPath)) {
    const existing = readFileSync(hookPath, 'utf8');
    if (existing.includes(HOOK_MARKER)) {
      writeFileSync(hookPath, PRE_COMMIT_SCRIPT, 'utf8');
      chmodSync(hookPath, 0o755);
      return { hookPath, updated: true };
    }
    if (!force) {
      throw new CliError(
        `A pre-commit hook already exists at ${hookPath}. Re-run with --force to replace it, or add "passhold scan --staged" to your existing hook.`,
      );
    }
  }

  writeFileSync(hookPath, PRE_COMMIT_SCRIPT, 'utf8');
  chmodSync(hookPath, 0o755);
  return { hookPath, updated: false };
}

function parseIgnores(flags: Map<string, string | true>): string[] {
  const raw = flags.get('ignore');
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((entry) => entry.trim().replace(/^\/+|\/+$/g, ''))
    .filter(Boolean);
}

/** Command entrypoint for `passhold scan`. */
export async function runScan(
  context: Context,
  args: { positional: string[]; flags: Map<string, string | true> },
  options: { cwd?: string } = {},
): Promise<number> {
  const cwd = options.cwd ?? process.cwd();
  const say = (line: string) => context.err(`${line}\n`);

  if (args.flags.has('install-hook')) {
    const { hookPath, updated } = installPreCommitHook(cwd, args.flags.has('force'));
    context.out(`${hookPath}\n`);
    say(updated ? `Updated Passhold pre-commit hook at ${hookPath}.` : `Installed Passhold pre-commit hook at ${hookPath}.`);
    say('Commits with hardcoded API keys or private keys will be blocked before they reach Git.');
    return 0;
  }

  const extraIgnores = parseIgnores(args.flags);
  const report = args.flags.has('staged')
    ? scanStaged(cwd, extraIgnores)
    : scanPaths(args.positional, cwd, extraIgnores);

  if (args.flags.has('json')) {
    context.out(`${JSON.stringify(report, null, 2)}\n`);
    return report.findings.length > 0 ? 1 : 0;
  }

  if (report.findings.length === 0) {
    say(`Scanned ${report.scannedFiles} file${report.scannedFiles === 1 ? '' : 's'}: no secrets found.`);
    return 0;
  }

  for (const finding of report.findings) {
    context.out(`${finding.file}:${finding.line}:${finding.column}\t[${finding.severity}]\t${finding.rule}\t${finding.preview}\n`);
  }
  const n = report.findings.length;
  say(`Found ${n} potential secret${n === 1 ? '' : 's'} across ${report.scannedFiles} file${report.scannedFiles === 1 ? '' : 's'}.`);
  say('Move secrets into Passhold: passhold import --env .env  (or annotate false positives with "passhold:ignore").');
  return 1;
}
