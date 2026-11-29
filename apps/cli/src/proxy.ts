/**
 * `passhold proxy`: Zero-Secret Local HTTP Proxy.
 *
 * Lets any SDK (custom base URL env vars), coding agent, or local script call
 * external APIs while Passhold injects the real credential strictly on verified
 * allowed hosts and redacts secrets from every response — so the client never
 * holds or sees the secret.
 *
 * Security invariants:
 * - Binds strictly to loopback (`127.0.0.1`) only.
 * - Strips client `Authorization`, `Proxy-Authorization`, `Accept-Encoding`
 *   (preventing compressed secret echo bypass), `X-Passhold-*`, and any
 *   credential header/query param before forwarding.
 * - Verifies target URL, host allowlist, and method/path bounds (`boundsAllowRequest`)
 *   on every request, rejecting encoded path traversal (`..`).
 * - Delegates upstream transport to `executeDirectHttp` (`agent: false`, no
 *   redirect following, 1 MiB response cap, full header & body redaction).
 * - Enforces optional `--expires` TTL and optional `--proxy-token` auth.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { MachineDelivery } from '@keyrook/account';
import {
  boundsAllowRequest,
  buildHttpOperation,
  cleanHosts,
  cleanSendAs,
  hostAllowed,
  normalizeRequestUrl,
  type RequestBounds,
  type SecretEntry,
  type VaultData,
} from '@passhold/core';
import type { Account } from './account.js';
import type { Context } from './cli.js';
import { parseDurationMs } from './duration.js';
import { hasPassholdSession, loadMachineIdentity } from './machine.js';
import { deliveryHeaderName, executeDirectHttp, type DirectHttpResponse, type HttpTransport } from './mcp/http.js';
import { MachineRuntime } from './mcp/runtime.js';
import { CliError, fieldOf, isLogin, itemNamed, nameOf, type Item } from './reference.js';
import type { Store } from './store.js';

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_TTL_MS = 365 * 86_400_000;
const READ_ONLY_METHODS = ['GET', 'HEAD', 'OPTIONS'] as const;

const STRIPPED_CLIENT_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'authorization',
  'accept-encoding',
  'x-passhold-item',
  'x-passhold-target',
  'x-passhold-field',
  'x-passhold-reason',
  'x-passhold-proxy-token',
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'content-encoding',
]);

export interface ProxyBoundItem {
  label: string;
  field: string;
  secretValue: string;
  delivery: MachineDelivery;
  redact: SecretEntry[];
}

export interface SecretProxyOptions {
  /** Port to listen on (0 picks an ephemeral free port on 127.0.0.1). */
  port?: number;
  /** Pinned upstream target origin (e.g. `https://api.stripe.com`). */
  target?: string;
  /** Default item reference/id/title (required with `directItem`; optional in machine mode). */
  item?: string;
  /** Optional field override (defaults to `key` or `password`). */
  field?: string;
  /** Optional additional method/path/host bounds enforced on every request. */
  bounds?: RequestBounds;
  /** Optional UNIX ms timestamp after which all proxied requests fail with 403 and the server closes. */
  expiresAt?: number | null;
  /** Optional shared bearer token clients must send in `X-Passhold-Proxy-Token` (or `Authorization: Bearer ...` in pinned target mode). */
  proxyToken?: string | null;
  /** Machine runtime for agent-backed proxy mode. */
  runtime?: MachineRuntime;
  /** Direct bound item for owner-session proxy mode. */
  directItem?: ProxyBoundItem;
  /** Allow plain `http:` to loopback upstreams (default true for local testing). */
  allowInsecureLoopback?: boolean;
  /** Custom HTTP transport for unit tests. */
  httpTransport?: HttpTransport;
  now?: () => number;
  signal?: AbortSignal;
  onLog?: (line: string) => void;
}

export interface SecretProxyHandle {
  host: '127.0.0.1';
  port: number;
  url: string;
  mode: 'machine' | 'direct';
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

function sendJson(res: ServerResponse, status: number, payload: Record<string, unknown>): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function readBodyLimited(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > MAX_REQUEST_BYTES) {
      throw Object.assign(new Error('Request body exceeds 1 MiB limit.'), { httpStatus: 413 });
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return null;
  return Buffer.concat(chunks).toString('utf8');
}

function sanitizeIncomingHeaders(rawHeaders: IncomingMessage['headers'], extraStrip: readonly string[] = []): Record<string, string> {
  const stripped = new Set([...STRIPPED_CLIENT_HEADERS, ...extraStrip.map((h) => h.toLowerCase())]);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (stripped.has(lower) || lower.startsWith('x-passhold-')) continue;
    out[lower] = Array.isArray(value) ? value.join(', ') : value;
  }
  return out;
}

function singleHeader(req: IncomingMessage, name: string): string {
  const val = req.headers[name.toLowerCase()];
  if (Array.isArray(val)) return (val[0] ?? '').trim();
  return typeof val === 'string' ? val.trim() : '';
}

function verifyProxyToken(req: IncomingMessage, expected: string, allowBearer: boolean): boolean {
  const headerToken = singleHeader(req, 'x-passhold-proxy-token');
  if (headerToken && constantTimeEquals(headerToken, expected)) return true;
  if (allowBearer) {
    const auth = singleHeader(req, 'authorization');
    const match = /^Bearer\s+(.+)$/i.exec(auth);
    if (match && constantTimeEquals(match[1]!.trim(), expected)) return true;
  }
  return false;
}

function joinTargetUrl(base: URL, rawReqUrl: string): string {
  // Reject protocol-relative paths (`//evil.com`) or full URLs disguised in path.
  const incoming = rawReqUrl.startsWith('/') ? rawReqUrl : `/${rawReqUrl}`;
  if (incoming.startsWith('//')) {
    throw Object.assign(new Error('Protocol-relative paths are not allowed.'), { httpStatus: 400 });
  }
  const qIndex = incoming.indexOf('?');
  const reqPath = qIndex >= 0 ? incoming.slice(0, qIndex) : incoming;
  const reqSearch = qIndex >= 0 ? incoming.slice(qIndex) : '';
  const basePath = base.pathname === '/' ? '' : base.pathname.replace(/\/+$/, '');
  return `${base.origin}${basePath}${reqPath}${reqSearch}`;
}

function resolveRoute(
  req: IncomingMessage,
  pinnedTarget: URL | null,
  defaultItem: string | undefined,
): { item: string; targetUrl: string; field?: string; reason?: string } {
  const rawUrl = req.url ?? '/';
  const field = singleHeader(req, 'x-passhold-field') || undefined;
  const reason = singleHeader(req, 'x-passhold-reason') || undefined;

  if (pinnedTarget) {
    const item = singleHeader(req, 'x-passhold-item') || defaultItem || '';
    if (!item) throw Object.assign(new Error('No Passhold item configured for this proxy.'), { httpStatus: 400 });
    return { item, targetUrl: joinTargetUrl(pinnedTarget, rawUrl), field, reason };
  }

  // Multi-item route 1: `/proxy/<encodedItem>/<https://...>`
  const routeMatch = /^\/proxy\/([^/]+)\/(https?:\/\/.+)$/i.exec(rawUrl);
  if (routeMatch) {
    return {
      item: decodeURIComponent(routeMatch[1]!),
      targetUrl: routeMatch[2]!,
      field,
      reason,
    };
  }

  // Multi-item route 2: `X-Passhold-Item` + `X-Passhold-Target` headers
  const headerTarget = singleHeader(req, 'x-passhold-target');
  const headerItem = singleHeader(req, 'x-passhold-item') || defaultItem || '';
  if (headerTarget && headerItem) {
    return { item: headerItem, targetUrl: headerTarget, field, reason };
  }

  throw Object.assign(
    new Error('Specify --target <origin> when starting passhold proxy, or send /proxy/<item>/<url> (or X-Passhold-Item + X-Passhold-Target headers).'),
    { httpStatus: 400 },
  );
}

function stripCredentialQueryParam(rawUrl: string, sendAs: string): string {
  if (!sendAs.startsWith('query:')) return rawUrl;
  const param = sendAs.slice('query:'.length);
  const parsed = new URL(rawUrl);
  parsed.searchParams.delete(param);
  return parsed.toString();
}

function writeProxiedResponse(res: ServerResponse, upstream: DirectHttpResponse): void {
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of upstream.headers) {
    const lower = name.toLowerCase();
    if (STRIPPED_RESPONSE_HEADERS.has(lower)) continue;
    const prev = headers[lower];
    if (prev === undefined) headers[lower] = value;
    else if (Array.isArray(prev)) prev.push(value);
    else headers[lower] = [prev, value];
  }
  const body = Buffer.from(upstream.body, 'utf8');
  headers['content-length'] = String(body.length);
  headers['x-passhold-proxied'] = '1';
  if (upstream.truncated) headers['x-passhold-truncated'] = '1';
  res.writeHead(upstream.status || 502, upstream.statusText || undefined, headers);
  res.end(body);
}

/**
 * Starts the Zero-Secret Local HTTP Proxy bound strictly to `127.0.0.1`.
 */
export async function startSecretProxy(options: SecretProxyOptions): Promise<SecretProxyHandle> {
  const now = options.now ?? Date.now;
  const allowInsecureLoopback = options.allowInsecureLoopback ?? true;
  const transport = options.httpTransport ?? executeDirectHttp;
  const mode: 'machine' | 'direct' = options.runtime ? 'machine' : 'direct';

  if (!options.runtime && !options.directItem) {
    throw new CliError('Secret proxy requires either a machine runtime or a bound vault item.');
  }
  if (mode === 'direct' && !options.target) {
    throw new CliError('Owner-session proxy requires --target <origin> (e.g. --target https://api.stripe.com).');
  }

  let pinnedTarget: URL | null = null;
  if (options.target) {
    const norm = normalizeRequestUrl(options.target, { allowInsecureLoopback });
    pinnedTarget = new URL(norm.url);
    if (options.directItem && !hostAllowed(norm, options.directItem.delivery.hosts)) {
      throw new CliError(
        `Target host "${norm.host}" is not in the allowed hosts (${options.directItem.delivery.hosts.join(', ')}) for "${options.directItem.label}".`,
      );
    }
  }

  let server: Server;
  let closed = false;
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const close = async () => {
    if (closed) return done;
    closed = true;
    if (expiryTimer) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    if (options.runtime) {
      await options.runtime.flushLogs(true).catch(() => undefined);
    }
    resolveDone();
    return done;
  };

  server = http.createServer((req, res) => {
    void (async () => {
      try {
        const method = (req.method ?? 'GET').toUpperCase();
        const urlPath = req.url ?? '/';

        // Unauthenticated health probe (metadata only — never returns secrets or item values).
        if (method === 'GET' && urlPath === '/__passhold__/health') {
          sendJson(res, 200, {
            ok: true,
            mode,
            target: pinnedTarget ? pinnedTarget.origin : null,
            expiresAt: options.expiresAt ?? null,
          });
          return;
        }

        if (options.expiresAt !== undefined && options.expiresAt !== null && now() >= options.expiresAt) {
          sendJson(res, 403, { error: 'Proxy session has expired.' });
          void close();
          return;
        }

        if (options.proxyToken && !verifyProxyToken(req, options.proxyToken, pinnedTarget !== null)) {
          sendJson(res, 401, { error: 'Missing or invalid Passhold proxy token.' });
          return;
        }

        const route = resolveRoute(req, pinnedTarget, options.item);
        const body = method === 'GET' || method === 'HEAD' ? null : await readBodyLimited(req);

        // Enforce proxy-level bounds (strict intersection with any machine grant bounds).
        if (options.bounds) {
          const checkNorm = normalizeRequestUrl(route.targetUrl, { allowInsecureLoopback });
          const check = boundsAllowRequest(options.bounds as unknown as Record<string, unknown>, method, checkNorm);
          if (!check.ok) {
            sendJson(res, 403, { error: check.reason });
            return;
          }
        }

        if (mode === 'machine' && options.runtime) {
          const headers = sanitizeIncomingHeaders(req.headers);
          const upstream = await options.runtime.httpRequest({
            item: route.item,
            method,
            url: route.targetUrl,
            headers,
            body,
            stripDeliveryHeaders: true,
            ...(route.field ?? options.field ? { field: route.field ?? options.field } : {}),
            ...(route.reason ? { reason: route.reason } : {}),
          });
          options.onLog?.(`${method} ${new URL(route.targetUrl).host}${new URL(route.targetUrl).pathname} -> ${upstream.status}`);
          writeProxiedResponse(res, upstream);
          return;
        }

        const bound = options.directItem!;
        const extraStrip = deliveryHeaderName(bound.delivery);
        const headers = sanitizeIncomingHeaders(req.headers, extraStrip);
        const cleanedTarget = stripCredentialQueryParam(route.targetUrl, bound.delivery.sendAs);
        const { normalized, operation, bodyBytes } = await buildHttpOperation({
          method,
          url: cleanedTarget,
          headers,
          body,
          forbiddenHeaders: extraStrip,
          allowInsecureLoopback,
        });
        if (!hostAllowed(normalized, bound.delivery.hosts)) {
          sendJson(res, 403, { error: `Host "${normalized.host}" is not allowed for "${bound.label}".` });
          return;
        }
        const upstream = await transport({
          method: operation.method,
          normalized,
          headers: operation.headers,
          body: bodyBytes,
          delivery: bound.delivery,
          secretValue: bound.secretValue,
          redact: bound.redact,
        });
        options.onLog?.(`${operation.method} ${normalized.host}${normalized.pathname} -> ${upstream.status}`);
        writeProxiedResponse(res, upstream);
      } catch (error) {
        const status =
          typeof error === 'object' && error !== null && 'httpStatus' in error && typeof (error as { httpStatus: unknown }).httpStatus === 'number'
            ? (error as { httpStatus: number }).httpStatus
            : error instanceof Error && /not allowed|expired|denied|not granted|blocked|traversal/i.test(error.message)
              ? 403
              : 400;
        const message = error instanceof Error ? error.message : String(error);
        if (!res.headersSent) sendJson(res, status, { error: message });
      }
    })();
  });

  const requestedPort = options.port ?? 0;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const port = addr.port;
  const url = `http://127.0.0.1:${port}`;

  if (options.signal) {
    if (options.signal.aborted) {
      await close();
    } else {
      options.signal.addEventListener('abort', () => void close(), { once: true });
    }
  }

  if (options.expiresAt !== undefined && options.expiresAt !== null) {
    const remaining = Math.max(0, options.expiresAt - now());
    if (remaining === 0) {
      void close();
    } else if (remaining <= 2_147_483_647) {
      expiryTimer = setTimeout(() => void close(), remaining);
      expiryTimer.unref?.();
    }
  }

  return {
    host: '127.0.0.1',
    port,
    url,
    mode,
    expiresAt: options.expiresAt ?? null,
    close,
    done,
  };
}

function boundItemFromVault(item: Item, fieldOverride?: string, sendAsOverride?: string): ProxyBoundItem {
  const label = nameOf(item);
  if (isLogin(item)) {
    const field = fieldOverride ?? 'password';
    const value = fieldOf(item, field);
    if (!value) throw new CliError(`Item "${label}" has no "${field}" value.`);
    const hosts = cleanHosts(item.urls);
    if (hosts.length === 0) {
      throw new CliError(`Login "${label}" has no website URLs/hosts configured.`);
    }
    const sendAs = cleanSendAs(sendAsOverride ?? 'basic');
    const redact: SecretEntry[] = [{ label, field, value, ...(item.username ? { keyId: item.username } : {}) }];
    for (const extra of item.fields) {
      if (extra.hidden && extra.value) redact.push({ label, field: extra.name, value: extra.value });
    }
    return {
      label,
      field,
      secretValue: value,
      delivery: { hosts, sendAs, keyId: item.username || null, env: null },
      redact,
    };
  }

  if (item.kind === 'apikey') {
    const field = fieldOverride ?? 'key';
    const value = fieldOf(item, field);
    if (!value) throw new CliError(`API key "${label}" has no "${field}" value.`);
    const hosts = cleanHosts(item.hosts);
    if (hosts.length === 0) {
      throw new CliError(`API key "${label}" has no allowed hosts configured. Edit the item to add its allowed host(s) first.`);
    }
    const sendAs = cleanSendAs(sendAsOverride ?? item.sendAs);
    const redact: SecretEntry[] = [{ label, field, value, ...(item.keyId ? { keyId: item.keyId } : {}) }];
    for (const extra of item.fields) {
      if (extra.hidden && extra.value) redact.push({ label, field: extra.name, value: extra.value });
    }
    return {
      label,
      field,
      secretValue: value,
      delivery: { hosts, sendAs, keyId: item.keyId || null, env: item.env || null },
      redact,
    };
  }

  throw new CliError(`passhold proxy supports API keys and logins ("${label}" is a ${item.kind}).`);
}

function flagString(flags: Map<string, string | true>, name: string): string | undefined {
  const val = flags.get(name);
  return typeof val === 'string' ? val : undefined;
}

/** Command entrypoint for `passhold proxy`. */
export async function runProxy(
  context: Context,
  args: { positional: string[]; flags: Map<string, string | true> },
  deps: {
    store: Store;
    account: Account;
    openVault: (needShared: boolean) => Promise<{ data: VaultData }>;
    now: () => number;
    say: (line: string) => void;
  },
): Promise<number> {
  const hostFlag = flagString(args.flags, 'host');
  if (hostFlag && hostFlag !== '127.0.0.1' && hostFlag !== 'localhost') {
    throw new CliError('passhold proxy only binds to loopback (127.0.0.1) so secrets are never exposed on the network.');
  }

  const portRaw = flagString(args.flags, 'port');
  let port = 0;
  if (portRaw !== undefined) {
    if (!/^\d+$/.test(portRaw) || Number(portRaw) > 65_535) {
      throw new CliError('--port must be a number between 0 and 65535.');
    }
    port = Number(portRaw);
  }

  const item = flagString(args.flags, 'item') ?? args.positional[0];
  const target = flagString(args.flags, 'target');
  const field = flagString(args.flags, 'field');
  const sendAs = flagString(args.flags, 'send-as');
  const readOnly = args.flags.has('read-only');
  const methodsRaw = flagString(args.flags, 'methods');
  if (readOnly && methodsRaw) {
    throw new CliError('Use either --read-only or --methods, not both.');
  }
  const pathsRaw = flagString(args.flags, 'paths');
  const hostsRaw = flagString(args.flags, 'hosts');
  const bounds: RequestBounds = {};
  if (readOnly) bounds.methods = [...READ_ONLY_METHODS];
  else if (methodsRaw) bounds.methods = methodsRaw.split(',').map((m) => m.trim().toUpperCase()).filter(Boolean);
  if (pathsRaw) bounds.paths = pathsRaw.split(',').map((p) => p.trim()).filter(Boolean);
  if (hostsRaw) bounds.hosts = hostsRaw.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  const hasBounds = Object.keys(bounds).length > 0;

  const expiresRaw = flagString(args.flags, 'expires');
  const expiresAt = expiresRaw ? deps.now() + parseDurationMs(expiresRaw, { minMs: 60_000, maxMs: MAX_TTL_MS, flag: '--expires' }) : null;

  let proxyToken: string | null = flagString(args.flags, 'proxy-token') ?? null;
  if (args.flags.has('require-token') && !proxyToken) {
    proxyToken = `php_${randomBytes(24).toString('base64url')}`;
  }

  const forceMachine = args.flags.has('machine');
  const sessionPresent = hasPassholdSession(context.env);
  let handle: SecretProxyHandle;

  if (forceMachine || !sessionPresent) {
    if (sessionPresent) {
      throw new CliError('Refusing to start machine proxy while PASSHOLD_SESSION is set. Unset PASSHOLD_SESSION first.');
    }
    const loaded = await loadMachineIdentity(deps.store, context.env);
    if (!loaded) {
      throw new CliError(
        'No machine enrolled and PASSHOLD_SESSION is not set. Either enroll a machine (`passhold machine enroll <phi_...>`) or unlock your vault (`eval "$(passhold unlock)"`) and pass --item <item> --target <url>.',
      );
    }
    const runtime = new MachineRuntime({
      client: deps.account.machineClient(),
      store: deps.store,
      env: context.env,
      loaded,
      now: deps.now,
    });
    await runtime.sync();
    handle = await startSecretProxy({
      port,
      ...(target ? { target } : {}),
      ...(item ? { item } : {}),
      ...(field ? { field } : {}),
      ...(hasBounds ? { bounds } : {}),
      expiresAt,
      proxyToken,
      runtime,
      now: deps.now,
      signal: context.signal,
      onLog: (line) => deps.say(line),
    });
  } else {
    if (!item || !target) {
      throw new CliError('Usage: passhold proxy --item <item> --target <https://api.example.com> [--port <n>] [--read-only] [--expires <1h>]');
    }
    const { data } = await deps.openVault(item.startsWith('passhold://'));
    const resolved = itemNamed(data, item);
    const directItem = boundItemFromVault(resolved, field, sendAs);
    handle = await startSecretProxy({
      port,
      target,
      item,
      ...(field ? { field } : {}),
      ...(hasBounds ? { bounds } : {}),
      expiresAt,
      proxyToken,
      directItem,
      now: deps.now,
      signal: context.signal,
      onLog: (line) => deps.say(line),
    });
  }

  context.out(`${handle.url}\n`);
  if (proxyToken && args.flags.has('require-token')) {
    deps.say(`Proxy token (X-Passhold-Proxy-Token): ${proxyToken}`);
  }
  const scopeInfo = [
    handle.mode === 'machine' ? 'machine grants' : `item "${item}"`,
    target ? `-> ${target}` : 'multi-item route mode',
    bounds.methods?.length ? `methods: ${bounds.methods.join(',')}` : null,
    bounds.paths?.length ? `paths: ${bounds.paths.join(',')}` : null,
    expiresAt ? `expires: ${new Date(expiresAt).toISOString()}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  deps.say(`Passhold zero-secret proxy listening on ${handle.url} (${scopeInfo}).`);
  deps.say('Press Ctrl+C to stop. Credentials are injected on allowed hosts only and redacted from responses.');
  await handle.done;
  return 0;
}
