import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { buildMcpConfigSnippet } from '@passhold/core';
import { startMcpHttpServer } from '../src/mcp/http-server.js';

/** Raw HTTP helper that lets tests send arbitrary Host and Origin headers (unlike fetch). */
function rawHttp(
  port: number,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

describe('MCP Streamable HTTP server security and protocol behavior', () => {
  it('refuses to start when PASSHOLD_SESSION is present (any casing) or token is too short', async () => {
    await expect(
      startMcpHttpServer({ port: 0, env: { PASSHOLD_SESSION: 'owner-unlock-token' } }),
    ).rejects.toThrow(/PASSHOLD_SESSION/i);

    await expect(
      startMcpHttpServer({ port: 0, env: { passhold_session: 'leaked-lowercase' } }),
    ).rejects.toThrow(/PASSHOLD_SESSION/i);

    await expect(
      startMcpHttpServer({ port: 0, token: 'too-short', env: {} }),
    ).rejects.toThrow(/at least 16/i);
  });

  it('enforces Bearer auth, Host DNS-rebinding defense, Origin CSRF defense, query-token refusal, and body/batch caps', async () => {
    const handle = await startMcpHttpServer({
      port: 0,
      allowedHosts: ['mcp.example.test'],
      allowedOrigins: ['https://allowed.example.test'],
      env: {},
    });
    try {
      const authHeader = `Bearer ${handle.token}`;
      const initBody = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
      });

      // Health endpoint works on loopback without leaking secrets or machine IDs.
      const health = await rawHttp(handle.port, { method: 'GET', path: '/health', headers: { host: `127.0.0.1:${handle.port}` } });
      expect(health.status).toBe(200);
      expect(JSON.parse(health.body)).toMatchObject({ ok: true, transport: 'streamable-http', protocolVersion: '2025-03-26' });

      // Missing / wrong Bearer token -> 401
      const noAuth = await rawHttp(handle.port, {
        method: 'POST',
        path: '/mcp',
        headers: { host: `127.0.0.1:${handle.port}`, 'content-type': 'application/json' },
        body: initBody,
      });
      expect(noAuth.status).toBe(401);
      expect(noAuth.headers['www-authenticate']).toContain('Bearer');

      const badAuth = await rawHttp(handle.port, {
        method: 'POST',
        path: '/mcp',
        headers: { host: `127.0.0.1:${handle.port}`, authorization: 'Bearer wrong-token-value', 'content-type': 'application/json' },
        body: initBody,
      });
      expect(badAuth.status).toBe(401);

      // Query-string token MUST be rejected -> 400
      const queryTok = await rawHttp(handle.port, {
        method: 'POST',
        path: `/mcp?token=${encodeURIComponent(handle.token)}`,
        headers: { host: `127.0.0.1:${handle.port}`, authorization: authHeader, 'content-type': 'application/json' },
        body: initBody,
      });
      expect(queryTok.status).toBe(400);

      // DNS rebinding Host header -> 403
      const rebind = await rawHttp(handle.port, {
        method: 'POST',
        path: '/mcp',
        headers: { host: 'evil.attacker.invalid', authorization: authHeader, 'content-type': 'application/json' },
        body: initBody,
      });
      expect(rebind.status).toBe(403);

      // Explicit allowedHosts entry succeeds
      const proxyHost = await rawHttp(handle.port, {
        method: 'POST',
        path: '/mcp',
        headers: { host: 'mcp.example.test', authorization: authHeader, 'content-type': 'application/json' },
        body: initBody,
      });
      expect(proxyHost.status).toBe(200);

      // Unlisted Origin header (CSRF) -> 403
      const badOrigin = await rawHttp(handle.port, {
        method: 'POST',
        path: '/mcp',
        headers: {
          host: `127.0.0.1:${handle.port}`,
          origin: 'https://evil.attacker.invalid',
          authorization: authHeader,
          'content-type': 'application/json',
        },
        body: initBody,
      });
      expect(badOrigin.status).toBe(403);

      // Allowlisted Origin succeeds
      const okOrigin = await rawHttp(handle.port, {
        method: 'POST',
        path: '/mcp',
        headers: {
          host: `127.0.0.1:${handle.port}`,
          origin: 'https://allowed.example.test',
          authorization: authHeader,
          'content-type': 'application/json',
        },
        body: initBody,
      });
      expect(okOrigin.status).toBe(200);

      // Wrong Content-Type -> 415
      const badCt = await rawHttp(handle.port, {
        method: 'POST',
        path: '/mcp',
        headers: { host: `127.0.0.1:${handle.port}`, authorization: authHeader, 'content-type': 'text/plain' },
        body: initBody,
      });
      expect(badCt.status).toBe(415);

      // Oversized body (> 256 KiB) -> 413
      const big = await rawHttp(handle.port, {
        method: 'POST',
        path: '/mcp',
        headers: { host: `127.0.0.1:${handle.port}`, authorization: authHeader, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping', params: { pad: 'a'.repeat(300 * 1024) } }),
      });
      expect(big.status).toBe(413);

      // GET /mcp -> 405
      const getMcp = await rawHttp(handle.port, {
        method: 'GET',
        path: '/mcp',
        headers: { host: `127.0.0.1:${handle.port}`, authorization: authHeader },
      });
      expect(getMcp.status).toBe(405);

      // Full session lifecycle: initialize -> notification (202) -> tools/list (9 tools incl. get_totp) -> status -> DELETE (204) -> reuse (404)
      const initRes = await rawHttp(handle.port, {
        method: 'POST',
        path: '/mcp',
        headers: { host: `127.0.0.1:${handle.port}`, authorization: authHeader, 'content-type': 'application/json' },
        body: initBody,
      });
      expect(initRes.status).toBe(200);
      const sessionId = String(initRes.headers['mcp-session-id'] || '');
      expect(sessionId.length).toBeGreaterThan(16);
      expect(initRes.headers['mcp-protocol-version']).toBe('2025-03-26');
      expect(JSON.parse(initRes.body).result.protocolVersion).toBe('2025-03-26');

      const notif = await rawHttp(handle.port, {
        method: 'POST',
        path: '/mcp',
        headers: {
          host: `127.0.0.1:${handle.port}`,
          authorization: authHeader,
          'content-type': 'application/json',
          'mcp-session-id': sessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });
      expect(notif.status).toBe(202);

      const listTools = await rawHttp(handle.port, {
        method: 'POST',
        path: '/mcp',
        headers: {
          host: `127.0.0.1:${handle.port}`,
          authorization: authHeader,
          'content-type': 'application/json',
          'mcp-session-id': sessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      expect(listTools.status).toBe(200);
      const toolNames = (JSON.parse(listTools.body).result.tools as Array<{ name: string }>).map((t) => t.name);
      expect(toolNames).toContain('get_totp');
      expect(toolNames).toHaveLength(9);

      // Batch > 20 items -> 400
      const hugeBatch = await rawHttp(handle.port, {
        method: 'POST',
        path: '/mcp',
        headers: {
          host: `127.0.0.1:${handle.port}`,
          authorization: authHeader,
          'content-type': 'application/json',
          'mcp-session-id': sessionId,
        },
        body: JSON.stringify(Array.from({ length: 21 }, (_, i) => ({ jsonrpc: '2.0', id: i + 1, method: 'ping' }))),
      });
      expect(hugeBatch.status).toBe(400);

      // DELETE closes session; subsequent call with same Mcp-Session-Id returns 404.
      const del = await rawHttp(handle.port, {
        method: 'DELETE',
        path: '/mcp',
        headers: {
          host: `127.0.0.1:${handle.port}`,
          authorization: authHeader,
          'mcp-session-id': sessionId,
        },
      });
      expect(del.status).toBe(204);

      const afterDel = await rawHttp(handle.port, {
        method: 'POST',
        path: '/mcp',
        headers: {
          host: `127.0.0.1:${handle.port}`,
          authorization: authHeader,
          'content-type': 'application/json',
          'mcp-session-id': sessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
      });
      expect(afterDel.status).toBe(404);
    } finally {
      await handle.close();
    }
  });

  it('stops accepting calls once --expires timestamp passes', async () => {
    let clock = 1_700_000_000_000;
    const handle = await startMcpHttpServer({
      port: 0,
      expiresAt: clock + 5_000,
      now: () => clock,
      env: {},
    });
    try {
      const ok = await rawHttp(handle.port, {
        method: 'POST',
        path: '/mcp',
        headers: {
          host: `127.0.0.1:${handle.port}`,
          authorization: `Bearer ${handle.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      expect(ok.status).toBe(200);

      clock += 6_000;
      const expired = await rawHttp(handle.port, {
        method: 'POST',
        path: '/mcp',
        headers: {
          host: `127.0.0.1:${handle.port}`,
          authorization: `Bearer ${handle.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      });
      expect(expired.status).toBe(403);
    } finally {
      await handle.close();
    }
  });
});

describe('Multi-agent MCP config snippets', () => {
  it('generates valid config snippets for openclaw, hermes, http, cloud, vscode, cursor, standard, and raw', () => {
    const oc = JSON.parse(buildMcpConfigSnippet('openclaw'));
    expect(oc.mcp.servers.passhold).toEqual({ command: 'passhold', args: ['mcp'] });

    const hermes = buildMcpConfigSnippet('hermes', { command: '/opt/homebrew/bin/passhold' });
    expect(hermes).toContain('mcp_servers:');
    expect(hermes).toContain('command: "/opt/homebrew/bin/passhold"');
    expect(hermes).toContain('- mcp');

    const httpCfg = JSON.parse(buildMcpConfigSnippet('http', { httpUrl: 'https://mcp.example.test/mcp' }));
    expect(httpCfg.mcpServers.passhold).toEqual({
      type: 'http',
      url: 'https://mcp.example.test/mcp',
      headers: { Authorization: 'Bearer ${PASSHOLD_MCP_HTTP_TOKEN}' },
    });

    const cloud = buildMcpConfigSnippet('cloud');
    expect(cloud).toContain('PASSHOLD_MACHINE_TOKEN');
    expect(cloud).toContain('passhold mcp --http');

    const vscode = JSON.parse(buildMcpConfigSnippet('vscode'));
    expect(vscode.servers.passhold.type).toBe('stdio');

    const std = JSON.parse(buildMcpConfigSnippet('standard'));
    expect(std.mcpServers.passhold.args).toEqual(['mcp']);

    expect(buildMcpConfigSnippet('raw').trim()).toBe('passhold mcp');
  });
});
