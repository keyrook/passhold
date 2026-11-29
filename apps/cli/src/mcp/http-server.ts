/**
 * `passhold mcp --http`: Streamable HTTP (MCP 2025-03-26) server backed by
 * `MachineRuntime`, letting remote cloud VMs and autonomous agents connect
 * through an HTTPS tunnel or reverse proxy while decryption keys stay strictly
 * on the owner's machine.
 *
 * Security invariants:
 * - Refuses to start if `PASSHOLD_SESSION` (in any casing) is set in env.
 * - Binds strictly to loopback (`127.0.0.1`) only — TLS termination is handled
 *   by the owner's tunnel or reverse proxy.
 * - Requires a strong Bearer token (`Authorization: Bearer <token>`, checked
 *   with `timingSafeEqual`) on every `/mcp` call; refuses query-string tokens.
 * - Validates `Host` (DNS-rebinding defense) and rejects browser `Origin`
 *   headers unless explicitly allowlisted via `--allowed-origin`.
 * - Caps request body size at 256 KiB, caps JSON-RPC batches at 20 messages,
 *   tracks `Mcp-Session-Id` with bounded session state, and supports `--expires`.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { VERSION, type Account } from '../account.js';
import type { Args, Context } from '../cli.js';
import { parseDurationMs } from '../duration.js';
import { hasPassholdSession, loadMachineIdentity } from '../machine.js';
import { CliError } from '../reference.js';
import type { Store } from '../store.js';
import { MachineRuntime } from './runtime.js';
import { handleMcpMessage, type JsonRpcRequest, type JsonRpcResponse } from './server.js';

const MAX_MCP_BODY_BYTES = 256 * 1024;
const MAX_BATCH_SIZE = 20;
const MAX_SESSIONS = 64;
const MAX_TTL_MS = 365 * 86_400_000;
const MIN_TOKEN_LENGTH = 16;
const DEFAULT_HTTP_PORT = 3847;
const PROTOCOL_VERSION = '2025-03-26';

export interface McpHttpServerOptions {
  /** Loopback port to listen on (0 picks an ephemeral free port). Defaults to 3847. */
  port?: number;
  /** Shared Bearer token (auto-generated if omitted). */
  token?: string;
  /** Extra allowed Host header hostnames (without port) when behind a tunnel/proxy. */
  allowedHosts?: readonly string[];
  /** Optional allowlisted Origin header values (browser CORS/CSRF defense; empty denies all Origin headers). */
  allowedOrigins?: readonly string[];
  /** Optional UNIX ms expiry after which calls return 403 and the server shuts down. */
  expiresAt?: number | null;
  /** Pre-built runtime (primarily for tests); otherwise lazily loaded from `store` + `account`. */
  runtime?: MachineRuntime | null;
  /** Lazy runtime factory when `runtime` is not pre-supplied. */
  ensureRuntime?: () => Promise<MachineRuntime | null>;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  signal?: AbortSignal;
}

export interface McpHttpServerHandle {
  host: '127.0.0.1';
  port: number;
  url: string;
  token: string;
  expiresAt: number | null;
  close(): Promise<void>;
  done: Promise<void>;
}

function constantTimeEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function singleHeader(req: IncomingMessage, name: string): string {
  const raw = req.headers[name.toLowerCase()];
  if (Array.isArray(raw)) return (raw[0] ?? '').trim();
  return typeof raw === 'string' ? raw.trim() : '';
}

function normalizeHostHeader(hostHeader: string): string | null {
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']');
    if (close < 0) return null;
    return trimmed.slice(0, close + 1);
  }
  const colon = trimmed.indexOf(':');
  return colon >= 0 ? trimmed.slice(0, colon) : trimmed;
}

function normalizeAllowedHost(entry: string): string | null {
  const cleaned = entry.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  return normalizeHostHeader(cleaned);
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const buf = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(buf.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(buf);
}

function writeEmpty(res: ServerResponse, status: number, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(status, {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end();
}

async function readBodyLimited(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > MAX_MCP_BODY_BYTES) {
      throw Object.assign(new Error('Request body exceeds 256 KiB limit.'), { httpStatus: 413 });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isJsonRpcObject(val: unknown): val is JsonRpcRequest {
  return (
    val !== null &&
    typeof val === 'object' &&
    !Array.isArray(val) &&
    (val as Record<string, unknown>).jsonrpc === '2.0' &&
    typeof (val as Record<string, unknown>).method === 'string'
  );
}

/** Starts a hardened loopback MCP Streamable HTTP server. */
export async function startMcpHttpServer(options: McpHttpServerOptions = {}): Promise<McpHttpServerHandle> {
  const env = options.env ?? process.env;
  if (hasPassholdSession(env)) {
    throw new CliError('Refusing to start passhold mcp --http while PASSHOLD_SESSION is set in the environment. Unset PASSHOLD_SESSION first.');
  }

  const now = options.now ?? Date.now;
  const expiresAt = options.expiresAt ?? null;
  if (expiresAt !== null && expiresAt <= now()) {
    throw new CliError('MCP HTTP server expiry must be in the future.');
  }

  let token = options.token?.trim() || '';
  if (token) {
    if (token.length < MIN_TOKEN_LENGTH || /\s/.test(token)) {
      throw new CliError(`MCP HTTP bearer token must be at least ${MIN_TOKEN_LENGTH} non-whitespace characters.`);
    }
  } else {
    token = `phm_${randomBytes(32).toString('base64url')}`;
  }

  const allowedHosts = new Set<string>(['127.0.0.1', 'localhost', '[::1]']);
  for (const h of options.allowedHosts ?? []) {
    const norm = normalizeAllowedHost(h);
    if (norm) allowedHosts.add(norm);
  }
  const allowedOrigins = new Set<string>(
    (options.allowedOrigins ?? []).map((o) => o.trim().toLowerCase()).filter(Boolean),
  );

  const sessions = new Set<string>();
  const registerSession = (): string => {
    const sid = randomBytes(24).toString('base64url');
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = sessions.values().next().value;
      if (oldest) sessions.delete(oldest);
    }
    sessions.add(sid);
    return sid;
  };

  let activeRuntime: MachineRuntime | null = options.runtime ?? null;
  const resolveRuntime = async (forToolCall: boolean): Promise<MachineRuntime | null> => {
    if (activeRuntime) return activeRuntime;
    if (forToolCall && options.ensureRuntime) {
      activeRuntime = await options.ensureRuntime();
    }
    return activeRuntime;
  };

  let closed = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => {
    resolveDone = r;
  });

  const server: Server = http.createServer((req, res) => {
    void (async () => {
      try {
        if (expiresAt !== null && now() >= expiresAt) {
          writeJson(res, 403, { error: 'MCP HTTP session expired.' });
          void close();
          return;
        }

        // DNS-rebinding defense: verify Host header.
        const hostName = normalizeHostHeader(singleHeader(req, 'host'));
        if (!hostName || !allowedHosts.has(hostName)) {
          writeJson(res, 403, { error: 'Forbidden Host header.' });
          return;
        }

        // Browser CSRF defense: reject Origin headers unless explicitly allowlisted.
        const origin = singleHeader(req, 'origin');
        if (origin && !allowedOrigins.has(origin.toLowerCase())) {
          writeJson(res, 403, { error: 'Forbidden Origin header.' });
          return;
        }

        let parsedUrl: URL;
        try {
          parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
        } catch {
          writeJson(res, 400, { error: 'Invalid request URL.' });
          return;
        }

        // Never accept credentials in URL query strings.
        if (parsedUrl.searchParams.has('token') || parsedUrl.searchParams.has('access_token')) {
          writeJson(res, 400, { error: 'Bearer token must be sent in the Authorization header, not the query string.' });
          return;
        }

        if (parsedUrl.pathname === '/health') {
          if ((req.method || 'GET').toUpperCase() !== 'GET') {
            writeEmpty(res, 405, { allow: 'GET' });
            return;
          }
          writeJson(res, 200, { ok: true, transport: 'streamable-http', protocolVersion: PROTOCOL_VERSION, version: VERSION });
          return;
        }

        if (parsedUrl.pathname !== '/mcp') {
          writeJson(res, 404, { error: 'Not found.' });
          return;
        }

        // Constant-time Bearer token check on every /mcp request.
        const auth = singleHeader(req, 'authorization');
        const bearerMatch = /^Bearer\s+(\S+)$/i.exec(auth);
        if (!bearerMatch || !constantTimeEquals(bearerMatch[1]!, token)) {
          writeJson(
            res,
            401,
            { error: 'Unauthorized.' },
            { 'www-authenticate': 'Bearer realm="passhold-mcp"' },
          );
          return;
        }

        const method = (req.method || 'GET').toUpperCase();
        const incomingSession = singleHeader(req, 'mcp-session-id');

        if (method === 'DELETE') {
          if (!incomingSession || !sessions.has(incomingSession)) {
            writeJson(res, 404, { error: 'Unknown MCP session.' });
            return;
          }
          sessions.delete(incomingSession);
          writeEmpty(res, 204);
          return;
        }

        if (method === 'GET') {
          writeEmpty(res, 405, { allow: 'POST, DELETE' });
          return;
        }

        if (method !== 'POST') {
          writeEmpty(res, 405, { allow: 'POST, DELETE' });
          return;
        }

        const contentType = singleHeader(req, 'content-type').toLowerCase();
        if (!contentType.startsWith('application/json')) {
          writeJson(res, 415, { error: 'Content-Type must be application/json.' });
          return;
        }

        const rawBody = await readBodyLimited(req);
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
          return;
        }

        const isBatch = Array.isArray(parsed);
        const messages: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
        if (messages.length === 0 || messages.length > MAX_BATCH_SIZE) {
          writeJson(res, 400, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: `JSON-RPC batch must contain between 1 and ${MAX_BATCH_SIZE} messages.` },
          });
          return;
        }

        const isInitializeCall = messages.some((m) => isJsonRpcObject(m) && m.method === 'initialize');
        if (incomingSession && !sessions.has(incomingSession)) {
          writeJson(res, 404, { error: 'Unknown or closed MCP session.' });
          return;
        }

        let responseSession = incomingSession;
        if (isInitializeCall && !responseSession) {
          responseSession = registerSession();
        }

        const responses: JsonRpcResponse[] = [];
        for (const item of messages) {
          if (!isJsonRpcObject(item)) {
            responses.push({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
            continue;
          }
          let runtimeForCall: MachineRuntime | null = activeRuntime;
          if (item.method === 'tools/call' && !runtimeForCall) {
            try {
              runtimeForCall = await resolveRuntime(true);
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              responses.push({
                jsonrpc: '2.0',
                id: item.id ?? null,
                result: { isError: true, content: [{ type: 'text', text: message }] },
              });
              continue;
            }
          }
          const resp = await handleMcpMessage(runtimeForCall, item);
          if (resp) responses.push(resp);
        }

        const headers: Record<string, string> = {
          'mcp-protocol-version': PROTOCOL_VERSION,
          ...(responseSession ? { 'mcp-session-id': responseSession } : {}),
        };

        if (responses.length === 0) {
          writeEmpty(res, 202, headers);
          return;
        }

        writeJson(res, 200, isBatch ? responses : responses[0], headers);
      } catch (error) {
        const status = (error as { httpStatus?: number })?.httpStatus ?? 500;
        const message = status < 500 && error instanceof Error ? error.message : 'Internal server error.';
        if (!res.headersSent) writeJson(res, status, { error: message });
      }
    })();
  });

  const requestedPort = options.port ?? DEFAULT_HTTP_PORT;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const actualPort = (server.address() as AddressInfo).port;
  const flushTimer = setInterval(() => {
    void activeRuntime?.flushLogs(false).catch(() => undefined);
  }, 60_000);
  flushTimer.unref?.();

  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
  if (expiresAt !== null) {
    const delay = Math.max(1, expiresAt - now());
    expiryTimer = setTimeout(() => {
      void close();
    }, Math.min(delay, 2_147_483_647));
    expiryTimer.unref?.();
  }

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    clearInterval(flushTimer);
    if (expiryTimer) clearTimeout(expiryTimer);
    await new Promise<void>((r) => server.close(() => r()));
    await activeRuntime?.flushLogs(true).catch(() => undefined);
    resolveDone();
  };

  if (options.signal) {
    if (options.signal.aborted) {
      await close();
    } else {
      options.signal.addEventListener('abort', () => void close(), { once: true });
    }
  }

  return {
    host: '127.0.0.1',
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}/mcp`,
    token,
    expiresAt,
    close,
    done,
  };
}

/** CLI entry point for `passhold mcp --http`. */
export async function runMcpHttpServer(
  context: Context,
  args: Args,
  deps: { store: Store; account: Account; now: () => number; say: (line: string) => void },
): Promise<number> {
  if (hasPassholdSession(context.env)) {
    throw new CliError('Refusing to start passhold mcp --http while PASSHOLD_SESSION is set in the environment. Unset PASSHOLD_SESSION first.');
  }

  const portFlag = args.flags.get('port');
  let port = DEFAULT_HTTP_PORT;
  if (typeof portFlag === 'string') {
    const n = Number(portFlag);
    if (!Number.isInteger(n) || n < 0 || n > 65535) {
      throw new CliError('--port must be an integer between 0 and 65535.');
    }
    port = n;
  }

  const expiresFlag = args.flags.get('expires');
  let expiresAt: number | null = null;
  if (typeof expiresFlag === 'string') {
    const ttlMs = parseDurationMs(expiresFlag, { minMs: 1_000, maxMs: MAX_TTL_MS, flag: '--expires' });
    expiresAt = deps.now() + ttlMs;
  }

  const tokenFlag = args.flags.get('token');
  const envToken = context.env.PASSHOLD_MCP_HTTP_TOKEN?.trim() || undefined;
  const explicitToken = typeof tokenFlag === 'string' ? tokenFlag.trim() : envToken;

  const splitCsv = (flagName: string): string[] => {
    const raw = args.flags.get(flagName);
    if (typeof raw !== 'string') return [];
    return raw.split(',').map((s) => s.trim()).filter(Boolean);
  };

  const state: { runtime: MachineRuntime | null } = { runtime: null };
  const ensureRuntime = async (): Promise<MachineRuntime | null> => {
    if (state.runtime) return state.runtime;
    const loaded = await loadMachineIdentity(deps.store, context.env);
    if (!loaded) return null;
    const next = new MachineRuntime({
      client: deps.account.machineClient(),
      store: deps.store,
      env: context.env,
      loaded,
      now: deps.now,
    });
    await next.sync();
    state.runtime = next;
    return state.runtime;
  };
  await ensureRuntime();

  const handle = await startMcpHttpServer({
    port,
    ...(explicitToken ? { token: explicitToken } : {}),
    allowedHosts: splitCsv('allowed-host'),
    allowedOrigins: splitCsv('allowed-origin'),
    expiresAt,
    runtime: state.runtime,
    ensureRuntime,
    env: context.env,
    now: deps.now,
    signal: context.signal,
  });

  deps.say(`Passhold MCP Streamable HTTP listening on ${handle.url}`);
  if (!explicitToken) {
    deps.say(`Bearer token (shown once — send as Authorization: Bearer <token>): ${handle.token}`);
  }
  if (handle.expiresAt) {
    deps.say(`Expires at: ${new Date(handle.expiresAt).toISOString()}`);
  }
  deps.say('Bind is loopback-only (127.0.0.1). Put an HTTPS tunnel or reverse proxy in front for remote cloud agents.');
  await handle.done;
  return 0;
}
