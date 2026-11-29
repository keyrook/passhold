import { describe, expect, it } from 'vitest';
import { isPlaceholderSecret, redactSecretPreview, scanText, shannonEntropy } from '../src/scan.js';

describe('secret leak scanner', () => {
  it('detects known API key formats and masks every finding preview', () => {
    const stripe = 'sk_live_51N9x8K2mPq7RtVwYz';
    const github = 'ghp_9x8K2mPq7RtVwYzAbCdEfGhIjKlMnOpQrStUv';
    const gitlab = 'glpat-9x8K2mPq7RtVwYzAbCdEfGhIj';
    const aws = 'AKIA9X8K2MPQ7RTVWYZA';
    const passholdToken = 'phm_9x8K2mPq7RtVwYzAbCdEfGhIjKlMn';
    const doc = [
      `STRIPE_API_KEY=${stripe}`,
      `GITHUB_TOKEN="${github}"`,
      `GITLAB_TOKEN=${gitlab}`,
      `AWS_ACCESS_KEY_ID=${aws}`,
      `PASSHOLD_MACHINE_TOKEN=${passholdToken}`,
      'AWS_DOC_SAMPLE=AKIAIOSFODNN7EXAMPLE',
    ].join('\n');

    const findings = scanText(doc, { file: '.env' });
    expect(findings.map((f) => f.rule)).toEqual([
      'api-key:stripe',
      'api-key:github',
      'api-key:gitlab',
      'api-key:aws',
      'api-key:passhold',
    ]);
    expect(findings.every((f) => f.severity === 'high')).toBe(true);
    for (const [finding, raw] of [
      [findings[0]!, stripe],
      [findings[1]!, github],
      [findings[2]!, gitlab],
      [findings[3]!, aws],
      [findings[4]!, passholdToken],
    ] as const) {
      expect(finding.preview).not.toContain(raw);
      expect(finding.preview).toContain('••••');
    }
  });

  it('detects PEM private keys and database URLs with embedded passwords', () => {
    const doc = [
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      'DATABASE_URL=postgres://admin:S3cur3P@ssw0rd!@db.internal:5432/prod',
    ].join('\n');
    const findings = scanText(doc, { file: 'deploy.env' });
    expect(findings.map((f) => f.rule)).toEqual(['private-key', 'connection-url']);
    expect(findings[1]!.preview).not.toContain('S3cur3P');
  });

  it('detects high-entropy generic secret assignments while ignoring placeholders and passhold:// references', () => {
    const doc = [
      'API_KEY=passhold://Vault/Stripe/key',
      'STRIPE_API_KEY=${STRIPE_API_KEY}',
      'DB_PASSWORD={{ passhold://Vault/DB/password }}',
      'CLIENT_SECRET=your_client_secret_here',
      'WEBHOOK_SECRET=wh_9aK4mP8xQ2vR7nT5bY1zW6cF3hJ0dL',
      'REGULAR_SETTING=hello_world_application_name',
    ].join('\n');

    const findings = scanText(doc, { file: '.env' });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.rule).toBe('generic-secret');
    expect(findings[0]!.line).toBe(5);
    expect(findings[0]!.severity).toBe('medium');
    expect(findings[0]!.preview).not.toContain('wh_9aK4mP8xQ2vR7nT5bY1zW6cF3hJ0dL');
  });

  it('respects inline passhold:ignore annotations', () => {
    const doc = [
      'STRIPE_API_KEY=sk_live_51N9x8K2mPq7RtVwYz # passhold:ignore',
      'GITHUB_TOKEN=ghp_9x8K2mPq7RtVwYzAbCdEfGhIjKlMnOpQrStUv',
    ].join('\n');

    const findings = scanText(doc, { file: '.env' });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.rule).toBe('api-key:github');
    expect(findings[0]!.line).toBe(2);
  });

  it('avoids false positives on publishable keys, UUIDs, code identifiers, and short prefixes', () => {
    const doc = [
      'const pk = "pk_live_51N9x8K2mPq7RtVwYzAbCdEfGhIjKlMn";',
      'const re_render_handler_function_name = true;',
      'const secret_id = "550e8400-e29b-41d4-a716-446655440000";',
      'const api_key = config.stripe.apiKey;',
      'const private_key = "/etc/ssl/private/server.pem";',
    ].join('\n');

    expect(scanText(doc, { file: 'app.ts' })).toEqual([]);
  });

  it('computes entropy, placeholders, and safe previews accurately', () => {
    expect(shannonEntropy('')).toBe(0);
    expect(shannonEntropy('aaaaaaaaaa')).toBe(0);
    expect(shannonEntropy('aB3$kL9!pQ2@zX7#')).toBeGreaterThan(3.5);
    expect(isPlaceholderSecret('passhold://My/Key')).toBe(true);
    expect(isPlaceholderSecret('changeme_123456')).toBe(true);
    expect(isPlaceholderSecret('9aK4mP8xQ2vR7nT5bY1z')).toBe(false);
    expect(redactSecretPreview('short')).toBe('••••');
    expect(redactSecretPreview('sk_live_51N9x8K2mPq7RtVw')).toBe('sk_liv••••RtVw');
  });
});
