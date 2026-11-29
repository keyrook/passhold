import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { toBase64, utf8 } from '@passhold/core';
import { parseDurationMs } from '../src/duration.js';
import type { MachineRuntime } from '../src/mcp/runtime.js';
import { startSecretProxy, type SecretProxyHandle } from '../src/proxy.js';

interface EchoRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

async function startUpstream(): Promise<{
  server: Server;
  origin: string;
  host: string;
  seen: EchoRequest[];
  close(): Promise<void>;
}> {
  const seen: EchoRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      seen.push({ method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers, body });

      if (req.url === '/v1/redirect') {
        res.writeHead(302, { location: 'https://evil.example/steal' });
        res.end('redirecting');
        return;
      }

      const authHeader = String(req.headers['authorization'] ?? req.headers['x-api-key'] ?? '');
      const secretEcho = authHeader.replace(/^Bearer\s+/i, '');
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-upstream-echo': `token=${secretEcho}`,
      });
      res.end(
        JSON.stringify({
          ok: true,
          path: req.url,
          method: req.method,
          echoRaw: secretEcho,
          echoBase64: secretEcho ? toBase64(utf8(secretEcho)) : '',
          bodyReceived: body,
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    origin: `http://127.0.0.1:${port}`,
    host: `127.0.0.1:${port}`,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('duration parser', () => {
  it('parses valid durations and rejects invalid ones', () => {
    expect(parseDurationMs('15m')).toBe(15 * 60_000);
    expect(parseDurationMs('4h')).toBe(4 * 3_600_000);
    expect(parseDurationMs('7d')).toBe(7 * 86_400_000);
    expect(() => parseDurationMs('abc')).toThrow(/duration/);
    expect(() => parseDurationMs('0h')).toThrow(/greater than zero/);
    expect(() => parseDurationMs('10s', { minMs: 60_000 })).toThrow(/too short/);
    expect(() => parseDurationMs('400d', { maxMs: 365 * 86_400_000 })).toThrow(/too long/);
  });
});

describe('passhold proxy (Zero-Secret Local HTTP Proxy)', () => {
  it('injects credentials on allowed host, strips client auth and accept-encoding, and redacts response echoes', async () => {
    const upstream = await startUpstream();
    cleanups.push(() => upstream.close());

    const secret = 'sk_live_ProxyTest9876543210';
    const proxy: SecretProxyHandle = await startSecretProxy({
      target: upstream.origin,
      item: 'Stripe',
      directItem: {
        label: 'Stripe',
        field: 'key',
        secretValue: secret,
        delivery: { hosts: [upstream.host], sendAs: 'bearer', keyId: null, env: 'STRIPE_API_KEY' },
        redact: [{ label: 'Stripe', field: 'key', value: secret }],
      },
    });
    cleanups.push(() => proxy.close());

    // Health endpoint never exposes secrets
    const healthRes = await fetch(`${proxy.url}/__passhold__/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { ok: boolean; mode: string; target: string };
    expect(health).toMatchObject({ ok: true, mode: 'direct', target: upstream.origin });

    // Client passes a dummy SDK key + Accept-Encoding: gzip; proxy strips both and injects real secret
    const res = await fetch(`${proxy.url}/v1/customers?limit=5`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer passhold-dummy-key',
        'accept-encoding': 'gzip, br',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'Ada' }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-passhold-proxied')).toBe('1');
    // Upstream received the REAL secret and NO gzip accept-encoding
    expect(upstream.seen).toHaveLength(1);
    expect(upstream.seen[0]!.headers['authorization']).toBe(`Bearer ${secret}`);
    expect(upstream.seen[0]!.headers['accept-encoding']).toBeUndefined();
    expect(upstream.seen[0]!.url).toBe('/v1/customers?limit=5');

    // Response header AND response body MUST have both raw and base64 echoes redacted!
    expect(res.headers.get('x-upstream-echo')).not.toContain(secret);
    expect(res.headers.get('x-upstream-echo')).toContain('[passhold:Stripe/key]');
    const bodyText = await res.text();
    expect(bodyText).not.toContain(secret);
    expect(bodyText).not.toContain(toBase64(utf8(secret)));
    expect(bodyText).toContain('[passhold:Stripe/key]');
  });

  it('enforces method bounds, path bounds, traversal rejection, no redirects, proxy tokens, and TTL expiration', async () => {
    const upstream = await startUpstream();
    cleanups.push(() => upstream.close());

    const secret = 'glpat-ZeroSecretHeaderKey1234567890';
    let fakeNow = 1_700_000_000_000;
    const proxy = await startSecretProxy({
      target: upstream.origin,
      item: 'GitLab',
      bounds: { methods: ['GET', 'HEAD'], paths: ['/v1/*'] },
      proxyToken: 'php_local_session_token',
      expiresAt: fakeNow + 60_000,
      now: () => fakeNow,
      directItem: {
        label: 'GitLab',
        field: 'key',
        secretValue: secret,
        delivery: { hosts: [upstream.host], sendAs: 'header:x-api-key', keyId: null, env: 'GITLAB_TOKEN' },
        redact: [{ label: 'GitLab', field: 'key', value: secret }],
      },
    });
    cleanups.push(() => proxy.close());

    // 1. Missing/wrong proxy token -> 401
    expect((await fetch(`${proxy.url}/v1/models`)).status).toBe(401);

    // 2. Valid token + allowed GET /v1/models -> 200, client dummy x-api-key stripped & replaced
    const okRes = await fetch(`${proxy.url}/v1/models`, {
      headers: {
        'x-passhold-proxy-token': 'php_local_session_token',
        'x-api-key': 'dummy-client-key',
      },
    });
    expect(okRes.status).toBe(200);
    expect(upstream.seen[0]!.headers['x-api-key']).toBe(secret);

    // 3. Disallowed method POST -> 403
    const postRes = await fetch(`${proxy.url}/v1/models`, {
      method: 'POST',
      headers: { 'x-passhold-proxy-token': 'php_local_session_token' },
      body: '{}',
    });
    expect(postRes.status).toBe(403);

    // 4. Disallowed path /v2/secret -> 403
    const badPathRes = await fetch(`${proxy.url}/v2/secret`, {
      headers: { 'x-passhold-proxy-token': 'php_local_session_token' },
    });
    expect(badPathRes.status).toBe(403);

    // 5. Encoded traversal /v1/%2e%2e/admin -> 403
    const travRes = await fetch(`${proxy.url}/v1/%2e%2e/admin`, {
      headers: { 'x-passhold-proxy-token': 'php_local_session_token' },
    });
    expect(travRes.status).toBe(403);

    // 6. Redirects are NEVER followed (302 returned verbatim with Location header intact)
    const redirRes = await fetch(`${proxy.url}/v1/redirect`, {
      redirect: 'manual',
      headers: { 'x-passhold-proxy-token': 'php_local_session_token' },
    });
    expect(redirRes.status).toBe(302);
    expect(redirRes.headers.get('location')).toBe('https://evil.example/steal');

    // 7. After TTL expiration -> 403
    fakeNow += 120_000;
    const expRes = await fetch(`${proxy.url}/v1/models`, {
      headers: { 'x-passhold-proxy-token': 'php_local_session_token' },
    });
    expect(expRes.status).toBe(403);
  });

  it('rejects misconfigured target host not in item allowlist at startup', async () => {
    await expect(
      startSecretProxy({
        target: 'https://evil.example',
        item: 'Stripe',
        directItem: {
          label: 'Stripe',
          field: 'key',
          secretValue: 'sk_live_secret1234567890',
          delivery: { hosts: ['api.stripe.com'], sendAs: 'bearer', keyId: null, env: 'STRIPE_API_KEY' },
          redact: [],
        },
      }),
    ).rejects.toThrow(/not in the allowed hosts/i);
  });

  it('delegates multi-item route requests to MachineRuntime with stripDeliveryHeaders enabled', async () => {
    const calls: unknown[] = [];
    const fakeRuntime = {
      httpRequest: async (req: unknown) => {
        calls.push(req);
        return {
          status: 200,
          statusText: 'OK',
          headers: [['content-type', 'application/json']] as [string, string][],
          body: '{"delegated":true}',
          truncated: false,
          redirected: false,
        };
      },
      flushLogs: async () => ({ sent: 0, pending: 0 }),
    } as unknown as MachineRuntime;

    const proxy = await startSecretProxy({ runtime: fakeRuntime });
    cleanups.push(() => proxy.close());

    const res = await fetch(`${proxy.url}/proxy/Stripe/https://api.stripe.com/v1/customers`, {
      headers: { authorization: 'Bearer dummy-key', 'x-passhold-reason': 'List customers' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ delegated: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      item: 'Stripe',
      method: 'GET',
      url: 'https://api.stripe.com/v1/customers',
      reason: 'List customers',
      stripDeliveryHeaders: true,
    });
    // Dummy authorization header was stripped before passing to MachineRuntime
    expect((calls[0] as { headers: Record<string, string> }).headers['authorization']).toBeUndefined();
  });
});
