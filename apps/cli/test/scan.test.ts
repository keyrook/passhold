import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Context } from '../src/cli.js';
import { run } from '../src/cli.js';
import { installPreCommitHook, runScan, scanStaged } from '../src/scan.js';

const temps: string[] = [];

function tempDir(prefix = 'passhold-scan-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function mockContext(argv: string[], env: NodeJS.ProcessEnv = {}): { context: Context; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    context: {
      argv,
      env,
      out: (text) => stdout.push(text),
      err: (text) => stderr.push(text),
      secret: async () => '',
      input: async () => '',
      exec: async () => 0,
    },
  };
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('passhold scan', () => {
  it('scans a directory locally, detects leaks, masks previews, and skips ignored/binary/lock files', async () => {
    const dir = tempDir();
    const liveKey = 'sk_live_51N9x8K2mPq7RtVwYz';
    writeFileSync(join(dir, '.env'), `STRIPE_API_KEY=${liveKey}\nDB_PASS=passhold://personal/DB/password\n`);
    writeFileSync(join(dir, 'ignored.env'), `GITHUB_TOKEN=ghp_9x8K2mPq7RtVwYzAbCdEfGhIjKlMnOpQrStUv # passhold:ignore\n`);
    writeFileSync(join(dir, 'package-lock.json'), `{"token":"${liveKey}"}`);
    writeFileSync(join(dir, 'binary.dat'), Buffer.from([0x00, 0x01, 0x02, ...Buffer.from(liveKey)]));
    mkdirSync(join(dir, 'node_modules/pkg'), { recursive: true });
    writeFileSync(join(dir, 'node_modules/pkg/index.js'), `const k = "${liveKey}";\n`);

    const { context, stdout, stderr } = mockContext(['scan', dir]);
    const code = await run(context);
    expect(code).toBe(1);
    const out = stdout.join('');
    expect(out).toContain('api-key:stripe');
    expect(out).not.toContain(liveKey);
    expect(out).not.toContain('package-lock.json');
    expect(out).not.toContain('binary.dat');
    expect(out).not.toContain('node_modules');
    expect(stderr.join('')).toContain('Found 1 potential secret');
  });

  it('returns exit code 0 and structured JSON when clean or when leaked path is ignored', async () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'fixtures'), { recursive: true });
    writeFileSync(join(dir, 'fixtures/sample.env'), 'GITLAB_TOKEN=glpat-9x8K2mPq7RtVwYzAbCdEfGhIj\n');
    writeFileSync(join(dir, 'app.ts'), 'export const key = process.env.GITLAB_TOKEN;\n');

    const { context, stdout } = mockContext(['scan', dir, '--ignore', 'fixtures', '--json']);
    const code = await runScan(context, { positional: ['.'], flags: new Map<string, string | true>([['ignore', 'fixtures'], ['json', true]]) }, { cwd: dir });
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout.join('')) as { scannedFiles: number; findings: unknown[] };
    expect(parsed.scannedFiles).toBe(1);
    expect(parsed.findings).toEqual([]);
  });

  it('scans only staged Git blobs with --staged and installs an executable pre-commit hook', () => {
    const repo = tempDir('passhold-git-');
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.test'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo });

    // Unstaged leak should NOT trigger `--staged`, staged leak MUST trigger it.
    writeFileSync(join(repo, 'clean.txt'), 'hello world\n');
    writeFileSync(join(repo, 'unstaged.env'), 'GITHUB_TOKEN=ghp_9x8K2mPq7RtVwYzAbCdEfGhIjKlMnOpQrStUv\n');
    execFileSync('git', ['add', 'clean.txt'], { cwd: repo });
    expect(scanStaged(repo).findings).toEqual([]);

    writeFileSync(join(repo, 'staged.env'), 'GITHUB_TOKEN=ghp_9x8K2mPq7RtVwYzAbCdEfGhIjKlMnOpQrStUv\n');
    execFileSync('git', ['add', 'staged.env'], { cwd: repo });
    const stagedReport = scanStaged(repo);
    expect(stagedReport.findings).toHaveLength(1);
    expect(stagedReport.findings[0]!.file).toBe('staged.env');
    expect(stagedReport.findings[0]!.rule).toBe('api-key:github');

    // Hook installation + non-clobber protection + --force overwrite.
    const installed = installPreCommitHook(repo, false);
    expect(installed.updated).toBe(false);
    expect(readFileSync(installed.hookPath, 'utf8')).toContain('passhold scan --staged');
    if (process.platform !== 'win32') {
      expect(statSync(installed.hookPath).mode & 0o111).toBeGreaterThan(0);
    }

    // Re-running on an existing passhold hook updates cleanly without --force.
    expect(installPreCommitHook(repo, false).updated).toBe(true);

    // Custom non-passhold hook is protected unless --force is passed.
    writeFileSync(installed.hookPath, '#!/bin/sh\necho custom\n');
    chmodSync(installed.hookPath, 0o755);
    expect(() => installPreCommitHook(repo, false)).toThrow(/pre-commit hook already exists/i);
    expect(installPreCommitHook(repo, true).updated).toBe(false);
    expect(readFileSync(installed.hookPath, 'utf8')).toContain('# passhold-pre-commit');
  });
});
